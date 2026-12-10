"""The shared inbox, stored in PostgreSQL."""

from dataclasses import dataclass
from datetime import UTC, datetime

from db import Database, InboxError, fetch_all, fetch_one


@dataclass(frozen=True)
class Peer:
    # כתובת WhatsApp, שם וכתובת חלופית אם הספק מסר שתיים לאותו איש קשר.
    jid: str
    name: str | None = None
    alternate: str | None = None
    # מקור מהימן יותר מקבל עדיפות בעדכון השם.
    name_priority: int = 1

    @property
    def jids(self):
        # אוספים את הכתובות הקיימות ומחזירים כל כתובת פעם אחת.
        return list(dict.fromkeys(jid for jid in (self.jid, self.alternate) if jid))

    @property
    def kind(self):
        # סיומת g.us מציינת קבוצה ב־WhatsApp.
        return "group" if self.jid.endswith("@g.us") else "person"


@dataclass(frozen=True)
class Message:
    # פרטי ההודעה כפי שהתקבלו מהחיבור ל־WhatsApp או מההדגמה.
    chat: Peer
    provider_id: str
    body: str
    at: datetime
    # outgoing מציין אם ההודעה יצאה מהחשבון. sender מזהה שולח שנמסר, למשל חבר בקבוצה.
    outgoing: bool = False
    sender: Peer | None = None
    kind: str = "text"
    # דירוג המסירה, סימון לספירת הודעות חדשות והנתונים הגולמיים אם נשמרו.
    delivery: int = 2
    unread: bool = False
    payload: bytes | None = None


async def account(conn):
    # מחפשים את החשבון היחיד שמקושר לתיבה ואת מצב העבודה שלו.
    return await fetch_one(conn, "SELECT owner_id, mode FROM wa_account")


async def resolve_peer(conn, peer: Peer):
    """Find the contact by either WhatsApp address, merging duplicates when needed."""
    # known אוסף את הרשומות שנמצאו לפי כל הכתובות של אותו איש קשר.
    known = await fetch_all(conn, """
        SELECT DISTINCT peer_id FROM peer_jids WHERE jid = ANY(%s) ORDER BY peer_id
    """, (peer.jids,))
    # מעדיפים כתובת LID כשהיא זמינה ומשתמשים בכתובת הרגילה בשאר המקרים.
    preferred = next((jid for jid in peer.jids if jid.endswith("@lid")), peer.jid)
    if known:
        peer_id = known[0]["peer_id"]
        # אם כמה רשומות מייצגות אותו איש קשר, מאחדים אותן לתוך הראשונה.
        for duplicate in known[1:]:
            await merge_peers(conn, peer_id, duplicate["peer_id"])
    else:
        # אם הכתובות חדשות, יוצרים עבורן מזהה פנימי.
        row = await fetch_one(conn, """
            INSERT INTO peers (kind, preferred_jid) VALUES (%s, %s) RETURNING id
        """, (peer.kind, preferred))
        peer_id = row["id"]

    # כתובת LID שנמצאה עכשיו יכולה להחליף את הכתובת שנבחרה קודם.
    if preferred.endswith("@lid"):
        await conn.execute("""
            UPDATE peers SET preferred_jid = %s WHERE id = %s AND preferred_jid <> %s
        """, (preferred, peer_id, preferred))
    # מקשרים את כל הכתובות לאותו מזהה תוך שמירה על קישורים קיימים.
    await conn.execute("""
        INSERT INTO peer_jids (jid, peer_id) SELECT unnest(%s::text[]), %s
        ON CONFLICT (jid) DO NOTHING
    """, (peer.jids, peer_id))
    # מנקים את השם ובודקים שהוא קיים ושעדיפותו מצדיקה שינוי.
    if peer.name:
        name = peer.name.replace("\0", "").strip()[:180]
        if name:
            await conn.execute("""
                UPDATE peers SET name = %(name)s, name_priority = %(priority)s
                WHERE id = %(id)s AND name_priority <= %(priority)s
                  AND (name IS DISTINCT FROM %(name)s OR name_priority <> %(priority)s)
            """, {"id": peer_id, "name": name, "priority": peer.name_priority})
    return peer_id


