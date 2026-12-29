#!/usr/bin/env node
// RPHub 多租户 C/S 服务端主入口（零外部 npm 依赖，基于 Node 22 原生 node:sqlite）。
//
// 核心能力：
//   - 账号认证（scrypt 密码哈希、HttpOnly Cookie + Bearer JWT、首账号自动超级管理员、邀请码与公开注册开关）
//   - 严格多租户数据隔离（所有业务表强制 user_id 外键与归属校验，杜绝 IDOR）
//   - 敏感 API Key 静态 AES-256-GCM 加密与服务端流式代理（浏览器绝不持有明文密钥）
//   - 按 user_id 隔离的官方 Google Antigravity ACP 进程池（绝不跨账号共享 Google 订阅）
//   - SSE 多端实时同步（X-Accel-Buffering: no）与旧版 state.json / IndexedDB 一键无损迁移

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { buildCorsHeaders, loadConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { createUsersRepo } from './db/users-repo.js';
import { createDataRepo } from './db/data-repo.js';
import { createUserEventBus } from './services/event-bus.js';
import { createAutoBackupService } from './services/auto-backup.js';
import { createUserAcpPool } from './acp/acp-pool.js';
import { authenticateRequest, sendJson } from './http-utils.js';
import { createAuthAdminHandler } from './routes/auth-admin.js';
import { createLlmProxyHandler } from './routes/llm-proxy.js';
import { createDataRoutesHandler } from './routes/data-routes.js';
import { createCardvaultSyncHandler } from './routes/cardvault-sync.js';
import { createSquareProxyHandler } from './routes/square-proxy.js';
import { ACP_PREFIX } from '../sync-server/acp-http-handler.js';

export const createRphubServer = (overrides = {}) => {
    const config = loadConfig(overrides);
    const log = typeof overrides.log === 'function'
        ? overrides.log
        : (...args) => console.log(new Date().toISOString(), ...args);

    const db = openDatabase(config);
    const usersRepo = createUsersRepo(db, config);
    const dataRepo = createDataRepo(db, config);
    const eventBus = createUserEventBus();
    const acpPool = createUserAcpPool({ config, log });
    const autoBackup = createAutoBackupService({ config, usersRepo, log });
    autoBackup.start();

    const authAdmin = createAuthAdminHandler({ config, usersRepo, eventBus, acpPool });
    const llmProxy = createLlmProxyHandler({ config, dataRepo });
    const dataRoutes = createDataRoutesHandler({ config, dataRepo, usersRepo, eventBus });
    const cardvaultSync = createCardvaultSyncHandler({ config, dataRepo, usersRepo, eventBus });
    const squareProxy = createSquareProxyHandler({ config, usersRepo });

    const handle = async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');

        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                ...buildCorsHeaders(req, config),
                'Access-Control-Max-Age': '86400'
            });
            return res.end();
        }

        if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
            return sendJson(req, res, config, 200, {
                ok: true,
                mode: 'server-multitenant',
                initialized: usersRepo.countUsers() > 0,
                uptimeSeconds: Math.round(process.uptime())
            });
        }

        // 公开认证接口（bootstrap / register / login）
        const publicHandled = await authAdmin.handlePublicAuth(req, res, url);
        if (publicHandled !== false) return;

        // CardVault 双向同步服务端接口（使用独立 X-API-Key 鉴权）
        const syncHandled = await cardvaultSync(req, res, url);
        if (syncHandled !== false) return;

        // 万相广场同源反代（仅校验 RP-HUB 会话 Cookie，保留广场自身 Authorization 头透传）
        const squareHandled = await squareProxy(req, res, url);
        if (squareHandled !== false) return;

        // 以下所有接口强制校验登录态
        const auth = authenticateRequest(req, config, usersRepo);
        if (!auth) {
            return sendJson(req, res, config, 401, { ok: false, error: '未登录或登录已过期，请重新登录' });
        }

        // 多端实时变更 SSE（按 user_id 隔离，显式禁缓冲）
        if (req.method === 'GET' && url.pathname === '/v1/events') {
            const clientId = String(url.searchParams.get('clientId') || req.headers['x-rphub-client-id'] || '').slice(0, 80);
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
                ...buildCorsHeaders(req, config)
            });
            res.flushHeaders?.();
            res.write(`event: ready\ndata: ${JSON.stringify({ userId: auth.user.id, ts: Date.now() })}\n\n`);
            eventBus.subscribe(auth.user.id, { res, clientId });
            return;
        }

        // 按 user_id 严格隔离的原生 Google Antigravity ACP 路由（绝不跨账号共享 Google 订阅）
        if (url.pathname === ACP_PREFIX || url.pathname.startsWith(`${ACP_PREFIX}/`)) {
            if (!auth.user.acp_enabled) {
                return sendJson(req, res, config, 403, {
                    ok: false,
                    acpStatus: 'forbidden',
                    error: '管理员尚未为当前账号启用服务端内置 Google Antigravity ACP 权限；请联系管理员开启，或切换到「方案二：电脑端局域网桥接」使用您本机的 agy。'
                });
            }
            const { handler } = acpPool.getOrCreateForUser(auth.user.id);
            return await handler(req, res, url);
        }

        const authedAuthHandled = await authAdmin.handleAuthedAuth(req, res, url, auth);
        if (authedAuthHandled !== false) return;

        const proxyHandled = await llmProxy(req, res, url, auth);
        if (proxyHandled !== false) return;

        const dataHandled = await dataRoutes(req, res, url, auth);
        if (dataHandled !== false) return;

        return sendJson(req, res, config, 404, { ok: false, error: '接口不存在' });
    };

    const server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
            const isBadUri = error instanceof URIError;
            const status = isBadUri ? 400 : (Number(error?.statusCode) || 500);
            if (status >= 500) log('[server error]', error?.message || error);
            if (!res.headersSent) {
                sendJson(req, res, config, status, {
                    ok: false,
                    error: isBadUri ? '请求路径编码不合法' : (error?.message || '服务内部错误'),
                    ...(error?.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {})
                });
            } else if (!res.writableEnded) {
                res.end();
            }
        });
    });
    // 关闭 Node 默认 300s requestTimeout，防止长流式 SSE（ACP / 实时事件 / LLM 代理）被误杀
    server.requestTimeout = 0;

    const close = async () => {
        const backupDone = autoBackup.stop();
        eventBus.dispose();
        await acpPool.disposeAll();
        await new Promise(resolve => server.close(() => resolve()));
        await backupDone;
        try { db.close(); } catch { }
    };

    return { server, config, db, usersRepo, dataRepo, eventBus, acpPool, autoBackup, close };
};

// 直接执行时启动 HTTP 服务
const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
    const app = createRphubServer();
    let shuttingDown = false;
    const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        app.close().finally(() => process.exit(0));
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    app.server.listen(app.config.port, app.config.host, () => {
        console.log(new Date().toISOString(), `RP-Hub 多租户服务端已启动: ${app.config.host}:${app.config.port}, 数据目录 ${app.config.dataDir}`);
    });
}
