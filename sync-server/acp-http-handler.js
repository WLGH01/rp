// Google Antigravity ACP 原生 HTTP 桥接路由处理器（零外部依赖）。
// 同时供 sync-server/server.js（方案一：容器内置/本机同源）与 tools/acp-bridge.mjs（方案二：电脑端局域网桥接）复用，
// 保持两套部署方式行为完全一致，且均不提供 OpenAI 兼容转发端点。

import crypto from 'node:crypto';
import { sanitizeLogText } from './acp-runtime.js';

export const ACP_PREFIX = '/v1/acp';
const ACP_CONTROL_BODY_LIMIT = 64 * 1024;
const ACP_CHAT_BODY_LIMIT = 32 * 1024 * 1024;

export const ACP_CORS_HEADERS = Object.freeze({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-RPHub-ACP-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
});

const constantTimeEqual = (a, b) => {
    const left = Buffer.from(String(a || ''), 'utf8');
    const right = Buffer.from(String(b || ''), 'utf8');
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
};

const defaultSendJson = (res, status, body, { close = false } = {}) => {
    const text = JSON.stringify(body);
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        ...ACP_CORS_HEADERS
    };
    if (close) headers.Connection = 'close';
    res.writeHead(status, headers);
    res.end(text);
};

const defaultReadJsonBody = (req, limitBytes) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
    };
    req.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > limitBytes) {
            fail(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
            req.resume();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', () => {
        if (settled) return;
        settled = true;
        try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
            reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
        }
    });
    req.on('error', error => fail(error));
});

