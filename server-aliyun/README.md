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

---

## 4. 路由模式说明

- **单域名模式**（默认，适合只备案一个域名）：`HOST_UPLOAD` 等留空，所有接口直接挂在同一域名下：
  - `/photos`、`/auth/*` → `worker-upload`
  - `/stories` → `worker-story`
  - `/comics`、`/comics/:id`、`/comics/:id/image`、`/daily` → `worker-comic`
  - `/healthz` → 健康检查
- **多子域名模式**（兼容原有 Cloudflare 域名拆分）：设置 `HOST_UPLOAD`、`HOST_STORY`、`HOST_COMIC`、`HOST_DEBUG` 后按 `Host` 头分发。
