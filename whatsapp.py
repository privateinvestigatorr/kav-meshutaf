"""The WhatsApp connection, local demo, and outgoing message worker."""

import asyncio
import logging
import re
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from neonize.client import NewClient
from neonize.events import (
    AppStateSyncCompleteEv, ClientOutdatedEv, ConnectedEv, ConnectFailureEv, DisconnectedEv,
    HistorySyncEv, LoggedOutEv, MessageEv, ReceiptEv, StreamReplacedEv, TemporaryBanEv,
)
from neonize.proto.waCompanionReg.WAWebProtobufsCompanionReg_pb2 import DeviceProps
from neonize.proto.waE2E.WAWebProtobufsE2E_pb2 import Message as WhatsAppMessage
from neonize.utils import build_jid

from db import InboxError, retry_database
from inbox import Message, Peer

log = logging.getLogger(__name__)
# האירוע בשם הזה מציין ש־WhatsApp סיים לייבא את אנשי הקשר למכשיר.
CONTACTS_APP_STATE = "critical_unblock_low"


class Link:
    """Connection state for the panel and its QR screen."""

    def __init__(self, mode, linked, notify):
        # שומרים את מצב החיבור ואת הפונקציה שמודיעה לפאנל על שינוי.
        self.mode = mode
        self.linked = linked
        self.notify = notify
        self.phase = "connecting"
        # מספר הגרסה מאפשר לדפדפן לבקש תמונת QR חדשה כשהקוד מתחלף.
        self.qr = None
        self.qr_version = 0
        self.problem = None
        self.history = {"phase": "idle", "progress": None}

    @property
    def online(self):
        return self.phase == "connected"

    def update(self, phase, *, qr=None, problem=None, linked=None):
        # מעלים את גרסת ה־QR רק אם התוכן שלו השתנה.
        if qr != self.qr:
            self.qr_version += 1
        self.phase, self.qr, self.problem = phase, qr, problem
        # כשלא התקבל ערך חדש שומרים את המידע הקודם על שיוך החשבון.
        if linked is not None:
            self.linked = linked
        self.notify()

    def history_progress(self, phase, progress=None):
        # מעדכנים את הפאנל בשלב שבו נמצא ייבוא ההודעות.
        self.history = {"phase": phase, "progress": progress}
        self.notify()

    def snapshot(self, show_qr):
        # רק פאנל עם הרשאה מקבל את גרסת ה־QR לצורך טעינת התמונה.
        return {
            "mode": self.mode, "linked": self.linked, "phase": self.phase, "problem": self.problem,
            "qrVersion": self.qr_version if show_qr and self.qr else None, "history": self.history,
        }


def normalized_jid(value):
    # ממירים כתובת WhatsApp ממחרוזת או מאובייקט לפורמט אחיד לשמירה.
    text = value if isinstance(value, str) else f"{value.User}@{value.Server}"
    user, _, server = text.partition("@")
    # מסירים את סיומת המכשיר ומאחדים שמות ישנים של שרתים.
    user = user.split(":", 1)[0]
    server = {"c.us": "s.whatsapp.net", "hosted": "s.whatsapp.net", "hosted.lid": "lid"}.get(server, server)
    # מקבלים כתובות תקינות של אנשי קשר, מזהים פנימיים וקבוצות.
    if re.fullmatch(r"[A-Za-z0-9_-]{1,100}", user) and server in {"s.whatsapp.net", "lid", "g.us"}:
        return user + "@" + server
    return None


def peer_from(jid, alternate="", name=None, priority=1):
    # אותו איש קשר יכול להופיע גם כמספר טלפון וגם כמזהה פנימי.
    primary = normalized_jid(jid)
    other = normalized_jid(alternate)
    # משתמשים במזהה החלופי אם הכתובת הראשית חסרה או לא תקינה.
    if not primary:
        return Peer(other, name, name_priority=priority) if other else None
    if other:
        servers = {primary.split("@")[1], other.split("@")[1]}
        # מחברים בין שני מזהים רק כשהם מסוג מספר טלפון ומזהה פנימי.
        if servers != {"s.whatsapp.net", "lid"}:
            other = None
    return Peer(primary, name, other, priority)


