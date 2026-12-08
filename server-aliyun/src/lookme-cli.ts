import { createHash, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import {
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  closeSync,
} from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dailyReview, storyProfilesCatalog, comicCatalog } from '#worker-registry';
import { createLookMeApp, type LookMeApp, type LookMeAppOverrides } from './app';
import { loadConfig, type ServerConfig } from './config';

const { defaultModel: defaultComicModel, isModel: isComicModel, models: comicModels, uuid: uuidRegex } = comicCatalog;

// MARK: - Help Texts

export const ROOT_HELP = `LookMe 统一运维与 API 命令行工具 (lookme.mjs)

用法：
  node scripts/lookme.mjs <分组> <子命令> [选项]
  npm --prefix server-aliyun run lookme -- <分组> <子命令> [选项]

命令分组（每组均支持 --help 查看详细参数与示例）：
  user     用户增删改查与密码管理（list / show / create / rename / set-password / enable / disable / delete）
  token    用户 Token 签发、查询与注销（issue / list / revoke / revoke-all；独立于设备会话）
  story    故事查询与生成（list / generate / models；支持 --user 直连或 --base-url 远程）
  comic    漫画生成、批量生成、查询与下载（generate / list / status / download / models）
  review   每日回顾小票查询与生成（list / generate）
  ops      数据库状态巡检与历史照片分析补跑（status / backfill）

快速示例：
  # 1. 用户与 Token 管理
  node scripts/lookme.mjs user list
  node scripts/lookme.mjs user create --username alice
  node scripts/lookme.mjs token issue --user alice --out /root/lookme-tokens/alice.token --days 90
  node scripts/lookme.mjs token revoke --token-id <TOKEN_ID>

  # 2. 按用户名直接生成某天故事、漫画与每日回顾（免签发 Token、免 SSH 隧道）
  node scripts/lookme.mjs story generate --user alice --date 2026-12-07 --confirm-model-call
  node scripts/lookme.mjs story list --user alice --date 2026-12-07
  node scripts/lookme.mjs comic generate --user alice --date 2026-12-07 --confirm-model-call
  node scripts/lookme.mjs review generate --user alice --date 2026-12-07 --confirm-model-call

  # 3. 查看单组详细帮助
  node scripts/lookme.mjs user --help
  node scripts/lookme.mjs token --help
  node scripts/lookme.mjs story --help
  node scripts/lookme.mjs comic --help
  node scripts/lookme.mjs review --help
  node scripts/lookme.mjs ops --help
`;

