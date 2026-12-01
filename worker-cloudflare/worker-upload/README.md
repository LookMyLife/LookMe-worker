# LookMe 图片上传 Worker

`POST /photos` 将 JPEG 字节写入私有 R2 `PHOTOS`，元数据写入 D1 `DB`。每个用户使用独立随机 Bearer Token；D1 仅保存 SHA-256 哈希，不保存明文。任务生成、下载、CORS、速率限制和孤儿对象清理尚未实现。

## 独立图片转文字消费者

`../worker-image2txt/` 是仅 Queue 触发的独立 Worker，与上传共用 D1/R2 和本目录的版本化迁移。新增 `0003_photo_analyses.sql` 不改变上传 API 或原始照片元数据；自动分析通过同事务Outbox和Wrangler配置的Queue生产者接入，Cron补投仅处理已有Outbox，不回填历史照片。完整配置入口见 [自动分析管道](../PIPELINE.md)。消费者的状态机、本地 mock 测试及远端操作边界见 [图片转文字 README](../worker-image2txt/README.md)。

## 本地运行

需要与锁定 Wrangler 兼容的 Node.js/npm。

```bash
npm ci
npm run db:migrate:local
npm run typecheck
npm test
npm run build
```

无需 `.dev.vars` 或共享 `UPLOAD_TOKEN`。应用 `0002_user_tokens.sql` 与 `0007_user_usernames.sql` 后创建本地用户，并为其签发凭据。使用你选择的仓库外目录；父目录必须归当前用户且不能允许组/其他用户写入（不再强制必须 0700），将命令返回的用户名或 user_id 填入下一条命令。

```bash
mkdir -m 700 "$HOME/.lookme-credentials"
npm run users -- create-user --local --username USERNAME
npm run users -- issue-token --local --user USERNAME --out "$HOME/.lookme-credentials/local-user.token"
npm run dev
```

目录已存在时先检查权限，不盲目覆盖。Token 文件必须尚不存在，文件权限为 0600；工具不会打印明文。父目录可按用户路径指定，但不可由组/其他用户写入。用户从受限文件读取凭据并安全分发给该用户，不能把文件提交、粘贴到聊天或记录日志。

## 多用户鉴权

- 用户：`users.user_id` 是服务端生成的不透明 UUID 主键；`users.username` 是新增的人类可记唯一用户名（1–64 位字母、数字、下划线或短横线，唯一性不区分大小写），与 user_id 1:1。历史从 photos/comic_jobs 补建的用户 username 为 NULL，可用 `rename-user` 补记。`status` 为 `active` / `disabled`。
- 凭据：32 字节加密随机数，格式 `lm_` 加 64 个十六进制字符；一个用户可有多个 Token。
- `user_tokens` 保存 token_id、user_id、token_hash、创建/过期/撤销时间。默认有效期 90 天；签发时 `--days 1–365`。
- 每次请求从哈希查询有效凭据及 active 用户；未知、撤销、过期或用户停用统一返回 `401`，不泄露具体原因。认证发生在读取上传正文之前；停用/撤销作用于后续鉴权，不保证取消已经通过鉴权的在途上传。
- owner 只来自认证结果。不同用户可使用同一个 client_photo_id，各自生成独立记录和 R2 对象。客户端提交 owner_id 等未知字段会被拒绝。
- 没有公开注册或用户管理 API；登录接口只为管理员预建且已设置密码的账号签发设备 Token。管理 CLI 使用开发机/CI 的 Cloudflare 管理身份，不向用户提供该身份。
- 用户表/凭据表缺失或 D1 不可用时返回 `503`，不回退到旧共享 Token。旧 `UPLOAD_TOKEN` / `UPLOAD_OWNER_ID` 不再使用，也不自动转成新凭据。

管理命令必须显式指定 `--local` 或 `--remote`；远端固定为配置的 `dev` 环境。`--user` 统一接受用户名或 user_id：

