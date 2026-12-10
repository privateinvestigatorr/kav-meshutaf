"""FastAPI routes and startup for the shared WhatsApp panel."""

import asyncio
import logging
import os
import time
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

import segno
import uvicorn
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from psycopg import Error as DatabaseError
from pydantic import BaseModel, Field, StringConstraints

import accounts
from db import ROOT, Database, InboxError, run_async
from inbox import Inbox
from whatsapp import DemoTransport, Link, WhatsAppTransport, run_outbox

# מזהי רשומות תואמים ל־bigint של PostgreSQL. טקסט נשלח בלי רווחים מיותרים בקצוות.
RowId = Annotated[int, Field(ge=1, le=9_223_372_036_854_775_807)]
MessageText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4096)]
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    # origin היא הכתובת שהדפדפן פותח. host ו־port הם הכתובת והפורט שעליהם השרת מאזין.
    origin: str
    host: str
    port: int
    mode: str
    session_file: Path

    @property
    def secure(self):
        # כתובת HTTPS מאפשרת לסמן את עוגיית ההתחברות כמאובטחת.
        return self.origin.startswith("https://")

    @classmethod
    def read(cls):
        # טוענים את הגדרות הפרויקט גם אם הפקודה הורצה מתיקייה אחרת.
        load_dotenv(ROOT / ".env")
        url = urlsplit(os.getenv("APP_ORIGIN", "http://localhost:3000"))
        # כתובת הפאנל צריכה לכלול פרוטוקול ושרת, בלי נתיב או פרטי התחברות.
        if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
                or url.path not in {"", "/"} or url.query or url.fragment):
            raise ValueError("APP_ORIGIN must be an HTTP(S) origin")
        # NODE_ENV נשאר כערך חלופי עבור קובצי סביבה ישנים.
        production = os.getenv("APP_ENV", os.getenv("NODE_ENV")) == "production"
        if production and url.scheme != "https":
            raise ValueError("Production requires an HTTPS APP_ORIGIN")
        mode = os.getenv("LINK_MODE", "whatsapp")
        if mode not in {"whatsapp", "demo"}:
            raise ValueError("LINK_MODE must be whatsapp or demo")
        # כפתורי ההדגמה זמינים רק בכתובת מקומית בסביבת פיתוח.
        if mode == "demo" and (production or url.hostname not in {"localhost", "127.0.0.1", "::1"}):
            raise ValueError("Demo mode requires a local development origin")

        # בונים את הכתובת באותו פורמט שבו הדפדפן שולח אותה, כולל סוגריים ל־IPv6.
        host = f"[{url.hostname}]" if ":" in url.hostname else url.hostname
        default_port = 443 if url.scheme == "https" else 80
        address = f"{host}:{url.port}" if url.port and url.port != default_port else host
        port = int(os.getenv("PORT", "3000"))
        # בודקים שהפורט שהשרת יפתח בטווח התקין.
        if not 1 <= port <= 65535:
            raise ValueError("PORT must be between 1 and 65535")
        return cls(
            origin=f"{url.scheme}://{address}", host=os.getenv("HOST", "127.0.0.1"), port=port,
            mode=mode, session_file=Path(os.getenv("WA_SESSION_DB", str(ROOT / "session/whatsapp.sqlite3"))),
        )


# FastAPI בודק את טפסי ה־API לפי השדות שמוגדרים כאן לפני הפעלת הנתיב.
class LoginForm(BaseModel):
    username: str = Field(min_length=3, max_length=60)
    password: str = Field(min_length=1, max_length=128)


class SendForm(BaseModel):
    body: MessageText
    # הדפדפן שולח שוב אותו מזהה בניסיון חוזר של אותה בקשה.
    requestId: UUID


class ReadForm(BaseModel):
    # מסמנים קריאה עד מזהה ההודעה האחרונה שהדפדפן קיבל.
    through: RowId


class DemoMessage(BaseModel):
    body: MessageText
    # במצב הדגמה אפשר לייצר גם הודעה שיוצאת מהטלפון המקושר.
    outgoing: bool = False


