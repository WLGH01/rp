[English](./README.md) | **简体中文**

# RP-Hub 多租户 C/S 服务端（`server/`）

基于 Node.js 22+ 原生 **`node:sqlite`（WAL 模式）** 构建的零外部依赖后端服务，全面替代旧版整包快照同步服务，提供细粒度多租户数据持久化、AES-256-GCM 凭据加密、SSE 流式透传与按用户隔离的官方 Google Antigravity ACP 运行时管理。

---

## 目录结构

| 文件 | 职责 |
| --- | --- |
| `server/index.js` | HTTP 服务装配、强制鉴权边界、SSE `/v1/events`、按用户 ACP 分发与优雅退出 |
| `server/config.js` | 环境变量加载、`CORS_ORIGINS`、`TRUST_PROXY`（`X-Forwarded-For` / `X-Forwarded-Proto`）与自动密钥生成 |
| `server/security/crypto.js` | `scrypt` 密码加盐哈希、HS256 JWT、**AES-256-GCM** 静态加密与脱敏状态生成 |
| `server/db/database.js` | SQLite WAL 初始化与全量多租户表结构 DDL |
| `server/db/users-repo.js` | 用户、活跃会话、一次性邀请码、系统开关与审计日志仓库 |
| `server/db/data-repo.js` | 强制绑定 `user_id` 的业务读写层（设置与加密凭据、角色卡与头像自动剥离、分支/消息/记忆、全局资产集合、媒体文件配额与鉴权、生图缓存、用量统计与旧数据迁移） |
| `server/acp/acp-pool.js` | 按 `user_id` 严格隔离的 `AcpRuntimeBridge` 进程池（`<DATA_DIR>/users/<uid>/acp-home`），带空闲回收与权限门控 |
| `server/services/event-bus.js` | 按 `user_id` 隔离的 SSE 多端实时同步广播总线（显式设置 `X-Accel-Buffering: no`） |
| `server/services/auto-backup.js`、`auto-backup-worker.js` | 调度每日备份，在工作线程中生成 SQLite 快照并轮转文件。关闭服务时等待进行中的备份完成。 |
| `server/routes/auth-admin.js` | 首账号初始化、注册/登录/登出、改密、设备踢下线与超级管理员后台接口 |
| `server/routes/llm-proxy.js` | 服务端解密用户 API Key 并零缓冲透传上游 SSE 流式响应 |
| `server/routes/data-routes.js` | 业务 CRUD、鉴权媒体读取、Tag 查询代理与旧版数据迁移接口 |

---

## 核心接口一览

角色卡列表、每个角色的分支列表、每条分支的聊天和记忆各自维护版本。先 GET 对应数据，写入或删除时将返回的 `revision` 原样作为 `If-Match` 请求头。会话接口分别用 `branchRevision`、`revision` 和 `memoryRevision` 表示分支列表、聊天和记忆的版本。缺少请求头按版本 0 处理。遇到 409 请保留本地编辑，重新读取并合并后再提交。升级时请同时更新前后端，刷新已打开的页面。

角色卡 PUT、POST、DELETE 使用列表版本。PUT 只更新提交的卡片，空数组不删除角色。删除角色必须调用单卡 DELETE 接口。升级后每个账号首次读取 `GET /v1/characters?mode=summary` 时会自动补齐旧卡摘要，角色较多时首次请求可能较慢。后续请求使用独立摘要表和按账号、版本区分的缓存。

### 公开接口
- `GET /v1/health` — 健康检查与多租户模式探测
- `GET /v1/auth/bootstrap` — 探测是否需要初始化首个超级管理员及公开注册开关
- `POST /v1/auth/register` — 首个注册账号自动成为 `admin`（默认开启内置 ACP）；后续账号需开启公开注册或提供有效邀请码
- `POST /v1/auth/login` — 登录并签发 `HttpOnly; SameSite=Lax` Cookie（HTTPS 或 `X-Forwarded-Proto: https` 时自动附加 `Secure`）

