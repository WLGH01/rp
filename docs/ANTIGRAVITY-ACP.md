# RPHub 原生接入 Google Antigravity ACP 指南

本指南说明如何在 **RPHub** 中以**独立原生 Provider** 的方式直接接入官方 **Google Antigravity ACP Runtime**，无需任何第三方 ACP 转 OpenAI API 网关。

---

## 1. 架构与设计原则

### 原生链路（无 OpenAI 兼容层中转）

```text
RPHub 前端 (assets/js/acp-provider.js)
    │  同源原生控制与事件流 (/api/v1/acp/*)
    ▼
RPHub 本地桥接服务 (sync-server/server.js + acp-runtime.js + acp-message-adapter.js)
    │  标准 ACP JSON-RPC 2.0 over stdio
    ▼
官方 Google Antigravity ACP Runtime (agy acp --stdio --include-default-customizations=false)
```

- **独立 Provider**：在 `RPHubConfig.apiProviderOptions` 中注册为 `antigravity-acp`（`kind: 'acp'`），与现有 DeepSeek / OpenRouter / SiliconFlow / 自定义 OpenAI 兼容地址完全解耦，不影响任何旧 Provider。
- **原生消息与上下文适配**：
  - 预设 System Prompt、角色卡设定与静态世界书通过官方 ACP `session/new` 的 `_meta.antigravity.systemPrompt.append` 注入；
  - 对话历史、动态触发的世界书、记忆召回、后置提示词以及识图图片通过原生 ACP `session/prompt` 内容块（`text` / `image`）发送；
  - 正常续聊时按「角色 + 剧情分支」维度自动复用 ACP `sessionId`，仅发送本轮增量消息，充分保留长上下文与服务端 Prompt Cache 命中；
  - 当检测到用户编辑历史、删除消息、重新生成、切换分支或修改系统设定时，自动关闭旧会话并重建干净的 ACP 会话，保证上下文严格一致。
- **原生流式与实时中止**：
  - 直接映射 ACP `agent_thought_chunk`（原生思考）与 `agent_message_chunk`（正文）逐片流式渲染；
  - 点击「停止生成」或触发空闲超时时，立即向官方 Runtime 发送 `session/cancel` 通知中断生成。

### 合规与安全保障

1. **官方 Runtime 与官方认证**：直接调用官方 `agy acp --stdio` 及其内置的 `authenticate` / `logout` / `agy acp --login` 流程，不修改官方 Runtime，不绕过任何额度、模型或频率限制。
2. **零 Token 提取/伪造**：RPHub 前后端不读取、不提取、不持久化也不打印 Google OAuth Token 或 Refresh Token，所有凭据均由官方 Antigravity Runtime 自行托管在系统安全存储中。
3. **非通用 API 网关**：仅暴露 RPHub 内部同源 `/api/v1/acp/*` 交互式端点，**不提供** OpenAI `/v1/chat/completions` 或通用对外 API 包装，不实现账号池、多号轮换或共享额度。
4. **纯文本 RP 安全护栏**：
   - 使用隔离空目录（`<DATA_DIR>/acp-workspace`）作为 ACP `cwd`，并传入 `--include-default-customizations=false`；
   - 自动拒绝来自 Runtime 的 `session/request_permission` 以及任何文件读写/终端执行请求，防止 RP 文本触发本机自动化 Agent Loop。
5. **日志脱敏**：桥接层对错误与调试日志中的潜在敏感凭据片段自动脱敏。

---

## 2. 安装前置条件

### 2.1 安装官方 Google Antigravity CLI (`agy`)

请先在运行 RPHub 服务的主机上安装官方 **Google Antigravity CLI (`agy`)**，确保终端可执行：

```bash
agy --help
agy acp --help
```

- **Windows**：默认安装路径通常在 `%LOCALAPPDATA%\agy\bin\agy.exe`（RPHub 会自动从 `PATH` 与默认路径探测）。
- **macOS / Linux**：默认会在 `PATH` 或 `~/.local/bin/agy`、`/usr/local/bin/agy`。
- 如安装在非标准路径，可通过环境变量 `ACP_BINARY` 指定完整路径：
  ```bash
  ACP_BINARY=/path/to/agy node sync-server/server.js
  ```

### 2.2 启动 RPHub（本地开发 / 桌面本机运行）

