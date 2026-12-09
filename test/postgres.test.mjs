import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';

const testUrl = process.env.TEST_DATABASE_URL;

test('PostgreSQL inbox and encrypted WhatsApp session', { skip: !testUrl }, async t => {
  const schema = `inbox_test_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Client({ connectionString: testUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(testUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
  const { migrate, pool } = await import('../dist/db.js');
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const store = await import('../dist/inbox.js');
  await migrate();
  await migrate();
  const { rows: [agentA, agentB] } = await pool.query(`INSERT INTO team_users (username, display_name, password_hash, role)
    VALUES ('dana','דנה','','admin'), ('lior','ליאור','','agent') RETURNING id`);
  const owner = { jid: '12025550100@s.whatsapp.net' };
  const pn = { jid: '12025550101@s.whatsapp.net', name: 'נועה', namePriority: 3 };
  const lid = { jid: '1234@lid' };
  const entry = { chat: pn, providerId: 'inbound-id', outgoing: false, kind: 'text', body: 'שלום',
    providerJid: pn.jid, at: new Date(), delivery: 2, unread: true };

  await t.test('replays are idempotent, LID/phone identities merge, and unread is per user', async () => {
    assert.equal(await store.bindAccount(owner, 'whatsapp'), true);
    assert.equal(await store.bindAccount(pn, 'whatsapp'), false);
    await store.ingest({ messages: [entry, entry, { ...entry, chat: lid }] });
    const { chats } = await store.listChats(agentA.id, '', 60);
    assert.equal(chats.length, 2);
    const first = chats.find(chat => chat.name === 'נועה');
    const duplicate = chats.find(chat => chat.id !== first.id);
    const before = await store.messagePage(first.id, undefined, 50);
    assert.equal(before.messages.length, 1);
    await store.markRead(agentA.id, first.id, before.through);
    await store.ingest({ peers: [{ identity: { ...pn, alternate: lid.jid } }] });
    assert.equal((await store.messagePage(duplicate.id, undefined, 50)).chat.id, first.id);
    const userA = await store.listChats(agentA.id, '', 60);
    const userB = await store.listChats(agentB.id, '', 60);
    assert.equal(userA.chats.length, 1);
    assert.equal(userA.chats[0].unread, 0);
    assert.equal(userB.chats[0].unread, 1);
    assert.equal((await store.messagePage(first.id, undefined, 50)).messages.length, 1);
    const anchor = await store.historyAnchor(duplicate.id);
    assert.equal(anchor.chat_id, first.id);
    assert.equal(anchor.jid, pn.jid);
    assert.equal(anchor.provider_id, entry.providerId);
    assert.equal(anchor.occurred_at.getTime(), entry.at.getTime());
  });

  await t.test('parallel team sends, ambiguous dispatch, device echoes, and monotone delivery', async () => {
    const { chats: [chat] } = await store.listChats(agentA.id, '', 60);
    const request = randomUUID();
    const [one, two, replay] = await Promise.all([
      store.enqueueMessage(agentA.id, chat.id, request, 'מדנה', 'provider-a'),
      store.enqueueMessage(agentB.id, chat.id, randomUUID(), 'מליאור', 'provider-b'),
      store.enqueueMessage(agentA.id, chat.id, request, 'מדנה', 'ignored-replay-id'),
    ]);
    assert.equal(one, replay);
    assert.notEqual(one, two);
    await assert.rejects(store.enqueueMessage(agentA.id, chat.id, request, 'different', 'ignored-id'), /request_conflict/);
    const queued = await store.claimOutgoing();
    assert.equal(queued.jid, lid.jid);
    await store.recoverOutgoing();
    const initialPage = await store.messagePage(chat.id, undefined, 50);
    const originActor = initialPage.messages.find(message => message.id === queued.id).actorId;
    assert.equal(initialPage.messages.find(message => message.id === queued.id).dispatch, 'uncertain');
    await store.retryOutgoing(originActor, queued.id);
    assert.equal((await store.claimOutgoing()).provider_id, queued.provider_id);
    await store.finishOutgoing(queued.id, 'uncertain');
    await store.ingest({ receipts: [
      { chat: lid, providerId: 'provider-a', delivery: 3 }, { chat: pn, providerId: 'provider-a', delivery: 1 },
      { chat: lid, providerId: 'phone-id', delivery: 2 },
    ], messages: [{ ...entry, chat: lid, providerId: 'provider-a', outgoing: true, unread: false, delivery: 1 }] });
    await store.ingest({ messages: [{ ...entry, chat: lid, providerId: 'phone-id', outgoing: true, unread: false, delivery: 1 }] });
    const { messages } = await store.messagePage(chat.id, undefined, 50);
    assert.equal(messages.length, 4);
    assert.equal(messages.find(message => message.id === one).delivery, 3);
    assert.equal(messages.find(message => message.id === one).dispatch, 'complete');
    assert.equal(messages.find(message => message.id === one).actor, 'דנה');
    assert.equal(messages.find(message => message.id === two).actor, 'ליאור');
    const phone = messages.find(message => message.outgoing && message.actor === null);
    assert.equal(phone.delivery, 2);
  });

  await t.test('credentials and binary Signal keys load after reopening the encrypted store', async () => {
    const { openAuth } = await import('../dist/whatsapp-auth.js');
    const encryptionKey = randomBytes(32);
    const bytes = Uint8Array.from([13, 30, 22]);
    const first = await openAuth(encryptionKey);
    const registrationId = first.state.creds.registrationId;
    await first.saveCredentials()();
    await first.state.keys.set({ 'identity-key': { 'fixture-key': bytes } });
    await first.seal();
    const reopened = await openAuth(encryptionKey);
    assert.equal(reopened.state.creds.registrationId, registrationId);
    const stored = await reopened.state.keys.get('identity-key', ['fixture-key']);
    assert.deepEqual([...stored['fixture-key']], [...bytes]);
    await reopened.state.keys.set({ 'identity-key': { 'fixture-key': null } });
    assert.deepEqual(await reopened.state.keys.get('identity-key', ['fixture-key']), {});
    await reopened.seal();
    await assert.rejects(openAuth(randomBytes(32)));
  });
});
