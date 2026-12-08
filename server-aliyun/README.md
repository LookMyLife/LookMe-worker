# LookMe Aliyun VPS Server (`server-aliyun`)

将 `worker-cloudflare/` 中的 5 个业务 Worker（`worker-upload`、`worker-image2txt`、`worker-story`、`worker-comic`、`worker-debug`）通过薄适配层合并托管到单台阿里云大陆 VPS，实现：

- **D1 → VPS 本地 SQLite**（Node 内置 `node:sqlite` + WAL 模式，进程内零延迟读写，可选 Litestream 实时增量备份到 OSS）
- **R2 → 阿里云 OSS**（`ali-oss` 走同地域内网 Endpoint 免流量费；支持单 Bucket `photos/` + `comics/` 前缀复用 40G 存储包）
- **Queue + Cron → 进程内有界并发队列 + 定时 Outbox 巡检**（复用 `worker-image2txt` 消费逻辑，无需 Redis/MQ）
- **Cloudflare `IMAGES` → 本地 `sharp`**（供 `worker-comic` 参考图缩放）
- **Cloudflare `AI` → `RemoteAiAdapter`**（继续调用 Cloudflare Workers AI 模型，支持薄网关 Worker 或 REST API，预留 `AI_PROXY_URL` 应对大陆跨境网络抖动）

---

## 1. 本地开发与离线测试

```bash
npm --prefix server-aliyun install
npm --prefix server-aliyun run typecheck
npm --prefix server-aliyun run build
npm --prefix server-aliyun test
```

---

## 2. 从 Cloudflare 迁移数据

### 2.1 导出 D1 并导入本地 SQLite

1. 从 `worker-cloudflare/worker-upload/` 导出远端 D1：
   ```bash
   npx wrangler d1 export lookme-dev --env dev --remote --output=d1-backup.sql
   ```
2. 把 `d1-backup.sql` 传到阿里云 VPS，导入到 `server-aliyun/data/lookme.db`：
   ```bash
   node server-aliyun/scripts/import-d1.mjs d1-backup.sql server-aliyun/data/lookme.db
   ```
3. 如果是全新空库启动，直接执行迁移脚本即可（自动按顺序应用 `worker-cloudflare/worker-upload/migrations/*.sql`）：
   ```bash
   SQLITE_DB_PATH=./server-aliyun/data/lookme.db npm --prefix server-aliyun run migrate
   ```

### 2.2 同步 R2 到阿里云 OSS

在阿里云 VPS 安装 `rclone`，配置 `r2` 和 `oss`（推荐同地域内网 Endpoint）两个远端后执行：

```bash
# 先 dry-run 预览
OSS_BUCKET=your-oss-bucket ./server-aliyun/scripts/sync-r2-to-oss.sh --dry-run

# 确认无误后执行同步
OSS_BUCKET=your-oss-bucket ./server-aliyun/scripts/sync-r2-to-oss.sh
```

---

## 3. 阿里云大陆 VPS 部署

### 模式 A：备案前「公网 IP + 端口」联调（默认）

1. 在阿里云控制台安全组放行 TCP `8787` 端口（建议联调阶段仅放行你自己的出口 IP，避免明文 HTTP 暴露给公网扫描）。
2. 复制环境变量模板并填写真实 OSS / Cloudflare AI 凭据（`HOST_*` 全部留空即可走路径分发）：
   ```bash
   cd server-aliyun
   cp .env.example .env
   chmod 600 .env
   ```
3. 启动服务：
   ```bash
   docker compose up -d --build
   ```
   如需同时开启 **Litestream 实时备份 SQLite 到 OSS**：
   ```bash
   docker compose --profile backup up -d --build
   ```
4. 健康检查：
   ```bash
   curl -fsS http://<你的VPS公网IP>:8787/healthz
   ```

> **提示**：纯 IP + HTTP 仅建议用于开发联调（不加密且无法用于正式上架）。App 端本地 Debug 联调需确保允许 HTTP 明文访问（iOS ATS / Android `usesCleartextTraffic`）。

### 模式 B：域名完成 ICP 备案后切 HTTPS（Caddy 自动证书）

1. 在阿里云完成域名 ICP 备案并解析到 VPS 公网 IP，安全组放行 `80` / `443` 端口。
2. 修改 `.env`：设置 `LISTEN_ADDR=127.0.0.1:8787` 和 `SITE_ADDRESSES=api.your-icp-domain.com`。
3. 启用 Caddy：
   ```bash
   docker compose --profile tls --profile backup up -d --build
   ```
4. 健康检查：
   ```bash
   curl -fsS https://api.your-icp-domain.com/healthz
   ```

### 更新发布与数据库迁移注意点

- **容器启动不会自动执行迁移**：`Dockerfile` 直接运行 `node dist/server.mjs`，刻意将代码发布与数据库 schema 变更分开确认。
- **何时需要执行 `migrate.mjs`**：仅当 `worker-cloudflare/worker-upload/migrations/` 新增了 SQL 迁移文件（如 `0010_*.sql`、`0011_*.sql`）时，在 `docker compose -f server-aliyun/docker-compose.yml up -d --build` 后执行一次：
  ```bash
  docker compose -f server-aliyun/docker-compose.yml exec lookme-api node scripts/migrate.mjs
  ```
- **幂等安全**：`migrate.mjs` 会比对 `_lookme_migrations` 与 `d1_migrations` 表自动跳过已应用的迁移，没有新迁移时仅输出 `done (0 newly applied)`；普通业务代码更新无需执行，顺手执行也无副作用。

---

## 4. 路由模式与直连 OSS 演进说明

