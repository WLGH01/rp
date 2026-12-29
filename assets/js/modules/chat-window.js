// Keep the read-only preview separate from the editable history and its watchers.
export function createChatWindow({ ref, computed, nextTick, chatHistory, chatContainer, messageElements, parseCot }) {
    const CHAT_RENDER_INITIAL_LIMIT = 20;
    const CHAT_RENDER_BATCH_SIZE = 10;
    const chatRenderLimit = ref(CHAT_RENDER_INITIAL_LIMIT);
    let isLoadingEarlierChatMessages = false;
    let isChatTopUnlockArmed = true;
    const resetChatRenderWindow = () => {
        chatRenderLimit.value = CHAT_RENDER_INITIAL_LIMIT;
        isChatTopUnlockArmed = true;
    };

    const hiddenChatMessageCount = computed(() => Math.max(0, chatHistory.value.length - chatRenderLimit.value));

    // O(1) 预计算首条用户消息和末条己方消息下标，消除模板里对每条消息调用 chatHistory.slice().some() 的 O(N²) 开销。
    const firstUserMessageIndex = computed(() => {
        const list = chatHistory.value;
        for (let i = 0; i < list.length; i += 1) {
            if (list[i]?.role === 'user') return i;
        }
        return -1;
    });
    const lastSelfMessageIndex = computed(() => {
        const list = chatHistory.value;
        for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i]?.isSelf) return i;
        }
        return -1;
    });

    // parseCot 轻量 LRU 缓存：单条消息在模板内会被多次读取，缓存后仅解析一次。
    const _parseCotCache = new Map();
    const parseCotMemo = (text) => {
        const key = typeof text === 'string' ? text : '';
        if (!key) return { cot: '', main: '', isClosed: true, closingTags: false };
        const hit = _parseCotCache.get(key);
        if (hit) return hit;
        const res = parseCot(key);
        _parseCotCache.set(key, res);
        if (_parseCotCache.size > 400) _parseCotCache.delete(_parseCotCache.keys().next().value);
        return res;
    };

    const displayedChatMessages = computed(() => {
        const startIndex = Math.max(0, chatHistory.value.length - chatRenderLimit.value);
        return chatHistory.value.slice(startIndex).map((msg, offset) => ({
            msg,
            index: startIndex + offset
        }));
    });

    const getChatScrollAnchor = () => {
        const container = chatContainer.value;
        const rawElements = messageElements.value;
        if (!container || !Array.isArray(rawElements) || rawElements.length === 0) return null;

        const containerTop = container.getBoundingClientRect().top;
        let anchorElement = null;
        let anchorIndex = Infinity;
        for (let i = 0; i < rawElements.length; i += 1) {
            const el = rawElements[i];
            const idx = Number(el?.dataset?.chatIndex);
            if (!el || !Number.isFinite(idx)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.bottom >= containerTop + 8 && idx < anchorIndex) {
                anchorIndex = idx;
                anchorElement = el;
            }
        }
        if (!anchorElement) {
            anchorElement = rawElements.find(el => el?.dataset?.chatIndex) || null;
        }
        if (!anchorElement) return null;

        return {
            index: anchorElement.dataset.chatIndex,
            topOffset: anchorElement.getBoundingClientRect().top - containerTop
        };
    };

    const restoreChatScrollAnchor = async (anchor, scrollSnapshot = null) => {
        const container = chatContainer.value;
        if (!container) return;

        await nextTick();

        const restoreByHeight = () => {
            if (!scrollSnapshot) return;
            container.scrollTop = scrollSnapshot.scrollTop + (container.scrollHeight - scrollSnapshot.scrollHeight);
        };

        if (!anchor) {
            restoreByHeight();
            return;
        }

        const anchorElement = container.querySelector(`[data-chat-index="${anchor.index}"]`);
        if (!anchorElement) {
            restoreByHeight();
            return;
        }

        const containerTop = container.getBoundingClientRect().top;
        const newTopOffset = anchorElement.getBoundingClientRect().top - containerTop;
        container.scrollTop += newTopOffset - anchor.topOffset;
    };

    const loadEarlierChatMessages = async (batchSize = CHAT_RENDER_BATCH_SIZE) => {
        if (hiddenChatMessageCount.value <= 0 || isLoadingEarlierChatMessages) return;
        isLoadingEarlierChatMessages = true;
        const anchor = getChatScrollAnchor();
        const container = chatContainer.value;
        const scrollSnapshot = container ? {
            scrollTop: container.scrollTop,
            scrollHeight: container.scrollHeight
        } : null;
        const previousStartIndex = Math.max(0, chatHistory.value.length - chatRenderLimit.value);
        const nextRenderLimit = Math.min(
            chatHistory.value.length,
            chatRenderLimit.value + batchSize
        );
        const nextStartIndex = Math.max(0, chatHistory.value.length - nextRenderLimit);

        for (let i = nextStartIndex; i < previousStartIndex; i++) {
            const message = chatHistory.value[i];
            if (!message || !['user', 'assistant'].includes(message.role)) continue;
            message.skipReveal = true;
            message.shouldAnimate = false;
        }

        chatRenderLimit.value = nextRenderLimit;

        try { await restoreChatScrollAnchor(anchor, scrollSnapshot); }
        finally { isLoadingEarlierChatMessages = false; }
    };

    let chatScrollRafId = null;
    const handleChatScroll = () => {
        if (chatScrollRafId !== null) return;
        const run = () => {
            chatScrollRafId = null;
            const container = chatContainer.value;
            if (!container || hiddenChatMessageCount.value <= 0) return;
            if (container.scrollTop > 160) {
                isChatTopUnlockArmed = true;
                return;
            }
            if (isChatTopUnlockArmed && container.scrollTop <= 80) {
                isChatTopUnlockArmed = false;
                loadEarlierChatMessages();
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            chatScrollRafId = requestAnimationFrame(run);
        } else {
            run();
        }
    };

    const preview = ref(null);
    const previewList = ref(null);
    let rows = [];
    let loaded = 0;
    let visible = 0;
    const clearPreview = () => {
        preview.value = null;
        rows = [];
    };
    const revealPreview = async () => {
        const el = previewList.value;
        if (!el || !preview.value || loaded <= visible || el.scrollTop > 80) return;
        const height = el.scrollHeight;
        visible = Math.min(loaded, visible + CHAT_RENDER_INITIAL_LIMIT);
        preview.value.messages = rows.slice(-visible);
        await nextTick();
        el.scrollTop += el.scrollHeight - height;
    };
    const showPreview = async (name, { messages, total, start }) => {
        const initial = start + messages.length === total;
        if (initial) {
            rows = [];
            visible = Math.min(CHAT_RENDER_INITIAL_LIMIT, messages.length);
        }
        // Store references by absolute index. Only visible messages enter Vue.
        for (let i = 0; i < messages.length; i++) rows[start + i] = messages[i];
        loaded = total - start;
        if (initial) {
            preview.value = { name, total, loaded, messages: rows.slice(-visible) };
            await nextTick();
            const el = previewList.value;
            if (el) {
                el.closest('[role="dialog"]')?.querySelector('button')?.focus({ preventScroll: true });
                el.scrollTop = el.scrollHeight;
            }
        } else if (preview.value) {
            preview.value.loaded = loaded;
            await revealPreview();
        }
    };
    const finishPreview = async () => {
        const el = previewList.value;
        if (!preview.value || !el || el.scrollHeight - el.clientHeight - el.scrollTop < 80) return false;
        const top = el.getBoundingClientRect().top;
        const row = Array.from(el.children).find(item => item.getBoundingClientRect().bottom > top);
        if (!row) return false;
        const anchor = { index: row.dataset.index, topOffset: row.getBoundingClientRect().top - top };
        chatRenderLimit.value = Math.max(CHAT_RENDER_INITIAL_LIMIT, visible);
        clearPreview();
        await nextTick();
        await restoreChatScrollAnchor(anchor);
        return true;
    };

    return { resetChatRenderWindow, hiddenChatMessageCount, firstUserMessageIndex, lastSelfMessageIndex,
        parseCotMemo, displayedChatMessages, loadEarlierChatMessages, handleChatScroll,
        preview, previewList, showPreview, revealPreview, clearPreview, finishPreview };
}
