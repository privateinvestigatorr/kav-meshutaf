import { createServer } from 'node:http';
import { once } from 'node:events';
import pino from 'pino';
import { makeApp } from './app.js';
import { serverConfig } from './config.js';
import { migrate, pool } from './db.js';
import { DemoTransport } from './demo.js';
import { Events } from './events.js';
import { accountMode, recoverOutgoing } from './inbox.js';
import { LinkStatus, Outbox, type Transport } from './transport.js';
import { WhatsAppTransport } from './whatsapp.js';

async function main() {
  const config = serverConfig();
  const log = pino({ level: config.LOG_LEVEL });
  const abort = new AbortController();
  pool.on('error', error => log.warn({ code: (error as NodeJS.ErrnoException).code }, 'An idle database connection closed'));
  await migrate();
  const lease = await pool.connect();
  const { rows } = await lease.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock(824610, 3) AS acquired');
  if (!rows[0]?.acquired) throw new Error('An inbox server already owns this database');
  const mode = await accountMode();
  if (mode && mode !== config.LINK_MODE) throw new Error('Use a separate PostgreSQL database for demo mode');
  await recoverOutgoing();

  const events = new Events();
  const changed = () => events.publish('inbox');
  const link = new LinkStatus(config.LINK_MODE, Boolean(mode), () => {
    events.publish('link');
    outbox.wake();
  });
  const demo = config.LINK_MODE === 'demo' ? new DemoTransport(link, changed) : undefined;
  const transport: Transport = demo ?? new WhatsAppTransport(config.sessionKey, link, changed, abort.signal, log, fatal);
  const outbox = new Outbox(transport, changed, abort.signal, log);
  const server = createServer(makeApp(config, { link, transport, outbox, events, demo }, log));
  let stopping = false;

  function fatal(error: unknown) {
    log.error({ code: (error as NodeJS.ErrnoException)?.code }, 'The inbox server must restart');
    void shutdown(1);
  }

  async function shutdown(code: number) {
    if (stopping) return;
    stopping = true;
    const hardStop = setTimeout(() => process.exit(code || 1), 19_000).unref();
    const abortTimer = setTimeout(() => abort.abort(), 14_000).unref();
    events.stop();
    server.close();
    await Promise.allSettled([outbox.stop(), transport.stop()]);
    abort.abort();
    clearTimeout(abortTimer);
    lease.release(true);
    await pool.end();
    clearTimeout(hardStop);
    process.exit(code);
  }

  // Losing the advisory lock makes this process relinquish the linked device.
  lease.on('error', fatal);
  lease.on('end', () => { if (!stopping) fatal(new Error('PostgreSQL lease ended')); });
  process.once('SIGINT', () => { void shutdown(0); });
  process.once('SIGTERM', () => { void shutdown(0); });
  await transport.start();
  server.listen(config.PORT, config.HOST);
  await once(server, 'listening');
  log.info({ origin: config.origin, mode: config.LINK_MODE }, 'Inbox is ready');

  const cleanup = async () => {
    try {
      await pool.query('DELETE FROM web_sessions WHERE expires_at <= now()');
    } catch (error) {
      log.warn({ code: (error as NodeJS.ErrnoException)?.code }, 'Could not clean up expired web sessions');
    }
  };
  void cleanup();
  setInterval(() => { void cleanup(); }, 60 * 60_000).unref();
}

main().catch(error => {
  const detail = error instanceof Error && error.constructor === Error && !('code' in error) ? error.message : 'Check environment and PostgreSQL connectivity';
  process.stderr.write(`Could not start the inbox. ${detail}\n`);
  process.exit(1);
});