def chat_from(source, name=None):
    # בהודעה יוצאת כתובת הצד השני היא של המקבל, ובהודעה נכנסת של השולח.
    alternate = source.RecipientAlt if source.IsFromMe else source.SenderAlt
    return peer_from(source.Chat, alternate, name)


def to_jid(text):
    # מחזירים את הכתובת מהמסד למבנה שספריית WhatsApp מקבלת.
    user, server = text.split("@", 1)
    return build_jid(user, server)


def whatsapp_time(timestamp):
    # מסננים זמני הודעה ריקים או חריגים לפני ההמרה ל־UTC.
    if 0 < timestamp < 4_102_444_800:
        return datetime.fromtimestamp(timestamp, UTC)
    return None


# מתרגמים את שמות השדות של WhatsApp לסוגי הודעות שהפאנל מכיר.
MEDIA_TYPES = {
    "imageMessage": "image", "videoMessage": "video", "ptvMessage": "video",
    "audioMessage": "audio", "documentMessage": "document", "stickerMessage": "sticker",
    "contactMessage": "contact", "contactsArrayMessage": "contact", "locationMessage": "location",
    "liveLocationMessage": "location", "pollCreationMessage": "poll", "pollCreationMessageV2": "poll",
    "pollCreationMessageV3": "poll", "reactionMessage": "reaction", "eventMessage": "event",
}

# חלק מההודעות נמצאות בתוך שדה נוסף, למשל הודעה עם כיתוב או עריכה.
MESSAGE_WRAPPERS = (
    "deviceSentMessage", "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2",
    "viewOnceMessageV2Extension", "documentWithCaptionMessage", "editedMessage",
)


def message_content(content):
    # פותחים עד חמש שכבות שעוטפות את תוכן ההודעה.
    for _ in range(5):
        wrapper = next((
            name for name in MESSAGE_WRAPPERS
            if name in content.DESCRIPTOR.fields_by_name and content.HasField(name)
        ), None)
        # כשהגענו לתוכן עצמו, עוברים לקרוא את הטקסט או המדיה שלו.
        if wrapper is None:
            break
        content = getattr(content, wrapper).message
    # בודקים את שני השדות שבהם WhatsApp שולח הודעות טקסט.
    if content.conversation:
        return "text", content.conversation
    if content.HasField("extendedTextMessage"):
        return "text", content.extendedTextMessage.text
    # מחפשים שדה הודעה נוסף ומדלגים על הודעות מערכת.
    for field, value in content.ListFields():
        if "Message" not in field.name or field.name in {"protocolMessage", "senderKeyDistributionMessage"}:
            continue
        kind = MEDIA_TYPES.get(field.name, "other")
        # משתמשים בכיתוב הראשון הזמין, למשל שם קובץ או תיאור תמונה.
        for attribute in ("caption", "displayName", "fileName", "name", "text"):
            body = getattr(value, attribute, None)
            if isinstance(body, str) and body:
                return kind, body
        return kind, ""
    return None


def make_message(chat, provider_id, content, timestamp, outgoing, *, sender=None, delivery=0, live=False):
    # שומרים רק אירוע שיש לו שיחה, מזהה תקין ותוכן שאפשר להציג.
    if chat is None or not provider_id or len(provider_id) > 160 or "\0" in provider_id:
        return None
    parsed = message_content(content)
    if parsed is None:
        return None
    kind, body = parsed
    # רק הודעה נכנסת בזמן אמת נכנסת למונה ההודעות שלא נקראו.
    return Message(
        chat, provider_id, body, whatsapp_time(timestamp) or datetime.now(UTC),
        outgoing=outgoing, sender=sender, kind=kind,
        delivery=max(delivery, 1 if outgoing else 2), unread=live and not outgoing,
        payload=content.SerializeToString(),
    )


def live_message(event):
    # באירוע חי לוקחים את השיחה והשולח מהפרטים שסיפק WhatsApp.
    info = event.Info
    source = info.MessageSource
    chat = chat_from(source, info.Pushname if not source.IsFromMe and not source.IsGroup else None)
    sender = peer_from(source.Sender, source.SenderAlt, info.Pushname) if source.IsGroup else None
    return make_message(chat, info.ID, event.Message, info.Timestamp, source.IsFromMe, sender=sender, live=True)


