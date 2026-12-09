import type { PoolClient } from 'pg';
import { pool, transaction } from './db.js';

export interface Identity {
  jid: string;
  alternate?: string;
  name?: string | null;
  namePriority?: number;
}

export interface ProviderMessage {
  chat: Identity;
  sender?: Identity;
  providerId: string;
  providerJid?: string;
  outgoing: boolean;
  kind: string;
  body: string;
  at: Date;
  payload?: Buffer;
  delivery: number;
  unread: boolean;
}

export interface Batch {
  peers?: { identity: Identity; isChat?: boolean; at?: Date }[];
  messages?: ProviderMessage[];
  receipts?: { chat: Identity; providerId: string; delivery: number }[];
}

type Mode = 'whatsapp' | 'demo';
interface Account { owner_id: string; mode: Mode }
type Dispatch = 'queued' | 'sending' | 'uncertain' | 'complete';

interface StoredMessage {
  id: string;
  chat_id: string;
  provider_id: string;
  provider_jid: string | null;
  sender_id: string;
  outgoing: boolean;
  kind: string;
  body: string;
  payload: Buffer | null;
  occurred_at: Date;
  delivery: number;
  unread_eligible: boolean;
  actor_id: string | null;
  request_id: string | null;
  dispatch: Dispatch | null;
}

interface ListedMessage extends StoredMessage {
  sender: string | null;
  sender_jid: string;
  actor: string | null;
  high_water: string;
}

export interface OutboxItem { id: string; jid: string; provider_id: string; body: string }

export class InboxError extends Error {
  constructor(public readonly status: number, public readonly code: string) { super(code); }
}

// Alias merges and message writes share a transaction lock. No network I/O runs under it.
function write<T>(run: (client: PoolClient) => Promise<T>) {
  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(824610, 2)');
    return run(client);
  });
}

async function account(client: Pick<PoolClient, 'query'> = pool) {
  return (await client.query<Account>('SELECT owner_id, mode FROM wa_account')).rows[0];
}

export async function accountMode() { return (await account())?.mode; }

export async function bindAccount(identity: Identity, mode: Mode) {
  return write(async client => {
    const existing = await account(client);
    if (existing) {
      const known = await client.query('SELECT 1 FROM peer_jids WHERE peer_id = $1 AND jid = ANY($2::text[])',
        [existing.owner_id, [identity.jid, identity.alternate].filter(Boolean)]);
      if (existing.mode !== mode || !known.rowCount) return false;
    }
    const owner = await resolvePeer(client, identity);
    if (!existing) await client.query('INSERT INTO wa_account (owner_id, mode) VALUES ($1, $2)', [owner, mode]);
    return true;
  });
}

async function resolvePeer(client: PoolClient, identity: Identity) {
  const jids = [...new Set([identity.jid, identity.alternate].filter((jid): jid is string => Boolean(jid)))];
  const { rows } = await client.query<{ peer_id: string }>(`
    SELECT DISTINCT peer_id FROM peer_jids WHERE jid = ANY($1::text[]) ORDER BY peer_id`, [jids]);
  const preferred = jids.find(jid => jid.endsWith('@lid')) ?? identity.jid;
  const kind = preferred.endsWith('@g.us') ? 'group' : 'person';
  let peer = rows[0]?.peer_id;
  if (!peer) {
    peer = (await client.query<{ id: string }>('INSERT INTO peers (kind, preferred_jid) VALUES ($1, $2) RETURNING id',
      [kind, preferred])).rows[0]!.id;
  }
  for (const alias of rows.slice(1)) await mergePeers(client, peer, alias.peer_id);
  await client.query(`INSERT INTO peer_jids (jid, peer_id) SELECT unnest($1::text[]), $2
    ON CONFLICT (jid) DO NOTHING`, [jids, peer]);
  if (preferred.endsWith('@lid')) {
    await client.query('UPDATE peers SET preferred_jid = $2 WHERE id = $1 AND preferred_jid <> $2', [peer, preferred]);
  }
  const name = identity.name?.replaceAll('\0', '').trim().slice(0, 180);
  if (name) {
    await client.query(`UPDATE peers SET name = $2, name_priority = $3
      WHERE id = $1 AND name_priority <= $3 AND (name IS DISTINCT FROM $2 OR name_priority <> $3)`,
      [peer, name, identity.namePriority ?? 1]);
  }
  return peer;
}

