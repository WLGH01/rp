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
    const beginSessionRead = uuid => (selectionRead = { uuid, invalidated: false });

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

    const readSessionSnapshot = async (charUuid, { force = false } = {}) => {
        const key = String(charUuid || '').trim();
        if (!key) return null;
        if (!force) {
            const cached = getCachedCharSession(key);
            if (cached) return cached;
        }
        if (charSessionInFlight.has(key)) return charSessionInFlight.get(key);
        // 大会话只供当前视图使用，切卡后允许回收，避免 LRU 驻留多份长聊天。
        let cacheable = false;
        const promise = apiRequest(`/v1/character-session/${encodeURIComponent(key)}`, {
            timeoutMs: 30_000,
            onResponseSize: length => { cacheable = length <= 1024 * 1024; }
        })
            .then((res) => {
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
    // Compare exact serialized values, including same-length edits. Keep only
    // the displayed scope. A failed or ambiguous write must never mark it clean.
    let displayed;
    const acceptChat = (scope, revision, state) => {
        chatVersions.set(String(scope), revision);
        displayed = state && {
            scope, uuid: scope.split('::branch::')[0],
            chat: JSON.stringify(state.chat),
            classic_memories: JSON.stringify(state.memories),
            branches: JSON.stringify(state.branches)
        };
    };
    const isDisplayedValueSaved = (scope, name, serialized) =>
        displayed?.scope === scope && serialized !== undefined && displayed[name] === serialized;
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
    const acceptBundle = bundle => {
        cachedBundle = bundle;
        cachedSecretStatus = bundle.secretStatus || { top: {}, apiProviderKeys: {} };
        settingsRevision = Number(bundle.revision) || 1;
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
            const res = await cardRequest('/v1/characters?mode=summary', 'PUT', {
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
        bundlePromise = null;
        invalidateCharacterSession();
        displayed = undefined;
    };

    // --- 服务端细粒度存储适配器（注入 window.RPHubStorage，彻底替代 IndexedDB 主存储与整包同步）---
    const createServerStorageAdapter = (conflict, { owner, onImageCacheCount } = {}) => {
        onConflict = conflict;
        chatVersions.clear();
        displayed = undefined;
        cardVersion = 0;
        cardSnapshot.clear();
        const writeScope = (name, id, method, body, options) => trackWrite(async () => {
            // Explicit branch deletion/import can target a branch never opened in this tab.
            if (name === 'chat' && !chatVersions.has(String(id)) && (method === 'DELETE' || options?.importing)) {
                const page = await apiRequest('/v1/scoped/chat/' + encodeURIComponent(id) + '?limit=1');
                acceptChat(id, page.revision);
            }
            if (options?.guardChat && method === 'PUT' && name !== 'chat') {
                const branch = name === 'branches' && body.data.activeBranchId;
                const scope = branch && branch !== 'main' ? id + '::branch::' + branch : id;
                body.expectedChatRevision = chatVersions.get(scope) ?? 0;
            }
            const baseline = displayed;
            const active = baseline && (name === 'branches' ? baseline.uuid : baseline.scope) === id;
            if (active) {
                delete baseline[name];
                if (name === 'chat') delete baseline.branches;
            }
            invalidateCharacterSession(id);
            const res = await apiRequest('/v1/scoped/' + encodeURIComponent(name) + '/' + encodeURIComponent(id), {
                method, body,
                headers: name === 'chat' ? { 'If-Match': String(chatVersions.get(String(id)) ?? 0) } : {}
            });
            if (name === 'chat') chatVersions.set(String(id), res.revision);
            if (active && displayed === baseline && method === 'PUT' && name === 'chat') {
                baseline.chat = JSON.stringify(body.data);
            }
            invalidateCharacterSession(id);
            return res;
        });
        let pendingSettingsPatch = {};
        let flushTimer = null;
        let flushResolvers = [];

        let settingsQueue = Promise.resolve();
        let memorySettingsWrites = 0;
        let savedTemplates;
        let templateWrites = 0;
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
                const sendPut = () => apiRequest('/v1/settings', {
                    method: 'PUT',
                    headers: settingsRevision > 0 ? { 'If-Match': String(settingsRevision) } : {},
                    body: { ...patch, expectedUserId: owner }
                });
                const task = settingsQueue.then(sendPut);
                settingsQueue = task.catch(() => {});
                const res = await task;
                if (typeof res.imageCacheCount === 'number') onImageCacheCount?.(res.imageCacheCount);
                if (res.secretStatus) cachedSecretStatus = res.secretStatus;
                if (res.revision) settingsRevision = res.revision;
                if (cachedBundle) Object.assign(cachedBundle, patch, { revision: settingsRevision, secretStatus: cachedSecretStatus });
                resolvers.forEach(r => r.resolve(res));
            } catch (error) {
                resolvers.forEach(r => r.reject(error));
            }
        };

        const queueSettingsField = (field, value) => new Promise((resolve, reject) => {
            pendingSettingsPatch[field] = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
            writeEpoch++;
            pendingWrites++;
            flushResolvers.push({
                resolve: value => { pendingWrites--; resolve(value); },
                reject: err => { pendingWrites--; reject(err); }
            });
            clearTimeout(flushTimer);
            flushTimer = setTimeout(flushSettingsBundle, 80);
        });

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
                    const res = await apiRequest(`/v1/collections/${encodeURIComponent(name)}`);
                    if (name === 'global_ui_templates' && !templateWrites) savedTemplates = JSON.stringify(res.data);
                    return res.data ?? undefined;
                }
                if (name === 'generated_images_cache') {
                    const res = await apiRequest('/v1/image-cache');
                    return res.data && Object.keys(res.data).length ? res.data : undefined;
                }
                if (name === 'token_usage_history') {
                    const res = await apiRequest('/v1/usage');
                    return Array.isArray(res.data) && res.data.length ? res.data : undefined;
                }
                return undefined;
            },
            setStoredValue: async (name, value, { skipUnchanged = false } = {}) => {
                if (name === 'settings') return queueSettingsField('settings', value);
                if (name === 'memory_settings') {
                    if (skipUnchanged && !memorySettingsWrites &&
                        JSON.stringify(value) === JSON.stringify(cachedBundle?.memorySettings)) return;
                    memorySettingsWrites++;
                    try { return await queueSettingsField('memorySettings', value); }
                    finally { memorySettingsWrites--; }
                }
                if (name === 'worldinfo_settings') return queueSettingsField('worldinfoSettings', value);
                if (name === 'user') return queueSettingsField('userPersona', value);
                if (name === 'user_profiles') return queueSettingsField('userProfiles', value);
                if (name === 'active_profile_id') return queueSettingsField('activeProfileId', value);
                if (name === 'last_active_char') return queueSettingsField('lastActiveCharUuid', String(value ?? ''));
                if (name === 'characters') {
                    return saveCards(value);
                }
                if (name === 'global_ui_templates') {
                    const serialized = JSON.stringify(value);
                    if (skipUnchanged && !templateWrites && serialized === savedTemplates) return;
                    templateWrites++;
                    savedTemplates = undefined;
                    try {
                        const res = await apiRequest('/v1/collections/global_ui_templates', { method: 'PUT', body: { data: value } });
                        if (templateWrites === 1) savedTemplates = serialized;
                        return res;
                    } finally { templateWrites--; }
                }
                if (COLLECTION_KEYS.has(name)) {
                    return apiRequest(`/v1/collections/${encodeURIComponent(name)}`, { method: 'PUT', body: { data: value } });
                }
                if (name === 'generated_images_cache') {
                    return apiRequest('/v1/image-cache', { method: 'PUT', body: { data: value } });
                }
                if (name === 'token_usage_history') {
                    return apiRequest('/v1/usage', { method: 'PUT', body: { data: value } });
                }
            },
            deleteStoredValue: async (name) => {
                if (name === 'last_active_char') {
                    return queueSettingsField('lastActiveCharUuid', '');
                }
                if (name === 'active_profile_id') {
                    return queueSettingsField('activeProfileId', '');
                }
                if (COLLECTION_KEYS.has(name)) {
                    return apiRequest(`/v1/collections/${encodeURIComponent(name)}`, { method: 'PUT', body: { data: null } });
                }
            },
            getScopedStoredValue: async (name, id, { adopt = false } = {}) => {
                const res = await apiRequest(`/v1/scoped/${encodeURIComponent(name)}/${encodeURIComponent(id)}`);
                if (adopt && name === 'chat') acceptChat(id, res.revision);
                return res.data ?? undefined;
            },
            getChatMessagesPage: async (scopeId, { limit = 60, beforeSeq = null } = {}) => {
                const qs = new URLSearchParams({ limit: String(limit) });
                if (beforeSeq !== null && beforeSeq !== undefined) qs.set('beforeSeq', String(beforeSeq));
                return apiRequest(`/v1/scoped/chat/${encodeURIComponent(scopeId)}?${qs.toString()}`);
            },
            setScopedStoredValue: (name, id, value, options) => writeScope(name, id, 'PUT', { data: value }, options),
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
        readBundle, acceptBundle, writeEpoch: () => writeEpoch,
        upsertCharacter, deleteCharacter, readCards, acceptCards, acceptChat, hasPendingWrites,
        clearSettingsSecret,
        getSecretStatus,
        isProviderKeyConfiguredOnServer,
        ensureBundleLoaded,
        invalidateBundleCache,
        fetchCharacterSession,
        beginSessionRead, isDisplayedValueSaved, acceptCardRepresentation,
        invalidateCharacterSession,
        createServerStorageAdapter,
        connectEvents,
        disconnectEvents,
        fetchProxyModels,
        fetchProxyQuota
    });
})();
