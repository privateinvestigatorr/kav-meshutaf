import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Logger } from 'pino';
import QRCode from 'qrcode';
import { z } from 'zod';
import { authenticate, cookieName, login, logout, sessionSeconds, usernamePattern, type WebSession } from './accounts.js';
import type { ServerConfig } from './config.js';
import { pool } from './db.js';
import type { DemoTransport } from './demo.js';
import type { Events } from './events.js';
import { InboxError, enqueueMessage, listChats, markRead, messagePage, retryOutgoing } from './inbox.js';
import type { LinkStatus, Outbox, Transport } from './transport.js';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const rowId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => {
  try { return BigInt(value) <= 9_223_372_036_854_775_807n; } catch { return false; }
});
const messageText = z.string().trim().min(1).max(4096).refine(value => !value.includes('\0'));
const loginBody = z.object({ username: z.string().trim().toLowerCase().regex(usernamePattern), password: z.string().min(1).max(128) });
const sendBody = z.object({ body: messageText, requestId: z.uuid() });
const readBody = z.object({ through: rowId });

interface Services { link: LinkStatus; transport: Transport; outbox: Outbox; events: Events; demo?: DemoTransport }

export function makeApp(config: ServerConfig, { link, transport, outbox, events, demo }: Services, log: Logger) {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  if (config.TRUST_PROXY_HOPS > 0) app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.use(helmet({ strictTransportSecurity: config.secureCookies, contentSecurityPolicy: { directives: {
    scriptSrc: ["'self'"], scriptSrcAttr: ["'none'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'"], upgradeInsecureRequests: config.secureCookies ? [] : null,
  } } }));

  app.get('/healthz', async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      await pool.query('SELECT 1');
      response.json({ ok: true });
    } catch {
      response.status(503).json({ ok: false });
    }
  });

  const api = express.Router();
  const cookie = { httpOnly: true, secure: config.secureCookies, sameSite: 'strict' as const, path: '/' };
  api.use((request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(request.method)) {
      if (request.get('origin') !== config.origin) throw new InboxError(403, 'bad_origin');
      if (!request.is('application/json')) throw new InboxError(415, 'json_required');
    }
    next();
  });
  api.use(express.json({ limit: '24kb' }));

  api.post('/login', rateLimit({ windowMs: 15 * 60_000, limit: 12, skipSuccessfulRequests: true,
    standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'too_many_attempts' } }), async (request, response) => {
    const body = loginBody.safeParse(request.body);
    if (!body.success) throw new InboxError(401, 'invalid_login');
    const session = await login(body.data.username, body.data.password);
    if (!session) throw new InboxError(401, 'invalid_login');
    response.cookie(cookieName, session.token, { ...cookie, maxAge: sessionSeconds * 1000 });
    response.json({ user: session.user });
  });

  api.use(async (request, response, next) => {
    const session = await authenticate(request.get('cookie'));
    if (!session) throw new InboxError(401, 'unauthenticated');
    response.locals.session = session;
    next();
  });

  function session(response: Response): WebSession { return response.locals.session; }
  function admin(response: Response) {
    if (session(response).user.role !== 'admin') throw new InboxError(403, 'admin_required');
  }

  api.get('/me', (_request, response) => response.json({ user: session(response).user }));
  api.post('/logout', async (_request, response) => {
    const { token } = session(response);
    await logout(token);
    events.logout(token);
    response.clearCookie(cookieName, cookie).sendStatus(204);
  });
  api.get('/events', (_request, response) => events.subscribe(response, session(response)));
  api.get('/link', (_request, response) => {
    const snapshot = link.snapshot;
    response.json({ ...snapshot, qrVersion: session(response).user.role === 'admin' ? snapshot.qrVersion : null });
  });
  api.get('/link/qr', async (_request, response) => {
    admin(response);
    const qr = link.qr;
    if (!qr) throw new InboxError(404, 'qr_unavailable');
    const png = await QRCode.toBuffer(qr, { width: 420, margin: 3, errorCorrectionLevel: 'M' });
    if (qr !== link.qr) throw new InboxError(404, 'qr_unavailable');
    response.type('png').send(png);
  });

  api.get('/chats', async (request, response) => {
    const query = z.object({ q: z.string().trim().max(120).default(''), at: z.iso.datetime().optional(),
      id: rowId.optional() }).parse(request.query);
    if (Boolean(query.at) !== Boolean(query.id)) throw new InboxError(400, 'invalid_input');
    const cursor = query.at && query.id ? { at: query.at, id: query.id } : undefined;
    response.json(await listChats(session(response).user.id, query.q, 60, cursor));
  });
  api.get('/chats/:id/messages', async (request, response) => {
    const id = rowId.parse(request.params.id);
    const before = rowId.optional().parse(request.query.before);
    response.json(await messagePage(id, before, 50));
  });
  api.post('/chats/:id/history', async (request, response) => {
    if (!transport.requestHistory) throw new InboxError(404, 'not_found');
    await transport.requestHistory(rowId.parse(request.params.id));
    response.sendStatus(202);
  });
  api.post('/chats/:id/messages', async (request, response) => {
    const id = rowId.parse(request.params.id);
    const body = sendBody.parse(request.body);
    const messageId = await enqueueMessage(session(response).user.id, id, body.requestId, body.body, transport.nextId());
    events.publish('inbox');
    outbox.wake();
    response.status(202).json({ id: messageId });
  });
  api.post('/chats/:id/read', async (request, response) => {
    const id = rowId.parse(request.params.id);
    const { through } = readBody.parse(request.body);
    const { id: userId } = session(response).user;
    if (await markRead(userId, id, through)) events.publish('inbox', userId);
    response.sendStatus(204);
  });
  api.post('/messages/:id/retry', async (request, response) => {
    await retryOutgoing(session(response).user.id, rowId.parse(request.params.id));
    events.publish('inbox');
    outbox.wake();
    response.sendStatus(202);
  });

  if (demo) {
    api.post('/demo/pair', async (_request, response) => {
      admin(response);
      await demo.pair();
      response.sendStatus(204);
    });
    api.post('/demo/message', async (request, response) => {
      admin(response);
      if (!demo.isOnline()) throw new InboxError(409, 'not_linked');
      const { body, outgoing } = z.object({ body: messageText, outgoing: z.boolean() }).parse(request.body);
      await demo.inject(body, outgoing);
      response.sendStatus(204);
    });
  }

  api.use((_request, response) => response.status(404).json({ error: 'not_found' }));
  app.use('/api', api);
  app.use(express.static(publicDirectory, { index: 'index.html', maxAge: 0 }));
  app.use((_request, response) => response.sendStatus(404));
  app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) return next(error);
    if (error instanceof InboxError) return response.status(error.status).json({ error: error.code });
    const { type, code } = error as { type?: string; code?: string };
    if (type === 'entity.too.large') return response.status(413).json({ error: 'payload_too_large' });
    if (error instanceof z.ZodError || type === 'entity.parse.failed') return response.status(400).json({ error: 'invalid_input' });
    log.error({ code }, 'API request failed');
    response.status(500).json({ error: 'server_error' });
  });
  return app;
}
