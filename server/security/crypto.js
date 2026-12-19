// 密码哈希（scrypt）、JWT（HS256）、AES-256-GCM 敏感凭据静态加密与脱敏工具（纯 Node 内置 crypto）。
import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export const hashPassword = (password) => new Promise((resolve, reject) => {
    const raw = String(password ?? '');
    if (raw.length < 6) return reject(new Error('密码长度至少需要 6 位'));
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(raw, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, derived) => {
        if (err) return reject(err);
        resolve(`scrypt:${salt}:${derived.toString('hex')}`);
    });
});

export const verifyPassword = (password, storedHash) => new Promise((resolve) => {
    const parts = String(storedHash || '').split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return resolve(false);
    const [, salt, hexHash] = parts;
    const expected = Buffer.from(hexHash, 'hex');
    crypto.scrypt(String(password ?? ''), salt, expected.length, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, derived) => {
        if (err || derived.length !== expected.length) return resolve(false);
        resolve(crypto.timingSafeEqual(derived, expected));
    });
});

const base64UrlEncode = (input) => Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

const base64UrlDecode = (input) => {
    const normalized = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 ? '='.repeat(4 - (normalized.length % 4)) : '';
    return Buffer.from(normalized + pad, 'base64');
};

const deriveSubKey = (masterSecret, purpose) => crypto
    .createHmac('sha256', String(masterSecret || ''))
    .update(`rphub:v1:${purpose}`)
    .digest();

export const signJwt = (payload, secretKey, expiresInSeconds = 30 * 24 * 3600) => {
    const now = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = base64UrlEncode(JSON.stringify({
        ...payload,
        iat: now,
        exp: now + Math.max(60, Number(expiresInSeconds) || 3600)
    }));
    const signingKey = deriveSubKey(secretKey, 'jwt-hs256');
    const sig = base64UrlEncode(
        crypto.createHmac('sha256', signingKey).update(`${header}.${body}`).digest()
    );
    return `${header}.${body}.${sig}`;
};

export const verifyJwt = (token, secretKey) => {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const signingKey = deriveSubKey(secretKey, 'jwt-hs256');
    const expected = crypto.createHmac('sha256', signingKey).update(`${header}.${body}`).digest();
    const actual = base64UrlDecode(sig);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    try {
        const parsed = JSON.parse(base64UrlDecode(body).toString('utf8'));
        const now = Math.floor(Date.now() / 1000);
        if (!parsed || typeof parsed !== 'object' || (parsed.exp && parsed.exp < now)) return null;
        return parsed;
    } catch {
        return null;
    }
};

export const sha256Hex = (value) => crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');

// --- AES-256-GCM 静态加密 ---
export const encryptJson = (data, secretKey) => {
    const key = deriveSubKey(secretKey, 'secrets-aes-256-gcm');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(data ?? {}), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
};

