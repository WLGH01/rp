// Google Antigravity ACP 控制台状态与操作模块（ES Module）。
// 涵盖连接配置、官方授权流程、额度查询、会话管理、三层提示词编排、提示词检视与诊断日志。

export const normalizeBodyTarget = (value) => (
    Number.isSafeInteger(value) && value > 0 && value <= 100000 ? value : 1500
);

export const createAcpConsoleController = ({
    Vue,
    acpProvider,
    settings,
    selectedApiProvider,
    providerModelCache,
    isGenerating,
    getIsConversationBusy,
    apiStatus,
    getCurrentCharacter,
    getActiveStoryBranchId,
    getRolloverBusy,
    getRolloverStats,
    fetchModels,
    checkApiStatus,
    showToast,
    confirmAction
}) => {
    const { ref, reactive, computed, watch } = Vue;

    const isAcpApiProvider = computed(() => selectedApiProvider.value?.kind === 'acp' || acpProvider.isAcpProviderId(selectedApiProvider.value?.id));
    const resolveAcpConnectionConfig = () => !settings.acpEnabled ? { endpoint: '', bridgeToken: '' } : acpProvider.resolveAcpConnection({
        mode: settings.acpConnectionMode,
        localEndpoint: settings.acpEndpoint,
        remoteUrl: settings.acpRemoteUrl,
        remoteToken: settings.acpRemoteToken
    });
    const resolveAcpEndpointUrl = () => resolveAcpConnectionConfig().endpoint;
    const acpMixedContentWarning = computed(() => {
        if (settings.acpConnectionMode !== 'remote') return false;
        const endpoint = resolveAcpEndpointUrl();
        return typeof window !== 'undefined'
            && window.location?.protocol === 'https:'
            && /^http:\/\//i.test(endpoint);
    });
    const getAcpAuthMethodLabel = (method) => acpProvider.getAuthMethodLabel(method);

    const acpState = reactive({
        status: 'unknown',
        installed: false,
        authenticated: false,
        runtimeName: '',
        runtimeVersion: '',
        tierName: '',
        authMethods: [],
        selectedAuthMethod: 'oauth-personal',
        modelsCount: 0,
        activeSessions: 0,
        connectionEpoch: 0,
        persistedSessions: 0,
        sessions: [],
        freshnessHint: null,
        pendingKeepAliveNow: false,
        pendingKeepAliveKeys: [],
        pendingTailTrigger: false,
        reconnecting: false,
        quota: null,
        proxyProtocol: '',
        proxyBusy: false,
        proxyEnabled: false,
        quotaUpdatedAt: 0,
        quotaLoading: false,
        quotaError: '',
        quotaCooldownUntil: 0,
        quotaCooldownNotice: '',
        bridgeMode: '',
        pendingAuthUrl: '',
        pendingLoginSessionId: '',
        pendingAuthInput: '',
        pendingAuthMessage: '',
        lastSessionId: '',
        lastSessionReused: false,
        lastContextUsage: null,
        lastTurnMeta: null,
        cacheFreshness: null,
        usageDashboard: null,
        diagnosticLogs: [],
        diagnosticErrorCount: 0,
        diagnosticDebug: false,
        diagnosticLoading: false,
        diagnosticLevelFilter: 'all',
        diagnosticCategoryFilter: 'all',
        promptInspector: {
            open: false,
            loading: false,
            error: '',
            data: null,
            targetLabel: ''
        },
        promptLayers: {
            loading: false,
            saving: false,
            loaded: false,
            config: {
                version: 1,
                agents: [],
                systemPrompt: [],
                tail: { mode: 'off', intervalTurns: 5, refs: [], ownItems: [] }
            },
            compiled: { agentsBytes: 0, systemPromptBytes: 0, tailBytes: 0, agentsMaxBytes: 24000 },
            pendingManualTrigger: false,
            systemPromptNeedsSessionRefresh: false
        },
        loading: false,
        authBusy: false,
        error: ''
    });

    let acpQuotaCooldownHintTimer = null;
    const acpConsoleTab = ref((() => {
        try {
            const saved = localStorage.getItem('rphub_usage_console_tab');
            return ['overview', 'details', 'images', 'control', 'prompts', 'logs'].includes(saved) ? saved : 'overview';
        } catch (_) {
            return 'overview';
        }
    })());
    watch(acpConsoleTab, (tab) => {
        try { localStorage.setItem('rphub_usage_console_tab', tab); } catch (_) { }
    });

    let acpAccountEpoch = 0;
    const getAcpAccountEpoch = () => acpAccountEpoch;
    const bumpAcpAccountEpoch = () => {
        acpAccountEpoch += 1;
        return acpAccountEpoch;
    };
    const clearAcpAccountView = () => {
        acpAccountEpoch++;
        delete providerModelCache[acpProvider.ACP_PROVIDER_ID];
        Object.assign(acpState, {
            authenticated: false, status: 'unauthenticated', tierName: '', modelsCount: 0,
            sessions: [], activeSessions: 0, persistedSessions: 0, lastSessionId: '', lastSessionReused: false,
            lastContextUsage: null, lastTurnMeta: null, freshnessHint: null, cacheFreshness: null,
            usageDashboard: null, diagnosticLogs: [], diagnosticErrorCount: 0,
            quota: null, quotaUpdatedAt: 0, quotaCooldownUntil: 0, quotaCooldownNotice: '', quotaError: '',
            pendingKeepAliveNow: false, pendingKeepAliveKeys: [], pendingTailTrigger: false
        });
        Object.assign(acpState.promptInspector, { open: false, data: null, error: '', targetLabel: '' });
    };

    const clearPendingAcpLogin = () => {
        acpState.pendingAuthUrl = '';
        acpState.pendingLoginSessionId = '';
        acpState.pendingAuthInput = '';
        acpState.pendingAuthMessage = '';
    };

    const getCurrentAcpConversationKey = () => `${getCurrentCharacter?.()?.uuid || 'global'}::${getActiveStoryBranchId?.() || 'main'}`;

    const applyAcpStatusPayload = (payload) => {
        if (!payload || typeof payload !== 'object') return;
        if (!acpState.proxyBusy && payload.proxyProtocol !== undefined) {
            acpState.proxyProtocol = payload.proxyProtocol;
            acpState.proxyEnabled = payload.proxyEnabled ?? Boolean(payload.proxyProtocol);
        }
        acpState.status = String(payload.status || (payload.authenticated ? 'ready' : 'error'));
        acpState.installed = Boolean(payload.installed);
        acpState.authenticated = Boolean(payload.authenticated);
        acpState.runtimeName = String(payload.runtime?.name || '');
        acpState.runtimeVersion = String(payload.runtime?.version || '');
        acpState.tierName = String(payload.tier?.name || '');
        acpState.bridgeMode = String(payload.bridgeMode || '');
        acpState.authMethods = Array.isArray(payload.authMethods) ? payload.authMethods : [];
        if (acpState.authMethods.length && !acpState.authMethods.some(m => m.id === acpState.selectedAuthMethod)) {
            acpState.selectedAuthMethod = acpState.authMethods[0].id;
        }
        acpState.modelsCount = Number(payload.modelsCount) || 0;
        acpState.activeSessions = Number(payload.activeSessions) || 0;
        if (Number.isFinite(Number(payload.connectionEpoch))) {
            acpState.connectionEpoch = Number(payload.connectionEpoch);
        }
        if (Number.isFinite(Number(payload.persistedSessions))) {
            acpState.persistedSessions = Number(payload.persistedSessions);
        }
        if (Array.isArray(payload.sessions)) {
            acpState.sessions = payload.sessions;
        }
        if (payload.freshnessHint !== undefined) {
            acpState.freshnessHint = payload.freshnessHint || null;
        }
        if (typeof payload.pendingKeepAliveNow === 'boolean') {
            acpState.pendingKeepAliveNow = payload.pendingKeepAliveNow;
            acpState.pendingKeepAliveKeys = payload.pendingKeepAliveKeys || [];
        }
        if (typeof payload.pendingTailTrigger === 'boolean') {
            acpState.pendingTailTrigger = payload.pendingTailTrigger;
            acpState.promptLayers.pendingManualTrigger = payload.pendingTailTrigger;
        }
        if (Array.isArray(payload.quota)) {
            acpState.quota = payload.quota;
            acpState.quotaError = '';
        } else if (payload.authenticated === false || payload.status === 'unauthenticated') {
            acpState.quota = null;
            acpState.quotaUpdatedAt = 0;
            acpState.quotaError = '';
        }
        if (Number.isFinite(Number(payload.quotaCachedAt)) && Number(payload.quotaCachedAt) > 0) {
            acpState.quotaUpdatedAt = Number(payload.quotaCachedAt);
        }
        if (Array.isArray(payload.sessions) && !isGenerating.value) {
            const current = payload.sessions.find(s => s.conversationKey === getCurrentAcpConversationKey());
            acpState.lastContextUsage = current?.contextUsage || null;
        }
        if (typeof payload.debugLogging === 'boolean') {
            acpState.diagnosticDebug = payload.debugLogging;
        }
        acpState.error = String(payload.error || '');
        if (acpState.authenticated) clearPendingAcpLogin();
    };

    const refreshAcpStatus = async ({ includeQuota = false, refresh = false, forceQuota = false, silent = false } = {}) => {
        if (!settings.acpEnabled) return null;
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint) {
            acpState.status = 'error';
            acpState.authenticated = false;
            acpState.error = '请先填写电脑端局域网桥接地址（例如 http://192.168.1.50:8791/v1/acp）';
            if (!silent) showToast(acpState.error, 'warning');
            return null;
        }
        acpState.loading = true;
        if (!silent) acpState.error = '';
        try {
            const epoch = acpAccountEpoch;
            const payload = await acpProvider.fetchStatus({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                includeQuota: Boolean(includeQuota),
                refresh: Boolean(refresh),
                forceQuota: Boolean(forceQuota)
            });
            if (epoch !== acpAccountEpoch) return null;
            applyAcpStatusPayload(payload);
            return payload;
        } catch (error) {
            acpState.status = error?.acpStatus || 'error';
            acpState.authenticated = false;
            acpState.error = error?.message || '无法连接 Antigravity ACP 桥接服务';
            if (!silent) showToast(acpState.error, 'error');
            return null;
        } finally {
            acpState.loading = false;
        }
    };

    // 仅在用户主动点击按钮时手动查询 ACP 额度，绝不自动轮询或后台调用 agy usage CLI。
    const refreshAcpQuota = async ({ silent = false } = {}) => {
        if (!settings.acpEnabled || acpState.quotaLoading) return null;
        const now = Date.now();
        if (acpState.quotaCooldownUntil > now) {
            acpState.quotaCooldownNotice = `${Math.ceil((acpState.quotaCooldownUntil - now) / 1000)} 秒后可再次查询`;
            clearTimeout(acpQuotaCooldownHintTimer);
            acpQuotaCooldownHintTimer = setTimeout(() => {
                acpState.quotaCooldownNotice = '';
            }, 2800);
            if (!silent) showToast(acpState.quotaCooldownNotice, 'info');
            return null;
        }
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint) {
            acpState.quotaError = '请先配置 ACP 连接地址';
            if (!silent) showToast(acpState.quotaError, 'warning');
            return null;
        }
        acpState.quotaLoading = true;
        acpState.quotaError = '';
        acpState.quotaCooldownNotice = '';
        try {
            const epoch = acpAccountEpoch;
            const payload = await acpProvider.fetchStatus({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                includeQuota: true,
                refresh: false,
                forceQuota: true
            });
            if (epoch !== acpAccountEpoch) return null;
            applyAcpStatusPayload(payload);
            acpState.quotaCooldownUntil = Date.now() + 30_000;
            if (Array.isArray(payload?.quota) && payload.quota.length) {
                acpState.quotaUpdatedAt = Number(payload.quotaCachedAt) || Date.now();
                if (!silent) showToast('已更新 Google Antigravity ACP 额度', 'success');
            } else if (payload?.authenticated === false) {
                acpState.quotaError = payload?.error || 'Google Antigravity 尚未登录';
                if (!silent) showToast(acpState.quotaError, 'warning');
            } else {
                acpState.quotaError = '未能从 agy CLI 获取额度信息（可能当前版本或桥接配置已禁用 usage 查询）';
                if (!silent) showToast(acpState.quotaError, 'warning');
            }
            return payload;
        } catch (error) {
            acpState.quotaError = error?.message || '查询 ACP 额度失败';
            if (!silent) showToast(acpState.quotaError, 'error');
            return null;
        } finally {
            acpState.quotaLoading = false;
        }
    };

    const setAcpConnectionMode = (mode) => {
        const next = mode === 'remote' ? 'remote' : 'local';
        if (settings.acpConnectionMode === next) return;
        settings.acpConnectionMode = next;
        clearPendingAcpLogin();
        acpState.error = '';
        acpState.status = 'unknown';
        if (next === 'local' || resolveAcpEndpointUrl()) {
            refreshAcpStatus({ includeQuota: false, refresh: false, silent: true });
        }
    };

    const setAcpTrailingDedupMode = (mode) => {
        const next = ['off', 'balanced', 'full'].includes(mode) ? mode : 'off';
        settings.acpTrailingDedupMode = next;
        settings.acpDeduplicateTrailingNotes = next !== 'off';
    };

    const setAcpSessionPolicy = (policy) => {
        const next = ['sticky', 'auto_clean', 'stateless'].includes(policy) ? policy : 'sticky';
        settings.acpSessionPolicy = next;
        const labels = { sticky: '常规增量（推荐）', auto_clean: '严格校验', stateless: '每轮无状态（实验）' };
        showToast(`已切换会话保鲜策略：${labels[next]}`, 'success');
    };

    const sanitizeAcpNumberSettings = () => {
        const parsedRefresh = Math.round(Number(settings.acpTrailingRefreshInterval));
        settings.acpTrailingRefreshInterval = Number.isFinite(parsedRefresh) ? Math.max(0, Math.min(50, parsedRefresh)) : 0;
        const parsedInterval = Math.round(Number(settings.acpRolloverFloorInterval));
        settings.acpRolloverFloorInterval = Number.isFinite(parsedInterval) ? Math.max(4, Math.min(500, parsedInterval)) : 30;
        const parsedKeep = Math.round(Number(settings.acpRolloverKeepFloors));
        settings.acpRolloverKeepFloors = Number.isFinite(parsedKeep) ? Math.max(0, Math.min(20, parsedKeep)) : 4;
    };

    const saveAcpProxy = async (form, action = 'save') => {
        if (acpState.proxyBusy || acpState.authBusy) return;
        const toggle = action === 'toggle';
        const proxy = toggle ? undefined : action === 'clear' ? '' : form.elements.proxy.value.trim();
        if (action === 'save' && !proxy) return showToast('请填写代理地址', 'warning');
        const enabled = toggle ? !acpState.proxyEnabled : action !== 'clear' && (!acpState.proxyProtocol || acpState.proxyEnabled);
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint) return showToast('请先填写桥接地址', 'warning');
        acpState.proxyBusy = true;
        try {
            const result = await acpProvider.setProxy({ ...conn, proxy, enabled });
            acpState.proxyProtocol = result.proxyProtocol;
            acpState.proxyEnabled = result.proxyEnabled;
            acpState.quota = null;
            acpState.quotaUpdatedAt = acpState.quotaCooldownUntil = 0;
            if (!toggle) form.elements.proxy.value = '';
            showToast(!result.proxyProtocol ? '已清除代理配置' : result.proxyEnabled ? '已启用代理，连接失败将阻止请求' : '代理已关闭，配置已保留', 'success');
        } catch (error) {
            showToast(error.message || '代理保存失败', 'error');
        } finally {
            acpState.proxyBusy = false;
        }
    };

    const startAcpLogin = async (options = {}) => {
        if (acpState.authBusy) return;
        const forceCodeFlow = Boolean(options?.forceCodeFlow);
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint) {
            showToast('请先填写电脑端局域网桥接地址（例如 http://192.168.1.50:8791/v1/acp）', 'warning');
            return;
        }
        acpState.authBusy = true;
        acpState.error = '';
        clearPendingAcpLogin();
        clearAcpAccountView();
        const epoch = acpAccountEpoch;
        showToast(forceCodeFlow
            ? '正在获取 Google 官方授权码登录链接...'
            : '正在调用官方 Google Antigravity 授权流程...', 'info');
        try {
            const result = await acpProvider.startLogin({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                methodId: acpState.selectedAuthMethod || 'oauth-personal',
                forceCodeFlow
            });
            if (epoch !== acpAccountEpoch) return;
            if (result?.status) applyAcpStatusPayload(result.status);
            if (result?.needsCodeInput && result?.authUrl) {
                acpState.pendingAuthUrl = String(result.authUrl);
                acpState.pendingLoginSessionId = String(result.loginSessionId || '');
                acpState.pendingAuthInput = '';
                acpState.pendingAuthMessage = String(result.message || '请打开下方 Google 官方链接完成登录，并将页面显示的授权码或完整回调 URL 粘贴到下方提交。');
                showToast('已生成 Google 官方授权链接，请按下方两步完成登录', 'info');
                return;
            }
            if (result?.ok) {
                clearPendingAcpLogin();
                showToast('Google Antigravity 授权成功，正在刷新模型列表...', 'success');
                await fetchModels(false);
                checkApiStatus();
            } else {
                const msg = result?.status?.error || '未完成 Google Antigravity 授权，请重试';
                acpState.error = msg;
                showToast(msg, 'warning');
            }
        } catch (error) {
            if (epoch !== acpAccountEpoch) return;
            acpState.error = error?.message || 'Google Antigravity 授权失败';
            showToast(acpState.error, 'error');
        } finally {
            acpState.authBusy = false;
        }
    };

    const completeAcpLogin = async () => {
        if (!settings.acpEnabled) return;
        const epoch = acpAccountEpoch;
        if (acpState.authBusy) return;
        const codeOrUrl = String(acpState.pendingAuthInput || '').trim();
        if (!codeOrUrl) {
            showToast('请先粘贴 Google 授权页面返回的授权码或完整 URL', 'warning');
            return;
        }
        const conn = resolveAcpConnectionConfig();
        acpState.authBusy = true;
        acpState.error = '';
        try {
            const result = await acpProvider.completeLogin({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                loginSessionId: acpState.pendingLoginSessionId,
                codeOrUrl
            });
            if (epoch !== acpAccountEpoch) return;
            if (result?.status) applyAcpStatusPayload(result.status);
            if (result?.ok) {
                clearPendingAcpLogin();
                showToast('Google Antigravity 授权成功，正在刷新模型列表...', 'success');
                await fetchModels(false);
                checkApiStatus();
            } else {
                const msg = result?.status?.error || '授权尚未生效，请重试';
                acpState.error = msg;
                showToast(msg, 'warning');
            }
        } catch (error) {
            if (epoch !== acpAccountEpoch) return;
            acpState.error = error?.message || '提交官方授权码失败';
            showToast(acpState.error, 'error');
        } finally {
            acpState.authBusy = false;
        }
    };

    const cancelAcpLogin = async () => {
        const conn = resolveAcpConnectionConfig();
        clearPendingAcpLogin();
        if (conn.endpoint) {
            acpProvider.cancelLogin({ endpoint: conn.endpoint, bridgeToken: conn.bridgeToken }).catch(() => {});
        }
    };

    const copyAcpAuthUrl = async () => {
        if (!acpState.pendingAuthUrl) return;
        try {
            await navigator.clipboard.writeText(acpState.pendingAuthUrl);
            showToast('已复制 Google 官方授权链接', 'success');
        } catch (_) {
            showToast('复制失败，请直接点击「打开 Google 官方授权页」', 'warning');
        }
    };

    const logoutAcp = async () => {
        if (acpState.authBusy) return;
        confirmAction('确定要退出当前 Google Antigravity 账号吗？退出后需要重新完成官方登录才能继续使用 ACP 模型。', async () => {
            acpState.authBusy = true;
            try {
                const conn = resolveAcpConnectionConfig();
                await acpProvider.logout({ endpoint: conn.endpoint, bridgeToken: conn.bridgeToken });
                clearPendingAcpLogin();
                clearAcpAccountView();
                acpState.error = '已退出登录，请重新授权';
                if (isAcpApiProvider.value) apiStatus.value = 'error';
                showToast('已退出 Google Antigravity 登录', 'success');
            } catch (error) {
                showToast(error?.message || '退出登录失败', 'error');
            } finally {
                acpState.authBusy = false;
            }
        });
    };

    const pendingFreshAcpChats = reactive(new Set());
    const toggleFreshAcpChat = () => {
        if (!getCurrentCharacter?.()?.uuid || getIsConversationBusy?.() || getRolloverBusy?.()) return;
        const key = getCurrentAcpConversationKey();
        if (pendingFreshAcpChats.delete(key)) {
            showToast('已取消强制新开', 'info');
        } else {
            pendingFreshAcpChats.add(key);
            showToast('本分支下次 ACP 主对话将新开会话，跳过一次自动总结', 'success');
        }
    };

    const refreshAcpSessions = async ({ silent = true } = {}) => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.fetchSessions) return null;
        try {
            const epoch = acpAccountEpoch;
            const data = await acpProvider.fetchSessions({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken
            });
            if (epoch !== acpAccountEpoch) return null;
            if (data && data.ok !== false) {
                acpState.sessions = Array.isArray(data.sessions) ? data.sessions : [];
                acpState.activeSessions = acpState.sessions.length;
                acpState.persistedSessions = acpState.sessions.length;
                if (Number.isFinite(Number(data.connectionEpoch))) {
                    acpState.connectionEpoch = Number(data.connectionEpoch);
                }
            }
            return data;
        } catch (error) {
            if (!silent) showToast(error?.message || '刷新 ACP 会话列表失败', 'warning');
            return null;
        }
    };

    const resetCurrentAcpSession = async (silent = false) => {
        try {
            const conn = resolveAcpConnectionConfig();
            if (!conn.endpoint) return;
            await acpProvider.resetSession({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                conversationKey: getCurrentAcpConversationKey()
            });
            acpState.lastSessionId = '';
            acpState.lastSessionReused = false;
            acpState.lastContextUsage = null;
            await refreshAcpSessions({ silent: true });
            if (!silent) showToast('已重置当前对话的 Antigravity ACP 会话，下一条消息将重新同步完整上下文', 'success');
        } catch (error) {
            if (!silent) showToast(error?.message || '重置 ACP 会话失败', 'error');
        }
    };

    const resetAcpSessionByKey = async (conversationKey = '') => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint) return;
        try {
            const res = await acpProvider.resetSession({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                conversationKey: String(conversationKey || '')
            });
            if (!conversationKey || conversationKey === getCurrentAcpConversationKey()) {
                acpState.lastSessionId = '';
                acpState.lastSessionReused = false;
                acpState.lastContextUsage = null;
            }
            await refreshAcpSessions({ silent: true });
            showToast(
                conversationKey
                    ? '已关闭并重置该对话的 ACP 会话'
                    : `已重置全部空闲 ACP 会话（共 ${Number(res?.closed) || 0} 个）`,
                'success'
            );
        } catch (error) {
            showToast(error?.message || '重置 ACP 会话失败', 'error');
        }
    };

    const reconnectAcpRuntime = async () => {
        if (acpState.reconnecting) return;
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.reconnect) {
            showToast('请先配置 ACP 连接地址', 'warning');
            return;
        }
        acpState.reconnecting = true;
        try {
            const res = await acpProvider.reconnect({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken
            });
            if (Number.isFinite(Number(res?.connectionEpoch))) {
                acpState.connectionEpoch = Number(res.connectionEpoch);
            }
            await refreshAcpStatus({ includeQuota: false, refresh: false, silent: true });
            await refreshAcpSessions({ silent: true });
            showToast(`ACP 子进程已重连就绪（代际 #${acpState.connectionEpoch || 1}）`, 'success');
        } catch (error) {
            showToast(error?.message || '重连 ACP 子进程失败', 'error');
        } finally {
            acpState.reconnecting = false;
        }
    };

    const openAcpPromptInspector = async (record = null) => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.fetchPromptInspect) {
            showToast('当前连接不支持提示词检视', 'warning');
            return;
        }
        const sessionId = String(record?.acpSessionId || record?.shortSessionId || acpState.lastSessionId || '').trim();
        const turnId = String(record?.turnId || '').trim();
        acpState.promptInspector.open = true;
        acpState.promptInspector.loading = true;
        acpState.promptInspector.error = '';
        acpState.promptInspector.data = null;
        acpState.promptInspector.targetLabel = record?.model
            ? `${record.model}${record.shortSessionId ? ` · #${record.shortSessionId.slice(0, 8)}` : ''}`
            : '当前 ACP 会话';
        try {
            const epoch = acpAccountEpoch;
            const data = await acpProvider.fetchPromptInspect({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                sessionId,
                conversationKey: sessionId ? '' : getCurrentAcpConversationKey(),
                turnId
            });
            if (epoch !== acpAccountEpoch) return null;
            acpState.promptInspector.data = data;
        } catch (error) {
            acpState.promptInspector.error = error?.message || '读取本轮提示词失败';
        } finally {
            acpState.promptInspector.loading = false;
        }
    };

    const closeAcpPromptInspector = () => {
        acpState.promptInspector.open = false;
    };

    const refreshAcpPromptLayers = async ({ silent = true } = {}) => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.fetchPromptLayers) return null;
        acpState.promptLayers.loading = true;
        try {
            const data = await acpProvider.fetchPromptLayers({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken
            });
            if (data && data.ok !== false && data.config) {
                acpState.promptLayers.config = data.config;
                if (data.compiled) acpState.promptLayers.compiled = data.compiled;
                acpState.promptLayers.pendingManualTrigger = Boolean(data.pendingManualTrigger);
                acpState.promptLayers.systemPromptNeedsSessionRefresh = Boolean(data.systemPromptNeedsSessionRefresh);
                acpState.promptLayers.loaded = true;
                if (typeof data.pendingKeepAliveNow === 'boolean') {
                    acpState.pendingKeepAliveNow = data.pendingKeepAliveNow;
                    acpState.pendingKeepAliveKeys = data.pendingKeepAliveKeys || [];
                }
            }
            return data;
        } catch (error) {
            if (!silent) showToast(error?.message || '读取三层提示词编排失败', 'warning');
            return null;
        } finally {
            acpState.promptLayers.loading = false;
        }
    };

    const saveAcpPromptLayers = async (nextConfig) => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.savePromptLayers) {
            showToast('请先配置 ACP 连接地址', 'warning');
            return false;
        }
        acpState.promptLayers.saving = true;
        try {
            const data = await acpProvider.savePromptLayers({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                config: nextConfig
            });
            if (data && data.ok !== false && data.config) {
                acpState.promptLayers.config = data.config;
                if (data.compiled) acpState.promptLayers.compiled = data.compiled;
                acpState.promptLayers.pendingManualTrigger = Boolean(data.pendingManualTrigger);
                acpState.promptLayers.systemPromptNeedsSessionRefresh = Boolean(data.systemPromptNeedsSessionRefresh);
                acpState.promptLayers.loaded = true;
                showToast('已保存三层提示词编排', 'success');
                return true;
            }
            return false;
        } catch (error) {
            showToast(error?.message || '保存三层提示词编排失败', 'error');
            return false;
        } finally {
            acpState.promptLayers.saving = false;
        }
    };

    const toggleAcpPromptLayerTailTrigger = async () => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.triggerPromptLayerTail) return;
        const next = !acpState.promptLayers.pendingManualTrigger;
        try {
            const res = await acpProvider.triggerPromptLayerTail({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                enabled: next
            });
            acpState.promptLayers.pendingManualTrigger = Boolean(res?.pendingManualTrigger);
            acpState.pendingTailTrigger = acpState.promptLayers.pendingManualTrigger;
            showToast(
                acpState.promptLayers.pendingManualTrigger ? '已预约下轮发送尾部提醒' : '已取消下轮尾部提醒预约',
                'success'
            );
        } catch (error) {
            showToast(error?.message || '切换下轮尾部提醒失败', 'error');
        }
    };

    const toggleAcpKeepAliveNow = async () => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.setKeepAliveNow) return;
        const conversationKey = acpState.pendingKeepAliveNow ? '' : getCurrentAcpConversationKey();
        const stats = getRolloverStats?.();
        const next = !(stats?.pendingRefresh);
        try {
            const res = await acpProvider.setKeepAliveNow({
                conversationKey,
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                enabled: next
            });
            if (Array.isArray(res?.pendingKeepAliveKeys)) acpState.pendingKeepAliveKeys = res.pendingKeepAliveKeys;
            else acpState.pendingKeepAliveNow = Boolean(res?.pendingKeepAliveNow);
            showToast(
                res?.pendingKeepAliveNow ? '已预约下轮刷新完整尾注' : '已取消尾注刷新',
                'success'
            );
        } catch (error) {
            showToast(error?.message || '设置立刻保活失败', 'error');
        }
    };

    const refreshAcpUsageDashboard = async ({ period = 'today', silent = true } = {}) => {
        const conversationKey = getCurrentAcpConversationKey();
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.fetchUsageDashboard) return null;
        try {
            const epoch = acpAccountEpoch;
            const data = await acpProvider.fetchUsageDashboard({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                period,
                model: String(settings.model || ''),
                conversationKey
            });
            if (epoch !== acpAccountEpoch) return null;
            if (data && data.ok !== false && conversationKey === getCurrentAcpConversationKey()) {
                acpState.usageDashboard = data;
                if (data.cacheFreshness) acpState.cacheFreshness = data.cacheFreshness;
                acpState.lastContextUsage = data.contextUsage?.size > 0 ? data.contextUsage : null;
            }
            return data;
        } catch (error) {
            if (!silent) showToast(error?.message || '读取 ACP 用量详情失败', 'warning');
            return null;
        }
    };

    const refreshAcpDiagnosticLogs = async ({ level, category, silent = true } = {}) => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.fetchDiagnosticLogs) return null;
        acpState.diagnosticLoading = true;
        try {
            const epoch = acpAccountEpoch;
            const data = await acpProvider.fetchDiagnosticLogs({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                level: level ?? acpState.diagnosticLevelFilter,
                category: category ?? acpState.diagnosticCategoryFilter,
                limit: 200
            });
            if (epoch !== acpAccountEpoch) return null;
            if (data && data.ok !== false) {
                acpState.diagnosticLogs = Array.isArray(data.entries) ? data.entries : [];
                acpState.diagnosticErrorCount = Number(data.errorCount) || 0;
                acpState.diagnosticDebug = Boolean(data.debugEnabled);
            }
            return data;
        } catch (error) {
            if (!silent) showToast(error?.message || '读取 ACP 诊断日志失败', 'warning');
            return null;
        } finally {
            acpState.diagnosticLoading = false;
        }
    };

    const clearAcpDiagnosticLogs = async () => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.clearDiagnosticLogs) return;
        try {
            const res = await acpProvider.clearDiagnosticLogs({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken
            });
            acpState.diagnosticLogs = [];
            acpState.diagnosticErrorCount = 0;
            if (typeof res?.debugEnabled === 'boolean') acpState.diagnosticDebug = res.debugEnabled;
            showToast('已清空 ACP 诊断日志', 'success');
        } catch (error) {
            showToast(error?.message || '清空诊断日志失败', 'error');
        }
    };

    const toggleAcpDiagnosticDebug = async (enabled) => {
        const conn = resolveAcpConnectionConfig();
        if (!conn.endpoint || !acpProvider.setDiagnosticDebug) return;
        const prev = acpState.diagnosticDebug;
        acpState.diagnosticDebug = Boolean(enabled);
        try {
            const res = await acpProvider.setDiagnosticDebug({
                endpoint: conn.endpoint,
                bridgeToken: conn.bridgeToken,
                enabled: Boolean(enabled)
            });
            acpState.diagnosticDebug = Boolean(res?.debugEnabled);
            await refreshAcpDiagnosticLogs({ silent: true });
            showToast(acpState.diagnosticDebug ? '已开启 Debug 详细诊断日志' : '已关闭 Debug 详细诊断日志', 'info');
        } catch (error) {
            acpState.diagnosticDebug = prev;
            showToast(error?.message || '切换 Debug 日志开关失败', 'error');
        }
    };

    const copyAcpDiagnosticReport = async () => {
        const lines = [
            '=== RPHub ACP 诊断报告 ===',
            `时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
            `状态: ${acpState.status} | 已登录: ${acpState.authenticated ? '是' : '否'} | 套餐: ${acpState.tierName || '未知'}`,
            `Runtime: ${acpState.runtimeName || 'agy'} ${acpState.runtimeVersion || ''} | 代际: #${acpState.connectionEpoch || 0} | 连接方式: ${settings.acpConnectionMode || 'local'}`,
            `当前模型: ${settings.model || '未选择'} | 会话策略: ${settings.acpSessionPolicy || 'sticky'} | Debug日志: ${acpState.diagnosticDebug ? '开启' : '关闭'}`,
            `当前会话: ${acpState.lastSessionId ? acpState.lastSessionId.slice(0, 12) : '无'} (${acpState.lastSessionReused ? '复用' : '新建'}) | 持久化会话数: ${acpState.persistedSessions || acpState.activeSessions || 0}`,
            `上下文占用: ${acpState.lastContextUsage ? `${acpState.lastContextUsage.used}/${acpState.lastContextUsage.size}` : '未知'}`,
            '',
            `--- 诊断日志 (${acpState.diagnosticLogs.length} 条) ---`
        ];
        for (const entry of acpState.diagnosticLogs) {
            const t = new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false });
            const codePart = entry.errorCode ? ` [${entry.errorCode}]` : '';
            const metaPart = entry.meta ? ` ${JSON.stringify(entry.meta)}` : '';
            lines.push(`[${t}] [${String(entry.level || 'info').toUpperCase()}] [${entry.category || 'system'}]${codePart} ${entry.summary}${metaPart}`);
            if (entry.errorExplanation) {
                lines.push(`  排查建议: ${entry.errorExplanation}`);
            }
        }
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            showToast('已复制 ACP 诊断报告到剪贴板', 'success');
        } catch (_) {
            showToast('复制诊断报告失败，请检查浏览器剪贴板权限', 'warning');
        }
    };

    return {
        isAcpApiProvider,
        resolveAcpConnectionConfig,
        resolveAcpEndpointUrl,
        acpMixedContentWarning,
        getAcpAuthMethodLabel,
        acpState,
        acpConsoleTab,
        getAcpAccountEpoch,
        bumpAcpAccountEpoch,
        clearAcpAccountView,
        clearPendingAcpLogin,
        applyAcpStatusPayload,
        refreshAcpStatus,
        refreshAcpQuota,
        setAcpConnectionMode,
        setAcpTrailingDedupMode,
        setAcpSessionPolicy,
        normalizeBodyTarget,
        sanitizeAcpNumberSettings,
        saveAcpProxy,
        startAcpLogin,
        completeAcpLogin,
        cancelAcpLogin,
        copyAcpAuthUrl,
        logoutAcp,
        getCurrentAcpConversationKey,
        pendingFreshAcpChats,
        toggleFreshAcpChat,
        resetCurrentAcpSession,
        refreshAcpSessions,
        resetAcpSessionByKey,
        reconnectAcpRuntime,
        openAcpPromptInspector,
        closeAcpPromptInspector,
        refreshAcpPromptLayers,
        saveAcpPromptLayers,
        toggleAcpPromptLayerTailTrigger,
        toggleAcpKeepAliveNow,
        refreshAcpUsageDashboard,
        refreshAcpDiagnosticLogs,
        clearAcpDiagnosticLogs,
        toggleAcpDiagnosticDebug,
        copyAcpDiagnosticReport
    };
};
