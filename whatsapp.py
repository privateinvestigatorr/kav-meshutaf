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
CONTACTS_APP_STATE = "critical_unblock_low"


class Link:
    """Connection state for the panel and its QR screen."""

    def __init__(self, mode, linked, notify):
        self.mode = mode
        self.linked = linked
        self.notify = notify
        self.phase = "connecting"
        self.qr = None
        self.qr_version = 0
        self.problem = None
        self.history = {"phase": "idle", "progress": None}

    @property
    def online(self):
        return self.phase == "connected"

    def update(self, phase, *, qr=None, problem=None, linked=None):
        if qr != self.qr:
            self.qr_version += 1
        self.phase, self.qr, self.problem = phase, qr, problem
        if linked is not None:
            self.linked = linked
        self.notify()

    def history_progress(self, phase, progress=None):
        self.history = {"phase": phase, "progress": progress}
        self.notify()

    def snapshot(self, show_qr):
        return {
            "mode": self.mode, "linked": self.linked, "phase": self.phase, "problem": self.problem,
            "qrVersion": self.qr_version if show_qr and self.qr else None, "history": self.history,
        }


def normalized_jid(value):
    text = value if isinstance(value, str) else f"{value.User}@{value.Server}"
    user, _, server = text.partition("@")
    user = user.split(":", 1)[0]
    server = {"c.us": "s.whatsapp.net", "hosted": "s.whatsapp.net", "hosted.lid": "lid"}.get(server, server)
    if re.fullmatch(r"[A-Za-z0-9_-]{1,100}", user) and server in {"s.whatsapp.net", "lid", "g.us"}:
        return user + "@" + server
    return None


def peer_from(jid, alternate="", name=None, priority=1):
    primary = normalized_jid(jid)
    other = normalized_jid(alternate)
    if not primary:
        return Peer(other, name, name_priority=priority) if other else None
    if other:
        servers = {primary.split("@")[1], other.split("@")[1]}
        if servers != {"s.whatsapp.net", "lid"}:
            other = None
    return Peer(primary, name, other, priority)


def chat_from(source, name=None):
    alternate = source.RecipientAlt if source.IsFromMe else source.SenderAlt
    return peer_from(source.Chat, alternate, name)


def to_jid(text):
    user, server = text.split("@", 1)
    return build_jid(user, server)


def whatsapp_time(timestamp):
    if 0 < timestamp < 4_102_444_800:
        return datetime.fromtimestamp(timestamp, UTC)
    return None


MEDIA_TYPES = {
    "imageMessage": "image", "videoMessage": "video", "ptvMessage": "video",
    "audioMessage": "audio", "documentMessage": "document", "stickerMessage": "sticker",
    "contactMessage": "contact", "contactsArrayMessage": "contact", "locationMessage": "location",
    "liveLocationMessage": "location", "pollCreationMessage": "poll", "pollCreationMessageV2": "poll",
    "pollCreationMessageV3": "poll", "reactionMessage": "reaction", "eventMessage": "event",
}

MESSAGE_WRAPPERS = (
    "deviceSentMessage", "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2",
    "viewOnceMessageV2Extension", "documentWithCaptionMessage", "editedMessage",
)


def message_content(content):
    for _ in range(5):
        wrapper = next((
            name for name in MESSAGE_WRAPPERS
            if name in content.DESCRIPTOR.fields_by_name and content.HasField(name)
        ), None)
        if wrapper is None:
            break
        content = getattr(content, wrapper).message
    if content.conversation:
        return "text", content.conversation
    if content.HasField("extendedTextMessage"):
        return "text", content.extendedTextMessage.text
    for field, value in content.ListFields():
        if "Message" not in field.name or field.name in {"protocolMessage", "senderKeyDistributionMessage"}:
            continue
        kind = MEDIA_TYPES.get(field.name, "other")
        for attribute in ("caption", "displayName", "fileName", "name", "text"):
            body = getattr(value, attribute, None)
            if isinstance(body, str) and body:
                return kind, body
        return kind, ""
    return None


