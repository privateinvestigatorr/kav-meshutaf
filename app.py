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

RowId = Annotated[int, Field(ge=1, le=9_223_372_036_854_775_807)]
MessageText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4096)]
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    origin: str
    host: str
    port: int
    mode: str
    session_file: Path

    @property
    def secure(self):
        return self.origin.startswith("https://")

    @classmethod
    def read(cls):
        load_dotenv(ROOT / ".env")
        url = urlsplit(os.getenv("APP_ORIGIN", "http://localhost:3000"))
        if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
                or url.path not in {"", "/"} or url.query or url.fragment):
            raise ValueError("APP_ORIGIN must be an HTTP(S) origin")
        production = os.getenv("APP_ENV", os.getenv("NODE_ENV")) == "production"
        if production and url.scheme != "https":
            raise ValueError("Production requires an HTTPS APP_ORIGIN")
        mode = os.getenv("LINK_MODE", "whatsapp")
        if mode not in {"whatsapp", "demo"}:
            raise ValueError("LINK_MODE must be whatsapp or demo")
        if mode == "demo" and (production or url.hostname not in {"localhost", "127.0.0.1", "::1"}):
            raise ValueError("Demo mode requires a local development origin")

        host = f"[{url.hostname}]" if ":" in url.hostname else url.hostname
        default_port = 443 if url.scheme == "https" else 80
        address = f"{host}:{url.port}" if url.port and url.port != default_port else host
        port = int(os.getenv("PORT", "3000"))
        if not 1 <= port <= 65535:
            raise ValueError("PORT must be between 1 and 65535")
        return cls(
            origin=f"{url.scheme}://{address}", host=os.getenv("HOST", "127.0.0.1"), port=port,
            mode=mode, session_file=Path(os.getenv("WA_SESSION_DB", str(ROOT / "session/whatsapp.sqlite3"))),
        )


class LoginForm(BaseModel):
    username: str = Field(min_length=3, max_length=60)
    password: str = Field(min_length=1, max_length=128)


class SendForm(BaseModel):
    body: MessageText
    requestId: UUID


class ReadForm(BaseModel):
    through: RowId


class DemoMessage(BaseModel):
    body: MessageText
    outgoing: bool = False


class BrowserEvents:
    """Send a short signal so each browser can fetch the latest saved data."""

    def __init__(self):
        self.subscribers = {}

    def subscribe(self, session):
        count = sum(other.token == session.token for other in self.subscribers.values())
        if count >= 10 or len(self.subscribers) >= 500:
            raise InboxError(503, "stream_limit")
        queue = asyncio.Queue(maxsize=32)
        self.subscribers[queue] = session
        return queue

    def publish(self, event, user_id=None):
        for queue, session in self.subscribers.items():
            if user_id is None or session.user["id"] == user_id:
                if queue.full():
                    while not queue.empty():
                        queue.get_nowait()
                    queue.put_nowait("ready")
                else:
                    queue.put_nowait(event)

    def logout(self, token):
        for queue, session in list(self.subscribers.items()):
            if session.token == token:
                self.subscribers.pop(queue)
                while not queue.empty():
                    queue.get_nowait()
                queue.put_nowait(None)

    async def stream(self, session, queue):
        try:
            yield "retry: 1800\nevent: ready\ndata: {}\n\n"
            while session.expires_at > datetime.now(UTC):
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=18)
                except TimeoutError:
                    yield ": heartbeat\n\n"
                    continue
                if event is None:
                    break
                yield f"event: {event}\ndata: {{}}\n\n"
        finally:
            self.subscribers.pop(queue, None)


async def watch_server_lock(connection, state):
    while True:
        await asyncio.sleep(5)
        try:
            async with asyncio.timeout(5), connection.transaction():
                await connection.execute("SELECT 1")
        except (DatabaseError, TimeoutError):
            log.error("Lost the PostgreSQL lock. Restart the panel.")
            state.owns_database = False
            state.link.update("blocked")
            server = getattr(state, "server", None)
            if server:
                server.should_exit = True
            return