class BrowserEvents:
    """Send a short signal so each browser can fetch the latest saved data."""

    def __init__(self):
        # לכל חיבור SSE יש תור משלו והתחברות שבעזרתה אפשר לזהות את הנציג.
        self.subscribers = {}

    def subscribe(self, session):
        # סופרים כמה חלונות פתוחים עם אותו אסימון ומגבילים גם את מספר החיבורים הכולל.
        count = sum(other.token == session.token for other in self.subscribers.values())
        if count >= 10 or len(self.subscribers) >= 500:
            raise InboxError(503, "stream_limit")
        # התור מוגבל כדי שחלון איטי לא יגרום להצטברות בלתי מוגבלת של אירועים.
        queue = asyncio.Queue(maxsize=32)
        self.subscribers[queue] = session
        return queue

    def publish(self, event, user_id=None):
        # עוברים על החלונות הפתוחים. אם צוין נציג, מעדכנים רק את החלונות שלו.
        for queue, session in self.subscribers.items():
            if user_id is None or session.user["id"] == user_id:
                if queue.full():
                    # במקום לשלוח את כל האותות שהצטברו, מבקשים מהחלון לטעון את המצב העדכני.
                    while not queue.empty():
                        queue.get_nowait()
                    queue.put_nowait("ready")
                else:
                    queue.put_nowait(event)

    def logout(self, token):
        # עוברים על עותק הרשימה כי מסירים ממנה חלונות של ההתחברות שמסתיימת.
        for queue, session in list(self.subscribers.items()):
            if session.token == token:
                self.subscribers.pop(queue)
                # מרוקנים את התור לפני אות הסיום כדי לסגור את הזרם מיד.
                while not queue.empty():
                    queue.get_nowait()
                queue.put_nowait(None)

    async def stream(self, session, queue):
        try:
            # מאותתים על חיבור מוכן וקובעים לדפדפן השהיה לפני ניסיון להתחבר מחדש.
            yield "retry: 1800\nevent: ready\ndata: {}\n\n"
            # ממשיכים להעביר אירועים כל עוד ההתחברות בתוקף.
            while session.expires_at > datetime.now(UTC):
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=18)
                except TimeoutError:
                    # פעימת חיים משאירה את החיבור פעיל גם כשהתיבה שקטה.
                    yield ": heartbeat\n\n"
                    continue
                if event is None:
                    # יציאה מהחשבון שולחת ערך סיום לתור.
                    break
                yield f"event: {event}\ndata: {{}}\n\n"
        finally:
            # משחררים את התור גם אם החלון נסגר בלי לצאת מהחשבון.
            self.subscribers.pop(queue, None)


async def watch_server_lock(connection, state):
    # בודקים במחזוריות שהחיבור שמחזיק את נעילת PostgreSQL עדיין פעיל.
    while True:
        await asyncio.sleep(5)
        try:
            async with asyncio.timeout(5), connection.transaction():
                await connection.execute("SELECT 1")
        except (DatabaseError, TimeoutError):
            # אובדן הנעילה מחייב עצירה כדי ששרת נוסף לא יטפל באותו חשבון במקביל.
            log.error("Lost the PostgreSQL lock. Restart the panel.")
            state.owns_database = False
            state.link.update("blocked")
            server = getattr(state, "server", None)
            # בהרצה הישירה אפשר לבקש מ־Uvicorn לסיים את העבודה בצורה מסודרת.
            if server:
                server.should_exit = True
            return


