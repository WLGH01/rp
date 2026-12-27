export function createChatCompletion({
    resolveProviderRequestTarget, getCurrentCharacter, buildStoryBranchScopeId, activeStoryBranchId,
    getCurrentAcpConversationKey, generateUUID, acpProvider, pendingFreshAcpChats, acpState, settings,
    showToast, recordApiUsage, getApiProviderLabel, resolveRequestReasoningEffort, shouldUseServerLlmProxy,
    serverClient, buildApiEndpoint, classifyUsageProvider, requestChatCompletion
}) {
    // 所有站内 LLM 调用的统一出口：调用方可以带 providerId（模型绑定的地址），
    // 不带就按「模型在全地址模型表里唯一命中 → 界面当前地址」兜底。
    // 这样「槽位 3 的模型属于自定义地址 2、界面停在地址 1」也不会再发错地址。
    const requestTrackedChatCompletion = (options, type) => {
        const { providerId, ...rest } = options || {};
        const target = resolveProviderRequestTarget(rest.model, providerId);
        if (target.kind === 'disabled') {
            return Promise.reject(new Error('当前模型的提供商已关闭，请选择其他模型。'));
        }
        const reqCharacterId = String(getCurrentCharacter()?.uuid || '');
        const reqStoryScopeId = String(buildStoryBranchScopeId(reqCharacterId, activeStoryBranchId.value) || '');
        if (target.kind === 'acp') {
            // 即使允许辅助任务，或在工具执行期间切换了提供商，也不能用 ACP 自动续写。
            if (type === 'tool_continuation') {
                return Promise.reject(new Error('Google Antigravity ACP 不支持自定义工具自动续写。'));
            }
            const isMainChat = type === 'chat';
            const isAuthorizedRollover = type === 'acp_rollover' && options?.allowUserInitiatedAcpRollover === true;
            if (!isMainChat && !isAuthorizedRollover && !settings.acpAllowAuxTasks) {
                return Promise.reject(new Error('合规保护已拦截：辅助任务默认不走 Google Antigravity ACP（避免后台自动化多次调用触发风控）。请为该辅助任务单独指定 API Key 模型，或在「设置 → Google Antigravity ACP」中显式开启「允许辅助任务使用 ACP」。'));
            }
            // 辅助任务（记忆补录/二次压缩/生图 Tag 规范化等）可能并发发起，
            // 必须使用独立的临时 conversationKey，避免共享固定 key 触发 ACP 409 冲突。
            const conversationKey = rest.conversationKey || (isMainChat
                ? getCurrentAcpConversationKey()
                : `aux::${type || 'generic'}::${generateUUID()}`);
            return acpProvider.requestChatCompletion({
                endpoint: target.url,
                bridgeToken: target.bridgeToken || '',
                model: rest.model,
                messages: rest.messages,
                reasoningEffort: String(rest.reasoningEffort || '').trim(),
                conversationKey,
                assistantName: isMainChat ? String(getCurrentCharacter()?.name || '') : '',
                chatLabel: isMainChat ? String(getCurrentCharacter()?.name || '') : '',
                resetSession: Boolean(rest.resetSession) || !isMainChat || (type === 'chat' && pendingFreshAcpChats.has(conversationKey)),
                sessionPolicy: isMainChat ? String(settings.acpSessionPolicy || 'sticky') : 'stateless',
                deduplicateTrailingNotes: isMainChat && settings.acpTrailingDedupMode !== 'off',
                bodyTarget: isMainChat && settings.acpBodyEnabled ? settings.acpBodyTarget : 0,
                trailingDedupMode: isMainChat ? String(settings.acpTrailingDedupMode || 'off') : 'off',
                trailingRefreshInterval: isMainChat ? Math.max(0, Math.min(50, Math.round(Number(settings.acpTrailingRefreshInterval) || 0))) : 0,
                compatAssistantPrefill: isMainChat && Boolean(settings.acpCompatAssistantPrefill),
                stream: rest.stream,
                timeoutMs: rest.timeoutMs,
                signal: rest.signal,
                onBeforeRequest: rest.onBeforeRequest,
                onDelta: rest.onDelta,
                onSession: (info) => {
                    if (!isMainChat) return;
                    if (type === 'chat' && info?.sessionId && !info.reused) pendingFreshAcpChats.delete(conversationKey);
                    if (conversationKey !== getCurrentAcpConversationKey()) return;
                    if (!info?.reused) acpState.lastContextUsage = null;
                    acpState.lastSessionId = String(info?.sessionId || '');
                    acpState.lastSessionReused = Boolean(info?.reused);
                },
                onContextUsage: (ctx) => {
                    if (!isMainChat || conversationKey !== getCurrentAcpConversationKey() || !ctx || !(ctx.size > 0)) return;
                    acpState.lastContextUsage = ctx;
                },
                onFreshnessHint: (hint) => {
                    if (!isMainChat) return;
                    acpState.freshnessHint = hint || null;
                },
                onChunked: (info) => {
                    if (!isMainChat || !info?.chunkCount) return;
                    showToast(`输入较大，已按语义分 ${info.chunkCount} 片送入以防止规则截断`, 'info');
                },
                onUsage: (usage, metrics) => {
                    if (isMainChat && conversationKey === getCurrentAcpConversationKey()) {
                        acpState.lastTurnMeta = {
                            timestamp: Date.now(),
                            ...(metrics || {})
                        };
                        if (metrics?.contextSize > 0) {
                            acpState.lastContextUsage = { used: metrics.contextUsed || 0, size: metrics.contextSize };
                        }
                    }
                    recordApiUsage(usage, {
                        type,
                        model: rest.model,
                        apiUrl: target.url,
                        apiKey: '',
                        providerId: target.providerId || acpProvider.ACP_PROVIDER_ID,
                        providerKind: 'acp',
                        providerName: getApiProviderLabel(target.providerId || acpProvider.ACP_PROVIDER_ID) || 'Google Antigravity ACP',
                        characterId: reqCharacterId,
                        storyScopeId: reqStoryScopeId,
                        chatLabel: isMainChat ? String(getCurrentCharacter()?.name || '') : '辅助任务',
                        ...metrics,
                        bodyHan: isMainChat ? metrics?.bodyHan : null
                    });
                }
            }).then(result => {
                if (isMainChat) {
                    acpState.pendingKeepAliveKeys = acpState.pendingKeepAliveKeys.filter(key => key !== conversationKey);
                    acpState.pendingKeepAliveNow = false;
                }
                return result;
            });
        }
        // AI Studio 使用模型默认思考档位，其他 Gemini 网关保留 medium 兼容逻辑。
        const reasoningEffort = resolveRequestReasoningEffort(rest.model, rest.reasoningEffort, target.url);
        const useProxy = shouldUseServerLlmProxy(target);
        const request = {
            url: useProxy
                ? `${serverClient.apiBase}/v1/proxy/chat/completions`
                : buildApiEndpoint(target.url, 'chat/completions'),
            apiKey: useProxy ? '' : target.apiKey,
            ...(useProxy ? { useServerProxy: true, upstreamApiUrl: target.url, upstreamProviderId: target.providerId } : {}),
            ...rest,
            ...(reasoningEffort ? { reasoningEffort } : {})
        };
        const resolvedProviderKind = classifyUsageProvider({ providerId: target.providerId, apiUrl: target.url });
        return requestChatCompletion({ ...request, onUsage: (usage, metrics) => recordApiUsage(usage, {
            type,
            model: request.model,
            apiUrl: target.url,
            apiKey: useProxy ? '' : target.apiKey,
            providerId: target.providerId || '',
            providerKind: resolvedProviderKind,
            providerName: getApiProviderLabel(target.providerId) || '',
            characterId: reqCharacterId,
            storyScopeId: reqStoryScopeId,
            chatLabel: getCurrentCharacter()?.name || '',
            ...metrics
        }) });
    };

    return requestTrackedChatCompletion;
}
