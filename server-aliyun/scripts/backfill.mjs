#!/usr/bin/env node
// 阿里云 VPS 本地 SQLite 历史照片分析补跑工具（替代依赖 Wrangler D1 的 pipeline.mjs backfill）。
// 默认只读预览；显式传入 --confirm-model-calls 才向 photo_analysis_dispatch 写入 Outbox 任务。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(scriptDir, '..');

const USAGE = `用法：
  node server-aliyun/scripts/backfill.mjs --owner USERNAME_OR_UUID [--version v3] [--max-photos 20] [--db /path/to/lookme.db] [--confirm-model-calls]

说明：
  - 不带 --confirm-model-calls 时仅只读预览符合条件的照片数，不写库、不触发模型调用。
  - 只选择指定 owner 下尚未存在该版本 Outbox 且无任何该版本 photo_analyses 记录的照片。
  - 符合条件的数量超过 --max-photos（范围 1–100，默认 20）时全部拒绝，不截断。
`;

function defaultDbPath() {
  if (process.env.SQLITE_DB_PATH) return resolve(process.env.SQLITE_DB_PATH);
  if (existsSync('/data/lookme.db')) return '/data/lookme.db';
  return resolve(serverRoot, 'data/lookme.db');
}

function loadProfiles() {
  const candidates = [
    resolve(serverRoot, '../worker-cloudflare/config/analysis-profiles.json'),
    resolve(serverRoot, 'worker-cloudflare/config/analysis-profiles.json'),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) throw new Error('找不到 analysis-profiles.json');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function parse(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (Object.hasOwn(opts, key)) throw new Error(`重复参数：${key}`);
    if (key === '--confirm-model-calls') {
      opts[key] = true;
    } else if (['--owner', '--version', '--max-photos', '--db'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) {
      opts[key] = args[++i];
    } else {
      throw new Error(`不支持的参数：${key}`);
    }
  }
  return opts;
}

export function main(args) {
  const opts = parse(args);
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const ownerInput = opts['--owner'];
  if (!ownerInput || !/^[A-Za-z0-9_-]{1,128}$/.test(ownerInput)) {
    throw new Error('必须提供合法的 --owner（用户名或 user_id）');
  }

  const catalog = loadProfiles();
  const version = opts['--version'] ?? catalog.default_version;
  if (!catalog.profiles?.[version]) {
    throw new Error(`未知分析版本：${version}（可选：${Object.keys(catalog.profiles ?? {}).join(', ')}）`);
  }

  const maxPhotos = Number(opts['--max-photos'] ?? 20);
  if (!Number.isInteger(maxPhotos) || maxPhotos < 1 || maxPhotos > 100) {
    throw new Error('--max-photos 必须为 1–100 的整数');
  }

  const dbPath = resolve(opts['--db'] ?? defaultDbPath());
  if (!existsSync(dbPath)) throw new Error(`SQLite 数据库不存在：${dbPath}`);

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  try {
    const users = db
      .prepare('SELECT user_id, username FROM users WHERE user_id = ? OR username = ? COLLATE NOCASE')
      .all(ownerInput, ownerInput);
    if (users.length !== 1) throw new Error(`未找到唯一用户：${ownerInput}`);
    const ownerId = String(users[0].user_id);
    const prefix = `photos/v1/${ownerId}/%`;

    const candidates = db.prepare(`
      SELECT p.photo_id, p.object_key, p.uploaded_at_ms
      FROM photos p
      WHERE p.owner_id = ?
        AND p.object_key LIKE ?
        AND NOT EXISTS (
          SELECT 1 FROM photo_analysis_dispatch d
          WHERE d.photo_id = p.photo_id AND d.analysis_version = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM photo_analyses a
          WHERE a.photo_id = p.photo_id AND a.analysis_version = ?
        )
      ORDER BY p.uploaded_at_ms ASC, p.photo_id ASC
    `).all(ownerId, prefix, version, version);

    console.log(`[backfill] owner=${users[0].username ?? ownerId} (${ownerId}) version=${version} candidates=${candidates.length} max=${maxPhotos}`);

    if (candidates.length === 0) {
      console.log('[backfill] 没有需要补跑的照片。');
      return;
    }

    if (candidates.length > maxPhotos) {
      throw new Error(`符合条件的照片数（${candidates.length}）超过上限 --max-photos=${maxPhotos}，已全部拒绝；请确认范围后调大上限。`);
    }

    if (!opts['--confirm-model-calls']) {
      console.log('[backfill] 当前为只读预览模式。确认触发真实模型推理费用后，请追加 --confirm-model-calls 执行写入。');
      return;
    }

    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    let inserted = 0;
    try {
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO photo_analysis_dispatch
          (photo_id, analysis_version, dispatch_after_ms, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const row of candidates) {
        const res = stmt.run(row.photo_id, version, now, now, now);
        inserted += Number(res.changes ?? 0);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    console.log(`[backfill] 已写入 ${inserted} 条 Outbox 任务（版本 ${version}），将由 lookme-api 定时巡检自动消费。`);
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