- **漫画读取 OSS 签名 URL 直连**（默认开启，`OSS_SIGNED_URL_ENABLED=true`）：
  - App 携带 LookMe Bearer Token 请求 `GET /daily` 时，VPS 校验用户归属后为每条漫画附加短期有效的阿里云 OSS 公网 HTTPS 签名 URL（`comic.image_url`，默认 300 秒过期）；
  - App 直连 OSS 下载图片，彻底卸载 VPS 带宽与内存峰值，OSS Bucket 保持完全私有读写；签名过期时自动回退 `GET /comics/:id/image`。
- **高并发照片非阻塞直传 OSS**（新增两步接口，同时保留原有 `POST /photos` 兼容）：
  1. `POST /photos/presign`：Bearer 鉴权后校验元数据与幂等记录，返回 300 秒有效的 OSS 预签名 `PUT` URL（客户端直传 JPEG 到 OSS，不占 VPS 带宽）；
  2. `POST /photos/commit`：VPS 通过同地域内网读取对象，在 **`sharp` 原生 C++ 线程池中异步校验/解码 JPEG**（不阻塞 Node 主事件循环，替代同步 `jpeg-js`），校验通过后原子写入 `photos` + `photo_analysis_dispatch` Outbox 并触发自动分析。
- **单域名 / IP 模式**（默认）：`HOST_UPLOAD` 等留空，所有接口直接挂在同一地址下：
  - `/photos`、`/photos/presign`、`/photos/commit`、`/auth/*` → 上传与认证
  - `/stories` → `worker-story`
  - `/comics`、`/comics/:id`、`/comics/:id/image`、`/daily` → `worker-comic`（`/daily` 自动注入 OSS 签名 `image_url`）
  - `/healthz` → 健康检查
- **多子域名模式**（兼容原有 Cloudflare 域名拆分）：设置 `HOST_UPLOAD`、`HOST_STORY`、`HOST_COMIC`、`HOST_DEBUG` 后按 `Host` 头分发。

---

## 5. 统一运维与 API 操作工具（`scripts/lookme.mjs`）

所有日常运维、账号/Token 管理以及故事/漫画/每日回顾生成已统一收口至 **`scripts/lookme.mjs`**（完整参数与用法手册见 [LOOKME_CLI.md](LOOKME_CLI.md)，支持 `--help` 与各分组 `--help`；原 `users.mjs` / `backfill.mjs` / `daily-review.mjs` / `ops.mjs` 仍保留兼容）。

在容器内执行前缀：`docker compose -f server-aliyun/docker-compose.yml exec lookme-api node scripts/lookme.mjs ...`
在宿主机执行前缀：`npm --prefix server-aliyun run lookme -- ...`（可附 `--db server-aliyun/data/lookme.db`）

### 5.1 用户增删改查与 Token 管理（`user` / `token`）

```bash
# 查看详细帮助
node scripts/lookme.mjs user --help
node scripts/lookme.mjs token --help

# 用户 CRUD 与密码
node scripts/lookme.mjs user list
node scripts/lookme.mjs user show --user alice
node scripts/lookme.mjs user create --username alice
node scripts/lookme.mjs user rename --user alice --username alice_new
node scripts/lookme.mjs user set-password --user alice --password-file /root/secrets/alice.pass
node scripts/lookme.mjs user disable --user alice
node scripts/lookme.mjs user enable --user alice
node scripts/lookme.mjs user delete --user alice

# 管理员/CLI Token（device_id 为 NULL，独立于 App 会话与硬件设备）
mkdir -p -m 700 /root/lookme-tokens
node scripts/lookme.mjs token issue --user alice --out /root/lookme-tokens/alice.token --days 90
node scripts/lookme.mjs token list --user alice
node scripts/lookme.mjs token revoke --token-id <TOKEN_ID>
node scripts/lookme.mjs token revoke-all --user alice [--include-device]
```

### 5.2 Story / Comic / Daily Review 统一生成（`story` / `comic` / `review`）

支持 **`--user <用户名>` 本地直连**（免签发 Token、免 SSH 隧道，自动复用 Worker 真实鉴权与落库逻辑，无残留 Token）和 **`--base-url + --token-file` 远程 HTTP** 两种模式；本地模式下省略 `--confirm-model-call` 时为只读预览：

```bash
# 查看详细帮助
node scripts/lookme.mjs story --help
node scripts/lookme.mjs comic --help
node scripts/lookme.mjs review --help

# Story：预览 -> 生成 -> 查看 story_id 与漫画状态
node scripts/lookme.mjs story generate --user alice --date 2026-12-07
node scripts/lookme.mjs story generate --user alice --date 2026-12-07 --confirm-model-call
node scripts/lookme.mjs story list --user alice --date 2026-12-07

# Comic：按日期批量为缺失漫画的故事生成，或按 --story-id 单条生成/下载
node scripts/lookme.mjs comic generate --user alice --date 2026-12-07 --confirm-model-call
node scripts/lookme.mjs comic generate --user alice --story-id <STORY_UUID> --confirm-model-call
node scripts/lookme.mjs comic download --user alice --run-id <RUN_UUID> --out /tmp/comic.png

# 每日回顾小票（Cloudflare Workers AI，默认 @cf/qwen/qwen3.8-27b）
node scripts/lookme.mjs review generate --user alice --date 2026-12-07 --confirm-model-call
node scripts/lookme.mjs review list --user alice
```

### 5.3 状态巡检与历史照片分析补跑（`ops`）

```bash
node scripts/lookme.mjs ops status
node scripts/lookme.mjs ops backfill --user alice --version v3 --max-photos 20 [--confirm-model-call]
```
