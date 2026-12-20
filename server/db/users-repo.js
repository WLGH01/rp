// 用户、会话、邀请码与系统开关数据访问层（严格防越权）。
import crypto from 'node:crypto';
import { runTransaction } from './database.js';

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

const storageQuota = (value, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
    if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value * 1048576)) {
        throw Object.assign(new Error('媒体配额须为非负整数（MB），0 表示无限制'), { statusCode: 400 });
    }
    return value;
};

const toPublicUser = (row) => {
    if (!row) return null;
    return {
        id: row.id,
        username: row.username,
        displayName: row.display_name || row.username,
        role: row.role,
        status: row.status,
        acpEnabled: Boolean(row.acp_enabled),
        storageQuotaMb: Number(row.storage_quota_mb),
        dailyMsgLimit: Number(row.daily_msg_limit) || 0,
        createdAt: Number(row.created_at) || 0,
        updatedAt: Number(row.updated_at) || 0,
        lastLoginAt: row.last_login_at ? Number(row.last_login_at) : null
    };
};

export const createUsersRepo = (db, config) => {
    const countUsers = () => {
        const row = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
        return Number(row?.cnt) || 0;
    };

    const getSystemOption = (key, fallback) => {
        const row = db.prepare('SELECT value_json FROM system_config WHERE key = ?').get(String(key));
        if (!row) return fallback;
        try { return JSON.parse(row.value_json); } catch { return fallback; }
    };

    const setSystemOption = (key, value) => {
        const now = Date.now();
        db.prepare(`
            INSERT INTO system_config (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(String(key), JSON.stringify(value), now);
    };

    const isRegistrationOpen = () => {
        if (countUsers() === 0) return true;
        return Boolean(getSystemOption('allow_registration', config.allowRegistration));
    };

    const findUserById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(String(id || '')) || null;
    const findUserByUsername = (username) => db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim()) || null;

    const withUsage = `SELECT users.*, (SELECT COALESCE(SUM(bytes), 0) FROM media_files
        WHERE user_id = users.id) AS used_bytes FROM users`;
    const accountInfo = row => ({ ...toPublicUser(row), storageUsedBytes: Number(row.used_bytes) });
    const listUsers = () => db.prepare(withUsage + ' ORDER BY created_at ASC').all().map(accountInfo);
    const getAccountInfo = id => accountInfo(db.prepare(withUsage + ' WHERE users.id = ?').get(id));

    const validateUsername = (username) => {
        const clean = String(username || '').trim();
        if (!USERNAME_RE.test(clean)) {
            throw Object.assign(new Error('用户名需为 3-32 位字母、数字、下划线、点或连字符'), { statusCode: 400 });
        }
        return clean;
    };

    const createUser = ({ username, displayName = '', passwordHash, role = 'user', acpEnabled = false, storageQuotaMb, inviteCode = '', enforceRegistrationPolicy = false }) => {
        const cleanName = validateUsername(username);
        const cleanDisplay = String(displayName || '').trim().slice(0, 48) || cleanName;
        const now = Date.now();

        return runTransaction(db, () => {
            const total = countUsers();
            const isFirstAdmin = total === 0;
            // 公开注册必须在事务内再次校验注册策略，防止并发首账号竞态绕过关闭注册或创建多个管理员
            if (enforceRegistrationPolicy && !isFirstAdmin) {
                const open = Boolean(getSystemOption('allow_registration', config.allowRegistration));
                if (!open && !inviteCode) {
                    throw Object.assign(new Error('站点已关闭公开注册，请联系管理员创建账号或提供邀请码'), { statusCode: 403 });
                }
            }
            const finalRole = isFirstAdmin ? 'admin' : (enforceRegistrationPolicy ? 'user' : (role === 'admin' ? 'admin' : 'user'));
            const finalAcp = isFirstAdmin ? 1 : (enforceRegistrationPolicy ? 0 : (acpEnabled ? 1 : 0));
            const quota = storageQuota(storageQuotaMb, config.defaultStorageQuotaMb);

            if (findUserByUsername(cleanName)) {
                throw Object.assign(new Error('用户名已存在'), { statusCode: 409 });
            }

            let validInvite = null;
            if (!isFirstAdmin && inviteCode) {
                const inv = db.prepare('SELECT * FROM invite_codes WHERE code = ?').get(String(inviteCode).trim());
                if (!inv || inv.used_at || (inv.expires_at && inv.expires_at < now)) {
                    throw Object.assign(new Error('邀请码无效或已过期'), { statusCode: 400 });
                }
                validInvite = inv;
            }

            const id = crypto.randomUUID();
            db.prepare(`
                INSERT INTO users (id, username, display_name, password_hash, role, status, acp_enabled, storage_quota_mb, daily_msg_limit, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 0, ?, ?)
            `).run(id, cleanName, cleanDisplay, passwordHash, finalRole, finalAcp, quota, now, now);

            db.prepare(`
                INSERT INTO user_settings (user_id, settings_json, secrets_encrypted, updated_at)
                VALUES (?, '{}', '', ?)
            `).run(id, now);

            if (validInvite) {
                db.prepare('UPDATE invite_codes SET used_by = ?, used_at = ? WHERE code = ?').run(id, now, validInvite.code);
            }

            return toPublicUser(findUserById(id));
        });
    };

    const updateUserByAdmin = (userId, patch = {}) => {
        const target = findUserById(userId);
        if (!target) throw Object.assign(new Error('用户不存在'), { statusCode: 404 });

        const nextRole = patch.role === 'admin' || patch.role === 'user' ? patch.role : target.role;
        const nextStatus = patch.status === 'active' || patch.status === 'disabled' ? patch.status : target.status;
        const nextAcp = typeof patch.acpEnabled === 'boolean' ? (patch.acpEnabled ? 1 : 0) : target.acp_enabled;
        const nextQuota = storageQuota(patch.storageQuotaMb, target.storage_quota_mb);
        const nextDaily = Number.isFinite(Number(patch.dailyMsgLimit)) && Number(patch.dailyMsgLimit) >= 0
            ? Math.round(Number(patch.dailyMsgLimit))
            : target.daily_msg_limit;
        const nextDisplay = patch.displayName !== undefined
            ? (String(patch.displayName || '').trim().slice(0, 48) || target.username)
            : target.display_name;

        // 防止把最后一个活跃管理员降权或禁用导致锁死后台
        if (target.role === 'admin' && (nextRole !== 'admin' || nextStatus !== 'active')) {
            const activeAdmins = Number(db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active'").get()?.cnt) || 0;
            if (activeAdmins <= 1) {
                throw Object.assign(new Error('至少需要保留一个启用的超级管理员账号'), { statusCode: 400 });
            }
        }

        const now = Date.now();
        db.prepare(`
            UPDATE users
            SET display_name = ?, role = ?, status = ?, acp_enabled = ?, storage_quota_mb = ?, daily_msg_limit = ?, updated_at = ?
            WHERE id = ?
        `).run(nextDisplay, nextRole, nextStatus, nextAcp, nextQuota, nextDaily, now, target.id);

        if (nextStatus !== 'active') {
            revokeAllSessionsForUser(target.id);
        }
        return toPublicUser(findUserById(target.id));
    };

    const updateUserPassword = (userId, newPasswordHash, { revokeSessions = true, keepSessionId = '' } = {}) => {
        const now = Date.now();
        db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(newPasswordHash, now, String(userId));
        if (revokeSessions) {
            if (keepSessionId) {
                db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL')
                    .run(now, String(userId), String(keepSessionId));
            } else {
                revokeAllSessionsForUser(userId);
            }
        }
    };

    const touchLastLogin = (userId) => {
        db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), String(userId));
    };

    // --- 会话管理 ---
    const createSession = ({ id, userId, tokenHash, deviceLabel = '', ipAddress = '', expiresAt }) => {
        const now = Date.now();
        db.prepare(`
            INSERT INTO user_sessions (id, user_id, token_hash, device_label, ip_address, created_at, expires_at, revoked_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
        `).run(id, userId, tokenHash, String(deviceLabel || '').slice(0, 120), String(ipAddress || '').slice(0, 64), now, expiresAt);
    };

    const findActiveSession = (sessionId, tokenHash) => {
        const now = Date.now();
        return db.prepare(`
            SELECT * FROM user_sessions
            WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?
        `).get(String(sessionId || ''), String(tokenHash || ''), now) || null;
    };

    const listSessionsForUser = (userId) => {
        const now = Date.now();
        return db.prepare(`
            SELECT id, device_label, ip_address, created_at, expires_at
            FROM user_sessions
            WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
            ORDER BY created_at DESC
        `).all(String(userId), now).map(row => ({
            id: row.id,
            deviceLabel: row.device_label,
            ipAddress: row.ip_address,
            createdAt: Number(row.created_at),
            expiresAt: Number(row.expires_at)
        }));
    };

    const revokeSession = (sessionId, userId) => {
        const res = db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
            .run(Date.now(), String(sessionId), String(userId));
        return Number(res.changes) > 0;
    };

    const revokeAllSessionsForUser = (userId) => {
        db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
            .run(Date.now(), String(userId));
    };

    // --- 邀请码管理 ---
    const createInviteCode = ({ createdBy, note = '', expiresInHours = 72 }) => {
        const now = Date.now();
        const code = `RPH-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const expiresAt = expiresInHours > 0 ? now + expiresInHours * 3600 * 1000 : null;
        db.prepare(`
            INSERT INTO invite_codes (code, created_by, note, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(code, String(createdBy), String(note || '').slice(0, 120), expiresAt, now);
        return { code, note: String(note || '').slice(0, 120), expiresAt, createdAt: now, usedAt: null, usedBy: null };
    };

    const listInviteCodes = () => db.prepare(`
        SELECT i.code, i.note, i.expires_at, i.used_at, i.created_at, u.username AS used_by_username
        FROM invite_codes i
        LEFT JOIN users u ON u.id = i.used_by
        ORDER BY i.created_at DESC
        LIMIT 100
    `).all().map(row => ({
        code: row.code,
        note: row.note,
        expiresAt: row.expires_at ? Number(row.expires_at) : null,
        usedAt: row.used_at ? Number(row.used_at) : null,
        usedByUsername: row.used_by_username || '',
        createdAt: Number(row.created_at)
    }));

    const deleteInviteCode = (code) => {
        const res = db.prepare('DELETE FROM invite_codes WHERE code = ? AND used_at IS NULL').run(String(code || ''));
        return Number(res.changes) > 0;
    };

    // --- 审计日志 ---
    const writeAuditLog = ({ actorUserId, targetUserId = '', action, detail = {}, ipAddress = '' }) => {
        db.prepare(`
            INSERT INTO audit_logs (id, actor_user_id, target_user_id, action, detail_json, ip_address, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), String(actorUserId || ''), String(targetUserId || ''), String(action || ''), JSON.stringify(detail || {}), String(ipAddress || '').slice(0, 64), Date.now());
    };

    return {
        toPublicUser,
        countUsers,
        getSystemOption,
        setSystemOption,
        isRegistrationOpen,
        findUserById,
        findUserByUsername,
        listUsers,
        getAccountInfo,
        createUser,
        updateUserByAdmin,
        updateUserPassword,
        touchLastLogin,
        createSession,
        findActiveSession,
        listSessionsForUser,
        revokeSession,
        revokeAllSessionsForUser,
        createInviteCode,
        listInviteCodes,
        deleteInviteCode,
        writeAuditLog
    };
};
