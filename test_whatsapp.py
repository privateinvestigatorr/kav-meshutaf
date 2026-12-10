import unittest
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from neonize.events import HistorySyncEv, MessageEv, ReceiptEv

from whatsapp import Link, WhatsAppTransport, to_jid

OWNER = "12025550100@s.whatsapp.net"
CONTACT = "12025550101@s.whatsapp.net"
CONTACT_LID = "11001@lid"
GROUP = "12025550100-1001@g.us"


class WhatsAppTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.inbox = AsyncMock()
        self.inbox.bind_account.return_value = True
        self.change = Mock()
        self.link = Link("whatsapp", True, Mock())
        self.transport = WhatsAppTransport(self.inbox, self.link, self.change, Path("unused.sqlite3"))
        self.client = SimpleNamespace(
            me=SimpleNamespace(JID=to_jid(OWNER), LID=to_jid("11000@lid"), PushName="Owner", BussinessName=""),
            send_message=Mock(return_value=SimpleNamespace(ID="from-provider")),
            request_history_sync=Mock(),
        )
        self.transport.client = self.client

    async def test_phone_message_and_receipt_keep_contact_aliases_during_reconnect(self):
        self.link.update("reconnecting")
        event = MessageEv()
        source = event.Info.MessageSource
        source.Chat.CopyFrom(to_jid(CONTACT_LID))
        source.RecipientAlt.CopyFrom(to_jid(CONTACT))
        source.IsFromMe = True
        event.Info.ID = "from-phone"
        event.Info.Timestamp = 1_700_000_000
        event.Message.conversation = "Sent from the phone"
        await self.transport.handle_event(self.client, "event", event)
        message = self.inbox.save_messages.await_args.args[0][0]
        self.assertEqual(message.chat.jids, [CONTACT_LID, CONTACT])
        self.assertTrue(message.outgoing)
        self.assertFalse(message.unread)
        self.assertEqual(message.body, "Sent from the phone")

        receipt = ReceiptEv(Type=ReceiptEv.READ, MessageIDs=["from-phone"])
        receipt.MessageSource.Chat.CopyFrom(to_jid(CONTACT_LID))
        receipt.MessageSource.SenderAlt.CopyFrom(to_jid(CONTACT))
        await self.transport.handle_event(self.client, "event", receipt)
        peer, ids, delivery = self.inbox.save_receipts.await_args.args
        self.assertEqual(peer.jids, [CONTACT_LID, CONTACT])
        self.assertEqual((ids, delivery), (["from-phone"], 3))
        self.inbox.bind_account.assert_awaited_once()

    async def test_history_import_preserves_group_sender_and_contact_alias(self):
        history = HistorySyncEv().Data
        history.syncType = history.FULL
        history.progress = 100
        history.inlineContacts.add(lidJID=CONTACT_LID, pnJID=CONTACT, fullName="Contact")
        group = history.conversations.add(ID=GROUP, name="Group")
        saved = group.messages.add().message
        saved.key.remoteJID = GROUP
        saved.key.participant = CONTACT_LID
        saved.key.ID = "from-history"
        saved.messageTimestamp = 1_700_000_000
        saved.message.ephemeralMessage.message.conversation = "Earlier text"

        await self.transport.save_history(history)
        contact = self.inbox.save_peers.await_args_list[0].args[0][0]
        message = self.inbox.save_messages.await_args.args[0][0]
        self.assertEqual(contact.jids, [CONTACT_LID, CONTACT])
        self.assertEqual((message.chat.jid, message.sender.jid, message.body), (GROUP, CONTACT_LID, "Earlier text"))
        self.assertFalse(message.unread)
        self.assertEqual(self.link.history["phase"], "received")

    async def test_send_and_history_use_serializable_addresses(self):
        self.link.update("connected")
        self.inbox.history_anchor.return_value = {
            "chat_id": 1, "jid": GROUP, "provider_id": "earliest",
            "outgoing": False, "occurred_at": datetime.fromtimestamp(1_700_000_000, UTC),
        }
        await self.transport.request_history(1)
        group, *anchor = self.client.request_history_sync.call_args.args
        self.assertTrue(group.SerializeToString())
        self.assertEqual(anchor, ["earliest", False, 1_700_000_000, 50])

        result = await self.transport.send({"jid": CONTACT_LID, "body": "Plain text"})
        recipient, message = self.client.send_message.call_args.args
        self.assertTrue(recipient.SerializeToString())
        self.assertEqual(recipient.Server, "lid")
        self.assertEqual((result, message.conversation), ("from-provider", "Plain text"))
