import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteD1Adapter } from '../src/adapters/d1-sqlite';
import { LocalFsR2Adapter } from '../src/adapters/r2-oss';
import { RemoteAiAdapter } from '../src/adapters/ai-remote';
import { SharpImagesAdapter } from '../src/adapters/images-sharp';
import { createLookMeApp } from '../src/app';
import type { ServerConfig } from '../src/config';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../worker-cloudflare/worker-upload/migrations');

function applyMigrations(adapter: SqliteD1Adapter) {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  for (const file of files) {
    adapter.db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
}

async function makeTestJpeg(width = 64, height = 48): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 120, g: 180, b: 220 },
    },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteD1Adapter', () => {
  it('applies all worker-upload migrations cleanly and enforces transactional batch rollback', async () => {
    const dir = makeTempDir('lookme-d1-');
    const adapter = new SqliteD1Adapter(join(dir, 'test.db'));
    try {
      applyMigrations(adapter);
      const fkIssues = adapter.db.prepare('PRAGMA foreign_key_check').all();
      expect(fkIssues).toEqual([]);

      const userId = randomUUID();
      const now = Date.now();
      await expect(
        adapter.batch([
          adapter.prepare('INSERT INTO users (user_id, status, created_at_ms) VALUES (?, ?, ?)').bind(userId, 'active', now),
          // Violates PRIMARY KEY constraint on duplicate user_id -> must roll back entire batch
          adapter.prepare('INSERT INTO users (user_id, status, created_at_ms) VALUES (?, ?, ?)').bind(userId, 'active', now),
        ]),
      ).rejects.toThrow();

      const row = await adapter.prepare('SELECT user_id FROM users WHERE user_id = ?').bind(userId).first();
      expect(row).toBeNull();
    } finally {
      adapter.close();
    }
  });
});

describe('LocalFsR2Adapter', () => {
  it('supports put/get/head, customMetadata, and onlyIf etagDoesNotMatch="*"', async () => {
    const dir = makeTempDir('lookme-r2-');
    const bucket = new LocalFsR2Adapter(dir);
    const data = Buffer.from('hello-comic-bytes');

    const first = await bucket.put('comics/v1/test.jpg', data, {
      httpMetadata: { contentType: 'image/jpeg' },
      customMetadata: { sha256: 'abc123' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    expect(first).not.toBeNull();

    // Second write with forbid-overwrite must return null and keep original bytes
    const duplicate = await bucket.put('comics/v1/test.jpg', Buffer.from('overwrite'), {
      onlyIf: { etagDoesNotMatch: '*' },
    });
    expect(duplicate).toBeNull();

    const fetched = await bucket.get('comics/v1/test.jpg');
    expect(fetched).not.toBeNull();
    expect(fetched!.size).toBe(data.byteLength);
    expect(fetched!.customMetadata?.sha256).toBe('abc123');
    expect(await fetched!.text()).toBe('hello-comic-bytes');
  });
});

describe('SharpImagesAdapter', () => {
  it('scales down JPEG image via Cloudflare Images binding interface', async () => {
    const jpeg = await makeTestJpeg(400, 300);
    const adapter = new SharpImagesAdapter();
    const blob = new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' });
    const result = await adapter
      .input(blob.stream())
      .transform({ width: 128, height: 128, fit: 'scale-down' })
      .output({ format: 'image/jpeg', quality: 80 });
    const response = result.response();
    expect(response.ok).toBe(true);
    expect(response.headers.get('Content-Type')).toBe('image/jpeg');
    const outBuf = Buffer.from(await response.arrayBuffer());
    const meta = await sharp(outBuf).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBeLessThanOrEqual(128);
    expect(meta.height).toBeLessThanOrEqual(128);
  });
});

describe('RemoteAiAdapter', () => {
  it('unwraps Cloudflare REST API envelope when returnRawResponse is true', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const adapter = new RemoteAiAdapter({
      accountId: 'acc_123',
      apiToken: 'tok_secret',
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenAuth = new Headers(init?.headers).get('Authorization') ?? '';
        return Response.json({
          success: true,
          result: { id: 'cmpl-1', choices: [{ finish_reason: 'stop', message: { content: '晴天街景' } }] },
        });
      },
    });
    const res = (await adapter.run('@cf/google/gemma-4-26b-a4b-it', { messages: [] }, { returnRawResponse: true })) as Response;
    expect(seenUrl).toBe('https://api.cloudflare.com/client/v4/accounts/acc_123/ai/run/@cf/google/gemma-4-26b-a4b-it');
    expect(seenAuth).toBe('Bearer tok_secret');
    expect(res.ok).toBe(true);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0].message.content).toBe('晴天街景');
  });

  it('forwards multipart payloads to custom AI gateway with secret header', async () => {
    let seenSecret = '';
    let seenContentType = '';
    const adapter = new RemoteAiAdapter({
      gatewayUrl: 'https://ai.example.com',
      gatewaySecret: 'gw-secret',
      fetchImpl: async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenSecret = headers.get('X-AI-Gateway-Secret') ?? '';
        seenContentType = headers.get('Content-Type') ?? '';
        return Response.json({ image: 'base64data', id: 'img-1' });
      },
    });
    const form = new FormData();
    form.append('prompt', 'a sunny comic');
    const encoded = new Response(form);
    const out = (await adapter.run('@cf/black-forest-labs/flux-2-klein-4b', {
      multipart: { body: encoded.body, contentType: encoded.headers.get('Content-Type') },
    })) as { image: string; id: string };
    expect(seenSecret).toBe('gw-secret');
    expect(seenContentType).toContain('multipart/form-data');
    expect(out.image).toBe('base64data');
  });
});

