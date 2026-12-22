[English](./ANTIGRAVITY-ACP.md) | **简体中文**

# RPHub 原生接入 Google Antigravity ACP 指南

本指南说明如何在 **RPHub** 中以**独立原生 Provider** 的方式直接接入官方 **Google Antigravity ACP Runtime**，无需任何第三方 ACP 转 OpenAI API 网关，并严格遵守 2026 年 Google 服务条款与多租户隔离规范。

---

## 登录与代理

每次点击登录都会先清空当前用户的 agy 专属 HOME、工作目录、会话、诊断记录和用量账本。取消授权也不会恢复旧数据。普通聊天、提示词配置和手动配置的代理保留。生成或授权进行中时，请先完成或取消当前操作。单独换新会话不会清空账号目录。

在登录区输入 `http://host:8080` 或 `socks5://user:password@host:1080`，首次保存即开启。关闭「启用 agy 代理」会保留地址和密码，重新开启无需填写。保存新地址时保留现有开关状态。只有「清除配置」才会删除地址和密码。用户名和密码中的特殊字符需按 URL 编码。代理由服务端容器访问，容器里的 localhost 指容器自身。清除后恢复继承服务环境。开启时，服务端先通过代理尝试建立到 `oauth2.googleapis.com:443` 的隧道，不发送 API 请求。代理超时、拒绝或认证失败会阻止操作，服务端不会改为直连。登录、对话及额度查询的 agy 进程使用同一代理配置。此机制在应用层生效，不修改系统防火墙。浏览器打开 Google 授权页时仍走浏览器自己的网络设置。

代理地址以明文保存在服务端当前用户目录的 `acp-proxy.json`，Unix 文件权限为 0600。请使用 HTTPS 或受信任的本地连接并保护数据卷与备份。代理设置接口只返回协议和开关状态。手动查额度只调用官方 `agy usage --json`，无结果时不改用其他接口。

## 1. 架构与合规保障

```text
RPHub 前端 (assets/js/acp-provider.js)
    │  需登录的同源原生控制与 SSE 流 (/api/v1/acp/*)
    ▼
RPHub 多租户服务端 (server/acp/acp-pool.js → 按 user_id 隔离的 AcpRuntimeBridge)
    │  标准 ACP JSON-RPC 2.0 over stdio（每人独立 HOME 目录）
    ▼
官方 Google Antigravity ACP Runtime (agy acp --stdio --agent acp-text-agent --disable-telemetry)
```

### 合规边界（对照 2026 年最新 Google Antigravity ToS）
1. **未修改的官方 Runtime**：通过 Google 官方安装脚本（SHA-512 校验）安装并直接调用 `agy acp --stdio`，不修改二进制、不伪造 User-Agent 或请求指纹。
2. **零 OAuth Token 提取**：RPHub 前后端不读取、不提取、不存储也不打印任何 Google OAuth Token，全部认证走官方 ACP `authenticate` / `logout` / `agy acp --login`。
3. **非通用模型 API 代理**：仅暴露 RPHub 内部原生 `/v1/acp/*` 端点，绝不对外包装成 OpenAI `/v1/chat/completions` 网关。
4. **多账号严格按 `user_id` 隔离（严禁共享订阅）**：服务端为每位获授权用户分配完全独立的运行进程与目录（`/data/users/<user_id>/acp-home`），每位用户必须登录自己的 Google 账号，绝不跨账号共享额度或池化账号。
5. **纯文本 RP 安全护栏**：自动拒绝所有 `session/request_permission` 与文件/终端工具调用请求（返回 `cancelled`），避免 RP 触发本机自动化 Agent Loop；默认禁止后台辅助任务（记忆压缩/Tag/UI 模板/TTS 助手）走 ACP（可在设置页显式开启）。
6. **额度查询机制透明**：原生 ACP 协议不提供剩余额度字段，页面显示的 5h/周剩余额度通过未修改的官方 CLI 子命令 `agy usage --json` 查询，服务端启用 60 秒 TTL 缓存且不做后台定时轮询。

---

## 2. 两种连接方式（设置页一键切换）

### 方案一：容器内置 / 本机模式（默认，不依赖电脑开机）
- 官方 Docker 镜像（`ghcr.io/wlgh01/rp:latest`）基于 Debian，内置 glibc 版 `agy`（自动匹配 `linux_amd64` / `linux_arm64`）。
- **权限管控**：首个超级管理员默认启用服务端内置 ACP；其余账号需由管理员在 **设置 → 高级设置 → 超级管理员后台** 显式开启，或自行使用方案二。
- **网页内完成无浏览器 / Docker 官方授权（无需 SSH 进容器）**：
  1. 打开 RPHub → **设置 → API 连接与服务 → 选择 `Google Antigravity ACP`** → 保持 **方案一**；
  2. 点击 **登录 Google Antigravity**（或直接点击 **授权码方式登录（Docker / 无浏览器）**），服务端检测到无桌面浏览器后会自动启动官方 `agy acp --login` 并在页面内弹出两步引导：
     - **步骤 1**：点击「打开 Google 官方授权页」在电脑浏览器登录 Google；
     - **步骤 2**：将页面显示的授权码（或跳转后的完整回调 URL）粘贴回输入框，点击「提交完成授权」，官方 `agy` 会自动将凭据持久化在你的专属隔离目录 `/data/users/<user_id>/acp-home/.gemini`（容器更新不掉登录）。

### 方案二：电脑端局域网桥接（直接复用 Windows / macOS / Linux 上已登录的官方 `agy`）
1. 在已装好官方 `agy` 的电脑上启动独立桥接脚本（零 npm 依赖，需 Node.js 20+）：
   - **Windows**：直接双击 `tools/start-acp-bridge.bat`，或运行 `node tools/acp-bridge.mjs`
   - **macOS / Linux**：运行 `node tools/acp-bridge.mjs`
   - 无论监听局域网（`0.0.0.0`）还是本机回环（`127.0.0.1`），未指定 `--token` 时均会自动生成强随机访问令牌（`RPH-ACP-...`），防止恶意网页通过浏览器跨域盗用本机额度。
2. 打开 RPHub → **设置 → Google Antigravity ACP** → 切换到 **方案二：电脑端局域网桥接**，填入终端打印的地址（如 `http://192.168.1.50:8791/v1/acp`）和访问令牌，点击 **刷新状态** 与 **刷新可用模型列表** 即可使用。

---

## 3. 日常使用与长上下文续聊
- **多轮续聊与 Prompt Cache 复用**：同一角色与剧情分支下的连续对话自动复用同一个 ACP `sessionId`，仅发送增量消息。
- **自动分叉自愈**：编辑历史、删除消息、重抽、切换分支或更改预设 System Prompt 时，自动关闭旧会话并重建干净会话，保证上下文严格一致。
- **流式思考与实时中止**：原生支持 `agent_thought_chunk`（思考过程）与 `agent_message_chunk`（正文）流式渲染；点击停止生成立即发送 `session/cancel`。

---

## 4. 自动化回归测试

```bash
node tools/test-acp-provider.mjs
node tools/test-server-multitenant.mjs
```
