import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { pbkdf2Sync, createHash } from 'node:crypto';
import { encode } from 'jpeg-js';
import { authRoute } from '../src/auth';
import worker from '../src/index';

let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare['getD1Database']>>;
const password = 'local-test-password-123';
const device = crypto.randomUUID();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const login = (username = 'Alice', secret = password, id = device, ip = '192.0.2.1') => mf.dispatchFetch('http://localhost/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ username, password: secret, device_id: id }),
});
const session = (token: string) => mf.dispatchFetch('http://localhost/auth/session', { headers: { Authorization: `Bearer ${token}` } });
const logout = (token: string) => mf.dispatchFetch('http://localhost/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
async function setPassword(secret = password, keepDeviceSessions = false) {
  const salt = '1234567890abcdef'.repeat(2);
  await db.prepare(`INSERT INTO user_passwords (user_id, kdf_version, salt, password_hash, revision, updated_at_ms, revoke_device_sessions) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET salt=excluded.salt, password_hash=excluded.password_hash, revision=excluded.revision, updated_at_ms=excluded.updated_at_ms, revoke_device_sessions=excluded.revoke_device_sessions`)
    .bind('account-a', 'pbkdf2-sha256-100000-v1', salt, pbkdf2Sync(secret, Buffer.from(salt, 'hex'), 100000, 32, 'sha256').toString('hex'), crypto.randomUUID(), Date.now(), keepDeviceSessions ? 0 : 1).run();
}
beforeAll(async () => {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-19', d1Databases: ['DB'], r2Buckets: ['PHOTOS'], bindings: { PHOTO_ANALYSIS_ENABLED: false, OUTBOX_BATCH_SIZE: 10, OUTBOX_LEASE_SECONDS: 60, OUTBOX_RETRY_BASE_SECONDS: 60, OUTBOX_RETRY_MAX_SECONDS: 3600 } }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    const sql = (await readFile(`migrations/${file}`, 'utf8')).replace(/--[^\n]*/g, '');
    for (const statement of sql.split(/;(?!\s*END\b)/i).filter(s => s.trim())) await db.prepare(statement).run();
  }
}, 30000);
beforeEach(async () => {
  await db.prepare('DELETE FROM auth_login_limits').run();
  await db.prepare('DELETE FROM user_tokens').run();
  await db.prepare('DELETE FROM user_passwords').run();
  await db.prepare(`INSERT INTO users (user_id, username, created_at_ms) VALUES ('account-a', 'Alice', 1) ON CONFLICT(user_id) DO UPDATE SET status='active'`).run();
  await setPassword();
});
afterAll(async () => { await mf?.dispose(); });
it('密码登录返回现有账号及独立Token，库中只保存KDF和Token哈希', async () => {
  const response = await login('aLiCe');
  expect(response.status).toBe(200);
  const body = await response.json() as any;
  expect(body).toMatchObject({ user_id: 'account-a', username: 'Alice' });
  expect(body.token).toMatch(/^lm_[0-9a-f]{64}$/);
  expect(Date.parse(body.expires_at)).toBeGreaterThan(Date.now());
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  const stored = await db.prepare('SELECT * FROM user_tokens WHERE token_id=?').bind(body.token_id).first() as any;
  expect(stored.token_hash).toBe(hash(body.token));
  expect(stored.device_id).toBe(device);
  expect(JSON.stringify(await db.prepare('SELECT * FROM user_passwords').all())).not.toContain(password);
  expect((await session(body.token)).status).toBe(200);
});
it('错误密码、未知账号、停用账号均统一拒绝', async () => {
  for (const [name, secret] of [['Alice', 'incorrect'], ['Nobody', password]]) {
    const response = await login(name, secret);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_credentials' });
  }
  await db.prepare("UPDATE users SET status='disabled' WHERE user_id='account-a'").run();
  expect((await login()).status).toBe(401);
});
it('两个设备同账号共享归属、同设备轮换和退出不影响另一个设备', async () => {
  const a = await (await login()).json() as any;
  const b = await (await login('Alice', password, crypto.randomUUID())).json() as any;
  expect(a.user_id).toBe(b.user_id);
  expect(a.token).not.toBe(b.token);
  const next = await (await login()).json() as any;
  expect((await session(a.token)).status).toBe(401);
  expect((await session(b.token)).status).toBe(200);
  expect((await logout(next.token)).status).toBe(204);
  expect((await session(next.token)).status).toBe(401);
  expect((await session(b.token)).status).toBe(200);
});
it('同账号跨设备上传按同一owner及client UUID收敛', async () => {
  const a = await (await login()).json() as any;
  const b = await (await login('Alice', password, crypto.randomUUID())).json() as any;
  const id = crypto.randomUUID();
  const upload = async (token: string) => {
    const form = new FormData();
    form.set('client_photo_id', id); form.set('source', 'apple_app');
    form.set('file', new Blob([encode({ width: 2, height: 2, data: new Uint8Array(16).fill(100) }, 80).data], { type: 'image/jpeg' }), 'test.jpg');
    const request = new Request('http://localhost/photos', { method: 'POST', body: form, headers: { Authorization: `Bearer ${token}` } });
    return mf.dispatchFetch(request.url, { method: 'POST', headers: Object.fromEntries(request.headers), body: await request.arrayBuffer() });
  };
  const first = await upload(a.token); expect(first.status).toBe(201);
  const second = await upload(b.token); expect(second.status).toBe(200);
  expect(await first.json()).toEqual(await second.json());
  expect((await db.prepare('SELECT owner_id FROM photos WHERE client_photo_id=?').bind(id).first() as any).owner_id).toBe('account-a');
});
it('修改密码原子撤销设备Token，保留旧管理员Token', async () => {
  const old = 'lm_' + 'a'.repeat(64);
  await db.prepare('INSERT INTO user_tokens(token_id,user_id,token_hash,created_at_ms,expires_at_ms) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(), 'account-a', hash(old), 1, Date.now() + 100000).run();
  const app = await (await login()).json() as any;
  await setPassword('new-test-password-123');
  expect((await session(app.token)).status).toBe(401);
  expect((await session(old)).status).toBe(200);
  expect((await login()).status).toBe(401);
  expect((await login('Alice', 'new-test-password-123')).status).toBe(200);
});
it('显式保留设备会话时修改密码不改变旧Token，后续默认重置仍撤销', async () => {
  const a = await (await login()).json() as any;
  const b = await (await login('Alice', password, crypto.randomUUID())).json() as any;
  const before = (await db.prepare('SELECT * FROM user_tokens ORDER BY token_id').all()).results;
  const revision = (await db.prepare("SELECT revision FROM user_passwords WHERE user_id='account-a'").first() as any).revision;
  await setPassword('preserved-password-123', true);
  expect((await db.prepare('SELECT * FROM user_tokens ORDER BY token_id').all()).results).toEqual(before);
  expect((await db.prepare("SELECT revision FROM user_passwords WHERE user_id='account-a'").first() as any).revision).not.toBe(revision);
  expect((await session(a.token)).status).toBe(200);
  expect((await session(b.token)).status).toBe(200);
  expect((await login()).status).toBe(401);
  const next = await login('Alice', 'preserved-password-123', crypto.randomUUID());
  expect(next.status).toBe(200);
  const c = await next.json() as any;
  await setPassword('default-reset-password-123');
  for (const token of [a.token, b.token, c.token]) expect((await session(token)).status).toBe(401);
  expect((await login('Alice', 'preserved-password-123')).status).toBe(401);
  expect((await login('Alice', 'default-reset-password-123')).status).toBe(200);
});
it('密码校验后并发重置时，不用旧密码签发或撤销新会话', async () => {
  let newest: any;
  const env = { DB: {
    prepare: (sql: string) => db.prepare(sql),
    batch: async (queries: any[]) => {
      await setPassword('changed-password-123');
      newest = await (await login('Alice', 'changed-password-123')).json();
      return db.batch(queries);
    },
  } };
  const request = new Request('http://localhost/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.2' }, body: JSON.stringify({ username: 'Alice', password, device_id: device }) });
  await expect(authRoute(request, env as any)).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
  expect((await session(newest.token)).status).toBe(200);
});
it('到期、停用会话不可恢复且接口不泄露Token哈希', async () => {
  const app = await (await login()).json() as any;
  const info = await (await session(app.token)).json() as any;
  expect(Object.keys(info).sort()).toEqual(['expires_at', 'token_id', 'user_id', 'username']);
  await db.prepare('UPDATE user_tokens SET created_at_ms=1, expires_at_ms=2 WHERE token_id=?').bind(app.token_id).run();
  expect((await session(app.token)).status).toBe(401);
  expect((await logout(app.token)).status).toBe(401);
  const active = await (await login()).json() as any;
  await db.prepare("UPDATE users SET status='disabled' WHERE user_id='account-a'").run();
  expect((await session(active.token)).status).toBe(401);
});
it('账户尝试限流原子生效，未知用户名也限流，窗口到期恢复', async () => {
  const statuses = await Promise.all(Array.from({ length: 12 }, (_, i) => login('Nobody', password, device, `192.0.2.${i}`).then(r => r.status)));
  expect(statuses.filter(s => s === 401)).toHaveLength(10);
  expect(statuses.filter(s => s === 429)).toHaveLength(2);
  await db.prepare('UPDATE auth_login_limits SET window_started_at_ms=1').run();
  expect((await login('Nobody')).status).toBe(401);
});
it('来源IP限流阻止通过不同用户名绕过，数据库不保存原IP', async () => {
  await db.prepare('INSERT INTO auth_login_limits(key_hash, window_started_at_ms, attempts) VALUES(?,?,?)').bind(hash('ip:192.0.2.1'), Date.now(), 60).run();
  expect((await login('NewName')).status).toBe(429);
  expect(JSON.stringify(await db.prepare('SELECT * FROM auth_login_limits').all())).not.toContain('192.0.2.1');
});
it('数据库失败不签发会话、不回退鉴权且不泄露底层异常', async () => {
  const env = { DB: { prepare: () => { throw new Error('private-storage-details'); } } };
  for (const path of ['/auth/login', '/auth/session']) {
    const request = path.endsWith('login')
      ? new Request(`http://localhost${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Alice', password, device_id: device }) })
      : new Request(`http://localhost${path}`, { headers: { Authorization: 'Bearer lm_' + 'a'.repeat(64) } });
    const response = await worker.fetch(request, env as any, {} as any);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'storage_unavailable' });
  }
});
it('拒绝未知字段、非法device ID和超长JSON；方法和无Token有明确错误', async () => {
  expect((await login('Alice', password, 'invalid')).status).toBe(400);
  expect((await mf.dispatchFetch('http://localhost/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Alice', password, device_id: device, owner_id: 'other' }) })).status).toBe(400);
  expect((await mf.dispatchFetch('http://localhost/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(16385) })).status).toBe(413);
  expect((await mf.dispatchFetch('http://localhost/auth/login')).status).toBe(405);
  expect((await session('wrong')).status).toBe(401);
});