async function mergePeers(client: PoolClient, keep: string, old: string) {
  await client.query(`UPDATE peers AS kept SET name = old.name, name_priority = old.name_priority
    FROM peers AS old WHERE kept.id = $1 AND old.id = $2 AND kept.name_priority < old.name_priority`, [keep, old]);
  const copied = await client.query(`INSERT INTO chats (peer_id, last_activity_at)
    SELECT $1, last_activity_at FROM chats WHERE peer_id = $2
    ON CONFLICT (peer_id) DO UPDATE SET last_activity_at = GREATEST(chats.last_activity_at, EXCLUDED.last_activity_at)`, [keep, old]);
  if (copied.rowCount) {
    await mergeMessageKeys(client, 'chat_id', keep, old);
    await client.query(`INSERT INTO wa_receipts (chat_id, provider_id, delivery)
      SELECT $1, provider_id, delivery FROM wa_receipts WHERE chat_id = $2
      ON CONFLICT (chat_id, provider_id) DO UPDATE SET delivery = GREATEST(wa_receipts.delivery, EXCLUDED.delivery)`, [keep, old]);
    await client.query('DELETE FROM wa_receipts WHERE chat_id = $1', [old]);
    await client.query(`UPDATE messages m SET delivery = GREATEST(m.delivery, r.delivery),
      dispatch = CASE WHEN m.actor_id IS NOT NULL THEN 'complete' ELSE NULL END
      FROM wa_receipts r WHERE m.chat_id = $1 AND m.outgoing AND r.chat_id = m.chat_id AND r.provider_id = m.provider_id`, [keep]);
    await client.query('UPDATE chat_redirects SET chat_id = $1 WHERE chat_id = $2', [keep, old]);
    await client.query('INSERT INTO chat_redirects (old_id, chat_id) VALUES ($1, $2)', [old, keep]);
    await client.query('DELETE FROM chats WHERE peer_id = $1', [old]);
  }
  await mergeMessageKeys(client, 'sender_id', keep, old);
  await client.query('UPDATE wa_account SET owner_id = $1 WHERE owner_id = $2', [keep, old]);
  await client.query('UPDATE peer_jids SET peer_id = $1 WHERE peer_id = $2', [keep, old]);
  await client.query('DELETE FROM peers WHERE id = $1', [old]);
}

async function mergeMessageKeys(client: PoolClient, field: 'sender_id' | 'chat_id', keep: string, old: string) {
  const other = field === 'chat_id' ? 'sender_id' : 'chat_id';
  const { rows } = await client.query<{ kept_id: string; kept_actor: string | null; other_id: string; other_actor: string | null }>(`
    SELECT kept.id AS kept_id, kept.actor_id AS kept_actor, other.id AS other_id, other.actor_id AS other_actor
    FROM messages kept JOIN messages other ON kept.${other} = other.${other}
      AND kept.provider_id = other.provider_id AND kept.outgoing = other.outgoing
    WHERE kept.${field} = $1 AND other.${field} = $2`, [keep, old]);
  for (const pair of rows) {
    const [winner, duplicate] = pair.other_actor && !pair.kept_actor
      ? [pair.other_id, pair.kept_id] : [pair.kept_id, pair.other_id];
    await client.query(`INSERT INTO message_reads (user_id, message_id)
      SELECT user_id, $1 FROM message_reads WHERE message_id = $2 ON CONFLICT DO NOTHING`, [winner, duplicate]);
    await client.query(`UPDATE messages winner SET
      delivery = GREATEST(winner.delivery, duplicate.delivery),
      unread_eligible = winner.unread_eligible OR duplicate.unread_eligible,
      payload = COALESCE(winner.payload, duplicate.payload),
      provider_jid = COALESCE(winner.provider_jid, duplicate.provider_jid),
      dispatch = CASE WHEN winner.actor_id IS NOT NULL AND duplicate.delivery > 0 THEN 'complete' ELSE winner.dispatch END
      FROM messages duplicate WHERE winner.id = $1 AND duplicate.id = $2`, [winner, duplicate]);
    await client.query('DELETE FROM messages WHERE id = $1', [duplicate]);
  }
  await client.query(`UPDATE messages SET ${field} = $1 WHERE ${field} = $2`, [keep, old]);
}

