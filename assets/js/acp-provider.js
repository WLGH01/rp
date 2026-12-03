// Native Google Antigravity ACP Provider for RPHub.
// Directly speaks to RPHub's native ACP bridge (/api/v1/acp/*) without any OpenAI API translation layer.
(function () {
    const ACP_PROVIDER_ID = 'antigravity-acp';
    const DEFAULT_ACP_ENDPOINT = '/api/v1/acp';
    const DEFAULT_TIMEOUT_MS = 120000;
    const CONTROL_TIMEOUT_MS = 15000;
    const LOGIN_TIMEOUT_MS = 180000;

    const isAcpProviderId = (id) => String(id || '').trim() === ACP_PROVIDER_ID;

    const resolveAcpBaseUrl = (endpoint) => {
        const raw = String(endpoint || '').trim();
        if (!raw) return DEFAULT_ACP_ENDPOINT;
        return raw.replace(/\/+$/, '');
    };

    const generateTurnId = () => {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return `acp_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
    };

    const createAbortError = (message = '已停止生成') => {
        if (typeof DOMException === 'function') return new DOMException(message, 'AbortError');
        const err = new Error(message);
        err.name = 'AbortError';
        return err;
    };

    const translateAcpError = (message, statusCode = 0, code = '') => {
        const raw = String(message || '').trim();
        const lower = raw.toLowerCase();
        if (code === 'ENOENT' || lower.includes('未检测到官方 antigravity cli')) {
            return raw || '未检测到官方 Antigravity CLI（agy），请先安装 Google Antigravity CLI';
        }
        if (statusCode === 401 || lower.includes('unauthenticated') || lower.includes('尚未登录') || lower.includes('授权')) {
            return raw || 'Google Antigravity 尚未登录或授权已过期，请在设置中点击登录完成官方授权';
        }
        if (statusCode === 404) {
            return '本地 ACP 桥接服务未就绪（/api/v1/acp 返回 404），请确认已启动同步与 ACP 桥接服务';
        }
        if (statusCode === 504 || lower.includes('timeout') || lower.includes('超时')) {
            return 'Antigravity ACP 响应超时，请稍后重试';
        }
        if (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('load failed')) {
            return '无法连接到本地 Antigravity ACP 桥接服务，请确认 RPHub 服务正在运行';
        }
        return raw || `Antigravity ACP 请求失败（HTTP ${statusCode || '未知'}）`;
    };

    const fetchControlJson = async (url, { method = 'GET', body, timeoutMs = CONTROL_TIMEOUT_MS, signal } = {}) => {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
        const onAbort = () => controller.abort();
        if (signal?.aborted) controller.abort();
        else signal?.addEventListener('abort', onAbort, { once: true });

        try {
            const response = await fetch(url, {
                method,
                headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: controller.signal
            });
            const rawText = await response.text();
            let data = null;
            try {
                data = rawText ? JSON.parse(rawText) : null;
            } catch (_) {
                data = null;
            }
            if (!response.ok) {
                const err = new Error(translateAcpError(data?.error || rawText, response.status, data?.code));
                err.statusCode = response.status;
                err.acpStatus = data?.acpStatus || '';
                throw err;
            }
            return data || {};
        } catch (error) {
            if (timedOut && !signal?.aborted) {
                const timeoutErr = new Error('Antigravity ACP 响应超时，请稍后重试');
                timeoutErr.name = 'TimeoutError';
                throw timeoutErr;
            }
            if (error?.name === 'AbortError') throw error;
            if (!error?.statusCode) {
                const wrapped = new Error(translateAcpError(error?.message || error));
                wrapped.cause = error;
                throw wrapped;
            }
            throw error;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
    };

    const fetchStatus = ({ endpoint = '', includeQuota = true, refresh = false, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const query = `?quota=${includeQuota ? '1' : '0'}${refresh ? '&refresh=1' : ''}`;
        return fetchControlJson(`${base}/status${query}`, { method: 'GET', timeoutMs: 25000, signal });
    };

    const fetchModels = async ({ endpoint = '', refresh = false, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const data = await fetchControlJson(`${base}/models${refresh ? '?refresh=1' : ''}`, {
            method: 'GET',
            timeoutMs: 30000,
            signal
        });
        const models = Array.isArray(data?.models) ? data.models : [];
        return {
            models: models.map(item => ({
                id: String(item.id || item.modelId || '').trim(),
                name: String(item.name || item.id || item.modelId || '').trim()
            })).filter(item => item.id),
            currentModelId: String(data?.currentModelId || ''),
            configOptions: Array.isArray(data?.configOptions) ? data.configOptions : [],
            tier: data?.tier || null,
            runtime: data?.runtime || null
        };
    };

    const startLogin = ({ endpoint = '', methodId = 'oauth-personal', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/auth/login`, {
            method: 'POST',
            body: { methodId },
            timeoutMs: LOGIN_TIMEOUT_MS,
            signal
        });
    };

    const logout = ({ endpoint = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/auth/logout`, {
            method: 'POST',
            body: {},
            timeoutMs: 20000,
            signal
        });
    };

    const resetSession = ({ endpoint = '', conversationKey = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/sessions/reset`, {
            method: 'POST',
            body: { conversationKey },
            timeoutMs: 10000,
            signal
        });
    };

    const sendCancel = (base, turnId) => {
        if (!turnId) return;
        fetch(`${base}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ turnId })
        }).catch(() => {});
    };

    /**
     * 适配 RPHub 现有 Provider 调用契约：
     *   输入：{ endpoint, model, messages, reasoningEffort, conversationKey, assistantName,
     *          resetSession, stream, timeoutMs, signal, onBeforeRequest, onDelta, onUsage, onSession }
     *   返回：{ content, reasoning, toolCalls: [], assistantMessage: null, usage, finishReason, isStream,
     *          acpSessionId, acpSessionReused }
     */
    const requestChatCompletion = async (options = {}) => {
        const startedAt = Date.now();
        const base = resolveAcpBaseUrl(options.endpoint);
        const turnId = generateTurnId();
        const stream = options.stream !== false;
        const idleTimeoutMs = Math.max(5000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);

        const result = {
            content: '',
            reasoning: '',
            toolCalls: [],
            assistantMessage: null,
            usage: null,
            finishReason: null,
            isStream: false,
            acpSessionId: '',
            acpSessionReused: false
        };

        options.onBeforeRequest?.();

        const controller = new AbortController();
        let timedOut = false;
        let idleTimer = null;
        const touch = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                timedOut = true;
                sendCancel(base, turnId);
                controller.abort();
            }, idleTimeoutMs);
        };

        const onUserAbort = () => {
            sendCancel(base, turnId);
            controller.abort();
        };

        if (options.signal?.aborted) {
            throw createAbortError('Generation cancelled by user');
        }
        options.signal?.addEventListener('abort', onUserAbort, { once: true });
        touch();

        let receivedPayload = false;
        try {
            const response = await fetch(`${base}/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: stream ? 'text/event-stream, application/json' : 'application/json'
                },
                body: JSON.stringify({
                    turnId,
                    conversationKey: String(options.conversationKey || 'default'),
                    model: String(options.model || ''),
                    messages: Array.isArray(options.messages) ? options.messages : [],
                    reasoningEffort: String(options.reasoningEffort || ''),
                    assistantName: String(options.assistantName || ''),
                    resetSession: Boolean(options.resetSession),
                    stream,
                    timeoutMs: idleTimeoutMs
                }),
                signal: controller.signal
            });
            touch();

            if (!response.ok) {
                const rawText = await response.text();
                let payload = null;
                try { payload = JSON.parse(rawText); } catch (_) { }
                throw new Error(translateAcpError(payload?.error || rawText, response.status, payload?.code));
            }

            const contentType = String(response.headers.get('content-type') || '').toLowerCase();
            if (!contentType.includes('text/event-stream')) {
                const rawText = await response.text();
                const data = rawText ? JSON.parse(rawText) : {};
                if (data.ok === false) {
                    throw new Error(translateAcpError(data.error, response.status, data.code));
                }
                receivedPayload = true;
                result.isStream = false;
                result.content = String(data.content || '');
                result.reasoning = String(data.reasoning || '');
                result.usage = data.usage || null;
                result.finishReason = data.stopReason || 'end_turn';
                result.acpSessionId = String(data.sessionId || '');
                result.acpSessionReused = Boolean(data.sessionReused);
                if (result.acpSessionId) {
                    options.onSession?.({
                        sessionId: result.acpSessionId,
                        reused: result.acpSessionReused,
                        modelId: String(data.modelId || options.model || '')
                    });
                }
                return result;
            }

            result.isStream = true;
            let pendingContent = '';
            let pendingReasoning = '';
            let flushPromise = Promise.resolve();
            let streamError = null;
            let currentEvent = 'message';
            let dataLines = [];
            let buffer = '';

            const flush = () => {
                if (!pendingContent && !pendingReasoning) return;
                const delta = { content: pendingContent, reasoning: pendingReasoning };
                pendingContent = '';
                pendingReasoning = '';
                flushPromise = flushPromise.then(() => options.onDelta?.(delta));
                flushPromise.catch(() => {});
            };

            const dispatchEvent = () => {
                if (!dataLines.length) {
                    currentEvent = 'message';
                    return;
                }
                const rawPayload = dataLines.join('\n').trim();
                const eventName = currentEvent;
                currentEvent = 'message';
                dataLines = [];
                if (!rawPayload) return;

                let payload;
                try {
                    payload = JSON.parse(rawPayload);
                } catch (_) {
                    return;
                }

                if (eventName === 'session') {
                    result.acpSessionId = String(payload.sessionId || '');
                    result.acpSessionReused = Boolean(payload.reused);
                    options.onSession?.(payload);
                    return;
                }
                if (eventName === 'thought') {
                    const text = String(payload.text || '');
                    if (text) {
                        receivedPayload = true;
                        result.reasoning += text;
                        pendingReasoning += text;
                    }
                    return;
                }
                if (eventName === 'text') {
                    const text = String(payload.text || '');
                    if (text) {
                        receivedPayload = true;
                        result.content += text;
                        pendingContent += text;
                    }
                    return;
                }
                if (eventName === 'usage') {
                    receivedPayload = true;
                    result.usage = payload.usage || result.usage;
                    return;
                }
                if (eventName === 'done') {
                    receivedPayload = true;
                    result.finishReason = payload.stopReason || result.finishReason || 'end_turn';
                    if (payload.usage) result.usage = payload.usage;
                    if (payload.sessionId) result.acpSessionId = String(payload.sessionId);
                    if (typeof payload.sessionReused === 'boolean') result.acpSessionReused = payload.sessionReused;
                    return;
                }
                if (eventName === 'error') {
                    streamError = new Error(translateAcpError(payload.error, payload.statusCode, payload.code));
                }
            };

            const readLine = (line) => {
                if (!line.trim()) {
                    dispatchEvent();
                    return;
                }
                if (line.startsWith('event:')) {
                    currentEvent = line.slice(6).trim() || 'message';
                } else if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).replace(/^ /, ''));
                }
            };

            const feed = (text) => {
                buffer += text;
                const lines = buffer.split(/\r\n|\n|\r(?!$)/);
                buffer = lines.pop() || '';
                lines.forEach(readLine);
            };

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const interval = setInterval(flush, 60);
            try {
                while (true) {
                    const chunk = await reader.read();
                    touch();
                    if (chunk.done) break;
                    feed(decoder.decode(chunk.value, { stream: true }));
                    if (streamError) break;
                }
                feed(decoder.decode());
                if (buffer.trim()) readLine(buffer.replace(/\r$/, ''));
                dispatchEvent();
            } finally {
                clearInterval(interval);
                try { await reader.cancel(); } catch (_) { }
                try { reader.releaseLock(); } catch (_) { }
                flush();
                await flushPromise;
            }

            if (streamError) throw streamError;
            if (options.signal?.aborted) throw createAbortError('Generation cancelled by user');
            if (!receivedPayload && !result.content && !result.reasoning) {
                throw new Error('Antigravity ACP 未返回有效内容，请检查授权状态后重试');
            }
            return result;
        } catch (error) {
            if (timedOut && !options.signal?.aborted) {
                const timeoutErr = new Error('Antigravity ACP 响应超时，请稍后重试');
                timeoutErr.name = 'TimeoutError';
                throw timeoutErr;
            }
            if (options.signal?.aborted || error?.name === 'AbortError') {
                throw createAbortError('Generation cancelled by user');
            }
            throw error;
        } finally {
            clearTimeout(idleTimer);
            options.signal?.removeEventListener('abort', onUserAbort);
            if (receivedPayload) {
                options.onUsage?.(result.usage, {
                    isStream: result.isStream,
                    durationMs: Date.now() - startedAt,
                    outputCharacters: result.content.length + result.reasoning.length
                });
            }
        }
    };

    window.RPHubAcpProvider = Object.freeze({
        ACP_PROVIDER_ID,
        DEFAULT_ACP_ENDPOINT,
        isAcpProviderId,
        resolveAcpBaseUrl,
        translateAcpError,
        fetchStatus,
        fetchModels,
        startLogin,
        logout,
        resetSession,
        requestChatCompletion
    });
})();
