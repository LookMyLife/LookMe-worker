import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main as usersMain } from '../scripts/users.mjs';
import { main as backfillMain } from '../scripts/backfill.mjs';
import { main as opsMain } from '../scripts/ops.mjs';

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

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Aliyun VPS admin scripts (users, backfill, ops)', () => {
  it('manages users, passwords, and tokens directly in local SQLite', () => {
    const dir = makeTempDir('lookme-scripts-');
    const dbPath = join(dir, 'lookme.db');
    initMigratedDb(dbPath);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => logs.push(String(msg ?? '')));

    usersMain(['create-user', '--username', 'alice', '--db', dbPath]);
    expect(logs.at(-1)).toContain('用户已创建：alice');

    const passFile = join(dir, 'alice.pass');
    writeFileSync(passFile, 'super-secret-password-123\n', { mode: 0o600 });
    usersMain(['set-password', '--user', 'alice', '--password-file', passFile, '--db', dbPath]);
    expect(logs.at(-1)).toContain('密码已设置：');

    const tokenFile = join(dir, 'alice.token');
    usersMain(['issue-token', '--user', 'alice', '--out', tokenFile, '--days', '30', '--db', dbPath]);
    const tokenText = readFileSync(tokenFile, 'utf8').trim();
    expect(tokenText).toMatch(/^lm_[0-9a-f]{64}$/);

    usersMain(['list-users', '--db', dbPath]);
    expect(logs.some((l) => l.includes('alice\tactive\t1'))).toBe(true);

    usersMain(['rename-user', '--user', 'alice', '--username', 'alice_new', '--db', dbPath]);
    expect(logs.at(-1)).toContain('→ alice_new');

    usersMain(['disable-user', '--user', 'alice_new', '--db', dbPath]);
    usersMain(['enable-user', '--user', 'alice_new', '--db', dbPath]);

    // User with password/token cannot be deleted
    expect(() => usersMain(['delete-user', '--user', 'alice_new', '--db', dbPath])).toThrow('拒绝删除');

    // ops status reports accurate JSON summary
    logs.length = 0;
    opsMain(['status', '--db', dbPath]);
    const status = JSON.parse(logs[0]) as { users: { total: number; active: number }; valid_tokens: number; foreign_key_issues: number };
    expect(status.users).toEqual({ total: 1, active: 1 });
    expect(status.valid_tokens).toBe(1);
    expect(status.foreign_key_issues).toBe(0);
  });

  it('previews and confirms historical photo analysis backfill safely', () => {
    const dir = makeTempDir('lookme-backfill-');
    const dbPath = join(dir, 'lookme.db');
    initMigratedDb(dbPath);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => logs.push(String(msg ?? '')));

    usersMain(['create-user', '--username', 'bob', '--db', dbPath]);

    const db = new DatabaseSync(dbPath);
    const user = db.prepare("SELECT user_id FROM users WHERE username = 'bob'").get() as { user_id: string };
    const photo1 = randomUUID();
    const photo2 = randomUUID();
    const now = Date.now();
    for (const pid of [photo1, photo2]) {
      db.prepare(
        `INSERT INTO photos (photo_id, owner_id, client_photo_id, object_key, sha256, mime_type, byte_size, width, height, source, uploaded_at_ms)
         VALUES (?, ?, ?, ?, ?, 'image/jpeg', 123, 100, 100, 'cli', ?)`,
      ).run(pid, user.user_id, randomUUID(), `photos/v1/${user.user_id}/${pid}.jpg`, 'a'.repeat(64), now);
    }
    db.close();

    // Exceeding --max-photos rejects all
    expect(() => backfillMain(['--owner', 'bob', '--version', 'v3', '--max-photos', '1', '--db', dbPath])).toThrow('超过上限');

    // Preview mode does not insert outbox rows
    backfillMain(['--owner', 'bob', '--version', 'v3', '--max-photos', '5', '--db', dbPath]);
    const checkDb1 = new DatabaseSync(dbPath, { readOnly: true });
    expect((checkDb1.prepare('SELECT COUNT(*) AS c FROM photo_analysis_dispatch').get() as { c: number }).c).toBe(0);
    checkDb1.close();

    // Confirmed mode inserts 2 outbox rows
    backfillMain(['--owner', 'bob', '--version', 'v3', '--max-photos', '5', '--db', dbPath, '--confirm-model-calls']);
    const checkDb2 = new DatabaseSync(dbPath, { readOnly: true });
    expect((checkDb2.prepare('SELECT COUNT(*) AS c FROM photo_analysis_dispatch').get() as { c: number }).c).toBe(2);
    checkDb2.close();
  });
});
