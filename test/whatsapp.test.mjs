import assert from 'node:assert/strict';
import test from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import { normalizeProviderMessage, whatsappHistoryOptions } from '../dist/whatsapp.js';

test('the desktop profile requests and accepts the full-history chunks', () => {
  assert.equal(whatsappHistoryOptions.browser[1], 'Desktop');
  assert.equal(whatsappHistoryOptions.syncFullHistory, true);
  assert.equal(whatsappHistoryOptions.shouldSyncHistoryMessage({ syncType: proto.HistorySync.HistorySyncType.FULL }), true);
  assert.equal(whatsappHistoryOptions.shouldSyncHistoryMessage({ syncType: proto.HistorySync.HistorySyncType.ON_DEMAND }), true);
});

test('normalizes live WhatsApp messages, including a JID alias and group sender', () => {
  const entry = normalizeProviderMessage({
    key: { remoteJid: '12025550100-1001@g.us', participant: '1234:3@lid', participantAlt: '12025550101@s.whatsapp.net', id: 'group-msg' },
    message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'שלום' } } } },
    pushName: 'נועה', messageTimestamp: 1_791_234_567,
  }, true);
  assert.equal(entry.chat.jid, '12025550100-1001@g.us');
  assert.equal(entry.providerJid, '12025550100-1001@g.us');
  assert.equal(entry.sender.jid, '1234@lid');
  assert.equal(entry.sender.alternate, '12025550101@s.whatsapp.net');
  assert.equal(entry.body, 'שלום');
  assert.equal(entry.unread, true);
  assert.equal(entry.delivery, 2);
});

test('retains outgoing phone messages and media metadata and ignores status broadcasts', () => {
  const message = { key: { remoteJid: '12025550101@s.whatsapp.net', id: 'phone-msg', fromMe: true },
    message: { imageMessage: { caption: 'מספר הזמנה' } }, messageTimestamp: 1_791_234_567 };
  const entry = normalizeProviderMessage(message, true);
  assert.equal(entry.outgoing, true);
  assert.equal(entry.kind, 'image');
  assert.equal(entry.body, 'מספר הזמנה');
  assert.equal(entry.unread, false);
  assert.ok(entry.payload.length > 0);
  assert.equal(normalizeProviderMessage({ ...message, key: { ...message.key, remoteJid: 'status@broadcast' } }, true), undefined);
});