async def merge_message(conn, keep, duplicate):
    """Combine a duplicate without losing receipts, payload, or who has read it."""
    # מעבירים את סימוני הקריאה מהעותק אל ההודעה שנשארת.
    await conn.execute("""
        INSERT INTO message_reads (user_id, message_id)
        SELECT user_id, %s FROM message_reads WHERE message_id = %s
        ON CONFLICT DO NOTHING
    """, (keep, duplicate))
    # משלבים את סטטוס המסירה ואת הנתונים החסרים לפני מחיקת העותק.
    await conn.execute("""
        UPDATE messages m SET
          delivery = GREATEST(m.delivery, old.delivery),
          unread_eligible = m.unread_eligible OR old.unread_eligible,
          payload = COALESCE(m.payload, old.payload),
          provider_jid = COALESCE(m.provider_jid, old.provider_jid),
          dispatch = CASE WHEN m.actor_id IS NOT NULL AND old.delivery > 0
                          THEN 'complete' ELSE m.dispatch END
        FROM messages old WHERE m.id = %s AND old.id = %s
    """, (keep, duplicate))
    await conn.execute("DELETE FROM messages WHERE id = %s", (duplicate,))


async def move_messages(conn, keep, old, *, by_sender=False):
    # בוחרים מראש אילו עמודות משווים לפי סוג המיזוג, שיחה או שולח.
    column, other = ("sender_id", "chat_id") if by_sender else ("chat_id", "sender_id")
    duplicates = await fetch_all(conn, f"""
        SELECT target.id AS target_id, target.actor_id AS target_actor,
               source.id AS source_id, source.actor_id AS source_actor
        FROM messages target JOIN messages source ON source.{other} = target.{other}
         AND source.outgoing = target.outgoing AND source.provider_id = target.provider_id
        WHERE target.{column} = %s AND source.{column} = %s
    """, (keep, old))
    # עוברים על הודעות כפולות שהיו נדרסות זו בזו בעת העברת המזהים.
    for row in duplicates:
        # אם רק הודעת המקור משויכת לנציג, שומרים את הרשומה שלה.
        preserve_source = row["source_actor"] and not row["target_actor"]
        if preserve_source:
            await merge_message(conn, row["source_id"], row["target_id"])
        else:
            await merge_message(conn, row["target_id"], row["source_id"])
    # כשהכפילויות טופלו, מעבירים את שאר ההודעות למזהה שנשאר.
    await conn.execute(f"UPDATE messages SET {column} = %s WHERE {column} = %s", (keep, old))


async def merge_peers(conn, keep, old):
    # קודם שומרים את השם בעל העדיפות הגבוהה ואת זמן הפעילות האחרון.
    await conn.execute("""
        UPDATE peers target SET name = source.name, name_priority = source.name_priority
        FROM peers source WHERE target.id = %s AND source.id = %s
          AND target.name_priority < source.name_priority
    """, (keep, old))
    chat = await conn.execute("""
        INSERT INTO chats (peer_id, last_activity_at)
        SELECT %s, last_activity_at FROM chats WHERE peer_id = %s
        ON CONFLICT (peer_id) DO UPDATE SET last_activity_at =
          GREATEST(chats.last_activity_at, EXCLUDED.last_activity_at)
    """, (keep, old))
    # אם למזהה הישן הייתה שיחה, מאחדים את ההודעות ואת אישורי המסירה שלה.
    if chat.rowcount:
        await move_messages(conn, keep, old)
        await conn.execute("""
            INSERT INTO wa_receipts (chat_id, provider_id, delivery)
            SELECT %s, provider_id, delivery FROM wa_receipts WHERE chat_id = %s
            ON CONFLICT (chat_id, provider_id) DO UPDATE SET delivery =
              GREATEST(wa_receipts.delivery, EXCLUDED.delivery)
        """, (keep, old))
        await conn.execute("DELETE FROM wa_receipts WHERE chat_id = %s", (old,))
        # מעדכנים הודעות קיימות לפי האישורים שהועברו לשיחה המאוחדת.
        await conn.execute("""
            UPDATE messages m SET delivery = r.delivery,
              dispatch = CASE WHEN m.actor_id IS NULL THEN NULL ELSE 'complete' END
            FROM wa_receipts r WHERE m.chat_id = %s AND r.chat_id = m.chat_id
              AND r.provider_id = m.provider_id AND m.outgoing AND m.delivery < r.delivery
        """, (keep,))
        # מזהים ישנים ממשיכים להפנות לשיחה החדשה, גם אחרי מיזוג נוסף.
        await conn.execute("UPDATE chat_redirects SET chat_id = %s WHERE chat_id = %s", (keep, old))
        await conn.execute("INSERT INTO chat_redirects (old_id, chat_id) VALUES (%s, %s)", (old, keep))
        await conn.execute("DELETE FROM chats WHERE peer_id = %s", (old,))
    # מעבירים גם הפניות לשולח ולחשבון לפני מחיקת הרשומה הישנה.
    await move_messages(conn, keep, old, by_sender=True)
    await conn.execute("UPDATE wa_account SET owner_id = %s WHERE owner_id = %s", (keep, old))
    await conn.execute("UPDATE peer_jids SET peer_id = %s WHERE peer_id = %s", (keep, old))
    await conn.execute("DELETE FROM peers WHERE id = %s", (old,))


