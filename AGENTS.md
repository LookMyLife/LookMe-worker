# AI 会话协作规则

## 代码与文档同步

- 每次代码修改都必须同步更新 `AGENTS.md` 以及受影响的现有文档，让其他 AI 会话无需依赖本次聊天也能理解项目现状。记录变更后的行为、契约、配置、验证入口及相关限制。
- 明确区分已实现、本地已验证、已部署和待完成事项。没有实际证据不得声称部署或验证成功，不记录凭据或用户私有数据。
- 更新相关章节，不追加流水账，不重复抄写实现细节。契约保留单一权威入口，其他文档引用它；任务结束前将代码与文档一起核对。
- 跨仓库修改时同步维护受影响仓库的文档，不把后端协议变化只记录在 App 仓库，反之亦然。

## 项目入口与授权边界

- 架构、开发命令、Cloudflare 配置和远端授权规则见 `CLAUDE.md`；开始工作前同时读取该文件。
- 登录、设备 Token、密码管理和保留会话选项见 `worker-cloudflare/worker-upload/README.md`。`user_id` 是账号数据归属，设备 Token 不创建新的业务身份。
- 设备专用云端 Token（方案 B）：`POST /devices/token` 为本账号 active 设备签发 `lm_` Token（哈希落库 user_tokens，带 device_id 标记，默认 90 天；签发前自动撤销该设备旧 Token；改密码默认撤销全部设备会话）。App 在配对成功后经 PAIR_CTRL `provision_token` 下发；设备在主 App 被强杀后用它直连 VPS（对话/上传/同步），未配对设备或他人账号签发返回 404。回归见 `worker-upload/test/devices.test.ts`。
- 设备换账号重绑：`POST /devices/pair` 带 `device_reset: true`（App 依据 DEVICE_INFO `paired=false` 即设备端已断开重置）时允许新账号接管 active 设备；未带该标记时他人抢绑仍返回 `409 device_already_paired`。回归见 `worker-upload/test/devices.test.ts`。
- 上线前密码安全评估见 `ATTATION.md`。当前受控测试密码方案不能直接视为生产安全基准。
- App 协作规则见对应 App 仓库的 `AGENTS.md`，登录与日常读取契约见其 `shared/contracts/daily-feed.md`。
- 阿里云大陆 VPS 统一宿主与适配层见 `server-aliyun/README.md`（合并托管 5 个业务 Worker，使用本地 SQLite 替代 D1、阿里云 OSS 替代 R2、进程内队列替代 Queue/Cron、`sharp` 替代 `IMAGES`、`RemoteAiAdapter` 继续调用 Cloudflare 模型，并提供统一运维入口 `scripts/lookme.mjs`（用法手册见 `server-aliyun/LOOKME_CLI.md`）收口 `user / token / story / comic / review / ops` 全部操作及分组 `--help`，同时兼容保留 `users.mjs`、`backfill.mjs`、`daily-review.mjs`、`ops.mjs`）；支持 `/devices` 路由及 `0010_devices_and_chat.sql`、`0011_daily_reviews.sql` 迁移。AI 对话（`/chat/*`）已弃用 Cloudflare `worker-chat`，改由 `server-aliyun/src/chat.ts` 直连阿里云百炼 DashScope OpenAI 兼容接口（默认模型 `qwen3.8-omni-flash`，通过 `DASHSCOPE_API_KEY` 配置）。`POST /chat/messages` 支持 `audio_base64`+`audio_format`（WAV 包装为 `input_audio` 消息，≤4MB，空 content 允许；音频提示词为「理解语音后作为 AI 助手回答，禁止转写复述」；`test/voice-chat.test.ts` 用「你好你好」语音回归：载荷格式、SSE 中继与持久化）。`GET /chat/sync?since=<ms>` 返回该用户增量消息（含 message_id/role/text/source/ts，供设备经主 App 双向同步；设备侧跳过 source=device 的自有消息）。对话保留策略：每用户仅保留最近 30 天消息（写入时顺带清理，每分钟每用户至多一次，同步清理空会话）。容器启动不自动跑迁移，仅新增 SQL 迁移时需显式执行 `node scripts/migrate.mjs`（脚本幂等）。
- 每日回顾（Daily Review，已实现并本地测试；远端迁移与部署待授权）：新增 `0011_daily_reviews.sql`（`daily_reviews` 表，按 `(owner_id, review_date)` 唯一支持覆盖重生成）与 `worker-cloudflare/worker-story/src/daily-review.ts`（按北京时间 `YYYY-MM-DD` 聚合当日 `photo_analyses` + `stories` + `chat_messages`，通过现有 `env.AI.run` / `RemoteAiAdapter` 调用 Cloudflare Workers AI 默认 `@cf/qwen/qwen3.8-27b` 严格 JSON Schema 输出小票结构；同时兼容 `@cf/google/gemma-4-26b-a4b-it`）。`GET /daily`（`worker-comic/src/daily.ts`）向后兼容返回可选 `reviews` 数组（无当日记录时为空，App 端严格按库展示）。`server-aliyun` 在每日北京时间 `23:55`（可通过 `DAILY_REVIEW_ENABLED` / `DAILY_REVIEW_MODEL` / `DAILY_REVIEW_HOUR_BJ` / `DAILY_REVIEW_MINUTE_BJ` 配置）自动巡检生成，并提供手动补跑脚本 `node scripts/daily-review.mjs --owner <user> --date YYYY-MM-DD [--force] [--confirm-model-calls]`（默认只读预览）。回归见 `server-aliyun/test/daily-review.test.ts`。
- 文档更新不授权部署、远端迁移、真实用户操作、模型调用、提交或推送；这些操作仍需用户明确授权。