RPHub 前端与 ACP 桥接服务同源运行，启动两个进程即可（均零 npm 依赖，只需 Node.js 20+）：

```bash
# 终端 1：启动同步与 ACP 桥接服务（默认本地测试端口 8791，数据目录 ./data）
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node sync-server/server.js

# 终端 2：启动静态前端并自动反代 /api/* 到 8791
SYNC_PORT=8791 node tools/serve.mjs 8788
```

Windows PowerShell 示例：

```powershell
# 终端 1
$env:PORT="8791"; $env:HOST="127.0.0.1"; $env:DATA_DIR=".\data"; node sync-server/server.js

# 终端 2
$env:SYNC_PORT="8791"; node tools/serve.mjs 8788
```

随后浏览器打开 `http://127.0.0.1:8788/`。

### 2.3 Docker 与 Unraid 部署说明（支持两种可选连接方式）

RPHub 在设置页「Google Antigravity ACP」卡片内提供 **两种可一键切换的连接方式**：

#### 方案一：容器内置 / 本机模式（默认，不依赖电脑开机）
- `docker/Dockerfile` 在构建镜像时已通过 Google 官方脚本（`https://antigravity.google/cli/install.sh`）内置官方 `agy`（自动选择 `linux_amd64_musl` / `linux_arm64_musl` 并校验 SHA-512），同时在 `docker/entrypoint.sh` 中将 `/root/.gemini` 软链持久化到 `/data/acp-home/.gemini`，**Unraid 更新镜像重建容器后登录态自动保留**。
- **在网页内直接完成无界面/Docker 官方授权**（不再需要 SSH 或 `curl`）：
  1. 在 Unraid Docker 页面点击 **Update** 拉取最新 `ghcr.io/wlgh01/rp:latest`；
  2. 若挂载了自定义宿主机 `/mnt/user/appdata/rp-hub/nginx/default.conf`，请把本仓库 `docker/default.conf` 的 `location /api/v1/acp/` 段（含 `proxy_buffering off;`）复制到宿主机 `default.conf` 的 `location /api/` 之前并重启容器；
  3. 打开 RPHub → **设置 → API 连接与服务 → 选择 `Google Antigravity ACP`** → 保持 **方案一：容器内置 / 本机模式**；
  4. 点击 **登录 Google Antigravity**（或直接点 **授权码方式登录（Docker / 无浏览器）**），系统检测到无桌面浏览器后会自动启动官方 `agy acp --login` 并在页面内弹出两步授权引导：
     - **步骤 1**：点击「打开 Google 官方授权页」完成 Google 登录；
     - **步骤 2**：将 Google 授权页显示的授权码（或跳转后的完整 URL）粘贴到输入框，点击「提交完成授权」即可自动生效并刷新模型列表。

#### 方案二：电脑端局域网桥接（直接复用 Windows / macOS / Linux 上已登录的官方 `agy`）
如果你的电脑上已经安装并登录好官方 `agy`，不想在 Unraid 容器内再次授权，可直接复用电脑端：
1. 在已装好官方 `agy` 的电脑上启动独立 ACP 桥接服务（零 npm 依赖，只需 Node.js 20+）：
   - **Windows**：直接双击 `tools/start-acp-bridge.bat`，或在终端运行：
     ```powershell
     node tools/acp-bridge.mjs
     ```
   - **macOS / Linux**：
     ```bash
     node tools/acp-bridge.mjs
     ```
   - 如需加一层局域网访问校验，可加 `--token 你的令牌`（或环境变量 `ACP_BRIDGE_TOKEN`）。
2. 启动后终端会自动打印本机局域网地址（例如 `http://192.168.1.50:8791/v1/acp`）；
3. 打开 Unraid 上的 RPHub → **设置 → API 连接与服务 → 选择 `Google Antigravity ACP`** → 切换到 **方案二：电脑端局域网桥接**；
4. 填入终端打印的地址（以及可选的访问令牌），点击 **刷新状态** 和 **刷新可用模型列表** 即可直接使用。
   > 注：若 Unraid RPHub 通过 `https://` 访问，浏览器会拦截指向 `http://` 局域网地址的直连（Mixed Content）。此时可改用局域网 `http://` 访问，或在 Unraid nginx 中反代到同源路径（如 `/acp-desktop/v1/acp`）后填入相对路径。

---

## 3. 官方账号授权与状态管理

支持两种完全官方的登录方式（二选一，凭据互通）：

