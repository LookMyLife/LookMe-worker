interface DeviceRow {
  device_id: string;
  owner_id: string;
  device_name: string;
  model: string;
  paired_at_ms: number;
  last_seen_at_ms: number;
  status: string;
}

export class DeviceError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (data: unknown, status: number) =>
  Response.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });

function formatDevice(row: DeviceRow) {
  return {
    device_id: row.device_id,
    device_name: row.device_name,
    model: row.model,
    paired_at: new Date(row.paired_at_ms).toISOString(),
    last_seen_at: new Date(row.last_seen_at_ms).toISOString(),
    status: row.status,
  };
}

export async function deviceRoute(
  request: Request,
  db: D1Database,
  authenticate: () => Promise<string>,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/devices') {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    }
    const owner = await authenticate();
    const rows = await db
      .prepare(
        `SELECT device_id, owner_id, device_name, model, paired_at_ms, last_seen_at_ms, status
         FROM devices WHERE owner_id = ? AND status = 'active' ORDER BY paired_at_ms DESC`,
      )
      .bind(owner)
      .all<DeviceRow>();
    return json({ devices: (rows.results ?? []).map(formatDevice) }, 200);
  }

  if (path === '/devices/pair') {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }
    const owner = await authenticate();
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new DeviceError(400, 'invalid_json');
    }
    const rawId = typeof body.device_id === 'string' ? body.device_id.trim().toLowerCase() : '';
    const deviceName = typeof body.device_name === 'string' && body.device_name.trim()
      ? body.device_name.trim().slice(0, 64)
      : 'LookMe Device';
    const model = typeof body.model === 'string' && body.model.trim()
      ? body.model.trim().slice(0, 64)
      : 'LookMe Device';
    if (!UUID.test(rawId)) {
      throw new DeviceError(400, 'invalid_device_id');
    }

    const now = Date.now();
    // device_reset：设备端已被持有者「断开/重新广播」（DEVICE_INFO paired=false），
    // 允许新账号接管；否则 active 且属他人时拒绝（防他人顺手绑定）。
    const deviceReset = body.device_reset === true;
    const existing = await db
      .prepare(
        `SELECT device_id, owner_id, device_name, model, paired_at_ms, last_seen_at_ms, status
         FROM devices WHERE device_id = ?`,
      )
      .bind(rawId)
      .first<DeviceRow>();

    if (existing && existing.status === 'active' && existing.owner_id !== owner && !deviceReset) {
      throw new DeviceError(409, 'device_already_paired');
    }

    if (existing) {
      await db
        .prepare(
          `UPDATE devices
           SET owner_id = ?, device_name = ?, model = ?, last_seen_at_ms = ?, status = 'active'
           WHERE device_id = ?`,
        )
        .bind(owner, deviceName, model, now, rawId)
        .run();
      if (existing.owner_id !== owner) {
        // 跨账号接管：立即撤销前任持有者为该设备签发的专用云端 Token，防止旧账号残留直连权限
        await db
          .prepare(
            `UPDATE user_tokens SET revoked_at_ms = ?
             WHERE user_id = ? AND device_id = ? AND revoked_at_ms IS NULL`,
          )
          .bind(now, existing.owner_id, rawId)
          .run();
      }
      return json(
        formatDevice({
          device_id: rawId,
          owner_id: owner,
          device_name: deviceName,
          model,
          paired_at_ms: existing.owner_id === owner ? existing.paired_at_ms : now,
          last_seen_at_ms: now,
          status: 'active',
        }),
        200,
      );
    }

    await db
      .prepare(
        `INSERT INTO devices (device_id, owner_id, device_name, model, paired_at_ms, last_seen_at_ms, status)
         VALUES (?, ?, ?, ?, ?, ?, 'active')`,
      )
      .bind(rawId, owner, deviceName, model, now, now)
      .run();

    return json(
      formatDevice({
        device_id: rawId,
        owner_id: owner,
        device_name: deviceName,
        model,
        paired_at_ms: now,
        last_seen_at_ms: now,
        status: 'active',
      }),
      201,
    );
  }

  if (path === '/devices/token') {
    // 方案 B：为已配对设备签发专用云端 Token（device_id 标记），经主 App GATT 安全下发到设备；
    // 设备在主 App 被强杀后可用它直连 VPS。改密码默认撤销所有设备会话（0008 触发器）。
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }
    const owner = await authenticate();
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new DeviceError(400, 'invalid_json');
    }
    const deviceId = typeof body.device_id === 'string' ? body.device_id.trim().toLowerCase() : '';
    if (!UUID.test(deviceId)) throw new DeviceError(400, 'invalid_device_id');
    const days = typeof body.days === 'number' && Number.isInteger(body.days) ? body.days : 90;
    if (days < 1 || days > 365) throw new DeviceError(400, 'invalid_expiry');

    // 必须是本账号当前 active 的已配对设备
    const device = await db
      .prepare(`SELECT device_id FROM devices WHERE device_id = ? AND owner_id = ? AND status = 'active'`)
      .bind(deviceId, owner)
      .first<{ device_id: string }>();
    if (!device) throw new DeviceError(404, 'device_not_found');

    // 每设备同时只保留一个有效 Token：签发前先撤销旧设备 Token（幂等轮换）
    await db
      .prepare(
        `UPDATE user_tokens SET revoked_at_ms = ?
         WHERE user_id = ? AND device_id = ? AND revoked_at_ms IS NULL`,
      )
      .bind(Date.now(), owner, deviceId)
      .run();

    const raw = `lm_${crypto.getRandomValues(new Uint8Array(32)).reduce((acc, b) => acc + b.toString(16).padStart(2, '0'), '')}`;
    const hashBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
    const tokenHash = Array.from(new Uint8Array(hashBytes), (b) => b.toString(16).padStart(2, '0')).join('');
    const tokenId = crypto.randomUUID();
    const now = Date.now();
    const expires = now + days * 86400000;
    await db
      .prepare(
        `INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms, device_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(tokenId, owner, tokenHash, now, expires, deviceId)
      .run();
    return json({ token: raw, token_id: tokenId, expires_at: new Date(expires).toISOString() }, 201);
  }

  const singleMatch = /^\/devices\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(path);
  if (singleMatch) {
    if (request.method !== 'DELETE') {
      return new Response(null, { status: 405, headers: { Allow: 'DELETE' } });
    }
    const owner = await authenticate();
    const deviceId = singleMatch[1].toLowerCase();
    const now = Date.now();
    const result = await db
      .prepare(`UPDATE devices SET status = 'unpaired', last_seen_at_ms = ? WHERE device_id = ? AND owner_id = ? AND status = 'active'`)
      .bind(now, deviceId, owner)
      .run();
    if (!result.meta.changes) {
      throw new DeviceError(404, 'device_not_found');
    }
    // 混合架构安全闭环：解绑时同步撤销该设备的专用云端 Token（不影响主 App 自身会话）
    await db
      .prepare(
        `UPDATE user_tokens SET revoked_at_ms = ?
         WHERE user_id = ? AND device_id = ? AND revoked_at_ms IS NULL`,
      )
      .bind(now, owner, deviceId)
      .run();
    return new Response(null, { status: 204 });
  }

  return null;
}