@asynccontextmanager
async def lifespan(application):
    # מקימים את רכיבי השרת פעם אחת ומשתפים אותם בין הבקשות.
    settings = Settings.read()
    db = Database()
    inbox = Inbox(db)
    events = BrowserEvents()
    # האות הזה מעיר את משימת השליחה כשיש הודעה או כשהחיבור משתנה.
    wake_outbox = asyncio.Event()

    def notify_inbox():
        # שולחים אות קצר. כל דפדפן מבקש בעצמו את הנתונים ששמורים במסד.
        events.publish("inbox")

    def notify_link():
        # מעדכנים את מצב החיבור בפאנל ומבקשים מתור השליחה לבדוק אם אפשר לעבוד.
        events.publish("link")
        wake_outbox.set()

    try:
        await db.start()
        # שרת אחד מחזיק את הנעילה לכל אורך ההרצה של התיבה.
        async with db.single_server() as lock_connection:
            stored_mode = await inbox.account_mode()
            # משתמשים במסד נפרד כדי להפריד נתוני הדגמה מחשבון אמיתי.
            if stored_mode and settings.mode != stored_mode:
                raise ValueError("Use a separate PostgreSQL database for demo mode")
            link = Link(settings.mode, bool(stored_mode), notify_link)
            # שני המצבים משתפים את ה־API והמסד. רק המתאם שמטפל ב־WhatsApp מתחלף.
            if settings.mode == "demo":
                transport = DemoTransport(inbox, link, notify_inbox)
            else:
                transport = WhatsAppTransport(inbox, link, notify_inbox, settings.session_file)

            # הנתיבים קוראים את הרכיבים ממצב האפליקציה במקום לפתוח חיבורים בכל בקשה.
            application.state.settings = settings
            application.state.db = db
            application.state.inbox = inbox
            application.state.events = events
            application.state.link = link
            application.state.transport = transport
            application.state.wake_outbox = wake_outbox
            application.state.login_attempts = {}
            application.state.owns_database = True
            # מסמנים לבדיקה הודעות שעדיין היו בטיפול כשהשרת הקודם נעצר.
            await inbox.recover_outgoing()
            await transport.start()
            worker = asyncio.create_task(run_outbox(inbox, transport, notify_inbox, wake_outbox))
            lock_watch = asyncio.create_task(watch_server_lock(lock_connection, application.state))
            try:
                # מכאן FastAPI יכול לקבל בקשות עד לכיבוי השרת.
                yield
            finally:
                # עוצרים את משימות הרקע ואת החיבור לפני סגירת המסד.
                worker.cancel()
                lock_watch.cancel()
                await asyncio.gather(worker, lock_watch, return_exceptions=True)
                await transport.stop()
    finally:
        await db.close()


# מחברים את מחזור החיים ליישום. הפאנל מגיש API בלי מסכי תיעוד מובנים.
app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.exception_handler(InboxError)
async def inbox_error(_request, error):
    # שגיאות מהלוגיקה מוחזרות בפורמט אחיד שממנו הפאנל בוחר הודעה למשתמש.
    return JSONResponse({"error": error.code}, status_code=error.status)


@app.exception_handler(RequestValidationError)
async def invalid_request(_request, _error):
    # נתיב משותף לכל בקשה שלא התאימה לטופס של FastAPI.
    return JSONResponse({"error": "invalid_input"}, status_code=400)


@app.middleware("http")
async def protect_requests(request: Request, call_next):
    state = request.app.state
    # עוצרים בקשות חדשות אם השרת כבר איבד את הבעלות על המסד.
    if not state.owns_database:
        return JSONResponse({"error": "database_unavailable"}, status_code=503)
    settings = state.settings
    api = request.url.path.startswith("/api/")
    # בקשות שמשנות נתונים צריכות להגיע מהפאנל ולכלול JSON בגודל סביר.
    if api and request.method not in {"GET", "HEAD"}:
        # כתובת זרה נדחית גם אם הדפדפן שלח עוגיית התחברות.
        if request.headers.get("origin") != settings.origin:
            return JSONResponse({"error": "bad_origin"}, status_code=403)
        # מבודדים את סוג התוכן מתוספות כמו קידוד UTF-8.
        media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if media_type != "application/json":
            return JSONResponse({"error": "json_required"}, status_code=415)
        # המגבלה היא על גוף הבקשה המלא, נוסף על מגבלות השדות בטופס.
        if len(await request.body()) > 24 * 1024:
            return JSONResponse({"error": "payload_too_large"}, status_code=413)

    # מעבירים את הבקשה לנתיב המתאים ומחילים כותרות על התגובה שלו.
    response = await call_next(request)
    if api:
        # תשובות שכוללות מידע של התיבה נשארות מחוץ למטמון.
        response.headers.setdefault("Cache-Control", "no-store")
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; "
        "form-action 'self'; base-uri 'self'"
    )
    # עבור כתובת מאובטחת מנחים את הדפדפן להמשיך להשתמש ב־HTTPS.
    if settings.secure:
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


async def signed_in(request: Request):
    # בודקים שהאסימון שבעוגייה שייך להתחברות קיימת ובתוקף.
    session = await accounts.authenticate(request.app.state.db, request.cookies.get(accounts.COOKIE_NAME))
    if session is None:
        raise InboxError(401, "unauthenticated")
    return session


# נתיב שקולט SignedIn מקבל את פרטי ההתחברות רק אחרי שאומתו.
SignedIn = Annotated[accounts.Session, Depends(signed_in)]