describe('Unified LookMeApp end-to-end (SQLite + LocalR2 + InProcessQueue + MockAI)', () => {
  it('handles healthz, photo upload -> outbox -> image2txt analysis, daily feed, and debug login', async () => {
    const dir = makeTempDir('lookme-e2e-');
    const dbPath = join(dir, 'lookme.db');
    const storageDir = join(dir, 'storage');

    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dbPath,
      storageMode: 'local',
      localStorageDir: storageDir,
      ai: {},
      hosts: { debug: 'debug.local' },
      flags: {
        photoAnalysisEnabled: true,
        outboxBatchSize: 10,
        outboxLeaseSeconds: 60,
        outboxRetryBaseSeconds: 60,
        outboxRetryMaxSeconds: 3600,
        outboxCronIntervalMs: 0,
        storyGenerationEnabled: true,
        comicGenerationEnabled: true,
        comicAllowAllAuthenticatedUsers: true,
        comicGeneratorOwnerIds: '',
        comicFlareEnabled: true,
        debugPassword: 'test-debug-password',
        debugAllowHttpCookie: false,
      },
    };

    const mockAi = {
      async run(_model: string, _input: unknown, options?: { returnRawResponse?: boolean }) {
        const payload = {
          id: 'req-e2e-1',
          choices: [{ finish_reason: 'stop', message: { content: '蓝天白云下的公园草坪。' } }],
        };
        if (options?.returnRawResponse) {
          return Response.json(payload);
        }
        return payload;
      },
    } as unknown as Ai;

    const app = createLookMeApp(config, { ai: mockAi, disableCron: true });
    try {
      applyMigrations(app.db);

      // Seed active user & bearer token
      const userId = randomUUID();
      const tokenId = randomUUID();
      const rawToken = `lm_${'a'.repeat(64)}`;
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const now = Date.now();
      await app.db.batch([
        app.db.prepare('INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, ?, ?, ?)').bind(userId, 'alice', 'active', now),
        app.db
          .prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
          .bind(tokenId, userId, tokenHash, now, now + 86_400_000),
      ]);

      // 1. /healthz
      const healthRes = await app.fetch(new Request('http://api.local/healthz'));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        version: expect.any(String),
        git_sha: expect.any(String),
        git_branch: expect.any(String),
        git_message: expect.any(String),
        git_author: expect.any(String),
        git_committed_at: expect.any(String),
        storage: 'local',
        ai_configured: true,
      });

      // 2. POST /photos -> triggers Outbox -> InProcessQueue -> worker-image2txt -> photo_analyses succeeded
      const jpeg = await makeTestJpeg(128, 96);
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'park.jpg');
      form.append('client_photo_id', randomUUID());
      form.append('source', 'apple_app');
      form.append('captured_at', '2026-12-01T10:30:00+08:00');
      form.append('captured_at_source', 'exif');

      const uploadRes = await app.fetch(
        new Request('http://api.local/photos', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}` },
          body: form,
        }),
      );
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { photo_id: string };
      expect(uploaded.photo_id).toBeTruthy();

      await app.drainBackground();

      const analysis = await app.db
        .prepare('SELECT status, result_text FROM photo_analyses WHERE photo_id = ?')
        .bind(uploaded.photo_id)
        .first<{ status: string; result_text: string }>();
      expect(analysis).toEqual({
        status: 'succeeded',
        result_text: '蓝天白云下的公园草坪。',
      });

      // 3. GET /daily (routed to worker-comic on the same single host!)
      const dailyRes = await app.fetch(
        new Request('http://api.local/daily', {
          headers: { Authorization: `Bearer ${rawToken}` },
        }),
      );
      expect(dailyRes.status).toBe(200);

      // 4. POST /api/login on HOST_DEBUG (exercises worker-debug + timingSafeEqual shim)
      const debugLoginRes = await app.fetch(
        new Request('https://debug.local/api/login', {
          method: 'POST',
          headers: {
            Host: 'debug.local',
            Origin: 'https://debug.local',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ password: 'test-debug-password' }),
        }),
      );
      expect(debugLoginRes.status).toBe(200);
      expect(debugLoginRes.headers.get('Set-Cookie')).toContain('lookme_debug=');
    } finally {
      await app.close();
    }
  });

  it('enriches /daily comics with OSS signed URLs and supports non-blocking direct upload (/photos/presign + /photos/commit)', async () => {
    const dir = makeTempDir('lookme-direct-');
    const dbPath = join(dir, 'lookme.db');
    const storageDir = join(dir, 'storage');

    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dbPath,
      storageMode: 'local',
      localStorageDir: storageDir,
      ai: {},
      hosts: {},
      flags: {
        photoAnalysisEnabled: true,
        outboxBatchSize: 10,
        outboxLeaseSeconds: 60,
        outboxRetryBaseSeconds: 60,
        outboxRetryMaxSeconds: 3600,
        outboxCronIntervalMs: 0,
        storyGenerationEnabled: true,
        comicGenerationEnabled: true,
        comicAllowAllAuthenticatedUsers: true,
        comicGeneratorOwnerIds: '',
        comicFlareEnabled: true,
        debugPassword: 'test-debug-password',
        debugAllowHttpCookie: true,
      },
    };

    const mockSigner = {
      signGetUrl: (key: string, expires = 300, process?: string) =>
        `https://lookme.oss-cn-beijing.aliyuncs.com/comics/${key}?Expires=${expires}${process ? `&x-oss-process=${encodeURIComponent(process)}` : ''}&Signature=mock`,
      signPutUrl: (key: string, expires = 300) => `https://lookme.oss-cn-beijing.aliyuncs.com/photos/${key}?Expires=${expires}&Signature=mockput`,
    };
    const mockAi = {
      async run(_model: string, _input: unknown, options?: { returnRawResponse?: boolean }) {
        const payload = { id: 'req-direct-1', choices: [{ finish_reason: 'stop', message: { content: '海边日落。' } }] };
        return options?.returnRawResponse ? Response.json(payload) : payload;
      },
    } as unknown as Ai;

    const app = createLookMeApp(config, {
      ai: mockAi,
      photosSigner: mockSigner,
      comicsSigner: mockSigner,
      disableCron: true,
    });
    try {
      applyMigrations(app.db);
      const userId = randomUUID();
      const tokenId = randomUUID();
      const rawToken = `lm_${'b'.repeat(64)}`;
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const now = Date.now();
      await app.db.batch([
        app.db.prepare('INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, ?, ?, ?)').bind(userId, 'bob', 'active', now),
        app.db
          .prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
          .bind(tokenId, userId, tokenHash, now, now + 86_400_000),
      ]);

      // 1. Direct upload: presign -> client PUTs to OSS (simulated via app.env.PHOTOS.put) -> commit (async sharp verify) -> Outbox -> image2txt
      const jpeg = await makeTestJpeg(100, 80);
      const sha256 = createHash('sha256').update(jpeg).digest('hex');
      const clientPhotoId = randomUUID();

      const presignRes = await app.fetch(
        new Request('http://api.local/photos/presign', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_photo_id: clientPhotoId,
            source: 'apple_app',
            byte_size: jpeg.byteLength,
            sha256,
            captured_at: '2026-12-01T18:00:00+08:00',
            captured_at_source: 'exif',
          }),
        }),
      );
      expect(presignRes.status).toBe(200);
      const presigned = (await presignRes.json()) as { existing: boolean; photo_id: string; object_key: string; upload_url: string };
      expect(presigned.existing).toBe(false);
      expect(presigned.upload_url).toContain('https://lookme.oss-cn-beijing.aliyuncs.com/photos/');

      // Simulate client uploading directly to OSS
      await app.env.PHOTOS.put(presigned.object_key, jpeg, { httpMetadata: { contentType: 'image/jpeg' } });

      const commitRes = await app.fetch(
        new Request('http://api.local/photos/commit', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            photo_id: presigned.photo_id,
            client_photo_id: clientPhotoId,
            source: 'apple_app',
            sha256,
            captured_at: '2026-12-01T18:00:00+08:00',
            captured_at_source: 'exif',
          }),
        }),
      );
      expect(commitRes.status).toBe(201);
      await app.drainBackground();

      const analysis = await app.db
        .prepare('SELECT status, result_text FROM photo_analyses WHERE photo_id = ?')
        .bind(presigned.photo_id)
        .first<{ status: string; result_text: string }>();
      expect(analysis).toEqual({ status: 'succeeded', result_text: '海边日落。' });

      // 2. Seed a story + succeeded comic_run and verify GET /daily returns signed image_url
      const storyRunId = randomUUID();
      const storyId = randomUUID();
      const comicRunId = randomUUID();
      const comicKey = `comics/v1/${userId}/${comicRunId}.png`;
      await app.db.batch([
        app.db
          .prepare(
            `INSERT INTO story_runs (run_id, owner_id, story_date, timezone, date_basis, story_version, analysis_version, model, input_sha256, input_json, profile_json, status, response_json, created_at_ms, updated_at_ms)
             VALUES (?, ?, '2026-12-01', 'Asia/Shanghai', 'captured_at', 'v5', 'v3', 'qwen', ?, '{}', '{}', 'succeeded', '{}', ?, ?)`,
          )
          .bind(storyRunId, userId, sha256, now, now),
        app.db
          .prepare(
            `INSERT INTO stories (story_id, owner_id, run_id, position, title, summary, image_prompt, panels_json, source_photo_ids_json, created_at_ms)
             VALUES (?, ?, ?, 0, '海边黄昏', '夕阳西下。', 'sunset prompt', '[1,2,3,4]', ?, ?)`,
          )
          .bind(storyId, userId, storyRunId, JSON.stringify([presigned.photo_id]), now),
        app.db
          .prepare(
            `INSERT INTO comic_runs (owner_id, run_id, story_id, model, profile_version, profile_json, request_sha256, input_json, status, result_object_key, result_mime_type, result_byte_size, result_sha256, result_width, result_height, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'klein', 'v1', '{}', ?, '{}', 'succeeded', ?, 'image/png', 100, ?, 1024, 1024, ?, ?)`,
          )
          .bind(userId, comicRunId, storyId, sha256, comicKey, sha256, now, now),
      ]);

      const dailyRes = await app.fetch(
        new Request('http://api.local/daily', { headers: { Authorization: `Bearer ${rawToken}` } }),
      );
      expect(dailyRes.status).toBe(200);
      const dailyBody = (await dailyRes.json()) as {
        stories: Array<{ comic?: { run_id: string; image_url?: string } | null }>;
      };
      expect(dailyBody.stories).toHaveLength(1);
      expect(dailyBody.stories[0].comic?.run_id).toBe(comicRunId);
      expect(dailyBody.stories[0].comic?.image_url).toBe(
        `https://lookme.oss-cn-beijing.aliyuncs.com/comics/${comicKey}?Expires=300&Signature=mock`,
      );

      // 3. Verify DEBUG_ALLOW_HTTP_COOKIE=true strips `; Secure` on plain http:// IP login
      const httpDebugLogin = await app.fetch(
        new Request('http://123.57.18.145:8787/api/login', {
          method: 'POST',
          headers: {
            Host: '123.57.18.145:8787',
            Origin: 'http://123.57.18.145:8787',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ password: 'test-debug-password' }),
        }),
      );
      expect(httpDebugLogin.status).toBe(200);
      const setCookie = httpDebugLogin.headers.get('Set-Cookie') ?? '';
      expect(setCookie).toContain('lookme_debug=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).not.toMatch(/;\s*Secure\b/i);

      // 4. Verify debug /photo/:id (thumb + full) and /comic/:id return 302 to OSS signed URLs
      const cookiePair = setCookie.split(';', 1)[0];
      const thumbRes = await app.fetch(
        new Request(`http://123.57.18.145:8787/photo/${presigned.photo_id}?user=${userId}&variant=thumb`, {
          headers: { Cookie: cookiePair },
        }),
      );
      expect(thumbRes.status).toBe(302);
      expect(thumbRes.headers.get('Location')).toContain('x-oss-process=image%2Fresize%2Cw_480%2Fformat%2Cwebp%2Fquality%2Cq_80');

      const fullPhotoRes = await app.fetch(
        new Request(`http://123.57.18.145:8787/photo/${presigned.photo_id}?user=${userId}`, {
          headers: { Cookie: cookiePair },
        }),
      );
      expect(fullPhotoRes.status).toBe(302);
      expect(fullPhotoRes.headers.get('Location')).not.toContain('x-oss-process=');

      const comicRedirectRes = await app.fetch(
        new Request(`http://123.57.18.145:8787/comic/${comicRunId}?user=${userId}`, {
          headers: { Cookie: cookiePair },
        }),
      );
      expect(comicRedirectRes.status).toBe(302);
      expect(comicRedirectRes.headers.get('Location')).toContain(comicKey);

      const appJsRes = await app.fetch(new Request('http://123.57.18.145:8787/app.js'));
      expect(appJsRes.status).toBe(200);
      expect(appJsRes.headers.get('Content-Security-Policy')).toContain("img-src 'self' blob: https:;");
      const appJsBody = await appJsRes.text();
      expect(appJsBody).toContain("photoPath(photo) + '&variant=thumb'");
    } finally {
      await app.close();
    }
  });
});
