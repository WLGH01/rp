// RPHub C/S 服务端 API 客户端、多租户认证与细粒度云端存储适配器（零外部依赖）。
(function () {
    const META = typeof document !== 'undefined' ? document.querySelector('meta[name="rphub-sync-api"]') : null;
    const API_BASE = String(META?.content || '/api').trim().replace(/\/+$/, '');
    // A duplicated tab inherits sessionStorage but must receive the original tab's events.
    const CLIENT_ID = globalThis.crypto?.randomUUID?.() || 'tab_' + Date.now() + '_' + Math.random();

    const SETTINGS_BUNDLE_KEYS = new Set([
        'settings',
        'memory_settings',
        'worldinfo_settings',
        'user',
        'user_profiles',
        'active_profile_id',
        'last_active_char'
    ]);
    const COLLECTION_KEYS = new Set([
        'worldinfo',
        'global_worldinfo',
        'regex',
        'global_regex',
        'global_ui_templates',
        'active_tools',
        'chargen'
    ]);

    let cachedBundle = null;
    let bundlePromise = null;
    let cachedSecretStatus = { top: {}, apiProviderKeys: {} };
    let settingsRevision = 1;
    let eventSource = null;
    let onConflict;

    // 最近访问的角色会话内存 LRU 缓存（上限 5 个，切卡秒开且严格控内存）
    const MAX_CHAR_SESSION_CACHE = 5;
    const charSessionCache = new Map();
    const charSessionInFlight = new Map();
    // Only the latest selection can commit. Invalidation also covers responses
    // already delivered to the caller while the previous card is still saving.
    let selectionRead;
    const beginSessionRead = uuid => {
        if (selectionRead && selectionRead.uuid !== uuid) charSessionInFlight.delete(selectionRead.uuid);
        return (selectionRead = { uuid, invalidated: false });
    };

    const getCachedCharSession = (charUuid) => {
        const key = String(charUuid || '').trim();
        if (!key || !charSessionCache.has(key)) return null;
        const val = charSessionCache.get(key);
        // 刷新 LRU 顺序
        charSessionCache.delete(key);
        charSessionCache.set(key, val);
        return val;
    };

    const setCachedCharSession = (charUuid, session) => {
        const key = String(charUuid || '').trim();
        if (!key) return;
        if (charSessionCache.has(key)) charSessionCache.delete(key);
        charSessionCache.set(key, session);
        while (charSessionCache.size > MAX_CHAR_SESSION_CACHE) {
            const oldestKey = charSessionCache.keys().next().value;
            charSessionCache.delete(oldestKey);
        }
    };

    const invalidateCharacterSession = (charUuid = '') => {
        const key = String(charUuid || '').trim().split('::branch::')[0];
        if (selectionRead && (!key || selectionRead.uuid === key)) selectionRead.invalidated = true;
        if (!key) {
            charSessionInFlight.clear();
            charSessionCache.clear();
            return;
        }
        const characterKey = key.split('::branch::')[0];
        charSessionInFlight.delete(characterKey);
        charSessionCache.delete(characterKey);
    };

    const getChatMessagesPage = (scope, { limit = 60, beforeSeq = null } = {}) => {
        const qs = new URLSearchParams({ limit: String(limit) });
        if (beforeSeq != null) qs.set('beforeSeq', String(beforeSeq));
        return apiRequest('/v1/scoped/chat/' + encodeURIComponent(scope) + '?' + qs);
    };

    // The UI can preview the tail, but only a contiguous, single-version
    // history can reach the editable session, cache or persistence layer.
    const completeSession = async (key, session, onPage, isCurrent) => {
        if (!session.chatPage) return session; // legacy server
        const { chatPage, scopeId, revision, memoryRevision, branchRevision } = session;
        const { total } = chatPage;
        const branch = session.activeBranchId || 'main';
        const expectedScope = branch === 'main' ? key : key + '::branch::' + branch;
        if (scopeId !== expectedScope || !Number.isSafeInteger(total) || total < 0 ||
            !Number.isSafeInteger(revision)) throw Error('会话分页信息不完整');
        const pages = [];
        let cursor = total;
        let page = { ...chatPage, data: session.chat };
        while (true) {
            if (!isCurrent()) throw Error('会话读取已取消');
            if (!Array.isArray(page.data) || page.total !== total || (cursor && !page.data.length) ||
                page.oldestSeq !== cursor - page.data.length || page.oldestSeq < 0 ||
                page.hasMore !== (page.oldestSeq > 0)) throw Error('聊天分页不连续');
            pages.push(page.data);
            cursor = page.oldestSeq;
            if (!cursor) break;
            onPage?.({ messages: page.data, total, start: cursor });
            page = await getChatMessagesPage(scopeId, { limit: 120, beforeSeq: cursor });
            if (page.revision !== revision || page.memoryRevision !== memoryRevision ||
                page.branchRevision !== branchRevision) throw Error('会话在分页期间已变化');
        }
        if (pages.length > 1) session.chat = pages.reverse().flat();
        delete session.chatPage;
        return session;
    };

    const readSessionSnapshot = async (charUuid, { force = false, forDisplay = false, onPage } = {}) => {
        const key = String(charUuid || '').trim();
        if (!key) return null;
        if (!force) {
            const cached = getCachedCharSession(key);
            if (cached) return cached;
        }
        if (charSessionInFlight.has(key)) return charSessionInFlight.get(key);
        // 大会话只供当前视图使用，切卡后允许回收，避免 LRU 驻留多份长聊天。
        let cacheable = false;
        const promise = apiRequest(`/v1/character-session/${encodeURIComponent(key)}` + (forDisplay ? '?limit=60' : ''), {
            timeoutMs: 30_000,
            onResponseSize: length => { cacheable = length <= 1024 * 1024; }
        })
            .then(async (res) => {
                if (res.chatPage?.hasMore) cacheable = false;
                await completeSession(key, res, onPage, () => charSessionInFlight.get(key) === promise);
                if (charSessionInFlight.get(key) === promise) {
                    if (cacheable) setCachedCharSession(key, res);
                    else charSessionCache.delete(key);
                }
                return res;
            })
            .finally(() => {
                if (charSessionInFlight.get(key) === promise) charSessionInFlight.delete(key);
            });
        charSessionInFlight.set(key, promise);
        return promise;
    };

    const fetchCharacterSession = async (uuid, options) => {
        if (options?.incremental && displayed?.uuid === uuid && displayed.chat) {
            // This response depends on the caller's exact checkpoint. Do not
            // share it with the full-session LRU or with a concurrent switch.
            const { chat, scope, memoryRevision, classic_memories } = displayed;
            const query = new URLSearchParams({
                chatScope: scope, chatRevision: chatVersions.get(scope), chatLength: chat.length
            });
            if (Number.isSafeInteger(memoryRevision) && classic_memories !== undefined) {
                query.set('memoryRevision', memoryRevision);
            }
            const session = await apiRequest('/v1/character-session/' + encodeURIComponent(uuid) + '?' + query,
                { timeoutMs: 30_000 });
            if (session.memoriesUnchanged) {
                if (session.scopeId !== scope || session.memoryRevision !== memoryRevision || !classic_memories) {
                    throw new Error('记忆版本与当前分支不匹配');
                }
                if (options.reuseDisplayed) session.keepMemories = true;
                else session.memories = copyChatValue(classic_memories);
            }
            if (!session.chatDelta) return session;
            if (session.scopeId !== scope || session.chatDelta.baseLength !== chat.length) {
                throw new Error('聊天增量与当前分支不匹配');
            }
            if (options.reuseDisplayed && !session.chatDelta.changes.length) {
                session.keepChat = true;
                delete session.chatDelta;
                return session;
            }
            const rows = [];
            let offset = 0;
            for (const { start, remove, items } of session.chatDelta.changes) {
                if (!Number.isSafeInteger(start) || !Number.isSafeInteger(remove) || start < offset ||
                    remove < 0 || start + remove > chat.length || !Array.isArray(items)) {
                    throw new Error('无效的聊天增量范围');
                }
                while (offset < start) rows.push(chat[offset++]);
                offset += remove;
                for (const item of items) rows.push(item);
            }
            while (offset < chat.length) rows.push(chat[offset++]);
            // Display preparation mutates rows. Never expose acknowledged objects.
            session.chat = copyChatValue(rows);
            delete session.chatDelta;
            return session;
        }
        const session = await readSessionSnapshot(uuid, options);
        // Rendering and editing mutate messages. Never expose the LRU's objects
        // to a live view. Oversized sessions are already uncached.
        if (options?.forDisplay && session && charSessionCache.get(uuid) === session) {
            return JSON.parse(JSON.stringify(session));
        }
        return session;
    };

    const apiRequest = async (pathname, { method = 'GET', body, headers = {}, timeoutMs = 45_000, signal, onResponseSize } = {}) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const onExternalAbort = () => controller.abort();
        if (signal?.aborted) controller.abort();
        else signal?.addEventListener('abort', onExternalAbort, { once: true });
        try {
            const res = await fetch(`${API_BASE}${pathname}`, {
                method,
                credentials: 'same-origin',
                headers: {
                    Accept: 'application/json',
                    'X-RPHub-Client-Id': CLIENT_ID,
                    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                    ...headers
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                signal: controller.signal
            });
            const text = await res.text();
            onResponseSize?.(text.length);
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
            if (!res.ok) {
                const err = new Error(data?.error || `HTTP ${res.status}`);
                if (res.status === 409 && data?.currentRevision !== undefined) onConflict?.();
                err.status = res.status;
                err.data = data;
                throw err;
            }
            return data || {};
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onExternalAbort);
        }
    };

    const detectServerMode = async () => {
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const health = await apiRequest('/v1/health', { timeoutMs: 6000 });
                return {
                    available: true,
                    multitenant: health?.mode === 'server-multitenant',
                    initialized: Boolean(health?.initialized)
                };
            } catch (err) {
                const status = Number(err?.status) || 0;
                const retryable = !status || status === 502 || status === 503 || status === 504;
                if (attempt < maxAttempts && retryable) {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    continue;
                }
                return { available: false, multitenant: false, initialized: false };
            }
        }
        return { available: false, multitenant: false, initialized: false };
    };

    const bootstrap = () => apiRequest('/v1/auth/bootstrap', { timeoutMs: 8000 });
    const fetchMe = () => apiRequest('/v1/auth/me', { timeoutMs: 10000 });
    const login = (payload) => apiRequest('/v1/auth/login', { method: 'POST', body: payload });
    const register = (payload) => apiRequest('/v1/auth/register', { method: 'POST', body: payload });
    const logout = () => apiRequest('/v1/auth/logout', { method: 'POST', body: {} });
    const changePassword = (payload) => apiRequest('/v1/auth/password', { method: 'POST', body: payload });
    const revokeSession = (sessionId) => apiRequest(`/v1/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });

    // --- 管理员接口 ---
    const adminListUsers = () => apiRequest('/v1/admin/users');
    const adminCreateUser = (payload) => apiRequest('/v1/admin/users', { method: 'POST', body: payload });
    const adminUpdateUser = (id, patch) => apiRequest(`/v1/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    const adminResetPassword = (id, newPassword) => apiRequest(`/v1/admin/users/${encodeURIComponent(id)}/reset-password`, { method: 'POST', body: { newPassword } });
    const adminUpdateSystem = (patch) => apiRequest('/v1/admin/system', { method: 'PATCH', body: patch });
    const adminCreateInvite = (payload) => apiRequest('/v1/admin/invites', { method: 'POST', body: payload });
    const adminDeleteInvite = (code) => apiRequest(`/v1/admin/invites/${encodeURIComponent(code)}`, { method: 'DELETE' });

    // --- 媒体归档（图片去重存盘到当前账号目录）---
    const fetchAsDataUrl = async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    };

    const archiveImage = async ({ url, data, character, prompt, model, size, source, jobId, expectedUserId } = {}) => {
        try {
            let payloadData = data;
            if (!payloadData && url) payloadData = await fetchAsDataUrl(url);
            if (!payloadData) return { ok: false, skipped: true, error: '没有图片数据' };
            const body = { data: payloadData, character, prompt, model, size, source, jobId, expectedUserId };
            try {
                const result = await apiRequest('/v1/files/images', { method: 'POST', body, timeoutMs: 60_000 });
                return {
                    ok: true,
                    deduplicated: !!result?.deduplicated,
                    id: result?.id,
                    hash: result?.sha256,
                    url: result?.url || result?.apiUrl || '',
                    apiUrl: result?.apiUrl || result?.url || ''
                };
            } catch (error) {
                // 待归档队列统一安排重试，不重复提交超额或已切换账号的请求。
                if (expectedUserId || error.status === 413) throw error;
                await new Promise(resolve => setTimeout(resolve, 1200));
                const result = await apiRequest('/v1/files/images', { method: 'POST', body, timeoutMs: 60_000 });
                return {
                    ok: true,
                    deduplicated: !!result?.deduplicated,
                    id: result?.id,
                    hash: result?.sha256,
                    retried: true,
                    url: result?.url || result?.apiUrl || '',
                    apiUrl: result?.apiUrl || result?.url || ''
                };
            }
        } catch (error) {
            console.warn('生图归档失败:', error.message);
            return { ok: false, error: error.message, status: error.status };
        }
    };

    const imageStats = async () => {
        try {
            const res = await apiRequest('/v1/files/stats', { timeoutMs: 10_000 });
            return { ok: true, ...res };
        } catch (error) {
            return { ok: false, error: error.message };
        }
    };

    // --- 历史图缓存：服务端按需查询与单条增量写入（不再每次全量拉取/同步几万条）---
    const getImageCacheStats = () => apiRequest('/v1/image-cache/stats', { timeoutMs: 10_000 });
    const lookupImageCache = (keys = [], expectedUserId) => apiRequest('/v1/image-cache/lookup', {
        method: 'POST',
        body: { keys, expectedUserId },
        timeoutMs: 10_000
    });
    const reserveImageVersion = expectedUserId => apiRequest('/v1/image-cache/version', {
        method: 'POST', body: { expectedUserId }, timeoutMs: 10000
    });
    const upsertImageCacheEntry = (key, entry, expectedUserId) => apiRequest('/v1/image-cache/entry', {
        method: 'PUT',
        body: { key, entry, expectedUserId },
        timeoutMs: 15_000
    });

    // --- 角色卡按需详情读取与单卡保存 ---
    const fetchCharacterDetail = async (uuid) => {
        const res = await apiRequest(`/v1/characters/${encodeURIComponent(uuid)}`, { timeoutMs: 15_000 });
        return res?.character || null;
    };

    // Only adopt a version together with the data actually shown by this tab.
    const chatVersions = new Map();
    const scopeVersions = { chat: chatVersions, classic_memories: new Map(), branches: new Map() };
    // Keep one acknowledged snapshot. Compare actual fields (including nested
    // tool calls and variables) without serializing the whole transcript.
    let displayed;
    const raw = value => window.Vue?.toRaw?.(value) ?? value;
    const copyChatValue = value => window.RPHubStorage?.unwrapForStorage
        ? window.RPHubStorage.unwrapForStorage(value) : JSON.parse(JSON.stringify(value));
    const sameChatValue = (a, b, message = true) => {
        if (a === b) return true;
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
        if (Array.isArray(a) !== Array.isArray(b) || (Array.isArray(a) && a.length !== b.length)) return false;
        for (const key of Object.keys(a)) {
            // Scrolling through older messages only changes their reveal animation.
            if (message && (key === 'skipReveal' || key === 'shouldAnimate')) continue;
            if (!sameChatValue(a[key], b[key], false)) return false;
        }
        for (const key of Object.keys(b)) {
            if (message && (key === 'skipReveal' || key === 'shouldAnimate')) continue;
            if (b[key] !== undefined && !Object.hasOwn(a, key)) return false;
        }
        return true;
    };
    const matchesChat = (snapshot, live) => {
        const rows = raw(live);
        return snapshot?.length === rows.length && snapshot.every((row, i) => sameChatValue(row, raw(rows[i])));
    };
    const snapshots = new WeakSet();
    const captureChat = (scope, messages) => {
        if (!Array.isArray(messages)) throw new TypeError('聊天记录格式错误');
        if (snapshots.has(messages)) return messages;
        const previous = displayed?.scope === scope ? displayed.chat : undefined;
        const delta = messages.length - (previous?.length ?? 0);
        const rows = raw(messages).map((item, index) => {
            const row = raw(item);
            if (previous) {
                if (sameChatValue(row, previous[index])) return previous[index];
                if (delta && sameChatValue(row, previous[index - delta])) return previous[index - delta];
            }
            return copyChatValue(row);
        });
        snapshots.add(rows);
        return rows;
    };
    // Snapshot before queuing an asynchronous write. Share unchanged rows
    // instead of cloning and serializing every embedding on each edit.
    const matchesMemories = (a, b) => sameChatValue(a, raw(b), false);
    const memorySnapshots = new WeakSet();
    const captureMemories = (scope, items, previous = displayed?.scope === scope ? displayed.classic_memories : undefined) => {
        if (!Array.isArray(items)) throw new TypeError('记忆列表格式错误');
        if (memorySnapshots.has(items)) return items;
        const rows = raw(items).map((item, i) => previous && matchesMemories(previous[i], item)
            ? previous[i] : copyChatValue(raw(item)));
        memorySnapshots.add(rows);
        return rows;
    };
    const diffRows = (before, after, message = true) => {
        const changes = [];
        const add = (start, remove, items) => {
            const last = changes.at(-1);
            if (last && last.start + last.remove === start) {
                last.remove += remove;
                for (const item of items) last.items.push(item);
            } else changes.push({ start, remove, items });
        };
        const common = Math.min(before.length, after.length);
        const removed = before.length - common, added = after.length - common;
        // Position one insertion/deletion where it preserves the most rows,
        // even when unrelated messages were edited in the same debounce window.
        let pivot = common;
        if (added || removed) {
            pivot = 0;
            let score = 0, best = 0;
            for (let i = 0; i < common; i++) {
                if (sameChatValue(before[i], after[i], message)) score++;
                if (sameChatValue(before[i + removed], after[i + added], message)) score--;
                if (score >= best) { best = score; pivot = i + 1; }
            }
        }
        for (let i = 0; i <= common; i++) {
            if (i === pivot && (added || removed)) add(i, removed, after.slice(i, i + added));
            if (i === common) break;
            const start = i < pivot ? i : i + removed;
            const row = after[i < pivot ? i : i + added];
            if (!sameChatValue(before[start], row, message)) add(start, 1, [row]);
        }
        return { baseLength: before.length, changes };
    };
    const acceptChat = (scope, revision, state) => {
        chatVersions.set(String(scope), revision);
        if (state?.memoryRevision != null) scopeVersions.classic_memories.set(String(scope), state.memoryRevision);
        if (state?.branchRevision != null) scopeVersions.branches.set(String(scope).split('::branch::')[0], state.branchRevision);
        const runtime = state?.keepMemories ? displayed.classic_memories :
            Array.isArray(state?.memories) ? captureMemories(scope, state.memories) : undefined;
        const persisted = Array.isArray(state?.persistedMemories)
            ? captureMemories(scope, state.persistedMemories, runtime) : runtime;
        displayed = state && {
            scope, uuid: String(scope).split('::branch::')[0],
            chat: state.keepChat ? displayed.chat : state.chat && captureChat(scope, state.chat),
            memoryRevision: state.memoryRevision,
            memoryRows: state.keepMemories ? displayed.memoryRows : state.memoryRevision != null ? persisted : undefined,
            classic_memories: runtime,
            branches: JSON.stringify(state.branches)
        };
    };
    const isDisplayedValueSaved = (scope, name, value) =>
        displayed?.scope === scope && value !== undefined &&
        (name === 'chat' ? matchesChat(displayed.chat, value) :
            name === 'classic_memories' ? matchesMemories(displayed.classic_memories, value) : displayed[name] === value);
    const acceptCardRepresentation = (before, after) => {
        const entry = cardSnapshot.get(before.uuid);
        if (entry && before.uuid === after.uuid && entry[1] === JSON.stringify(before)) {
            entry[1] = JSON.stringify(after);
        }
    };
    let cardVersion = 0;
    let cardSnapshot = new Map();
    let cardQueue = Promise.resolve();
    let pendingWrites = 0;
    let writeEpoch = 0;
    const readBundle = () => apiRequest('/v1/settings');
    // Loaded objects may be edited in place by Vue. Keep immutable comparisons.
    let savedSettings = new Map();
    const acceptBundle = bundle => {
        cachedBundle = bundle;
        savedSettings = new Map(Object.entries(bundle).map(([key, value]) => [key, JSON.stringify(value)]));
        cachedSecretStatus = bundle.secretStatus || { top: {}, apiProviderKeys: {} };
        settingsRevision = Number(bundle.revision) || 1;
    };
    const collectionSnapshots = new Map();
    const readCollection = name => apiRequest('/v1/collections/' + encodeURIComponent(name));
    const acceptCollection = (name, { revision, data }) => {
        collectionSnapshots.set(name, { revision, serialized: JSON.stringify(data ?? null) });
    };
    const snapshot = list => new Map(list.map((c, index) => [c.uuid, [index, JSON.stringify(c)]]));
    const readCards = () => apiRequest('/v1/characters?mode=summary');
    const acceptCards = (res, list = res.characters) => {
        cardVersion = res.revision;
        cardSnapshot = snapshot(list);
    };
    const hasPendingWrites = () => pendingWrites > 0;
    const trackWrite = async fn => {
        writeEpoch++;
        pendingWrites++;
        try { return await fn(); }
        finally { pendingWrites--; }
    };
    const queueCards = fn => trackWrite(() => {
        const task = cardQueue.then(fn);
        cardQueue = task.catch(() => {});
        return task;
    });
    const cardRequest = async (path, method, body) => {
        const res = await apiRequest(path, { method, body, headers: { 'If-Match': String(cardVersion) } });
        cardVersion = res.revision;
        return res;
    };
    const saveCards = value => {
        if (!Array.isArray(value)) throw new TypeError('角色列表格式错误');
        const list = JSON.parse(JSON.stringify(value));
        return queueCards(async () => {
            const next = snapshot(list);
            const changes = list.filter((c, i) => {
                const before = cardSnapshot.get(c.uuid);
                return !before || before[0] !== i || before[1] !== next.get(c.uuid)[1];
            });
            if (!changes.length) return;
            const res = await cardRequest('/v1/characters?mode=summary&return=minimal', 'PUT', {
                characters: changes, order: list.map(c => c.uuid)
            });
            cardSnapshot = next;
            return res;
        });
    };
    const upsertCharacter = character => queueCards(async () => {
        const res = await cardRequest('/v1/characters', 'POST', { character });
        return res.character;
    });
    const deleteCharacter = uuid => queueCards(async () => {
        await cardRequest('/v1/characters/' + encodeURIComponent(uuid), 'DELETE');
        invalidateCharacterSession(uuid);
        cardSnapshot.delete(uuid);
    });

    const clearSettingsSecret = async (secretKey) => {
        const res = await apiRequest('/v1/settings', {
            method: 'PUT',
            headers: { 'If-Match': String(settingsRevision) },
            body: { clearSecrets: [secretKey] }
        });
        if (res.secretStatus) cachedSecretStatus = res.secretStatus;
        if (res.revision) settingsRevision = res.revision;
        return res;
    };

    const getSecretStatus = () => cachedSecretStatus;
    const isProviderKeyConfiguredOnServer = (providerId) => {
        const pid = String(providerId || '').trim();
        if (pid && cachedSecretStatus?.apiProviderKeys?.[pid]?.configured) return true;
        return Boolean(cachedSecretStatus?.top?.apiKey?.configured && !pid);
    };

    const ensureBundleLoaded = async (force = false) => {
        if (cachedBundle && !force) return cachedBundle;
        if (bundlePromise && !force) return bundlePromise;
        bundlePromise = readBundle()
            .then((bundle) => {
                acceptBundle(bundle);
                return cachedBundle;
            })
            .finally(() => {
                bundlePromise = null;
            });
        return bundlePromise;
    };

    const invalidateBundleCache = () => {
        cachedBundle = null;
        savedSettings.clear();
        bundlePromise = null;
        invalidateCharacterSession();
        displayed = undefined;
    };

    // --- 服务端细粒度存储适配器（注入 window.RPHubStorage，彻底替代 IndexedDB 主存储与整包同步）---
    const createServerStorageAdapter = (conflict, { owner, onImageCacheCount } = {}) => {
        let usageGeneration;
        let usageRead;
        const readUsage = () => usageRead ??= apiRequest('/v1/usage').then(res => {
            if (res.owner !== undefined && res.owner !== owner) throw new Error('登录账号已切换，请刷新页面');
            usageGeneration = res.generation;
            return res.data;
        }).finally(() => { usageRead = undefined; });
        onConflict = conflict;
        for (const versions of Object.values(scopeVersions)) versions.clear();
        displayed = undefined;
        cardVersion = 0;
        cardSnapshot.clear();
        collectionSnapshots.clear();
        const collectionQueues = new Map();
        const writeCollection = (name, value) => trackWrite(() => {
            const serialized = JSON.stringify(value ?? null);
            const previous = collectionQueues.get(name) || Promise.resolve();
            const task = previous.then(async () => {
                const baseline = collectionSnapshots.get(name);
                if (value != null && baseline?.serialized === serialized) return;
                const res = await apiRequest('/v1/collections/' + encodeURIComponent(name), {
                    method: 'PUT', headers: { 'If-Match': String(baseline?.revision ?? 0) },
                    body: { data: JSON.parse(serialized), expectedUserId: owner }
                });
                collectionSnapshots.set(name, { revision: res.revision, serialized });
                return res;
            });
            collectionQueues.set(name, task.catch(() => {}));
            return task;
        });
        const unsupportedPatches = new Set();
        const knownRevision = async (name, id) => {
            const versions = scopeVersions[name];
            if (versions.has(id)) return versions.get(id);
            const current = await apiRequest('/v1/scoped/' + name + '/' + encodeURIComponent(id) + '?mode=revision');
            versions.set(id, current.revision);
            return current.revision;
        };
        const writeScopeNow = async (name, id, method, body, options) => {
            const chat = name === 'chat' && method === 'PUT' ? captureChat(id, body.data) : null;
            const url = '/v1/scoped/' + encodeURIComponent(name) + '/' + encodeURIComponent(id);
            const versions = scopeVersions[name];
            // Explicit branch deletion/import can target a branch never opened in this tab.
            if (method === 'DELETE' || options?.importing) await knownRevision(name, String(id));
            let removedScope;
            if (name === 'branches' && options?.removeBranchId) {
                removedScope = id + '::branch::' + options.removeBranchId;
                const [chatRevision, memoryRevision] = await Promise.all([
                    knownRevision('chat', removedScope), knownRevision('classic_memories', removedScope)
                ]);
                body.removal = { id: options.removeBranchId, chatRevision, memoryRevision };
                method = 'PATCH';
            }
            if (options?.guardChat && method === 'PUT' && name !== 'chat') {
                const branch = name === 'branches' && body.data.activeBranchId;
                const scope = branch && branch !== 'main' ? id + '::branch::' + branch : id;
                body.expectedChatRevision = chatVersions.get(scope) ?? 0;
            }
            const baseline = displayed;
            const active = baseline && (name === 'branches' ? baseline.uuid : baseline.scope) === id;
            const memories = name === 'classic_memories' && method === 'PUT' && active && Array.isArray(body.data)
                ? body.data.slice().sort((a, b) => (Number(a.turn) || 0) - (Number(b.turn) || 0)) : null;
            const before = memories ? baseline.memoryRows : active && baseline.chat;
            const patch = (chat || memories) && before && !options?.importing && diffRows(before, chat || memories, !!chat);
            if (patch && !patch.changes.length && !options?.guardChat) return;
            if (active) {
                delete baseline[name];
                if (name === 'chat') delete baseline.branches;
            }
            invalidateCharacterSession(id);
            const headers = { 'If-Match': String(versions.get(String(id)) ?? 0) };
            let res;
            if (patch && !unsupportedPatches.has(name)) {
                try {
                    res = await apiRequest(url, { method: 'PATCH', headers, body: {
                        ...patch, expectedUserId: owner, expectedChatRevision: body.expectedChatRevision
                    } });
                } catch (error) {
                    // Older servers only understand PUT. Never replay a conflict or ambiguous failure.
                    if (![404, 405, 501].includes(error.status)) throw error;
                    unsupportedPatches.add(name);
                }
            }
            if (!res) res = await apiRequest(url, { method, headers, body: chat ? { data: chat } : body });
            versions.set(String(id), res.revision);
            if (active && displayed === baseline && name === 'classic_memories') {
                baseline.memoryRevision = res.revision;
                baseline.memoryRows = memories || undefined;
                if (memories) baseline.classic_memories = body.data;
            }
            if (removedScope) {
                chatVersions.set(removedScope, res.removed.chat);
                scopeVersions.classic_memories.set(removedScope, res.removed.classic_memories);
            }
            if (chat && displayed === baseline) {
                if (active) baseline.chat = chat;
                else if (!baseline || options?.display) acceptChat(id, res.revision, { chat });
            }
            invalidateCharacterSession(id);
            return res;
        };
        // Chat already has its own persistence queue. Order overlapping writes
        // to each list so the next local edit uses the previous acknowledgement.
        const listWrites = new Map();
        const writeScope = (name, id, method, body, options) => trackWrite(async () => {
            if (name === 'chat') return writeScopeNow(name, id, method, body, options);
            const key = name + ':' + id;
            const previous = listWrites.get(key);
            const run = () => writeScopeNow(name, id, method, body, options);
            const task = previous ? previous.then(run, run) : run();
            listWrites.set(key, task);
            try { return await task; }
            finally { if (listWrites.get(key) === task) listWrites.delete(key); }
        });
        let pendingSettingsPatch = {};
        let flushTimer = null;
        let flushResolvers = [];

        let settingsQueue = Promise.resolve();
        const flushSettingsBundle = async () => {
            const patch = pendingSettingsPatch;
            pendingSettingsPatch = {};
            const resolvers = flushResolvers;
            flushResolvers = [];
            flushTimer = null;
            if (!Object.keys(patch).length) {
                resolvers.forEach(r => r.resolve());
                return;
            }
            if (!cachedBundle) {
                const err = new Error('尚未成功拉取服务端配置，已拒绝写入以防默认值覆盖云端数据');
                resolvers.forEach(r => r.reject(err));
                return;
            }
            try {
                const sendPut = async () => {
                    // Compare after previous writes, so a quick edit followed by undo is preserved.
                    const changed = Object.entries(patch).filter(([key, value]) => savedSettings.get(key) !== value);
                    if (!changed.length) return;
                    const fields = Object.fromEntries(changed.map(([key, value]) => [key, JSON.parse(value)]));
                    const res = await apiRequest('/v1/settings', {
                        method: 'PUT',
                        headers: settingsRevision > 0 ? { 'If-Match': String(settingsRevision) } : {},
                        body: { ...fields, expectedUserId: owner }
                    });
                    if (res.secretStatus) cachedSecretStatus = res.secretStatus;
                    if (res.revision) settingsRevision = res.revision;
                    for (const [key, value] of changed) savedSettings.set(key, value);
                    if (cachedBundle) Object.assign(cachedBundle, fields, { revision: settingsRevision, secretStatus: cachedSecretStatus });
                    if (typeof res.imageCacheCount === 'number') onImageCacheCount?.(res.imageCacheCount);
                    return res;
                };
                const task = settingsQueue.then(sendPut);
                settingsQueue = task.catch(() => {});
                const res = await task;
                resolvers.forEach(r => r.resolve(res));
            } catch (error) {
                resolvers.forEach(r => r.reject(error));
            }
        };

        const queuedFields = new Map();
        const queueSettingsField = (field, value) => {
            if (value === undefined) return;
            const serialized = JSON.stringify(value);
            if (!queuedFields.has(field) && savedSettings.get(field) === serialized) return;
            const task = trackWrite(() => new Promise((resolve, reject) => {
                pendingSettingsPatch[field] = serialized;
                flushResolvers.push({ resolve, reject });
                clearTimeout(flushTimer);
                flushTimer = setTimeout(flushSettingsBundle, 80);
            }));
            queuedFields.set(field, task);
            return task.finally(() => {
                if (queuedFields.get(field) === task) queuedFields.delete(field);
            });
        };

        return {
            getStoredValue: async (name) => {
                if (SETTINGS_BUNDLE_KEYS.has(name)) {
                    const b = await ensureBundleLoaded();
                    if (name === 'settings') return Object.keys(b.settings || {}).length ? b.settings : undefined;
                    if (name === 'memory_settings') return Object.keys(b.memorySettings || {}).length ? b.memorySettings : undefined;
                    if (name === 'worldinfo_settings') return Object.keys(b.worldinfoSettings || {}).length ? b.worldinfoSettings : undefined;
                    if (name === 'user') return Object.keys(b.userPersona || {}).length ? b.userPersona : undefined;
                    if (name === 'user_profiles') return Array.isArray(b.userProfiles) && b.userProfiles.length ? b.userProfiles : undefined;
                    if (name === 'active_profile_id') return b.activeProfileId || undefined;
                    if (name === 'last_active_char') {
                        if (b.lastActiveCharUuid === '' || b.lastActiveCharUuid === undefined || b.lastActiveCharUuid === null) return undefined;
                        const asNum = Number(b.lastActiveCharUuid);
                        return Number.isFinite(asNum) ? asNum : b.lastActiveCharUuid;
                    }
                }
                if (name === 'characters') {
                    const res = await readCards();
                    acceptCards(res);
                    return Array.isArray(res.characters) && res.characters.length ? res.characters : undefined;
                }
                if (COLLECTION_KEYS.has(name)) {
                    const res = await readCollection(name);
                    acceptCollection(name, res);
                    return res.data ?? undefined;
                }
                if (name === 'generated_images_cache') {
                    const res = await apiRequest('/v1/image-cache');
                    return res.data && Object.keys(res.data).length ? res.data : undefined;
                }
                if (name === 'token_usage_history') {
                    return readUsage();
                }
                return undefined;
            },
            setStoredValue: async (name, value, options = {}) => {
                if (name === 'settings') return queueSettingsField('settings', value);
                if (name === 'memory_settings') return queueSettingsField('memorySettings', value);
                if (name === 'worldinfo_settings') return queueSettingsField('worldinfoSettings', value);
                if (name === 'user') return queueSettingsField('userPersona', value);
                if (name === 'user_profiles') return queueSettingsField('userProfiles', value);
                if (name === 'active_profile_id') return queueSettingsField('activeProfileId', value);
                if (name === 'last_active_char') return queueSettingsField('lastActiveCharUuid', String(value ?? ''));
                if (name === 'characters') {
                    return saveCards(value);
                }
                if (COLLECTION_KEYS.has(name)) return writeCollection(name, value);
                if (name === 'generated_images_cache') {
                    return apiRequest('/v1/image-cache', { method: 'PUT', body: { data: value } });
                }
                if (name === 'token_usage_history') {
                    if (usageGeneration === undefined) await readUsage();
                    if (!Number.isSafeInteger(usageGeneration)) throw new Error('请先更新服务端以支持用量增量保存');
                    const result = await apiRequest('/v1/usage', {
                        method: 'PATCH',
                        body: { data: value, generation: usageGeneration, clear: options.usageClear === true, expectedUserId: owner }
                    });
                    usageGeneration = result.generation;
                    return result;
                }
            },
            deleteStoredValue: async (name) => {
                if (name === 'last_active_char') {
                    return queueSettingsField('lastActiveCharUuid', '');
                }
                if (name === 'active_profile_id') {
                    return queueSettingsField('activeProfileId', '');
                }
                if (COLLECTION_KEYS.has(name)) return writeCollection(name, null);
            },
            getScopedStoredValue: async (name, id, { adopt = false, prepare } = {}) => {
                const res = await apiRequest(`/v1/scoped/${encodeURIComponent(name)}/${encodeURIComponent(id)}`);
                if (adopt && name === 'chat') {
                    if (prepare && res.data?.length) res.data = prepare(res.data);
                    acceptChat(id, res.revision, { chat: res.data });
                } else if (adopt) {
                    scopeVersions[name].set(String(id), res.revision);
                    if (name === 'classic_memories' && displayed?.scope === id) {
                        displayed.memoryRevision = res.revision;
                        displayed.memoryRows = displayed.classic_memories = captureMemories(id, res.data);
                    }
                }
                return res.data ?? undefined;
            },
            getChatMessagesPage,
            setScopedStoredValue: (name, id, value, options) => writeScope(name, id, 'PUT', {
                data: name === 'classic_memories' ? captureMemories(id, value) : value
            }, options),
            deleteScopedStoredValue: (name, id) => writeScope(name, id, 'DELETE'),
            listScopedKeys: async () => {
                const res = await apiRequest('/v1/scoped-keys');
                return Array.isArray(res.keys) ? res.keys : [];
            }
        };
    };

    // --- SSE 多端实时同步 ---
    const connectEvents = (onSyncEvent, onStateChange) => {
        disconnectEvents();
        if (typeof EventSource === 'undefined') return;
        const url = `${API_BASE}/v1/events?clientId=${encodeURIComponent(CLIENT_ID)}`;
        eventSource = new EventSource(url, { withCredentials: true });
        let connected = false;
        eventSource.addEventListener('ready', () => {
            onStateChange?.('connected');
            if (connected) {
                invalidateCharacterSession();
                onSyncEvent?.({ entity: 'reconnect' });
            }
            connected = true;
        });
        eventSource.addEventListener('sync', (evt) => {
            try {
                const payload = JSON.parse(evt.data);
                if (payload?.entity === 'chat' || payload?.entity === 'classic_memories' || payload?.entity === 'branches') {
                    invalidateCharacterSession(payload?.scopeId || '');
                } else if (payload?.entity === 'characters') {
                    invalidateCharacterSession('');
                }
                onSyncEvent?.(payload);
            } catch { }
        });
        eventSource.onerror = () => {
            invalidateCharacterSession();
            onStateChange?.('reconnecting');
        };
    };

    const disconnectEvents = () => {
        if (eventSource) {
            try { eventSource.close(); } catch { }
            eventSource = null;
        }
    };

    // --- 加密密钥服务端代理（浏览器无需接触明文 API Key）---
    const fetchProxyModels = ({ apiUrl, providerId, apiKey, pingOnly = false, signal } = {}) => apiRequest('/v1/proxy/models', {
        method: 'POST',
        body: { apiUrl, providerId, apiKey, ...(pingOnly ? { pingOnly: true } : {}) },
        timeoutMs: pingOnly ? 12_000 : 30_000,
        signal
    });
    const fetchProxyQuota = ({ apiUrl, providerId, apiKey, signal } = {}) => apiRequest('/v1/proxy/quota', {
        method: 'POST',
        body: { apiUrl, providerId, apiKey },
        timeoutMs: 25_000,
        signal
    });

    // 主页面在 Vue 编译模板期间并行准备登录状态。
    const prepareWorkspace = async () => {
        const mode = await detectServerMode();
        if (!mode.multitenant) return { mode };
        const auth = await Promise.allSettled([bootstrap(), fetchMe()]);
        return { mode, auth };
    };
    let pendingWorkspace = typeof document !== 'undefined' && document.currentScript?.hasAttribute('data-workspace')
        ? prepareWorkspace() : null;
    const takeWorkspace = () => {
        const pending = pendingWorkspace;
        pendingWorkspace = null;
        return pending || prepareWorkspace();
    };

    window.RPHubServer = Object.freeze({
        apiBase: API_BASE,
        clientId: CLIENT_ID,
        detectServerMode,
        takeWorkspace,
        bootstrap,
        fetchMe,
        login,
        register,
        logout,
        changePassword,
        revokeSession,
        adminListUsers,
        adminCreateUser,
        adminUpdateUser,
        adminResetPassword,
        adminUpdateSystem,
        adminCreateInvite,
        adminDeleteInvite,
        archiveImage, fetchAsDataUrl,
        imageStats,
        getImageCacheStats,
        lookupImageCache,
        upsertImageCacheEntry,
        reserveImageVersion,
        fetchCharacterDetail,
        readBundle, acceptBundle, readCollection, acceptCollection, writeEpoch: () => writeEpoch,
        upsertCharacter, deleteCharacter, readCards, acceptCards, acceptChat, hasPendingWrites,
        clearSettingsSecret,
        getSecretStatus,
        isProviderKeyConfiguredOnServer,
        ensureBundleLoaded,
        invalidateBundleCache,
        fetchCharacterSession,
        beginSessionRead, isDisplayedValueSaved, acceptCardRepresentation, captureChat, matchesChat,
        captureMemories, matchesMemories,
        invalidateCharacterSession,
        createServerStorageAdapter,
        connectEvents,
        disconnectEvents,
        fetchProxyModels,
        fetchProxyQuota
    });
})();
