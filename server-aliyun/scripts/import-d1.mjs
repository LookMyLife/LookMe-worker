import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sqlFile = process.argv[2];
const dbPath = resolve(process.argv[3] ?? process.env.SQLITE_DB_PATH ?? '/data/lookme.db');

if (!sqlFile) {
  console.error('Usage: node scripts/import-d1.mjs <d1-export.sql> [target-sqlite.db]');
  process.exit(1);
}

if (existsSync(dbPath)) {
  console.error(`Refusing to overwrite existing database at ${dbPath}. Move or remove it first.`);
  process.exit(1);
}

const rawSql = readFileSync(resolve(sqlFile), 'utf8');
// Strip Cloudflare D1 internal metadata statements if present in wrangler d1 export output.
const cleanedSql = rawSql
  .split('\n')
  .filter((line) => !/^\s*PRAGMA\s+defer_foreign_keys/i.test(line) && !/_cf_KV/i.test(line))
  .join('\n');

mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = OFF;');
db.exec(cleanedSql);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');

const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
if (fkIssues.length > 0) {
  console.error('[import-d1] foreign_key_check found violations:', fkIssues.slice(0, 10));
  db.close();
  process.exit(1);
}

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((r) => String(r.name));

console.log(`[import-d1] imported successfully into ${dbPath}`);
for (const table of tables) {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table.replace(/"/g, '""')}"`).get();
  console.log(`  - ${table}: ${row?.c ?? 0} rows`);
}
db.close();