const GROUP_HELP: Record<string, string> = {
  user: `LookMe 用户管理（user）

用法：
  node scripts/lookme.mjs user <子命令> [选项]

子命令：
  list                                                               列出全部用户及有效 Token 数
  show          --user <用户名或user_id>                             查看单个用户详情
  create        --username <用户名>                                  创建新用户（1-64位字母/数字/_/-）
  rename        --user <用户名或user_id> --username <新用户名>       修改用户名
  set-password  --user <用户名或user_id> --password-file <文件>      设置/重置密码（0600 仓库外文件，12-128字符）
                [--keep-device-sessions]                             （默认撤销已有设备会话，加此参数可保留）
  enable        --user <用户名或user_id>                             启用用户
  disable       --user <用户名或user_id>                             停用用户
  delete        --user <用户名或user_id>                             删除无关联数据的空用户

通用选项：
  --db <路径>   指定 SQLite 路径（默认依次取 SQLITE_DB_PATH -> /data/lookme.db -> server-aliyun/data/lookme.db）

示例：
  node scripts/lookme.mjs user list
  node scripts/lookme.mjs user create --username alice
  node scripts/lookme.mjs user set-password --user alice --password-file /root/secrets/alice.pass
  node scripts/lookme.mjs user disable --user alice
`,

  token: `LookMe Token 管理（token）

说明：
  签发的用户管理员/CLI Token 的 device_id 为 NULL，独立于手机 App 登录会话和硬件设备，
  可直接用于调用 /stories、/comics、/daily、/photos 等全部用户鉴权接口；修改密码也不会撤销它。

用法：
  node scripts/lookme.mjs token <子命令> [选项]

子命令：
  issue       --user <用户名或user_id> --out <输出文件> [--days 90]  签发新 Token（明文仅写入 0600 文件，不打印到终端）
  list        --user <用户名或user_id>                               列出该用户所有 Token 及状态（有效/已过期/已撤销）
  revoke      --token-id <TOKEN_ID>                                  注销单个指定 Token
  revoke-all  --user <用户名或user_id> [--include-device]            批量注销该用户的管理员 Token（加 --include-device 连同设备会话一并注销）

安全约束（issue）：
  - --out 必须指向仓库外尚不存在的文件，且父目录须已存在、归当前用户所有、权限为 0700（如先执行 mkdir -p -m 700 /root/lookme-tokens）。
  - --days 范围 1-365，默认 90。

通用选项：
  --db <路径>   指定 SQLite 路径

示例：
  mkdir -p -m 700 /root/lookme-tokens
  node scripts/lookme.mjs token issue --user alice --out /root/lookme-tokens/alice.token --days 90
  node scripts/lookme.mjs token list --user alice
  node scripts/lookme.mjs token revoke --token-id <TOKEN_ID>
`,

  story: `LookMe 故事生成与查询（story）

支持两种执行模式：
  1) 本地直连模式（推荐，VPS/容器内）：传 --user <用户名或user_id>，无需 Token 文件与 SSH 隧道；
     脚本会自动签发一枚临时内部 Token 并在结束后立即清理，100% 复用 worker-story 真实校验与落库逻辑。
  2) 远程 HTTP 模式（本机远程调用）：传 --base-url <URL> --token-file <0600文件>（HTTP 仅限 127.0.0.1/localhost）。

用法：
  node scripts/lookme.mjs story models
  node scripts/lookme.mjs story list     --user <用户名或user_id> [--date YYYY-MM-DD] [--limit 30] [--db PATH]
  node scripts/lookme.mjs story generate (--user <用户名或user_id> | --base-url URL --token-file PATH)
                                         --date YYYY-MM-DD [--model MODEL_ID] [--story-version VERSION]
                                         [--out FILE] [--db PATH] [--confirm-model-call]

选项说明：
  --date YYYY-MM-DD      必填，按北京时间聚合当天照片（例如 2026-12-07）
  --model MODEL_ID       可选，默认 ${storyProfilesCatalog.profiles[storyProfilesCatalog.default_version as keyof typeof storyProfilesCatalog.profiles].model}
                         可选模型：${Object.keys(storyProfilesCatalog.model_defaults).join('、')}
  --story-version VER    可选，显式锁定历史配置版本（默认随模型自动选择）
  --confirm-model-call   本地模式下不传时仅只读预览当天照片及分析就绪数；传入后才真实调用 Cloudflare Workers AI
  --out FILE             可选，将生成的完整 JSON 保存到尚不存在的 0600 文件

示例：
  # 预览当天照片是否就绪（不花钱）
  node scripts/lookme.mjs story generate --user alice --date 2026-12-07
  # 正式生成当天故事
  node scripts/lookme.mjs story generate --user alice --date 2026-12-07 --confirm-model-call
  # 查看已生成的故事 ID 及漫画状态
  node scripts/lookme.mjs story list --user alice --date 2026-12-07
`,

  comic: `LookMe 漫画生成、查询与下载（comic）

支持两种执行模式：
  1) 本地直连模式（推荐，VPS/容器内）：传 --user <用户名或user_id>，无需 Token 文件与 SSH 隧道；
     同时支持单条故事（--story-id）或按日期一键批量生成缺失漫画（--date YYYY-MM-DD）。
  2) 远程 HTTP 模式（本机远程调用）：传 --base-url <URL> --token-file <0600文件>。

用法：
  node scripts/lookme.mjs comic models
  node scripts/lookme.mjs comic generate (--user <用户名或user_id> | --base-url URL --token-file PATH)
                                         (--story-id <STORY_UUID> | --date YYYY-MM-DD)
                                         [--model MODEL_ID] [--prompt TEXT] [--photo-id UUID ...]
                                         [--run-id UUID] [--force] [--db PATH] [--confirm-model-call]
  node scripts/lookme.mjs comic list     (--user <用户名或user_id> | --base-url URL --token-file PATH) --story-id <UUID> [--cursor CURSOR]
  node scripts/lookme.mjs comic status   (--user <用户名或user_id> | --base-url URL --token-file PATH) --run-id <UUID>
  node scripts/lookme.mjs comic download (--user <用户名或user_id> | --base-url URL --token-file PATH) --run-id <UUID> --out <绝对路径.png>

选项说明：
  --story-id UUID        指定单条故事 UUID（可用 story list 查看）
  --date YYYY-MM-DD      仅本地 --user 模式支持：为该北京时间日期下所有尚无成功漫画的故事逐条生成（加 --force 重画已有漫画的故事）
  --model MODEL_ID       可选，默认 ${defaultComicModel}；支持：${comicModels.join('、')}
  --prompt TEXT          可选，仅单条模式可用，覆盖故事派生的生图提示词
  --photo-id UUID        可选，可重复最多 3 次，指定参考照片 UUID
  --run-id UUID          可选，指定幂等 run_id（断连后复查状态不重复扣费）
  --confirm-model-call   本地模式下不传时仅只读预览待画故事列表；传入后才真实调用模型生图

示例：
  # 预览 2026-12-07 哪些故事还缺漫画（不花钱）
  node scripts/lookme.mjs comic generate --user alice --date 2026-12-07
  # 一键为当天缺少漫画的故事全部生成漫画
  node scripts/lookme.mjs comic generate --user alice --date 2026-12-07 --confirm-model-call
  # 为单条故事重新生成漫画
  node scripts/lookme.mjs comic generate --user alice --story-id <STORY_UUID> --confirm-model-call
  # 下载漫画原图到本地
  node scripts/lookme.mjs comic download --user alice --run-id <RUN_UUID> --out /tmp/comic.png
`,

  review: `LookMe 每日回顾小票（review）

用法：
  node scripts/lookme.mjs review list     --user <用户名或user_id> [--limit 20] [--db PATH]
  node scripts/lookme.mjs review generate --user <用户名或user_id> --date YYYY-MM-DD
                                          [--model MODEL_ID] [--force] [--db PATH] [--confirm-model-call]

选项说明：
  --date YYYY-MM-DD      北京时间日期（省略时默认今天）
  --model MODEL_ID       默认 ${dailyReview.DEFAULT_DAILY_REVIEW_MODEL}（也支持 @cf/google/gemma-4-26b-a4b-it）
  --force                覆盖该日期已生成的每日回顾
  --confirm-model-call   不传时仅只读预览当天聚合到的照片/故事/对话条数；传入后才调用 Cloudflare Workers AI 落库

示例：
  node scripts/lookme.mjs review generate --user alice --date 2026-12-07
  node scripts/lookme.mjs review generate --user alice --date 2026-12-07 --confirm-model-call
  node scripts/lookme.mjs review list --user alice
`,

  ops: `LookMe 数据库巡检与补跑（ops）

用法：
  node scripts/lookme.mjs ops status   [--db PATH]
  node scripts/lookme.mjs ops backfill --user <用户名或user_id> [--version v3] [--max-photos 20] [--db PATH] [--confirm-model-call]

说明：
  status    只读输出 SQLite 健康状态、外键检查、用户数、有效 Token 数、照片/分析/故事/漫画/每日回顾统计。
  backfill  补跑某用户尚未分析的历史照片（不加 --confirm-model-call 时仅只读预览，不写 Outbox）。
`,
};

// MARK: - Helpers

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(scriptDir, '..');
const repoRoot = resolve(serverRoot, '..');

function defaultDbPath(): string {
  if (process.env.SQLITE_DB_PATH) return resolve(process.env.SQLITE_DB_PATH);
  if (existsSync('/data/lookme.db')) return '/data/lookme.db';
  return resolve(serverRoot, 'data/lookme.db');
}

function isInsideRepo(targetPath: string): boolean {
  return targetPath === repoRoot || targetPath.startsWith(repoRoot + sep);
}

function validIdentifier(value: string | undefined, label = '用户/凭据 ID'): string {
  if (!value || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error(`${label} 必须是 1–128 位字母、数字、下划线或短横线`);
  }
  return value;
}

function validUsername(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new Error('用户名必须是 1–64 位字母、数字、下划线或短横线');
  }
  return value;
}