async function touchChat(client: PoolClient, peer: string, at: Date = new Date(0)) {
  await client.query(`INSERT INTO chats (peer_id, last_activity_at) VALUES ($1, $2)
    ON CONFLICT (peer_id) DO UPDATE SET last_activity_at = EXCLUDED.last_activity_at
    WHERE chats.last_activity_at < EXCLUDED.last_activity_at`, [peer, at]);
}

export async function ingest(batch: Batch) {
  await write(async client => {
    for (const peer of batch.peers ?? []) {
      const id = await resolvePeer(client, peer.identity);
      if (peer.isChat) await touchChat(client, id, peer.at);
    }
    for (const entry of batch.messages ?? []) {
      let chat = await resolvePeer(client, entry.chat);
      await touchChat(client, chat);
      const sender = entry.outgoing ? (await account(client))?.owner_id
        : entry.sender ? await resolvePeer(client, entry.sender) : chat;
      if (!sender) throw new Error('Cannot store an outgoing message without an account');
      chat = (await canonicalChat(client, chat)) ?? chat;
      const result = await client.query<{ occurred_at: Date }>(`INSERT INTO messages
        (chat_id, provider_id, sender_id, outgoing, kind, body, occurred_at, payload, delivery, unread_eligible, provider_jid)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, GREATEST($9::smallint,
          CASE WHEN $4 THEN COALESCE((SELECT delivery FROM wa_receipts WHERE chat_id = $1 AND provider_id = $2), 0) ELSE 0 END), $10, $11)
        ON CONFLICT (chat_id, provider_id, outgoing, sender_id) DO UPDATE SET
          delivery = GREATEST(messages.delivery, EXCLUDED.delivery),
          unread_eligible = messages.unread_eligible OR EXCLUDED.unread_eligible,
          payload = COALESCE(EXCLUDED.payload, messages.payload),
          provider_jid = COALESCE(messages.provider_jid, EXCLUDED.provider_jid),
          dispatch = CASE WHEN messages.actor_id IS NOT NULL AND EXCLUDED.delivery > 0 THEN 'complete' ELSE messages.dispatch END
        RETURNING occurred_at`,
        [chat, entry.providerId, sender, entry.outgoing, entry.kind, entry.body, entry.at,
          entry.payload ?? null, entry.delivery, entry.unread, entry.providerJid ?? null]);
      await touchChat(client, chat, result.rows[0]!.occurred_at);
    }
    for (const receipt of batch.receipts ?? []) {
      const chat = await resolvePeer(client, receipt.chat);
      await touchChat(client, chat);
      await client.query(`INSERT INTO wa_receipts (chat_id, provider_id, delivery) VALUES ($1, $2, $3)
        ON CONFLICT (chat_id, provider_id) DO UPDATE SET delivery = GREATEST(wa_receipts.delivery, EXCLUDED.delivery)`,
        [chat, receipt.providerId, receipt.delivery]);
      await client.query(`UPDATE messages SET delivery = $3,
        dispatch = CASE WHEN actor_id IS NOT NULL THEN 'complete' ELSE NULL END
        WHERE chat_id = $1 AND provider_id = $2 AND outgoing AND delivery < $3`, [chat, receipt.providerId, receipt.delivery]);
    }
  });
}

async function canonicalChat(client: Pick<PoolClient, 'query'>, chat: string) {
  return (await client.query<{ peer_id: string }>(`SELECT peer_id FROM chats WHERE peer_id = $1
    UNION ALL SELECT chat_id AS peer_id FROM chat_redirects WHERE old_id = $1`, [chat])).rows[0]?.peer_id;
}