def history_message(web_message, conversation):
    # מדלגים על רשומת היסטוריה שאין בה תוכן של הודעה.
    key = web_message.key
    if not web_message.HasField("message"):
        return None
    jid = normalized_jid(key.remoteJID)
    # אם ההודעה הגיעה עם מזהה חלופי מוכר, שומרים גם את המזהה המקורי.
    if jid and jid in conversation.jids and jid != conversation.jid:
        chat = Peer(jid, conversation.name, conversation.jid, conversation.name_priority)
    else:
        chat = conversation
    sender = None
    # בקבוצה משייכים לכל הודעה את המשתתף ששלח אותה.
    if chat.kind == "group":
        participant = key.participant or web_message.participant
        sender = peer_from(participant, name=web_message.pushName)
    # ההיסטוריה משתמשת במספרי סטטוס אחרים, לכן ממירים לסולם המקומי.
    delivery = min(max(web_message.status - 1, 0), 3)
    return make_message(chat, key.ID, web_message.message, web_message.messageTimestamp,
                        key.fromMe, sender=sender, delivery=delivery)


def read_contacts(client):
    contacts = []
    # עוברים על פנקס הכתובות ומעדיפים את השם המלא אם הוא קיים.
    for contact in client.contact.get_all_contacts():
        info = contact.Info
        name = info.FullName or info.FirstName or info.PushName
        contacts.append(peer_from(contact.JID, name=name, priority=3))
    return contacts


def read_groups(client):
    # בונים רשומה לכל קבוצה שהחשבון כבר הצטרף אליה.
    return [peer_from(group.JID, name=group.GroupName.Name, priority=2)
            for group in client.get_joined_groups()]


