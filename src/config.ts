import { z } from 'zod';

export const env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_ORIGIN: z.url().default('http://localhost:3000'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  LINK_MODE: z.enum(['whatsapp', 'demo']).default('whatsapp'),
  WA_SESSION_KEY: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
}).parse(process.env);

export function serverConfig() {
  const url = new URL(env.APP_ORIGIN);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('APP_ORIGIN must be an HTTP(S) origin');
  }
  if (env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new Error('Production requires an HTTPS APP_ORIGIN');
  }
  if (env.LINK_MODE === 'demo' && (env.NODE_ENV === 'production' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Demo mode requires a local, non-production origin');
  }
  const sessionKey = Buffer.from(env.WA_SESSION_KEY ?? '', 'base64');
  if (env.LINK_MODE === 'whatsapp' && (sessionKey.length !== 32 ||
      sessionKey.toString('base64') !== env.WA_SESSION_KEY)) {
    throw new Error('WA_SESSION_KEY must be a base64-encoded 32-byte key');
  }
  return { ...env, origin: url.origin, secureCookies: url.protocol === 'https:', sessionKey };
}

export type ServerConfig = ReturnType<typeof serverConfig>;
