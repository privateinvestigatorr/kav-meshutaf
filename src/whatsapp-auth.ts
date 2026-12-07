import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type SignalDataTypeMap,
  type SignalKeyStore } from '@whiskeysockets/baileys';
import { pool, transaction } from './db.js';

const credentialsType = 'credentials';
const credentialsId = 'main';

export async function openAuth(key: Buffer) {
  const aad = (type: string, id: string) => Buffer.from(JSON.stringify([1, type, id]));

  function encrypt(type: string, id: string, value: unknown) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(type, id));
    const bytes = Buffer.concat([cipher.update(JSON.stringify(value, BufferJSON.replacer), 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), bytes]);
  }

  function decrypt(type: string, id: string, bytes: Buffer): unknown {
    if (bytes[0] !== 1 || bytes.length < 30) throw new Error('Invalid WhatsApp session record');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(1, 13));
    cipher.setAAD(aad(type, id));
    cipher.setAuthTag(bytes.subarray(13, 29));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(29)), cipher.final()]).toString('utf8'), BufferJSON.reviver);
  }

  const { rows: [stored] } = await pool.query<{ encrypted_value: Buffer }>(
    'SELECT encrypted_value FROM wa_auth WHERE key_type = $1 AND key_id = $2', [credentialsType, credentialsId]);
  const creds = stored ? decrypt(credentialsType, credentialsId, stored.encrypted_value) as AuthenticationCreds : initAuthCreds();
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  function track<T>(write: () => Promise<T>) {
    if (closed) return Promise.reject(new Error('WhatsApp session store is closed'));
    const task = write();
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  }

  function readValue<T extends keyof SignalDataTypeMap>(type: T, id: string, encrypted: Buffer) {
    const value = decrypt(type, id, encrypted);
    return (type === 'app-state-sync-key'
      ? proto.Message.AppStateSyncKeyData.fromObject(value as proto.Message.IAppStateSyncKeyData)
      : value) as SignalDataTypeMap[T];
  }

  const keys: SignalKeyStore = {
    async get(type, ids) {
      const { rows } = await pool.query<{ key_id: string; encrypted_value: Buffer }>(`
        SELECT key_id, encrypted_value FROM wa_auth WHERE key_type = $1 AND key_id = ANY($2::text[])`, [type, ids]);
      return Object.fromEntries(rows.map(row => [row.key_id, readValue(type, row.key_id, row.encrypted_value)]));
    },
    set(data) {
      const entries = Object.entries(data).flatMap(([type, values]) => Object.entries(values).map(([id, value]) =>
        ({ type, id, encrypted: value === null ? null : encrypt(type, id, value) })));
      return track(() => transaction(async client => {
        for (const entry of entries) {
          if (entry.encrypted) {
            await client.query(`INSERT INTO wa_auth (key_type, key_id, encrypted_value) VALUES ($1, $2, $3)
              ON CONFLICT (key_type, key_id) DO UPDATE SET encrypted_value = EXCLUDED.encrypted_value`,
              [entry.type, entry.id, entry.encrypted]);
          } else {
            await client.query('DELETE FROM wa_auth WHERE key_type = $1 AND key_id = $2', [entry.type, entry.id]);
          }
        }
      }));
    },
    clear: () => track(async () => { await pool.query('DELETE FROM wa_auth WHERE key_type <> $1', [credentialsType]); }),
    async *list(type) {
      let after = '';
      while (true) {
        const { rows } = await pool.query<{ key_id: string; encrypted_value: Buffer }>(`SELECT key_id, encrypted_value
          FROM wa_auth WHERE key_type = $1 AND key_id > $2 ORDER BY key_id LIMIT 250`, [type, after]);
        for (const row of rows) yield [row.key_id, readValue(type, row.key_id, row.encrypted_value)] as const;
        const last = rows.at(-1);
        if (!last || rows.length < 250) return;
        after = last.key_id;
      }
    },
  };

  return {
    state: { creds, keys },
    saveCredentials() {
      const encrypted = encrypt(credentialsType, credentialsId, creds);
      return () => track(async () => {
        await pool.query(`INSERT INTO wa_auth (key_type, key_id, encrypted_value) VALUES ($1, $2, $3)
          ON CONFLICT (key_type, key_id) DO UPDATE SET encrypted_value = EXCLUDED.encrypted_value`,
          [credentialsType, credentialsId, encrypted]);
      });
    },
    async seal() {
      closed = true;
      await Promise.allSettled([...pending]);
    },
  };
}

export async function clearAuth() { await pool.query('DELETE FROM wa_auth'); }