function openSqlite(dbPath: string, readOnly = false): DatabaseSync {
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite 数据库不存在：${dbPath}（请先运行 migrate.mjs 或通过 --db 指定路径）`);
  }
  const db = new DatabaseSync(dbPath, { readOnly });
  if (!readOnly) {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
  }
  return db;
}

function resolveUser(db: DatabaseSync, userInput: string | undefined): { user_id: string; username: string | null; status: string } {
  const id = validIdentifier(userInput, '--user');
  const rows = db
    .prepare('SELECT user_id, username, status FROM users WHERE user_id = ? OR username = ? COLLATE NOCASE')
    .all(id, id) as Array<{ user_id: string; username: string | null; status: string }>;
  if (rows.length !== 1) {
    throw new Error(`目标用户不存在或标识不唯一：${id}`);
  }
  return rows[0];
}

function readPasswordFile(file: string | undefined): string {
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
    const password = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(readFileSync(fd)).replace(/\r?\n$/, '');
    if (password.length < 12 || password.length > 128 || /[\r\n\0]/.test(password)) {
      throw new Error('密码必须为 12–128 字符且不含换行或空字符');
    }
    return password;
  } finally {
    closeSync(fd);
  }
}

function readTokenFile(file: string): string {
  if (lstatSync(file).isSymbolicLink()) throw new Error('Token 文件不能为符号链接');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()) || info.size > 128) {
      throw new Error('Token 文件必须是当前用户所有且权限为 0600 的普通文件');
    }
    const token = readFileSync(fd, 'utf8').trim();
    if (!/^lm_[0-9a-f]{64}$/.test(token)) {
      throw new Error('Token 文件内容格式无效（应为 lm_ 开头的 67 位凭据）');
    }
    return token;
  } finally {
    closeSync(fd);
  }
}

function validateBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`无效的 --base-url：${raw}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('--base-url 必须是 HTTPS 源地址（本地回环 127.0.0.1/localhost 允许 HTTP），且不含路径或查询参数');
  }
  return url;
}

interface ParsedFlags {
  flags: Map<string, string>;
  bools: Set<string>;
  multi: Map<string, string[]>;
}

function parseFlags(
  args: string[],
  spec: { valueFlags?: string[]; boolFlags?: string[]; multiFlags?: string[] },
): ParsedFlags {
  const valueSet = new Set(spec.valueFlags ?? []);
  const boolSet = new Set(spec.boolFlags ?? []);
  const multiSet = new Set(spec.multiFlags ?? []);
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const multi = new Map<string, string[]>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      bools.add('--help');
      continue;
    }
    if (boolSet.has(arg)) {
      if (bools.has(arg)) throw new Error(`重复参数：${arg}`);
      bools.add(arg);
    } else if (valueSet.has(arg)) {
      if (flags.has(arg)) throw new Error(`重复参数：${arg}`);
      const val = args[++i];
      if (!val || val.startsWith('--')) throw new Error(`参数缺少值：${arg}`);
      flags.set(arg, val);
    } else if (multiSet.has(arg)) {
      const val = args[++i];
      if (!val || val.startsWith('--')) throw new Error(`参数缺少值：${arg}`);
      const list = multi.get(arg) ?? [];
      list.push(val);
      multi.set(arg, list);
    } else {
      throw new Error(`不支持的参数：${arg}（使用 --help 查看用法）`);
    }
  }
  return { flags, bools, multi };
}

export interface LookmeCliDeps {
  createApp?: (dbPath: string) => LookMeApp;
  fetchImpl?: typeof fetch;
}

function defaultCreateApp(dbPath: string): LookMeApp {
  const prevDb = process.env.SQLITE_DB_PATH;
  process.env.SQLITE_DB_PATH = dbPath;
  let config: ServerConfig;
  try {
    config = loadConfig();
  } finally {
    if (prevDb === undefined) delete process.env.SQLITE_DB_PATH;
    else process.env.SQLITE_DB_PATH = prevDb;
  }
  const overrides: LookMeAppOverrides = { disableCron: true };
  return createLookMeApp(config, overrides);
}

/**
 * Execute an authenticated request against local LookMeApp on behalf of an active user
 * using a short-lived ephemeral token that is deleted immediately in `finally`.
 */
