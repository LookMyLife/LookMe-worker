import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import worker from '../src/index';

let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare['getD1Database']>>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface Token {
  raw: string;
}

async function seedUser(userId: string): Promise<Token> {
  const raw = `lm_${'a'.repeat(63)}${userId.slice(-1)}`;
  await db
    .prepare(
      `INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(crypto.randomUUID(), userId, hash(raw), Date.now(), Date.now() + 86_400_000)
    .run();
  return { raw };
}

const pair = (token: string, deviceId: string, extra: Record<string, unknown> = {}) =>
  mf.dispatchFetch('http://localhost/devices/pair', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId, device_name: 'Z01', model: 'NEWMAN Z01_N70S', ...extra }),
  });

beforeAll(async () => {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-11-19',
      d1Databases: ['DB'],
      r2Buckets: ['PHOTOS'],
      bindings: { PHOTO_ANALYSIS_ENABLED: false, OUTBOX_BATCH_SIZE: 10, OUTBOX_LEASE_SECONDS: 60, OUTBOX_RETRY_BASE_SECONDS: 60, OUTBOX_RETRY_MAX_SECONDS: 3600 },
    }),
  );
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    const sql = (await readFile(`migrations/${file}`, 'utf8')).replace(/--[^\n]*/g, '');
    for (const statement of sql.split(/;(?!\s*END\b)/i).filter(s => s.trim())) await db.prepare(statement).run();
  }
}, 30000);

beforeEach(async () => {
  await db.prepare('DELETE FROM user_tokens').run();
  await db.prepare('DELETE FROM devices').run();
  await db
    .prepare(`INSERT INTO users (user_id, username, created_at_ms) VALUES ('account-a', 'Alice', 1) ON CONFLICT(user_id) DO UPDATE SET status='active'`)
    .run();
  await db
    .prepare(`INSERT INTO users (user_id, username, created_at_ms) VALUES ('account-b', 'Bob', 1) ON CONFLICT(user_id) DO UPDATE SET status='active'`)
    .run();
});

afterAll(async () => { await mf?.dispose(); });

it('新设备首次绑定成功', async () => {
  const { raw } = await seedUser('account-a');
  const res = await pair(raw, crypto.randomUUID());
  expect(res.status).toBe(201);
  const body = (await res.json()) as { device_id: string; status: string };
  expect(body.status).toBe('active');
  const row = await db.prepare(`SELECT owner_id FROM devices WHERE device_id = ?`).bind(body.device_id).first<{ owner_id: string }>();
  expect(row?.owner_id).toBe('account-a');
});

it('换账号直接抢绑 active 设备仍被 409 拒绝', async () => {
  const deviceId = crypto.randomUUID();
  const a = await seedUser('account-a');
  const b = await seedUser('account-b');
  expect((await pair(a.raw, deviceId)).status).toBe(201);
  const res = await pair(b.raw, deviceId);
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toBe('device_already_paired');
});

it('设备被持有者重置后（device_reset）新账号可接管', async () => {
  const deviceId = crypto.randomUUID();
  const a = await seedUser('account-a');
  const b = await seedUser('account-b');
  expect((await pair(a.raw, deviceId)).status).toBe(201);

  // 设备端已断开重新广播（DEVICE_INFO paired=false → device_reset=true）
  const takeover = await pair(b.raw, deviceId, { device_reset: true });
  expect(takeover.status).toBe(200);
  const body = (await takeover.json()) as { status: string };
  expect(body.status).toBe('active');

  // 数据库唯一 active 归属切到新账号
  const rows = await db
    .prepare(`SELECT owner_id, status FROM devices WHERE device_id = ?`)
    .bind(deviceId)
    .all<{ owner_id: string; status: string }>();
  expect((rows.results ?? []).map((r) => r.owner_id)).toEqual(['account-b']);
  expect((rows.results ?? []).every((r) => r.status === 'active' || r.status === 'unpaired')).toBe(true);

  // 旧账号（未带 device_reset）再抢回去仍被拒
  expect((await pair(a.raw, deviceId)).status).toBe(409);
});

it('POST /devices/token 签发/轮换设备专用 Token（须为已配对设备）', async () => {
  const deviceId = crypto.randomUUID();
  const a = await seedUser('account-a');
  const b = await seedUser('account-b');
  expect((await pair(a.raw, deviceId)).status).toBe(201);

  // 未配对设备的账号无权签发
  const otherDevice = crypto.randomUUID();
  expect((await pair(a.raw, otherDevice)).status).toBe(201);
  const notPaired = await mf.dispatchFetch('http://localhost/devices/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${a.raw}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: crypto.randomUUID() }),
  });
  expect(notPaired.status).toBe(404);

  // 已配对设备签发成功，返回 lm_ 格式 Token
  const issue = await mf.dispatchFetch('http://localhost/devices/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${a.raw}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId, days: 30 }),
  });
  expect(issue.status).toBe(201);
  const issued = (await issue.json()) as { token: string; token_id: string; expires_at: string };
  expect(issued.token).toMatch(/^lm_[0-9a-f]{64}$/);
  expect(issued.expires_at).toBeTruthy();

  // 库中只存哈希，且带 device_id 标记
  const row = await db
    .prepare(`SELECT device_id, revoked_at_ms FROM user_tokens WHERE token_id = ?`)
    .bind(issued.token_id)
    .first<{ device_id: string; revoked_at_ms: number | null }>();
  expect(row?.device_id).toBe(deviceId);
  expect(row?.revoked_at_ms).toBeNull();

  // 设备 Token 能通过鉴权（用 /devices 列表验证）
  const listed = await mf.dispatchFetch('http://localhost/devices', {
    headers: { Authorization: `Bearer ${issued.token}` },
  });
  expect(listed.status).toBe(200);

  // 再次签发轮换：旧 Token 撤销、新 Token 有效
  const reissue = await mf.dispatchFetch('http://localhost/devices/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${a.raw}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId, days: 30 }),
  });
  expect(reissue.status).toBe(201);
  const renewed = (await reissue.json()) as { token: string };
  const oldRow = await db
    .prepare(`SELECT revoked_at_ms FROM user_tokens WHERE token_id = ?`)
    .bind(issued.token_id)
    .first<{ revoked_at_ms: number | null }>();
  expect(oldRow?.revoked_at_ms).not.toBeNull();
  const stillWorks = await mf.dispatchFetch('http://localhost/devices', {
    headers: { Authorization: `Bearer ${issued.token}` },
  });
  expect(stillWorks.status).toBe(401);

  // 他人账号对不属于自己的设备签发被拒
  const foreign = await mf.dispatchFetch('http://localhost/devices/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${b.raw}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId }),
  });
  expect(foreign.status).toBe(404);
});

it('同账号重复 pair 幂等返回 200', async () => {
  const deviceId = crypto.randomUUID();
  const a = await seedUser('account-a');
  expect((await pair(a.raw, deviceId)).status).toBe(201);
  const again = await pair(a.raw, deviceId, { device_reset: true });
  expect(again.status).toBe(200);
  const row = await db.prepare(`SELECT owner_id FROM devices WHERE device_id = ?`).bind(deviceId).first<{ owner_id: string }>();
  expect(row?.owner_id).toBe('account-a');
});

it('DELETE /devices/:id 解绑同步撤销设备专用 Token，保留主 App 会话', async () => {
  const deviceId = crypto.randomUUID();
  const a = await seedUser('account-a');
  expect((await pair(a.raw, deviceId)).status).toBe(201);

  const issue = await mf.dispatchFetch('http://localhost/devices/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${a.raw}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId }),
  });
  expect(issue.status).toBe(201);
  const issued = (await issue.json()) as { token: string; token_id: string };

  // 解绑前设备 Token 可用
  expect((await mf.dispatchFetch('http://localhost/devices', { headers: { Authorization: `Bearer ${issued.token}` } })).status).toBe(200);

  // 解绑设备
  const unpair = await mf.dispatchFetch(`http://localhost/devices/${deviceId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${a.raw}` },
  });
  expect(unpair.status).toBe(204);

  // 设备专用 Token 立即失效，主 App 会话仍有效
  expect((await mf.dispatchFetch('http://localhost/devices', { headers: { Authorization: `Bearer ${issued.token}` } })).status).toBe(401);
  expect((await mf.dispatchFetch('http://localhost/devices', { headers: { Authorization: `Bearer ${a.raw}` } })).status).toBe(200);
});

it('跨账号 device_reset 接管时立即撤销原持有者的设备专用 Token', async () => {
  const deviceId = crypto.randomUUID();
  const a = await seedUser('account-a');
  const b = await seedUser('account-b');
  expect((await pair(a.raw, deviceId)).status).toBe(201);

  const issueA = await mf.dispatchFetch('http://localhost/devices/token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${a.raw}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId }),
  });
  expect(issueA.status).toBe(201);
  const tokenA = ((await issueA.json()) as { token: string }).token;

  // 新账号通过 device_reset 接管
  expect((await pair(b.raw, deviceId, { device_reset: true })).status).toBe(200);

  // 原持有者设备 Token 立即失效，原持有者主 App 会话不受影响
  expect((await mf.dispatchFetch('http://localhost/devices', { headers: { Authorization: `Bearer ${tokenA}` } })).status).toBe(401);
  expect((await mf.dispatchFetch('http://localhost/devices', { headers: { Authorization: `Bearer ${a.raw}` } })).status).toBe(200);
});