```bash
npm run users -- create-user --local --username USERNAME
npm run users -- list-users --local
npm run users -- show-user --local --user USERNAME
npm run users -- rename-user --local --user USERNAME --username NEW_NAME
npm run users -- delete-user --local --user USERNAME
npm run users -- issue-token --local --user USERNAME --days 30 --out /受限目录/new.token
npm run users -- revoke-token --local --token-id TOKEN_ID
npm run users -- disable-user --local --user USERNAME
npm run users -- enable-user --local --user USERNAME
```

轮换时先签发同用户的新 Token、验证后撤销旧 token_id，不更改照片归属。停用用户会阻止该用户所有 Token；重新启用后未撤销且未过期的 Token 恢复有效。撤销没有恢复命令。删除用户仅在该用户无任何关联 Token、照片、任务、故事或漫画记录时才会执行，避免留下孤儿数据。

CLI 校验管理标识，仅写 Token 哈希；本地使用受限临时 SQL 文件，远端使用 --command 获取实际查询结果，不传递 Token 明文。签发先保存明文再注册哈希；若 D1 失败，文件保留且报告未确认成功，不盲目重试。管理员应先检查目标数据库：网络错误不证明远端没有写成功。

## App 账号密码与设备会话 / App passwords and device sessions

应用 `0008_password_sessions.sql` 后，管理员给现有用户名设置密码；不会改变 `user_id`、照片、故事或漫画归属。先用安全编辑器在仓库外受限目录准备一个当前用户所有的 0600 文件，内容为 12–128 字符密码（允许末尾单个换行）；不要把密码放在命令行、日志或仓库中。

After applying `0008_password_sessions.sql`, an administrator sets a password for an existing username without changing its `user_id` or data ownership. Prepare an owned 0600 file in a restricted directory outside the repository using a secure editor. It must contain a 12–128-character password (one trailing newline is allowed). Never place the password in arguments, logs or the repository.

```bash
npm run users -- set-password --local --user USERNAME --password-file /受限目录/account.password
npm run users -- set-password --local --user USERNAME --password-file /受限目录/account.password --keep-device-sessions
```

默认重置密码会撤销该账号全部 App 设备会话；只有用户明确要求保留时才使用 `--keep-device-sessions`，它仅适用于 `set-password`，会保留所有现有 Token。每次设置都显式写入本次撤销策略，后续不带该选项的重置仍恢复默认撤销行为。保留会话不代表旧密码仍可登录；新登录只接受新密码，并继续执行原有同安装 Token 轮换。

A password reset revokes all App device sessions by default. Use `--keep-device-sessions` only when retaining existing sessions is explicitly requested; it is accepted only by `set-password` and preserves all existing tokens. Every password operation explicitly writes its own revocation policy, so a later reset without the flag still revokes device sessions. Retaining sessions does not keep the old password valid for login; new logins accept only the new password and retain the existing per-installation token rotation behavior.

| 接口 / Endpoint | 请求 / Request | 成功 / Success |
| --- | --- | --- |
| `POST /auth/login` | JSON `{username,password,device_id}`，`device_id` 为随机安装 UUID / random installation UUID | `200 {user_id,username,token,token_id,expires_at}` |
| `GET /auth/session` | `Authorization: Bearer lm_...` | `200 {user_id,username,token_id,expires_at}` |
| `POST /auth/logout` | `Authorization: Bearer lm_...` | `204` |

`expires_at` 为 UTC ISO 8601，有效期 90 天。同账号不同设备 Token 都映射原 `user_id`，数据统一；同一安装 UUID 再登录会原子撤销旧 Token，退出只撤销当前 Token。UUID 只是安装标记，不是硬件证明。旧管理员 `issue-token` 凭据没有设备标记，继续兼容。重置密码默认在数据库触发器内原子撤销全部设备会话（显式 `--keep-device-sessions` 除外），但不撤销这些管理员凭据。停用账号阻止所有凭据。App 密码不持久化，Token 应放入 Keychain / Keystore；过期或撤销后重新登录，不提供自动刷新或注册。