async def touch_chat(conn, chat_id, at=None):
    # פותחים שיחה או מקדמים את זמן הפעילות רק אם התקבל זמן חדש יותר.
    await conn.execute("""
        INSERT INTO chats (peer_id, last_activity_at) VALUES (%s, COALESCE(%s, 'epoch'::timestamptz))
        ON CONFLICT (peer_id) DO UPDATE SET last_activity_at = EXCLUDED.last_activity_at
        WHERE chats.last_activity_at < EXCLUDED.last_activity_at
    """, (chat_id, at))


async def canonical_chat(conn, chat_id):
    # מזהה שמגיע מהדפדפן יכול להיות מזהה תקף או הפניה בעקבות מיזוג.
    row = await fetch_one(conn, """
        SELECT peer_id FROM chats WHERE peer_id = %(id)s
        UNION ALL SELECT chat_id FROM chat_redirects WHERE old_id = %(id)s
    """, {"id": chat_id})
    # מחזירים 404 אם המזהה לא נמצא בשתי הטבלאות.
    if row is None:
        raise InboxError(404, "chat_not_found")
    return row["peer_id"]


def display_name(name, jid):
    # משתמשים בשם השמור כשיש כזה. אחרת בונים תווית מהכתובת.
    if name:
        return name
    user, _, server = jid.partition("@")
    # כתובת של מספר טלפון מוצגת עם פלוס. לקבוצה ולאיש קשר יש תווית קצרה.
    if server == "s.whatsapp.net":
        return "+" + user
    hint = "קבוצה" if server == "g.us" else "איש קשר"
    return f"{hint} {user[-4:]}"


