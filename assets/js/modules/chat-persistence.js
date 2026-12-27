export function createChatPersistence({
    getCurrentStoryBranchScopeId, chatHistory, serverAuth, serverClient, cloneForStorage,
    getMainDb, initDB, setScopedStoredValue, isDatabaseClosingError, showToast, isGenerating, isRemoteGenerating
}) {
    let chatHistorySaveTimer = null;
    let chatHistorySaveQueue = Promise.resolve(true);
    let lastChatSaveErrorToastAt = 0;

    const isRetryableChatStorageError = (error) => {
        const name = String(error?.name || '');
        return isDatabaseClosingError(error)
            || ['AbortError', 'UnknownError', 'InvalidStateError', 'TransactionInactiveError'].includes(name);
    };

    const notifyChatSaveFailure = (error) => {
        console.error('Failed to save chat history after retries:', error);
        const now = Date.now();
        if (now - lastChatSaveErrorToastAt < 5000) return;
        lastChatSaveErrorToastAt = now;
        const message = error?.name === 'QuotaExceededError'
            ? '存储空间不足，聊天记录未能保存，请先释放浏览器存储空间'
            : '聊天记录保存失败，旧记录未被覆盖，请不要刷新并稍后重试';
        showToast(message, 'error', 5000);
    };

    const saveChatHistoryNow = (storyScopeId = getCurrentStoryBranchScopeId(), history = chatHistory.value) => {
        if (chatHistorySaveTimer) {
            clearTimeout(chatHistorySaveTimer);
            chatHistorySaveTimer = null;
        }
        if (!storyScopeId) return Promise.resolve(false);

        try {
            // Capture before entering the async queue. Reuse unchanged rows from
            // the acknowledged branch and take a private copy of edited rows.
            const historyToSave = serverAuth.enabled
                ? serverClient.captureChat(storyScopeId, history) : cloneForStorage(history);
            const saveTask = async () => {
                let lastError = null;
                for (let attempt = 1; attempt <= 3; attempt++) {
                    try {
                        if (!getMainDb()) await initDB();
                        await setScopedStoredValue('chat', storyScopeId, historyToSave, { clone: false, display: true });
                        return true;
                    } catch (error) {
                        lastError = error;
                        if (attempt === 3 || !isRetryableChatStorageError(error)) break;
                        await new Promise(resolve => setTimeout(resolve, attempt * 250));
                    }
                }
                notifyChatSaveFailure(lastError);
                return false;
            };

            chatHistorySaveQueue = chatHistorySaveQueue.then(saveTask, saveTask);
            return chatHistorySaveQueue;
        } catch (error) {
            notifyChatSaveFailure(error);
            return Promise.resolve(false);
        }
    };

    const scheduleChatHistorySave = () => {
        if (chatHistorySaveTimer) clearTimeout(chatHistorySaveTimer);
        const delay = (isGenerating.value || isRemoteGenerating.value) ? 1500 : 300;
        chatHistorySaveTimer = setTimeout(() => {
            chatHistorySaveTimer = null;
            saveChatHistoryNow();
        }, delay);
    };

    const flushPendingChatHistorySave = async () => {
        if (chatHistorySaveTimer) {
            await saveChatHistoryNow();
            return;
        }
        await chatHistorySaveQueue;
    };

    return {
        saveChatHistoryNow, scheduleChatHistorySave, flushPendingChatHistorySave, isRetryableChatStorageError,
        get pending() { return chatHistorySaveTimer !== null; },
        get queue() { return chatHistorySaveQueue; }
    };
}