`expires_at` is UTC ISO 8601; tokens last 90 days. All device tokens map to the existing account `user_id` and share its data. Logging in again with the same installation UUID atomically rotates that installation's token; logout revokes only the presented token. UUIDs label installations and do not attest hardware. Legacy administrator-issued tokens without a device label remain compatible. A password update atomically revokes all device sessions through a database trigger by default (unless `--keep-device-sessions` is explicitly supplied), but preserves those administrator credentials. Disabling an account blocks all credentials. Apps must not persist passwords; store tokens in Keychain / Keystore and log in again when expired or revoked. Registration and automatic refresh are not provided.

登录 JSON 上限 16 KiB；未知用户、错误密码或停用账号统一 `401 invalid_credentials`；无效会话 `401 unauthorized`。每 15 分钟限制同一账号名 10 次尝试、同一来源 IP 60 次尝试（包括成功登录），超限 `429 rate_limited`，计数由 D1 原子更新，IP 仅保存哈希。未知账号执行同等 KDF 校验；数据库不可用时停止并返回 `503 storage_unavailable`。限流是防暴力尝试，不是账户存在性保证；来源 IP 取 Cloudflare 注入的 `CF-Connecting-IP`。

Login JSON is limited to 16 KiB. Unknown accounts, wrong passwords and disabled accounts share `401 invalid_credentials`; invalid sessions receive `401 unauthorized`. Atomic D1 counters allow 10 attempts per account name and 60 per source IP per 15 minutes, including successful logins; excess attempts return `429 rate_limited`. Only the IP hash is stored. Unknown accounts perform the same KDF verification. Database failure fails closed with `503 storage_unavailable`. Rate limiting mitigates guessing; it does not guarantee account non-enumerability. Source IP comes from Cloudflare's injected `CF-Connecting-IP`.

密码使用随机 16 字节盐、版本化 PBKDF2-SHA256（100,000 次）和 32 字节派生值，不保存明文。100,000 次是 Workers 原生 WebCrypto 支持的迭代上限，并非生产密码安全基准；当前仅用于受控分发测试，正式上线需评估专用身份服务或更强 KDF，以及套餐 CPU 预算。本地测试通过不代表远端预算或部署已验证。新增迁移、部署和远端设置密码仍须分别授权。

Passwords use a random 16-byte salt, versioned PBKDF2-SHA256 (100,000 iterations) and a 32-byte derived value, never plaintext. The iteration count is the Workers native WebCrypto ceiling, not a production password-security benchmark. This is for controlled distribution testing; production requires reviewing a dedicated identity service or stronger KDF and the plan's CPU budget. Local passing tests do not verify remote budget or deployment. Migration, deployment and remote password administration each require authorization.

## 请求与响应

使用 `multipart/form-data`：

| 字段 | 限制 |
| --- | --- |
| `file` | 恰好一张 JPEG，非空、≤ 2 MiB，每条边 ≤ 2048 px，真实解码校验 |
| `client_photo_id` | 稳定 UUID；重试相同照片时复用 |
| `source` | `cli`、`apple_app`、`device` |
| `captured_at` | 可选 RFC 3339，最多毫秒精度；含时区偏移时按该偏移解释，不含时区偏移时默认东八区北京时间 |
| `captured_at_source` | 与拍摄时间成对；`exif`、`apple_photos`、`device`、`manual` |

请求总量上限 3 MiB，限制实际流式读取量。拒绝未知/重复字段。上传副本应事先旋转、转 sRGB 并移除 GPS；服务端验证但不重编码或清除 EXIF。

可用下列 Python 标准库示例发送请求，Token 从受限文件读取，不进入命令参数。将 USER_ID 替换为用户 ID，并保持同次重试的 JPEG、UUID 和元数据一致：

```python
from pathlib import Path
from urllib.request import Request, urlopen
import uuid

token = (Path.home() / '.lookme-credentials/local-user.token').read_text().strip()
boundary = uuid.uuid4().hex
client_id = str(uuid.uuid4())  # 重试时复用，不要重新生成。
parts = []
for name, value in [('client_photo_id', client_id), ('source', 'cli')]:
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'.encode() + Path('test.jpg').read_bytes() + b'\r\n')
parts.append(f'--{boundary}--\r\n'.encode())
request = Request('http://localhost:8787/photos', data=b''.join(parts), headers={
    'Authorization': f'Bearer {token}', 'Content-Type': f'multipart/form-data; boundary={boundary}'})
with urlopen(request) as response:
    print(response.status, response.read().decode())
```