def require_admin(session):
    # צפייה ב־QR ופעולות הדגמה זמינות למנהל בלבד.
    if session.user["role"] != "admin":
        raise InboxError(403, "admin_required")


@app.get("/healthz")
async def health(request: Request):
    # בדיקת חיות ל־Compose מוודאת שהשרת יכול לבצע שאילתה קצרה.
    try:
        async with request.app.state.db.transaction() as conn:
            await conn.execute("SELECT 1")
    except Exception:
        return JSONResponse({"ok": False}, status_code=503)
    return {"ok": True}


@app.post("/api/login")
async def login(form: LoginForm, request: Request, response: Response):
    # מגבלת ניסיונות הכניסה נספרת לפי כתובת הלקוח בחלון של רבע שעה.
    state = request.app.state
    address = request.client.host if request.client else "unknown"
    now = time.monotonic()
    cutoff = now - 15 * 60
    # מנקים כתובות שהניסיון האחרון שלהן כבר מחוץ לחלון הזמן.
    for ip, attempts in list(state.login_attempts.items()):
        if attempts[-1] < cutoff:
            del state.login_attempts[ip]
    attempts = state.login_attempts.setdefault(address, deque())
    # ניסיונות מסודרים מהישן לחדש, לכן מסירים תאריכים ישנים מראש התור.
    while attempts and attempts[0] < cutoff:
        attempts.popleft()
    # אם כבר היו 12 ניסיונות בחלון הזה, מחזירים שגיאת הגבלת קצב.
    if len(attempts) >= 12:
        raise InboxError(429, "too_many_attempts")
    attempts.append(now)

    # משווים לשם שנשמר בעת יצירת החשבון, אחרי הסרת רווחים והמרה לאותיות קטנות.
    username = form.username.strip().lower()
    if not accounts.USERNAME.fullmatch(username):
        raise InboxError(401, "invalid_login")
    session = await accounts.login(state.db, username, form.password)
    if session is None:
        raise InboxError(401, "invalid_login")
    # כניסה מוצלחת מאפסת את המונה ומשאירה את האסימון בעוגייה של הדפדפן.
    state.login_attempts.pop(address, None)
    response.set_cookie(accounts.COOKIE_NAME, session.token, max_age=accounts.SESSION_SECONDS,
                        httponly=True, secure=state.settings.secure, samesite="strict")
    return {"user": session.user}


@app.get("/api/me")
async def me(session: SignedIn):
    # בטעינת הדף מזהים אם כבר קיימת התחברות ומציגים את פרטי הנציג.
    return {"user": session.user}


@app.post("/api/logout", status_code=204)
async def logout(session: SignedIn, request: Request):
    # מסיימים את ההתחברות במסד, סוגרים את הזרם ומוחקים את העוגייה.
    state = request.app.state
    await accounts.logout(state.db, session.token)
    state.events.logout(session.token)
    response = Response(status_code=204)
    response.delete_cookie(accounts.COOKIE_NAME, httponly=True, secure=state.settings.secure, samesite="strict")
    return response


