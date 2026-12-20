// 认证（注册/登录/登出/改密/会话）与管理员账号管理路由（含首账号超级管理员、公开注册开关与邀请码）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getClientIp } from '../config.js';
import { buildSessionCookie, readJsonBody, sendJson } from '../http-utils.js';
import { hashPassword, sha256Hex, signJwt, verifyPassword } from '../security/crypto.js';

const AUTH_BODY_LIMIT = 64 * 1024;

export const createAuthAdminHandler = ({ config, usersRepo, eventBus, acpPool }) => {
    const getCardvaultSyncKey = () => String(
        usersRepo.getSystemOption('cardvault_sync_api_key', '') || config.cardvaultSyncApiKey || ''
    ).trim();

    const persistCardvaultSyncKey = (nextKey) => {
        usersRepo.setSystemOption('cardvault_sync_api_key', nextKey);
        try {
            if (config.dataDir) {
                fs.mkdirSync(config.dataDir, { recursive: true });
                const keyFile = path.join(config.dataDir, '.cardvault_sync_key');
                fs.writeFileSync(keyFile, `${nextKey}\n`, { mode: 0o600 });
                try { fs.chmodSync(keyFile, 0o600); } catch { }
            }
        } catch { }
    };

    const authAttempts = new Map(); // ip -> { count, resetAt }
    const checkAuthRateLimit = (ip, maxAttempts = 20, windowMs = 15 * 60 * 1000) => {
        const now = Date.now();
        const key = String(ip || 'unknown');
        let entry = authAttempts.get(key);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            authAttempts.set(key, entry);
        }
        entry.count += 1;
        if (authAttempts.size > 5000) {
            for (const [k, v] of authAttempts.entries()) {
                if (v.resetAt <= now) authAttempts.delete(k);
            }
        }
        return entry.count <= maxAttempts;
    };

    const issueSessionResponse = (req, res, user, deviceLabel = '', { rememberMe = true } = {}) => {
        const sessionId = crypto.randomUUID();
        const ttlMs = rememberMe ? config.sessionTtlMs : Math.min(config.sessionTtlMs, 24 * 60 * 60 * 1000);
        const ttlSec = Math.floor(ttlMs / 1000);
        const token = signJwt({ sub: user.id, sid: sessionId, role: user.role }, config.secretKey, ttlSec);
        usersRepo.createSession({
            id: sessionId,
            userId: user.id,
            tokenHash: sha256Hex(token),
            deviceLabel: deviceLabel || String(req.headers['user-agent'] || '').slice(0, 100),
            ipAddress: getClientIp(req, config),
            expiresAt: Date.now() + ttlMs
        });
        usersRepo.touchLastLogin(user.id);
        return sendJson(req, res, config, 200, {
            ok: true,
            user,
            token,
            sessionId,
            rememberMe: Boolean(rememberMe)
        }, {
            'Set-Cookie': buildSessionCookie(req, config, token, rememberMe ? ttlSec : null)
        });
    };

    const handlePublicAuth = async (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/auth/bootstrap') {
            const count = usersRepo.countUsers();
            return sendJson(req, res, config, 200, {
                ok: true,
                initialized: count > 0,
                allowRegistration: usersRepo.isRegistrationOpen(),
                needsFirstAdmin: count === 0
            });
        }

        if (req.method === 'POST' && url.pathname === '/v1/auth/register') {
            if (!checkAuthRateLimit(getClientIp(req, config))) {
                return sendJson(req, res, config, 429, { ok: false, error: '尝试过于频繁，请 15 分钟后再试' });
            }
            const body = await readJsonBody(req, AUTH_BODY_LIMIT);
            const isFirstAdmin = usersRepo.countUsers() === 0;
            const inviteCode = String(body?.inviteCode || '').trim();
            if (!isFirstAdmin && !usersRepo.isRegistrationOpen() && !inviteCode) {
                return sendJson(req, res, config, 403, {
                    ok: false,
                    error: '站点已关闭公开注册，请联系管理员创建账号或提供邀请码'
                });
            }
            const passwordHash = await hashPassword(body?.password);
            const user = usersRepo.createUser({
                username: body?.username,
                displayName: body?.displayName,
                passwordHash,
                role: 'user',
                acpEnabled: false,
                inviteCode,
                enforceRegistrationPolicy: true
            });
            const becameBootstrapAdmin = user.role === 'admin';
            usersRepo.writeAuditLog({
                actorUserId: user.id,
                targetUserId: user.id,
                action: becameBootstrapAdmin ? 'bootstrap_admin' : 'register',
                detail: { username: user.username, viaInvite: Boolean(inviteCode) },
                ipAddress: getClientIp(req, config)
            });
            return issueSessionResponse(req, res, user, body?.deviceLabel, { rememberMe: body?.rememberMe !== false });
        }

        if (req.method === 'POST' && url.pathname === '/v1/auth/login') {
            if (!checkAuthRateLimit(getClientIp(req, config))) {
                return sendJson(req, res, config, 429, { ok: false, error: '尝试过于频繁，请 15 分钟后再试' });
            }
            const body = await readJsonBody(req, AUTH_BODY_LIMIT);
            const row = usersRepo.findUserByUsername(body?.username);
            if (!row) {
                return sendJson(req, res, config, 401, { ok: false, error: '用户名或密码错误' });
            }
            const ok = await verifyPassword(body?.password, row.password_hash);
            if (!ok) {
                return sendJson(req, res, config, 401, { ok: false, error: '用户名或密码错误' });
            }
            if (row.status !== 'active') {
                return sendJson(req, res, config, 403, { ok: false, error: '该账号已被管理员禁用' });
            }
            const user = usersRepo.toPublicUser(row);
            usersRepo.writeAuditLog({
                actorUserId: user.id,
                targetUserId: user.id,
                action: 'login',
                ipAddress: getClientIp(req, config)
            });
            return issueSessionResponse(req, res, user, body?.deviceLabel, { rememberMe: body?.rememberMe !== false });
        }

        return false;
    };

    const handleAuthedAuth = async (req, res, url, auth) => {
        if (req.method === 'GET' && url.pathname === '/v1/auth/me') {
            return sendJson(req, res, config, 200, {
                ok: true,
                user: usersRepo.getAccountInfo(auth.user.id),
                currentSessionId: auth.session.id,
                sessions: usersRepo.listSessionsForUser(auth.user.id),
                system: {
                    allowRegistration: usersRepo.isRegistrationOpen()
                }
            });
        }

        if (req.method === 'POST' && url.pathname === '/v1/auth/logout') {
            usersRepo.revokeSession(auth.session.id, auth.user.id);
            return sendJson(req, res, config, 200, { ok: true }, {
                'Set-Cookie': buildSessionCookie(req, config, '', 0)
            });
        }

        if (req.method === 'POST' && url.pathname === '/v1/auth/password') {
            if (!checkAuthRateLimit(`pwd:${auth.user.id}:${getClientIp(req, config)}`, 10)) {
                return sendJson(req, res, config, 429, { ok: false, error: '尝试过于频繁，请 15 分钟后再试' });
            }
            const body = await readJsonBody(req, AUTH_BODY_LIMIT);
            const verified = await verifyPassword(body?.currentPassword, auth.user.password_hash);
            if (!verified) {
                return sendJson(req, res, config, 400, { ok: false, error: '当前密码不正确' });
            }
            const newHash = await hashPassword(body?.newPassword);
            usersRepo.updateUserPassword(auth.user.id, newHash, {
                revokeSessions: true,
                keepSessionId: auth.session.id
            });
            usersRepo.writeAuditLog({
                actorUserId: auth.user.id,
                targetUserId: auth.user.id,
                action: 'change_password',
                ipAddress: getClientIp(req, config)
            });
            return sendJson(req, res, config, 200, { ok: true });
        }

        if (req.method === 'DELETE' && url.pathname.startsWith('/v1/auth/sessions/')) {
            const sid = url.pathname.slice('/v1/auth/sessions/'.length);
            const revoked = usersRepo.revokeSession(sid, auth.user.id);
            return sendJson(req, res, config, 200, { ok: true, revoked });
        }

        // --- 管理员接口（强制 RBAC 校验）---
        if (url.pathname.startsWith('/v1/admin/')) {
            if (auth.user.role !== 'admin') {
                return sendJson(req, res, config, 403, { ok: false, error: '仅管理员可执行此操作' });
            }

            if (req.method === 'GET' && url.pathname === '/v1/admin/users') {
                return sendJson(req, res, config, 200, {
                    ok: true,
                    users: usersRepo.listUsers(),
                    invites: usersRepo.listInviteCodes(),
                    system: {
                        allowRegistration: usersRepo.isRegistrationOpen(),
                        activeAcpUsers: acpPool.size(),
                        defaultStorageQuotaMb: config.defaultStorageQuotaMb,
                        cardvaultSyncApiKey: getCardvaultSyncKey()
                    }
                });
            }

            if (req.method === 'POST' && url.pathname === '/v1/admin/users') {
                const body = await readJsonBody(req, AUTH_BODY_LIMIT);
                const passwordHash = await hashPassword(body?.password);
                const created = usersRepo.createUser({
                    username: body?.username,
                    displayName: body?.displayName,
                    passwordHash,
                    role: body?.role === 'admin' ? 'admin' : 'user',
                    acpEnabled: Boolean(body?.acpEnabled),
                    storageQuotaMb: body?.storageQuotaMb
                });
                usersRepo.writeAuditLog({
                    actorUserId: auth.user.id,
                    targetUserId: created.id,
                    action: 'admin_create_user',
                    detail: { username: created.username, role: created.role, acpEnabled: created.acpEnabled },
                    ipAddress: getClientIp(req, config)
                });
                return sendJson(req, res, config, 201, { ok: true, user: created });
            }

            if (req.method === 'PATCH' && url.pathname === '/v1/admin/system') {
                const body = await readJsonBody(req, AUTH_BODY_LIMIT);
                if (typeof body?.allowRegistration === 'boolean') {
                    usersRepo.setSystemOption('allow_registration', body.allowRegistration);
                    usersRepo.writeAuditLog({
                        actorUserId: auth.user.id,
                        action: 'admin_toggle_registration',
                        detail: { allowRegistration: body.allowRegistration },
                        ipAddress: getClientIp(req, config)
                    });
                }
                if (body?.rotateCardvaultSyncKey === true) {
                    const nextKey = `rph_sync_${crypto.randomBytes(24).toString('hex')}`;
                    persistCardvaultSyncKey(nextKey);
                    usersRepo.writeAuditLog({
                        actorUserId: auth.user.id,
                        action: 'admin_rotate_cardvault_sync_key',
                        detail: { preview: `${nextKey.slice(0, 10)}...` },
                        ipAddress: getClientIp(req, config)
                    });
                } else if (typeof body?.cardvaultSyncApiKey === 'string') {
                    const trimmed = body.cardvaultSyncApiKey.trim();
                    if (trimmed.length < 12 || trimmed.length > 256) {
                        return sendJson(req, res, config, 400, {
                            ok: false,
                            error: '同步密钥长度需为 12-256 位'
                        });
                    }
                    persistCardvaultSyncKey(trimmed);
                    usersRepo.writeAuditLog({
                        actorUserId: auth.user.id,
                        action: 'admin_update_cardvault_sync_key',
                        detail: { length: trimmed.length },
                        ipAddress: getClientIp(req, config)
                    });
                }
                return sendJson(req, res, config, 200, {
                    ok: true,
                    system: {
                        allowRegistration: usersRepo.isRegistrationOpen(),
                        cardvaultSyncApiKey: getCardvaultSyncKey()
                    }
                });
            }

            if (req.method === 'POST' && url.pathname === '/v1/admin/invites') {
                const body = await readJsonBody(req, AUTH_BODY_LIMIT);
                const invite = usersRepo.createInviteCode({
                    createdBy: auth.user.id,
                    note: body?.note || '',
                    expiresInHours: Number(body?.expiresInHours ?? 72)
                });
                usersRepo.writeAuditLog({
                    actorUserId: auth.user.id,
                    action: 'admin_create_invite',
                    detail: { code: invite.code },
                    ipAddress: getClientIp(req, config)
                });
                return sendJson(req, res, config, 201, { ok: true, invite });
            }

            if (req.method === 'DELETE' && url.pathname.startsWith('/v1/admin/invites/')) {
                const code = decodeURIComponent(url.pathname.slice('/v1/admin/invites/'.length));
                const deleted = usersRepo.deleteInviteCode(code);
                return sendJson(req, res, config, 200, { ok: true, deleted });
            }

            const resetMatch = /^\/v1\/admin\/users\/([^/]+)\/reset-password$/.exec(url.pathname);
            if (req.method === 'POST' && resetMatch) {
                const targetId = decodeURIComponent(resetMatch[1]);
                const target = usersRepo.findUserById(targetId);
                if (!target) return sendJson(req, res, config, 404, { ok: false, error: '用户不存在' });
                const body = await readJsonBody(req, AUTH_BODY_LIMIT);
                const newHash = await hashPassword(body?.newPassword);
                usersRepo.updateUserPassword(targetId, newHash, { revokeSessions: true });
                eventBus.disconnectUser(targetId);
                usersRepo.writeAuditLog({
                    actorUserId: auth.user.id,
                    targetUserId: targetId,
                    action: 'admin_reset_password',
                    ipAddress: getClientIp(req, config)
                });
                return sendJson(req, res, config, 200, { ok: true });
            }

            const userMatch = /^\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
            if (req.method === 'PATCH' && userMatch) {
                const targetId = decodeURIComponent(userMatch[1]);
                const body = await readJsonBody(req, AUTH_BODY_LIMIT);
                const updated = usersRepo.updateUserByAdmin(targetId, body || {});
                if (updated.status !== 'active') {
                    eventBus.disconnectUser(targetId);
                    await acpPool.disposeUser(targetId);
                } else if (!updated.acpEnabled) {
                    await acpPool.disposeUser(targetId);
                }
                usersRepo.writeAuditLog({
                    actorUserId: auth.user.id,
                    targetUserId: targetId,
                    action: 'admin_update_user',
                    detail: body || {},
                    ipAddress: getClientIp(req, config)
                });
                return sendJson(req, res, config, 200, { ok: true, user: updated });
            }

            return sendJson(req, res, config, 404, { ok: false, error: '管理接口不存在' });
        }

        return false;
    };

    return { handlePublicAuth, handleAuthedAuth };
};
