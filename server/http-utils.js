// HTTP 请求体解析、JSON/Cookie 响应与鉴权中间件辅助工具（零外部依赖）。
import { StringDecoder } from 'node:string_decoder';
import { buildCorsHeaders, isSecureRequest } from './config.js';
import { sha256Hex, verifyJwt } from './security/crypto.js';

export const parseCookies = (cookieHeader = '') => {
    const out = {};
    for (const part of String(cookieHeader || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const key = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (!key) continue;
        try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
    }
    return out;
};

export const buildSessionCookie = (req, config, token, maxAgeSeconds) => {
    const secure = isSecureRequest(req, config) ? '; Secure' : '';
    const maxAge = (maxAgeSeconds !== null && maxAgeSeconds !== undefined && Number.isFinite(maxAgeSeconds))
        ? `; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
        : '';
    return `${config.cookieName}=${encodeURIComponent(token || '')}; Path=/; HttpOnly; SameSite=Lax${maxAge}${secure}`;
};

export const sendJson = (req, res, config, status, body, extraHeaders = {}) => {
    if (res.writableEnded || res.destroyed) return;
    return sendSerializedJson(req, res, config, status, JSON.stringify(body), extraHeaders);
};

export const sendSerializedJson = (req, res, config, status, text, extraHeaders = {}) => {
    if (res.writableEnded || res.destroyed) return;
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        ...buildCorsHeaders(req, config),
        ...extraHeaders
    };
    res.writeHead(status, headers);
    res.end(text);
};

export const readJsonBody = (req, limitBytes = 16 * 1024 * 1024) => new Promise((resolve, reject) => {
    // 按字节计限，分块解码跨包 UTF-8，避免原始块和拼接后的 Buffer 同时驻留。
    const decoder = new StringDecoder('utf8');
    let text = '';
    let size = 0;
    let settled = false;
    const fail = (error) => {
        if (settled) return;
        settled = true;
        text = '';
        reject(error);
    };
    req.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > limitBytes) {
            fail(Object.assign(new Error('请求体超过大小限制'), { statusCode: 413 }));
            req.resume();
            return;
        }
        text += decoder.write(chunk);
    });
    req.on('end', () => {
        if (settled) return;
        settled = true;
        const raw = (text + decoder.end()).trim();
        text = '';
        if (!raw) return resolve({});
        try {
            resolve(JSON.parse(raw));
        } catch {
            reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
        }
    });
    req.on('error', fail);
});

export const extractRequestToken = (req, config) => {
    const auth = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(auth)) {
        return auth.replace(/^Bearer\s+/i, '').trim();
    }
    const cookies = parseCookies(req.headers.cookie || '');
    return String(cookies[config.cookieName] || '').trim();
};

export const authenticateRequest = (req, config, usersRepo) => {
    const token = extractRequestToken(req, config);
    if (!token) return null;
    const claims = verifyJwt(token, config.secretKey);
    if (!claims?.sub || !claims?.sid) return null;

    const session = usersRepo.findActiveSession(claims.sid, sha256Hex(token));
    if (!session || session.user_id !== claims.sub) return null;

    const user = usersRepo.findUserById(claims.sub);
    if (!user || user.status !== 'active') return null;
    return { user, session, token };
};