## Pull request review gate / PR 合并前审查门槛

- Before merging a PR into `master`, check the latest head commit and wait for configured automated reviews (including Codex) and required CI checks to finish. Read the review summary, submitted reviews, and every inline comment/thread. “Completed” means the review ran; it does not mean there are no findings. A manually tested feature still goes through this check.
- Treat every finding as a hypothesis to verify against the current code. For each one, record the outcome in the PR: fix it with relevant verification, or explain with concrete evidence why it does not apply. If a valid finding must be deferred, document the follow-up and obtain explicit user approval for merging with it outstanding. Do not merge with an untriaged or actionable unresolved finding, especially a high-priority one; resolve threads only after the outcome is recorded.
- After pushing a fix or changing the PR head, check whether the prior review covers the new head. Request or wait for review again if needed, recheck all comments and checks, and merge only after the latest head meets this gate. If automated review is unavailable, perform and document an equivalent manual review before merging. For changes spanning repositories, check the affected PRs and their integration together.

- 合并 PR 到 `master` 前，核对最新 head 提交，等待已配置的自动审查（包括 Codex）和必需的 CI 检查结束。阅读审查摘要、正式评审以及每条行内评论和讨论串。“Completed”仅表示审查已运行，不代表没有发现问题；手动测试通过也不能跳过此检查。
- 将每条意见视为需要结合当前代码核实的线索，并在 PR 中逐条记录处理结果：修复并完成相关验证，或用具体证据说明不适用。若有效问题必须延期，记录后续事项，并在带问题合并前取得用户明确同意。存在尚未核实或仍可执行的未解决问题时不得合并，尤其是高优先级问题；只有记录处理结论后才将讨论串标记为已解决。
- 推送修复或更改 PR head 后，核对旧审查是否覆盖新提交；需要时重新请求或等待审查，再核查所有评论与检查，只在最新提交满足上述条件后合并。自动审查不可用时，先完成并记录等效的人工审查。跨仓库改动还须一起核对相关 PR 及其集成关系。

## 分支清理与 Mac 断连 / Branch cleanup and Mac disconnects

- PR 确认合并至 `master` 后自动删除远程源分支。具备仓库管理权限时开启 GitHub 的自动删除已合并分支。删除前核实无开放 PR 或未合并提交。
- Once a PR is confirmed merged into `master`, delete its remote source branch. Enable GitHub automatic deletion of merged branches when repository administration is available. Confirm there is no open PR or unmerged work before deletion.
- 工作期间 Mac 执行环境断连时，持续间隔重试连接，核查上次步骤的结果后继续执行至用户要求完成。对不确定的远端写入先核查再操作；仅在用户取消或持续尝试后无法恢复时停止，并说明剩余工作。
- If the Mac execution environment disconnects, retry periodically and resume after checking the outcome of the last step until the requested task is complete. Check uncertain remote writes before retrying them. Stop only if the user cancels or sustained recovery attempts fail, and report remaining work.