### 登录态接口（全部强制限定 `req.user.id`，杜绝 IDOR）
- `GET /v1/auth/me`、`POST /v1/auth/logout`、`POST /v1/auth/password`、`DELETE /v1/auth/sessions/:id`
- `GET|PUT /v1/settings` — 支持乐观锁（`If-Match`），密钥加密落盘且仅返回脱敏掩码
- `GET|PUT|POST /v1/characters`、`DELETE /v1/characters/:uuid`
- `GET|PUT|DELETE /v1/scoped/:name/:scopeId`（`chat` / `classic_memories` / `branches`）。GET 带上 `?mode=revision` 可只读取版本。
- `GET /v1/character-session/:uuid?limit=60` 返回最近 60 条消息和 `chatPage`。若 `hasMore` 为真，用 `GET /v1/scoped/chat/:scopeId?beforeSeq=上一页的oldestSeq&limit=120` 补齐。每页核对总数、游标和聊天、记忆、分支列表版本。完整读取前仅供预览。省略参数仍可读取完整会话。
- `PATCH /v1/scoped/classic_memories/:scopeId` 使用记忆的 `If-Match` 版本，沿用聊天增量的 `baseLength`、`changes` 格式。下标按上次读取的顺序计算，可附带 `expectedChatRevision` 校验聊天版本。返回的 `written` 是实际写入或删除的记忆行数。
- `PATCH /v1/scoped/branches/:uuid` 用分支列表版本作为 `If-Match`。`data` 传入删除后的列表状态，`removal` 包含待删分支的 `id`、`chatRevision` 和 `memoryRevision`。服务端在同一事务中更新列表并删除该分支的聊天与记忆，任一版本冲突都会回滚。
- `PATCH /v1/scoped/chat/:scopeId` 使用分支的 `If-Match` 版本。请求示例为 `{"baseLength":2,"changes":[{"start":2,"remove":0,"items":[{"role":"user","content":"你好"}]}]}`。区间按原记录的零基下标升序排列，不可重叠，最多一个区间可改变长度。以空 `items` 表示删除。服务端在同一事务中检查版本和长度，冲突返回 409。
- `GET /v1/character-session/:uuid` 可同时传入 `chatScope`、`chatRevision` 和 `chatLength`。当分支相同且版本未变或仅相差一次可用的增量时，返回 `chatDelta`，按下标从后往前应用各区间。切换分支、缺少增量或未传参数时分块传输完整 `chat`，JSON 结构不变。附带同一分支的 `memoryRevision` 时，未变化的记忆以 `memoriesUnchanged: true` 代替。
- `GET|PUT /v1/collections/:key`（`worldinfo` / `global_worldinfo` / `regex` / `global_regex` / `global_ui_templates` / `active_tools` / `chargen`）
- `GET|PUT /v1/image-cache`、`GET|PATCH /v1/usage`。GET 返回最近 1,000 条用量和 `generation`。PATCH 传入 `expectedUserId`、`generation` 和 `data` 数组，按账号和记录 ID 去重，费用可延后回填。清空须传 `clear: true` 和空数组，旧版本写入返回 409。旧版 PUT 仅在首次清空前合并非空数据。
- `POST /v1/files/images`、`GET /v1/files/stats`、`GET /v1/files/:id`（强校验文件归属）
- `POST /v1/proxy/chat/completions`、`POST /v1/proxy/models`、`POST /v1/proxy/embeddings`（服务端加密密钥代理）
- `GET /v1/events` — 按用户隔离的多端实时变更 SSE
- `/v1/acp/*` — 按用户隔离的原生 Google Antigravity ACP（需管理员开启 `acpEnabled`）

### 管理员接口（需 `role === 'admin'`）
- `GET|POST /v1/admin/users`、`PATCH /v1/admin/users/:id`、`POST /v1/admin/users/:id/reset-password`
- `PATCH /v1/admin/system`（切换 `allowRegistration`）
- `POST /v1/admin/invites`、`DELETE /v1/admin/invites/:code`

---

## 本地启动与测试

```bash
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node server/index.js
node tools/test-server-multitenant.mjs
```


### CardVault 新卡通知

使用现有同步密钥连接 GET /api/sync/events。单张或批量新增成功后，SSE 只发送当前同步用户的新增或移除角色 UUID 列表。GET /api/sync/list?inventory=1 仅返回角色 ID 与名称，供同步中心核对部署状态。编辑、聊天和 CardVault 自身部署不会触发回传。GET /api/sync/list?id=UUID 可重复传入 id（最多 100 个），返回 partial=true，不能用于判断远端删除。反向代理需允许 SSE 长连接且关闭响应缓冲。
