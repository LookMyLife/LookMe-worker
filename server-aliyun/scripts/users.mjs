#!/usr/bin/env node
// 阿里云 VPS 本地 SQLite 管理员工具（替代依赖 Wrangler D1 的 worker-upload/scripts/users.mjs）。
// 支持全部用户与凭据管理子命令：
//   create-user / list-users / show-user / list-tokens / rename-user / delete-user /
//   issue-token / revoke-token / disable-user / enable-user / set-password
import { randomBytes, randomUUID, createHash, pbkdf2Sync } from 'node:crypto';
import {
  writeFileSync, realpathSync, existsSync, statSync, openSync, closeSync,
  fstatSync, readFileSync, lstatSync, constants,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(scriptDir, '..');
const repoRoot = resolve(serverRoot, '..');

const USAGE = `用法：
  node server-aliyun/scripts/users.mjs <command> [--db /path/to/lookme.db] [options]

命令：
  create-user   --username NAME
  list-users
  show-user     --user NAME_OR_ID
  list-tokens   --user NAME_OR_ID
  rename-user   --user NAME_OR_ID --username NEW_NAME
  delete-user   --user NAME_OR_ID
  set-password  --user NAME_OR_ID --password-file /private/pass.txt [--keep-device-sessions]
  issue-token   --user NAME_OR_ID --out /private/user.token [--days 90]
  revoke-token  --token-id TOKEN_ID
  disable-user  --user NAME_OR_ID
  enable-user   --user NAME_OR_ID

说明：
  --db 省略时按顺序使用 SQLITE_DB_PATH 环境变量 -> /data/lookme.db（容器内）-> server-aliyun/data/lookme.db。
`;

function defaultDbPath() {
  if (process.env.SQLITE_DB_PATH) return resolve(process.env.SQLITE_DB_PATH);
  if (existsSync('/data/lookme.db')) return '/data/lookme.db';
  return resolve(serverRoot, 'data/lookme.db');
}

function parse(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (Object.hasOwn(options, key)) throw new Error(`重复参数：${key}`);
    if (key === '--keep-device-sessions') {
      options[key] = true;
    } else if (
      ['--db', '--user', '--username', '--token-id', '--out', '--days', '--password-file'].includes(key) &&
      args[i + 1] &&
      !args[i + 1].startsWith('--')
    ) {
      options[key] = args[++i];
    } else {
      throw new Error(`不支持的参数：${key}`);
    }
  }
  return options;
}

function identifier(value) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value ?? '')) {
    throw new Error('用户/凭据 ID 必须是不透明的字母、数字、下划线或短横线标识');
  }
  return value;
}

function username(value) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value ?? '')) {
    throw new Error('用户名必须是 1–64 位字母、数字、下划线或短横线');
  }
  return value;
}

