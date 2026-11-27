export class AuthError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}
interface AuthEnv { DB: D1Database }
interface Session { user_id: string; username: string | null; token_id: string; expires_at_ms: number }
interface PasswordRow { user_id: string; username: string; status: string; salt: string; password_hash: string; revision: string; kdf_version: string }
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const digest = async (value: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
const json = (value: unknown) => Response.json(value, { headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
const publicSession = (row: Session) => ({ user_id: row.user_id, username: row.username, token_id: row.token_id, expires_at: new Date(row.expires_at_ms).toISOString() });
export async function authenticatedSession(request: Request, env: AuthEnv): Promise<Session> {
  const token = /^Bearer (lm_[0-9a-f]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) throw new AuthError(401, 'unauthorized');
  const row = await env.DB.prepare(`SELECT u.user_id, u.username, t.token_id, t.expires_at_ms FROM user_tokens t
    JOIN users u ON u.user_id=t.user_id WHERE t.token_hash=? AND t.revoked_at_ms IS NULL AND t.expires_at_ms>? AND u.status='active'`)
    .bind(await digest(token), Date.now()).first<Session>();
  if (!row) throw new AuthError(401, 'unauthorized');
  return row;
}
async function readLogin(request: Request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) throw new AuthError(415, 'json_required');
  if (Number(request.headers.get('Content-Length')) > 16384) throw new AuthError(413, 'request_too_large');
  if (!request.body) throw new AuthError(400, 'invalid_fields');
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16384) { await reader.cancel(); throw new AuthError(413, 'request_too_large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let body: any;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new AuthError(400, 'invalid_fields'); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'device_id,password,username'
    || typeof body.username !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.username)
    || typeof body.password !== 'string' || body.password.length < 1 || body.password.length > 128
    || typeof body.device_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.device_id)) throw new AuthError(400, 'invalid_fields');
  return { username: body.username as string, password: body.password as string, device_id: body.device_id.toLowerCase() as string };
}
async function limit(db: D1Database, key: string, maximum: number, now: number) {
  const row = await db.prepare(`INSERT INTO auth_login_limits(key_hash, window_started_at_ms, attempts) VALUES(?,?,1)
    ON CONFLICT(key_hash) DO UPDATE SET
      attempts=CASE WHEN window_started_at_ms<=? THEN 1 ELSE attempts+1 END,
      window_started_at_ms=CASE WHEN window_started_at_ms<=? THEN excluded.window_started_at_ms ELSE window_started_at_ms END
    RETURNING attempts`).bind(await digest(key), now, now - 900000, now - 900000).first<{ attempts: number }>();
  if (!row || row.attempts > maximum) throw new AuthError(429, 'rate_limited');
}
async function login(request: Request, env: AuthEnv) {
  const data = await readLogin(request);
  const now = Date.now();
  await limit(env.DB, `ip:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`, 60, now);
  await limit(env.DB, `account:${data.username.toLowerCase()}`, 10, now);
  await env.DB.prepare('DELETE FROM auth_login_limits WHERE window_started_at_ms<?').bind(now - 86400000).run();
  const row = await env.DB.prepare(`SELECT u.user_id, u.username, u.status, p.salt, p.password_hash, p.revision, p.kdf_version
    FROM users u JOIN user_passwords p ON p.user_id=u.user_id WHERE u.username=? COLLATE NOCASE`).bind(data.username).first<PasswordRow>();
  const salt = Uint8Array.from((row?.salt ?? '0'.repeat(32)).match(/../g)!, b => parseInt(b, 16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(data.password), 'PBKDF2', false, ['deriveBits']);
  const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256));
  const expected = Uint8Array.from((row?.password_hash ?? '0'.repeat(64)).match(/../g)!, b => parseInt(b, 16));
  let mismatch = 0;
  for (let i = 0; i < 32; i++) mismatch |= derived[i] ^ expected[i];
  if (mismatch !== 0 || !row || row.status !== 'active' || row.kdf_version !== 'pbkdf2-sha256-100000-v1') throw new AuthError(401, 'invalid_credentials');
  const token = `lm_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  const tokenId = crypto.randomUUID();
  const expires = now + 90 * 86400000;
  const valid = `EXISTS(SELECT 1 FROM user_passwords p JOIN users u ON u.user_id=p.user_id WHERE p.user_id=? AND p.revision=? AND u.status='active')`;
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE user_tokens SET revoked_at_ms=? WHERE user_id=? AND device_id=? AND revoked_at_ms IS NULL AND ${valid}`)
      .bind(now, row.user_id, data.device_id, row.user_id, row.revision),
    env.DB.prepare(`INSERT INTO user_tokens(token_id,user_id,token_hash,created_at_ms,expires_at_ms,device_id)
      SELECT ?,?,?,?,?,? WHERE ${valid} RETURNING token_id`)
      .bind(tokenId, row.user_id, await digest(token), now, expires, data.device_id, row.user_id, row.revision),
  ]);
  if (results[1].results.length !== 1) throw new AuthError(401, 'invalid_credentials');
  return json({ ...publicSession({ user_id: row.user_id, username: row.username, token_id: tokenId, expires_at_ms: expires }), token });
}
export async function authRoute(request: Request, env: AuthEnv): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!['/auth/login', '/auth/session', '/auth/logout'].includes(path)) return null;
  const method = path === '/auth/session' ? 'GET' : 'POST';
  if (request.method !== method) return new Response(null, { status: 405, headers: { Allow: method, 'Cache-Control': 'private, no-store' } });
  if (path === '/auth/login') return login(request, env);
  const session = await authenticatedSession(request, env);
  if (path === '/auth/session') return json(publicSession(session));
  await env.DB.prepare('UPDATE user_tokens SET revoked_at_ms=? WHERE token_id=? AND revoked_at_ms IS NULL').bind(Date.now(), session.token_id).run();
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-store' } });
}