async function withLocalUserRequest<T>(
  app: LookMeApp,
  userInput: string,
  fn: (bearerToken: string, user: { user_id: string; username: string | null }) => Promise<T>,
): Promise<T> {
  const user = resolveUser(app.db.db, userInput);
  if (user.status !== 'active') {
    throw new Error(`用户已停用，无法执行操作：${user.username ?? user.user_id}`);
  }
  const tokenId = randomUUID();
  const token = `lm_${randomBytes(32).toString('hex')}`;
  const hash = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  app.db.db
    .prepare('INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
    .run(tokenId, user.user_id, hash, now, now + 10 * 60_000);
  try {
    return await fn(token, user);
  } finally {
    app.db.db.prepare('DELETE FROM user_tokens WHERE token_id = ?').run(tokenId);
  }
}

// MARK: - Group Handlers

function handleUser(action: string | undefined, rest: string[]): void {
  if (!action || action === '--help' || action === '-h') {
    console.log(GROUP_HELP.user);
    return;
  }
  const parsed = parseFlags(rest, {
    valueFlags: ['--db', '--user', '--username', '--password-file'],
    boolFlags: ['--keep-device-sessions'],
  });
  if (parsed.bools.has('--help')) {
    console.log(GROUP_HELP.user);
    return;
  }
  const dbPath = resolve(parsed.flags.get('--db') ?? defaultDbPath());
  const db = openSqlite(dbPath, action === 'list' || action === 'show');
  const now = Date.now();

  try {
    switch (action) {
      case 'list': {
        const rows = db
          .prepare(
            `SELECT u.user_id, u.username, u.status, u.created_at_ms,
                    (SELECT COUNT(*) FROM user_tokens t WHERE t.user_id = u.user_id AND t.revoked_at_ms IS NULL AND t.expires_at_ms > ?) AS active_tokens,
                    (SELECT COUNT(*) FROM user_tokens t WHERE t.user_id = u.user_id) AS total_tokens
               FROM users u ORDER BY u.created_at_ms ASC, u.user_id ASC`,
          )
          .all(now) as Array<{
          user_id: string;
          username: string | null;
          status: string;
          created_at_ms: number;
          active_tokens: number;
          total_tokens: number;
        }>;
        console.log('user_id\tusername\tstatus\tactive_tokens\ttotal_tokens\tcreated_at');
        for (const r of rows) {
          console.log(
            `${r.user_id}\t${r.username ?? '(未命名)'}\t${r.status}\t${r.active_tokens}\t${r.total_tokens}\t${new Date(Number(r.created_at_ms)).toISOString()}`,
          );
        }
        return;
      }
      case 'show': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const detail = db
          .prepare(
            `SELECT user_id, username, status, created_at_ms,
                    (SELECT COUNT(*) FROM user_tokens t WHERE t.user_id = users.user_id AND t.revoked_at_ms IS NULL AND t.expires_at_ms > ?) AS active_tokens,
                    (SELECT COUNT(*) FROM photos p WHERE p.owner_id = users.user_id) AS photos,
                    (SELECT COUNT(*) FROM stories s WHERE s.owner_id = users.user_id) AS stories
               FROM users WHERE user_id = ?`,
          )
          .get(now, u.user_id) as Record<string, unknown>;
        console.log(
          [
            `用户名：${detail.username ?? '(未命名)'}`,
            `user_id：${detail.user_id}`,
            `状态：${detail.status}`,
            `有效 Token 数：${detail.active_tokens}`,
            `照片数：${detail.photos}，故事数：${detail.stories}`,
            `创建时间：${new Date(Number(detail.created_at_ms)).toISOString()}`,
          ].join('\n'),
        );
        return;
      }
      case 'create': {
        const name = validUsername(parsed.flags.get('--username'));
        const existing = db.prepare('SELECT user_id FROM users WHERE username = ? COLLATE NOCASE').all(name);
        if (existing.length > 0) throw new Error(`创建失败：用户名已存在（${name}）`);
        const id = randomUUID();
        db.prepare('INSERT INTO users (user_id, username, created_at_ms) VALUES (?, ?, ?)').run(id, name, now);
        console.log(`用户已创建：${name}（user_id：${id}）`);
        return;
      }
      case 'rename': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const nextName = validUsername(parsed.flags.get('--username'));
        const clash = db
          .prepare('SELECT user_id FROM users WHERE username = ? COLLATE NOCASE AND user_id <> ?')
          .all(nextName, u.user_id);
        if (clash.length > 0) throw new Error(`用户名已被占用：${nextName}`);
        db.prepare('UPDATE users SET username = ? WHERE user_id = ?').run(nextName, u.user_id);
        console.log(`用户名已更新：${u.username ?? u.user_id} → ${nextName}`);
        return;
      }
      case 'set-password': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const password = readPasswordFile(parsed.flags.get('--password-file'));
        const salt = randomBytes(16);
        const hash = pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
        const revision = randomUUID();
        const revokeDeviceSessions = parsed.bools.has('--keep-device-sessions') ? 0 : 1;
        const rows = db
          .prepare(
            `INSERT INTO user_passwords(user_id, kdf_version, salt, password_hash, revision, updated_at_ms, revoke_device_sessions)
             SELECT user_id, 'pbkdf2-sha256-100000-v1', ?, ?, ?, ?, ?
               FROM users WHERE user_id = ? AND username IS NOT NULL
             ON CONFLICT(user_id) DO UPDATE SET
               kdf_version = excluded.kdf_version,
               salt = excluded.salt,
               password_hash = excluded.password_hash,
               revision = excluded.revision,
               updated_at_ms = excluded.updated_at_ms,
               revoke_device_sessions = excluded.revoke_device_sessions
             RETURNING user_id`,
          )
          .all(salt.toString('hex'), hash, revision, now, revokeDeviceSessions, u.user_id);
        if (rows.length !== 1) throw new Error('设置失败：请先为用户设置 username');
        console.log(
          `密码已设置：${u.username ?? u.user_id}；${revokeDeviceSessions ? '已有设备会话已撤销' : '已有设备会话保持有效'}，管理员 Token 保持有效`,
        );
        return;
      }
      case 'enable':
      case 'disable': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const nextStatus = action === 'enable' ? 'active' : 'disabled';
        db.prepare('UPDATE users SET status = ? WHERE user_id = ?').run(nextStatus, u.user_id);
        console.log(`用户已${action === 'enable' ? '启用' : '停用'}：${u.username ?? u.user_id}（${u.user_id}）`);
        return;
      }
      case 'delete': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const ref = db
          .prepare(
            `SELECT
              (SELECT COUNT(*) FROM user_tokens WHERE user_id = ?) +
              (SELECT COUNT(*) FROM user_passwords WHERE user_id = ?) +
              (SELECT COUNT(*) FROM photos WHERE owner_id = ?) +
              (SELECT COUNT(*) FROM comic_jobs WHERE owner_id = ?) +
              (SELECT COUNT(*) FROM stories WHERE owner_id = ?) +
              (SELECT COUNT(*) FROM story_runs WHERE owner_id = ?) +
              (SELECT COUNT(*) FROM comic_runs WHERE owner_id = ?) AS refs`,
          )
          .get(u.user_id, u.user_id, u.user_id, u.user_id, u.user_id, u.user_id, u.user_id) as { refs: number };
        if (Number(ref.refs) !== 0) {
          throw new Error('该用户仍有关联密码凭据、令牌、照片、故事或漫画记录，拒绝删除');
        }
        db.prepare('DELETE FROM users WHERE user_id = ?').run(u.user_id);
        console.log(`用户已删除：${u.username ?? u.user_id}（${u.user_id}）`);
        return;
      }
      default:
        throw new Error(`未知 user 子命令：${action}（使用 node scripts/lookme.mjs user --help 查看用法）`);
    }
  } finally {
    db.close();
  }
}

