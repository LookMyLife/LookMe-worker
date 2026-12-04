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

## 5. 阿里云 VPS 运维与管理脚本

以下脚本直接操作 VPS 本地 SQLite（不依赖 Wrangler/Cloudflare D1），既可在宿主机（Node >= 22.13）直接执行，也可在容器内通过 `docker compose exec lookme-api node scripts/...` 执行：

### 5.1 用户、密码与 Token 管理（替代 `worker-upload` 的 `npm run users`）

```bash
# 查看用户列表
npm --prefix server-aliyun run users -- list-users --db server-aliyun/data/lookme.db

# 创建用户 & 设置密码（密码文件须在仓库外且权限 0600，12-128 字符）
npm --prefix server-aliyun run users -- create-user --username alice --db server-aliyun/data/lookme.db
npm --prefix server-aliyun run users -- set-password --user alice --password-file /tmp/alice.pass --db server-aliyun/data/lookme.db

# 签发 / 查看 / 撤销管理员 Token
npm --prefix server-aliyun run users -- issue-token --user alice --out /tmp/alice.token --days 90 --db server-aliyun/data/lookme.db
npm --prefix server-aliyun run users -- list-tokens --user alice --db server-aliyun/data/lookme.db
npm --prefix server-aliyun run users -- revoke-token --token-id <TOKEN_ID> --db server-aliyun/data/lookme.db
```

### 5.2 历史照片补跑分析（替代 `pipeline.mjs backfill`）

```bash
# 先只读预览符合条件的照片数
npm --prefix server-aliyun run backfill -- --owner alice --version v3 --max-photos 20 --db server-aliyun/data/lookme.db

# 确认触发真实模型推理费用后再加 --confirm-model-calls 写入 Outbox
npm --prefix server-aliyun run backfill -- --owner alice --version v3 --max-photos 20 --db server-aliyun/data/lookme.db --confirm-model-calls
```

### 5.3 数据库状态巡检（只读）

```bash
npm --prefix server-aliyun run ops -- status --db server-aliyun/data/lookme.db
# 或在容器内直接执行（自动读取 /data/lookme.db）：
docker compose exec lookme-api node scripts/ops.mjs status
```

### 5.4 手动触发故事与漫画生成（复用原有 `story` / `comic` CLI）

`worker-story` 与 `worker-comic` 的 CLI 本质为纯 HTTP 客户端，但要求 `--base-url` 为 HTTPS 或本地回环地址：
- **备案前**：在本机通过 SSH 隧道转发 `ssh -N -L 8787:127.0.0.1:8787 root@<VPS公网IP>`，然后传入 `--base-url http://127.0.0.1:8787` 即可直接复用原命令；
- **备案后**：直接传入 `--base-url https://你的备案域名`。
