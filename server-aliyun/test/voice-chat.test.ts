import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createLookMeApp } from '../src/app';
import type { ServerConfig } from '../src/config';
import type { SqliteD1Adapter } from '../src/adapters/d1-sqlite';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../worker-cloudflare/worker-upload/migrations');

function applyMigrations(adapter: SqliteD1Adapter) {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  for (const file of files) {
    adapter.db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 语音对话链路回归：设备端录一段「你好你好」的 WAV，经手机端转成 audio_base64
 * POST /chat/messages，服务端应把 WAV 包装成 qwen omni 的 input_audio 消息发给
 * DashScope，并把 SSE 流式中继回客户端。
 */
describe('chat voice relay (audio_base64 → qwen omni input_audio)', () => {
  const dirs: string[] = [];
  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** 生成一段最小但合法的 16kHz 单声道 16bit PCM WAV（约 1 秒），模拟「你好你好」录音。 */
  function makeVoiceWav(seconds = 1): Uint8Array {
    const rate = 16000;
    const samples = rate * seconds;
    const dataLen = samples * 2;
    const buf = new Uint8Array(44 + dataLen);
    const ascii = (s: string, off: number) => {
      for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
    };
    const le16 = (v: number, off: number) => {
      buf[off] = v & 0xff;
      buf[off + 1] = (v >> 8) & 0xff;
    };
    const le32 = (v: number, off: number) => {
      buf[off] = v & 0xff;
      buf[off + 1] = (v >> 8) & 0xff;
      buf[off + 2] = (v >> 16) & 0xff;
      buf[off + 3] = (v >> 24) & 0xff;
    };
    ascii('RIFF', 0);
    le32(36 + dataLen, 4);
    ascii('WAVEfmt ', 8);
    le32(16, 16);
    le16(1, 20); // PCM
    le16(1, 22); // mono
    le32(rate, 24);
    le32(rate * 2, 28);
    le16(2, 32);
    le16(16, 34);
    ascii('data', 36);
    le32(dataLen, 40);
    // 简单正弦填充，内容本身不参与断言（DashScope 被 mock）
    for (let i = 0; i < samples; i++) {
      const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 6000);
      buf[44 + i * 2] = v & 0xff;
      buf[44 + i * 2 + 1] = (v >> 8) & 0xff;
    }
    return buf;
  }

  it('relays WAV audio_base64 to DashScope input_audio and streams the reply back', async () => {
    const dir = makeTempDir('lookme-voice-');
    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dbPath: join(dir, 'lookme.db'),
      storageMode: 'local',
      localStorageDir: join(dir, 'storage'),
      ai: {},
      hosts: { debug: 'debug.local' },
      flags: {
        photoAnalysisEnabled: false,
        outboxBatchSize: 10,
        outboxLeaseSeconds: 60,
        outboxRetryBaseSeconds: 60,
        outboxRetryMaxSeconds: 3600,
        outboxCronIntervalMs: 0,
        storyGenerationEnabled: false,
        comicGenerationEnabled: false,
        comicAllowAllAuthenticatedUsers: true,
        comicGeneratorOwnerIds: '',
        comicFlareEnabled: false,
        debugAllowHttpCookie: false,
      },
    };

    const wav = makeVoiceWav(1);
    const audioBase64 = Buffer.from(wav).toString('base64');
    const captured: { url: string; body: any }[] = [];

    // mock DashScope：返回流式 SSE（delta → done）
    const mockChat = {
      apiKey: 'test-dashscope-key',
      baseUrl: 'https://dashscope.test/v1',
      model: 'qwen3.8-omni-flash',
      fetchImpl: (async (url: any, init: any) => {
        captured.push({ url: String(url), body: JSON.parse(String(init.body)) });
        const sse = [
          'data: {"choices":[{"delta":{"content":"你好"}}]}',
          'data: {"choices":[{"delta":{"content":"你好！有什么可以帮你？"}}]}',
          'data: [DONE]',
        ].join('\n\n');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as typeof fetch,
    };

    const app = createLookMeApp(config, { ai: undefined, chat: mockChat, disableCron: true });
    try {
      applyMigrations(app.db);

      // 活跃用户 + Bearer Token（与 server.test.ts 相同的种子方式）
      const userId = randomUUID();
      const tokenId = randomUUID();
      const rawToken = `lm_${'b'.repeat(64)}`;
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const now = Date.now();
      await app.db.batch([
        app.db
          .prepare('INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, ?, ?, ?)')
          .bind(userId, 'bob', 'active', now),
        app.db
          .prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
          .bind(tokenId, userId, tokenHash, now, now + 86_400_000),
      ]);

      const res = await app.fetch(
        new Request('http://api.local/chat/messages', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${rawToken}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({
            content: '',
            source: 'device',
            stream: true,
            audio_base64: audioBase64,
            audio_format: 'wav',
          }),
        }),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/event-stream');
      const sseText = await res.text();

      // 1) 请求体：WAV 被包装成 qwen omni 的 input_audio 结构
      expect(captured).toHaveLength(1);
      const sent = captured[0];
      expect(sent.url).toBe('https://dashscope.test/v1/chat/completions');
      expect(sent.body.model).toBe('qwen3.8-omni-flash');
      expect(sent.body.stream).toBe(true);
      const lastMsg = sent.body.messages[sent.body.messages.length - 1];
      expect(lastMsg.role).toBe('user');
      expect(Array.isArray(lastMsg.content)).toBe(true);
      const audioPart = lastMsg.content.find((p: any) => p.type === 'input_audio');
      expect(audioPart).toBeDefined();
      expect(audioPart.input_audio.data).toBe(`data:audio/wav;base64,${audioBase64}`);
      expect(audioPart.input_audio.format).toBe('wav');
      const textPart = lastMsg.content.find((p: any) => p.type === 'text');
      expect(textPart.text).toContain('语音');

      // 2) SSE 中继：delta 事件逐段转发，done 事件带完整会话结构
      expect(sseText).toContain('"type":"delta"');
      expect(sseText).toContain('你好');
      expect(sseText).toContain('"type":"done"');
      const doneLine = sseText
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => JSON.parse(l.slice(5)))
        .find((o: any) => o.type === 'done');
      expect(doneLine.assistant_message.content).toContain('你好！有什么可以帮你？');
      expect(doneLine.user_message.content).toBe('🎤 语音消息');

      // 3) 持久化：用户消息落库为语音占位，AI 回复含流式拼接全文
      const rows = await app.db
        .prepare('SELECT role, content FROM chat_messages ORDER BY created_at_ms ASC')
        .all<{ role: string; content: string }>();
      const contents = (rows.results ?? []).map((r) => r.content);
      expect(contents).toContain('🎤 语音消息');
      expect(contents.some((c) => c.includes('你好！有什么可以帮你？'))).toBe(true);
    } finally {
      await app.close?.();
    }
  });

  it('GET /chat/sync returns incremental messages with ids and timestamps for device sync', async () => {
    const dir = makeTempDir('lookme-sync-');
    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dbPath: join(dir, 'lookme.db'),
      storageMode: 'local',
      localStorageDir: join(dir, 'storage'),
      ai: {},
      hosts: { debug: 'debug.local' },
      flags: {
        photoAnalysisEnabled: false,
        outboxBatchSize: 10,
        outboxLeaseSeconds: 60,
        outboxRetryBaseSeconds: 60,
        outboxRetryMaxSeconds: 3600,
        outboxCronIntervalMs: 0,
        storyGenerationEnabled: false,
        comicGenerationEnabled: false,
        comicAllowAllAuthenticatedUsers: true,
        comicGeneratorOwnerIds: '',
        comicFlareEnabled: false,
        debugAllowHttpCookie: false,
      },
    };
    const mockChat = {
      apiKey: 'test-dashscope-key',
      baseUrl: 'https://dashscope.test/v1',
      model: 'qwen3.8-omni-flash',
      fetchImpl: (async () =>
        new Response('data: {"choices":[{"delta":{"content":"好的"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })) as typeof fetch,
    };
    const app = createLookMeApp(config, { chat: mockChat, disableCron: true });
    try {
      applyMigrations(app.db);
      const userId = randomUUID();
      const rawToken = `lm_${'d'.repeat(64)}`;
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const now = Date.now();
      await app.db.batch([
        app.db.prepare('INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, ?, ?, ?)').bind(userId, 'dave', 'active', now),
        app.db.prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)').bind(randomUUID(), userId, tokenHash, now, now + 86_400_000),
      ]);
      // 发一条消息产生两行记录
      const sendRes = await app.fetch(
        new Request('http://api.local/chat/messages', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: '同步测试', source: 'ios_app', stream: true }),
        }),
      );
      expect(sendRes.status).toBe(200);
      await sendRes.text();

      // 全量同步：since=0 返回 user + assistant 两条，含 id/text/ts
      const syncRes = await app.fetch(new Request('http://api.local/chat/sync?since=0', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }));
      expect(syncRes.status).toBe(200);
      const sync = (await syncRes.json()) as { messages: Array<{ id: string; role: string; text: string; ts: number }> };
      expect(sync.messages).toHaveLength(2);
      expect(sync.messages[0].role).toBe('user');
      expect(sync.messages[0].text).toBe('同步测试');
      expect(sync.messages[0].id).toMatch(/^[0-9a-f-]{36}$/);
      expect(sync.messages[0].ts).toBeGreaterThan(0);
      expect(sync.messages[1].role).toBe('assistant');

      // 增量同步：since=最后一条 ts 之后应返回空
      const lastTs = sync.messages[1].ts;
      const incRes = await app.fetch(new Request(`http://api.local/chat/sync?since=${lastTs}`, {
        headers: { Authorization: `Bearer ${rawToken}` },
      }));
      const inc = (await incRes.json()) as { messages: unknown[] };
      expect(inc.messages).toHaveLength(0);
    } finally {
      await app.close?.();
    }
  });

  it('rejects oversized audio with 413 audio_too_large', async () => {
    const dir = makeTempDir('lookme-voice-oversize-');
    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dbPath: join(dir, 'lookme.db'),
      storageMode: 'local',
      localStorageDir: join(dir, 'storage'),
      ai: {},
      hosts: { debug: 'debug.local' },
      flags: {
        photoAnalysisEnabled: false,
        outboxBatchSize: 10,
        outboxLeaseSeconds: 60,
        outboxRetryBaseSeconds: 60,
        outboxRetryMaxSeconds: 3600,
        outboxCronIntervalMs: 0,
        storyGenerationEnabled: false,
        comicGenerationEnabled: false,
        comicAllowAllAuthenticatedUsers: true,
        comicGeneratorOwnerIds: '',
        comicFlareEnabled: false,
        debugAllowHttpCookie: false,
      },
    };
    const mockChat = {
      apiKey: 'test-dashscope-key',
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    };
    const app = createLookMeApp(config, { chat: mockChat, disableCron: true });
    try {
      applyMigrations(app.db);
      const userId = randomUUID();
      const tokenId = randomUUID();
      const rawToken = `lm_${'c'.repeat(64)}`;
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const now = Date.now();
      await app.db.batch([
        app.db
          .prepare('INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, ?, ?, ?)')
          .bind(userId, 'carol', 'active', now),
        app.db
          .prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
          .bind(tokenId, userId, tokenHash, now, now + 86_400_000),
      ]);
      const res = await app.fetch(
        new Request('http://api.local/chat/messages', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: '',
            source: 'device',
            audio_base64: 'x'.repeat(4 * 1024 * 1024 + 1),
            audio_format: 'wav',
          }),
        }),
      );
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ error: 'audio_too_large' });
    } finally {
      await app.close?.();
    }
  });
});
