# `lookme.mjs` 统一运维与 API 操作手册

`server-aliyun/scripts/lookme.mjs` 是 LookMe 阿里云 VPS 统一命令行入口，将用户管理、Token 签发/注销、故事（Story）生成、漫画（Comic）生成、每日回顾（Daily Review）生成与运维巡检收口至单一命令，所有分组均支持 `--help` 查看完整参数与约束。

---

## 1. 执行方式

- **Docker 容器内（推荐，自动读取 `/data/lookme.db` 与容器 `.env`）**：
  ```bash
  docker compose -f server-aliyun/docker-compose.yml exec lookme-api node scripts/lookme.mjs <分组> <子命令> [选项]
  ```
- **宿主机 / 本地执行**：
  ```bash
  npm --prefix server-aliyun run lookme -- <分组> <子命令> [选项]
  ```
  > 宿主机可传 `--db server-aliyun/data/lookme.db` 指定 SQLite 文件路径（默认依次读取 `SQLITE_DB_PATH` → `/data/lookme.db` → `server-aliyun/data/lookme.db`）。

- **查看帮助**：
  ```bash
  node scripts/lookme.mjs --help
  node scripts/lookme.mjs user --help
  node scripts/lookme.mjs token --help
  node scripts/lookme.mjs story --help
  node scripts/lookme.mjs comic --help
  node scripts/lookme.mjs review --help
  node scripts/lookme.mjs ops --help
  ```

---

## 2. 用户增删改查（`user`）

| 命令 | 说明 |
| --- | --- |
| `user list` | 列出全部用户、状态及有效 Token 数 |
| `user show --user <用户名或ID>` | 查看用户详情（含照片数、故事数、有效 Token 数） |
| `user create --username <用户名>` | 创建用户（1–64 位字母/数字/`_`/`-`） |
| `user rename --user <旧标识> --username <新用户名>` | 修改用户名 |
| `user set-password --user <标识> --password-file <文件> [--keep-device-sessions]` | 设置/重置密码（仓库外 `0600` 文件，12–128 字符；默认撤销已有设备会话，管理员 Token 保持有效） |
| `user enable --user <标识>` | 启用用户 |
| `user disable --user <标识>` | 停用用户 |
| `user delete --user <标识>` | 删除无关联数据的空用户 |

```bash
node scripts/lookme.mjs user list
node scripts/lookme.mjs user create --username alice
node scripts/lookme.mjs user set-password --user alice --password-file /root/secrets/alice.pass
node scripts/lookme.mjs user show --user alice
```

---

## 3. Token 签发、查看与注销（`token`）

通过 `token issue` 签发的管理员/CLI Token 的 `device_id` 为 `NULL`，**不绑定任何手机 App 会话或硬件设备**，改密码也不会撤销它，可直接用于调用 `/stories`、`/comics`、`/daily`、`/photos` 等全部鉴权接口。

| 命令 | 说明 |
| --- | --- |
| `token issue --user <标识> --out <输出路径> [--days 90]` | 签发新 Token（1–365 天；明文仅写入 `0600` 文件，终端只输出 `token_id`） |
| `token list --user <标识>` | 查看该用户全部 Token 及状态（有效/已过期/已撤销） |
| `token revoke --token-id <TOKEN_ID>` | 注销单个指定 Token |
| `token revoke-all --user <标识> [--include-device]` | 批量注销管理员/CLI Token（加 `--include-device` 连同设备会话一并注销） |

> **安全约束**：`--out` 必须是仓库外尚不存在的文件，且父目录须已存在、归当前用户所有、权限为 `0700`。

```bash
mkdir -p -m 700 /root/lookme-tokens
node scripts/lookme.mjs token issue --user alice --out /root/lookme-tokens/alice.token --days 90
node scripts/lookme.mjs token list --user alice
node scripts/lookme.mjs token revoke --token-id <TOKEN_ID>
```

---

## 4. 故事生成与查询（`story`）

支持两种执行模式：
- **本地直连模式（推荐）**：传 `--user <用户名或ID>`，免 Token 文件、免 SSH 隧道；脚本自动签发临时内部 Token 并在结束后立即删除，100% 复用 `worker-story` 校验与落库逻辑。
- **远程 HTTP 模式**：传 `--base-url <URL> --token-file <0600文件>`（明文 HTTP 仅限 `127.0.0.1` / `localhost`）。