class WhatsAppTransport:
    def __init__(self, inbox, link, changed, session_file):
        # inbox שומר את הנתונים, ו־changed מסמן לפאנל שהתיבה השתנתה.
        self.inbox = inbox
        self.link = link
        self.changed = changed
        # קובץ החיבור מאפשר להשתמש שוב באותו מכשיר מקושר.
        self.session_file = session_file
        self.client = None
        self.verified_client = None
        # אירועי הספרייה ממתינים כאן לפני עיבוד. התור הזה נמצא בזיכרון.
        self.events = asyncio.Queue()
        self.receiver = self.connector = self.directory = self.qr_timeout = None
        self.stopping = False
        # זוכרים עד מתי לחכות לפני שאפשר לבקש שוב היסטוריה לאותה שיחה.
        self.history_requests = {}

    async def start(self):
        # פותחים את החיבור ואת עיבוד האירועים בשתי משימות רקע.
        self.session_file.parent.mkdir(parents=True, exist_ok=True)
        self.receiver = asyncio.create_task(self.receive_events())
        self.connector = asyncio.create_task(self.connect())

    async def stop(self):
        # קודם עוצרים קבלת אירועים מ־WhatsApp ונותנים לתור זמן להתרוקן.
        self.stopping = True
        if self.client:
            await asyncio.to_thread(self.client.stop)
        try:
            await asyncio.wait_for(self.events.join(), timeout=5)
        except TimeoutError:
            log.warning("WhatsApp events were still pending during shutdown")
        tasks = [task for task in (self.receiver, self.connector, self.directory, self.qr_timeout) if task]
        # עוברים על משימות הרקע ומבטלים את אלה שנותרו בזמן סגירת השרת.
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def connect(self):
        # מחברים בפרופיל של אפליקציית מחשב ומבקשים סנכרון היסטוריה מלא.
        loop = asyncio.get_running_loop()
        props = DeviceProps(os="Team Inbox", platformType=DeviceProps.DESKTOP, requireFullSync=True)
        # מתחילים בהמתנה קצרה ומגדילים אותה אם חיבור טרי ממשיך להיכשל.
        wait = 1
        while not self.stopping:
            # מזהה נפרד לכל ניסיון מונע מהלקוח הישן לעצור בטעות את החדש.
            client = self.client = NewClient(str(self.session_file), props=props, uuid=uuid4().hex)

            # הפונקציות של Neonize מעבירות את האירועים לתור של השרת.
            @client.event.qr
            def on_qr(_client, raw):
                loop.call_soon_threadsafe(self.events.put_nowait, (_client, "qr", raw))

            def on_event(source, event):
                loop.call_soon_threadsafe(self.events.put_nowait, (source, "event", event))

            # רושמים את אותה פונקציית קליטה לכל סוג אירוע שהשרת צריך.
            for event_type in (ConnectedEv, DisconnectedEv, LoggedOutEv, StreamReplacedEv, ClientOutdatedEv,
                               TemporaryBanEv, ConnectFailureEv, HistorySyncEv, MessageEv, ReceiptEv,
                               AppStateSyncCompleteEv):
                client.event(event_type)(on_event)

            # מריצים את הקריאה החוסמת בתהליכון רקע כדי שהשרת ימשיך לטפל בבקשות.
            try:
                await asyncio.to_thread(client.connect)
            except Exception as error:
                log.warning("WhatsApp connection ended: %s", type(error).__name__)
            finally:
                await asyncio.to_thread(client.stop)
            await self.events.join()
            # אחרי חסימה או כיבוי מפסיקים לנסות עד להפעלה חדשה.
            if self.stopping or self.link.phase == "blocked":
                return
            # חיבור מאומת או קוד סריקה שהוצג מצדיקים ניסיון נוסף מהר יותר.
            if self.verified_client is client or self.link.phase == "scan":
                wait = 1
            self.link.update("reconnecting")
            await asyncio.sleep(wait)
            wait = min(wait * 2, 30)

    async def receive_events(self):
        # לוקחים מהתור אירוע אחד בכל פעם ומעבדים אותו לפי סדר הקליטה.
        while True:
            client, kind, event = await self.events.get()
            try:
                # מעבדים רק אירועים מהחיבור הנוכחי.
                if client is self.client:
                    await self.handle_event(client, kind, event)
            except Exception:
                log.exception("Could not handle a WhatsApp event")
            finally:
                # משחררים את ההמתנה לתור גם אם עיבוד האירוע נכשל.
                self.events.task_done()

    async def handle_event(self, client, kind, event):
        # הודעות וקבלות יכולות להמתין בתור גם אחרי ניתוק. שומרים אותן לאחר אימות החשבון.
        if isinstance(event, (MessageEv, HistorySyncEv, ReceiptEv)):
            if self.link.phase != "blocked" and await self.verify_account(client):
                await self.save_event(event)
            return
        if self.stopping or self.link.phase == "blocked":
            return

        # כל קוד סריקה חדש מחליף גם את טיימר התוקף של הקוד הקודם.
        if kind == "qr":
            self.link.update("scan", qr=event)
            if self.qr_timeout:
                self.qr_timeout.cancel()
            self.qr_timeout = asyncio.create_task(self.refresh_expired_qr(client))
        elif isinstance(event, ConnectedEv):
            await self.on_connected(client)
        elif isinstance(event, AppStateSyncCompleteEv):
            # מרעננים את הרשימה לאחר שהספרייה סיימה לייבא אנשי קשר.
            if event.Name == CONTACTS_APP_STATE and self.link.online:
                self.schedule_directory_sync(client)
        elif isinstance(event, DisconnectedEv):
            self.link.update("reconnecting")
        elif isinstance(event, LoggedOutEv):
            # מסיימים את החיבור הנוכחי כדי שהלולאה תוכל לפתוח ניסיון חדש.
            self.link.update("reconnecting")
            await asyncio.to_thread(client.stop)
        elif isinstance(event, (StreamReplacedEv, ClientOutdatedEv, TemporaryBanEv, ConnectFailureEv)):
            # כשנדרש טיפול, עוצרים ומציגים בפאנל את הסיבה המתאימה.
            problem = "session_replaced" if isinstance(event, StreamReplacedEv) else "link_rejected"
            self.link.update("blocked", problem=problem)
            await asyncio.to_thread(client.stop)

    async def refresh_expired_qr(self, client):
        # לפעמים Neonize נשאר בהמתנה אחרי שפג תוקף הקוד האחרון.
        await asyncio.sleep(70)
        # עוצרים רק אם אותו חיבור עדיין מחכה לסריקה ראשונה.
        if client is self.client and self.link.phase == "scan" and client.me is None:
            await asyncio.to_thread(client.stop)

    async def save_event(self, event):
        # מנתבים הודעה, היסטוריה או קבלה לפעולת השמירה שמתאימה לה.
        if isinstance(event, MessageEv):
            message = live_message(event)
            if message:
                # מעדכנים את הפאנל אחרי שהשמירה הסתיימה.
                await retry_database(self.inbox.save_messages, [message])
                self.changed()
        elif isinstance(event, HistorySyncEv):
            await self.save_history(event.Data)
        elif isinstance(event, ReceiptEv):
            await self.save_receipt(event)

    async def verify_account(self, client):
        # משתמשים באימות שכבר בוצע לאותו חיבור.
        if client is self.verified_client:
            return True
        # מחכים ש־Neonize יספק את פרטי החשבון לפני ששומרים אירועים.
        device = client.me
        if device is None:
            return False
        owner = peer_from(device.JID, device.LID, device.PushName or device.BussinessName, 3)
        if owner is not None and await retry_database(self.inbox.bind_account, owner, "whatsapp"):
            self.verified_client = client
            return True
        # חיבור לחשבון אחר נחסם כדי לשמור על השיוך של התיבה הקיימת.
        self.link.update("blocked", problem="different_account")
        await asyncio.to_thread(client.stop)
        return False

    async def on_connected(self, client):
        # מעבירים את הפאנל למצב מחובר רק אחרי אימות החשבון.
        if not await self.verify_account(client):
            return
        if self.qr_timeout:
            self.qr_timeout.cancel()
        # בחיבור ראשון מסמנים שמחכים לייבוא ההודעות הקודמות.
        if not self.link.linked and self.link.history["phase"] == "idle":
            self.link.history_progress("waiting")
        self.link.update("connected", linked=True)
        self.schedule_directory_sync(client)

    def schedule_directory_sync(self, client):
        # מבטלים את משימת הסנכרון הקודמת לפני פתיחת משימה חדשה.
        if self.directory:
            self.directory.cancel()
        self.directory = asyncio.create_task(self.save_contacts_and_groups(client))

    async def save_contacts_and_groups(self, client):
        # מסנכרנים אנשי קשר וקבוצות בנפרד כדי שכשל באחד לא יעצור את השני.
        for name, load_peers, as_chats in (("contacts", read_contacts, False), ("groups", read_groups, True)):
            try:
                peers = await asyncio.to_thread(load_peers, client)
                # מוודאים שהחיבור עדיין פעיל אחרי טעינת הרשימה.
                if self.stopping or client is not self.client or not self.link.online:
                    return
                await retry_database(self.inbox.save_peers, [peer for peer in peers if peer], as_chats=as_chats)
                self.changed()
            except Exception as error:
                log.warning("Could not sync WhatsApp %s: %s", name, type(error).__name__)

    async def save_history(self, history):
        # מציגים התקדמות רק בסוגי הייבוא שנועדו לעדכן את הפאנל.
        shows_progress = history.syncType in {history.INITIAL_BOOTSTRAP, history.RECENT, history.FULL}
        progress = history.progress if history.HasField("progress") else None
        if shows_progress:
            self.link.history_progress("receiving", progress)
        # מאחדים מיפויי כתובות ושמות שהתקבלו בחלקים שונים של ההיסטוריה.
        contacts = [peer_from(row.lidJID, row.pnJID) for row in history.phoneNumberToLidMappings]
        contacts.extend(peer_from(row.lidJID, row.pnJID, row.fullName or row.firstName, 3)
                        for row in history.inlineContacts)
        contacts.extend(peer_from(row.ID, name=row.pushname) for row in history.pushnames)
        contacts = [peer for peer in contacts if peer]
        # כותבים את אנשי הקשר בקבוצות של עד מאה רשומות.
        for start in range(0, len(contacts), 100):
            await retry_database(self.inbox.save_peers, contacts[start:start + 100])
        # שומרים כל שיחה עם המזהה החלופי וזמן הפעילות לפני ייבוא ההודעות שלה.
        for conversation in history.conversations:
            jid = normalized_jid(conversation.ID)
            if not jid:
                continue
            other = conversation.pnJID if jid.endswith("@lid") else conversation.lidJID
            chat = peer_from(jid, other, conversation.displayName or conversation.name, 2)
            activity = whatsapp_time(conversation.conversationTimestamp or conversation.lastMsgTimestamp)
            await retry_database(self.inbox.save_peers, [chat], as_chats=True, activity_at=activity)
            messages = []
            # עוברים על הודעות השיחה ובונים רשומות מההודעות התקינות.
            for row in conversation.messages:
                message = history_message(row.message, chat)
                if message is not None:
                    messages.append(message)
            # גם את ההודעות שולחים למסד במנות של עד מאה.
            for start in range(0, len(messages), 100):
                await retry_database(self.inbox.save_messages, messages[start:start + 100])
            self.changed()
        # סוגרים את תצוגת הייבוא אם דווח על סיום או שאין אחוז התקדמות.
        if shows_progress and (progress is None or progress >= 100):
            self.link.history_progress("received")

    async def save_receipt(self, event):
        # ממפים את הקבלה לסטטוס מקומי ומסירים מזהי הודעות כפולים או פגומים.
        delivery = {ReceiptEv.DELIVERED: 2, ReceiptEv.READ: 3, ReceiptEv.PLAYED: 3}.get(event.Type)
        peer = chat_from(event.MessageSource)
        ids = list(dict.fromkeys(message_id for message_id in event.MessageIDs
                                 if 0 < len(message_id) <= 160 and "\0" not in message_id))
        # עדכון נשמר כשיש סטטוס מוכר, שיחה ולפחות הודעה מזוהה אחת.
        if delivery and peer and ids:
            await retry_database(self.inbox.save_receipts, peer, ids, delivery)
            self.changed()

    async def send(self, item):
        # בונים בקשת שליחת טקסט ומחזירים את המזהה שהתקבל מ־WhatsApp.
        result = await asyncio.to_thread(
            self.client.send_message, to_jid(item["jid"]), WhatsAppMessage(conversation=item["body"]),
        )
        return result.ID

    async def request_history(self, chat_id):
        # בקשת היסטוריה ישנה דורשת חיבור וכתובת של הודעה קיימת בשיחה.
        if not self.link.online:
            raise InboxError(409, "history_offline")
        client = self.client
        anchor = await self.inbox.history_anchor(chat_id)
        if anchor is None:
            raise InboxError(409, "history_anchor_unavailable")
        # ייתכן שהחיבור התחלף בזמן שחיפשנו את ההודעה במסד.
        if client is not self.client or not self.link.online:
            raise InboxError(409, "history_offline")
        now = time.monotonic()
        # מסירים המתנות שפגו ומונעים בקשות כפולות לאותה שיחה במשך 20 שניות.
        self.history_requests = {key: when for key, when in self.history_requests.items() if when > now}
        if anchor["chat_id"] in self.history_requests:
            return
        self.history_requests[anchor["chat_id"]] = now + 20
        try:
            await asyncio.to_thread(
                client.request_history_sync, to_jid(anchor["jid"]), anchor["provider_id"],
                anchor["outgoing"], int(anchor["occurred_at"].timestamp()), 50,
            )
        except Exception:
            # משחררים את ההמתנה אם הבקשה נכשלה כדי לאפשר ניסיון נוסף.
            self.history_requests.pop(anchor["chat_id"], None)
            raise InboxError(502, "history_provider_unavailable")