def make_message(chat, provider_id, content, timestamp, outgoing, *, sender=None, delivery=0, live=False):
    if chat is None or not provider_id or len(provider_id) > 160 or "\0" in provider_id:
        return None
    parsed = message_content(content)
    if parsed is None:
        return None
    kind, body = parsed
    return Message(
        chat, provider_id, body, whatsapp_time(timestamp) or datetime.now(UTC),
        outgoing=outgoing, sender=sender, kind=kind,
        delivery=max(delivery, 1 if outgoing else 2), unread=live and not outgoing,
        payload=content.SerializeToString(),
    )


def live_message(event):
    info = event.Info
    source = info.MessageSource
    chat = chat_from(source, info.Pushname if not source.IsFromMe and not source.IsGroup else None)
    sender = peer_from(source.Sender, source.SenderAlt, info.Pushname) if source.IsGroup else None
    return make_message(chat, info.ID, event.Message, info.Timestamp, source.IsFromMe, sender=sender, live=True)


def history_message(web_message, conversation):
    key = web_message.key
    if not web_message.HasField("message"):
        return None
    jid = normalized_jid(key.remoteJID)
    if jid and jid in conversation.jids and jid != conversation.jid:
        chat = Peer(jid, conversation.name, conversation.jid, conversation.name_priority)
    else:
        chat = conversation
    sender = None
    if chat.kind == "group":
        participant = key.participant or web_message.participant
        sender = peer_from(participant, name=web_message.pushName)
    delivery = min(max(web_message.status - 1, 0), 3)
    return make_message(chat, key.ID, web_message.message, web_message.messageTimestamp,
                        key.fromMe, sender=sender, delivery=delivery)


def read_contacts(client):
    contacts = []
    for contact in client.contact.get_all_contacts():
        info = contact.Info
        name = info.FullName or info.FirstName or info.PushName
        contacts.append(peer_from(contact.JID, name=name, priority=3))
    return contacts


def read_groups(client):
    return [peer_from(group.JID, name=group.GroupName.Name, priority=2)
            for group in client.get_joined_groups()]


