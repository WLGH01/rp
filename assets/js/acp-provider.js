// Native Google Antigravity ACP Provider for RPHub.
// Directly speaks to RPHub's native ACP bridge (/api/v1/acp/* or desktop LAN bridge)
// without any OpenAI API translation layer.
(function () {
    // 仅统计副本，先去掉思考中的示例标签，再选取正文。
    const countBodyHan = (text) => {
        const clean = String(text || '')
            .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
            .replace(/<(thinking|think|thought|cot|reasoning|analysis|UpdateVariable|MvuUpdate|VariableUpdate|statusblock|status|details|script|style|acp_summary|tool_call|tool_result)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
            .replace(/<(推演|思考|状态栏|变量更新)>[\s\S]*?(?:<\/\1>|$)/g, '')
            .replace(/image###[\s\S]*?(?:###|$)/gi, '')
            .replace(/<(pic|image|img)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
            .replace(/!\[[^\]]*\]\([^)]*\)/g, '');
        const sections = [...clean.matchAll(/<content\b[^>]*>([\s\S]*?)(?:<\/content\s*>|$)/gi)];
        const body = sections.length ? sections.map(m => m[1]).join('\n') : clean;
        return (body.replace(/<\/?[a-z][^>]*>/gi, '').match(/\p{Unified_Ideograph}/gu) || []).length;
    };

    const ACP_PROVIDER_ID = 'antigravity-acp';
    const DEFAULT_ACP_ENDPOINT = '/api/v1/acp';
    const DEFAULT_TIMEOUT_MS = 300000;
    const CONTROL_TIMEOUT_MS = 30000;
    const LOGIN_TIMEOUT_MS = 180000;

    const AUTH_METHOD_LABELS = Object.freeze({
        'oauth-personal': '使用 Google 个人账号登录',
        'oauth-business': '使用 Gemini Enterprise 企业账号登录',
        'gemini-api-key': '使用 Gemini API 密钥',
        'agent-platform': '使用 Gemini Enterprise Agent Platform（ADC）'
    });

    const isAcpProviderId = (id) => String(id || '').trim() === ACP_PROVIDER_ID;

    const getAuthMethodLabel = (method) => {
        const id = typeof method === 'string' ? method : String(method?.id || '').trim();
        if (AUTH_METHOD_LABELS[id]) return AUTH_METHOD_LABELS[id];
        if (method && typeof method === 'object' && method.name) return String(method.name);
        return id || AUTH_METHOD_LABELS['oauth-personal'];
    };

    const resolveAcpBaseUrl = (endpoint) => {
        const raw = String(endpoint || '').trim();
        if (!raw) return DEFAULT_ACP_ENDPOINT;
        return raw.replace(/\/+$/, '');
    };

    const normalizeAcpRemoteUrl = (endpoint) => {
        let raw = String(endpoint || '').trim();
        if (!raw) return '';
        if (!/^https?:\/\//i.test(raw) && !raw.startsWith('/')) {
            raw = `http://${raw}`;
        }
        raw = raw.replace(/\/+$/, '');
        if (/\/v1\/acp$/i.test(raw) || /\/acp$/i.test(raw)) return raw;
        return `${raw}/v1/acp`;
    };

    const resolveAcpConnection = ({ mode = 'local', localEndpoint = '', remoteUrl = '', remoteToken = '' } = {}) => {
        if (String(mode || 'local') === 'remote') {
            return {
                mode: 'remote',
                endpoint: normalizeAcpRemoteUrl(remoteUrl),
                bridgeToken: String(remoteToken || '').trim()
            };
        }
        return {
            mode: 'local',
            endpoint: resolveAcpBaseUrl(localEndpoint),
            bridgeToken: ''
        };
    };

    const isSameOriginUrl = (targetUrl) => {
        const raw = String(targetUrl || '').trim();
        if (raw.startsWith('/')) return true;
        try {
            return typeof window !== 'undefined' && new URL(raw, window.location?.href).origin === window.location?.origin;
        } catch {
            return false;
        }
    };

    const buildBridgeHeaders = (baseHeaders = {}, bridgeToken = '') => {
        const headers = { ...baseHeaders };
        const token = String(bridgeToken || '').trim();
        if (token) headers['X-RPHub-ACP-Token'] = token;
        return headers;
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

    const translateAcpError = (message, statusCode = 0, code = '', acpStatus = '') => {
        const raw = String(message || '').trim();
        const lower = raw.toLowerCase();
        if (acpStatus === 'bridge_unauthorized' || lower.includes('桥接访问令牌')) {
            return raw || 'ACP 桥接访问令牌无效或未填写，请核对设置中的「桥接访问令牌」';
        }
        if (code === 'ENOENT' || lower.includes('未检测到官方 antigravity cli')) {
            return raw || '未检测到官方 Antigravity CLI（agy），请更新内置 agy 的容器镜像，或切换到「方案二：电脑端局域网桥接」';
        }
        if (lower.includes('no browser is available') || lower.includes('no graphical display')) {
            return '当前运行环境没有桌面浏览器（如 Unraid / Docker），请使用「授权码方式登录」或在容器终端运行 agy acp --login';
        }
        if (statusCode === 401 || lower.includes('unauthenticated') || lower.includes('尚未登录') || lower.includes('授权')) {
            return raw || 'Google Antigravity 尚未登录或授权已过期，请在设置中完成官方授权';
        }
        if (statusCode === 404) {
            return 'ACP 桥接服务未就绪（返回 404），请确认服务已更新并正确配置了 /api/v1/acp 或远程桥接地址';
        }
        if (lower.includes('content safety filter') || lower.includes('prohibited use policy') || lower.includes('could not be submitted')) {
            return '内容被模型上游安全过滤器拦截（常见于 Claude 下开启破限/NSFW 提示词），请关闭敏感预设或切换至 Gemini 模型后重试';
        }
        if (statusCode === 429 || lower.includes('resource_exhausted') || lower.includes('code 429') || lower.includes('http 429') || lower.includes('too many requests')) {
            return 'Google Antigravity 返回 429（RESOURCE_EXHAUSTED）：可能是当前模型瞬时限流，或预设/提示词触发了 Google 上游过滤（即使剩余额度未归零也可能出现），请稍后重试或切换模型/精简预设';
        }
        if (code === 'ACP_MODEL_UNAVAILABLE' || statusCode === 503 || lower.includes('model unavailable')) {
            return 'Google Antigravity 上游模型暂时不可用并已熔断重试循环，请稍后重试或切换其他模型';
        }
        if (statusCode === 504 || lower.includes('timeout') || lower.includes('超时')) {
            const stageMatch = raw.match(/（([^）]+)）/);
            return stageMatch
                ? `Antigravity ACP 响应超时（${stageMatch[1]}），请稍后重试`
                : 'Antigravity ACP 响应超时，请稍后重试';
        }
        if (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('load failed')) {
            return '无法连接到 Antigravity ACP 桥接服务，请确认本地/电脑端桥接进程正在运行、地址可达且防火墙已放行';
        }
        return raw || `Antigravity ACP 请求失败（HTTP ${statusCode || '未知'}）`;
    };

    const fetchControlJson = async (url, { method = 'GET', body, bridgeToken = '', timeoutMs = CONTROL_TIMEOUT_MS, signal } = {}) => {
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
            const headers = buildBridgeHeaders(
                body === undefined
                    ? { Accept: 'application/json' }
                    : { 'Content-Type': 'application/json', Accept: 'application/json' },
                bridgeToken
            );
            const response = await fetch(url, {
                method,
                ...(isSameOriginUrl(url) ? { credentials: 'same-origin' } : {}),
                headers,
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
                const err = new Error(translateAcpError(data?.error || rawText, response.status, data?.code, data?.acpStatus));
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

    const fetchStatus = ({ endpoint = '', bridgeToken = '', includeQuota = false, refresh = false, forceQuota = false, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const query = `?quota=${includeQuota ? '1' : '0'}${refresh ? '&refresh=1' : ''}${includeQuota && forceQuota ? '&forceQuota=1' : ''}`;
        return fetchControlJson(`${base}/status${query}`, { method: 'GET', bridgeToken, timeoutMs: 45000, signal });
    };

    const fetchModels = async ({ endpoint = '', bridgeToken = '', refresh = false, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const data = await fetchControlJson(`${base}/models${refresh ? '?refresh=1' : ''}`, {
            method: 'GET',
            bridgeToken,
            timeoutMs: 45000,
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

    const setProxy = ({ endpoint, bridgeToken, proxy, enabled }) => fetchControlJson(
        resolveAcpBaseUrl(endpoint) + '/proxy',
        { method: 'POST', bridgeToken, body: { proxy, enabled }, timeoutMs: 15000 }
    );

    const startLogin = ({ endpoint = '', bridgeToken = '', methodId = 'oauth-personal', forceCodeFlow = false, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/auth/login`, {
            method: 'POST',
            bridgeToken,
            body: { methodId, forceCodeFlow: Boolean(forceCodeFlow) },
            timeoutMs: LOGIN_TIMEOUT_MS,
            signal
        });
    };

    const completeLogin = ({ endpoint = '', bridgeToken = '', loginSessionId = '', codeOrUrl = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/auth/complete`, {
            method: 'POST',
            bridgeToken,
            body: { loginSessionId, codeOrUrl },
            timeoutMs: 45000,
            signal
        });
    };

    const cancelLogin = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/auth/cancel`, {
            method: 'POST',
            bridgeToken,
            body: {},
            timeoutMs: 10000,
            signal
        });
    };

    const logout = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/auth/logout`, {
            method: 'POST',
            bridgeToken,
            body: {},
            timeoutMs: 20000,
            signal
        });
    };

    const resetSession = ({ endpoint = '', bridgeToken = '', conversationKey = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/sessions/reset`, {
            method: 'POST',
            bridgeToken,
            body: { conversationKey },
            timeoutMs: 10000,
            signal
        });
    };

    const reconnect = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/reconnect`, {
            method: 'POST',
            bridgeToken,
            body: {},
            timeoutMs: 35000,
            signal
        });
    };

    const fetchSessions = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/sessions`, {
            method: 'GET',
            bridgeToken,
            timeoutMs: 10000,
            signal
        });
    };

    const fetchPromptInspect = ({ endpoint = '', bridgeToken = '', sessionId = '', conversationKey = '', turnId = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const params = new URLSearchParams();
        if (sessionId) params.set('sessionId', String(sessionId));
        if (conversationKey) params.set('conversationKey', String(conversationKey));
        if (turnId) params.set('turnId', String(turnId));
        const qs = params.toString();
        return fetchControlJson(`${base}/prompts${qs ? `?${qs}` : ''}`, {
            method: 'GET',
            bridgeToken,
            timeoutMs: 15000,
            signal
        });
    };

    const fetchPromptLayers = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/prompt-layers`, {
            method: 'GET',
            bridgeToken,
            timeoutMs: 10000,
            signal
        });
    };

    const savePromptLayers = ({ endpoint = '', bridgeToken = '', config, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/prompt-layers`, {
            method: 'POST',
            bridgeToken,
            body: { config },
            timeoutMs: 15000,
            signal
        });
    };

    const triggerPromptLayerTail = ({ endpoint = '', bridgeToken = '', enabled = true, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/prompt-layers/trigger`, {
            method: 'POST',
            bridgeToken,
            body: { enabled: Boolean(enabled) },
            timeoutMs: 10000,
            signal
        });
    };

    const setKeepAliveNow = ({ endpoint = '', bridgeToken = '', enabled = true, conversationKey = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/keepalive-now`, {
            method: 'POST',
            bridgeToken,
            body: { enabled: Boolean(enabled), conversationKey },
            timeoutMs: 10000,
            signal
        });
    };

    const fetchUsageDashboard = ({ endpoint = '', bridgeToken = '', period = 'today', model = '', conversationKey = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const params = new URLSearchParams();
        if (period) params.set('period', String(period));
        if (model) params.set('model', String(model));
        if (conversationKey) params.set('conversationKey', String(conversationKey));
        const qs = params.toString();
        return fetchControlJson(`${base}/usage${qs ? `?${qs}` : ''}`, {
            method: 'GET',
            bridgeToken,
            timeoutMs: 15000,
            signal
        });
    };

    const clearUsageLedger = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/usage/clear`, {
            method: 'POST',
            bridgeToken,
            body: {},
            timeoutMs: 10000,
            signal
        });
    };

    const fetchDiagnosticLogs = ({ endpoint = '', bridgeToken = '', level = 'all', category = 'all', limit = 200, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        const params = new URLSearchParams();
        if (level) params.set('level', String(level));
        if (category) params.set('category', String(category));
        if (limit) params.set('limit', String(limit));
        const qs = params.toString();
        return fetchControlJson(`${base}/logs${qs ? `?${qs}` : ''}`, {
            method: 'GET',
            bridgeToken,
            timeoutMs: 10000,
            signal
        });
    };

    const clearDiagnosticLogs = ({ endpoint = '', bridgeToken = '', signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/logs/clear`, {
            method: 'POST',
            bridgeToken,
            body: {},
            timeoutMs: 10000,
            signal
        });
    };

    const setDiagnosticDebug = ({ endpoint = '', bridgeToken = '', enabled = false, signal } = {}) => {
        const base = resolveAcpBaseUrl(endpoint);
        return fetchControlJson(`${base}/logs/debug`, {
            method: 'POST',
            bridgeToken,
            body: { enabled: Boolean(enabled) },
            timeoutMs: 10000,
            signal
        });
    };

    const sendCancel = (base, turnId, bridgeToken = '') => {
        if (!turnId) return;
        const cancelUrl = `${base}/cancel`;
        fetch(cancelUrl, {
            method: 'POST',
            ...(isSameOriginUrl(cancelUrl) ? { credentials: 'same-origin' } : {}),
            headers: buildBridgeHeaders({ 'Content-Type': 'application/json' }, bridgeToken),
            body: JSON.stringify({ turnId })
        }).catch(() => {});
    };

    /**
     * 适配 RPHub 现有 Provider 调用契约：
     *   输入：{ endpoint, bridgeToken, model, messages, reasoningEffort, conversationKey, assistantName,
     *          resetSession, stream, timeoutMs, signal, onBeforeRequest, onDelta, onUsage, onSession }
     *   返回：{ content, reasoning, toolCalls: [], assistantMessage: null, usage, finishReason, isStream,
     *          acpSessionId, acpSessionReused }
     */
    const requestChatCompletion = async (options = {}) => {
        const startedAt = Date.now();
        const base = resolveAcpBaseUrl(options.endpoint);
        const bridgeToken = String(options.bridgeToken || '').trim();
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
            shortSessionId: '',
            acpSessionReused: false,
            acpSessionResumed: false,
            ttftMs: null,
            generationMs: null,
            tokensPerSec: null,
            contextUsage: null,
            freshnessHint: null,
            turnMode: '',
            sessionRecreated: false,
            recreateReason: '',
            prefixChanged: false,
            chunkCount: 1,
            promptBytes: null
        };

        options.onBeforeRequest?.();

        const controller = new AbortController();
        let timedOut = false;
        let firstTokenAt = 0;
        let idleTimer = null;
        const touch = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                timedOut = true;
                sendCancel(base, turnId, bridgeToken);
                controller.abort();
            }, idleTimeoutMs);
        };

        const onUserAbort = () => {
            sendCancel(base, turnId, bridgeToken);
            controller.abort();
        };

        if (options.signal?.aborted) {
            throw createAbortError('Generation cancelled by user');
        }
        options.signal?.addEventListener('abort', onUserAbort, { once: true });
        touch();

        let receivedPayload = false;
        try {
            const chatUrl = `${base}/chat`;
            const response = await fetch(chatUrl, {
                method: 'POST',
                ...(isSameOriginUrl(chatUrl) ? { credentials: 'same-origin' } : {}),
                headers: buildBridgeHeaders({
                    'Content-Type': 'application/json',
                    Accept: stream ? 'text/event-stream, application/json' : 'application/json'
                }, bridgeToken),
                body: JSON.stringify({
                    turnId,
                    conversationKey: String(options.conversationKey || 'default'),
                    model: String(options.model || ''),
                    messages: Array.isArray(options.messages) ? options.messages : [],
                    reasoningEffort: String(options.reasoningEffort || ''),
                    assistantName: String(options.assistantName || ''),
                    chatLabel: String(options.chatLabel || ''),
                    resetSession: Boolean(options.resetSession),
                    sessionPolicy: String(options.sessionPolicy || ''),
                    deduplicateTrailingNotes: Boolean(options.deduplicateTrailingNotes),
                    bodyTarget: options.bodyTarget,
                    trailingDedupMode: String(options.trailingDedupMode || ''),
                    trailingRefreshInterval: Number(options.trailingRefreshInterval) || 0,
                    compatAssistantPrefill: Boolean(options.compatAssistantPrefill),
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
                throw new Error(translateAcpError(payload?.error || rawText, response.status, payload?.code, payload?.acpStatus));
            }

            const contentType = String(response.headers.get('content-type') || '').toLowerCase();
            if (!contentType.includes('text/event-stream')) {
                const rawText = await response.text();
                const data = rawText ? JSON.parse(rawText) : {};
                if (data.ok === false) {
                    throw new Error(translateAcpError(data.error, response.status, data.code, data.acpStatus));
                }
                receivedPayload = true;
                result.isStream = false;
                result.content = String(data.content || '');
                result.reasoning = String(data.reasoning || '');
                result.usage = data.usage || null;
                result.finishReason = data.stopReason || 'end_turn';
                result.acpSessionId = String(data.sessionId || '');
                result.shortSessionId = String(data.shortSessionId || '');
                result.acpSessionReused = Boolean(data.sessionReused);
                result.acpSessionResumed = Boolean(data.sessionResumed);
                result.ttftMs = Number.isFinite(Number(data.ttftMs)) ? Number(data.ttftMs) : null;
                result.generationMs = Number.isFinite(Number(data.generationMs)) ? Number(data.generationMs) : null;
                result.tokensPerSec = Number.isFinite(Number(data.tokensPerSec)) ? Number(data.tokensPerSec) : null;
                result.contextUsage = data.contextUsage || null;
                result.freshnessHint = data.freshnessHint || null;
                result.turnMode = String(data.turnMode || '');
                result.sessionRecreated = Boolean(data.sessionRecreated);
                result.recreateReason = String(data.recreateReason || '');
                result.prefixChanged = Boolean(data.prefixChanged);
                result.chunkCount = Number(data.chunkCount) || 1;
                result.promptBytes = Number.isFinite(Number(data.promptBytes)) ? Number(data.promptBytes) : null;
                if (result.acpSessionId) {
                    options.onSession?.({
                        sessionId: result.acpSessionId,
                        reused: result.acpSessionReused,
                        modelId: String(data.modelId || options.model || ''),
                        recreateReason: result.recreateReason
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
                    if (payload.recreateReason) result.recreateReason = String(payload.recreateReason);
                    options.onSession?.(payload);
                    return;
                }
                if (eventName === 'chunked') {
                    result.chunkCount = Number(payload.chunkCount) || result.chunkCount;
                    result.promptBytes = Number.isFinite(Number(payload.totalBytes)) ? Number(payload.totalBytes) : result.promptBytes;
                    options.onChunked?.(payload);
                    return;
                }
                if (eventName === 'thought') {
                    const text = String(payload.text || '');
                    if (text) {
                        if (!firstTokenAt) firstTokenAt = Date.now();
                        receivedPayload = true;
                        result.reasoning += text;
                        pendingReasoning += text;
                    }
                    return;
                }
                if (eventName === 'text') {
                    const text = String(payload.text || '');
                    if (text) {
                        if (!firstTokenAt) firstTokenAt = Date.now();
                        receivedPayload = true;
                        result.content += text;
                        pendingContent += text;
                    }
                    return;
                }
                if (eventName === 'context_usage') {
                    const used = Number(payload.used) || 0;
                    const size = Number(payload.size) || 0;
                    if (size > 0) {
                        result.contextUsage = { used, size };
                        options.onContextUsage?.(result.contextUsage);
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
                    if (payload.shortSessionId) result.shortSessionId = String(payload.shortSessionId);
                    if (typeof payload.sessionReused === 'boolean') result.acpSessionReused = payload.sessionReused;
                    if (typeof payload.sessionResumed === 'boolean') result.acpSessionResumed = payload.sessionResumed;
                    if (Number.isFinite(Number(payload.ttftMs))) result.ttftMs = Number(payload.ttftMs);
                    if (Number.isFinite(Number(payload.generationMs))) result.generationMs = Number(payload.generationMs);
                    if (Number.isFinite(Number(payload.tokensPerSec))) result.tokensPerSec = Number(payload.tokensPerSec);
                    if (payload.contextUsage && Number(payload.contextUsage.size) > 0) {
                        result.contextUsage = payload.contextUsage;
                        options.onContextUsage?.(payload.contextUsage);
                    }
                    if (payload.freshnessHint) {
                        result.freshnessHint = payload.freshnessHint;
                        options.onFreshnessHint?.(payload.freshnessHint);
                    }
                    if (payload.turnMode) result.turnMode = String(payload.turnMode);
                    if (typeof payload.sessionRecreated === 'boolean') result.sessionRecreated = payload.sessionRecreated;
                    if (payload.recreateReason) result.recreateReason = String(payload.recreateReason);
                    if (typeof payload.prefixChanged === 'boolean') result.prefixChanged = payload.prefixChanged;
                    if (Number.isFinite(Number(payload.chunkCount))) result.chunkCount = Number(payload.chunkCount);
                    if (Number.isFinite(Number(payload.promptBytes))) result.promptBytes = Number(payload.promptBytes);
                    return;
                }
                if (eventName === 'error') {
                    streamError = new Error(translateAcpError(payload.error, payload.statusCode, payload.code, payload.acpStatus));
                }
            };

            const readLine = (line) => {
                if (!line.trim()) {
                    dispatchEvent();
                    return;
                }
                if (line.startsWith(':')) {
                    // SSE 注释心跳（: ping），仅保持连接存活，不重置业务空闲超时。
                    return;
                }
                touch();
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
                const durationMs = Date.now() - startedAt;
                const ttftMs = result.ttftMs !== null
                    ? result.ttftMs
                    : (firstTokenAt > 0 ? Math.max(0, firstTokenAt - startedAt) : null);
                options.onUsage?.(result.usage, {
                    isStream: result.isStream,
                    durationMs,
                    bodyHan: countBodyHan(result.content),
                    bodyTarget: options.bodyTarget || 0,
                    outputCharacters: result.content.length + result.reasoning.length,
                    ttftMs,
                    generationMs: result.generationMs,
                    tokensPerSec: result.tokensPerSec,
                    contextUsed: result.contextUsage?.used ?? null,
                    contextSize: result.contextUsage?.size ?? null,
                    turnMode: result.turnMode || (result.acpSessionReused ? 'incremental' : 'full'),
                    sessionRecreated: result.sessionRecreated,
                    recreateReason: result.recreateReason,
                    prefixChanged: result.prefixChanged,
                    chunkCount: result.chunkCount,
                    promptBytes: result.promptBytes,
                    shortSessionId: result.shortSessionId || (result.acpSessionId ? result.acpSessionId.slice(0, 12) : ''),
                    acpSessionId: result.acpSessionId || '',
                    acpSessionResumed: result.acpSessionResumed,
                    turnId,
                    stopReason: result.finishReason || ''
                });
            }
        }
    };

    window.RPHubAcpProvider = Object.freeze({
        ACP_PROVIDER_ID,
        countBodyHan,
        DEFAULT_ACP_ENDPOINT,
        AUTH_METHOD_LABELS,
        isAcpProviderId,
        getAuthMethodLabel,
        resolveAcpBaseUrl,
        normalizeAcpRemoteUrl,
        resolveAcpConnection,
        translateAcpError,
        fetchStatus,
        fetchModels,
        setProxy,
        startLogin,
        completeLogin,
        cancelLogin,
        logout,
        resetSession,
        reconnect,
        fetchSessions,
        fetchPromptInspect,
        fetchPromptLayers,
        savePromptLayers,
        triggerPromptLayerTail,
        setKeepAliveNow,
        fetchUsageDashboard,
        clearUsageLedger,
        fetchDiagnosticLogs,
        clearDiagnosticLogs,
        setDiagnosticDebug,
        requestChatCompletion
    });
})();