@asynccontextmanager
async def lifespan(application):
    settings = Settings.read()
    db = Database()
    inbox = Inbox(db)
    events = BrowserEvents()
    wake_outbox = asyncio.Event()

    def notify_inbox():
        events.publish("inbox")

    def notify_link():
        events.publish("link")
        wake_outbox.set()

    try:
        await db.start()
        async with db.single_server() as lock_connection:
            stored_mode = await inbox.account_mode()
            if stored_mode and settings.mode != stored_mode:
                raise ValueError("Use a separate PostgreSQL database for demo mode")
            link = Link(settings.mode, bool(stored_mode), notify_link)
            if settings.mode == "demo":
                transport = DemoTransport(inbox, link, notify_inbox)
            else:
                transport = WhatsAppTransport(inbox, link, notify_inbox, settings.session_file)

            application.state.settings = settings
            application.state.db = db
            application.state.inbox = inbox
            application.state.events = events
            application.state.link = link
            application.state.transport = transport
            application.state.wake_outbox = wake_outbox
            application.state.login_attempts = {}
            application.state.owns_database = True
            await inbox.recover_outgoing()
            await transport.start()
            worker = asyncio.create_task(run_outbox(inbox, transport, notify_inbox, wake_outbox))
            lock_watch = asyncio.create_task(watch_server_lock(lock_connection, application.state))
            try:
                yield
            finally:
                worker.cancel()
                lock_watch.cancel()
                await asyncio.gather(worker, lock_watch, return_exceptions=True)
                await transport.stop()
    finally:
        await db.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.exception_handler(InboxError)
async def inbox_error(_request, error):
    return JSONResponse({"error": error.code}, status_code=error.status)


@app.exception_handler(RequestValidationError)
async def invalid_request(_request, _error):
    return JSONResponse({"error": "invalid_input"}, status_code=400)


@app.middleware("http")
async def protect_requests(request: Request, call_next):
    state = request.app.state
    if not state.owns_database:
        return JSONResponse({"error": "database_unavailable"}, status_code=503)
    settings = state.settings
    api = request.url.path.startswith("/api/")
    if api and request.method not in {"GET", "HEAD"}:
        if request.headers.get("origin") != settings.origin:
            return JSONResponse({"error": "bad_origin"}, status_code=403)
        media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if media_type != "application/json":
            return JSONResponse({"error": "json_required"}, status_code=415)
        if len(await request.body()) > 24 * 1024:
            return JSONResponse({"error": "payload_too_large"}, status_code=413)

    response = await call_next(request)
    if api:
        response.headers.setdefault("Cache-Control", "no-store")
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; "
        "form-action 'self'; base-uri 'self'"
    )
    if settings.secure:
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


async def signed_in(request: Request):
    session = await accounts.authenticate(request.app.state.db, request.cookies.get(accounts.COOKIE_NAME))
    if session is None:
        raise InboxError(401, "unauthenticated")
    return session


SignedIn = Annotated[accounts.Session, Depends(signed_in)]


def require_admin(session):
    if session.user["role"] != "admin":
        raise InboxError(403, "admin_required")


@app.get("/healthz")
async def health(request: Request):
    try:
        async with request.app.state.db.transaction() as conn:
            await conn.execute("SELECT 1")
    except Exception:
        return JSONResponse({"ok": False}, status_code=503)
    return {"ok": True}


@app.post("/api/login")
async def login(form: LoginForm, request: Request, response: Response):
    state = request.app.state
    address = request.client.host if request.client else "unknown"
    now = time.monotonic()
    cutoff = now - 15 * 60
    for ip, attempts in list(state.login_attempts.items()):
        if attempts[-1] < cutoff:
            del state.login_attempts[ip]
    attempts = state.login_attempts.setdefault(address, deque())
    while attempts and attempts[0] < cutoff:
        attempts.popleft()
    if len(attempts) >= 12:
        raise InboxError(429, "too_many_attempts")
    attempts.append(now)

    username = form.username.strip().lower()
    if not accounts.USERNAME.fullmatch(username):
        raise InboxError(401, "invalid_login")
    session = await accounts.login(state.db, username, form.password)
    if session is None:
        raise InboxError(401, "invalid_login")
    state.login_attempts.pop(address, None)
    response.set_cookie(accounts.COOKIE_NAME, session.token, max_age=accounts.SESSION_SECONDS,
                        httponly=True, secure=state.settings.secure, samesite="strict")
    return {"user": session.user}