const writeSseEvent = (res, event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

export const createAcpHttpHandler = ({
    acpBridge,
    log = (...args) => console.log(new Date().toISOString(), ...args),
    sendJson = defaultSendJson,
    readJsonBody = defaultReadJsonBody,
    getCorsHeaders = null,
    bridgeToken = '',
    mode = 'local'
}) => {
    const expectedToken = String(bridgeToken || '').trim();
    const resolveCors = (req) => (typeof getCorsHeaders === 'function' ? getCorsHeaders(req) : ACP_CORS_HEADERS);
    const respondJson = (req, res, status, body, opts) => {
        if (sendJson !== defaultSendJson) return sendJson(res, status, body, opts);
        const text = JSON.stringify(body);
        const headers = {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(text),
            'Cache-Control': 'no-store',
            ...resolveCors(req)
        };
        if (opts?.close) headers.Connection = 'close';
        res.writeHead(status, headers);
        res.end(text);
    };

    return async (req, res, url) => {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                ...resolveCors(req),
                'Access-Control-Max-Age': '86400'
            });
            return res.end();
        }

        if (expectedToken) {
            const provided = String(req.headers['x-rphub-acp-token'] || '').trim();
            if (!provided || !constantTimeEqual(provided, expectedToken)) {
                return respondJson(req, res, 401, {
                    ok: false,
                    status: 'bridge_unauthorized',
                    acpStatus: 'bridge_unauthorized',
                    error: 'ACP 桥接访问令牌无效或未填写，请核对 RPHub 设置中的「桥接访问令牌」'
                });
            }
        }

        const subPath = url.pathname.slice(ACP_PREFIX.length) || '/';

        if (req.method === 'POST' && subPath === '/proxy') {
            try {
                const body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
                const result = await acpBridge.setProxy(body?.proxy, body?.enabled);
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 500, {
                    ok: false, error: error.statusCode ? sanitizeLogText(error.message) : '代理配置保存失败'
                });
            }
        }

        if (req.method === 'GET' && subPath === '/status') {
            try {
                // 额度查询需调用官方 CLI `agy usage --json`，默认关闭，仅在前端手动点击查询时显式传 quota=1 才触发。
                const includeQuota = url.searchParams.get('quota') === '1';
                const refreshModels = url.searchParams.get('refresh') === '1';
                const forceQuota = includeQuota && (url.searchParams.get('forceQuota') === '1' || refreshModels);
                const status = await acpBridge.getStatus({ includeQuota, refreshModels, forceQuota });
                return respondJson(req, res, 200, { ...status, proxyProtocol: acpBridge.proxy?.protocol || '', proxyEnabled: Boolean(acpBridge.proxy?.enabled), bridgeMode: mode, tokenProtected: Boolean(expectedToken) });
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    status: 'error',
                    error: sanitizeLogText(error?.message || '获取 ACP 状态失败'),
                    bridgeMode: mode,
                    tokenProtected: Boolean(expectedToken)
                });
            }
        }

        if (req.method === 'GET' && subPath === '/models') {
            try {
                const refresh = url.searchParams.get('refresh') === '1';
                const data = await acpBridge.listModels({ refresh });
                return respondJson(req, res, 200, { ok: true, ...data });
            } catch (error) {
                return respondJson(req, res, error.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error.message || '获取 ACP 模型列表失败'),
                    acpStatus: error.acpStatus || 'error'
                });
            }
        }

        if (req.method === 'GET' && subPath === '/usage') {
            try {
                const period = url.searchParams.get('period') || 'today';
                const modelId = url.searchParams.get('model') || '';
                const conversationKey = url.searchParams.get('conversationKey') || '';
                const dashboard = acpBridge.getUsageDashboard({ period, modelId, conversationKey });
                return respondJson(req, res, 200, dashboard);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '获取 ACP 用量看板失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/usage/clear') {
            try {
                const result = acpBridge.clearUsageLedger();
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '清空 ACP 用量账本失败')
                });
            }
        }

        if (req.method === 'GET' && subPath === '/logs') {
            try {
                const level = url.searchParams.get('level') || 'all';
                const category = url.searchParams.get('category') || 'all';
                const limit = Number(url.searchParams.get('limit')) || 200;
                const result = acpBridge.getDiagnosticLogs({ level, category, limit });
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '获取 ACP 诊断日志失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/logs/clear') {
            try {
                const result = acpBridge.clearDiagnosticLogs();
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '清空 ACP 诊断日志失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/logs/debug') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            const result = acpBridge.setDiagnosticDebug(Boolean(body?.enabled));
            return respondJson(req, res, 200, result);
        }

        if (req.method === 'POST' && subPath === '/auth/login') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            try {
                const result = await acpBridge.authenticate({
                    methodId: body?.methodId || 'oauth-personal',
                    forceCodeFlow: Boolean(body?.forceCodeFlow)
                });
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error.message || 'Google Antigravity 授权失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/auth/complete') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            try {
                const result = await acpBridge.completeInteractiveLogin({
                    loginSessionId: body?.loginSessionId || '',
                    codeOrUrl: body?.codeOrUrl || ''
                });
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, {
                    ok: false,
                    error: sanitizeLogText(error.message || '提交官方授权码失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/auth/cancel') {
            const cancelled = acpBridge.cancelInteractiveLogin();
            return respondJson(req, res, 200, { ok: true, cancelled });
        }

        if (req.method === 'POST' && subPath === '/auth/logout') {
            try {
                const result = await acpBridge.logout();
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error.message || '退出登录失败')
                });
            }
        }

        if (req.method === 'GET' && subPath === '/sessions') {
            try {
                const sessions = typeof acpBridge.listSessions === 'function' ? acpBridge.listSessions() : [];
                return respondJson(req, res, 200, {
                    ok: true,
                    connectionEpoch: Number(acpBridge.connectionEpoch) || 0,
                    sessions
                });
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '获取 ACP 会话列表失败')
                });
            }
        }

        if (req.method === 'GET' && subPath === '/prompts') {
            try {
                const sessionId = url.searchParams.get('sessionId') || '';
                const conversationKey = url.searchParams.get('conversationKey') || '';
                const turnId = url.searchParams.get('turnId') || '';
                const data = typeof acpBridge.getPromptInspect === 'function'
                    ? acpBridge.getPromptInspect({ sessionId, conversationKey, turnId })
                    : { ok: true, sessionId: null, turns: [], source: 'empty', totalSavedTokens: 0 };
                return respondJson(req, res, 200, data);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '读取 ACP 提示词检视数据失败')
                });
            }
        }

        if (req.method === 'GET' && subPath === '/prompt-layers') {
            try {
                const data = typeof acpBridge.getPromptLayers === 'function'
                    ? acpBridge.getPromptLayers()
                    : { ok: true, config: null };
                return respondJson(req, res, 200, data);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '读取三层提示词编排失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/prompt-layers') {
            let body = {};
            try {
                body = await readJsonBody(req, 512 * 1024);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            try {
                const data = acpBridge.savePromptLayers(body?.config || body);
                return respondJson(req, res, 200, data);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 400, {
                    ok: false,
                    code: error?.code || '',
                    error: sanitizeLogText(error?.message || '保存三层提示词编排失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/prompt-layers/trigger') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            try {
                const data = acpBridge.triggerPromptLayerTail(body?.enabled !== false);
                return respondJson(req, res, 200, data);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 400, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '预约下轮尾部提醒失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/keepalive-now') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            try {
                const data = acpBridge.setKeepAliveNow(body?.enabled !== false, body?.conversationKey);
                return respondJson(req, res, 200, data);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 400, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '预约下轮立刻保活失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/reconnect') {
            try {
                const result = await acpBridge.reconnect();
                return respondJson(req, res, 200, result);
            } catch (error) {
                return respondJson(req, res, error?.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || '重连 ACP 子进程失败')
                });
            }
        }

        if (req.method === 'POST' && subPath === '/sessions/reset') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            const result = await acpBridge.resetSession(body?.conversationKey || '');
            return respondJson(req, res, 200, result);
        }

        if (req.method === 'POST' && subPath === '/cancel') {
            let body = {};
            try {
                body = await readJsonBody(req, ACP_CONTROL_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message });
            }
            const cancelled = acpBridge.cancelTurn(body?.turnId || '');
            return respondJson(req, res, 200, { ok: true, cancelled });
        }

        if (req.method === 'POST' && subPath === '/chat') {
            let body;
            try {
                body = await readJsonBody(req, ACP_CHAT_BODY_LIMIT);
            } catch (error) {
                return respondJson(req, res, error.statusCode || 400, { ok: false, error: error.message }, { close: error.statusCode === 413 });
            }

            if (!Array.isArray(body?.messages) || !body.messages.length) {
                return respondJson(req, res, 400, { ok: false, error: '缺少对话上下文 messages' });
            }

            const stream = body.stream !== false;
            const turnId = String(body.turnId || crypto.randomUUID()).slice(0, 100);
            const controller = new AbortController();
            const onClientClose = () => {
                if (!res.writableEnded) controller.abort();
            };
            res.on('close', onClientClose);

            const startedAt = Date.now();
            if (stream) {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache, no-store, must-revalidate',
                    Connection: 'keep-alive',
                    'X-Accel-Buffering': 'no',
                    ...resolveCors(req)
                });
                res.flushHeaders?.();
                // 定期发送 SSE 注释心跳，防止长思考期间被反代/路由器/浏览器断连。
                const heartbeatTimer = setInterval(() => {
                    if (!res.writableEnded && !res.destroyed) {
                        res.write(': ping\n\n');
                    }
                }, 15000);

                try {
                    const result = await acpBridge.runChatTurn({
                        turnId,
                        conversationKey: body.conversationKey,
                        model: body.model,
                        messages: body.messages,
                        reasoningEffort: body.reasoningEffort,
                        assistantName: body.assistantName,
                        chatLabel: body.chatLabel,
                        resetSession: Boolean(body.resetSession),
                        sessionPolicy: String(body.sessionPolicy || ''),
                        deduplicateTrailingNotes: Boolean(body.deduplicateTrailingNotes),
                        bodyTarget: body.bodyTarget,
                        trailingDedupMode: String(body.trailingDedupMode || ''),
                        trailingRefreshInterval: Number(body.trailingRefreshInterval) || 0,
                        compatAssistantPrefill: Boolean(body.compatAssistantPrefill),
                        timeoutMs: body.timeoutMs,
                        signal: controller.signal,
                        onEvent: (event) => {
                            if (event.type === 'session') writeSseEvent(res, 'session', event);
                            else if (event.type === 'chunked') writeSseEvent(res, 'chunked', event);
                            else if (event.type === 'thought') writeSseEvent(res, 'thought', { text: event.text });
                            else if (event.type === 'text') writeSseEvent(res, 'text', { text: event.text });
                            else if (event.type === 'usage') writeSseEvent(res, 'usage', { usage: event.usage });
                            else if (event.type === 'context_usage') writeSseEvent(res, 'context_usage', { used: event.used, size: event.size });
                        }
                    });
                    log(`[ACP] 对话完成 turn=${turnId} model=${result.modelId} reused=${result.sessionReused} ms=${Date.now() - startedAt}`);
                    writeSseEvent(res, 'done', {
                        turnId: result.turnId,
                        sessionId: result.sessionId,
                        shortSessionId: result.shortSessionId,
                        sessionReused: result.sessionReused,
                        sessionResumed: Boolean(result.sessionResumed),
                        modelId: result.modelId,
                        stopReason: result.stopReason,
                        usage: result.usage,
                        ttftMs: result.ttftMs,
                        generationMs: result.generationMs,
                        elapsedMs: result.elapsedMs,
                        tokensPerSec: result.tokensPerSec,
                        contextUsage: result.contextUsage,
                        freshnessHint: result.freshnessHint || null,
                        turnMode: result.turnMode,
                        sessionRecreated: result.sessionRecreated,
                        recreateReason: result.recreateReason,
                        prefixChanged: result.prefixChanged,
                        chunkCount: result.chunkCount,
                        promptBytes: result.promptBytes
                    });
                } catch (error) {
                    if (error?.cancelled || controller.signal.aborted) {
                        writeSseEvent(res, 'done', {
                            turnId,
                            stopReason: 'cancelled',
                            usage: error?.partial?.usage || null
                        });
                    } else {
                        log(`[ACP] 对话失败 turn=${turnId}: ${sanitizeLogText(error?.message || error)}`);
                        writeSseEvent(res, 'error', {
                            error: sanitizeLogText(error?.message || 'ACP 对话失败'),
                            code: error?.code || '',
                            statusCode: error?.statusCode || 502
                        });
                    }
                } finally {
                    clearInterval(heartbeatTimer);
                    res.off('close', onClientClose);
                    if (!res.writableEnded) res.end();
                }
                return;
            }

            try {
                const result = await acpBridge.runChatTurn({
                    turnId,
                    conversationKey: body.conversationKey,
                    model: body.model,
                    messages: body.messages,
                    reasoningEffort: body.reasoningEffort,
                    assistantName: body.assistantName,
                    chatLabel: body.chatLabel,
                    resetSession: Boolean(body.resetSession),
                    sessionPolicy: String(body.sessionPolicy || ''),
                    deduplicateTrailingNotes: Boolean(body.deduplicateTrailingNotes),
                    bodyTarget: body.bodyTarget,
                    trailingDedupMode: String(body.trailingDedupMode || ''),
                    trailingRefreshInterval: Number(body.trailingRefreshInterval) || 0,
                    compatAssistantPrefill: Boolean(body.compatAssistantPrefill),
                    timeoutMs: body.timeoutMs,
                    signal: controller.signal
                });
                log(`[ACP] 对话完成(非流式) turn=${turnId} model=${result.modelId} reused=${result.sessionReused} ms=${Date.now() - startedAt}`);
                return respondJson(req, res, 200, { ok: true, ...result });
            } catch (error) {
                if (error?.cancelled || controller.signal.aborted) {
                    return respondJson(req, res, 499, { ok: false, cancelled: true, error: '已停止生成' });
                }
                log(`[ACP] 对话失败(非流式) turn=${turnId}: ${sanitizeLogText(error?.message || error)}`);
                return respondJson(req, res, error.statusCode || 502, {
                    ok: false,
                    error: sanitizeLogText(error?.message || 'ACP 对话失败'),
                    code: error?.code || ''
                });
            } finally {
                res.off('close', onClientClose);
            }
        }

        return respondJson(req, res, 404, { ok: false, error: 'ACP 接口不存在' });
    };
};
