import { readdir, readFile } from 'node:fs/promises';
import pg, { type PoolClient } from 'pg';
import { env } from './config.js';

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL || undefined,
  max: 14,
  connectionTimeoutMillis: 8_000,
  statement_timeout: 20_000,
  idle_in_transaction_session_timeout: 25_000,
  keepAlive: true,
});

export async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await run(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate() {
  const directory = new URL('../migrations/', import.meta.url);
  const files = (await readdir(directory)).filter(name => /^\d+_.+\.sql$/.test(name)).sort();
  await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(824610, 1)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const applied = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map(row => row.name));
    for (const file of files) {
      if (applied.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
  });
}