@app.get("/api/me")
async def me(session: SignedIn):
    return {"user": session.user}


@app.post("/api/logout", status_code=204)
async def logout(session: SignedIn, request: Request):
    state = request.app.state
    await accounts.logout(state.db, session.token)
    state.events.logout(session.token)
    response = Response(status_code=204)
    response.delete_cookie(accounts.COOKIE_NAME, httponly=True, secure=state.settings.secure, samesite="strict")
    return response


@app.get("/api/events")
async def events(session: SignedIn, request: Request):
    events = request.app.state.events
    queue = events.subscribe(session)
    return StreamingResponse(events.stream(session, queue), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"})


@app.get("/api/link")
async def link_status(session: SignedIn, request: Request):
    return request.app.state.link.snapshot(session.user["role"] == "admin")


@app.get("/api/link/qr")
async def link_qr(session: SignedIn, request: Request):
    require_admin(session)
    qr = request.app.state.link.qr
    if qr is None:
        raise InboxError(404, "qr_unavailable")
    png = BytesIO()
    segno.make_qr(qr, error="m").save(png, kind="png", scale=6, border=4)
    return Response(png.getvalue(), media_type="image/png")


@app.get("/api/chats")
async def chats(session: SignedIn, request: Request, q: str = Query("", max_length=120),
                at: datetime | None = None, id: RowId | None = None):
    if (at is None) != (id is None) or (at is not None and at.tzinfo is None) or "\0" in q:
        raise InboxError(400, "invalid_input")
    return await request.app.state.inbox.list_chats(session.user["id"], q.strip(), at, id)


@app.get("/api/chats/{chat_id}/messages")
async def messages(chat_id: RowId, _session: SignedIn, request: Request, before: RowId | None = None):
    return await request.app.state.inbox.message_page(chat_id, before)


@app.post("/api/chats/{chat_id}/messages", status_code=202)
async def send(chat_id: RowId, form: SendForm, session: SignedIn, request: Request):
    if "\0" in form.body:
        raise InboxError(400, "invalid_input")
    state = request.app.state
    message_id = await state.inbox.enqueue(session.user["id"], chat_id, form.requestId, form.body)
    state.events.publish("inbox")
    state.wake_outbox.set()
    return {"id": message_id}


@app.post("/api/chats/{chat_id}/history", status_code=202)
async def history(chat_id: RowId, _session: SignedIn, request: Request):
    await request.app.state.transport.request_history(chat_id)
    return Response(status_code=202)


@app.post("/api/chats/{chat_id}/read", status_code=204)
async def mark_read(chat_id: RowId, form: ReadForm, session: SignedIn, request: Request):
    state = request.app.state
    if await state.inbox.mark_read(session.user["id"], chat_id, form.through):
        state.events.publish("inbox", session.user["id"])
    return Response(status_code=204)


@app.post("/api/messages/{message_id}/retry", status_code=202)
async def retry(message_id: RowId, session: SignedIn, request: Request):
    state = request.app.state
    await state.inbox.retry_outgoing(session.user["id"], message_id)
    state.events.publish("inbox")
    state.wake_outbox.set()
    return Response(status_code=202)


@app.post("/api/demo/pair", status_code=204)
async def demo_pair(session: SignedIn, request: Request):
    require_admin(session)
    transport = request.app.state.transport
    if not isinstance(transport, DemoTransport):
        raise InboxError(404, "not_found")
    await transport.pair()
    return Response(status_code=204)


@app.post("/api/demo/message", status_code=204)
async def demo_message(form: DemoMessage, session: SignedIn, request: Request):
    require_admin(session)
    transport = request.app.state.transport
    if not isinstance(transport, DemoTransport):
        raise InboxError(404, "not_found")
    await transport.inject(form.body, form.outgoing)
    return Response(status_code=204)


app.mount("/", StaticFiles(directory=ROOT / "public", html=True))


if __name__ == "__main__":
    settings = Settings.read()
    server = uvicorn.Server(uvicorn.Config(
        app, host=settings.host, port=settings.port,
        log_level=os.getenv("LOG_LEVEL", "info"), timeout_graceful_shutdown=5,
    ))
    app.state.server = server
    run_async(server.serve())
    if not server.started or not app.state.owns_database:
        raise SystemExit(1)