# מספרים ושמות בדויים למסך ההדגמה המקומי.
DEMO_OWNER = Peer("12025550100@s.whatsapp.net", "מספר ההדגמה")
NOA = Peer("12025550101@s.whatsapp.net", "נועה לוי", name_priority=3)
MAYA = Peer("12025550102@s.whatsapp.net", "מיה רום", name_priority=3)
DAN = Peer("12025550103@s.whatsapp.net", "דן אמיר", name_priority=3)
GROUP = Peer("12025550100-1001@g.us", "תיאום משלוחים", name_priority=3)


class DemoTransport:
    def __init__(self, inbox, link, changed):
        self.inbox = inbox
        self.link = link
        self.changed = changed
        # הנעילה מונעת שני חיבורים במקביל, והאוסף מחזיק משימות קבלה מדומות.
        self.pairing = asyncio.Lock()
        self.tasks = set()

    async def start(self):
        # אם ההדגמה כבר שויכה לתיבה, ממשיכים ממנה גם אחרי הפעלה מחדש.
        if self.link.linked:
            await self.pair()
        else:
            # מציגים ערך QR בדוי כדי שהפאנל יוכל להדגים את שלב החיבור.
            self.link.update("scan", qr=f"Team Inbox demo · {uuid4()}")

    async def stop(self):
        # מבטלים את הקבלות המדומות שעוד מחכות להישלח.
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def pair(self):
        async with self.pairing:
            # יוצאים אם חלון אחר כבר חיבר את ההדגמה.
            if self.link.online:
                return
            if not await self.inbox.bind_account(DEMO_OWNER, "demo"):
                raise InboxError(409, "different_account")
            # מכינים שיחות לדוגמה עם זמנים שונים כדי להדגים את סדר התיבה.
            now = datetime.now(UTC)
            await self.inbox.save_peers([DAN], as_chats=True)
            await self.inbox.save_messages([
                Message(NOA, "demo-noa-1", "היי, אפשר לתאם איסוף של ההזמנה היום?", now - timedelta(minutes=17), unread=True),
                Message(NOA, "demo-noa-2", "היי נועה! כן, אפשר להגיע עד 18:00.", now - timedelta(minutes=16),
                        outgoing=True, delivery=3),
                Message(NOA, "demo-noa-3", "מעולה, אגיע לקראת חמש. תודה!", now - timedelta(minutes=12), unread=True),
                Message(GROUP, "demo-group-1", "שלושת המשלוחים הראשונים יצאו.", now - timedelta(minutes=35),
                        sender=MAYA, unread=True),
                Message(MAYA, "demo-maya-1", "תודה על העדכון, קיבלתי את החשבונית.", now - timedelta(minutes=115), unread=True),
            ])
            self.link.update("connected", linked=True)
            self.changed()

    async def inject(self, body, outgoing):
        # מוסיפים הודעה נכנסת או יוצאת לשיחת ההדגמה רק לאחר החיבור.
        if not self.link.online:
            raise InboxError(409, "not_linked")
        await self.inbox.save_messages([
            Message(NOA, str(uuid4()), body, datetime.now(UTC), outgoing=outgoing,
                    delivery=1 if outgoing else 2, unread=not outgoing),
        ])
        self.changed()

    async def send(self, item):
        # מייצרים מזהה שליחה בדוי ומפעילים אישורי מסירה וקריאה ברקע.
        provider_id = str(uuid4())
        task = asyncio.create_task(self.deliver_receipts(item["jid"], provider_id))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return provider_id

    async def deliver_receipts(self, jid, provider_id):
        # עוברים לפי הסדר על שני סטטוסים מדומים, נמסרה ואז נקראה.
        for wait, delivery in [(0.38, 2), (0.57, 3)]:
            await asyncio.sleep(wait)
            await retry_database(self.inbox.save_receipts, Peer(jid), [provider_id], delivery)
            self.changed()

    async def request_history(self, _chat_id):
        # ייבוא היסטוריה חיצונית זמין רק בחיבור אמיתי.
        raise InboxError(404, "not_found")