class WhatsAppTransport:
    def __init__(self, inbox, link, changed, session_file):
        self.inbox = inbox
        self.link = link
        self.changed = changed
        self.session_file = session_file
        self.client = None
        self.verified_client = None
        self.events = asyncio.Queue()
        self.receiver = self.connector = self.directory = self.qr_timeout = None
        self.stopping = False
        self.history_requests = {}

    async def start(self):
        self.session_file.parent.mkdir(parents=True, exist_ok=True)
        self.receiver = asyncio.create_task(self.receive_events())
        self.connector = asyncio.create_task(self.connect())

    async def stop(self):
        self.stopping = True
        if self.client:
            await asyncio.to_thread(self.client.stop)
        try:
            await asyncio.wait_for(self.events.join(), timeout=5)
        except TimeoutError:
            log.warning("WhatsApp events were still pending during shutdown")
        tasks = [task for task in (self.receiver, self.connector, self.directory, self.qr_timeout) if task]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def connect(self):
        loop = asyncio.get_running_loop()
        props = DeviceProps(os="Team Inbox", platformType=DeviceProps.DESKTOP, requireFullSync=True)
        wait = 1
        while not self.stopping:
            # Distinct native IDs keep a retired client's finalizer from stopping its replacement.
            client = self.client = NewClient(str(self.session_file), props=props, uuid=uuid4().hex)

            @client.event.qr
            def on_qr(_client, raw):
                loop.call_soon_threadsafe(self.events.put_nowait, (_client, "qr", raw))

            def on_event(source, event):
                loop.call_soon_threadsafe(self.events.put_nowait, (source, "event", event))

            for event_type in (ConnectedEv, DisconnectedEv, LoggedOutEv, StreamReplacedEv, ClientOutdatedEv,
                               TemporaryBanEv, ConnectFailureEv, HistorySyncEv, MessageEv, ReceiptEv,
                               AppStateSyncCompleteEv):
                client.event(event_type)(on_event)

            try:
                await asyncio.to_thread(client.connect)
            except Exception as error:
                log.warning("WhatsApp connection ended: %s", type(error).__name__)
            finally:
                await asyncio.to_thread(client.stop)
            await self.events.join()
            if self.stopping or self.link.phase == "blocked":
                return
            if self.verified_client is client or self.link.phase == "scan":
                wait = 1
            self.link.update("reconnecting")
            await asyncio.sleep(wait)
            wait = min(wait * 2, 30)

    async def receive_events(self):
        while True:
            client, kind, event = await self.events.get()
            try:
                if client is self.client:
                    await self.handle_event(client, kind, event)
            except Exception:
                log.exception("Could not handle a WhatsApp event")
            finally:
                self.events.task_done()

    async def handle_event(self, client, kind, event):
        if isinstance(event, (MessageEv, HistorySyncEv, ReceiptEv)):
            if self.link.phase != "blocked" and await self.verify_account(client):
                await self.save_event(event)
            return
        if self.stopping or self.link.phase == "blocked":
            return

        if kind == "qr":
            self.link.update("scan", qr=event)
            if self.qr_timeout:
                self.qr_timeout.cancel()
            self.qr_timeout = asyncio.create_task(self.refresh_expired_qr(client))
        elif isinstance(event, ConnectedEv):
            await self.on_connected(client)
        elif isinstance(event, AppStateSyncCompleteEv):
            if event.Name == CONTACTS_APP_STATE and self.link.online:
                self.schedule_directory_sync(client)
        elif isinstance(event, DisconnectedEv):
            self.link.update("reconnecting")
        elif isinstance(event, LoggedOutEv):
            self.link.update("reconnecting")
            await asyncio.to_thread(client.stop)
        elif isinstance(event, (StreamReplacedEv, ClientOutdatedEv, TemporaryBanEv, ConnectFailureEv)):
            problem = "session_replaced" if isinstance(event, StreamReplacedEv) else "link_rejected"
            self.link.update("blocked", problem=problem)
            await asyncio.to_thread(client.stop)

    async def refresh_expired_qr(self, client):
        # Neonize can keep waiting for the first pairing after its last QR expires.
        await asyncio.sleep(70)
        if client is self.client and self.link.phase == "scan" and client.me is None:
            await asyncio.to_thread(client.stop)

    async def save_event(self, event):
        if isinstance(event, MessageEv):
            message = live_message(event)
            if message:
                await retry_database(self.inbox.save_messages, [message])
                self.changed()
        elif isinstance(event, HistorySyncEv):
            await self.save_history(event.Data)
        elif isinstance(event, ReceiptEv):
            await self.save_receipt(event)

    async def verify_account(self, client):
        if client is self.verified_client:
            return True
        # Neonize publishes the account identity before the first message or history event.
        device = client.me
        if device is None:
            return False
        owner = peer_from(device.JID, device.LID, device.PushName or device.BussinessName, 3)
        if owner is not None and await retry_database(self.inbox.bind_account, owner, "whatsapp"):
            self.verified_client = client
            return True
        self.link.update("blocked", problem="different_account")
        await asyncio.to_thread(client.stop)
        return False

    async def on_connected(self, client):
        if not await self.verify_account(client):
            return
        if self.qr_timeout:
            self.qr_timeout.cancel()
        if not self.link.linked and self.link.history["phase"] == "idle":
            self.link.history_progress("waiting")
        self.link.update("connected", linked=True)
        self.schedule_directory_sync(client)

    def schedule_directory_sync(self, client):
        if self.directory:
            self.directory.cancel()
        self.directory = asyncio.create_task(self.save_contacts_and_groups(client))

    async def save_contacts_and_groups(self, client):
        for name, load_peers, as_chats in (("contacts", read_contacts, False), ("groups", read_groups, True)):
            try:
                peers = await asyncio.to_thread(load_peers, client)
                if self.stopping or client is not self.client or not self.link.online:
                    return
                await retry_database(self.inbox.save_peers, [peer for peer in peers if peer], as_chats=as_chats)
                self.changed()
            except Exception as error:
                log.warning("Could not sync WhatsApp %s: %s", name, type(error).__name__)

    async def save_history(self, history):
        shows_progress = history.syncType in {history.INITIAL_BOOTSTRAP, history.RECENT, history.FULL}
        progress = history.progress if history.HasField("progress") else None
        if shows_progress:
            self.link.history_progress("receiving", progress)
        contacts = [peer_from(row.lidJID, row.pnJID) for row in history.phoneNumberToLidMappings]
        contacts.extend(peer_from(row.lidJID, row.pnJID, row.fullName or row.firstName, 3)
                        for row in history.inlineContacts)
        contacts.extend(peer_from(row.ID, name=row.pushname) for row in history.pushnames)
        contacts = [peer for peer in contacts if peer]
        for start in range(0, len(contacts), 100):
            await retry_database(self.inbox.save_peers, contacts[start:start + 100])
        for conversation in history.conversations:
            jid = normalized_jid(conversation.ID)
            if not jid:
                continue
            other = conversation.pnJID if jid.endswith("@lid") else conversation.lidJID
            chat = peer_from(jid, other, conversation.displayName or conversation.name, 2)
            activity = whatsapp_time(conversation.conversationTimestamp or conversation.lastMsgTimestamp)
            await retry_database(self.inbox.save_peers, [chat], as_chats=True, activity_at=activity)
            messages = []
            for row in conversation.messages:
                message = history_message(row.message, chat)
                if message is not None:
                    messages.append(message)
            for start in range(0, len(messages), 100):
                await retry_database(self.inbox.save_messages, messages[start:start + 100])
            self.changed()
        if shows_progress and (progress is None or progress >= 100):
            self.link.history_progress("received")

    async def save_receipt(self, event):
        delivery = {ReceiptEv.DELIVERED: 2, ReceiptEv.READ: 3, ReceiptEv.PLAYED: 3}.get(event.Type)
        peer = chat_from(event.MessageSource)
        ids = list(dict.fromkeys(message_id for message_id in event.MessageIDs
                                 if 0 < len(message_id) <= 160 and "\0" not in message_id))
        if delivery and peer and ids:
            await retry_database(self.inbox.save_receipts, peer, ids, delivery)
            self.changed()

    async def send(self, item):
        result = await asyncio.to_thread(
            self.client.send_message, to_jid(item["jid"]), WhatsAppMessage(conversation=item["body"]),
        )
        return result.ID

    async def request_history(self, chat_id):
        if not self.link.online:
            raise InboxError(409, "history_offline")
        client = self.client
        anchor = await self.inbox.history_anchor(chat_id)
        if anchor is None:
            raise InboxError(409, "history_anchor_unavailable")
        if client is not self.client or not self.link.online:
            raise InboxError(409, "history_offline")
        now = time.monotonic()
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
            self.history_requests.pop(anchor["chat_id"], None)
            raise InboxError(502, "history_provider_unavailable")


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
        self.pairing = asyncio.Lock()
        self.tasks = set()

    async def start(self):
        if self.link.linked:
            await self.pair()
        else:
            self.link.update("scan", qr=f"Team Inbox demo · {uuid4()}")

    async def stop(self):
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def pair(self):
        async with self.pairing:
            if self.link.online:
                return
            if not await self.inbox.bind_account(DEMO_OWNER, "demo"):
                raise InboxError(409, "different_account")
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
        if not self.link.online:
            raise InboxError(409, "not_linked")
        await self.inbox.save_messages([
            Message(NOA, str(uuid4()), body, datetime.now(UTC), outgoing=outgoing,
                    delivery=1 if outgoing else 2, unread=not outgoing),
        ])
        self.changed()

    async def send(self, item):
        provider_id = str(uuid4())
        task = asyncio.create_task(self.deliver_receipts(item["jid"], provider_id))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return provider_id

    async def deliver_receipts(self, jid, provider_id):
        for wait, delivery in [(0.38, 2), (0.57, 3)]:
            await asyncio.sleep(wait)
            await retry_database(self.inbox.save_receipts, Peer(jid), [provider_id], delivery)
            self.changed()

    async def request_history(self, _chat_id):
        raise InboxError(404, "not_found")


async def run_outbox(inbox, transport, changed, wake):
    while True:
        try:
            await asyncio.wait_for(wake.wait(), timeout=3.5)
        except TimeoutError:
            pass
        wake.clear()
        while transport.link.online:
            item = await retry_database(inbox.claim_outgoing)
            if item is None:
                break
            if not transport.link.online:
                await retry_database(inbox.set_dispatch, item["id"], "queued")
                break
            try:
                provider_id = await transport.send(item)
                if not provider_id:
                    raise RuntimeError("The provider did not return a message ID")
            except Exception as error:
                # A timeout can leave the provider's outcome unknown.
                log.warning("Message %s needs confirmation: %s", item["id"], type(error).__name__)
                await retry_database(inbox.set_dispatch, item["id"], "uncertain")
            else:
                await retry_database(inbox.register_sent, item["id"], provider_id, item["jid"])
            changed()
