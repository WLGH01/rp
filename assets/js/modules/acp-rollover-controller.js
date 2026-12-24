// Google Antigravity ACP 长会话总结（Rollover）与归档控制器模块（ES Module）。

export const createAcpRolloverController = ({
    Vue,
    settings,
    getMemorySettings,
    user,
    getChatHistory,
    getCurrentCharacter,
    getCurrentStoryBranch,
    getIsConversationBusy,
    getIsCurrentChatModelAcp,
    acpState,
    pendingFreshAcpChats,
    getCurrentAcpConversationKey,
    resetCurrentAcpSession,
    resolveProviderRequestTarget,
    isProviderTargetReady,
    requestTrackedChatCompletion,
    saveStoryBranchesForCharacter,
    ensureConversationMessageIds,
    normalizeAcpRolloverState,
    createEmptyAcpRolloverState,
    resolveAcpRolloverActiveHistory,
    collectRpHubRolloverPlan,
    buildRpHubRolloverSummaryMessages,
    stripAcpRolloverThinking,
    showToast
}) => {
    const { ref, computed } = Vue;

    const acpRolloverBusy = ref(false);
    const showAcpRolloverModal = ref(false);
    const acpRolloverModalMode = ref('manual');
    const acpRolloverDraft = ref('');
    const acpRolloverPendingPlan = ref(null);

    const currentAcpRolloverState = computed(() => normalizeAcpRolloverState(getCurrentStoryBranch()?.acpRollover));

    const currentAcpRolloverStats = computed(() => {
        const rollover = currentAcpRolloverState.value;
        const resolved = resolveAcpRolloverActiveHistory(getChatHistory(), rollover);
        const unarchivedVisibleFloors = resolved.activeMessages.filter(
            msg => msg && ['user', 'assistant'].includes(msg.role) && msg.hidden !== true
        ).length;
        return {
            unarchivedVisibleFloors,
            pendingFresh: pendingFreshAcpChats.has(getCurrentAcpConversationKey()),
            pendingRefresh: acpState.pendingKeepAliveNow || acpState.pendingKeepAliveKeys.includes(getCurrentAcpConversationKey()),
            generating: Boolean(getIsConversationBusy()),
            readyToArchive: Math.max(0, unarchivedVisibleFloors - settings.acpRolloverKeepFloors),
            archivedFloors: rollover.archivedFloors,
            summaryLength: rollover.summary.length,
            hasSummary: Boolean(rollover.summary),
            hasUndoSnapshot: Boolean(rollover.previousSnapshot),
            isActive: resolved.isActive
        };
    });

    const resolveAcpRolloverSummaryTarget = () => {
        const memorySettings = getMemorySettings();
        const classicModel = String(memorySettings?.classicModel || '').trim();
        if (classicModel) {
            const classicTarget = resolveProviderRequestTarget(classicModel, memorySettings.classicModelProviderId);
            if (classicTarget.kind !== 'acp' && isProviderTargetReady(classicTarget)) {
                return { model: classicModel, providerId: memorySettings.classicModelProviderId, target: classicTarget };
            }
        }
        const mainModel = String(settings.model || '').trim();
        const mainTarget = resolveProviderRequestTarget(mainModel, settings.modelProviderId);
        if (!isProviderTargetReady(mainTarget)) {
            throw new Error('请先配置可用的模型接口');
        }
        if (!mainModel) throw new Error('请先选择用于总结的模型');
        return { model: mainModel, providerId: settings.modelProviderId, target: mainTarget };
    };

    const requestAcpRolloverSummaryText = async (plan) => {
        const sourceKey = getCurrentAcpConversationKey();
        const { model, providerId, target } = resolveAcpRolloverSummaryTarget();
        const history = getChatHistory();
        const messagesToSummarize = plan.summarizeIndices.map(idx => history[idx]).filter(Boolean);
        const requestMessages = buildRpHubRolloverSummaryMessages({
            existingSummary: currentAcpRolloverState.value.summary,
            messagesToSummarize,
            charName: String(getCurrentCharacter()?.name || '角色').trim(),
            userName: String(user.name || '用户').trim(),
            promptTemplate: settings.acpRolloverSummaryPrompt
        });
        const result = await requestTrackedChatCompletion({
            providerId,
            model,
            temperature: 0.2,
            stream: false,
            messages: requestMessages,
            allowUserInitiatedAcpRollover: true,
            ...(target.kind === 'acp' ? { reasoningEffort: 'minimal', resetSession: true } : {})
        }, 'acp_rollover');
        if (sourceKey !== getCurrentAcpConversationKey()) throw new Error('已切换角色或分支，未写入本次总结');
        const cleaned = stripAcpRolloverThinking(result?.content || '');
        if (!cleaned) throw new Error('模型未返回有效的前情总结内容');
        return cleaned;
    };

    const commitAcpRolloverState = async ({ summary = '', archivedUntilMessageId = '', addedFloors = 0, resetSession = true } = {}) => {
        const branch = getCurrentStoryBranch();
        if (!branch) return;
        const prev = normalizeAcpRolloverState(branch.acpRollover);
        const prevSnap = (summary || prev.summary || prev.archivedUntilMessageId || prev.archivedFloors > 0)
            ? {
                summary: prev.summary,
                archivedUntilMessageId: prev.archivedUntilMessageId,
                archivedFloors: prev.archivedFloors,
                updatedAt: prev.updatedAt || Date.now()
            }
            : null;
        const cleanSummary = String(summary || '').trim();
        branch.acpRollover = cleanSummary
            ? {
                summary: cleanSummary,
                archivedUntilMessageId: String(archivedUntilMessageId || prev.archivedUntilMessageId || '').trim(),
                archivedFloors: Math.max(0, prev.archivedFloors + Math.max(0, Number(addedFloors) || 0)),
                updatedAt: Date.now(),
                previousSnapshot: prevSnap
            }
            : { ...createEmptyAcpRolloverState(), previousSnapshot: prevSnap };
        await saveStoryBranchesForCharacter(getCurrentCharacter());
        if (settings.acpEnabled && resetSession && (getIsCurrentChatModelAcp() || acpState.authenticated)) {
            await resetCurrentAcpSession(true);
        }
    };

    const undoLastAcpRollover = async () => {
        const branch = getCurrentStoryBranch();
        if (!branch) return;
        const cur = normalizeAcpRolloverState(branch.acpRollover);
        if (!cur.previousSnapshot) {
            showToast('当前没有可撤销的上一次总结快照', 'warning');
            return;
        }
        acpRolloverBusy.value = true;
        try {
            branch.acpRollover = {
                summary: cur.previousSnapshot.summary,
                archivedUntilMessageId: cur.previousSnapshot.archivedUntilMessageId,
                archivedFloors: cur.previousSnapshot.archivedFloors,
                updatedAt: cur.previousSnapshot.updatedAt || Date.now(),
                previousSnapshot: null
            };
            await saveStoryBranchesForCharacter(getCurrentCharacter());
            if (settings.acpEnabled && (getIsCurrentChatModelAcp() || acpState.authenticated)) {
                await resetCurrentAcpSession(true);
            }
            showToast('已撤销上一次长会话总结并恢复之前归档点', 'success');
        } catch (error) {
            showToast(error?.message || '撤销长会话总结失败', 'error');
        } finally {
            acpRolloverBusy.value = false;
        }
    };

    const runManualAcpRollover = async () => {
        if (acpRolloverBusy.value) return;
        const char = getCurrentCharacter();
        const history = getChatHistory();
        if (!char || history.length === 0) {
            showToast('当前没有可总结的对话内容', 'warning');
            return;
        }
        acpRolloverBusy.value = true;
        try {
            await ensureConversationMessageIds();
            const plan = collectRpHubRolloverPlan(getChatHistory(), {
                charName: char?.name || '角色',
                userName: user.name || '用户',
                existingRollover: currentAcpRolloverState.value,
                keepFloors: settings.acpRolloverKeepFloors,
                triggerInterval: 0,
                excludeLastUserMessage: false,
                includeManual: true
            });
            if (plan.oversized) throw new Error('首条待归档正文超过 6 万字符，已保留原文，未移动归档点');
            if (!plan.shouldRollover) {
                showToast(`当前未归档楼层仅 ${plan.visibleCount} 条，尚无早于「保留最近 ${settings.acpRolloverKeepFloors} 条」的对话可归档`, 'warning');
                return;
            }
            showToast(`正在总结前 ${plan.summarizeIndices.length} 条对话（完成后可编辑确认）...`, 'info');
            const draftSummary = await requestAcpRolloverSummaryText(plan);
            acpRolloverPendingPlan.value = plan;
            acpRolloverModalMode.value = 'manual';
            acpRolloverDraft.value = draftSummary;
            showAcpRolloverModal.value = true;
        } catch (error) {
            showToast(error?.message || '生成前情总结失败', 'error');
        } finally {
            acpRolloverBusy.value = false;
        }
    };

    const openAcpRolloverSummaryEditor = () => {
        if (!getCurrentCharacter()) {
            showToast('请先选择一个角色', 'warning');
            return;
        }
        acpRolloverPendingPlan.value = null;
        acpRolloverModalMode.value = 'edit';
        acpRolloverDraft.value = currentAcpRolloverState.value.summary;
        showAcpRolloverModal.value = true;
    };

    const confirmAcpRolloverModal = async () => {
        const clean = String(acpRolloverDraft.value || '').trim();
        if (!clean) {
            showToast('前情总结不能为空；如需清除请点击「清空前情总结」', 'warning');
            return;
        }
        acpRolloverBusy.value = true;
        try {
            if (acpRolloverModalMode.value === 'manual' && acpRolloverPendingPlan.value) {
                const plan = acpRolloverPendingPlan.value;
                await commitAcpRolloverState({
                    summary: clean,
                    archivedUntilMessageId: plan.nextArchivedUntilMessageId,
                    addedFloors: plan.summarizeIndices.length,
                    resetSession: true
                });
                showToast(`已归档前 ${plan.summarizeIndices.length} 条对话并重置 ACP 会话（聊天窗口完整原文保留）`, 'success');
            } else {
                await commitAcpRolloverState({
                    summary: clean,
                    archivedUntilMessageId: currentAcpRolloverState.value.archivedUntilMessageId,
                    addedFloors: 0,
                    resetSession: true
                });
                showToast('已更新前情总结并重置 ACP 会话', 'success');
            }
            showAcpRolloverModal.value = false;
            acpRolloverPendingPlan.value = null;
        } catch (error) {
            showToast(error?.message || '保存前情总结失败', 'error');
        } finally {
            acpRolloverBusy.value = false;
        }
    };

    const clearAcpRolloverSummary = async () => {
        acpRolloverBusy.value = true;
        try {
            await commitAcpRolloverState({ summary: '', archivedUntilMessageId: '', addedFloors: 0, resetSession: true });
            showAcpRolloverModal.value = false;
            acpRolloverPendingPlan.value = null;
            showToast('已清空当前分支的前情归档并重置 ACP 会话', 'info');
        } catch (error) {
            showToast(error?.message || '清空前情总结失败', 'error');
        } finally {
            acpRolloverBusy.value = false;
        }
    };

    const maybeAutoAcpRolloverBeforeSend = async () => {
        if (pendingFreshAcpChats.has(getCurrentAcpConversationKey())) return;
        const char = getCurrentCharacter();
        if (!settings.acpAutoRolloverEnabled || acpRolloverBusy.value || !char) return;
        if (!getIsCurrentChatModelAcp()) return;
        await ensureConversationMessageIds();
        const plan = collectRpHubRolloverPlan(getChatHistory(), {
            charName: char?.name || '角色',
            userName: user.name || '用户',
            existingRollover: currentAcpRolloverState.value,
            keepFloors: settings.acpRolloverKeepFloors,
            triggerInterval: settings.acpRolloverFloorInterval,
            excludeLastUserMessage: true,
            includeManual: false,
            contextUsage: acpState.lastContextUsage
        });
        if (plan.oversized) showToast('待归档单条消息超长，本次保留原文并跳过总结', 'warning');
        if (!plan.shouldRollover) return;

        acpRolloverBusy.value = true;
        const triggerDesc = plan.triggeredBy === 'context_watermark'
            ? 'ACP 上下文占用已达高位水位'
            : `未归档对话已达 ${plan.priorVisibleCount} 条`;
        showToast(`${triggerDesc}，正在静默总结前 ${plan.summarizeIndices.length} 条并开启新 ACP 会话...`, 'info');
        try {
            const summary = await requestAcpRolloverSummaryText(plan);
            await commitAcpRolloverState({
                summary,
                archivedUntilMessageId: plan.nextArchivedUntilMessageId,
                addedFloors: plan.summarizeIndices.length,
                resetSession: true
            });
            showToast(`已自动总结前 ${plan.summarizeIndices.length} 条并无缝开启新 ACP 会话（保留最近 ${plan.retainedIndices.length} 条原文）`, 'success');
        } catch (error) {
            showToast(`自动总结开启新会话未完成，本次保留原上下文继续发送：${error?.message || '未知错误'}`, 'warning');
        } finally {
            acpRolloverBusy.value = false;
        }
    };

    return {
        acpRolloverBusy,
        showAcpRolloverModal,
        acpRolloverModalMode,
        acpRolloverDraft,
        acpRolloverPendingPlan,
        currentAcpRolloverState,
        currentAcpRolloverStats,
        resolveAcpRolloverSummaryTarget,
        requestAcpRolloverSummaryText,
        commitAcpRolloverState,
        undoLastAcpRollover,
        runManualAcpRollover,
        openAcpRolloverSummaryEditor,
        confirmAcpRolloverModal,
        clearAcpRolloverSummary,
        maybeAutoAcpRolloverBeforeSend
    };
};