async def run_outbox(inbox, transport, changed, wake):
    # תור השליחה עובד ברקע ומתעורר כשנוספת הודעה או כשההמתנה נגמרת.
    while True:
        try:
            await asyncio.wait_for(wake.wait(), timeout=3.5)
        except TimeoutError:
            pass
        wake.clear()
        # שולפים הודעה אחת בכל פעם כל עוד WhatsApp מחובר.
        while transport.link.online:
            item = await retry_database(inbox.claim_outgoing)
            if item is None:
                break
            # אם התנתקנו בזמן השליפה, מחזירים את ההודעה לתור לפני ניסיון השליחה.
            if not transport.link.online:
                await retry_database(inbox.set_dispatch, item["id"], "queued")
                break
            try:
                provider_id = await transport.send(item)
                # מזהה ההודעה דרוש כדי לשייך אליה בהמשך קבלות מסירה וקריאה.
                if not provider_id:
                    raise RuntimeError("The provider did not return a message ID")
            except Exception as error:
                # אם לא התקבל אישור, ייתכן ש־WhatsApp כבר קיבל את ההודעה.
                log.warning("Message %s needs confirmation: %s", item["id"], type(error).__name__)
                await retry_database(inbox.set_dispatch, item["id"], "uncertain")
            else:
                await retry_database(inbox.register_sent, item["id"], provider_id, item["jid"])
            changed()
