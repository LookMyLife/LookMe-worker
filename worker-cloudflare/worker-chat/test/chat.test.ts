import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../worker-upload/migrations');
const ENTRY = resolve(import.meta.dirname, '../src/index.ts');

const TOKEN_A = 'lm_' + 'a'.repeat(64);
const USER_A = '11111111-1111-4111-8111-111111111111';
const DEVICE_1 = '22222222-2222-4222-8222-222222222222';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

describe('worker-chat', () => {
  let mf: Miniflare;
  let capturedPrompts: unknown[] = [];

  beforeAll(async () => {
    const built = await build({
      entryPoints: [ENTRY],
      bundle: true,
      format: 'esm',
      write: false,
      target: 'es2022',
    });
    const code = built.outputFiles[0].text;

    mf = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script: code,
      compatibilityDate: '2026-11-19',
      d1Databases: { DB: 'test-db' },
      bindings: {
        CHAT_ENABLED: true,
        CHAT_MODEL: '@cf/qwen/qwen3.8-27b',
      },
    }));

    // Apply all migrations in order
    const db = await mf.getD1Database('DB');
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const raw = readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8')
        .replace(/--[^\n]*/g, '');
      // Handle triggers with BEGIN ... END; as well as normal statements
      let buf = '';
      let inTrigger = false;
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        buf += (buf ? '\n' : '') + trimmed;
        if (/\bBEGIN\b/i.test(trimmed)) inTrigger = true;
        if (inTrigger) {
          if (/\bEND\s*;/i.test(trimmed)) {
            await db.prepare(buf).run();
            buf = '';
            inTrigger = false;
          }
        } else if (trimmed.endsWith(';')) {
          await db.prepare(buf).run();
          buf = '';
        }
      }
      if (buf.trim()) await db.prepare(buf).run();
    }

    const now = Date.now();
    await db
      .prepare(`INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, 'alice', 'active', ?)`)
      .bind(USER_A, now)
      .run();
    await db
      .prepare(
        `INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms)
         VALUES ('tok-a', ?, ?, ?, ?)`,
      )
      .bind(USER_A, sha256(TOKEN_A), now, now + 86400_000)
      .run();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('rejects unauthenticated requests', async () => {
    const res = await mf.dispatchFetch('https://chat.fudaixuexue.eu.cc/chat/sessions');
    expect(res.status).toBe(401);
  });

  it('creates, lists, and deletes sessions', async () => {
    const createRes = await mf.dispatchFetch('https://chat.fudaixuexue.eu.cc/chat/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '早安对话' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { session_id: string; title: string; is_active: boolean };
    expect(created.title).toBe('早安对话');
    expect(created.is_active).toBe(true);

    const listRes = await mf.dispatchFetch('https://chat.fudaixuexue.eu.cc/chat/sessions', {
      headers: { Authorization: `Bearer ${TOKEN_A}` },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { sessions: Array<{ session_id: string }> };
    expect(listed.sessions.some((s) => s.session_id === created.session_id)).toBe(true);

    const delRes = await mf.dispatchFetch(`https://chat.fudaixuexue.eu.cc/chat/sessions/${created.session_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN_A}` },
    });
    expect(delRes.status).toBe(204);

    const listAfter = (await (
      await mf.dispatchFetch('https://chat.fudaixuexue.eu.cc/chat/sessions', {
        headers: { Authorization: `Bearer ${TOKEN_A}` },
      })
    ).json()) as { sessions: Array<{ session_id: string }> };
    expect(listAfter.sessions.some((s) => s.session_id === created.session_id)).toBe(false);
  });

  it('persists device message and allows iPhone relay with mock AI binding', async () => {
    const workerModule = await import('../src/index.ts');
    const db = await mf.getD1Database('DB');
    capturedPrompts = [];
    const mockEnv = {
      DB: db as unknown as D1Database,
      CHAT_ENABLED: true,
      CHAT_MODEL: '@cf/qwen/qwen3.8-27b',
      AI: {
        run: async (_model: string, input: { messages: Array<{ role: string; content: string }> }) => {
          capturedPrompts.push(input.messages);
          return { response: `收到：${input.messages.at(-1)?.content}` };
        },
      } as unknown as Ai,
    };

    // 1. Device sends a message without session_id -> auto-creates active session
    const deviceReq = new Request('https://chat.fudaixuexue.eu.cc/chat/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '今天天气怎么样？', source: 'device', device_id: DEVICE_1 }),
    });
    const deviceRes = await workerModule.default.fetch(deviceReq, mockEnv);
    expect(deviceRes.status).toBe(201);
    const deviceJson = (await deviceRes.json()) as {
      session_id: string;
      user_message: { source: string; device_id: string };
      assistant_message: { content: string };
    };
    expect(deviceJson.user_message.source).toBe('device');
    expect(deviceJson.user_message.device_id).toBe(DEVICE_1);
    expect(deviceJson.assistant_message.content).toBe('收到：今天天气怎么样？');

    // 2. iPhone continues ("接力") the same session
    const iosReq = new Request('https://chat.fudaixuexue.eu.cc/chat/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: deviceJson.session_id,
        content: '那我需要带伞吗？',
        source: 'ios_app',
      }),
    });
    const iosRes = await workerModule.default.fetch(iosReq, mockEnv);
    expect(iosRes.status).toBe(201);
    // Verify history was passed to AI
    const secondCallMessages = capturedPrompts[1] as Array<{ role: string; content: string }>;
    expect(secondCallMessages.some((m) => m.content === '今天天气怎么样？')).toBe(true);
    expect(secondCallMessages.at(-1)?.content).toBe('那我需要带伞吗？');
  });
});
