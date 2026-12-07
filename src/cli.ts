import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { passwordHash, usernamePattern } from './accounts.js';
import { migrate, pool, transaction } from './db.js';

async function askPassword() {
  if (process.env.TEAM_PASSWORD !== undefined) return process.env.TEAM_PASSWORD;
  if (!process.stdin.isTTY) throw new Error('Use a terminal or provide TEAM_PASSWORD in the environment');
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  try {
    process.stderr.write('Password (12–128 characters, hidden): ');
    return await prompt.question('');
  } finally {
    prompt.close();
    process.stderr.write('\n');
  }
}

async function run() {
  const [command, raw, displayName, role, ...extra] = process.argv.slice(2);
  const username = raw?.trim().toLowerCase();
  if (!username || !usernamePattern.test(username) || !['add', 'passwd'].includes(command ?? '') || extra.length ||
      (command === 'add' && (!displayName?.trim() || displayName.length > 80 || !['admin', 'agent'].includes(role ?? ''))) ||
      (command === 'passwd' && displayName !== undefined)) {
    throw new Error('Usage: npm run user -- add <username> "<display name>" <admin|agent> | passwd <username>');
  }
  const password = await askPassword();
  if (password.length < 12 || password.length > 128) throw new Error('Password must contain 12–128 characters');
  const hash = await passwordHash(password);
  await migrate();
  if (command === 'add') {
    const result = await pool.query(`INSERT INTO team_users (username, display_name, password_hash, role)
      VALUES ($1, $2, $3, $4) ON CONFLICT (username) DO NOTHING`, [username, displayName!.trim(), hash, role]);
    if (!result.rowCount) throw new Error('Username already exists');
  } else {
    await transaction(async client => {
      const result = await client.query('UPDATE team_users SET password_hash = $2 WHERE username = $1 RETURNING id', [username, hash]);
      const user = result.rows[0];
      if (!user) throw new Error('Username does not exist');
      await client.query('DELETE FROM web_sessions WHERE user_id = $1', [user.id]);
    });
  }
  process.stdout.write(`Saved ${username}.\n`);
}

try {
  await run();
} catch (error) {
  process.stderr.write(`${error instanceof Error && !('code' in error) ? error.message : 'Could not save the user in PostgreSQL'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
