// 服务端加密凭据代理转发（SSE 流式透传 + 禁止前端持有明文 API Key）。
//
// 作用：
//   各用户的第三方 API Key 以 AES-256-GCM 静态加密存储在服务端数据库中，
//   前端接口只获取脱敏状态（如 sk-••••1234），绝不向浏览器下发明文密钥。
//   当用户发起 LLM 聊天、模型列表、向量或辅助请求时，服务端按 req.user.id 解密对应
//   providerId 的密钥并直接流式透传上游响应（显式关闭输出缓冲）。

import { Readable } from 'node:stream';
import { buildCorsHeaders } from '../config.js';
import { readJsonBody, sendJson } from '../http-utils.js';

const PROXY_BODY_LIMIT = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;

const buildApiEndpoint = (baseUrl, subPath) => {
    const root = String(baseUrl || '').trim().replace(/\/+$/, '');
    const googleAiStudio = /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai$/i.test(root);
    const apiRoot = /\/v1$/i.test(root) || googleAiStudio ? root : `${root}/v1`;
    return `${apiRoot}/${String(subPath || '').replace(/^\/+/, '')}`;
};

const stripV1Suffix = (baseUrl) => String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');

const toFiniteNumber = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

const fetchJsonWithTimeout = async (targetUrl, apiKey, signal, timeoutMs = 12_000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const res = await fetch(targetUrl, {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${apiKey}`
            },
            signal: controller.signal
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
        return { ok: res.ok, status: res.status, data };
    } catch (error) {
        return { ok: false, status: 0, data: null, error: error?.message || 'network_error' };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
};

const parseDeepSeekBalancePayload = (data) => {
    if (!data || !Array.isArray(data.balance_infos) || !data.balance_infos.length) return null;
    const infos = data.balance_infos;
    const preferred = infos.find(item => String(item?.currency || '').toUpperCase() === 'CNY') || infos[0];
    const currency = String(preferred?.currency || 'CNY').toUpperCase();
    return {
        ok: true,
        supported: true,
        providerType: 'deepseek',
        currency,
        isAvailable: data.is_available !== false,
        totalBalance: toFiniteNumber(preferred?.total_balance),
        fetchedAt: Date.now()
    };
};

export const probeProviderQuota = async ({ apiUrl, providerId = '', apiKey = '', signal } = {}) => {
    const cleanUrl = validateTargetUrl(apiUrl);
    const pid = String(providerId || '').trim().toLowerCase();
    const host = (() => {
        try { return new URL(cleanUrl).hostname.toLowerCase(); } catch { return ''; }
    })();
    const originRoot = stripV1Suffix(cleanUrl);

    // DeepSeek 官方 API: GET /user/balance（仅提取总余额）
    if (pid === 'deepseek' || host.includes('deepseek.com')) {
        const res = await fetchJsonWithTimeout(`${originRoot}/user/balance`, apiKey, signal);
        const parsed = res.ok ? parseDeepSeekBalancePayload(res.data) : null;
        if (parsed) return parsed;
        if (res.status === 401 || res.status === 403) {
            return { ok: false, supported: true, providerType: 'deepseek', error: `DeepSeek 鉴权失败（HTTP ${res.status}），请检查 API Key`, fetchedAt: Date.now() };
        }
        return {
            ok: false,
            supported: true,
            providerType: 'deepseek',
            error: res.error || `DeepSeek 余额查询失败（HTTP ${res.status || '网络错误'}）`,
            fetchedAt: Date.now()
        };
    }

    return {
        ok: true,
        supported: false,
        providerType: 'openai',
        message: '当前接口不支持余额查询',
        fetchedAt: Date.now()
    };
};

const validateTargetUrl = (rawUrl) => {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        throw Object.assign(new Error('API 地址格式不合法'), { statusCode: 400 });
    }
    if (!/^https?:$/.test(parsed.protocol)) {
        throw Object.assign(new Error('仅支持 http/https 目标地址'), { statusCode: 400 });
    }
    return parsed.href;
};

export const createLlmProxyHandler = ({ config, dataRepo }) => {
    const resolveUserProviderKey = (userId, { providerId = '', explicitApiKey = '' } = {}) => {
        const cleanExplicit = String(explicitApiKey || '').trim();
        if (cleanExplicit && !cleanExplicit.includes('••••')) return cleanExplicit;
        const secrets = dataRepo.getDecryptedSecrets(userId);
        const pid = String(providerId || '').trim();
        if (pid) {
            return secrets?.apiProviderKeys?.[pid] ? String(secrets.apiProviderKeys[pid]).trim() : '';
        }
        if (secrets?.top?.apiKey) return String(secrets.top.apiKey).trim();
        return '';
    };

    return async (req, res, url, auth) => {
        if (req.method !== 'POST' || !url.pathname.startsWith('/v1/proxy/')) return false;

        const body = await readJsonBody(req, PROXY_BODY_LIMIT);
        const uid = auth.user.id;
        const corsHeaders = buildCorsHeaders(req, config);

        if (url.pathname === '/v1/proxy/quota') {
            const apiUrl = String(body?.apiUrl || '').trim();
            if (!apiUrl) return sendJson(req, res, config, 400, { ok: false, error: '请先配置 API 地址' });
            const apiKey = resolveUserProviderKey(uid, { providerId: body?.providerId, explicitApiKey: body?.apiKey });
            if (!apiKey) return sendJson(req, res, config, 400, { ok: false, error: '当前提供商未配置 API Key' });
            try {
                const quota = await probeProviderQuota({
                    apiUrl,
                    providerId: body?.providerId || '',
                    apiKey
                });
                return sendJson(req, res, config, 200, quota);
            } catch (error) {
                return sendJson(req, res, config, error?.statusCode || 502, {
                    ok: false,
                    error: error?.message || '查询 API 余额/额度失败'
                });
            }
        }

        if (url.pathname === '/v1/proxy/models') {
            const targetUrl = validateTargetUrl(buildApiEndpoint(body?.apiUrl, 'models'));
            const apiKey = resolveUserProviderKey(uid, { providerId: body?.providerId, explicitApiKey: body?.apiKey });
            if (!apiKey) return sendJson(req, res, config, 400, { ok: false, error: '当前提供商未配置 API Key' });

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 25_000);
            const t0 = performance.now();
            try {
                const upstream = await fetch(targetUrl, {
                    method: 'GET',
                    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
                    signal: controller.signal
                });
                const upstreamLatencyMs = Math.round(performance.now() - t0);
                // 连通性/延迟探测模式：拿到响应头即终止读取，避免下载数百 KB 模型列表拉高延迟
                if (body?.pingOnly) {
                    try { await upstream.body?.cancel(); } catch { }
                    return sendJson(req, res, config, upstream.ok ? 200 : upstream.status, {
                        ok: upstream.ok,
                        status: upstream.status,
                        upstreamLatencyMs
                    });
                }
                const text = await upstream.text();
                res.writeHead(upstream.status, {
                    'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                    ...corsHeaders
                });
                res.end(text);
                return true;
            } catch (error) {
                return sendJson(req, res, config, 502, { ok: false, error: `拉取模型列表失败：${error.message}` });
            } finally {
                clearTimeout(timer);
            }
        }

        if (url.pathname === '/v1/proxy/chat/completions' || url.pathname === '/v1/proxy/embeddings') {
            const subPath = url.pathname.endsWith('/embeddings') ? 'embeddings' : 'chat/completions';
            const targetUrl = validateTargetUrl(buildApiEndpoint(body?.apiUrl, subPath));
            const apiKey = resolveUserProviderKey(uid, { providerId: body?.providerId, explicitApiKey: body?.apiKey });
            if (!apiKey) return sendJson(req, res, config, 400, { ok: false, error: '当前提供商未配置 API Key' });

            const upstreamPayload = body?.payload && typeof body.payload === 'object' ? body.payload : {};
            // 兼容仍在使用旧版前端的客户端。
            if (/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions$/i.test(targetUrl)) {
                delete upstreamPayload.frequency_penalty;
                delete upstreamPayload.presence_penalty;
            }
            const isStream = Boolean(upstreamPayload.stream);
            const controller = new AbortController();
            const timeoutMs = Math.max(15_000, Math.min(600_000, Number(body?.timeoutMs) || DEFAULT_TIMEOUT_MS));
            let timedOut = false;
            const onClientClose = () => {
                if (!res.writableEnded) controller.abort();
            };
            res.on('close', onClientClose);

            let timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeoutMs);
            const touch = () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    timedOut = true;
                    controller.abort();
                }, timeoutMs);
            };

            try {
                const upstream = await fetch(targetUrl, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: isStream ? 'text/event-stream, application/json' : 'application/json',
                        Authorization: `Bearer ${apiKey}`
                    },
                    body: JSON.stringify(upstreamPayload),
                    signal: controller.signal
                });
                touch();

                const contentType = upstream.headers.get('content-type') || (isStream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8');
                res.writeHead(upstream.status, {
                    'Content-Type': contentType,
                    'Cache-Control': 'no-cache, no-store, must-revalidate',
                    ...(isStream ? { Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } : {}),
                    ...corsHeaders
                });
                res.flushHeaders?.();

                if (!upstream.body) {
                    res.end();
                    return true;
                }
                const nodeStream = Readable.fromWeb(upstream.body);
                nodeStream.on('data', (chunk) => {
                    touch();
                    if (!res.writableEnded && !res.destroyed) res.write(chunk);
                });
                await new Promise((resolve, reject) => {
                    nodeStream.on('end', resolve);
                    nodeStream.on('error', reject);
                });
                if (!res.writableEnded) res.end();
                return true;
            } catch (error) {
                if (timedOut && !res.headersSent) {
                    return sendJson(req, res, config, 504, { ok: false, error: '上游接口响应超时，请稍后重试' });
                }
                if (controller.signal.aborted) {
                    if (!res.writableEnded) res.end();
                    return true;
                }
                if (!res.headersSent) {
                    return sendJson(req, res, config, 502, { ok: false, error: `上游接口请求失败：${error.message}` });
                }
                if (!res.writableEnded) res.end();
                return true;
            } finally {
                clearTimeout(timer);
                res.off('close', onClientClose);
            }
        }

        return false;
    };
};
