import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailyReview } from '#worker-registry';
import { RemoteAiAdapter } from './adapters/ai-remote';
import { SqliteD1Adapter } from './adapters/d1-sqlite';

const USAGE = `用法：
  node scripts/daily-review.mjs --owner USERNAME_OR_UUID --date YYYY-MM-DD [--model @cf/qwen/qwen3.8-27b] [--force] [--db /path/to/lookme.db] [--confirm-model-calls]

说明：
  - 默认为只读预览模式：按北京时间聚合当天照片分析、故事摘要与 AI 对话数量，不调用模型、不写库。
  - 追加 --confirm-model-calls 后通过 Cloudflare Workers AI（RemoteAiAdapter，与 worker-story 对齐）生成结构化小票并写入 daily_reviews。
  - 默认跳过已存在该日回顾的记录；传入 --force 允许覆盖重生成。
`;

function defaultDbPath(): string {
  if (process.env.SQLITE_DB_PATH) return resolve(process.env.SQLITE_DB_PATH);
  if (existsSync('/data/lookme.db')) return '/data/lookme.db';
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  return resolve(scriptDir, '../data/lookme.db');
}

interface ParsedArgs {
  help?: boolean;
  owner?: string;
  date?: string;
  model?: string;
  db?: string;
  force?: boolean;
  confirm?: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  const opts: ParsedArgs = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (key === '--confirm-model-calls') {
      opts.confirm = true;
    } else if (key === '--force') {
      opts.force = true;
    } else if (
      ['--owner', '--date', '--model', '--db'].includes(key) &&
      args[i + 1] &&
      !args[i + 1].startsWith('--')
    ) {
      const value = args[++i];
      if (key === '--owner') opts.owner = value;
      if (key === '--date') opts.date = value;
      if (key === '--model') opts.model = value;
      if (key === '--db') opts.db = value;
    } else {
      throw new Error(`不支持的参数：${key}`);
    }
  }
  return opts;
}

export async function runDailyReviewCli(args: string[]): Promise<void> {
  const opts = parseArgs(args);
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const ownerInput = opts.owner;
  if (!ownerInput || !/^[A-Za-z0-9_-]{1,128}$/.test(ownerInput)) {
    throw new Error('必须提供合法的 --owner（用户名或 user_id）');
  }
  const date = opts.date ?? dailyReview.beijingDateString();
  if (!dailyReview.isValidBeijingDate(date)) {
    throw new Error(`无效日期：${date}（需 YYYY-MM-DD）`);
  }

  const dbPath = resolve(opts.db ?? defaultDbPath());
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite 数据库不存在：${dbPath}`);
  }

  const model = opts.model?.trim() || process.env.DAILY_REVIEW_MODEL?.trim() || dailyReview.DEFAULT_DAILY_REVIEW_MODEL;
  const adapter = new SqliteD1Adapter(dbPath);
  const d1 = adapter.asD1();

  try {
    const users = await d1
      .prepare('SELECT user_id, username FROM users WHERE user_id = ? OR username = ? COLLATE NOCASE')
      .bind(ownerInput, ownerInput)
      .all<{ user_id: string; username: string | null }>();
    if (users.results.length !== 1) {
      throw new Error(`未找到唯一用户：${ownerInput}`);
    }
    const ownerId = users.results[0].user_id;
    const username = users.results[0].username ?? ownerId;

    const existing = await d1
      .prepare('SELECT review_id, receipt_no, headline FROM daily_reviews WHERE owner_id = ? AND review_date = ?')
      .bind(ownerId, date)
      .first<{ review_id: string; receipt_no: string; headline: string }>();

    const sources = await dailyReview.aggregateDailySources(d1, ownerId, date);
    console.log(
      `[daily-review] owner=${username} (${ownerId}) date=${date} model=${model} ` +
        `photos=${sources.photos.length} stories=${sources.stories.length} chats=${sources.chats.length} ` +
        `existing=${existing ? existing.receipt_no : 'none'}`,
    );

    if (!dailyReview.hasDailySources(sources)) {
      console.log('[daily-review] 当天没有可用的照片分析、故事摘要或对话记录，跳过生成。');
      return;
    }

    if (existing && !opts.force) {
      console.log(`[daily-review] 当天已存在回顾（${existing.receipt_no}：${existing.headline}），如需覆盖请追加 --force。`);
      return;
    }

    if (!opts.confirm) {
      console.log('[daily-review] 当前为只读预览模式。确认触发 Cloudflare Workers AI 推理后请追加 --confirm-model-calls。');
      return;
    }

    const remoteAi = new RemoteAiAdapter({
      gatewayUrl: process.env.AI_GATEWAY_URL || undefined,
      gatewaySecret: process.env.AI_GATEWAY_SECRET || undefined,
      accountId: process.env.CF_ACCOUNT_ID || undefined,
      apiToken: process.env.CF_API_TOKEN || undefined,
      proxyUrl: process.env.AI_PROXY_URL || process.env.HTTPS_PROXY || undefined,
    });
    if (!remoteAi.isConfigured) {
      throw new Error('未配置 Cloudflare Workers AI（需设置 AI_GATEWAY_URL 或 CF_ACCOUNT_ID + CF_API_TOKEN）');
    }

    try {
      const result = await dailyReview.generateAndPersistDailyReview(d1, remoteAi.asAi(), ownerId, date, {
        model,
        force: opts.force,
      });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      await remoteAi.close();
    }
  } finally {
    adapter.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDailyReviewCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