### 方式 A：在 RPHub 设置页内触发官方登录（推荐本机桌面环境）

1. 打开 RPHub → **设置 → API 连接与服务**；
2. 在 **API 提供商** 下拉中选择 **Google Antigravity ACP**（带 `ACP 原生` 标签，无需填写 API Key）；
3. 面板会自动检测官方 Runtime 版本与登录状态；
4. 若显示 **未登录**，在认证方式中选择 `Log in with Google (oauth-personal)`（或企业账号对应的官方方式），点击 **登录 Google Antigravity**；
5. 按官方弹出的浏览器页面完成 Google 账号授权后，面板状态会变为 **已授权**，并展示当前订阅层级与剩余额度摘要。

### 方式 B：终端命令行官方登录（适合无桌面/SSH 环境）

在运行 RPHub 桥接服务的同一台机器上执行官方命令：

```bash
agy acp --login
```

完成后回到 RPHub 设置页点击 **刷新状态** 即可识别已授权状态。

### 退出登录

在设置页的 **Google Antigravity ACP** 面板中点击 **退出登录**，RPHub 会调用官方 ACP `logout` 接口并清除本地缓存的会话与模型列表。

---

## 4. 模型选择与日常使用

1. **刷新模型列表**：授权成功后，点击设置页底部的 **刷新可用模型列表**。模型列表直接来自官方 ACP Runtime 实际返回的 `availableModels`（如 `gemini-4-neon-*`、`gemini-4-carbon-*`、`claude-sonnet-5-5-*` 等，具体以当前账号与 Runtime 能力为准）。
2. **绑定聊天槽位**：点击 **聊天模型** 打开模型选择器，可按提供商筛选 `Google Antigravity ACP`，将任意槽位（槽位 1–5）绑定到 ACP 模型；其他槽位仍可绑定 DeepSeek、OpenRouter 或自定义 OpenAI/Claude/Gemini 地址，互不干扰。
3. **长上下文与会话重置**：
   - 正常多轮 RP 对话会自动复用同一个 ACP `sessionId`（保留长上下文与 Prompt Cache）；
   - 编辑历史消息、重抽回复、切换剧情分支或清空聊天时会自动重建干净会话；
   - 如需手动强制重建，可在设置页 ACP 面板点击 **重置当前会话**。
4. **流式输出与停止生成**：开启设置中的「流式输出」即可实时看到思考过程与正文输出；生成中点击发送区停止按钮会立即下发 `session/cancel` 中断当前轮次。
5. **辅助功能兼容性**：
   - **角色卡 / System Prompt / 世界书 / 预设集 / 记忆总结 / 识图**：均可选择并路由至 ACP 模型；
   - **记忆向量（Embeddings）**：Antigravity ACP 协议不提供独立 Embeddings 模型接口，如启用增强向量记忆，请为向量模型绑定支持 Embeddings 的其他提供商。

---

## 5. 环境变量参考

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ACP_BINARY` | 自动探测 `agy` | 官方 Antigravity CLI 可执行文件路径 |
| `ACP_DEBUG` | 空（关闭） | 设为 `1` 时输出脱敏后的 ACP stderr 调试信息 |
| `DATA_DIR` | `/data` | 数据目录；隔离工作区位于 `<DATA_DIR>/acp-workspace` |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | 同步与 ACP 桥接服务监听地址（建议只监听 `127.0.0.1`） |

---

## 6. 常见问题排查

- **提示「未检测到官方 Antigravity CLI（agy）」**：确认已安装官方 `agy` 且在 `PATH` 中，或在启动 `sync-server/server.js` 时通过 `ACP_BINARY` 指定绝对路径。
- **提示「本地 ACP 桥接服务未就绪（404）」**：确认已启动最新版本的 `sync-server/server.js`，且前端通过 `tools/serve.mjs` 或 `docker/default.conf` 将 `/api/v1/acp/` 反代到该服务。
- **提示「尚未登录或授权已过期」**：点击面板中的 **登录 Google Antigravity** 或在终端执行 `agy acp --login` 后点击 **刷新状态**。
- **流式输出变成整段一次性出现**：检查设置页「流式输出」是否开启；若经过自定义 nginx 反代，确认 `/api/v1/acp/` 已配置 `proxy_buffering off;`。
- **运行自动化回归测试**：
  ```bash
  node tools/test-acp-provider.mjs
  ```