function handleToken(action: string | undefined, rest: string[]): void {
  if (!action || action === '--help' || action === '-h') {
    console.log(GROUP_HELP.token);
    return;
  }
  const parsed = parseFlags(rest, {
    valueFlags: ['--db', '--user', '--out', '--days', '--token-id'],
    boolFlags: ['--include-device'],
  });
  if (parsed.bools.has('--help')) {
    console.log(GROUP_HELP.token);
    return;
  }
  const dbPath = resolve(parsed.flags.get('--db') ?? defaultDbPath());
  const db = openSqlite(dbPath, action === 'list');
  const now = Date.now();

  try {
    switch (action) {
      case 'issue': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const days = Number(parsed.flags.get('--days') ?? 90);
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          throw new Error('--days 必须为 1–365 的整数，默认 90 天');
        }
        const outArg = parsed.flags.get('--out');
        if (!outArg) {
          throw new Error('必须通过 --out 指定仓库外尚不存在的 Token 文件（父目录须为 0700）');
        }
        const rawOut = resolve(outArg);
        const out = resolve(realpathSync(dirname(rawOut)), rawOut.split(sep).at(-1)!);
        if (isInsideRepo(out) || existsSync(out)) {
          throw new Error('Token 输出必须是仓库外尚不存在的文件');
        }
        const parent = statSync(dirname(out));
        if ((parent.mode & 0o022) !== 0 || (process.getuid && parent.uid !== process.getuid())) {
          throw new Error('Token 文件父目录必须归当前用户所有且权限为 0700（请先执行 mkdir -p -m 700 <目录>）');
        }
        const tokenId = randomUUID();
        const token = `lm_${randomBytes(32).toString('hex')}`;
        const hash = createHash('sha256').update(token).digest('hex');
        const expires = now + days * 86_400_000;
        writeFileSync(out, token + '\n', { flag: 'wx', mode: 0o600 });
        const rows = db
          .prepare(
            `INSERT INTO user_tokens (token_id, user_id, token_hash, created_at_ms, expires_at_ms)
             SELECT ?, user_id, ?, ?, ? FROM users WHERE user_id = ? AND status = 'active'
             RETURNING token_id`,
          )
          .all(tokenId, hash, now, expires, u.user_id);
        if (rows.length !== 1) throw new Error(`用户已停用；本地文件已生成但未入库：${out}`);
        console.log(
          `Token 已签发：user=${u.username ?? u.user_id}；token_id=${tokenId}；到期=${new Date(expires).toISOString()}；密钥文件=${out}（不输出明文 Token）`,
        );
        return;
      }
      case 'list': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const rows = db
          .prepare(
            `SELECT token_id, device_id, created_at_ms, expires_at_ms, revoked_at_ms
               FROM user_tokens WHERE user_id = ? ORDER BY created_at_ms ASC, token_id ASC`,
          )
          .all(u.user_id) as Array<{
          token_id: string;
          device_id: string | null;
          created_at_ms: number;
          expires_at_ms: number;
          revoked_at_ms: number | null;
        }>;
        console.log('token_id\ttype/device_id\tstate\tcreated_at\texpires_at\trevoked_at');
        for (const r of rows) {
          const revoked = r.revoked_at_ms != null;
          const expired = !revoked && Number(r.expires_at_ms) <= now;
          const state = revoked ? '已撤销' : expired ? '已过期' : '有效';
          console.log(
            `${r.token_id}\t${r.device_id ?? '(管理员/CLI)'}\t${state}\t${new Date(Number(r.created_at_ms)).toISOString()}\t${new Date(Number(r.expires_at_ms)).toISOString()}\t${revoked ? new Date(Number(r.revoked_at_ms)).toISOString() : ''}`,
          );
        }
        if (rows.length === 0) console.log('（无 token）');
        return;
      }
      case 'revoke': {
        const tokenId = validIdentifier(parsed.flags.get('--token-id'), '--token-id');
        const rows = db
          .prepare('UPDATE user_tokens SET revoked_at_ms = COALESCE(revoked_at_ms, ?) WHERE token_id = ? RETURNING token_id')
          .all(now, tokenId);
        if (rows.length !== 1) throw new Error(`目标 Token 不存在：${tokenId}`);
        console.log(`Token 已注销：${tokenId}`);
        return;
      }
      case 'revoke-all': {
        const u = resolveUser(db, parsed.flags.get('--user'));
        const includeDevice = parsed.bools.has('--include-device');
        const sql = includeDevice
          ? 'UPDATE user_tokens SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL'
          : 'UPDATE user_tokens SET revoked_at_ms = ? WHERE user_id = ? AND device_id IS NULL AND revoked_at_ms IS NULL';
        const res = db.prepare(sql).run(now, u.user_id);
        console.log(
          `已批量注销 ${Number(res.changes ?? 0)} 条 Token（user=${u.username ?? u.user_id}，范围=${includeDevice ? '全部含设备会话' : '仅管理员/CLI'}）`,
        );
        return;
      }
      default:
        throw new Error(`未知 token 子命令：${action}（使用 node scripts/lookme.mjs token --help 查看用法）`);
    }
  } finally {
    db.close();
  }
}

