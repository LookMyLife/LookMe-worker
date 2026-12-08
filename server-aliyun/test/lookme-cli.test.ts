import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLookMeApp } from '../src/app';
import type { ServerConfig } from '../src/config';
import { runLookmeCli } from '../src/lookme-cli';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../worker-cloudflare/worker-upload/migrations');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function initMigratedDb(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  db.close();
}

function makeTestConfig(dir: string, dbPath: string): ServerConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    dbPath,
    storageMode: 'local',
    localStorageDir: join(dir, 'storage'),
    ai: {},
    hosts: {},
    flags: {
      photoAnalysisEnabled: false,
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
      dailyReviewEnabled: true,
      debugAllowHttpCookie: false,
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Unified lookme CLI (user / token / story / comic / review / ops)', () => {
  it('renders detailed --help for root and every command group', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => logs.push(String(msg ?? '')));

    for (const args of [
      ['--help'],
      ['user', '--help'],
      ['token', '--help'],
      ['story', '--help'],
      ['comic', '--help'],
      ['review', '--help'],
      ['ops', '--help'],
    ]) {
      logs.length = 0;
      await runLookmeCli(args);
      expect(logs.join('\n')).toContain('用法：');
    }
  });

  it('handles full user CRUD + token issue/list/revoke/revoke-all lifecycle', async () => {
    const dir = makeTempDir('lookme-cli-user-');
    const dbPath = join(dir, 'lookme.db');
    initMigratedDb(dbPath);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => logs.push(String(msg ?? '')));

    await runLookmeCli(['user', 'create', '--username', 'alice', '--db', dbPath]);
    expect(logs.at(-1)).toContain('用户已创建：alice');

    await runLookmeCli(['user', 'show', '--user', 'alice', '--db', dbPath]);
    expect(logs.at(-1)).toContain('用户名：alice');

    await runLookmeCli(['user', 'rename', '--user', 'alice', '--username', 'alice2', '--db', dbPath]);
    expect(logs.at(-1)).toContain('→ alice2');

    const passFile = join(dir, 'alice2.pass');
    writeFileSync(passFile, 'very-strong-password-123\n', { mode: 0o600 });
    await runLookmeCli(['user', 'set-password', '--user', 'alice2', '--password-file', passFile, '--db', dbPath]);
    expect(logs.at(-1)).toContain('密码已设置：alice2');

    const tokenFile = join(dir, 'alice2.token');
    await runLookmeCli(['token', 'issue', '--user', 'alice2', '--out', tokenFile, '--days', '30', '--db', dbPath]);
    expect(readFileSync(tokenFile, 'utf8').trim()).toMatch(/^lm_[0-9a-f]{64}$/);
    const tokenIdMatch = /token_id=([0-9a-f-]+)/.exec(logs.at(-1) ?? '');
    expect(tokenIdMatch).not.toBeNull();

    await runLookmeCli(['token', 'list', '--user', 'alice2', '--db', dbPath]);
    expect(logs.some((l) => l.includes('(管理员/CLI)') && l.includes('有效'))).toBe(true);

    await runLookmeCli(['token', 'revoke', '--token-id', tokenIdMatch![1], '--db', dbPath]);
    expect(logs.at(-1)).toContain('Token 已注销');

    const tokenFile2 = join(dir, 'alice2-second.token');
    await runLookmeCli(['token', 'issue', '--user', 'alice2', '--out', tokenFile2, '--db', dbPath]);
    await runLookmeCli(['token', 'revoke-all', '--user', 'alice2', '--db', dbPath]);
    expect(logs.at(-1)).toContain('已批量注销 1 条 Token');

    await runLookmeCli(['user', 'disable', '--user', 'alice2', '--db', dbPath]);
    await runLookmeCli(['user', 'enable', '--user', 'alice2', '--db', dbPath]);

    // Clean empty user can be deleted
    await runLookmeCli(['user', 'create', '--username', 'tempuser', '--db', dbPath]);
    await runLookmeCli(['user', 'delete', '--user', 'tempuser', '--db', dbPath]);
    expect(logs.at(-1)).toContain('用户已删除：tempuser');
  });

  it('supports story/comic/review preview, listing, and local user-scoped execution without leaving ephemeral tokens', async () => {
    const dir = makeTempDir('lookme-cli-gen-');
    const dbPath = join(dir, 'lookme.db');
    initMigratedDb(dbPath);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => logs.push(String(msg ?? '')));

    await runLookmeCli(['user', 'create', '--username', 'lolo', '--db', dbPath]);

    const db = new DatabaseSync(dbPath);
    const user = db.prepare("SELECT user_id FROM users WHERE username = 'lolo'").get() as { user_id: string };
    const photoId = randomUUID();
    const ts = Date.parse('2026-12-07T18:30:00+08:00');
    db.prepare(
      `INSERT INTO photos (photo_id, owner_id, client_photo_id, object_key, sha256, byte_size, width, height, source, captured_at_ms, captured_at_source, uploaded_at_ms)
       VALUES (?, ?, ?, ?, ?, 1024, 640, 480, 'apple_app', ?, 'exif', ?)`,
    ).run(photoId, user.user_id, randomUUID(), `photos/v1/${user.user_id}/${photoId}.jpg`, 'a'.repeat(64), ts, ts);
    db.prepare(
      `INSERT INTO photo_analyses (photo_id, analysis_version, status, model, provider_attempt_id, provider_submitted_at_ms, result_text, next_attempt_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, 'v2', 'succeeded', '@cf/google/gemma-4-26b-a4b-it', ?, ?, '在餐桌旁吃晚饭，黑猫在旁边玩逗猫棒。', ?, ?, ?)`,
    ).run(photoId, randomUUID(), ts, ts, ts, ts);
    db.close();

    // Story preview (no AI call)
    await runLookmeCli(['story', 'generate', '--user', 'lolo', '--date', '2026-12-07', '--db', dbPath]);
    expect(logs.some((l) => l.includes('[story preview]') && l.includes('photos=1 analyzed=1'))).toBe(true);

    // Review generate with mock AI via local app
    const mockAi = {
      async run(_model: string, _input: Record<string, unknown>, options?: { returnRawResponse?: boolean }) {
        const content = JSON.stringify({
          headline: '晚餐有猫作伴',
          mood_emoji: '🔥',
          motifs: [
            { label: '一起晚餐', icon_key: 'dinner', emoji: '🍽️' },
            { label: '逗猫玩耍', icon_key: 'cat', emoji: '🐈‍⬛' },
            { label: '居家放松', icon_key: 'home', emoji: '🛋️' },
          ],
          items: [
            { emoji: '🍽️', title: '傍晚晚餐', summary: '和黑猫一起度过晚餐时光。', start_time: '18:30', end_time: '' },
          ],
          closing_note: '今天也在认真生活。',
        });
        const payload = { id: 'mock-1', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] };
        return options?.returnRawResponse
          ? new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
          : payload;
      },
    } as unknown as Ai;

    await runLookmeCli(
      ['review', 'generate', '--user', 'lolo', '--date', '2026-12-07', '--confirm-model-call', '--db', dbPath],
      { createApp: (p) => createLookMeApp(makeTestConfig(dir, p), { ai: mockAi, disableCron: true }) },
    );

    logs.length = 0;
    await runLookmeCli(['review', 'list', '--user', 'lolo', '--db', dbPath]);
    expect(logs.some((l) => l.includes('2026-12-07') && l.includes('晚餐有猫作伴'))).toBe(true);

    // Ephemeral tokens must never remain in user_tokens
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const tokenCount = verifyDb.prepare('SELECT COUNT(*) AS c FROM user_tokens').get() as { c: number };
    verifyDb.close();
    expect(tokenCount.c).toBe(0);

    // ops status includes daily_reviews count
    logs.length = 0;
    await runLookmeCli(['ops', 'status', '--db', dbPath]);
    const opsStatus = JSON.parse(logs[0]) as { daily_reviews: number; users: { active: number } };
    expect(opsStatus.daily_reviews).toBe(1);
    expect(opsStatus.users.active).toBe(1);
  });
});