| 命令 | 说明 |
| --- | --- |
| `story models` | 列出已支持的 Cloudflare Workers AI 故事模型及默认版本 |
| `story list --user <标识> [--date YYYY-MM-DD] [--limit 30]` | 列出已生成故事的 `date`、`story_id`、漫画状态与标题 |
| `story generate --user <标识> --date YYYY-MM-DD [--model MODEL] [--out FILE] [--confirm-model-call]` | 不带 `--confirm-model-call` 时仅只读预览当天照片及分析就绪数；带上后正式调用模型生成 |

```bash
# 先只读预览当天照片是否分析就绪
node scripts/lookme.mjs story generate --user alice --date 2026-12-07

# 正式生成当天故事
node scripts/lookme.mjs story generate --user alice --date 2026-12-07 --confirm-model-call

# 查看故事 story_id 及是否已有漫画
node scripts/lookme.mjs story list --user alice --date 2026-12-07
```

---

## 5. 漫画生成、批量生成、查询与下载（`comic`）

同样支持 `--user` 本地直连与 `--base-url + --token-file` 远程 HTTP 两种模式；本地模式下支持按 `--date` 一键批量为当天缺漫画的故事补画。

| 命令 | 说明 |
| --- | --- |
| `comic models` | 列出支持的生图模型与默认模型 |
| `comic generate --user <标识> --date YYYY-MM-DD [--model MODEL] [--force] [--confirm-model-call]` | 批量为该日期尚无成功漫画的故事生成漫画（加 `--force` 重画已有漫画的故事；不带 `--confirm-model-call` 为只读预览） |
| `comic generate --user <标识> --story-id <UUID> [--model MODEL] [--prompt TEXT] [--photo-id UUID ...] [--run-id UUID] [--confirm-model-call]` | 为单条故事生成漫画 |
| `comic list --user <标识> --story-id <UUID>` | 查看某故事的历史漫画记录 |
| `comic status --user <标识> --run-id <UUID>` | 查询单次生图任务状态 |
| `comic download --user <标识> --run-id <UUID> --out <绝对路径.png>` | 下载生成的漫画图片到本地（`0600` 权限，不覆盖已有文件） |

```bash
# 预览某天缺漫画的故事列表
node scripts/lookme.mjs comic generate --user alice --date 2026-12-07

# 一键批量生成当天缺失的漫画
node scripts/lookme.mjs comic generate --user alice --date 2026-12-07 --confirm-model-call

# 单条故事重新生成并下载
node scripts/lookme.mjs comic generate --user alice --story-id <STORY_UUID> --confirm-model-call
node scripts/lookme.mjs comic download --user alice --run-id <RUN_UUID> --out /tmp/comic.png
```

---

## 6. 每日回顾小票（`review`）

聚合用户当日（北京时间 `YYYY-MM-DD`）已完成分析的照片、故事摘要与 AI 对话记录，通过 Cloudflare Workers AI（默认 `@cf/qwen/qwen3.8-27b`）生成结构化小票并写入 `daily_reviews`。

| 命令 | 说明 |
| --- | --- |
| `review list --user <标识> [--limit 20]` | 列出该用户已生成的每日回顾记录 |
| `review generate --user <标识> [--date YYYY-MM-DD] [--model MODEL] [--force] [--confirm-model-call]` | 默认只读预览当天聚合到的照片/故事/对话条数；加 `--confirm-model-call` 调用模型落库，`--force` 覆盖已有记录 |

```bash
node scripts/lookme.mjs review generate --user alice --date 2026-12-07
node scripts/lookme.mjs review generate --user alice --date 2026-12-07 --confirm-model-call
node scripts/lookme.mjs review list --user alice
```

---

## 7. 状态巡检与历史照片分析补跑（`ops`）

| 命令 | 说明 |
| --- | --- |
| `ops status` | 只读输出 SQLite 外键状态、用户/Token/照片/分析/故事/漫画/每日回顾统计 |
| `ops backfill --user <标识> [--version v3] [--max-photos 20] [--confirm-model-call]` | 补跑该用户尚未分析的历史照片（默认只读预览，加 `--confirm-model-call` 写入 Outbox） |

```bash
node scripts/lookme.mjs ops status
node scripts/lookme.mjs ops backfill --user alice --version v3 --max-photos 20 --confirm-model-call
```