function openDb(dbPath) {
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite 数据库不存在：${dbPath}（请先运行 migrate.mjs 或 import-d1.mjs，或通过 --db 指定路径）`);
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  return db;
}

function resolveUserId(db, value) {
  const id = identifier(value);
  const rows = db
    .prepare('SELECT user_id FROM users WHERE user_id = ? OR username = ? COLLATE NOCASE')
    .all(id, id);
  if (rows.length !== 1) throw new Error('目标用户不存在或标识不唯一');
  return String(rows[0].user_id);
}

function isInsideRepo(targetPath) {
  return targetPath === repoRoot || targetPath.startsWith(repoRoot + sep);
}

function readPassword(file) {
  if (!file) throw new Error('必须通过 --password-file 指定仓库外的 0600 密码文件');
  if (lstatSync(file).isSymbolicLink()) throw new Error('密码文件不能为符号链接');
  const fullPath = realpathSync(file);
  if (isInsideRepo(fullPath)) throw new Error('密码文件必须位于仓库外');
  const parent = statSync(dirname(fullPath));
  if ((parent.mode & 0o022) !== 0 || (process.getuid && parent.uid !== process.getuid())) {
    throw new Error('密码文件父目录不能允许组/其他用户写入且必须归当前用户所有');
  }
  const fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()) || info.size > 1024) {
      throw new Error('密码文件必须是当前用户所有的受限普通文件（0600、最多 1024 字节）');
    }
    let password;
    try {
      password = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)).replace(/\r?\n$/, '');
    } catch {
      throw new Error('密码文件必须包含有效 UTF-8');
    }
    if (password.length < 12 || password.length > 128 || /[\r\n\0]/.test(password)) {
      throw new Error('密码必须为 12–128 字符且不含换行或空字符');
    }
    return password;
  } finally {
    closeSync(fd);
  }
}

export function makeCredential() {
  const token = `lm_${randomBytes(32).toString('hex')}`;
  return { token, hash: createHash('sha256').update(token).digest('hex') };
}

export function main(args) {
  const commands = [
    'create-user', 'list-users', 'show-user', 'list-tokens', 'rename-user',
    'delete-user', 'issue-token', 'revoke-token', 'disable-user', 'enable-user', 'set-password',
  ];
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }
  if (!commands.includes(command)) throw new Error(USAGE);

  const options = parse(rest);
  if (options['--keep-device-sessions'] && command !== 'set-password') {
    throw new Error('--keep-device-sessions 仅用于 set-password');
  }

  const dbPath = resolve(options['--db'] ?? defaultDbPath());
  const db = openDb(dbPath);
  const now = Date.now();

  try {
    if (command === 'create-user') {
      const name = username(options['--username']);
      const id = randomUUID();
      const existing = db.prepare('SELECT user_id FROM users WHERE username = ? COLLATE NOCASE').all(name);
      if (existing.length !== 0) throw new Error('创建失败：用户名已存在');
      db.prepare('INSERT INTO users (user_id, username, created_at_ms) VALUES (?, ?, ?)').run(id, name, now);
      console.log(`用户已创建：${name}（user_id：${id}）`);
      return;
    }

    if (command === 'list-users') {
      const rows = db.prepare(`
        SELECT user_id, username, status, created_at_ms,
          (SELECT COUNT(*) FROM user_tokens t WHERE t.user_id = users.user_id) AS token_count
        FROM users ORDER BY created_at_ms, user_id
      `).all();
      console.log('user_id\tusername\tstatus\ttoken_count\tcreated_at');
      for (const r of rows) {
        console.log(`${r.user_id}\t${r.username ?? '(未命名)'}\t${r.status}\t${r.token_count}\t${new Date(Number(r.created_at_ms)).toISOString()}`);
      }
      return;
    }

    if (command === 'revoke-token') {
      const id = identifier(options['--token-id']);
      const rows = db
        .prepare('UPDATE user_tokens SET revoked_at_ms = COALESCE(revoked_at_ms, ?) WHERE token_id = ? RETURNING token_id')
        .all(now, id);
      if (rows.length !== 1) throw new Error('目标凭据不存在');
      console.log(`revoke-token 已完成：${id}`);
      return;
    }

    if (command === 'issue-token') {
      const userId = resolveUserId(db, options['--user']);
      const days = Number(options['--days'] ?? 90);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        throw new Error('--days 必须为 1–365 的整数，默认 90 天');
      }
      if (!options['--out']) {
        throw new Error('必须通过 --out 指定仓库外的新文件，父目录必须已存在且归当前用户所有');
      }
      const rawOut = resolve(options['--out']);
      const out = resolve(realpathSync(dirname(rawOut)), rawOut.split(sep).at(-1));
      if (isInsideRepo(out) || existsSync(out)) {
        throw new Error('Token 输出必须是仓库外尚不存在的文件');
      }
      const parent = statSync(dirname(out));
      if ((parent.mode & 0o022) !== 0 || (process.getuid && parent.uid !== process.getuid())) {
        throw new Error('Token 文件的父目录必须属于当前用户且不能允许组/其他用户写入');
      }
      const id = randomUUID();
      const { token, hash } = makeCredential();
      writeFileSync(out, token + '\n', { flag: 'wx', mode: 0o600 });
      const expires = now + days * 86400000;
      try {
        const rows = db.prepare(`
          INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms)
          SELECT ?, user_id, ?, ?, ? FROM users WHERE user_id = ? AND status = 'active'
          RETURNING token_id
        `).all(id, hash, now, expires, userId);
        if (rows.length !== 1) throw new Error('用户已停用');
      } catch (error) {
        throw new Error(`${error.message}；本地文件已保留但本次签发未确认成功：${out}`);
      }
      console.log(`凭据已签发：${id}；到期：${new Date(expires).toISOString()}；秘密文件：${out}（不输出 Token）`);
      return;
    }

    const userId = resolveUserId(db, options['--user']);

    if (command === 'set-password') {
      let password;
      try {
        password = readPassword(options['--password-file']);
      } catch (error) {
        if (error.code) throw new Error('密码文件读取失败；请检查路径、权限及所有者（不输出底层文件错误）');
        throw error;
      }
      const salt = randomBytes(16);
      const hash = pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
      const revision = randomUUID();
      const revokeDeviceSessions = options['--keep-device-sessions'] ? 0 : 1;
      const rows = db.prepare(`
        INSERT INTO user_passwords(user_id, kdf_version, salt, password_hash, revision, updated_at_ms, revoke_device_sessions)
        SELECT user_id, 'pbkdf2-sha256-100000-v1', ?, ?, ?, ?, ?
        FROM users WHERE user_id = ? AND username IS NOT NULL
        ON CONFLICT(user_id) DO UPDATE SET
          kdf_version = excluded.kdf_version,
          salt = excluded.salt,
          password_hash = excluded.password_hash,
          revision = excluded.revision,
          updated_at_ms = excluded.updated_at_ms,
          revoke_device_sessions = excluded.revoke_device_sessions
        RETURNING user_id
      `).all(salt.toString('hex'), hash, revision, now, revokeDeviceSessions, userId);
      if (rows.length !== 1) throw new Error('设置失败：请先为用户设置 username');
      console.log(`密码已设置：${userId}；${revokeDeviceSessions ? '已有设备会话已撤销' : '已有设备会话保持有效'}，管理员 Token 保持有效（不输出密码）`);
      return;
    }

    if (command === 'list-tokens') {
      const rows = db.prepare(`
        SELECT token_id, device_id, created_at_ms, expires_at_ms, revoked_at_ms
        FROM user_tokens WHERE user_id = ? ORDER BY created_at_ms, token_id
      `).all(userId);
      console.log('token_id\tdevice_id\tstate\tcreated_at\texpires_at\trevoked_at');
      for (const r of rows) {
        const revoked = r.revoked_at_ms != null;
        const expired = !revoked && Number(r.expires_at_ms) <= now;
        const state = revoked ? '已撤销' : expired ? '已过期' : '有效';
        console.log(`${r.token_id}\t${r.device_id ?? '(管理员)'}\t${state}\t${new Date(Number(r.created_at_ms)).toISOString()}\t${new Date(Number(r.expires_at_ms)).toISOString()}\t${revoked ? new Date(Number(r.revoked_at_ms)).toISOString() : ''}`);
      }
      if (!rows.length) console.log('（无 token）');
      return;
    }

    if (command === 'show-user') {
      const r = db.prepare(`
        SELECT user_id, username, status, created_at_ms,
          (SELECT COUNT(*) FROM user_tokens t WHERE t.user_id = users.user_id) AS token_count
        FROM users WHERE user_id = ?
      `).get(userId);
      console.log(`用户名：${r.username ?? '(未命名)'}\nuser_id：${r.user_id}\n状态：${r.status}\nToken 数：${r.token_count}\n创建时间：${new Date(Number(r.created_at_ms)).toISOString()}`);
      return;
    }

    if (command === 'rename-user') {
      const name = username(options['--username']);
      const clash = db
        .prepare('SELECT user_id FROM users WHERE username = ? COLLATE NOCASE AND user_id <> ?')
        .all(name, userId);
      if (clash.length !== 0) throw new Error(`用户名已被占用：${name}`);
      const rows = db
        .prepare('UPDATE users SET username = ? WHERE user_id = ? RETURNING username')
        .all(name, userId);
      if (rows.length !== 1) throw new Error('更新失败：目标用户不存在');
      console.log(`用户名已更新：${userId} → ${name}`);
      return;
    }

    if (command === 'delete-user') {
      const ref = db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM user_tokens WHERE user_id = ?) +
          (SELECT COUNT(*) FROM user_passwords WHERE user_id = ?) +
          (SELECT COUNT(*) FROM photos WHERE owner_id = ?) +
          (SELECT COUNT(*) FROM comic_jobs WHERE owner_id = ?) +
          (SELECT COUNT(*) FROM stories WHERE owner_id = ?) +
          (SELECT COUNT(*) FROM story_runs WHERE owner_id = ?) +
          (SELECT COUNT(*) FROM comic_runs WHERE owner_id = ?) AS refs
      `).get(userId, userId, userId, userId, userId, userId, userId);
      if (Number(ref.refs) !== 0) {
        throw new Error('该用户仍有关联密码凭据、令牌、照片、故事或漫画记录，拒绝删除');
      }
      const rows = db.prepare('DELETE FROM users WHERE user_id = ? RETURNING user_id').all(userId);
      if (rows.length !== 1) throw new Error('删除失败：目标用户不存在');
      console.log(`用户已删除：${userId}`);
      return;
    }

    const status = command === 'disable-user' ? 'disabled' : 'active';
    const rows = db.prepare('UPDATE users SET status = ? WHERE user_id = ? RETURNING user_id').all(status, userId);
    if (rows.length !== 1) throw new Error('目标用户不存在');
    console.log(`${command} 已完成：${userId}`);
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
