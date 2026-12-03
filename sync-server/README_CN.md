[English](./README.md) | **简体中文**

# 旧版同步服务与共享 ACP 协议核心（`sync-server/`）

> **说明**：RP-Hub 主线容器部署已升级为多租户 C/S 服务端，完整文档请见 [../server/README_CN.md](../server/README_CN.md)。
>
> 本目录保留两项用途：
> 1. **共享原生 ACP 协议核心**：`acp-runtime.js`、`acp-http-handler.js`、`acp-message-adapter.js` 同时被新版多租户服务端（`server/acp/acp-pool.js`）与方案二桌面端独立桥接（`tools/acp-bridge.mjs`）复用。
> 2. **旧版兼容与回归验证**：`server.js`、`json-scan.js`、`base64-stream.js`、`stream-store.js` 保持对旧版单用户 `state.json` 流式同步及回归脚本（`tools/test-sync-state.mjs`）的兼容。

## 从旧版 `sync-server` 平滑迁移到新版 `server/`

1. 保留现有 `/data` 持久化挂载目录（内含旧版 `state.json` 与 `images/`）。
2. 更新至新版多租户镜像并在页面初始化首个 **超级管理员** 账号。
3. 进入 **设置 → 高级设置 → 存量历史数据一键迁移**，点击 **导入服务端旧版 `state.json`**，即可自动把全部角色卡、头像、聊天、记忆、预设与加密 API 密钥无损导入新版 SQLite 数据库。
