// RPHub 服务端集中配置与反向代理/CORS 辅助模块（零外部依赖）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const parseBool = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
};

const parseOrigins = (raw) => String(raw || '')
    .split(',')
    .map(item => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const ensureSecretKey = (dataDir) => {
    const envSecret = String(process.env.APP_SECRET_KEY || '').trim();
    if (envSecret && envSecret.length >= 16) return envSecret;

    fs.mkdirSync(dataDir, { recursive: true });
    const secretFile = path.join(dataDir, '.secret.key');
    try {
        const existing = fs.readFileSync(secretFile, 'utf8').trim();
        if (existing.length >= 32) return existing;
    } catch { }

    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, `${generated}\n`, { mode: 0o600 });
    try { fs.chmodSync(secretFile, 0o600); } catch { }
    return generated;
};

const ensureCardvaultSyncKey = (dataDir) => {
    const envKey = String(process.env.CARDVAULT_SYNC_API_KEY || process.env.RPHUB_SYNC_API_KEY || '').trim();
    if (envKey) return envKey;

    fs.mkdirSync(dataDir, { recursive: true });
    const keyFile = path.join(dataDir, '.cardvault_sync_key');
    try {
        const existing = fs.readFileSync(keyFile, 'utf8').trim();
        if (existing.length >= 16) return existing;
    } catch { }

    const generated = `rph_sync_${crypto.randomBytes(24).toString('hex')}`;
    fs.writeFileSync(keyFile, `${generated}\n`, { mode: 0o600 });
    try { fs.chmodSync(keyFile, 0o600); } catch { }
    return generated;
};

export const loadConfig = (overrides = {}) => {
    const dataDir = path.resolve(overrides.dataDir || process.env.DATA_DIR || '/data');
    const port = Number(overrides.port ?? process.env.PORT) || 3000;
    const host = String(overrides.host ?? process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';
    const secretKey = overrides.secretKey || ensureSecretKey(dataDir);
    const corsOrigins = parseOrigins(overrides.corsOrigins ?? process.env.CORS_ORIGINS ?? '');
    const trustProxy = parseBool(overrides.trustProxy ?? process.env.TRUST_PROXY, true);
    const allowRegistration = parseBool(overrides.allowRegistration ?? process.env.ALLOW_REGISTRATION, false);
    const sessionTtlDays = Math.max(1, Math.min(365, Number(overrides.sessionTtlDays ?? process.env.SESSION_TTL_DAYS) || 30));
    const defaultStorageQuotaMb = Number(overrides.defaultStorageQuotaMb ?? process.env.DEFAULT_STORAGE_QUOTA_MB ?? 0);
    if (!Number.isSafeInteger(defaultStorageQuotaMb * 1048576) || !Number.isInteger(defaultStorageQuotaMb) || defaultStorageQuotaMb < 0) {
        throw new Error('DEFAULT_STORAGE_QUOTA_MB must be a non-negative integer in MB');
    }
    const acpIdleTimeoutMs = Math.max(60_000, Number(overrides.acpIdleTimeoutMs ?? process.env.ACP_IDLE_TIMEOUT_MS) || 10 * 60 * 1000);
    const acpProbeCooldownMs = Math.max(5_000, Number(overrides.acpProbeCooldownMs ?? process.env.ACP_PROBE_COOLDOWN_MS) || 60 * 1000);
    const cardvaultSyncApiKey = overrides.cardvaultSyncApiKey !== undefined
        ? String(overrides.cardvaultSyncApiKey || '').trim()
        : ensureCardvaultSyncKey(dataDir);
    const cardvaultSyncUser = String(overrides.cardvaultSyncUser ?? process.env.CARDVAULT_SYNC_USER ?? '').trim();
    const autoBackupEnabled = parseBool(overrides.autoBackupEnabled ?? process.env.AUTO_BACKUP_ENABLED, true);
    const autoBackupKeep = Math.max(1, Math.min(30, Math.round(Number(overrides.autoBackupKeep ?? process.env.AUTO_BACKUP_KEEP) || 3)));
    const autoBackupStartupDelayMs = overrides.autoBackupStartupDelayMs !== undefined
        ? Math.max(0, Number(overrides.autoBackupStartupDelayMs) || 0)
        : 15_000;
    const autoBackupCheckIntervalMs = overrides.autoBackupCheckIntervalMs !== undefined
        ? Math.max(10_000, Number(overrides.autoBackupCheckIntervalMs) || 60 * 60 * 1000)
        : 60 * 60 * 1000;

    return Object.freeze({
        port,
        host,
        dataDir,
        dbPath: path.join(dataDir, 'rphub.db'),
        usersDir: path.join(dataDir, 'users'),
        logsDir: path.join(dataDir, 'logs'),
        backupsDir: path.join(dataDir, 'backups'),
        secretKey,
        corsOrigins,
        trustProxy,
        allowRegistration,
        sessionTtlMs: sessionTtlDays * 24 * 60 * 60 * 1000,
        defaultStorageQuotaMb,
        acpIdleTimeoutMs,
        acpProbeCooldownMs,
        cardvaultSyncApiKey,
        cardvaultSyncUser,
        autoBackupEnabled,
        autoBackupKeep,
        autoBackupStartupDelayMs,
        autoBackupCheckIntervalMs,
        cookieName: 'rphub_session',
        maxJsonBodyBytes: 64 * 1024 * 1024
    });
};

export const getClientIp = (req, config) => {
    if (config.trustProxy) {
        // 优先使用反代覆写的 X-Real-IP，防止客户端伪造 X-Forwarded-For 左侧地址绕过限流
        const realIp = String(req.headers['x-real-ip'] || '').trim();
        if (realIp) return realIp.slice(0, 64);
        const parts = String(req.headers['x-forwarded-for'] || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        if (parts.length) return parts[parts.length - 1].slice(0, 64);
    }
    return String(req.socket?.remoteAddress || '').slice(0, 64);
};

export const isSecureRequest = (req, config) => {
    if (req.socket?.encrypted) return true;
    if (config.trustProxy) {
        const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase();
        if (proto === 'https') return true;
    }
    return false;
};

export const buildCorsHeaders = (req, config) => {
    const origin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
    if (!origin) return {};
    const allowed = config.corsOrigins.includes('*')
        ? origin
        : (config.corsOrigins.includes(origin) ? origin : '');
    if (!allowed) return {};
    return {
        'Access-Control-Allow-Origin': allowed,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-RPHub-Client-Id, If-Match',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        Vary: 'Origin'
    };
};
