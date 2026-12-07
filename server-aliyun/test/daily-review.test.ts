import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLookMeApp } from '../src/app';
import type { ServerConfig } from '../src/config';
import { dailyReview } from '#worker-registry';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../worker-cloudflare/worker-upload/migrations');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeConfig(dir: string): ServerConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    dbPath: join(dir, 'lookme.db'),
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
      dailyReviewModel: '@cf/qwen/qwen3.8-27b',
      dailyReviewHourBj: 23,
      dailyReviewMinuteBj: 55,
      debugAllowHttpCookie: false,
    },
  };
}

function applyAllMigrations(db: { exec(sql: string): unknown }) {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

describe('Daily Review end-to-end (Cloudflare Workers AI + SQLite + GET /daily)', () => {
  it('aggregates Beijing-day photos, stories, and chats, generates via CF AI schema, persists, and serves via GET /daily', async () => {
    const dir = makeTempDir('lookme-daily-review-');
    const calls: Array<{ model: string; input: Record<string, unknown> }> = [];

    const mockAi = {
      async run(model: string, input: Record<string, unknown>, options?: { returnRawResponse?: boolean }) {
        calls.push({ model, input });
        const content = JSON.stringify({
          headline: '晚餐有猫作伴，饭后还有逗猫棒',
          mood_emoji: '🔥',
          motifs: [
            { label: '超市选菜', icon_key: 'grocery', emoji: '🛒' },
            { label: '一起晚餐', icon_key: 'dinner', emoji: '🍽️' },
            { label: '逗猫玩耍', icon_key: 'cat', emoji: '🐈‍⬛' },
          ],
          items: [
            {
              emoji: '💻',
              title: '工位收尾离开',
              summary: '聊到工资话题，还向政委打了声招呼。',
              start_time: '16:47',
              end_time: '16:51',
            },
            {
              emoji: '🛒',
              title: '超市挑选食材',
              summary: '看过冷柜里的肉，又拿了包装好的蔬菜。',
              start_time: '17:23',
              end_time: '17:24',
            },
          ],
          closing_note: '谢谢光临今日份生活，晚安好梦。',
        });
        const payload = {
          id: 'cf-req-1',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
        };
        if (options?.returnRawResponse) {
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return payload;
      },
    } as unknown as Ai;

    const app = createLookMeApp(makeConfig(dir), { ai: mockAi, disableCron: true });
    try {
      applyAllMigrations(app.db.db);
      expect(app.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const ownerA = randomUUID();
      const ownerB = randomUUID();
      const tokenA = 'lm_' + 'a'.repeat(64);
      const tokenB = 'lm_' + 'b'.repeat(64);
      const now = Date.parse('2026-11-24T23:55:00+08:00');

      // Seed two active users
      for (const [uid, name, token] of [
        [ownerA, 'lolo', tokenA],
        [ownerB, 'other', tokenB],
      ] as const) {
        await app.db
          .prepare('INSERT INTO users (user_id, username, status, created_at_ms) VALUES (?, ?, ?, ?)')
          .bind(uid, name, 'active', now)
          .run();
        await app.db
          .prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
          .bind(randomUUID(), uid, sha256(token), now, Date.now() + 86400_000)
          .run();
      }

      // Seed Beijing 2026-11-24 photo + succeeded analysis for ownerA (17:23 BJ)
      const photoId = randomUUID();
      const photoMs = Date.parse('2026-11-24T17:23:00+08:00');
      await app.db
        .prepare(
          `INSERT INTO photos (photo_id, owner_id, client_photo_id, object_key, sha256, byte_size, width, height, source, captured_at_ms, captured_at_source, uploaded_at_ms)
           VALUES (?, ?, ?, ?, ?, 1024, 640, 480, 'apple_app', ?, 'exif', ?)`,
        )
        .bind(photoId, ownerA, randomUUID(), `photos/v1/${ownerA}/${photoId}.jpg`, '0'.repeat(64), photoMs, photoMs)
        .run();
      await app.db
        .prepare(
          `INSERT INTO photo_analyses (photo_id, analysis_version, status, model, provider_attempt_id, provider_submitted_at_ms, result_text, next_attempt_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, 'v3', 'succeeded', '@cf/meta/llama', ?, ?, '在超市冷柜前挑选肉和包装好的青菜。', ?, ?, ?)`,
        )
        .bind(photoId, randomUUID(), photoMs, photoMs, photoMs, photoMs)
        .run();

      // Seed a succeeded story for ownerA on 2026-11-24
      const storyRunId = randomUUID();
      const storyId = randomUUID();
      await app.db
        .prepare(
          `INSERT INTO story_runs (run_id, owner_id, story_date, timezone, date_basis, story_version, analysis_version, model,
             input_sha256, input_json, profile_json, status, response_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, '2026-11-24', 'Asia/Shanghai', 'upload', 'v5', 'v2', '@cf/qwen/qwen3.8-27b', ?, '{}', '{}', 'succeeded', '{}', ?, ?)`,
        )
        .bind(storyRunId, ownerA, '1'.repeat(64), photoMs, photoMs)
        .run();
      const panels = [1, 2, 3, 4].map((panel) => ({
        panel,
        description: '场景分镜',
        image_prompt: '温暖漫画分镜',
        source_photo_ids: [photoId],
      }));
      await app.db
        .prepare(
          `INSERT INTO stories (story_id, owner_id, run_id, position, title, summary, image_prompt, panels_json, source_photo_ids_json, created_at_ms)
           VALUES (?, ?, ?, 0, '下班买菜做饭', '下班赶回家做饭，洗完碗还逗了逗猫。', 'comic', ?, ?, ?)`,
        )
        .bind(storyId, ownerA, storyRunId, JSON.stringify(panels), JSON.stringify([photoId]), photoMs)
        .run();

      // Seed Beijing 2026-11-24 chat message for ownerA (16:47 BJ)
      const sessionId = randomUUID();
      const chatMs = Date.parse('2026-11-24T16:47:00+08:00');
      await app.db
        .prepare(
          `INSERT INTO chat_sessions (session_id, owner_id, title, is_active, created_at_ms, updated_at_ms)
           VALUES (?, ?, '日常对话', 1, ?, ?)`,
        )
        .bind(sessionId, ownerA, chatMs, chatMs)
        .run();
      await app.db
        .prepare(
          `INSERT INTO chat_messages (message_id, session_id, owner_id, role, content, source, created_at_ms)
           VALUES (?, ?, ?, 'user', '刚在工位聊到工资话题，还向政委打了声招呼，准备去超市。', 'device', ?)`,
        )
        .bind(randomUUID(), sessionId, ownerA, chatMs)
        .run();

      // Before cron runs: GET /daily must return empty reviews array (App shows nothing when DB has no review)
      const beforeRes = await app.fetch(
        new Request('http://127.0.0.1/daily', { headers: { Authorization: `Bearer ${tokenA}` } }),
      );
      expect(beforeRes.status).toBe(200);
      const beforeJson = (await beforeRes.json()) as { stories: unknown[]; reviews: unknown[] };
      expect(beforeJson.stories).toHaveLength(1);
      expect(beforeJson.reviews).toEqual([]);

      // Run daily review cron at 2026-11-24 23:55 Beijing time
      const cronResult = await app.runDailyReviewCron(now);
      expect(cronResult).toEqual({ date: '2026-11-24', generated: 1, failed: 0 });
      expect(calls).toHaveLength(1);
      expect(calls[0].model).toBe('@cf/qwen/qwen3.8-27b');
      expect(calls[0].input.chat_template_kwargs).toEqual({ enable_thinking: false });
      const userPrompt = (calls[0].input.messages as Array<{ content: string }>)[1].content;
      const parsedInput = JSON.parse(userPrompt);
      expect(parsedInput.photos).toHaveLength(1);
      expect(parsedInput.photos[0].time_bj).toBe('17:23');
      expect(parsedInput.stories).toHaveLength(1);
      expect(parsedInput.chats).toHaveLength(1);
      expect(parsedInput.chats[0].time_bj).toBe('16:47');

      // Re-running cron on same day must be idempotent (no duplicate AI call)
      const secondCron = await app.runDailyReviewCron(now + 60_000);
      expect(secondCron).toEqual({ date: '2026-11-24', generated: 0, failed: 0 });
      expect(calls).toHaveLength(1);

      // GET /daily for ownerA now returns the persisted review matching App contract
      const afterRes = await app.fetch(
        new Request('http://127.0.0.1/daily', { headers: { Authorization: `Bearer ${tokenA}` } }),
      );
      expect(afterRes.status).toBe(200);
      const afterJson = (await afterRes.json()) as {
        date: string | null;
        timezone: string;
        stories: unknown[];
        reviews: Array<{
          review_id: string;
          date: string;
          receipt_no: string;
          headline: string;
          mood_emoji: string;
          display_time: string;
          motifs: Array<{ label: string; icon_key: string; emoji: string; icon_url: string | null }>;
          items: Array<{ index: number; start_time: string; end_time: string | null }>;
          closing_note: string;
        }>;
      };
      expect(afterJson.date).toBeNull();
      expect(afterJson.reviews).toHaveLength(1);
      expect(afterJson.reviews[0]).toMatchObject({
        date: '2026-11-24',
        headline: '晚餐有猫作伴，饭后还有逗猫棒',
        mood_emoji: '🔥',
        display_time: '23:59',
        closing_note: '谢谢光临今日份生活，晚安好梦。',
      });
      expect(afterJson.reviews[0].receipt_no).toMatch(/^NO\.[0-9A-F]{10}$/);
      expect(afterJson.reviews[0].motifs).toHaveLength(3);
      expect(afterJson.reviews[0].items[0]).toMatchObject({ index: 1, start_time: '16:47', end_time: '16:51' });

      // Date-filtered GET /daily?date=2026-11-25 returns empty reviews (no data on that day)
      const emptyDayRes = await app.fetch(
        new Request('http://127.0.0.1/daily?date=2026-11-25', { headers: { Authorization: `Bearer ${tokenA}` } }),
      );
      const emptyDayJson = (await emptyDayRes.json()) as { reviews: unknown[] };
      expect(emptyDayJson.reviews).toEqual([]);

      // Owner isolation: ownerB has no review
      const otherRes = await app.fetch(
        new Request('http://127.0.0.1/daily', { headers: { Authorization: `Bearer ${tokenB}` } }),
      );
      const otherJson = (await otherRes.json()) as { reviews: unknown[] };
      expect(otherJson.reviews).toEqual([]);

      // Force regeneration overwrites cleanly without violating UNIQUE(owner_id, review_date)
      const forced = await dailyReview.generateAndPersistDailyReview(app.env.DB, mockAi, ownerA, '2026-11-24', {
        force: true,
        nowMs: now + 120_000,
      });
      expect(forced.status).toBe('generated');
      expect(calls).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
});