export async function historyAnchor(chat: string) {
  return (await pool.query<{ chat_id: string; jid: string; provider_id: string; outgoing: boolean; occurred_at: Date }>(`
    SELECT m.chat_id, COALESCE(m.provider_jid, p.preferred_jid) AS jid, m.provider_id, m.outgoing, m.occurred_at
    FROM messages m JOIN peers p ON p.id = m.chat_id
    WHERE m.chat_id = COALESCE((SELECT chat_id FROM chat_redirects WHERE old_id = $1), $1::bigint) AND m.delivery > 0
    ORDER BY m.occurred_at, m.id LIMIT 1`, [chat])).rows[0];
}

export async function listChats(userId: string, search: string, limit: number, before?: { at: string; id: string }) {
  const { rows } = await pool.query<{
    id: string; kind: 'person' | 'group'; name: string | null; jid: string; activity_at: Date;
    body: string | null; message_kind: string | null; outgoing: boolean | null; unread: number;
  }>(`WITH page AS (
      SELECT c.peer_id AS id, p.kind, p.name, c.last_activity_at AS activity_at,
        COALESCE((SELECT jid FROM peer_jids WHERE peer_id = p.id AND jid LIKE '%@s.whatsapp.net' LIMIT 1), p.preferred_jid) AS jid
      FROM chats c JOIN peers p ON p.id = c.peer_id
      WHERE ($2 = '' OR strpos(lower(COALESCE(p.name, '')), lower($2)) > 0 OR EXISTS (
        SELECT 1 FROM peer_jids a WHERE a.peer_id = p.id AND strpos(a.jid, $2) > 0))
        AND ($3::timestamptz IS NULL OR (c.last_activity_at, c.peer_id) < ($3, $4::bigint))
      ORDER BY c.last_activity_at DESC, c.peer_id DESC LIMIT $5
    )
    SELECT page.*, latest.body, latest.kind AS message_kind, latest.outgoing,
      (SELECT count(*)::integer FROM messages m WHERE m.chat_id = page.id AND m.unread_eligible AND NOT EXISTS (
        SELECT 1 FROM message_reads r WHERE r.user_id = $1 AND r.message_id = m.id)) AS unread
    FROM page LEFT JOIN LATERAL (
      SELECT body, kind, outgoing FROM messages WHERE chat_id = page.id ORDER BY occurred_at DESC, id DESC LIMIT 1
    ) latest ON true ORDER BY page.activity_at DESC, page.id DESC`, [userId, search, before?.at ?? null, before?.id ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    chats: page.map(row => ({ id: row.id, name: label(row.name, row.jid), kind: row.kind,
      activityAt: row.activity_at, body: row.body, messageKind: row.message_kind, outgoing: row.outgoing, unread: row.unread })),
    next: rows.length > limit && last ? { at: last.activity_at, id: last.id } : null,
  };
}

function label(name: string | null, jid: string) {
  if (name) return name;
  const user = jid.split('@')[0] ?? '';
  if (jid.endsWith('@s.whatsapp.net')) return `+${user}`;
  return `${jid.endsWith('@g.us') ? 'קבוצה' : 'איש קשר'} ${user.slice(-4)}`;
}

export async function messagePage(chatId: string, before: string | undefined, limit: number) {
  // A repeatable snapshot keeps the initial timeline and read watermark consistent during a merge.
  return transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const chat = await canonicalChat(client, chatId);
    if (!chat) throw new InboxError(404, 'chat_not_found');
    const header = (await client.query<{ name: string | null; preferred_jid: string; kind: 'person' | 'group' }>(
      'SELECT name, preferred_jid, kind FROM peers WHERE id = $1', [chat])).rows[0]!;
    const { rows } = await client.query<ListedMessage>(`SELECT
        m.id, m.body, m.kind, m.outgoing, m.occurred_at, m.delivery, m.dispatch, m.actor_id,
        p.name AS sender, p.preferred_jid AS sender_jid, u.display_name AS actor,
        (SELECT max(id) FROM messages WHERE chat_id = $1) AS high_water
      FROM messages m JOIN peers p ON p.id = m.sender_id LEFT JOIN team_users u ON u.id = m.actor_id
      WHERE m.chat_id = $1 AND ($2::bigint IS NULL OR (m.occurred_at, m.id) < (
        SELECT occurred_at, id FROM messages WHERE chat_id = $1 AND id = $2))
      ORDER BY m.occurred_at DESC, m.id DESC LIMIT $3`, [chat, before ?? null, limit + 1]);
    const page = rows.slice(0, limit);
    return { chat: { id: chat, name: label(header.name, header.preferred_jid), kind: header.kind },
      through: page[0]?.high_water ?? null, next: rows.length > limit ? page.at(-1)?.id : null,
      messages: page.reverse().map(row => ({ id: row.id, body: row.body, kind: row.kind, outgoing: row.outgoing,
        at: row.occurred_at, delivery: row.delivery, dispatch: row.dispatch, actor: row.actor, actorId: row.actor_id,
        sender: label(row.sender, row.sender_jid) })),
    };
  });
}

