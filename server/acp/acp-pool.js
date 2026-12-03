// 按 user_id 严格隔离的 Google Antigravity ACP Runtime 进程池。
//
// 合规防线（满足 2026-12 Google Antigravity ToS 要求）：
//   1. 每位用户拥有完全独立的 HOME / XDG_CONFIG_HOME / XDG_DATA_HOME / workspaceDir
//      （落在 <DATA_DIR>/users/<user_id>/acp-home），绝不跨账号共享 Google 订阅或凭据。
//   2. 仅允许管理员显式开启 acpEnabled 的用户使用服务端内置 ACP。
//   3. 空闲超时自动回收子进程；禁用用户或撤权时立即销毁其 ACP 进程。

import fs from 'node:fs';
import path from 'node:path';
import { buildCorsHeaders } from '../config.js';
import { AcpRuntimeBridge } from '../../sync-server/acp-runtime.js';
import { createAcpHttpHandler } from '../../sync-server/acp-http-handler.js';

export const createUserAcpPool = ({ config, log }) => {
    // userId -> { bridge, handler }
    const pool = new Map();

    const getOrCreateForUser = (userId) => {
        const uid = String(userId || '').trim();
        if (!uid) throw Object.assign(new Error('未登录'), { statusCode: 401 });

        let entry = pool.get(uid);
        if (entry) return entry;

        const userRoot = path.join(config.usersDir, uid);
        const homeDir = path.join(userRoot, 'acp-home');
        const workspaceDir = path.join(userRoot, 'acp-workspace');
        fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true, mode: 0o700 });
        fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

        const bridge = new AcpRuntimeBridge({
            dataDir: userRoot,
            homeDir,
            workspaceDir,
            probeCooldownMs: config.acpProbeCooldownMs,
            log: (...args) => log(`[user:${uid.slice(0, 8)}]`, ...args)
        });
        const handler = createAcpHttpHandler({
            acpBridge: bridge,
            log: (...args) => log(`[user:${uid.slice(0, 8)}]`, ...args),
            getCorsHeaders: (req) => buildCorsHeaders(req, config),
            mode: 'per-user-server'
        });

        entry = { bridge, handler };
        pool.set(uid, entry);
        return entry;
    };

    const disposeUser = async (userId) => {
        const uid = String(userId || '').trim();
        const entry = pool.get(uid);
        if (!entry) return;
        pool.delete(uid);
        await entry.bridge.dispose().catch(() => {});
    };

    // 定期回收长时间空闲的用户 ACP 子进程，防止内存常驻膨胀
    const reaper = setInterval(() => {
        const now = Date.now();
        for (const [uid, entry] of pool.entries()) {
            const busy = entry.bridge.activeTurnsById.size > 0
                || entry.bridge._pendingTurns > 0
                || Boolean(entry.bridge.initPromise)
                || Boolean(entry.bridge.pendingLogin);
            if (!busy && now - entry.bridge.lastActivityAt > config.acpIdleTimeoutMs) {
                disposeUser(uid).catch(() => {});
            }
        }
    }, 60_000);
    reaper.unref?.();

    const disposeAll = async () => {
        clearInterval(reaper);
        const tasks = [...pool.keys()].map(uid => disposeUser(uid));
        await Promise.all(tasks);
    };

    return {
        getOrCreateForUser,
        disposeUser,
        disposeAll,
        size: () => pool.size
    };
};