async function handleStory(action: string | undefined, rest: string[], deps: LookmeCliDeps): Promise<void> {
  if (!action || action === '--help' || action === '-h') {
    console.log(GROUP_HELP.story);
    return;
  }
  if (action === 'models') {
    console.log(
      JSON.stringify(
        {
          default_version: storyProfilesCatalog.default_version,
          default_model:
            storyProfilesCatalog.profiles[storyProfilesCatalog.default_version as keyof typeof storyProfilesCatalog.profiles]
              .model,
          models: storyProfilesCatalog.model_defaults,
        },
        null,
        2,
      ),
    );
    return;
  }

  const parsed = parseFlags(rest, {
    valueFlags: ['--db', '--user', '--base-url', '--token-file', '--date', '--model', '--story-version', '--out', '--limit'],
    boolFlags: ['--confirm-model-call'],
  });
  if (parsed.bools.has('--help')) {
    console.log(GROUP_HELP.story);
    return;
  }

  const dbPath = resolve(parsed.flags.get('--db') ?? defaultDbPath());
  const userArg = parsed.flags.get('--user');
  const baseUrlArg = parsed.flags.get('--base-url');
  const tokenFileArg = parsed.flags.get('--token-file');

  if (action === 'list') {
    if (!userArg) throw new Error('story list 必须提供 --user <用户名或user_id>');
    const date = parsed.flags.get('--date');
    if (date && !dailyReview.isValidBeijingDate(date)) throw new Error(`无效日期：${date}`);
    const limit = Number(parsed.flags.get('--limit') ?? 30);
    const db = openSqlite(dbPath, true);
    try {
      const u = resolveUser(db, userArg);
      const rows = db
        .prepare(
          `SELECT r.story_date, s.story_id, s.title,
                  (SELECT c.run_id FROM comic_runs c
                    WHERE c.owner_id = s.owner_id AND c.story_id = s.story_id AND c.status = 'succeeded'
                    ORDER BY c.created_at_ms DESC LIMIT 1) AS comic_run_id
             FROM stories s
             JOIN story_runs r ON r.owner_id = s.owner_id AND r.run_id = s.run_id
            WHERE s.owner_id = ? AND r.status = 'succeeded' ${date ? 'AND r.story_date = ?' : ''}
            ORDER BY r.story_date DESC, r.created_at_ms DESC, s.position ASC
            LIMIT ?`,
        )
        .all(...(date ? [u.user_id, date, limit] : [u.user_id, limit])) as Array<{
        story_date: string;
        story_id: string;
        title: string;
        comic_run_id: string | null;
      }>;
      console.log('date\tstory_id\tcomic\ttitle');
      for (const r of rows) {
        console.log(`${r.story_date}\t${r.story_id}\t${r.comic_run_id ? '已生成:' + r.comic_run_id : '未生成'}\t${r.title}`);
      }
      if (rows.length === 0) console.log('（暂无已生成故事）');
    } finally {
      db.close();
    }
    return;
  }

  if (action !== 'generate') {
    throw new Error(`未知 story 子命令：${action}（使用 node scripts/lookme.mjs story --help 查看用法）`);
  }

  const date = parsed.flags.get('--date');
  if (!date || !dailyReview.isValidBeijingDate(date)) {
    throw new Error('必须提供合法的 --date YYYY-MM-DD');
  }
  const model = parsed.flags.get('--model');
  const storyVersion = parsed.flags.get('--story-version');
  const outPath = parsed.flags.get('--out');
  const confirm = parsed.bools.has('--confirm-model-call');

  const body: Record<string, unknown> = { date };
  if (model) body.model = model;
  if (storyVersion) body.story_version = storyVersion;

  if (baseUrlArg || tokenFileArg) {
    if (!baseUrlArg || !tokenFileArg) throw new Error('远程模式必须同时提供 --base-url 和 --token-file');
    if (!confirm) throw new Error('远程模式必须显式传入 --confirm-model-call 才会调用模型');
    const base = validateBaseUrl(baseUrlArg);
    const token = readTokenFile(tokenFileArg);
    const fetchFn = deps.fetchImpl ?? fetch;
    const res = await fetchFn(base.origin + '/stories', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`POST /stories 失败 (HTTP ${res.status}): ${text}`);
    emitJsonOutput(text, outPath);
    return;
  }

  if (!userArg) {
    throw new Error('必须指定 --user <用户名或user_id>（本地直连）或 --base-url + --token-file（远程 HTTP）');
  }

  if (!confirm) {
    const db = openSqlite(dbPath, true);
    try {
      const u = resolveUser(db, userArg);
      const startMs = Date.parse(`${date}T00:00:00Z`) - 8 * 3600_000;
      const endMs = startMs + 86_400_000;
      const stats = db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN EXISTS (
                    SELECT 1 FROM photo_analyses a WHERE a.photo_id = p.photo_id AND a.status = 'succeeded'
                  ) THEN 1 ELSE 0 END) AS analyzed
             FROM photos p
            WHERE p.owner_id = ? AND p.uploaded_at_ms >= ? AND p.uploaded_at_ms < ?`,
        )
        .get(u.user_id, startMs, endMs) as { total: number; analyzed: number | null };
      console.log(
        `[story preview] user=${u.username ?? u.user_id} date=${date} photos=${stats.total} analyzed=${Number(stats.analyzed ?? 0)}`,
      );
      console.log('[story preview] 当前为只读预览模式。确认调用 Cloudflare Workers AI 生成故事请追加 --confirm-model-call。');
    } finally {
      db.close();
    }
    return;
  }

  const app = (deps.createApp ?? defaultCreateApp)(dbPath);
  try {
    const res = await withLocalUserRequest(app, userArg, (token) =>
      app.fetch(
        new Request('http://127.0.0.1/stories', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      ),
    );
    const text = await res.text();
    if (!res.ok) throw new Error(`故事生成失败 (HTTP ${res.status}): ${text}`);
    emitJsonOutput(text, outPath);
  } finally {
    await app.close();
  }
}

async function handleComic(action: string | undefined, rest: string[], deps: LookmeCliDeps): Promise<void> {
  if (!action || action === '--help' || action === '-h') {
    console.log(GROUP_HELP.comic);
    return;
  }
  if (action === 'models') {
    console.log(JSON.stringify({ default_model: defaultComicModel, models: comicModels }, null, 2));
    return;
  }

  const parsed = parseFlags(rest, {
    valueFlags: ['--db', '--user', '--base-url', '--token-file', '--story-id', '--date', '--model', '--prompt', '--run-id', '--cursor', '--out'],
    boolFlags: ['--confirm-model-call', '--force'],
    multiFlags: ['--photo-id'],
  });
  if (parsed.bools.has('--help')) {
    console.log(GROUP_HELP.comic);
    return;
  }

  const dbPath = resolve(parsed.flags.get('--db') ?? defaultDbPath());
  const userArg = parsed.flags.get('--user');
  const baseUrlArg = parsed.flags.get('--base-url');
  const tokenFileArg = parsed.flags.get('--token-file');
  const isRemote = Boolean(baseUrlArg || tokenFileArg);

  if (isRemote && (!baseUrlArg || !tokenFileArg)) {
    throw new Error('远程模式必须同时提供 --base-url 和 --token-file');
  }
  if (!isRemote && !userArg) {
    throw new Error('必须指定 --user <用户名或user_id>（本地直连）或 --base-url + --token-file（远程 HTTP）');
  }

  const dispatchRequest = async (pathAndQuery: string, init: RequestInit = {}): Promise<Response> => {
    if (isRemote) {
      const base = validateBaseUrl(baseUrlArg!);
      const token = readTokenFile(tokenFileArg!);
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      const fetchFn = deps.fetchImpl ?? fetch;
      return fetchFn(base.origin + pathAndQuery, { ...init, headers });
    }
    const app = (deps.createApp ?? defaultCreateApp)(dbPath);
    try {
      return await withLocalUserRequest(app, userArg!, (token) => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${token}`);
        return app.fetch(new Request('http://127.0.0.1' + pathAndQuery, { ...init, headers }));
      });
    } finally {
      await app.close();
    }
  };

  if (action === 'list') {
    const storyId = parsed.flags.get('--story-id');
    if (!storyId || !uuidRegex.test(storyId)) throw new Error('comic list 必须提供合法 --story-id <UUID>');
    const cursor = parsed.flags.get('--cursor');
    const query = `/comics?story_id=${encodeURIComponent(storyId)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await dispatchRequest(query);
    const text = await res.text();
    if (!res.ok) throw new Error(`comic list 失败 (HTTP ${res.status}): ${text}`);
    console.log(text);
    return;
  }

  if (action === 'status') {
    const runId = parsed.flags.get('--run-id');
    if (!runId || !uuidRegex.test(runId)) throw new Error('comic status 必须提供合法 --run-id <UUID>');
    const res = await dispatchRequest(`/comics/${runId}`);
    const text = await res.text();
    if (!res.ok) throw new Error(`comic status 失败 (HTTP ${res.status}): ${text}`);
    console.log(text);
    return;
  }

  if (action === 'download') {
    const runId = parsed.flags.get('--run-id');
    const out = parsed.flags.get('--out');
    if (!runId || !uuidRegex.test(runId)) throw new Error('comic download 必须提供合法 --run-id <UUID>');
    if (!out || !isAbsolute(out)) throw new Error('comic download 的 --out 必须是绝对路径');
    if (existsSync(out)) throw new Error(`输出文件已存在，拒绝覆盖：${out}`);
    const res = await dispatchRequest(`/comics/${runId}/image`);
    if (!res.ok) throw new Error(`comic download 失败 (HTTP ${res.status}): ${await res.text()}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    writeFileSync(out, bytes, { flag: 'wx', mode: 0o600 });
    console.log(`漫画已下载：${out}（${bytes.byteLength} bytes）`);
    return;
  }

  if (action !== 'generate') {
    throw new Error(`未知 comic 子命令：${action}（使用 node scripts/lookme.mjs comic --help 查看用法）`);
  }

  const storyId = parsed.flags.get('--story-id');
  const date = parsed.flags.get('--date');
  if (Boolean(storyId) === Boolean(date)) {
    throw new Error('comic generate 必须二选一提供 --story-id <UUID> 或 --date YYYY-MM-DD');
  }
  const model = parsed.flags.get('--model') ?? defaultComicModel;
  if (!isComicModel(model)) throw new Error(`不支持的漫画模型：${model}（可选：${comicModels.join('、')}）`);
  const prompt = parsed.flags.get('--prompt');
  const photoIds = parsed.multi.get('--photo-id') ?? [];
  const runId = parsed.flags.get('--run-id');
  const confirm = parsed.bools.has('--confirm-model-call');
  const force = parsed.bools.has('--force');

  if (date) {
    if (isRemote) throw new Error('按 --date 批量生成仅支持本地 --user 模式');
    if (!dailyReview.isValidBeijingDate(date)) throw new Error(`无效日期：${date}`);
    if (prompt || runId || photoIds.length > 0) {
      throw new Error('按 --date 批量模式不支持 --prompt / --run-id / --photo-id');
    }
    const db = openSqlite(dbPath, true);
    let targets: Array<{ story_id: string; title: string; has_comic: number }> = [];
    let resolvedUserLabel = userArg!;
    try {
      const u = resolveUser(db, userArg);
      resolvedUserLabel = u.username ?? u.user_id;
      const rows = db
        .prepare(
          `SELECT s.story_id, s.title,
                  EXISTS (
                    SELECT 1 FROM comic_runs c
                     WHERE c.owner_id = s.owner_id AND c.story_id = s.story_id AND c.status = 'succeeded'
                  ) AS has_comic
             FROM stories s
             JOIN story_runs r ON r.owner_id = s.owner_id AND r.run_id = s.run_id
            WHERE s.owner_id = ? AND r.story_date = ? AND r.status = 'succeeded'
            ORDER BY r.created_at_ms DESC, s.position ASC`,
        )
        .all(u.user_id, date) as Array<{ story_id: string; title: string; has_comic: number }>;
      targets = force ? rows : rows.filter((r) => !r.has_comic);
    } finally {
      db.close();
    }

    console.log(
      `[comic batch] user=${resolvedUserLabel} date=${date} model=${model} targets=${targets.length}${force ? ' (force)' : ''}`,
    );
    for (const t of targets) {
      console.log(`  - ${t.story_id}  ${t.title}`);
    }
    if (targets.length === 0) {
      console.log('[comic batch] 没有需要生成漫画的故事。');
      return;
    }
    if (!confirm) {
      console.log('[comic batch] 当前为只读预览模式。确认触发真实生图模型费用请追加 --confirm-model-call。');
      return;
    }

    const app = (deps.createApp ?? defaultCreateApp)(dbPath);
    try {
      const results = await withLocalUserRequest(app, userArg!, async (token) => {
        const out = [];
        for (const t of targets) {
          const payload = { story_id: t.story_id, run_id: randomUUID(), model, confirm_model_call: true };
          const res = await app.fetch(
            new Request('http://127.0.0.1/comics', {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }),
          );
          const data = await res.json();
          out.push({ story_id: t.story_id, title: t.title, status: res.status, result: data });
        }
        return out;
      });
      console.log(JSON.stringify({ date, model, results }, null, 2));
    } finally {
      await app.close();
    }
    return;
  }

  // Single story generation
  if (!storyId || !uuidRegex.test(storyId)) throw new Error('必须提供合法的 --story-id <UUID>');
  if (runId && !uuidRegex.test(runId)) throw new Error('无效的 --run-id <UUID>');
  if (!confirm) {
    if (isRemote) throw new Error('远程模式必须显式传入 --confirm-model-call');
    console.log(`[comic preview] user=${userArg} story_id=${storyId} model=${model}`);
    console.log('[comic preview] 当前为只读预览模式。确认调用生图模型请追加 --confirm-model-call。');
    return;
  }

  const payload: Record<string, unknown> = {
    story_id: storyId,
    run_id: runId ?? randomUUID(),
    model,
    confirm_model_call: true,
  };
  if (prompt) payload.prompt = prompt;
  if (photoIds.length > 0) payload.photo_ids = photoIds;

  const res = await dispatchRequest('/comics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`漫画生成失败 (HTTP ${res.status}): ${text}`);
  console.log(text);
}