export const decryptJson = (encoded, secretKey) => {
    const raw = String(encoded || '').trim();
    if (!raw) return {};
    const parts = raw.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') return {};
    try {
        const key = deriveSubKey(secretKey, 'secrets-aes-256-gcm');
        const iv = Buffer.from(parts[1], 'base64');
        const tag = Buffer.from(parts[2], 'base64');
        const ciphertext = Buffer.from(parts[3], 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        const parsed = JSON.parse(decrypted.toString('utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

export const maskSecret = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (raw.length <= 6) return '••••••';
    return `${raw.slice(0, 3)}••••${raw.slice(-4)}`;
};

// 识别脱敏占位符，防止前端把占位符原样写回覆盖真实加密密钥。
export const isMaskedPlaceholder = (value) => typeof value === 'string' && value.includes('••••');

// 从 RPHub settings 对象中剥离所有敏感凭据，返回 { publicSettings, secrets }。
// 全部凭据落盘时均以 AES-256-GCM 静态加密存于 secrets_encrypted（settings_json 中不留明文）。
// 其中：
//   - apiKey / apiProviderKeys 由服务端 /v1/proxy/chat/completions 代理代发，绝不向前端回传明文；
//   - CLIENT_DIRECT_SECRET_KEYS（生图 / TTS / 局域网 ACP 桥接令牌）由浏览器直连对应服务，
//     在已登录用户拉取自己的 /v1/settings 时从 secrets_encrypted 解密回填，避免刷新或更新镜像后变空。
export const CLIENT_DIRECT_SECRET_KEYS = [
    'imageGenKey',
    'naiOfficialToken',
    'langbaiToken',
    'ttsMinimaxKey',
    'ttsNovelKey',
    'ttsNovelToken',
    'ttsMimoKey',
    'ttsHubKey',
    'acpRemoteToken'
];

const TOP_LEVEL_SECRET_KEYS = [
    'apiKey',
    ...CLIENT_DIRECT_SECRET_KEYS
];

const CLIENT_DIRECT_SECRET_SET = new Set(CLIENT_DIRECT_SECRET_KEYS);

export const splitSettingsAndSecrets = (incomingSettings = {}, existingSecrets = {}) => {
    const publicSettings = incomingSettings && typeof incomingSettings === 'object'
        ? JSON.parse(JSON.stringify(incomingSettings))
        : {};
    const secrets = {
        top: { ...(existingSecrets?.top || {}) },
        apiProviderKeys: { ...(existingSecrets?.apiProviderKeys || {}) },
        ...(existingSecrets?.imageEndpointKeys ? { imageEndpointKeys: { ...existingSecrets.imageEndpointKeys } } : {})
    };

    for (const key of TOP_LEVEL_SECRET_KEYS) {
        if (Object.prototype.hasOwnProperty.call(publicSettings, key)) {
            const val = publicSettings[key];
            if (val === null) {
                delete secrets.top[key];
            } else if (typeof val === 'string' && val.trim() && !isMaskedPlaceholder(val)) {
                secrets.top[key] = val.trim();
            } else if (val === '' && CLIENT_DIRECT_SECRET_SET.has(key)) {
                // 客户端直连类密钥在界面输入框中已回填，用户主动清空时同步清除
                delete secrets.top[key];
            }
            delete publicSettings[key];
        }
    }

    if (publicSettings.apiProviderKeys && typeof publicSettings.apiProviderKeys === 'object' && !Array.isArray(publicSettings.apiProviderKeys)) {
        for (const [providerId, val] of Object.entries(publicSettings.apiProviderKeys)) {
            if (val === null) {
                delete secrets.apiProviderKeys[providerId];
            } else if (typeof val === 'string' && val.trim() && !isMaskedPlaceholder(val)) {
                secrets.apiProviderKeys[providerId] = val.trim();
            }
        }
        delete publicSettings.apiProviderKeys;
    }

    if (Array.isArray(publicSettings.savedImageEndpoints)) {
        secrets.imageEndpointKeys = { ...(existingSecrets?.imageEndpointKeys || {}) };
        publicSettings.savedImageEndpoints = publicSettings.savedImageEndpoints.map((ep) => {
            if (!ep || typeof ep !== 'object') return ep;
            const copy = { ...ep };
            const epId = String(copy.id || '').trim();
            if (Object.prototype.hasOwnProperty.call(copy, 'key')) {
                const rawKey = copy.key;
                if ((rawKey === null || rawKey === '') && epId) {
                    delete secrets.imageEndpointKeys[epId];
                } else if (epId && typeof rawKey === 'string' && rawKey.trim() && !isMaskedPlaceholder(rawKey)) {
                    secrets.imageEndpointKeys[epId] = rawKey.trim();
                }
                copy.key = '';
            }
            return copy;
        });
    }

    const incomingTopApiKey = (
        typeof incomingSettings?.apiKey === 'string'
        && incomingSettings.apiKey.trim()
        && !isMaskedPlaceholder(incomingSettings.apiKey)
    ) ? incomingSettings.apiKey.trim() : '';

    // 仅当本次请求显式提交了新的顶层 apiKey 时，才同步到当前 activeProviderId；
    // 绝不把历史遗留的 secrets.top.apiKey 跨提供商污染到用户仅浏览/切换过的 openrouter / siliconflow 等提供商。
    const activeProviderId = String(publicSettings.apiProviderId || '').trim();
    if (activeProviderId && incomingTopApiKey && !secrets.apiProviderKeys[activeProviderId]) {
        secrets.apiProviderKeys[activeProviderId] = incomingTopApiKey;
    }

    return { publicSettings, secrets };
};

/**
 * 为已认证的所属用户回填浏览器直连所需的生图 / TTS / 远程桥接密钥；
 * 绝不回填 LLM apiKey / apiProviderKeys（由服务端代理代发）。
 */
export const hydrateClientDirectSecrets = (publicSettings = {}, secrets = {}) => {
    const out = publicSettings && typeof publicSettings === 'object'
        ? JSON.parse(JSON.stringify(publicSettings))
        : {};
    for (const key of CLIENT_DIRECT_SECRET_KEYS) {
        const val = String(secrets?.top?.[key] || '').trim();
        if (val) out[key] = val;
    }
    if (Array.isArray(out.savedImageEndpoints) && secrets?.imageEndpointKeys && typeof secrets.imageEndpointKeys === 'object') {
        out.savedImageEndpoints = out.savedImageEndpoints.map((ep) => {
            if (!ep || typeof ep !== 'object') return ep;
            const epId = String(ep.id || '').trim();
            const storedKey = epId ? String(secrets.imageEndpointKeys[epId] || '').trim() : '';
            return storedKey ? { ...ep, key: storedKey } : ep;
        });
    }
    return out;
};

export const applyClearSecrets = (secrets, clearList = []) => {
    const next = {
        top: { ...(secrets?.top || {}) },
        apiProviderKeys: { ...(secrets?.apiProviderKeys || {}) },
        ...(secrets?.imageEndpointKeys ? { imageEndpointKeys: { ...secrets.imageEndpointKeys } } : {})
    };
    for (const item of Array.isArray(clearList) ? clearList : []) {
        const key = String(item || '').trim();
        if (!key) continue;
        if (key.startsWith('apiProviderKeys.')) {
            delete next.apiProviderKeys[key.slice('apiProviderKeys.'.length)];
        } else if (key.startsWith('imageEndpointKeys.')) {
            if (next.imageEndpointKeys) {
                delete next.imageEndpointKeys[key.slice('imageEndpointKeys.'.length)];
            }
        } else {
            delete next.top[key];
        }
    }
    return next;
};

/**
 * 构造下发给前端的脱敏凭据状态：绝不下发任何明文密钥！
 */
export const buildMaskedSecretSummary = (secrets = {}) => {
    const top = {};
    for (const key of TOP_LEVEL_SECRET_KEYS) {
        const val = String(secrets?.top?.[key] || '').trim();
        top[key] = { configured: Boolean(val), masked: maskSecret(val) };
    }
    const apiProviderKeys = {};
    for (const [providerId, val] of Object.entries(secrets?.apiProviderKeys || {})) {
        const clean = String(val || '').trim();
        apiProviderKeys[providerId] = { configured: Boolean(clean), masked: maskSecret(clean) };
    }
    return { top, apiProviderKeys };
};
