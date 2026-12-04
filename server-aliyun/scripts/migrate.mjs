import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const containerMigrationsDir = resolve(root, 'worker-cloudflare/worker-upload/migrations');
const repoMigrationsDir = resolve(root, '../worker-cloudflare/worker-upload/migrations');
const migrationsDir = existsSync(containerMigrationsDir) ? containerMigrationsDir : repoMigrationsDir;
const dbPath = resolve(process.argv[2] ?? process.env.SQLITE_DB_PATH ?? '/data/lookme.db');

mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
  CREATE TABLE IF NOT EXISTS _lookme_migrations (
    name TEXT PRIMARY KEY,
    applied_at_ms INTEGER NOT NULL
  );
`);

const alreadyApplied = new Set(
  db.prepare('SELECT name FROM _lookme_migrations').all().map((row) => String(row.name)),
);

// Also honor Wrangler's d1_migrations table if this DB was imported from Cloudflare D1.
const hasD1Migrations = db
  .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='d1_migrations'")
  .get();
if (hasD1Migrations) {
  for (const row of db.prepare('SELECT name FROM d1_migrations').all()) {
    alreadyApplied.add(String(row.name));
  }
}

const files = readdirSync(migrationsDir)
  .filter((f) => /^\d+_.+\.sql$/.test(f))
  .sort();

let appliedCount = 0;
for (const file of files) {
  if (alreadyApplied.has(file)) continue;
  const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(sql);
    db.prepare('INSERT OR IGNORE INTO _lookme_migrations (name, applied_at_ms) VALUES (?, ?)').run(file, Date.now());
    db.exec('COMMIT');
    appliedCount++;
    console.log(`[migrate] applied ${file}`);
  } catch (error) {
    db.exec('ROLLBACK');
    console.error(`[migrate] failed on ${file}:`, error);
    process.exitCode = 1;
    break;
  }
}

const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
if (fkIssues.length > 0) {
  console.error('[migrate] foreign_key_check failed:', fkIssues);
  process.exitCode = 1;
} else {
  console.log(`[migrate] done (${appliedCount} newly applied, db=${dbPath})`);
}

db.close();