async function handleReview(action: string | undefined, rest: string[], deps: LookmeCliDeps): Promise<void> {
  if (!action || action === '--help' || action === '-h') {
    console.log(GROUP_HELP.review);
    return;
  }
  const parsed = parseFlags(rest, {
    valueFlags: ['--db', '--user', '--date', '--model', '--limit'],
    boolFlags: ['--force', '--confirm-model-call'],
  });
  if (parsed.bools.has('--help')) {
    console.log(GROUP_HELP.review);
    return;
  }
  const dbPath = resolve(parsed.flags.get('--db') ?? defaultDbPath());
  const userArg = parsed.flags.get('--user');
  if (!userArg) throw new Error('review 子命令必须提供 --user <用户名或user_id>');

  if (action === 'list') {
    const limit = Number(parsed.flags.get('--limit') ?? 20);
    const db = openSqlite(dbPath, true);
    try {
      const u = resolveUser(db, userArg);
      const rows = db
        .prepare(
          `SELECT review_date, receipt_no, mood_emoji, headline, model
             FROM daily_reviews WHERE owner_id = ? ORDER BY review_date DESC LIMIT ?`,
        )
        .all(u.user_id, limit) as Array<{
        review_date: string;
        receipt_no: string;
        mood_emoji: string;
        headline: string;
        model: string;
      }>;
      console.log('date\treceipt_no\tmood\tmodel\theadline');
      for (const r of rows) {
        console.log(`${r.review_date}\t${r.receipt_no}\t${r.mood_emoji}\t${r.model}\t${r.headline}`);
      }
      if (rows.length === 0) console.log('（暂无每日回顾）');
    } finally {
      db.close();
    }
    return;
  }

  if (action !== 'generate') {
    throw new Error(`未知 review 子命令：${action}（使用 node scripts/lookme.mjs review --help 查看用法）`);
  }

  const date = parsed.flags.get('--date') ?? dailyReview.beijingDateString();
  if (!dailyReview.isValidBeijingDate(date)) throw new Error(`无效日期：${date}`);
  const model = parsed.flags.get('--model') ?? process.env.DAILY_REVIEW_MODEL?.trim() ?? dailyReview.DEFAULT_DAILY_REVIEW_MODEL;
  const force = parsed.bools.has('--force');
  const confirm = parsed.bools.has('--confirm-model-call');

  const app = (deps.createApp ?? defaultCreateApp)(dbPath);
  try {
    const u = resolveUser(app.db.db, userArg);
    const sources = await dailyReview.aggregateDailySources(app.env.DB, u.user_id, date);
    console.log(
      `[review] user=${u.username ?? u.user_id} date=${date} model=${model} photos=${sources.photos.length} stories=${sources.stories.length} chats=${sources.chats.length}`,
    );
    if (!dailyReview.hasDailySources(sources)) {
      console.log('[review] 当天没有可用的照片分析、故事摘要或对话记录，跳过生成。');
      return;
    }
    if (!confirm) {
      console.log('[review] 当前为只读预览模式。确认调用 Cloudflare Workers AI 生成小票请追加 --confirm-model-call。');
      return;
    }
    if (!app.env.AI) {
      throw new Error('未配置 Cloudflare Workers AI（需设置 AI_GATEWAY_URL 或 CF_ACCOUNT_ID + CF_API_TOKEN）');
    }
    const result = await dailyReview.generateAndPersistDailyReview(app.env.DB, app.env.AI, u.user_id, date, {
      model,
      force,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await app.close();
  }
}

function handleOps(action: string | undefined, rest: string[]): void {
  if (!action || action === '--help' || action === '-h') {
    console.log(GROUP_HELP.ops);
    return;
  }
  const parsed = parseFlags(rest, {
    valueFlags: ['--db', '--user', '--version', '--max-photos'],
    boolFlags: ['--confirm-model-call'],
  });
  if (parsed.bools.has('--help')) {
    console.log(GROUP_HELP.ops);
    return;
  }
  const dbPath = resolve(parsed.flags.get('--db') ?? defaultDbPath());

  if (action === 'status') {
    const db = openSqlite(dbPath, true);
    try {
      const now = Date.now();
      const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
      const users = db
        .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active FROM users")
        .get() as { total: number; active: number | null };
      const tokens = db
        .prepare('SELECT COUNT(*) AS valid FROM user_tokens WHERE revoked_at_ms IS NULL AND expires_at_ms > ?')
        .get(now) as { valid: number };
      const photos = db.prepare('SELECT COUNT(*) AS total FROM photos').get() as { total: number };
      const pendingOutbox = db
        .prepare('SELECT COUNT(*) AS pending FROM photo_analysis_dispatch WHERE published_at_ms IS NULL')
        .get() as { pending: number };
      const analyses = db
        .prepare('SELECT analysis_version, status, COUNT(*) AS count FROM photo_analyses GROUP BY analysis_version, status ORDER BY analysis_version, status')
        .all();
      const stories = db.prepare('SELECT status, COUNT(*) AS count FROM story_runs GROUP BY status ORDER BY status').all();
      const comics = db.prepare('SELECT status, COUNT(*) AS count FROM comic_runs GROUP BY status ORDER BY status').all();
      let dailyReviewsCount = 0;
      try {
        const dr = db.prepare('SELECT COUNT(*) AS total FROM daily_reviews').get() as { total: number };
        dailyReviewsCount = Number(dr.total ?? 0);
      } catch {
        // Table not migrated yet.
      }
      console.log(
        JSON.stringify(
          {
            db_path: dbPath,
            foreign_key_issues: fkIssues.length,
            users: { total: Number(users.total ?? 0), active: Number(users.active ?? 0) },
            valid_tokens: Number(tokens.valid ?? 0),
            photos: Number(photos.total ?? 0),
            outbox_pending: Number(pendingOutbox.pending ?? 0),
            photo_analyses: analyses,
            story_runs: stories,
            comic_runs: comics,
            daily_reviews: dailyReviewsCount,
          },
          null,
          2,
        ),
      );
    } finally {
      db.close();
    }
    return;
  }

  if (action === 'backfill') {
    const userArg = parsed.flags.get('--user');
    const version = parsed.flags.get('--version') ?? 'v3';
    const maxPhotos = Number(parsed.flags.get('--max-photos') ?? 20);
    if (!Number.isInteger(maxPhotos) || maxPhotos < 1 || maxPhotos > 100) {
      throw new Error('--max-photos 必须为 1–100 的整数');
    }
    const db = openSqlite(dbPath, !parsed.bools.has('--confirm-model-call'));
    try {
      const u = resolveUser(db, userArg);
      const prefix = `photos/v1/${u.user_id}/%`;
      const candidates = db
        .prepare(
          `SELECT p.photo_id FROM photos p
            WHERE p.owner_id = ? AND p.object_key LIKE ?
              AND NOT EXISTS (SELECT 1 FROM photo_analysis_dispatch d WHERE d.photo_id = p.photo_id AND d.analysis_version = ?)
              AND NOT EXISTS (SELECT 1 FROM photo_analyses a WHERE a.photo_id = p.photo_id AND a.analysis_version = ?)
            ORDER BY p.uploaded_at_ms ASC, p.photo_id ASC`,
        )
        .all(u.user_id, prefix, version, version) as Array<{ photo_id: string }>;
      console.log(
        `[backfill] user=${u.username ?? u.user_id} version=${version} candidates=${candidates.length} max=${maxPhotos}`,
      );
      if (candidates.length === 0) {
        console.log('[backfill] 没有需要补跑的照片。');
        return;
      }
      if (candidates.length > maxPhotos) {
        throw new Error(`符合条件的照片数（${candidates.length}）超过上限 --max-photos=${maxPhotos}，已全部拒绝`);
      }
      if (!parsed.bools.has('--confirm-model-call')) {
        console.log('[backfill] 当前为只读预览模式。确认触发分析请追加 --confirm-model-call。');
        return;
      }
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      let inserted = 0;
      try {
        const stmt = db.prepare(
          `INSERT OR IGNORE INTO photo_analysis_dispatch (photo_id, analysis_version, dispatch_after_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const c of candidates) {
          inserted += Number(stmt.run(c.photo_id, version, now, now, now).changes ?? 0);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      console.log(`[backfill] 已写入 ${inserted} 条 Outbox 任务（版本 ${version}）。`);
    } finally {
      db.close();
    }
    return;
  }

  throw new Error(`未知 ops 子命令：${action}（使用 node scripts/lookme.mjs ops --help 查看用法）`);
}

function emitJsonOutput(text: string, outPath: string | undefined): void {
  if (!outPath) {
    console.log(text);
    return;
  }
  const abs = resolve(outPath);
  if (existsSync(abs)) throw new Error(`输出文件已存在，拒绝覆盖：${abs}`);
  writeFileSync(abs, text + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`结果已保存：${abs}`);
}

// MARK: - Entrypoint

export async function runLookmeCli(args: string[], deps: LookmeCliDeps = {}): Promise<void> {
  const [group, action, ...rest] = args;
  if (!group || group === '--help' || group === '-h') {
    console.log(ROOT_HELP);
    return;
  }
  switch (group) {
    case 'user':
      handleUser(action, rest);
      return;
    case 'token':
      handleToken(action, rest);
      return;
    case 'story':
      await handleStory(action, rest, deps);
      return;
    case 'comic':
      await handleComic(action, rest, deps);
      return;
    case 'review':
      await handleReview(action, rest, deps);
      return;
    case 'ops':
      handleOps(action, rest);
      return;
    default:
      throw new Error(`未知命令分组：${group}\n\n${ROOT_HELP}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLookmeCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