首次 `201`：`{"photo_id":"服务端UUID","uploaded_at":"UTC时间"}`，可选 UTC `captured_at`，不返回对象键。相同 UUID/字节/元数据重传 `200`，不同内容/关键元数据 `409`。身份 `401`，字段 `400`，超限 `413`，格式 `415`，存储不可用 `503`。未知路径 `404`，`/photos` 非 POST 方法 `405`。

先写 R2 再插入 D1；并发通过唯一键收敛。失败可能留下未引用对象，不自动删除，不承诺 D1/R2 跨服务事务。

## 部署与历史数据

完整流程见 [部署 Skill](../../../skills/deploy_worker/SKILL.md)。应用新版代码前必须迁移 `0002_user_tokens.sql` 与 `0007_user_usernames.sql`。`0002` 保留照片/任务的已有 owner，补建对应用户，但不会自动给他们签发 Token，也不重建业务表；`0007` 为这些历史用户补可空 username 列，需用 `rename-user` 手动命名。现有 photos/comic_jobs 的 owner 字段暂未增加 users 外键，避免破坏性重建；新上传只接受认证得到的已有用户。

用户授权远端操作后：

```bash
npx wrangler d1 migrations list lookme-dev --env dev --remote
npx wrangler d1 migrations apply lookme-dev --env dev --remote
npm run users -- create-user --remote --username USERNAME
npm run users -- issue-token --remote --user USERNAME --out /受限目录/dev-user.token
npm run deploy:dev
```

不要在未授权时执行以上远端命令。用户凭据不再通过 Worker Secret 注入；若远端仍有旧 UPLOAD_TOKEN，代码会忽略它，撤销/删除另行确认。不同环境独立签发 Token；换账号不复制凭据表或秘密。

`npm run build` 仅打包，不部署。纯 JS JPEG 解码可能触及套餐 CPU 上限，本地通过不保证所有大图在免费套餐可用；不自动升级套餐。

## 客户端对接与批量上传

完整 API 契约及 C/C++、JavaScript、Python、curl 实际示例见 [USAGE.md](USAGE.md)。单张协议测试执行 `npm run test:clients`；C++ 八并发、连接复用及恢复测试执行 `npm run test:batch`，均使用本地 mock，不上传远端。

`upload_batch_cpp` 首次只需 Token 文件及 JPEG 列表，自动创建受限状态并输出 STATE_FILE；失败后使用 `--state` 指定原文件恢复，跳过成功照片并保留 UUID。用法、CMake 构建和状态限制见 [BATCH.md](test/clients/BATCH.md)。C、C++、JavaScript、Python和curl均有独立批量实现；统一最多8并发和原UUID恢复，Worker仍为每请求一张照片。所有原生批量协议测试执行 `npm run test:batch:all`。

开发环境已配置 `api.fudaixuexue.eu.cc` 自定义域；单张客户端仍可覆盖 Base URL，批量客户端默认使用该域。更换账号/域名时以当前 Wrangler 配置及部署返回值为准。部署 Skill 会先确认是否使用自定义域，不自动覆盖主站或删除已有域名。

## 自动分析配置

配置、版本锁、定时补投及固定部署入口见 [PIPELINE.md](../PIPELINE.md)。新增0004迁移后，PHOTO_ANALYSIS_ENABLED=true的新上传会在同一D1事务写入照片和Outbox；Queue暂时失败不改变已经成功的上传响应。旧照片重传不会创建新分析任务。

```bash
npm run config:check
npm run pipeline:plan
npm run pipeline:deploy:dev -- --confirm-dev
```

所有Cloudflare配置修改均在Wrangler文件中完成。上述发布脚本不会补投历史照片或额外执行真实AI测试。
