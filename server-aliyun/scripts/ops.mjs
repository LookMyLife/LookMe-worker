#!/usr/bin/env node
// 阿里云 VPS 本地 SQLite 只读运维检查脚本：快速查看库健康状态、表行数、Outbox 积压及分析/故事/漫画状态分布。
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(scriptDir, '..');

function defaultDbPath() {
  if (process.env.SQLITE_DB_PATH) return resolve(process.env.SQLITE_DB_PATH);
  if (existsSync('/data/lookme.db')) return '/data/lookme.db';
  return resolve(serverRoot, 'data/lookme.db');
}

export function main(args) {
  let dbArg;
  const cmd = args[0] && !args[0].startsWith('--') ? args[0] : 'status';
  const rest = args[0] && !args[0].startsWith('--') ? args.slice(1) : args;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--db' && rest[i + 1]) {
      dbArg = rest[++i];
    } else if (rest[i] === '--help' || rest[i] === '-h') {
      console.log('用法：node server-aliyun/scripts/ops.mjs status [--db /path/to/lookme.db]');
      return;
    } else {
      throw new Error(`不支持的参数：${rest[i]}`);
    }
  }
  if (cmd !== 'status') throw new Error(`未知命令：${cmd}（仅支持 status）`);

  const dbPath = resolve(dbArg ?? defaultDbPath());
  if (!existsSync(dbPath)) throw new Error(`SQLite 数据库不存在：${dbPath}`);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const now = Date.now();
    const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
    const users = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN status = \'active\' THEN 1 ELSE 0 END) AS active FROM users').get();
    const tokens = db.prepare('SELECT COUNT(*) AS valid FROM user_tokens WHERE revoked_at_ms IS NULL AND expires_at_ms > ?').get(now);
    const photos = db.prepare('SELECT COUNT(*) AS total FROM photos').get();
    const pendingOutbox = db.prepare('SELECT COUNT(*) AS pending FROM photo_analysis_dispatch WHERE published_at_ms IS NULL').get();
    const analyses = db.prepare('SELECT analysis_version, status, COUNT(*) AS count FROM photo_analyses GROUP BY analysis_version, status ORDER BY analysis_version, status').all();
    const stories = db.prepare('SELECT status, COUNT(*) AS count FROM story_runs GROUP BY status ORDER BY status').all();
    const comics = db.prepare('SELECT status, COUNT(*) AS count FROM comic_runs GROUP BY status ORDER BY status').all();

    console.log(JSON.stringify({
      db_path: dbPath,
      foreign_key_issues: fkIssues.length,
      users: { total: Number(users?.total ?? 0), active: Number(users?.active ?? 0) },
      valid_tokens: Number(tokens?.valid ?? 0),
      photos: Number(photos?.total ?? 0),
      outbox_pending: Number(pendingOutbox?.pending ?? 0),
      photo_analyses: analyses,
      story_runs: stories,
      comic_runs: comics,
    }, null, 2));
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
