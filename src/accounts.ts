import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from './db.js';

const derive = promisify(scrypt);
const saltBytes = 16;
const hashBytes = 64;
const fallbackHash = `${Buffer.alloc(saltBytes).toString('hex')}:${Buffer.alloc(hashBytes).toString('hex')}`;
export const sessionSeconds = 12 * 60 * 60;
export const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,39}$/;
export const cookieName = 'team_session';

export interface User {
  id: string;
  username: string;
  name: string;
  role: 'admin' | 'agent';
}

export interface WebSession {
  user: User;
  token: string;
  expiresAt: Date;
}

export async function passwordHash(password: string) {
  const salt = randomBytes(saltBytes);
  const hash = await derive(password, salt, hashBytes) as Buffer;
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function verifyPassword(password: string, stored: string) {
  const [salt = '', hash = ''] = stored.split(':');
  const actual = await derive(password, Buffer.from(salt, 'hex'), hashBytes) as Buffer;
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

const digest = (token: string) => createHash('sha256').update(token).digest();

export async function login(username: string, password: string): Promise<WebSession | undefined> {
  const { rows: [row] } = await pool.query<User & { password_hash: string }>(
    'SELECT id, username, display_name AS name, role, password_hash FROM team_users WHERE username = $1', [username],
  );
  if (!await verifyPassword(password, row?.password_hash ?? fallbackHash) || !row) return;
  const { password_hash: _, ...user } = row;
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + sessionSeconds * 1000);
  await pool.query('INSERT INTO web_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [digest(token), user.id, expiresAt]);
  return { user, token, expiresAt };
}

export async function authenticate(cookieHeader: string | undefined): Promise<WebSession | undefined> {
  const token = cookieHeader?.split(';').map(part => part.trim())
    .find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
  const { rows: [row] } = await pool.query<User & { expires_at: Date }>(`
    SELECT u.id, u.username, u.display_name AS name, u.role, s.expires_at
    FROM web_sessions s JOIN team_users u ON u.id = s.user_id
    WHERE s.token_hash = $1 AND s.expires_at > now()`, [digest(token)]);
  if (!row) return;
  const { expires_at: expiresAt, ...user } = row;
  return { user, token, expiresAt };
}

export async function logout(token: string) {
  await pool.query('DELETE FROM web_sessions WHERE token_hash = $1', [digest(token)]);
}
