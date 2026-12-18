[English](./README.md) | **简体中文**

# RP-Hub（多租户 C/S 服务端版）

> 一款支持自托管、全离线前端、类 SillyTavern 的 AI 角色扮演聊天平台——现已重构为 **多租户 C/S 服务端架构**：内置零依赖 **SQLite（WAL 模式）** 持久化、**严格按账号数据隔离**、**AES-256-GCM 静态密钥加密**、**SSE 多端实时同步**，以及原生 **Google Antigravity ACP** 独立 Provider。
>
> 基于上游 [STA1N156/RP-Hub](https://github.com/STA1N156/RP-Hub)（已同步至 `2.0.3`）深度改造，面向 Docker / Docker Compose / Unraid 单容器开箱部署。

---

## 核心特性

| 模块 | 能力说明 |
| --- | --- |
| **C/S 服务端架构** | 彻底取代脆弱的「浏览器 IndexedDB + 整库大快照」同步模式。由零依赖 Node.js 22 服务端（[server/](./server/README_CN.md)）以 **SQLite WAL**（`/data/rphub.db`）统一存储，通过 **SSE**（`/api/v1/events`）实现手机、电脑多端实时一致。 |
| **多租户账号与安全隔离** | 首个注册账号自动成为**超级管理员（Admin）**，初始化完成后默认关闭公开注册（`ALLOW_REGISTRATION=false`）防止公网刷号；支持管理员手工建号、一次性 72 小时邀请码、启用/禁用账号、强制重置密码与活跃设备踢下线；所有数据库查询与媒体文件访问强制校验 `user_id`，杜绝越权（IDOR）。 |
| **敏感凭据加密与流式代理** | 各账号独立配置的第三方 API Key 使用 `APP_SECRET_KEY` 经 **AES-256-GCM** 静态加密落盘，前端接口仅展示脱敏掩码（如 `sk-••••1234`），严禁明文下发；LLM 流式请求由 `/api/v1/proxy/*` 在服务端解密并零缓冲透传 SSE。 |
| **原生 Google Antigravity ACP** | 独立 Provider 直接对接官方未修改的 `agy acp --stdio` Runtime（**无 OpenAI 转发层、不提取 OAuth Token**）；严格按 `user_id` 隔离独立 ACP 目录（`/data/users/<uid>/acp-home`），绝不跨账号共享 Google 订阅；支持容器内置模式（含无浏览器网页内两步官方授权码引导）与桌面端局域网桥接（`tools/acp-bridge.mjs`）。详见 [docs/ANTIGRAVITY-ACP_CN.md](./docs/ANTIGRAVITY-ACP_CN.md)。 |
| **全离线零 CDN 前端** | 全部前端库与字体固化在 `assets/vendor/`（`node tools/verify-offline.mjs` 自检）。 |
| **四路生图与多引擎 TTS** | 支持 NovelAI 网关 / NovelAI 官方 API / Stable Diffusion（Forge·A1111）/ ComfyUI，及 MiniMax / NovelAI / GPT-SoVITS-V2 / 小米 MiMo TTS。 |

---

## 角色卡、变量和用量统计

**切换开局**　点击聊天顶部的角色名，在「切换开局」中选择开场白。首次发送前也可以用消息下方的左右箭头切换。手动修改的楼层变量随开场白分别保存。已有后续消息时，确认后会从所选开场白创建新分支，原对话仍可通过分支列表返回。

导入酒馆 PNG 或 JSON 卡后，打开一段聊天，在 **工具 → 酒馆助手 → 变量管理 → 最新楼层 · MVU** 查看 `stat_data`。保存会覆盖最新楼层的变量，后续楼层从这里继续计算。原卡的初始值保持不变。

| 位置 | 支持的写法 |
| --- | --- |
| 角色世界书 | 条目名含 `[InitVar]`，内容为 JSON 或 YAML 对象。即使条目关闭也会读取，初始化内容不会发给模型。 |
| 助手回复 | `<UpdateVariable>` 中的 `_.set`、`_.add`、`_.delete` 语句，或 `<JSONPatch>` 数组中的 `add`、`replace`、`remove`、`delta` 等操作。按当前分支的消息顺序计算。 |
| 世界书、预设和回复 | `<%= getvar('stat_data.人物.生命') %>`、`<%= variables.stat_data.人物.生命 %>`、`{{get_message_variable::stat_data.人物.生命}}`，以及简单的 `if / else` 条件。 |
| RP-Hub UI 模板 | 用 `{{stat_data.人物.生命}}` 读取对应楼层。模板自有的同名变量优先。 |
| HTML 状态栏 | `Mvu.getMvuData({type:'message', message_id:getCurrentMessageId()}).stat_data`。没有专用美化正则时，`<StatusPlaceHolderImpl/>` 会显示可展开的角色状态。 |

世界书可用 `{{format_message_variable::stat_data}}` 插入当前楼层的格式化 JSON。开局选择器可通过 `getChatMessages(0)` 和 `setChatMessage` 切换预设开局。状态栏可以监听 `Mvu.events.VARIABLE_UPDATE_ENDED`。角色脚本列表会标注内置 MVU 和已跳过的外部 Zod 校验。

**状态栏空白时**，先刷新最新楼层变量。若没有 `stat_data`，检查初始条目和回复里的更新块。若有数据，核对变量路径、角色正则和酒馆助手的 iframe 注入选项。这里只支持部分 [MVU 接口](https://github.com/N0VI028/JS-Slash-Runner/blob/main/%40types/iframe/exported.mvu.d.ts) 和 [EJS 模板语法](https://github.com/zonde306/ST-Prompt-Template)。依赖任意 JavaScript、完整 Lodash、外部模块或 Zod 校验的卡仍可能需要改写。仅运行来源可信的卡片脚本。

- **工具**按需调用，旧版“强制”设置不再生效。每个工具仍可单独开关。
- **用量统计**可按聊天、模型和时间筛选。概览保留总量、请求数和缓存命中率，展开 ACP 缓存与额度可查询详情，单次请求见调用明细。
- **启动和手机导航**在编译页面时提前探测服务端。Docker 自带的 Nginx 会校验并复用未变化的 HTML、JS 和 CSS。手机菜单使用实色背景，取消逐项入场动画。

## 快速部署

### 方式一：Docker Compose（推荐）

> 升级已有实例前请备份整个数据卷。Compose 现在会读取 `.env` 的 `APP_SECRET_KEY`。若此前使用自动生成的 `/data/.secret.key`，请保留该文件并让变量留空。更换密钥会导致已保存的凭据无法解密。更新前后端后，请刷新所有已打开的页面。

```bash
cp .env.example .env
# 建议编辑 .env 设置 64 位随机 APP_SECRET_KEY
docker compose up -d
```

打开 `http://<主机IP>:18080`，创建**首个超级管理员账号**即可开始使用：
- 初始化完成后公开注册会自动关闭；
- 如需多人使用，进入 **设置 → 高级设置 → 超级管理员后台**，可手工创建账号、生成一次性邀请码或按需开关公开注册。

### 方式二：Docker 单命令

```bash
docker run -d \
  --name rp-hub \
  -p 18080:80 \
  -v /path/to/rp-hub/data:/data \
  -e TZ=Asia/Shanghai \
  -e ALLOW_REGISTRATION=false \
  -e TRUST_PROXY=true \
  --restart unless-stopped \
  ghcr.io/wlgh01/rp:latest
```

Unraid 用户可直接使用 [docker/unraid/my-RP-Hub.xml](./docker/unraid/my-RP-Hub.xml) 模板；容器仅暴露 `80` 单端口，站点、API、SSE 与 ACP 全部同源访问。

### 方式三：本地开发启动（无需 Docker，需 Node.js 22+）

```bash
# 终端 1：启动多租户服务端
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node server/index.js

# 终端 2：启动静态前端并反代 /api
SYNC_PORT=8791 node tools/serve.mjs 8788
```

浏览器访问 `http://127.0.0.1:8788/`。

---

## 统一持久化目录结构（`/data`）

所有可变数据集中存放在 `DATA_DIR`（默认 `/data`），容器删除重建零丢失：

| 容器内路径 | 说明 |
| --- | --- |
| `/data/rphub.db` | SQLite WAL 主数据库（账号、会话、加密配置、角色卡、聊天消息、分支、记忆、用量、审计日志） |
| `/data/users/<user_id>/avatars/` | 按用户隔离的角色卡头像文件（强制鉴权读取） |
| `/data/users/<user_id>/images/` | 按用户隔离的生图归档文件（SHA-256 去重，强制鉴权读取） |
| `/data/users/<user_id>/acp-home/` | 按用户隔离的官方 `agy` 配置与登录目录（严禁跨账号共享） |
| `/data/.secret.key` | 未配置 `APP_SECRET_KEY` 时首次启动自动生成的 32 字节主密钥（权限 `0600`） |

---

## 关键环境变量

完整示例见 [.env.example](./.env.example)：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 服务端监听端口与网卡 |
| `DATA_DIR` | `/data` | 统一持久化目录 |
| `APP_SECRET_KEY` | 首次自动生成 | JWT 签发与 API Key AES-256-GCM 静态加密主密钥 |
| `ALLOW_REGISTRATION` | `false` | 首账号初始化后是否开放公开自助注册 |
| `SESSION_TTL_DAYS` | `30` | 登录态有效期（天） |
| `DEFAULT_STORAGE_QUOTA_MB` | `1024` | 单用户默认媒体存储配额（MB） |
| `CORS_ORIGINS` | 空（仅同源） | 逗号分隔的允许跨域前端源列表 |
| `TRUST_PROXY` | `true` | 信任上游反代头 `X-Forwarded-For` / `X-Forwarded-Proto` |
| `ACP_BINARY` | `/usr/local/bin/agy` | 官方 Google Antigravity CLI 路径 |

---

## 模块文档导航

- **服务端架构与 API 说明**：[server/README.md](./server/README.md) | [server/README_CN.md](./server/README_CN.md)
- **Google Antigravity ACP 接入与合规指南**：[docs/ANTIGRAVITY-ACP.md](./docs/ANTIGRAVITY-ACP.md) | [docs/ANTIGRAVITY-ACP_CN.md](./docs/ANTIGRAVITY-ACP_CN.md)
- **旧版同步服务 / 共享 ACP 协议模块**：[sync-server/README.md](./sync-server/README.md) | [sync-server/README_CN.md](./sync-server/README_CN.md)

---

## 自检与自动化测试

```bash
node tools/verify-offline.mjs          # 离线化自检：无远程 CDN 引用
node tools/test-server-multitenant.mjs # 多租户认证、IDOR 防越权、AES-256-GCM、SSE、代理与迁移
node tools/test-acp-provider.mjs       # 原生 Google Antigravity ACP Provider 与桌面桥接
node tools/test-image-pipeline.mjs     # 生图链路（词典、世界书、预设）
node tools/test-chat-presets.mjs       # 预设集与酒馆预设导入
node tools/test-tavern-helper.mjs      # 酒馆助手接口
node tools/test-mvu.mjs                # 初始变量、楼层回放、EJS 和状态栏
node tools/test-usage-quota.mjs        # 用量统计与额度
node tools/test-reasoning-effort.mjs   # 推理强度透传
node tools/test-tts-voice.mjs          # TTS 语音标记与合成契约
```

## 协议与许可

CC BY-NC 4.0，见 [LICENSE](./LICENSE)。本项目基于上游 [STA1N156/RP-Hub](https://github.com/STA1N156/RP-Hub)。