export async function markRead(userId: string, chatId: string, through: string) {
  return write(async client => {
    const chat = await canonicalChat(client, chatId);
    if (!chat) throw new InboxError(404, 'chat_not_found');
    const result = await client.query(`INSERT INTO message_reads (user_id, message_id)
      SELECT $1, id FROM messages WHERE chat_id = $2 AND id <= $3 AND unread_eligible
      ON CONFLICT DO NOTHING`, [userId, chat, through]);
    return Boolean(result.rowCount);
  });
}

export async function enqueueMessage(user: string, requestedChat: string, requestId: string, body: string, providerId: string) {
  return write(async client => {
    const chat = await canonicalChat(client, requestedChat);
    if (!chat) throw new InboxError(404, 'chat_not_found');
    const previous = (await client.query<Pick<StoredMessage, 'id' | 'chat_id' | 'body'>>(
      'SELECT id, chat_id, body FROM messages WHERE actor_id = $1 AND request_id = $2', [user, requestId])).rows[0];
    if (previous) {
      if (previous.chat_id !== chat || previous.body !== body) throw new InboxError(409, 'request_conflict');
      return previous.id;
    }
    const owner = (await account(client))?.owner_id;
    if (!owner) throw new InboxError(409, 'not_linked');
    const now = new Date();
    await touchChat(client, chat, now);
    return (await client.query<{ id: string }>(`INSERT INTO messages
      (chat_id, sender_id, provider_id, outgoing, kind, body, delivery, occurred_at, actor_id, request_id, dispatch)
      VALUES ($1, $2, $3, true, 'text', $4, 0, $5, $6, $7, 'queued') RETURNING id`,
      [chat, owner, providerId, body, now, user, requestId])).rows[0]!.id;
  });
}

export async function claimOutgoing() {
  return write(async client => (await client.query<OutboxItem>(`WITH next AS (
      SELECT id FROM messages WHERE dispatch = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE messages m SET dispatch = 'sending' FROM next, peers p
    WHERE m.id = next.id AND p.id = m.chat_id RETURNING m.id, p.preferred_jid AS jid, m.provider_id, m.body`)).rows[0]);
}

export async function finishOutgoing(id: string, result: 'queued' | 'sent' | 'uncertain', payload?: Buffer) {
  if (result === 'sent') {
    await pool.query(`UPDATE messages SET dispatch = 'complete', delivery = GREATEST(delivery, 1),
      payload = COALESCE($2, payload) WHERE id = $1`, [id, payload ?? null]);
  } else {
    await pool.query(`UPDATE messages SET dispatch = $2 WHERE id = $1 AND dispatch = 'sending'`, [id, result]);
  }
}

export async function recoverOutgoing() {
  await pool.query("UPDATE messages SET dispatch = 'uncertain' WHERE dispatch = 'sending'");
}

export async function retryOutgoing(user: string, id: string) {
  const result = await pool.query(`UPDATE messages SET dispatch = 'queued'
    WHERE id = $1 AND actor_id = $2 AND dispatch = 'uncertain'`, [id, user]);
  if (!result.rowCount) throw new InboxError(409, 'retry_unavailable');
}

export async function sentPayload(jids: string[], providerId: string) {
  const { rows: [row] } = await pool.query<{ payload: Buffer | null; body: string; kind: string }>(`
    SELECT m.payload, m.body, m.kind FROM messages m JOIN peer_jids j ON j.peer_id = m.chat_id
    WHERE j.jid = ANY($1::text[]) AND m.provider_id = $2 AND m.outgoing LIMIT 1`, [jids, providerId]);
  return row;
}