@app.get("/api/events")
async def events(session: SignedIn, request: Request):
    # פותחים זרם עדכונים אחד לחלון ומבקשים ממתווכים להעביר אותו מיד לדפדפן.
    events = request.app.state.events
    queue = events.subscribe(session)
    return StreamingResponse(events.stream(session, queue), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"})


@app.get("/api/link")
async def link_status(session: SignedIn, request: Request):
    # כולם רואים את מצב החיבור. מנהל מקבל גם מידע שמזהה שיש תמונת QR חדשה.
    return request.app.state.link.snapshot(session.user["role"] == "admin")


@app.get("/api/link/qr")
async def link_qr(session: SignedIn, request: Request):
    require_admin(session)
    qr = request.app.state.link.qr
    # QR קיים רק בזמן שממתינים לסריקה. מייצרים את התמונה בזיכרון.
    if qr is None:
        raise InboxError(404, "qr_unavailable")
    png = BytesIO()
    segno.make_qr(qr, error="m").save(png, kind="png", scale=6, border=4)
    return Response(png.getvalue(), media_type="image/png")


@app.get("/api/chats")
async def chats(session: SignedIn, request: Request, q: str = Query("", max_length=120),
                at: datetime | None = None, id: RowId | None = None):
    # לעמוד הבא צריך גם תאריך עם אזור זמן וגם מזהה, כדי למיין שיחות באותו זמן.
    if (at is None) != (id is None) or (at is not None and at.tzinfo is None) or "\0" in q:
        raise InboxError(400, "invalid_input")
    return await request.app.state.inbox.list_chats(session.user["id"], q.strip(), at, id)


@app.get("/api/chats/{chat_id}/messages")
async def messages(chat_id: RowId, _session: SignedIn, request: Request, before: RowId | None = None):
    # בלי סמן מקבלים את ההודעות האחרונות, ועם סמן מקבלים עמוד שקדם לו.
    return await request.app.state.inbox.message_page(chat_id, before)


@app.post("/api/chats/{chat_id}/messages", status_code=202)
async def send(chat_id: RowId, form: SendForm, session: SignedIn, request: Request):
    # PostgreSQL לא מקבל את התו NUL בשדה טקסט.
    if "\0" in form.body:
        raise InboxError(400, "invalid_input")
    state = request.app.state
    # קודם שומרים את ההודעה עם מזהה הנציג, ואז מעירים את תור השליחה ומעדכנים את הפאנל.
    message_id = await state.inbox.enqueue(session.user["id"], chat_id, form.requestId, form.body)
    state.events.publish("inbox")
    state.wake_outbox.set()
    return {"id": message_id}


@app.post("/api/chats/{chat_id}/history", status_code=202)
async def history(chat_id: RowId, _session: SignedIn, request: Request):
    # מבקשים מהמתאם היסטוריה ישנה. כשהיא מגיעה, היא עוברת במסלול קליטת ההודעות.
    await request.app.state.transport.request_history(chat_id)
    return Response(status_code=202)


@app.post("/api/chats/{chat_id}/read", status_code=204)
async def mark_read(chat_id: RowId, form: ReadForm, session: SignedIn, request: Request):
    state = request.app.state
    # אם המונה השתנה, מעדכנים רק את החלונות של הנציג שסימן קריאה.
    if await state.inbox.mark_read(session.user["id"], chat_id, form.through):
        state.events.publish("inbox", session.user["id"])
    return Response(status_code=204)


@app.post("/api/messages/{message_id}/retry", status_code=202)
async def retry(message_id: RowId, session: SignedIn, request: Request):
    # המסד מחזיר לתור הודעה שהנציג שלח ותוצאת השליחה שלה נותרה לא ידועה.
    state = request.app.state
    await state.inbox.retry_outgoing(session.user["id"], message_id)
    state.events.publish("inbox")
    state.wake_outbox.set()
    return Response(status_code=202)


@app.post("/api/demo/pair", status_code=204)
async def demo_pair(session: SignedIn, request: Request):
    require_admin(session)
    transport = request.app.state.transport
    # פעולת הקישור המדומה קיימת רק כשרץ מתאם ההדגמה.
    if not isinstance(transport, DemoTransport):
        raise InboxError(404, "not_found")
    await transport.pair()
    return Response(status_code=204)


@app.post("/api/demo/message", status_code=204)
async def demo_message(form: DemoMessage, session: SignedIn, request: Request):
    require_admin(session)
    transport = request.app.state.transport
    # מחולל ההודעות לדוגמה זמין רק בהדגמה ומשתמש במסלול השמירה של התיבה.
    if not isinstance(transport, DemoTransport):
        raise InboxError(404, "not_found")
    await transport.inject(form.body, form.outgoing)
    return Response(status_code=204)


# מגישים את קובצי הדפדפן אחרי רישום נתיבי ה־API.
app.mount("/", StaticFiles(directory=ROOT / "public", html=True))


if __name__ == "__main__":
    # בהפעלה ישירה מרימים את Uvicorn עם כתובת ההאזנה והפורט שנבחרו.
    settings = Settings.read()
    server = uvicorn.Server(uvicorn.Config(
        app, host=settings.host, port=settings.port,
        log_level=os.getenv("LOG_LEVEL", "info"), timeout_graceful_shutdown=5,
    ))
    app.state.server = server
    run_async(server.serve())
    # כשל בעלייה או אובדן נעילה מסומנים לקורא הפקודה כשגיאה.
    if not server.started or not app.state.owns_database:
        raise SystemExit(1)