def timestamp_json(value):
    # מייצאים תאריך בפורמט אחיד לדפדפן, לפי UTC ובדיוק של אלפיות שנייה.
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Inbox:
    def __init__(self, db: Database):
        # כל פעולות התיבה משתמשות באותו מאגר חיבורים.
        self.db = db

    async def account_mode(self):
        # מזהים את מצב החשבון הקיים כדי להגן על ההפרדה בין הדגמה לחשבון אמיתי.
        async with self.db.transaction() as conn:
            row = await account(conn)
        return row["mode"] if row else None

    async def bind_account(self, peer, mode):
        async with self.db.transaction(write=True) as conn:
            current = await account(conn)
            # אם כבר יש חשבון, דורשים התאמה במצב העבודה ובכתובת החשבון.
            if current:
                known = await fetch_one(conn, """
                    SELECT 1 FROM peer_jids WHERE peer_id = %s AND jid = ANY(%s)
                """, (current["owner_id"], peer.jids))
                if current["mode"] != mode or known is None:
                    return False
            peer_id = await resolve_peer(conn, peer)
            # בחיבור הראשון מקשרים את החשבון לתיבה.
            if current is None:
                await conn.execute("INSERT INTO wa_account (owner_id, mode) VALUES (%s, %s)", (peer_id, mode))
            return True

    async def save_peers(self, peers, *, as_chats=False, activity_at=None):
        async with self.db.transaction(write=True) as conn:
            # עוברים על אנשי הקשר ושומרים שיחה לכל אחד כשנדרש.
            for peer in peers:
                peer_id = await resolve_peer(conn, peer)
                if as_chats:
                    await touch_chat(conn, peer_id, activity_at)

    async def save_messages(self, messages):
        async with self.db.transaction(write=True) as conn:
            # עוברים על ההודעות ומוצאים לכל אחת שיחה ושולח.
            for message in messages:
                chat_id = await resolve_peer(conn, message.chat)
                await touch_chat(conn, chat_id)
                # בהודעה יוצאת השולח הוא חשבון ה־WhatsApp המקושר.
                if message.outgoing:
                    owner = await account(conn)
                    # הודעה יוצאת ללא חשבון מקושר נדחית עד להשלמת החיבור.
                    if owner is None:
                        raise InboxError(409, "not_linked")
                    sender_id = owner["owner_id"]
                elif message.sender:
                    # בקבוצה השולח יכול להיות שונה מהשיחה. מעדכנים מזהה אחרי מיזוג אפשרי.
                    sender_id = await resolve_peer(conn, message.sender)
                    chat_id = await canonical_chat(conn, chat_id)
                else:
                    # בשיחה פרטית ההודעה הנכנסת מגיעה מאיש הקשר של השיחה.
                    sender_id = chat_id
                await self._save_message(conn, chat_id, sender_id, message)

    async def _save_message(self, conn, chat_id, sender_id, message):
        # שומרים הודעה חדשה או משלימים פרטים בעותק קיים לפי מזהה הספק.
        # אם אישור המסירה הגיע קודם, משלבים אותו כבר בזמן השמירה.
        row = await fetch_one(conn, """
            INSERT INTO messages (
                chat_id, sender_id, provider_id, provider_jid, outgoing, kind, body,
                occurred_at, payload, delivery, unread_eligible
            ) VALUES (
                %(chat)s, %(sender)s, %(provider)s, %(jid)s, %(outgoing)s, %(kind)s,
                %(body)s, %(at)s, %(payload)s, GREATEST(%(delivery)s::smallint, CASE
                    WHEN %(outgoing)s THEN COALESCE((
                        SELECT delivery FROM wa_receipts WHERE chat_id = %(chat)s AND provider_id = %(provider)s
                    ), 0) ELSE 0 END
                ), %(unread)s
            )
            ON CONFLICT (chat_id, provider_id, outgoing, sender_id) DO UPDATE SET
                delivery = GREATEST(messages.delivery, EXCLUDED.delivery),
                unread_eligible = messages.unread_eligible OR EXCLUDED.unread_eligible,
                payload = COALESCE(EXCLUDED.payload, messages.payload),
                provider_jid = COALESCE(messages.provider_jid, EXCLUDED.provider_jid),
                dispatch = CASE WHEN messages.actor_id IS NOT NULL AND EXCLUDED.delivery > 0
                           THEN 'complete' ELSE messages.dispatch END
            RETURNING occurred_at
        """, {
            "chat": chat_id, "sender": sender_id, "provider": message.provider_id, "jid": message.chat.jid,
            "outgoing": message.outgoing, "kind": message.kind, "body": message.body.replace("\0", ""),
            "at": message.at, "payload": message.payload, "delivery": message.delivery, "unread": message.unread,
        })
        # זמן ההודעה משפיע על המיקום של השיחה ברשימה.
        await touch_chat(conn, chat_id, row["occurred_at"])

    async def save_receipts(self, peer, provider_ids, delivery):
        async with self.db.transaction(write=True) as conn:
            chat_id = await resolve_peer(conn, peer)
            await touch_chat(conn, chat_id)
            # שומרים את דירוג המסירה הגבוה לכל מזהה הודעה, גם אם ההודעה עוד לא נרשמה.
            await conn.execute("""
                INSERT INTO wa_receipts (chat_id, provider_id, delivery)
                SELECT %s, unnest(%s::text[]), %s
                ON CONFLICT (chat_id, provider_id) DO UPDATE SET delivery =
                  GREATEST(wa_receipts.delivery, EXCLUDED.delivery)
            """, (chat_id, provider_ids, delivery))
            # מקדמים הודעות יוצאות קיימות כשהאישור מוסיף מידע חדש.
            await conn.execute("""
                UPDATE messages SET delivery = %(delivery)s,
                  dispatch = CASE WHEN actor_id IS NULL THEN NULL ELSE 'complete' END
                WHERE chat_id = %(chat)s AND provider_id = ANY(%(ids)s) AND outgoing
                  AND delivery < %(delivery)s
            """, {"chat": chat_id, "ids": provider_ids, "delivery": delivery})

    async def list_chats(self, user_id, search, before_at, before_id, limit=60):
        # מחפשים לפי שם או כתובת ועוברים בין דפים לפי הזמן ומזהה השיחה.
        # לכל שיחה מצרפים את ההודעה האחרונה ואת כמות ההודעות שהנציג טרם קרא.
        async with self.db.transaction() as conn:
            rows = await fetch_all(conn, """
                WITH page AS (
                    SELECT c.peer_id AS id, p.kind, p.name, c.last_activity_at AS activity_at,
                      COALESCE((SELECT jid FROM peer_jids WHERE peer_id = p.id
                        AND jid LIKE '%%@s.whatsapp.net' LIMIT 1), p.preferred_jid) AS jid
                    FROM chats c JOIN peers p ON p.id = c.peer_id
                    WHERE (%(search)s = '' OR strpos(lower(COALESCE(p.name, '')), lower(%(search)s)) > 0
                      OR EXISTS (SELECT 1 FROM peer_jids a WHERE a.peer_id = p.id AND strpos(a.jid, %(search)s) > 0))
                    AND (%(at)s::timestamptz IS NULL OR
                        (c.last_activity_at, c.peer_id) < (%(at)s::timestamptz, %(id)s::bigint))
                    ORDER BY c.last_activity_at DESC, c.peer_id DESC LIMIT %(limit)s
                )
                SELECT page.*, latest.body, latest.kind AS message_kind, latest.outgoing,
                  (SELECT count(*) FROM messages m WHERE m.chat_id = page.id AND m.unread_eligible AND NOT EXISTS (
                    SELECT 1 FROM message_reads r WHERE r.user_id = %(user)s AND r.message_id = m.id)) AS unread
                FROM page LEFT JOIN LATERAL (
                    SELECT body, kind, outgoing FROM messages WHERE chat_id = page.id
                    ORDER BY occurred_at DESC, id DESC LIMIT 1
                ) latest ON true ORDER BY page.activity_at DESC, page.id DESC
            """, {"user": user_id, "search": search, "at": before_at, "id": before_id, "limit": limit + 1})
        # עוברים על שורות הדף ומכינים את השדות שהדפדפן מצפה לקבל.
        page = [
            {"id": str(row["id"]), "name": display_name(row["name"], row["jid"]), "kind": row["kind"],
             "activityAt": timestamp_json(row["activity_at"]), "body": row["body"],
             "messageKind": row["message_kind"], "outgoing": row["outgoing"], "unread": row["unread"]}
            for row in rows[:limit]
        ]
        # שורה נוספת מעבר למגבלה מעידה שיש עוד שיחות בדף הבא.
        next_page = None
        if len(rows) > limit:
            # שומרים במצביע לדף הבא את מלוא דיוק הזמן של המסד.
            next_page = {"at": rows[limit - 1]["activity_at"].isoformat(), "id": page[-1]["id"]}
        return {"chats": page, "next": next_page}

    async def message_page(self, chat_id, before, limit=50):
        async with self.db.transaction() as conn:
            # כל הקריאות בדף משתמשות באותה תמונת מצב של המסד.
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            chat_id = await canonical_chat(conn, chat_id)
            peer = await fetch_one(conn, "SELECT name, preferred_jid, kind FROM peers WHERE id = %s", (chat_id,))
            # טוענים הודעות מהאחרונה אחורה. before קובע מאיזו הודעה להמשיך.
            rows = await fetch_all(conn, """
                SELECT m.id, m.body, m.kind, m.outgoing, m.occurred_at, m.delivery, m.dispatch, m.actor_id,
                  p.name AS sender_name, p.preferred_jid AS sender_jid, u.display_name AS actor,
                  (SELECT max(id) FROM messages WHERE chat_id = %(chat)s) AS high_water
                FROM messages m JOIN peers p ON p.id = m.sender_id LEFT JOIN team_users u ON u.id = m.actor_id
                WHERE m.chat_id = %(chat)s AND (%(before)s::bigint IS NULL OR
                  (m.occurred_at, m.id) < (SELECT occurred_at, id FROM messages WHERE chat_id = %(chat)s AND id = %(before)s))
                ORDER BY m.occurred_at DESC, m.id DESC LIMIT %(limit)s
            """, {"chat": chat_id, "before": before, "limit": limit + 1})
        # through משמש גבול לסימון קריאה, ו־next מצביע לדף היסטוריה קודם.
        # עוברים על ההודעות מהישנה לחדשה כדי להציג אותן בסדר כרונולוגי.
        return {
            "chat": {"id": str(chat_id), "name": display_name(peer["name"], peer["preferred_jid"]), "kind": peer["kind"]},
            "through": str(rows[0]["high_water"]) if rows else None,
            "next": str(rows[limit - 1]["id"]) if len(rows) > limit else None,
            "messages": [
                {"id": str(row["id"]), "body": row["body"], "kind": row["kind"], "outgoing": row["outgoing"],
                 "at": timestamp_json(row["occurred_at"]), "delivery": row["delivery"], "dispatch": row["dispatch"],
                 "actor": row["actor"], "actorId": str(row["actor_id"]) if row["actor_id"] else None,
                 "sender": display_name(row["sender_name"], row["sender_jid"])}
                for row in reversed(rows[:limit])
            ],
        }

    async def mark_read(self, user_id, chat_id, through):
        # מסמנים לנציג הזה את ההודעות החדשות עד למזהה שהוצג בדפדפן.
        async with self.db.transaction(write=True) as conn:
            chat_id = await canonical_chat(conn, chat_id)
            result = await conn.execute("""
                INSERT INTO message_reads (user_id, message_id)
                SELECT %s, id FROM messages WHERE chat_id = %s AND id <= %s AND unread_eligible
                ON CONFLICT DO NOTHING
            """, (user_id, chat_id, through))
            # התוצאה מסמנת אם נוסף לפחות סימון קריאה אחד.
            return bool(result.rowcount)

    async def history_anchor(self, chat_id):
        # ההודעה המוקדמת ביותר עם מזהה ספק משמשת לבקשת היסטוריה קודמת.
        async with self.db.transaction() as conn:
            chat_id = await canonical_chat(conn, chat_id)
            return await fetch_one(conn, """
                SELECT m.chat_id, COALESCE(m.provider_jid, p.preferred_jid) AS jid,
                  m.provider_id, m.outgoing, m.occurred_at
                FROM messages m JOIN peers p ON p.id = m.chat_id
                WHERE m.chat_id = %s AND m.delivery > 0
                ORDER BY m.occurred_at, m.id LIMIT 1
            """, (chat_id,))

    async def enqueue(self, actor_id, chat_id, request_id, body):
        async with self.db.transaction(write=True) as conn:
            chat_id = await canonical_chat(conn, chat_id)
            # מזהה קבוע מהדפדפן מאפשר לזהות ניסיון חוזר של אותה בקשה.
            queued = await fetch_one(conn, """
                SELECT id, chat_id, body FROM messages WHERE actor_id = %s AND request_id = %s
            """, (actor_id, request_id))
            # מחזירים את ההודעה הקיימת רק אם השיחה והתוכן תואמים.
            if queued:
                if queued["chat_id"] != chat_id or queued["body"] != body:
                    raise InboxError(409, "request_conflict")
                return str(queued["id"])

            # השליחה זקוקה לחשבון מקושר כדי לזהות את שולח ההודעה.
            owner = await account(conn)
            if owner is None:
                raise InboxError(409, "not_linked")
            now = datetime.now(UTC)
            await touch_chat(conn, chat_id, now)
            # שומרים את ההודעה בתור עם מזהה זמני עד לקבלת מזהה מ־WhatsApp.
            row = await fetch_one(conn, """
                INSERT INTO messages (chat_id, sender_id, provider_id, outgoing, kind,
                  body, delivery, occurred_at, actor_id, request_id, dispatch)
                VALUES (%s, %s, %s, TRUE, 'text', %s, 0, %s, %s, %s, 'queued') RETURNING id
            """, (chat_id, owner["owner_id"], f"queued-{actor_id}-{request_id}", body, now, actor_id, request_id))
            return str(row["id"])

    async def claim_outgoing(self):
        # לוקחים את ההודעה הממתינה הראשונה שזמינה ומסמנים שהשליחה התחילה.
        async with self.db.transaction(write=True) as conn:
            return await fetch_one(conn, """
                WITH next AS (
                    SELECT id FROM messages WHERE dispatch = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
                )
                UPDATE messages m SET dispatch = 'sending' FROM next, peers p
                WHERE m.id = next.id AND p.id = m.chat_id
                RETURNING m.id, m.body, p.preferred_jid AS jid
            """)

    async def register_sent(self, message_id, provider_id, jid):
        async with self.db.transaction(write=True) as conn:
            # מצרפים למזהה המקומי את מזהה ההודעה שהגיע מ־WhatsApp.
            message = await fetch_one(conn, "SELECT chat_id, sender_id FROM messages WHERE id = %s", (message_id,))
            values = {
                "id": message_id, "chat": message["chat_id"], "sender": message["sender_id"],
                "provider": provider_id, "jid": jid,
            }
            # בודקים אם אותה הודעה כבר הגיעה בחזרה דרך אירוע מ־WhatsApp.
            echo = await fetch_one(conn, """
                SELECT id FROM messages WHERE chat_id = %(chat)s AND sender_id = %(sender)s
                  AND provider_id = %(provider)s AND outgoing AND id <> %(id)s
            """, values)
            # אם נשמר עותק, מעבירים את פרטיו לרשומה שמשויכת לנציג.
            if echo:
                await merge_message(conn, message_id, echo["id"])
            # מסיימים את השליחה וכוללים אישור מסירה שכבר הגיע, אם קיים.
            await conn.execute("""
                UPDATE messages SET provider_id = %(provider)s, provider_jid = %(jid)s, dispatch = 'complete',
                  delivery = GREATEST(delivery, 1, COALESCE((SELECT delivery FROM wa_receipts
                    WHERE chat_id = %(chat)s AND provider_id = %(provider)s), 0))
                WHERE id = %(id)s
            """, values)

    async def set_dispatch(self, message_id, status):
        # משנים סטטוס רק אם ההודעה עדיין באמצע שליחה.
        async with self.db.transaction() as conn:
            await conn.execute("UPDATE messages SET dispatch = %s WHERE id = %s AND dispatch = 'sending'", (status, message_id))

    async def recover_outgoing(self):
        # בהפעלה מחדש לא ידוע אם שליחה שנקטעה הושלמה אצל WhatsApp.
        async with self.db.transaction() as conn:
            await conn.execute("UPDATE messages SET dispatch = 'uncertain' WHERE dispatch = 'sending'")

    async def retry_outgoing(self, user_id, message_id):
        # הנציג שיצר את ההודעה יכול להחזיר אותה לתור אם תוצאת השליחה לא ידועה.
        async with self.db.transaction() as conn:
            result = await conn.execute("""
                UPDATE messages SET dispatch = 'queued'
                WHERE id = %s AND actor_id = %s AND dispatch = 'uncertain'
            """, (message_id, user_id))
            # אם תנאי הבעלות והסטטוס לא התקיימו, אין עדכון והבקשה נדחית.
            if not result.rowcount:
                raise InboxError(409, "retry_unavailable")
