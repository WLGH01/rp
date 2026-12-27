// RP-Hub data services: storage, memory, context, branches and UI-template state.

// --- Storage ---
(function () {
    const DB_NAME = 'RPHubDB';
    const LEGACY_DB_NAME = String.fromCharCode(83, 105, 108, 108, 121, 84, 97, 118, 101, 114, 110, 68, 66);
    const STORAGE_PREFIX = 'rp_hub_';
    const LEGACY_STORAGE_PREFIX = String.fromCharCode(115, 105, 108, 108, 121, 95, 116, 97, 118, 101, 114, 110, 95);
    const DB_VERSION = 1;
    let mainDb = null;
    let legacyDb = null;
    let initPromise = null;

    const openAppDB = (name, version = DB_VERSION) => new Promise((resolve, reject) => {
        const request = indexedDB.open(name, version);
        request.onerror = (event) => reject(`DB Error: ${event.target.error}`);
        request.onsuccess = (event) => resolve(event.target.result);
        request.onupgradeneeded = (event) => {
            const database = event.target.result;
            if (!database.objectStoreNames.contains('store')) database.createObjectStore('store');
        };
    });

    const initDB = async () => {
        if (mainDb) return mainDb;
        if (initPromise) return initPromise;
        initPromise = (async () => {
            mainDb = await openAppDB(DB_NAME);
            try {
                const dbList = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : null;
                const legacyInfo = dbList?.find(item => item?.name === LEGACY_DB_NAME);
                const shouldOpenLegacy = !dbList || !!legacyInfo;
                if (shouldOpenLegacy) {
                    const legacyVersion = Math.max(DB_VERSION, Number(legacyInfo?.version) || DB_VERSION);
                    legacyDb = await openAppDB(LEGACY_DB_NAME, legacyVersion);
                }
            } catch (error) {
                console.warn('Legacy DB check failed:', error);
            }
            return mainDb;
        })();
        try {
            return await initPromise;
        } finally {
            initPromise = null;
        }
    };

    const isDatabaseClosingError = (error) => {
        const message = String(error?.message || error || '');
        return /connection is closing|database is closing|close pending/i.test(message);
    };

    const reopenMainDB = async () => {
        try { mainDb?.close(); } catch (_) { }
        mainDb = await openAppDB(DB_NAME);
        return mainDb;
    };

    const unwrapForStorage = (value, seen = new WeakMap()) => {
        if (value === null || typeof value !== 'object') return value;
        const raw = typeof Vue?.toRaw === 'function' ? Vue.toRaw(value) : value;
        if (raw === null || typeof raw !== 'object') return raw;
        if (seen.has(raw)) return seen.get(raw);
        if (raw instanceof Date) return raw.toISOString();
        if (ArrayBuffer.isView(raw)) return Array.from(raw);
        if (raw instanceof ArrayBuffer) return Array.from(new Uint8Array(raw));

        if (Array.isArray(raw)) {
            const result = [];
            seen.set(raw, result);
            raw.forEach((item, index) => {
                const clonedItem = unwrapForStorage(item, seen);
                result[index] = clonedItem === undefined ? null : clonedItem;
            });
            return result;
        }

        const result = {};
        seen.set(raw, result);
        Object.keys(raw).forEach(key => {
            const item = raw[key];
            if (typeof item === 'function' || typeof item === 'undefined') return;
            result[key] = unwrapForStorage(item, seen);
        });
        return result;
    };

    const cloneForStorage = (value) => {
        const plainValue = unwrapForStorage(value);
        if (typeof structuredClone === 'function') {
            try { return structuredClone(plainValue); } catch (_) { }
        }
        return JSON.parse(JSON.stringify(plainValue));
    };

    const storageKey = (name) => `${STORAGE_PREFIX}${name}`;
    const legacyStorageKey = (name) => `${LEGACY_STORAGE_PREFIX}${name}`;
    const scopedStorageKey = (name, id) => `${storageKey(name)}_${id}`;
    const legacyScopedStorageKey = (name, id) => `${legacyStorageKey(name)}_${id}`;

    // Read and merge in the same transaction so two local tabs cannot overwrite
    // one another. A delayed quota lookup must not recreate a cleared entry.
    const patchLocalUsage = (db, key, record) => new Promise((resolve, reject) => {
        const transaction = db.transaction('store', 'readwrite');
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        const store = transaction.objectStore('store');
        if (!record) { store.put([], key); return; }
        const read = store.get(key);
        read.onsuccess = () => {
            const rows = read.result ?? [];
            if (!Array.isArray(rows)) return transaction.abort();
            const index = rows.findIndex(row => row?.id === record.id);
            if (index === -1) {
                if (record.usageLogKey) return;
                rows.unshift(record);
            } else if (record.usageLogKey && !rows[index].usageLogKey) {
                rows[index] = record;
            } else return;
            store.put(rows, key);
        };
    });

    const dbSetTo = (targetDb, key, value, options = {}) => new Promise((resolve, reject) => {
        if (!targetDb) return reject('DB not initialized');
        if (options.usagePatch || options.usageClear) return resolve(patchLocalUsage(targetDb, key, value[0]));
        const request = targetDb.transaction(['store'], 'readwrite')
            .objectStore('store')
            .put(options.clone === false ? value : cloneForStorage(value), key);
        request.onsuccess = () => resolve();
        request.onerror = (event) => reject(event.target.error);
    });

    const dbSet = async (key, value, options = {}) => {
        if (!mainDb) await initDB();
        try {
            return await dbSetTo(mainDb, key, value, options);
        } catch (error) {
            if (!isDatabaseClosingError(error)) throw error;
            await reopenMainDB();
            return dbSetTo(mainDb, key, value, options);
        }
    };

    const dbGetFrom = (targetDb, key) => new Promise((resolve, reject) => {
        if (!targetDb) return resolve(undefined);
        const request = targetDb.transaction(['store'], 'readonly').objectStore('store').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = (event) => reject(event.target.error);
    });

    const dbGet = async (key) => {
        if (!mainDb) await initDB();
        try {
            return await dbGetFrom(mainDb, key);
        } catch (error) {
            if (!isDatabaseClosingError(error)) throw error;
            await reopenMainDB();
            return dbGetFrom(mainDb, key);
        }
    };

    const dbGetWithLegacy = async (key, oldKey) => {
        const value = await dbGet(key);
        if (value !== undefined || !oldKey || !legacyDb) return value;
        const legacyValue = await dbGetFrom(legacyDb, oldKey);
        if (legacyValue !== undefined) await dbSet(key, legacyValue);
        return legacyValue;
    };

    const dbDeleteFrom = (targetDb, key) => new Promise((resolve, reject) => {
        if (!targetDb) return resolve();
        const request = targetDb.transaction(['store'], 'readwrite').objectStore('store').delete(key);
        request.onsuccess = () => resolve();
        request.onerror = (event) => reject(event.target.error);
    });

    const dbDeleteWithLegacy = async (key, oldKey) => {
        if (!mainDb) await initDB();
        await dbDeleteFrom(mainDb, key);
        if (oldKey && legacyDb) await dbDeleteFrom(legacyDb, oldKey);
    };

    const readStorageKeys = (targetDb) => new Promise((resolve, reject) => {
        if (!targetDb) return resolve([]);
        const request = targetDb.transaction(['store'], 'readonly').objectStore('store').getAllKeys();
        request.onsuccess = () => resolve(request.result.map(key => String(key)));
        request.onerror = () => reject(request.error);
    });

    const scanStorageEntries = (targetDb, source, inspect) => new Promise((resolve, reject) => {
        if (!targetDb) return resolve();
        const request = targetDb.transaction(['store'], 'readonly').objectStore('store').openCursor();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return resolve();
            const key = String(cursor.key);
            if (!key.startsWith('rp_hub_novel_library') || key === 'rp_hub_novel_library:' + window.getRPHubNovelScope?.()) {
                inspect(source, key, cursor.value);
            }
            cursor.continue();
        };
        request.onerror = () => reject(request.error);
    });

    const deleteStorageKeys = (targetDb, keys) => new Promise((resolve, reject) => {
        if (!targetDb || keys.length === 0) return resolve();
        const transaction = targetDb.transaction(['store'], 'readwrite');
        const store = transaction.objectStore('store');
        keys.forEach(key => store.delete(key));
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });

    const getStorageLogicalKey = (key) => {
        const value = String(key || '');
        if (value.startsWith(STORAGE_PREFIX)) return value.slice(STORAGE_PREFIX.length);
        if (value.startsWith(LEGACY_STORAGE_PREFIX)) return value.slice(LEGACY_STORAGE_PREFIX.length);
        return value;
    };

    let localUsageRead;
    const readLocal = name => {
        const read = () => dbGetWithLegacy(storageKey(name), legacyStorageKey(name));
        if (name !== 'token_usage_history') return read();
        return localUsageRead ??= read().finally(() => { localUsageRead = null; });
    };
    let serverAdapter = null;
    const enableServerStorage = (adapter) => {
        serverAdapter = adapter || null;
    };
    const isServerStorageEnabled = () => Boolean(serverAdapter);

    window.RPHubStorage = Object.freeze({
        cloneForStorage,
        deleteScopedStoredValue: (name, id) => serverAdapter
            ? serverAdapter.deleteScopedStoredValue(name, id)
            : dbDeleteWithLegacy(scopedStorageKey(name, id), legacyScopedStorageKey(name, id)),
        deleteStorageKeys,
        deleteStoredValue: (name) => serverAdapter
            ? serverAdapter.deleteStoredValue(name)
            : dbDeleteWithLegacy(storageKey(name), legacyStorageKey(name)),
        enableServerStorage,
        getLegacyDb: () => legacyDb,
        getMainDb: () => mainDb,
        getScopedStoredValue: (name, id, options) => serverAdapter
            ? serverAdapter.getScopedStoredValue(name, id, options)
            : dbGetWithLegacy(scopedStorageKey(name, id), legacyScopedStorageKey(name, id)),
        getStoredValue: (name) => serverAdapter
            ? serverAdapter.getStoredValue(name)
            : readLocal(name),
        getStorageLogicalKey,
        initDB,
        isDatabaseClosingError,
        isServerStorageEnabled,
        readStorageKeys,
        scanStorageEntries,
        setScopedStoredValue: (name, id, value, options = {}) => serverAdapter
            ? serverAdapter.setScopedStoredValue(name, id, value, options)
            : dbSet(scopedStorageKey(name, id), value, options),
        setStoredValue: (name, value, options = {}) => serverAdapter
            ? serverAdapter.setStoredValue(name, value, options)
            : name === 'token_usage_history' && localUsageRead
                ? localUsageRead.then(() => dbSet(storageKey(name), value, options))
                : dbSet(storageKey(name), value, options),
        unwrapForStorage
    });
})();

// --- Shared summary memory utilities ---
(function () {
    const isEmbeddingLike = value => Array.isArray(value) || ArrayBuffer.isView(value);
    const markRuntimeRaw = (value) => {
        if (!value || typeof value !== 'object') return value;
        return typeof Vue?.markRaw === 'function' ? Vue.markRaw(value) : value;
    };


    const bytesToBase64 = (bytes) => {
        const source = bytes instanceof Uint8Array
            ? bytes
            : new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < source.length; i += chunkSize) {
            binary += String.fromCharCode(...source.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    };

    const base64ToInt8Array = (base64) => {
        const binary = atob(String(base64 || ''));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new Int8Array(bytes.buffer);
    };

    const quantizeEmbeddingForStorage = (embedding) => {
        if (!isEmbeddingLike(embedding) || embedding.length === 0) return null;
        let maxAbs = 0;
        for (let i = 0; i < embedding.length; i++) {
            const value = Math.abs(Number(embedding[i]) || 0);
            if (value > maxAbs) maxAbs = value;
        }
        if (maxAbs <= 0) return null;

        const quantized = new Int8Array(embedding.length);
        for (let i = 0; i < embedding.length; i++) {
            const scaled = Math.round(((Number(embedding[i]) || 0) / maxAbs) * 127);
            quantized[i] = Math.max(-127, Math.min(127, scaled));
        }

        return {
            embeddingQ: bytesToBase64(new Uint8Array(quantized.buffer)),
            embeddingScale: maxAbs / 127,
            embeddingDims: embedding.length,
            embeddingEncoding: 'int8:maxabs:v1'
        };
    };


    const normalizeClassicMemoryForRuntime = (memory, includeSources = true) => {
        if (memory?.classicMemory !== true || !String(memory.summary || '').trim()) return null;
        const { storyTime: _storedStoryTime, ...memoryData } = memory;
        const fallbackTurn = Math.max(1, Number(memory.turn) || 1);
        const secondaryCompressed = memory.secondaryCompressed === true;
        const turnStart = secondaryCompressed
            ? Math.max(1, Number(memory.turnStart) || fallbackTurn)
            : fallbackTurn;
        const turnEnd = secondaryCompressed
            ? Math.max(turnStart, Number(memory.turnEnd) || fallbackTurn)
            : fallbackTurn;
        const normalized = {
            ...memoryData,
            turn: secondaryCompressed ? turnEnd : fallbackTurn,
            summary: String(memory.summary || '').trim(),
            sourceUserIds: Array.isArray(memory.sourceUserIds) ? memory.sourceUserIds.filter(Boolean) : [],
            sourceAssistantIds: Array.isArray(memory.sourceAssistantIds) ? memory.sourceAssistantIds.filter(Boolean) : []
        };
        if (secondaryCompressed) {
            normalized.secondaryCompressed = true;
            normalized.turnStart = turnStart;
            normalized.turnEnd = turnEnd;
            normalized.sourceMemories = includeSources && Array.isArray(memory.sourceMemories)
                ? memory.sourceMemories.map(item => normalizeClassicMemoryForRuntime(item, false)).filter(Boolean)
                : [];
        }
        return markRuntimeRaw(normalized);
    };

    const prepareClassicMemoriesForRuntime = (items) => Array.isArray(items)
        ? items.map(memory => normalizeClassicMemoryForRuntime(memory)).filter(Boolean)
        : [];

    // 每条总结记忆有一个持久编号（显示为 M编号），上下文、召回和正文引用共用；旧数据按轮次顺序补号。
    const flattenClassicMemories = items => (Array.isArray(items) ? items : [])
        .flatMap(memory => [...(memory?.sourceMemories || []), memory]);
    const getNextClassicMemoryNo = items => flattenClassicMemories(items)
        .reduce((max, memory) => Math.max(max, Number.isInteger(memory?.no) ? memory.no : 0), 0) + 1;
    const numberClassicMemories = items => {
        let next = getNextClassicMemoryNo(items);
        flattenClassicMemories(items)
            .filter(memory => memory && !Number.isInteger(memory.no))
            .sort((a, b) => (a.secondaryCompressed === true) - (b.secondaryCompressed === true)
                || (Number(a.turnStart || a.turn) || 0) - (Number(b.turnStart || b.turn) || 0)
                || (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0))
            .forEach(memory => { memory.no = next++; });
        return items;
    };


    const trimMemoryText = (text, maxLength = 1800) => {
        const cleanText = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
        return cleanText.length <= maxLength ? cleanText : `${cleanText.slice(0, maxLength)}...`;
    };

    const getClassicMemoryKey = (sourceAssistantIds, turn = 0) => {
        const ids = Array.isArray(sourceAssistantIds) ? sourceAssistantIds.filter(Boolean) : [];
        return ids.length > 0 ? ids.join('|') : `turn:${Number(turn) || 0}`;
    };


    const normalizeEmbedding = embedding => {
        const values = isEmbeddingLike(embedding) ? Array.from(embedding) : [];
        return values.length && values.every(value => typeof value === 'number' && Number.isFinite(value))
            ? values : [];
    };

    const cosineSimilarity = (a, b) => {
        if (!isEmbeddingLike(a) || !isEmbeddingLike(b) || !a.length || a.length !== b.length) return -1;
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            normA += a[i] * a[i];
            normB += b[i] * b[i];
        }
        return normA && normB ? dot / Math.sqrt(normA * normB) : -1;
    };

    // 二次压缩仍保留逐轮总结；增强模式只索引这些基础总结。
    const getSummarySources = items => (Array.isArray(items) ? items : []).flatMap(memory => {
        if (memory?.enabled === false) return [];
        return memory?.secondaryCompressed
            ? getSummarySources(memory.sourceMemories)
            : memory?.classicMemory && memory.summary ? [memory] : [];
    });

    const embeddingCache = new WeakMap();
    const getSummaryEmbedding = memory => {
        if (!memory?.embeddingQ) return [];
        const cached = embeddingCache.get(memory);
        if (cached?.encoded === memory.embeddingQ) return cached.value;
        try {
            const value = base64ToInt8Array(memory.embeddingQ);
            if (value.length !== memory.embeddingDims) return [];
            embeddingCache.set(memory, { encoded: memory.embeddingQ, value });
            return value;
        } catch (_) {
            return [];
        }
    };

    const buildSummaryEmbeddingText = memory =>
        `用户原输入：\n${memory.sourceUserText || ''}\n\n本轮总结：\n${memory.summary || ''}`;

    window.RPHubMemoryUtils = Object.freeze({
        buildSummaryEmbeddingText,
        cosineSimilarity,
        flattenClassicMemories,
        getClassicMemoryKey,
        getNextClassicMemoryNo,
        getSummaryEmbedding,
        getSummarySources,
        markRuntimeRaw,
        normalizeEmbedding,
        numberClassicMemories,
        prepareClassicMemoriesForRuntime,
        quantizeEmbeddingForStorage,
        trimMemoryText
    });
})();

// --- Context utilities ---
(function () {
    const { prompts: BUILTIN_PROMPTS } = window.RPHubBuiltinContent;
    const escapeXmlAttribute = (value) => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const escapeXmlText = (value) => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const indentXmlText = (text, spaces = 0) => {
        const prefix = ' '.repeat(Math.max(0, spaces));
        return String(text || '')
            .split(/\r?\n/)
            .map(line => `${prefix}${line}`)
            .join('\n');
    };

    const isRoleMemoryContextContent = content => String(content || '').trimStart().startsWith('[角色记忆');

    const appendEnhancedMemoryRecall = (messages, memories) => {
        if (!memories.length) return messages;
        let index = messages.length - 1;
        while (index >= 0 && (messages[index].role !== 'user' || messages[index].tool_calls)) index--;
        if (index < 0) return messages;
        const block = [
            '<enhanced_memory_recall>',
            ...BUILTIN_PROMPTS.enhancedMemoryRecallDescription,
            ...memories.map(memory => [
                `  <memory_fragment id="M${escapeXmlAttribute(memory.no)}" turn="${escapeXmlAttribute(memory.turn)}" similarity="${(memory.score * 100).toFixed(1)}%">`,
                `    <user_input>${escapeXmlText(memory.sourceUserText)}</user_input>`,
                `    <summary>${escapeXmlText(memory.summary)}</summary>`,
                '  </memory_fragment>'
            ].join('\n')),
            '</enhanced_memory_recall>'
        ].join('\n');
        return messages.map((message, messageIndex) => messageIndex === index
            ? { ...message, content: `${message.content}\n\n${block}`, _enhancedMemoryRecallCount: memories.length }
            : message);
    };

    const getMessageSourceIndexes = (message, index, trackSources) => {
        const source = message?._sourceIndexes;
        if (!Array.isArray(source)) return trackSources ? [index] : [];
        return [...source];
    };

    const toPlainContextMessage = (message, index, trackSources = false) => {
        const nextMessage = {
            role: message.role,
            name: message.name,
            content: String(message.content || '')
        };
        if (message.id) nextMessage.id = message.id;
        if (Number.isFinite(message._contextFloor)) nextMessage._contextFloor = message._contextFloor;
        if (message._preventContextMerge === true) nextMessage._preventContextMerge = true;
        if (message._classicMemory === true) nextMessage._classicMemory = true;
        if (trackSources) nextMessage._sourceIndexes = getMessageSourceIndexes(message, index, true);
        else if (Array.isArray(message?._sourceIndexes)) nextMessage._sourceIndexes = getMessageSourceIndexes(message, index, false);
        if (Array.isArray(message?._worldInfoEntries)) nextMessage._worldInfoEntries = message._worldInfoEntries;
        return nextMessage;
    };

    const mergeConsecutiveRoleMessages = (messages, options = {}) => {
        const {
            mergeRoles = ['user', 'assistant'],
            includeSystem = true,
            trackSources = false
        } = options;
        const mergeRoleSet = new Set(mergeRoles);
        const merged = [];
        (Array.isArray(messages) ? messages : []).forEach((message, index) => {
            if (!message || typeof message !== 'object') return;
            if (!includeSystem && message.role === 'system') return;

            const nextMessage = toPlainContextMessage(message, index, trackSources);
            const previous = merged[merged.length - 1];
            if (previous
                && previous.role === nextMessage.role
                && mergeRoleSet.has(nextMessage.role)
                && previous._preventContextMerge !== true
                && nextMessage._preventContextMerge !== true) {
                previous.content = [previous.content, nextMessage.content].filter(Boolean).join('\n\n');
                if (!previous.name && nextMessage.name) previous.name = nextMessage.name;
                if (Number.isFinite(nextMessage._contextFloor)) {
                    previous._contextFloor = Number.isFinite(previous._contextFloor)
                        ? Math.min(previous._contextFloor, nextMessage._contextFloor)
                        : nextMessage._contextFloor;
                }
                if (trackSources || previous._sourceIndexes || nextMessage._sourceIndexes) {
                    previous._sourceIndexes = [
                        ...(previous._sourceIndexes || []),
                        ...(nextMessage._sourceIndexes || [])
                    ];
                }
                if (previous._worldInfoEntries || nextMessage._worldInfoEntries) {
                    previous._worldInfoEntries = [
                        ...(previous._worldInfoEntries || []),
                        ...(nextMessage._worldInfoEntries || [])
                    ];
                }
                return;
            }
            merged.push(nextMessage);
        });
        return merged;
    };

    const postprocessContextMessages = (messages) => mergeConsecutiveRoleMessages(messages, {
        mergeRoles: ['user', 'assistant'],
        includeSystem: true
    });

    const getPostprocessedChatMessages = (messages, options = {}) => {
        const { includeSystem = false } = options;
        return mergeConsecutiveRoleMessages(messages, {
            mergeRoles: ['user', 'assistant'],
            includeSystem,
            trackSources: true
        });
    };

    const buildConversationTurnSnapshot = (messages, options = {}) => {
        const { includeSystem = false, alreadyPostprocessed = false } = options;
        const processedMessages = alreadyPostprocessed
            ? (Array.isArray(messages) ? messages : [])
                .filter(message => message && typeof message === 'object' && (includeSystem || message.role !== 'system'))
                .map((message, index) => {
                    const nextMessage = toPlainContextMessage(message, index, false);
                    nextMessage._sourceIndexes = getMessageSourceIndexes(message, index, true);
                    return nextMessage;
                })
            : getPostprocessedChatMessages(messages, { includeSystem });

        const turns = [];
        let pendingUser = null;
        processedMessages.forEach((message, messageIndex) => {
            if (!message || message.role === 'system') return;
            const sourceIndexes = Array.isArray(message._sourceIndexes) ? message._sourceIndexes : [messageIndex];
            const sourceStartIndex = sourceIndexes.length ? Math.min(...sourceIndexes) : messageIndex;
            const sourceEndIndex = sourceIndexes.length ? Math.max(...sourceIndexes) : messageIndex;

            if (message.role === 'user') {
                pendingUser = { message, messageIndex, sourceIndexes, sourceStartIndex, sourceEndIndex };
                return;
            }
            if (message.role !== 'assistant' || !pendingUser) return;

            const turn = turns.length + 1;
            turns.push({
                turn,
                user: pendingUser.message,
                assistant: message,
                messages: [pendingUser.message, message],
                messageIndexes: [pendingUser.messageIndex, messageIndex],
                sourceIndexes: [...pendingUser.sourceIndexes, ...sourceIndexes],
                startIndex: pendingUser.sourceStartIndex,
                endIndex: sourceEndIndex
            });
            pendingUser = null;
        });
        return { messages: processedMessages, turns };
    };

    const getConversationTurnAtIndexFromSnapshot = (snapshot, index) => {
        if (!Number.isFinite(index) || index < 0) return null;
        const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
        const matchedTurn = turns.find(turn => (turn.sourceIndexes || []).includes(index));
        if (matchedTurn) return matchedTurn.turn;
        return turns.filter(turn => turn.endIndex < index).length + 1;
    };

    const toNonNegativeNumber = (value, fallback = 0) => {
        if (value === null || value === undefined || value === '') return fallback;
        const number = Number(value);
        return Number.isFinite(number) ? Math.max(0, number) : fallback;
    };

    const normalizeSelectiveLogicFallback = (value) => {
        if (typeof value === 'string') {
            const lower = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
            if (lower === 'not_all' || lower === '1') return 1;
            if (lower === 'not_any' || lower === '2') return 2;
            if (lower === 'and_all' || lower === '3') return 3;
            return 0;
        }
        const num = Number(value);
        return (num === 1 || num === 2 || num === 3) ? num : 0;
    };

    const estimateLorebookTokensFallback = (text) => {
        const raw = String(text || '');
        if (!raw) return 0;
        let cjk = 0;
        let other = 0;
        for (let i = 0; i < raw.length; i += 1) {
            const c = raw.charCodeAt(i);
            if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x3000 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff00 && c <= 0xffef)) {
                cjk += 1;
            } else {
                other += 1;
            }
        }
        return Math.max(1, Math.ceil(cjk * 0.75 + other * 0.3));
    };

    const createWorldInfoRegex = (pattern, { caseSensitive = false } = {}) => {
        let source = String(pattern || '');
        let flags = caseSensitive ? '' : 'i';
        let hasExplicitFlags = false;
        if (source.startsWith('/') && source.lastIndexOf('/') > 0) {
            const lastSlash = source.lastIndexOf('/');
            const potentialFlags = source.slice(lastSlash + 1);
            if (/^[dgimsuvy]*$/.test(potentialFlags)) {
                source = source.slice(1, lastSlash);
                flags = potentialFlags;
                hasExplicitFlags = true;
            }
        }
        flags = flags.replace(/g/g, '');
        if (!hasExplicitFlags && !caseSensitive && !flags.includes('i')) flags += 'i';
        if (/\\[pP]\{/.test(source) && !flags.includes('u')) flags += 'u';
        return new RegExp(source, flags);
    };

    // 同一段扫描文本要和几千条世界书的关键词逐个比对，小写结果只算一次。
    let lowerCaseCache = { text: '', lower: '' };
    const worldInfoKeyMatchesText = (entry, key, text) => {
        if (typeof window !== 'undefined' && window.RPHubModules?.lorebook?.worldInfoKeyMatchesText) {
            return window.RPHubModules.lorebook.worldInfoKeyMatchesText(entry, key, text);
        }
        const rawKey = String(key || '').trim();
        const rawText = String(text || '');
        if (!rawKey || !rawText) return false;
        const caseSensitive = Boolean(entry?.caseSensitive);
        if (!entry?.useRegex) {
            if (entry?.matchWholeWords && /^[A-Za-z0-9_]+(?:[\s-][A-Za-z0-9_]+)*$/.test(rawKey)) {
                const escaped = rawKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, caseSensitive ? '' : 'i').test(rawText);
            }
            if (caseSensitive) return rawText.includes(rawKey);
            if (lowerCaseCache.text !== rawText) lowerCaseCache = { text: rawText, lower: rawText.toLowerCase() };
            return lowerCaseCache.lower.includes(rawKey.toLowerCase());
        }
        try {
            return createWorldInfoRegex(rawKey, { caseSensitive }).test(rawText);
        } catch (_) {
            console.warn(`Invalid world info regex: ${rawKey}`);
            return false;
        }
    };

    const resolveWorldInfoEntries = (entries, messages, settings = {}, options = {}) => {
        // 优先委派给 ES Module 引擎（assets/js/modules/lorebook-engine.js），保持单点真相源；
        // 未加载 ES Module（如纯脚本测试）时走内置完整等价实现。
        if (typeof window !== 'undefined' && window.RPHubModules?.lorebook?.resolveWorldInfoEntries) {
            return window.RPHubModules.lorebook.resolveWorldInfoEntries(entries, messages, settings, options);
        }

        const activeEntries = (Array.isArray(entries) ? entries : []).filter(entry => entry?.enabled !== false);
        const chatMessages = Array.isArray(messages) ? messages : [];
        const hasCustomRandom = typeof options.random === 'function';
        const random = hasCustomRandom ? options.random : Math.random;
        const messageCount = chatMessages.length;

        const toInt = (val, fb = 0) => Math.floor(toNonNegativeNumber(val, fb));
        const cleanKeys = (list) => (Array.isArray(list) ? list : []).map(k => String(k || '').trim()).filter(Boolean);
        const evaluateEntry = (entry, primaryText, secondaryText = primaryText) => {
            const primaryKeys = cleanKeys(entry?.keys);
            if (!primaryKeys.length || !primaryText) return null;
            const matchedPrimary = primaryKeys.filter(key => worldInfoKeyMatchesText(entry, key, primaryText));
            if (!matchedPrimary.length) return null;
            const secondaryKeys = cleanKeys(entry?.secondaryKeys);
            if (secondaryKeys.length > 0 && entry?.selective !== false) {
                const secTarget = String(secondaryText || '');
                const matchedSecondary = secondaryKeys.filter(key => worldInfoKeyMatchesText(entry, key, secTarget));
                const logic = normalizeSelectiveLogicFallback(entry?.selectiveLogic);
                const passed = logic === 0 ? matchedSecondary.length > 0
                    : logic === 1 ? matchedSecondary.length < secondaryKeys.length
                        : logic === 2 ? matchedSecondary.length === 0
                            : matchedSecondary.length === secondaryKeys.length;
                if (!passed) return null;
                return { score: matchedPrimary.length + matchedSecondary.length, matchedKeys: [...new Set([...matchedPrimary, ...matchedSecondary])] };
            }
            return { score: matchedPrimary.length, matchedKeys: [...new Set(matchedPrimary)] };
        };
        const resolveDepth = (entry) => {
            const rawScanDepth = toInt(entry?.scanDepth ?? settings?.scanDepth, 0);
            const maxScanDepth = toInt(settings?.maxDepth, 0);
            return maxScanDepth > 0 ? Math.min(rawScanDepth, maxScanDepth) : rawScanDepth;
        };
        const sliceText = (endLen, depth) => {
            const d = Math.floor(depth);
            return d > 0 && endLen > 0
                ? chatMessages.slice(Math.max(0, endLen - d), endLen).map(m => m?.content || '').join('\n')
                : '';
        };
        const detRandom = (entryIdx, stepLen, salt = '') => {
            let h = (2166136261 ^ (entryIdx * 16777619) ^ (stepLen * 2246822519)) >>> 0;
            const s = String(salt || '').slice(0, 64);
            for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
            return (h >>> 0) / 4294967296;
        };

        const hasTimed = activeEntries.some(e => !e.constant && (toInt(e?.sticky, 0) > 0 || toInt(e?.cooldown, 0) > 0));
        const runStep = (stepLen, timedStates, isHistorical) => {
            const triggerMap = new Map();
            const scanTexts = new Map();
            const probResults = new Map();
            const getScan = (depth) => {
                if (!scanTexts.has(depth)) scanTexts.set(depth, sliceText(stepLen, depth));
                return scanTexts.get(depth);
            };
            const passesProb = (entry, idx) => {
                const prob = Math.min(100, toNonNegativeNumber(entry?.probability, 100));
                if (entry?.useProbability === false || prob >= 100) return true;
                if (prob <= 0) return false;
                if (!probResults.has(entry)) {
                    const roll = !hasCustomRandom && (isHistorical || hasTimed)
                        ? detRandom(idx, stepLen, chatMessages[stepLen - 1]?.content)
                        : random();
                    probResults.set(entry, roll * 100 < prob);
                }
                return probResults.get(entry) === true;
            };
            const passesDelay = (entry) => {
                const delay = toInt(entry?.delay, 0);
                return delay <= 0 || stepLen >= delay;
            };

            const newlyTriggered = [];
            activeEntries.forEach((entry, idx) => {
                const st = timedStates.get(entry) || { stickyLeft: 0, cooldownLeft: 0 };
                if (entry.constant) {
                    if (!passesDelay(entry)) return;
                    triggerMap.set(entry, { score: Infinity, matchedKeys: ['常驻 (Constant)'], recursiveStep: 0 });
                    newlyTriggered.push(entry);
                    return;
                }
                if (st.stickyLeft > 0) {
                    triggerMap.set(entry, { score: 1, matchedKeys: ['粘性延续 (Sticky)'], recursiveStep: 0, sticky: true });
                    newlyTriggered.push(entry);
                    return;
                }
                if (st.cooldownLeft > 0 || !passesDelay(entry) || entry.delayUntilRecursion) return;
                const scanDepth = resolveDepth(entry);
                if (scanDepth === 0 || !cleanKeys(entry.keys).length) return;
                const scanText = getScan(scanDepth);
                const match = evaluateEntry(entry, scanText, scanText);
                if (match && passesProb(entry, idx)) {
                    triggerMap.set(entry, { ...match, recursiveStep: 0 });
                    newlyTriggered.push(entry);
                }
            });

            const recursiveEnabled = settings?.recursive !== false;
            const configuredMaxSteps = toInt(settings?.maxRecursionSteps, 3);
            const maxSteps = recursiveEnabled ? (configuredMaxSteps > 0 ? Math.min(20, configuredMaxSteps) : 10) : 0;
            let frontier = newlyTriggered;
            for (let step = 1; step <= maxSteps && frontier.length > 0; step += 1) {
                const recursionBuffer = frontier.filter(e => !e?.preventRecursion).map(e => String(e?.content || '').trim()).filter(Boolean).join('\n');
                if (!recursionBuffer) break;
                const nextFrontier = [];
                activeEntries.forEach((entry, idx) => {
                    if (triggerMap.has(entry) || entry.constant || entry.excludeRecursion) return;
                    const st = timedStates.get(entry) || { stickyLeft: 0, cooldownLeft: 0 };
                    if (st.cooldownLeft > 0 || !passesDelay(entry)) return;
                    const scanDepth = resolveDepth(entry);
                    const chatCtx = scanDepth > 0 ? getScan(scanDepth) : '';
                    const secCtx = chatCtx ? `${chatCtx}\n${recursionBuffer}` : recursionBuffer;
                    const match = evaluateEntry(entry, recursionBuffer, secCtx);
                    if (match && passesProb(entry, idx)) {
                        triggerMap.set(entry, { score: match.score, matchedKeys: match.matchedKeys.map(k => `${k} (递归#${step})`), recursiveStep: step });
                        nextFrontier.push(entry);
                    }
                });
                frontier = nextFrontier;
            }

            const prioritized = [...triggerMap.keys()].sort((a, b) => {
                if (a.constant && !b.constant) return -1;
                if (!a.constant && b.constant) return 1;
                return (Number(b.order) || 0) - (Number(a.order) || 0);
            });
            const tokenBudget = toInt(settings?.tokenBudget, 0);
            let usedTokens = 0;
            let usedBudgetedTokens = 0;
            const resolvedEntries = [];
            const budgetDropped = [];
            for (const entry of prioritized) {
                const tokens = estimateLorebookTokensFallback(entry.content);
                if (tokenBudget <= 0 || entry.ignoreBudget) {
                    usedTokens += tokens;
                    resolvedEntries.push(entry);
                } else if (usedBudgetedTokens + tokens <= tokenBudget) {
                    usedBudgetedTokens += tokens;
                    usedTokens += tokens;
                    resolvedEntries.push(entry);
                } else {
                    budgetDropped.push({ entry, tokens });
                    triggerMap.delete(entry);
                }
            }
            return { resolvedEntries, triggerMap, budgetDropped, usedTokens, tokenBudget };
        };

        const timedStates = new Map();
        if (hasTimed && messageCount > 1) {
            for (const entry of activeEntries) timedStates.set(entry, { stickyLeft: 0, cooldownLeft: 0 });
            for (let stepLen = 1; stepLen < messageCount; stepLen += 1) {
                const res = runStep(stepLen, timedStates, true);
                const triggeredSet = new Set(res.resolvedEntries);
                for (const entry of activeEntries) {
                    if (entry.constant) continue;
                    const sticky = toInt(entry?.sticky, 0);
                    const cooldown = toInt(entry?.cooldown, 0);
                    if (sticky <= 0 && cooldown <= 0) continue;
                    const st = timedStates.get(entry);
                    if (st.stickyLeft > 0) {
                        st.stickyLeft -= 1;
                        if (st.stickyLeft === 0 && cooldown > 0) st.cooldownLeft = cooldown;
                    } else if (st.cooldownLeft > 0) {
                        st.cooldownLeft -= 1;
                    } else if (triggeredSet.has(entry)) {
                        if (sticky > 1) st.stickyLeft = sticky - 1;
                        else if (cooldown > 0) st.cooldownLeft = cooldown;
                    }
                }
            }
        }

        const finalStep = runStep(messageCount, timedStates, false);
        const groups = {
            system_top: [],
            global_note: [],
            before_char: [],
            after_char: [],
            user_top: [],
            assistant_top: [],
            at_depth: []
        };
        finalStep.resolvedEntries.forEach(entry => {
            const position = Object.prototype.hasOwnProperty.call(groups, entry.position) ? entry.position : 'at_depth';
            groups[position].push(entry);
        });
        Object.values(groups).forEach(group => group.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)));

        return {
            entries: finalStep.resolvedEntries,
            groups,
            triggerMap: finalStep.triggerMap,
            budgetDropped: finalStep.budgetDropped,
            stats: {
                usedTokens: finalStep.usedTokens,
                tokenBudget: finalStep.tokenBudget,
                triggeredCount: finalStep.resolvedEntries.length,
                droppedCount: finalStep.budgetDropped.length
            }
        };
    };

    const buildContextViewerState = ({
        messages,
        budgetedEntries,
        triggeredEntries,
        postprocessedChatHistory,
        worldInfoSettings
    }) => {
        const escapeHtml = (value) => String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
        const getDisplayName = (entry) => entry.comment || entry.name || '未命名条目';
        const floorInfo = new Map();
        const chatMessages = Array.isArray(postprocessedChatHistory) ? postprocessedChatHistory : [];
        const triggerMap = triggeredEntries instanceof Map ? triggeredEntries : new Map();
        const scanDepth = Math.floor(toNonNegativeNumber(worldInfoSettings?.scanDepth, 2));
        const maxScanDepth = Math.floor(toNonNegativeNumber(worldInfoSettings?.maxDepth, 0));

        triggerMap.forEach((data, entry) => {
            if (!data.matchedKeys) return;
            const rawEntryScanDepth = Math.floor(toNonNegativeNumber(entry.scanDepth ?? scanDepth, 0));
            const entryScanDepth = maxScanDepth > 0 ? Math.min(rawEntryScanDepth, maxScanDepth) : rawEntryScanDepth;
            const entryStart = Math.max(0, chatMessages.length - entryScanDepth);

            data.matchedKeys.forEach(key => {
                if (key === '常驻 (Constant)' || key === '粘性延续 (Sticky)') return;
                for (let index = entryStart; index < chatMessages.length; index++) {
                    if (!worldInfoKeyMatchesText(entry, key, chatMessages[index]?.content || '')) continue;
                    if (!floorInfo.has(key)) floorInfo.set(key, new Set());
                    floorInfo.get(key).add(index + 1);
                }
            });
        });

        const getTriggerText = (entry) => {
            const entryData = triggerMap.get(entry);
            if (!entryData?.matchedKeys) return '关联触发';
            return entryData.matchedKeys.map(key => {
                if (key === '常驻 (Constant)') return '常驻';
                const floors = floorInfo.get(key);
                return floors?.size > 0
                    ? `${key} (${Array.from(floors).map(floor => `F${floor}`).join(', ')})`
                    : key;
            }).join(', ');
        };

        const worldInfoContents = (Array.isArray(budgetedEntries) ? budgetedEntries : [])
            .map(entry => String(entry.content || '').trim())
            .filter(Boolean);
        const triggeredWorldInfos = (Array.isArray(budgetedEntries) ? budgetedEntries : []).map(entry => ({
            name: getDisplayName(entry),
            triggers: getTriggerText(entry)
        }));
        const contextMessages = (Array.isArray(messages) ? messages : []).map(message => {
            const injectedWorldInfos = new Map();
            (Array.isArray(message._worldInfoEntries) ? message._worldInfoEntries : []).forEach(entry => {
                if (entry) injectedWorldInfos.set(getDisplayName(entry), getTriggerText(entry));
            });

            const recallCount = Number(message._enhancedMemoryRecallCount) || 0;
            // 附加召回片段不改变原消息的角色，仍保留记忆提示和高亮。
            const isMemory = message.role !== 'system' && isRoleMemoryContextContent(message.content);
            if (isMemory || recallCount > 0) {
                const memoryName = recallCount ? '增强记忆召回' : '角色记忆';
                const memoryTrigger = recallCount ? `已注入 ${recallCount} 条总结` : '已注入';
                injectedWorldInfos.set(memoryName, memoryTrigger);
                if (!triggeredWorldInfos.some(item => item.name === memoryName)) {
                    triggeredWorldInfos.push({ name: memoryName, triggers: memoryTrigger });
                }
            }

            const content = message.tool_calls
                ? JSON.stringify({ content: message.content, tool_calls: message.tool_calls }, null, 2)
                : String(message.content || '');
            let renderedContent = escapeHtml(content);
            Array.from(floorInfo.keys()).sort((a, b) => b.length - a.length).forEach(key => {
                if (!key) return;
                const escapedKey = key.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
                renderedContent = renderedContent.replace(
                    new RegExp(`(${escapedKey})(?![^<]*>)`, 'gi'),
                    '<mark class="bg-yellow-200/80 text-yellow-900 border-b border-yellow-400 font-bold px-0.5 mx-px rounded shadow-sm">$1</mark>'
                );
            });
            // 总结记忆的编号标签和召回片段标签一样高亮，方便对照正文里的引用。
            renderedContent = renderedContent.replace(
                /\[M\d{1,6}\]/g,
                '<mark class="bg-primary-200/80 text-primary-900 border-b border-primary-400 font-bold px-1 rounded shadow-sm">$&</mark>'
            );
            if (isMemory || recallCount > 0) {
                renderedContent = renderedContent.replace(
                    /&lt;\/?(?:enhanced_memory_recall|memory_fragment)\b[\s\S]*?&gt;/g,
                    '<mark class="bg-primary-200/80 text-primary-900 border-b border-primary-400 font-bold px-1 rounded shadow-sm">$&</mark>'
                );
            }

            return {
                role: message.role,
                name: message.name,
                content,
                renderedContent,
                // 用对话里的真实楼层号：记忆压缩会把部分楼层并掉，按顺序重新编号就和简介对不上。
                floor: Number.isFinite(message._contextFloor) ? message._contextFloor : null,
                // 这条消息里世界书正文占的字数，查看器把它从所在消息里拆出来单独统计。
                worldInfoChars: worldInfoContents.reduce((total, text) => total + (content.includes(text) ? text.length : 0), 0),
                // 被记忆替换的楼层（总结和合并标记）也按记忆显示和统计，原文只算没被替换的部分。
                isMemory: isMemory || message._classicMemory === true,
                wiTriggers: Array.from(injectedWorldInfos.entries()).map(([name, triggers]) => ({ name, triggers }))
            };
        });

        return { contextMessages, triggeredWorldInfos };
    };

    const injectContextMessages = ({
        messages,
        worldInfoGroups,
        pinImageRules = false,
        safeTargetLimit = 1
    }) => {
        const groups = worldInfoGroups || {};
        const finalMessages = [...(Array.isArray(messages) ? messages : [])];
        const joinEntries = (entries) => entries
            .map(entry => `[${entry.comment || 'Entry'}]\n${entry.content}`)
            .join('\n\n');
        const findDepthIndex = (depth) => {
            const reversedMessages = [...finalMessages].reverse();
            let countdown = depth;
            let targetIndex = -1;
            for (let index = 0; index < reversedMessages.length; index++) {
                if (reversedMessages[index].role === 'user' || reversedMessages[index].role === 'assistant') countdown--;
                if (countdown < 0) {
                    targetIndex = reversedMessages.length - 1 - index;
                    break;
                }
            }
            return Math.max(targetIndex, safeTargetLimit);
        };

        const depthEntries = Array.isArray(groups.at_depth) ? groups.at_depth.slice() : [];
        depthEntries.sort((a, b) => (a.order || 0) - (b.order || 0));
        // ACP 将两条内置静态生图规则固定在角色资料之后。按深度作为 user 插入会随每轮移动并改写历史。
        const pinned = pinImageRules ? depthEntries.filter(entry =>
            entry.constant && ['自动生图', '生图Tag词典'].includes(entry.comment)) : [];
        if (pinned.length) {
            finalMessages.splice(safeTargetLimit, 0, {
                role: 'system', content: joinEntries(pinned), _worldInfoEntries: pinned
            });
            safeTargetLimit += 1;
        }
        depthEntries.forEach(entry => {
            if (pinned.includes(entry)) return;
            finalMessages.splice(findDepthIndex(entry.depth !== undefined ? entry.depth : 4), 0, {
                role: 'user',
                content: `[${entry.comment || 'Entry'}]\n${entry.content}`,
                _worldInfoEntries: [entry]
            });
        });

        const userTopEntries = Array.isArray(groups.user_top) ? groups.user_top : [];
        if (userTopEntries.length > 0) {
            const lastUserMessage = finalMessages.slice().reverse().find(message => message.role === 'user');
            if (lastUserMessage) {
                lastUserMessage.content = `${joinEntries(userTopEntries)}\n\n${lastUserMessage.content}`;
                lastUserMessage._worldInfoEntries = [
                    ...(lastUserMessage._worldInfoEntries || []),
                    ...userTopEntries
                ];
            }
        }

        const assistantTopEntries = Array.isArray(groups.assistant_top) ? groups.assistant_top : [];
        if (assistantTopEntries.length > 0) {
            const lastAssistantMessage = finalMessages.slice().reverse().find(message => message?.role === 'assistant');
            if (lastAssistantMessage) {
                lastAssistantMessage.content = `${joinEntries(assistantTopEntries)}\n\n${lastAssistantMessage.content}`;
                lastAssistantMessage._worldInfoEntries = [
                    ...(lastAssistantMessage._worldInfoEntries || []),
                    ...assistantTopEntries
                ];
            }
        }
        return finalMessages;
    };

    window.RPHubContextUtils = {
        appendEnhancedMemoryRecall,
        buildContextViewerState,
        buildConversationTurnSnapshot,
        escapeXmlAttribute,
        escapeXmlText,
        getConversationTurnAtIndexFromSnapshot,
        getPostprocessedChatMessages,
        indentXmlText,
        injectContextMessages,
        isRoleMemoryContextContent,
        mergeConsecutiveRoleMessages,
        postprocessContextMessages,
        resolveWorldInfoEntries,
        toNonNegativeNumber,
        worldInfoKeyMatchesText
    };
})();

// --- Story branches ---
(function () {
    const STORY_BRANCH_MAIN_ID = 'main';
    const STORY_BRANCH_SCOPE_SEPARATOR = '__branch__';
    const STORY_BRANCH_CHAT_EXPORT_TYPE = 'rp-hub-branch-chat';
    const STORY_BRANCH_CHAT_EXPORT_VERSION = 1;

    const getStoryBranchScopeId = (characterId, branchId = STORY_BRANCH_MAIN_ID) => {
        if (!characterId || !branchId || branchId === STORY_BRANCH_MAIN_ID) return characterId || null;
        return `${characterId}${STORY_BRANCH_SCOPE_SEPARATOR}${branchId}`;
    };

    const getStoryBranchOwnerId = (scopeId) => String(scopeId || '').split(STORY_BRANCH_SCOPE_SEPARATOR)[0];

    const getConversationBodyLength = (history = []) => history.reduce((total, message) => {
        if (!['user', 'assistant'].includes(message?.role)) return total;
        return total + window.RPHubUtils.parseCot(message.content || '').main.length;
    }, 0);

    const formatStoryBranchWordCount = (count) => {
        const units = Math.max(0, Number(count) || 0) / 10000;
        const decimals = units < 1 ? 2 : units < 100 ? 1 : 0;
        const formatted = units.toFixed(decimals);
        return `${decimals > 0 ? formatted.replace(/\.?0+$/, '') : formatted}W`;
    };

    const ACP_ROLLOVER_SUMMARY_MARKER = '[RP-Hub 前情提要与已归档剧情摘要]';

    const DEFAULT_ACP_ROLLOVER_PROMPT = [
        '你是一个严谨的剧情档案整理员。请将「已有前情总结」（如有）与「新增对话正文」合并整理为一份高密度、忠于原文、防膨胀的前情摘要，用于无缝开启下一阶段对话。',
        '要求：',
        '1. 严格保留已发生的关键事件顺序、人物关系/立场/情绪变化、核心承诺/冲突、关键物品/数值/地点与时间线，以及尚未回收的伏笔。',
        '2. 将已完结的早期过渡细节合并压缩，避免重复罗列，整份摘要尽量控制在 1500~2500 字以内，保持结构清晰、信息密度高。',
        '3. 不得编造原文未出现的情节，不得输出思考过程（<thinking>/<cot>）或正文续写。',
        '4. 请直接按以下结构输出简洁清晰的摘要正文：',
        '【主线进展】',
        '【人物关系与状态】',
        '【关键设定与物品变化】',
        '【未完伏笔与悬念】',
        '【当前场景与衔接要点】'
    ].join('\n');

    const createEmptyAcpRolloverState = () => ({
        summary: '',
        archivedUntilMessageId: '',
        archivedFloors: 0,
        updatedAt: 0,
        previousSnapshot: null
    });

    const normalizeAcpRolloverSnapshot = (raw) => {
        if (!raw || typeof raw !== 'object') return null;
        const summary = String(raw.summary || '').trim();
        const archivedUntilMessageId = String(raw.archivedUntilMessageId || '').trim();
        const archivedFloors = Math.max(0, Math.floor(Number(raw.archivedFloors) || 0));
        const updatedAt = Math.max(0, Number(raw.updatedAt) || 0);
        // 首次归档前的有效快照为空，仅有时间戳，撤销后恢复全部原文。
        if (!summary && !archivedUntilMessageId && archivedFloors === 0 && !updatedAt) return null;
        return { summary, archivedUntilMessageId, archivedFloors, updatedAt };
    };

    const normalizeAcpRolloverState = (raw) => {
        if (!raw || typeof raw !== 'object') return createEmptyAcpRolloverState();
        return {
            summary: String(raw.summary || '').trim(),
            archivedUntilMessageId: String(raw.archivedUntilMessageId || '').trim(),
            archivedFloors: Math.max(0, Math.floor(Number(raw.archivedFloors) || 0)),
            updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
            previousSnapshot: normalizeAcpRolloverSnapshot(raw.previousSnapshot)
        };
    };

    const stripAcpRolloverThinking = (rawText = '') => {
        let text = String(rawText ?? '');
        try {
            if (window.RPHubUtils?.parseCot) {
                text = window.RPHubUtils.parseCot(text).main || text;
            }
        } catch { }
        text = text
            .replace(/<(?:cot|thinking|think|thought|antthinking|analysis)>[\s\S]*?<\/(?:cot|thinking|think|thought|antthinking|analysis)>/gi, '')
            .trim();
        const contentMatch = /^[\s\S]*?<content>([\s\S]*?)<\/content>[\s\S]*$/i.exec(text);
        if (contentMatch && contentMatch[1].trim()) {
            text = contentMatch[1].trim();
        }
        return text.trim();
    };

    const resolveAcpRolloverActiveHistory = (history = [], rollover = null) => {
        const list = Array.isArray(history) ? history : [];
        const norm = normalizeAcpRolloverState(rollover);
        const anchorId = norm.archivedUntilMessageId;
        const anchorIndex = anchorId ? list.findIndex(msg => msg && String(msg.id || '') === anchorId) : -1;
        if (anchorIndex >= 0) {
            return {
                activeMessages: list.slice(anchorIndex + 1),
                archivedCount: anchorIndex + 1,
                cutoffIndex: anchorIndex,
                hasSummary: Boolean(norm.summary),
                isActive: true
            };
        }
        return {
            activeMessages: list,
            archivedCount: 0,
            cutoffIndex: -1,
            hasSummary: Boolean(norm.summary),
            isActive: Boolean(norm.summary)
        };
    };

    const formatRolloverLine = (msg, charName, userName) => {
        const speaker = String(msg.name || (msg.role === 'user' ? userName : charName)).trim();
        const cleaned = stripAcpRolloverThinking(msg.content || '');
        return cleaned ? `[${speaker}]\n${cleaned}` : '';
    };
    const collectRpHubRolloverPlan = (history = [], {
        charName = '角色',
        userName = '用户',
        maxTranscriptChars = 60000,
        existingRollover = null,
        keepFloors = 4,
        triggerInterval = 30,
        excludeLastUserMessage = true,
        includeManual = false,
        contextUsage = null,
        contextRatioThreshold = 0.75,
        contextAbsTokensThreshold = 380000
    } = {}) => {
        const list = Array.isArray(history) ? history : [];
        const { cutoffIndex } = resolveAcpRolloverActiveHistory(list, existingRollover);
        const startIdx = cutoffIndex + 1;
        const visibleIndices = [];
        for (let i = startIdx; i < list.length; i += 1) {
            const msg = list[i];
            if (!msg || !['user', 'assistant'].includes(msg.role) || msg.hidden === true) continue;
            visibleIndices.push(i);
        }

        const candidatePool = visibleIndices.slice();
        if (excludeLastUserMessage && candidatePool.length > 0) {
            const lastIdx = candidatePool[candidatePool.length - 1];
            if (list[lastIdx]?.role === 'user') {
                candidatePool.pop();
            }
        }

        const priorVisibleCount = candidatePool.length;
        const safeKeep = Math.max(0, Math.min(20, Math.floor(Number(keepFloors) || 0)));
        const safeTrigger = Math.max(0, Math.floor(Number(triggerInterval) || 0));
        const keepCount = Math.min(safeKeep, priorVisibleCount);
        const summarizeIndices = keepCount > 0 ? candidatePool.slice(0, -keepCount) : candidatePool.slice();
        const retainedIndices = keepCount > 0 ? candidatePool.slice(-keepCount) : [];
        const hasUserTurn = summarizeIndices.some(idx => list[idx]?.role === 'user');

        const ctxUsed = contextUsage ? Math.max(0, Number(contextUsage.used) || 0) : 0;
        const ctxSize = contextUsage ? Math.max(0, Number(contextUsage.size) || 0) : 0;
        const hitContextWatermark = Boolean(
            ctxSize > 0
            && hasUserTurn
            && summarizeIndices.length >= 2
            && ((ctxUsed / ctxSize >= contextRatioThreshold) || (ctxUsed >= contextAbsTokensThreshold))
        );
        const hitFloorInterval = safeTrigger > 0 && priorVisibleCount >= safeTrigger && hasUserTurn;

        let triggeredBy = '';
        if (summarizeIndices.length > 0) {
            if (includeManual) triggeredBy = 'manual';
            else if (hitContextWatermark) triggeredBy = 'context_watermark';
            else if (hitFloorInterval) triggeredBy = 'floor_interval';
        }
        // 每次只总结一批完整消息，归档点不能越过实际交给模型的正文。
        let oversized = false;
        if (triggeredBy) {
            const budget = Math.max(8000, Math.floor(Number(maxTranscriptChars) || 60000));
            let used = 0;
            for (let i = 0; i < summarizeIndices.length; i++) {
                const line = formatRolloverLine(list[summarizeIndices[i]], charName, userName);
                if (!line) continue;
                const size = line.length + (used ? 2 : 0);
                if (used + size > budget) {
                    retainedIndices.unshift(...summarizeIndices.splice(i));
                    oversized = !used;
                    if (oversized) triggeredBy = '';
                    break;
                }
                used += size;
            }
        }
        const shouldRollover = Boolean(triggeredBy);
        const lastArchivedIndex = summarizeIndices.length > 0 ? summarizeIndices[summarizeIndices.length - 1] : -1;

        return {
            shouldRollover,
            oversized,
            triggeredBy,
            priorVisibleCount,
            visibleCount: visibleIndices.length,
            summarizeIndices,
            retainedIndices,
            nextArchivedUntilMessageId: lastArchivedIndex >= 0 ? String(list[lastArchivedIndex]?.id || '') : ''
        };
    };

    const buildRpHubRolloverSummaryMessages = ({
        existingSummary = '',
        messagesToSummarize = [],
        charName = '角色',
        userName = '用户',
        promptTemplate = '',
        maxTranscriptChars = 60000
    } = {}) => {
        const cleanExisting = String(existingSummary || '').trim();
        const cleanPrompt = String(promptTemplate || '').trim() || DEFAULT_ACP_ROLLOVER_PROMPT;
        const lines = [];

        for (const msg of (Array.isArray(messagesToSummarize) ? messagesToSummarize : [])) {
            if (!msg) continue;
            const line = formatRolloverLine(msg, charName, userName);
            if (line) lines.push(line);
        }

        let transcript = lines.join('\n\n') || '（无正文）';
        const budget = Math.max(8000, Math.floor(Number(maxTranscriptChars) || 60000));
        if (transcript.length > budget) {
            const headLen = Math.floor(budget * 0.4);
            const tailLen = budget - headLen;
            transcript = `${transcript.slice(0, headLen)}\n\n[... 中间部分较长已省略 ${transcript.length - budget} 字符，请结合上下文保持连贯 ...]\n\n${transcript.slice(-tailLen)}`;
        }

        const sections = [];
        if (cleanExisting) sections.push(`[已有前情总结]\n${cleanExisting}`);
        sections.push(`[新增待归档对话正文]\n${transcript}`);

        return [
            { role: 'system', content: cleanPrompt },
            { role: 'user', content: sections.join('\n\n---\n\n') }
        ];
    };

    const createMainStoryBranch = (character) => ({
        id: STORY_BRANCH_MAIN_ID,
        name: '主线',
        parentId: null,
        createdAt: Number(character?.createdAt) || Date.now(),
        updatedAt: Date.now(),
        forkFloor: 0,
        floorCount: 0,
        messageCount: 0,
        wordCount: 0,
        acpRollover: createEmptyAcpRolloverState()
    });

    const normalizeStoryBranches = (character, saved) => {
        const source = Array.isArray(saved?.branches) ? saved.branches : [];
        const seen = new Set();
        const branches = source.map((branch, index) => {
            const id = String(branch?.id || '').trim();
            if (!id || seen.has(id)) return null;
            seen.add(id);
            const fallbackName = id === STORY_BRANCH_MAIN_ID ? '主线' : `分支 ${index + 1}`;
            const name = id === STORY_BRANCH_MAIN_ID
                ? '主线'
                : String(branch?.name || fallbackName).trim().replace(/^路线(?=\s*\d+$)/, '分支');
            return {
                id,
                name: name.slice(0, 30),
                parentId: id === STORY_BRANCH_MAIN_ID ? null : String(branch?.parentId || STORY_BRANCH_MAIN_ID),
                createdAt: Number(branch?.createdAt) || Date.now(),
                updatedAt: Number(branch?.updatedAt) || Number(branch?.createdAt) || Date.now(),
                forkFloor: Math.max(0, Number(branch?.forkFloor) || 0),
                floorCount: Math.max(0, Number(branch?.floorCount) || 0),
                messageCount: Math.max(0, Number(branch?.messageCount) || 0),
                wordCount: Math.max(0, Number(branch?.wordCount) || 0),
                acpRollover: normalizeAcpRolloverState(branch?.acpRollover)
            };
        }).filter(Boolean);

        if (!seen.has(STORY_BRANCH_MAIN_ID)) branches.unshift(createMainStoryBranch(character));
        const validIds = new Set(branches.map(branch => branch.id));
        branches.forEach(branch => {
            if (branch.id !== STORY_BRANCH_MAIN_ID && !validIds.has(branch.parentId)) {
                branch.parentId = STORY_BRANCH_MAIN_ID;
            }
        });
        return branches;
    };

    const createStoryRouteMap = ({ branches, activeBranchId, selectedBranchId, activeWordCount, activeFloorCount }) => {
        const NODE_WIDTH = 124;
        const NODE_HEIGHT = 64;
        const HORIZONTAL_GAP = 28;
        const LEVEL_GAP = 70;
        const PADDING_X = 28;
        const PADDING_Y = 30;
        const branchesById = new Map(branches.map(branch => [branch.id, branch]));
        const childrenByParent = new Map();
        branches.forEach(branch => {
            const parentId = branch.parentId || null;
            if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
            childrenByParent.get(parentId).push(branch);
        });
        childrenByParent.forEach(children => children.sort((a, b) => a.createdAt - b.createdAt));

        const positions = new Map();
        const visiting = new Set();
        let leafIndex = 0;
        let maxDepth = 0;
        const placeBranch = (branch, depth) => {
            if (positions.has(branch.id)) return positions.get(branch.id).centerX;
            if (visiting.has(branch.id)) return PADDING_X + NODE_WIDTH / 2;
            visiting.add(branch.id);
            maxDepth = Math.max(maxDepth, depth);
            const childCenters = (childrenByParent.get(branch.id) || [])
                .filter(child => child.id !== branch.id)
                .map(child => placeBranch(child, depth + 1));
            const centerX = childCenters.length
                ? childCenters.reduce((total, value) => total + value, 0) / childCenters.length
                : PADDING_X + NODE_WIDTH / 2 + leafIndex++ * (NODE_WIDTH + HORIZONTAL_GAP);
            const y = PADDING_Y + depth * (NODE_HEIGHT + LEVEL_GAP);
            positions.set(branch.id, { x: centerX - NODE_WIDTH / 2, y, centerX, centerY: y + NODE_HEIGHT / 2 });
            visiting.delete(branch.id);
            return centerX;
        };

        const roots = branches
            .filter(branch => !branch.parentId || !branchesById.has(branch.parentId))
            .sort((a, b) => (a.id === STORY_BRANCH_MAIN_ID ? -1 : b.id === STORY_BRANCH_MAIN_ID ? 1 : a.createdAt - b.createdAt));
        roots.forEach(branch => placeBranch(branch, 0));
        branches.forEach(branch => {
            if (!positions.has(branch.id)) placeBranch(branch, 0);
        });

        const collectRouteIds = (startId) => {
            const ids = new Set();
            let branch = branchesById.get(startId);
            while (branch && !ids.has(branch.id)) {
                ids.add(branch.id);
                branch = branchesById.get(branch.parentId);
            }
            return ids;
        };
        const activeRouteIds = collectRouteIds(activeBranchId);
        const selectedRouteIds = collectRouteIds(selectedBranchId);
        const routeColumns = Math.max(1, leafIndex);
        const naturalWidth = PADDING_X * 2 + routeColumns * NODE_WIDTH + (routeColumns - 1) * HORIZONTAL_GAP;
        const width = Math.max(360, naturalWidth);
        const horizontalOffset = (width - naturalWidth) / 2;
        const naturalHeight = PADDING_Y * 2 + (maxDepth + 1) * NODE_HEIGHT + maxDepth * LEVEL_GAP;
        const height = Math.max(170, naturalHeight);
        const verticalOffset = (height - naturalHeight) / 2;
        const nodes = branches.map(branch => {
            const position = positions.get(branch.id);
            const isActive = branch.id === activeBranchId;
            const wordCount = isActive ? activeWordCount : branch.wordCount;
            return {
                ...branch,
                ...position,
                x: position.x + horizontalOffset,
                y: position.y + verticalOffset,
                centerX: position.centerX + horizontalOffset,
                centerY: position.centerY + verticalOffset,
                isActive,
                isSelected: branch.id === selectedBranchId,
                isOnActiveRoute: activeRouteIds.has(branch.id),
                isOnSelectedRoute: selectedRouteIds.has(branch.id),
                floorCount: isActive ? activeFloorCount : branch.floorCount,
                wordCount,
                wordCountText: formatStoryBranchWordCount(wordCount)
            };
        });
        const links = nodes.filter(node => positions.has(node.parentId)).map(node => {
            const parent = positions.get(node.parentId);
            const startX = parent.centerX + horizontalOffset;
            const startY = parent.y + verticalOffset + NODE_HEIGHT;
            const endX = node.centerX;
            const endY = node.y;
            const middleY = (startY + endY) / 2;
            return {
                id: `${node.parentId}-${node.id}`,
                path: `M ${startX} ${startY} C ${startX} ${middleY}, ${endX} ${middleY}, ${endX} ${endY}`,
                isActive: activeRouteIds.has(node.id),
                isSelected: selectedRouteIds.has(node.id)
            };
        });
        return { nodes, links, width, height };
    };

    window.RPHubStoryBranches = {
        ACP_ROLLOVER_SUMMARY_MARKER,
        DEFAULT_ACP_ROLLOVER_PROMPT,
        STORY_BRANCH_CHAT_EXPORT_TYPE,
        STORY_BRANCH_CHAT_EXPORT_VERSION,
        STORY_BRANCH_MAIN_ID,
        buildRpHubRolloverSummaryMessages,
        collectRpHubRolloverPlan,
        createEmptyAcpRolloverState,
        createStoryRouteMap,
        getConversationBodyLength,
        getStoryBranchOwnerId,
        getStoryBranchScopeId,
        normalizeAcpRolloverState,
        normalizeStoryBranches,
        resolveAcpRolloverActiveHistory,
        stripAcpRolloverThinking
    };
})();

// --- UI-template utilities ---
(function () {
    const { generateUUID } = window.RPHubUtils;
    const DEFAULT_HTML = '';
    const DEFAULT_VARIABLES = {};

    const cloneUiObject = (value) => JSON.parse(JSON.stringify(value || {}));
    const cloneUiValue = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

    const stripUiTemplateCodeFence = (value) => {
        const text = String(value || '').trim();
        const fenced = text.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\s*```$/);
        return (fenced ? fenced[1] : text).trim();
    };

    const inferInitialUiTemplateState = (template = {}, variableState = null) => {
        if (template.initialVariableState && typeof template.initialVariableState === 'object') {
            return cloneUiObject(template.initialVariableState);
        }
        let baseState = cloneUiObject(variableState || template.variableState || template.variables || DEFAULT_VARIABLES);
        const logs = Array.isArray(template.changeLog) ? [...template.changeLog].sort((a, b) => (a.time || 0) - (b.time || 0)) : [];
        const initializedKeys = new Set();
        logs.forEach(log => {
            Object.entries(log.changes || {}).forEach(([key, change]) => {
                if (!initializedKeys.has(key) && change && Object.prototype.hasOwnProperty.call(change, 'from')) {
                    if (key === '$root') baseState = cloneUiValue(change.from) || {};
                    else baseState = setUiTemplateValue(baseState, key, change.from);
                    initializedKeys.add(key);
                }
            });
        });
        return baseState;
    };

    const normalizeUiTemplate = (template = {}) => {
        const variableState = (template.variableState && typeof template.variableState === 'object')
            ? cloneUiObject(template.variableState)
            : (template.variables && typeof template.variables === 'object'
                ? cloneUiObject(template.variables)
                : (template.initialVariableState && typeof template.initialVariableState === 'object'
                    ? cloneUiObject(template.initialVariableState)
                    : { ...DEFAULT_VARIABLES }));
        return {
            id: template.id || generateUUID(),
            name: template.name || 'UI模板',
            enabled: template.enabled !== false,
            scope: template.scope === 'global' ? 'global' : 'character',
            order: Number.isFinite(Number(template.order)) ? Number(template.order) : 100,
            placement: ['top', 'bottom'].includes(template.placement) ? template.placement : 'bottom',
            htmlTemplate: stripUiTemplateCodeFence(template.htmlTemplate || template.template || DEFAULT_HTML),
            initialVariableState: inferInitialUiTemplateState(template, variableState),
            variableState,
            variableSchema: (template.variableSchema && (typeof template.variableSchema === 'object' || typeof template.variableSchema === 'string')) ? template.variableSchema : '',
            changeLog: Array.isArray(template.changeLog) ? template.changeLog : [],
            runtimeByCharacter: (template.runtimeByCharacter && typeof template.runtimeByCharacter === 'object') ? cloneUiObject(template.runtimeByCharacter) : {},
            updateMode: template.updateMode || 'merge'
        };
    };

    const sanitizeUiTemplateImportEntry = (template = {}) => {
        const { changeLog, runtimeByCharacter, variableState, model, version, ...cleanTemplate } = template || {};
        if (!cleanTemplate.initialVariableState && !cleanTemplate.variables && variableState && typeof variableState === 'object') {
            cleanTemplate.initialVariableState = cloneUiObject(variableState);
        }
        return cleanTemplate;
    };

    const isUiTemplateObject = (value) => value !== null && typeof value === 'object';
    const splitUiTemplatePath = (path) => String(path || '')
        .trim()
        .replace(/\[(?:'([^']+)'|"([^"]+)"|([^\]]+))\]/g, (_, single, double, bare) => `.${single ?? double ?? String(bare || '').trim()}`)
        .split('.')
        .map(part => part.trim())
        .filter(Boolean);

    const readUiTemplatePath = (source, path) => {
        const normalizedPath = String(path || '').trim();
        if (!normalizedPath || normalizedPath === 'this' || normalizedPath === '.') return source;
        if (isUiTemplateObject(source) && Object.prototype.hasOwnProperty.call(source, normalizedPath)) {
            return source[normalizedPath];
        }
        return splitUiTemplatePath(normalizedPath).reduce((acc, key) => (
            acc !== undefined && acc !== null && acc[key] !== undefined ? acc[key] : undefined
        ), source);
    };

    const getUiTemplateValue = (source, path, context = null) => {
        const expression = String(path || '').trim();
        if (!expression) return undefined;
        if (context) {
            if (expression === 'this' || expression === '.') return context.current;
            if (expression === '@index') return context.index ?? 0;
            if (expression === '@number') return (context.index ?? 0) + 1;
            if (expression === '@first') return (context.index ?? 0) === 0;
            if (expression === '@last') return (context.index ?? 0) === (context.length ?? 0) - 1;
            if (expression === '@key') return context.key ?? context.index ?? '';
            if (expression.startsWith('root.')) return readUiTemplatePath(context.root, expression.slice(5));
            if (expression === 'root') return context.root;
            if (expression.startsWith('../')) {
                let parentContext = context.parentContext;
                let parentPath = expression;
                while (parentPath.startsWith('../')) {
                    parentPath = parentPath.slice(3);
                    if (parentPath.startsWith('../') && parentContext?.parentContext) {
                        parentContext = parentContext.parentContext;
                    }
                }
                const fallbackParent = { root: context.root, current: context.root, parentContext: null };
                return getUiTemplateValue(context.root, parentPath, parentContext || fallbackParent);
            }
            if (context.alias && (expression === context.alias || expression.startsWith(`${context.alias}.`))) {
                return expression === context.alias
                    ? context.current
                    : readUiTemplatePath(context.current, expression.slice(context.alias.length + 1));
            }
            const localValue = readUiTemplatePath(context.current, expression);
            if (localValue !== undefined) return localValue;
        }
        return readUiTemplatePath(source, expression);
    };

    const FORBIDDEN_UI_PATH_PARTS = new Set(['__proto__', 'constructor', 'prototype']);

    const setUiTemplateValue = (source, path, value) => {
        const expression = String(path || '').trim();
        if (!expression || FORBIDDEN_UI_PATH_PARTS.has(expression)) return source;
        if (expression === '$root' || expression === 'this' || expression === '.') return cloneUiValue(value);
        const root = isUiTemplateObject(source) ? source : {};
        if (Object.prototype.hasOwnProperty.call(root, expression) || !/[.[\]]/.test(expression)) {
            root[expression] = cloneUiValue(value);
            return root;
        }
        const parts = splitUiTemplatePath(expression);
        if (!parts.length || parts.some(part => FORBIDDEN_UI_PATH_PARTS.has(part))) return root;
        let target = root;
        parts.forEach((part, index) => {
            if (index === parts.length - 1) {
                target[part] = cloneUiValue(value);
                return;
            }
            const nextPart = parts[index + 1];
            if (!isUiTemplateObject(target[part])) target[part] = /^\d+$/.test(nextPart) ? [] : {};
            target = target[part];
        });
        return root;
    };

    const stringifyUiTemplateValue = (value) => {
        if (value === undefined || value === null) return '';
        if (typeof value === 'string') return value;
        if (typeof value === 'object') {
            try {
                return JSON.stringify(value, null, 2);
            } catch (error) {
                return String(value);
            }
        }
        return String(value);
    };

    const escapeUiValue = (value) => stringifyUiTemplateValue(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const createUiTemplateRenderContext = (variables, overrides = {}) => ({
        root: variables,
        current: variables,
        parentContext: null,
        index: 0,
        key: '',
        length: 1,
        alias: '',
        ...overrides
    });

    const renderUiTemplateString = (templateText, variables = {}, context = null) => {
        const activeContext = context || createUiTemplateRenderContext(variables);
        const withArrays = renderUiTemplateEachBlocks(String(templateText || ''), variables, activeContext);
        return withArrays.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, expression) => {
            const key = String(expression || '').trim();
            if (!key || key === 'else' || key.startsWith('#') || key.startsWith('/')) return match;
            return escapeUiValue(getUiTemplateValue(variables, key, activeContext));
        });
    };

    const renderUiTemplateEachBlocks = (templateText, variables = {}, context = null) => {
        let output = String(templateText || '');
        const eachBlockPattern = /\{\{\s*#each\s+([^\s}]+)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*\}\}((?:(?!\{\{\s*#each\b)[\s\S])*?)\{\{\s*\/each\s*\}\}/g;
        for (let pass = 0; pass < 50; pass++) {
            let replaced = false;
            output = output.replace(eachBlockPattern, (match, path, alias, body) => {
                replaced = true;
                const value = getUiTemplateValue(variables, path, context);
                const [itemTemplate, emptyTemplate = ''] = String(body || '').split(/\{\{\s*else\s*\}\}/i);
                const entries = Array.isArray(value)
                    ? value.map((item, index) => ({ item, key: index, index }))
                    : (isUiTemplateObject(value)
                        ? Object.entries(value).map(([key, item], index) => ({ item, key, index }))
                        : []);
                if (!entries.length) return renderUiTemplateString(emptyTemplate, variables, context);
                return entries.map(({ item, key, index }) => renderUiTemplateString(itemTemplate, variables, createUiTemplateRenderContext(variables, {
                    current: item,
                    parentContext: context,
                    index,
                    key,
                    length: entries.length,
                    alias: alias || ''
                }))).join('');
            });
            if (!replaced) break;
        }
        return output;
    };

    const htmlIframeSandbox = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-same-origin allow-downloads allow-pointer-lock allow-presentation allow-top-navigation-by-user-activation';

    const buildExecutableHtmlDocument = (rawHtml) => {
        const metaViewport = '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">';
        // 注意：不要对 img/video/canvas/svg 强制 height:auto!important，否则会破坏开场白里
        // 带固定宽高 + object-fit: cover 的封面图、立绘框、图标 SVG 与 Canvas 比例。
        const resetStyle = '<style>html,body{margin:0!important;padding:0!important;width:100%!important;height:auto!important;min-height:0!important;word-wrap:break-word!important;box-sizing:border-box!important;overflow:hidden!important;}::-webkit-scrollbar{display:none;}*,*::before,*::after{box-sizing:inherit!important;}img,video,canvas,svg{max-width:100%!important;}table{display:block!important;overflow-x:auto!important;max-width:100%!important;}pre{white-space:pre-wrap!important;word-wrap:break-word!important;max-width:100%!important;}.container,.reality-panel,.app-container{max-width:100%!important;width:100%!important;margin:0!important;border-radius:0!important;box-shadow:none!important;border:none!important;height:auto!important;min-height:0!important;}body>div:first-child{margin:0!important;max-width:100%!important;height:auto!important;min-height:0!important;}#app{height:auto!important;min-height:0!important;}.bottom-safe{display:none!important;height:0!important;min-height:0!important;margin:0!important;padding:0!important;}</style>';
        // 执行型 HTML 的运行垫片改为本地文件，离线时 iframe 内也能拿到 jQuery（不使用 defer，确保内联 <script> 立即可用 $ / jQuery）。
        const jqueryScript = '<script src="assets/vendor/jquery/jquery.min.js"><\/script>';
        const scriptShim = `
            <script>
                window.triggerSlash = function(text) {
                    if (window.parent && window.parent.triggerSlash) return window.parent.triggerSlash(text);
                };
                window.triggerSlashWithResult = function(text) {
                    if (window.parent && window.parent.TavernHelper && typeof window.parent.TavernHelper.triggerSlashWithResult === 'function') {
                        return window.parent.TavernHelper.triggerSlashWithResult(text);
                    }
                    var pipe = window.triggerSlash(text);
                    return Promise.resolve({ pipe: pipe == null ? '' : String(pipe), isAborted: false });
                };
                if (typeof window.getMessageId !== 'function') {
                    window.getMessageId = function() {
                        try {
                            var hostMes = window.frameElement && window.frameElement.closest && window.frameElement.closest('[data-chat-index], [mesid]');
                            if (!hostMes) return -1;
                            var raw = hostMes.getAttribute('data-chat-index');
                            if (raw === null || raw === '') raw = hostMes.getAttribute('mesid');
                            var parsed = Number(raw);
                            return Number.isFinite(parsed) ? parsed : -1;
                        } catch (_) {
                            return -1;
                        }
                    };
                }

                // TavernHelper (JS-Slash-Runner) iframe 桥接：让角色卡/正则渲染出的 HTML iframe 直接使用酒馆助手 API
                (function() {
                    try {
                        var p = window.parent;
                        if (!p || p === window || !p.TavernHelper) return;
                        if (p.RPHubTavernHelperConfig && p.RPHubTavernHelperConfig.injectMessageIframeApi === false) return;
                        window.TavernHelper = p.TavernHelper;
                        window.Mvu = p.TavernHelper.Mvu;
                        if (!window._ && p.RPHubMvu) {
                            window._ = {
                                set: p.RPHubMvu.set,
                                get: function (obj, path, fallback) {
                                    try {
                                        var value = p.RPHubMvu.read(obj, path);
                                        return value === undefined ? fallback : value;
                                    } catch (_) { return fallback; }
                                }
                            };
                        }
                        window.waitGlobalInitialized = p.TavernHelper.waitGlobalInitialized;
                        window.getCurrentMessageId = function () {
                            var id = window.frameElement?.closest('[mesid]')?.getAttribute('mesid');
                            return id == null ? p.TavernHelper.getLastMessageId() : Number(id);
                        };
                        if (p.SillyTavern) window.SillyTavern = p.SillyTavern;
                        if (p.toastr) window.toastr = p.toastr;
                        if (p.tavern_events) window.tavern_events = p.tavern_events;
                        if (p.iframe_events) window.iframe_events = p.iframe_events;
                        // Drop host subscriptions when a message is re-rendered or removed.
                        var subscriptions = [];
                        window.eventOn = function (name, fn) {
                            var subscription = p.TavernHelper.eventOn(name, fn);
                            subscriptions.push(subscription);
                            return subscription;
                        };
                        window.addEventListener('pagehide', function () {
                            subscriptions.splice(0).forEach(function (sub) { sub.stop(); });
                        });
                        var fns = [
                            'eventOn', 'eventOnce', 'eventMakeFirst', 'eventMakeLast', 'eventOnButton',
                            'eventEmit', 'eventEmitAndWait', 'eventRemoveListener', 'eventClearEvent',
                            'eventClearListener', 'getButtonEvent',
                            'getIframeName', 'getScriptId', 'getScriptName',
                            'getPreset', 'setPreset', 'replacePreset', 'updatePresetWith',
                            'getPresetNames', 'getLoadedPresetName', 'loadPreset', 'isPresetNormalPrompt',
                            'getTavernRegexes', 'replaceTavernRegexes', 'updateTavernRegexesWith',
                            'formatAsTavernRegexedString', 'isCharacterTavernRegexesEnabled', 'parseRegexFromString',
                            'getScriptTrees', 'replaceScriptTrees', 'updateScriptTreesWith',
                            'getVariables', 'replaceVariables', 'insertOrAssignVariables', 'updateVariablesWith', 'deleteVariable', 'getAllVariables',
                            'errorCatched', 'getChatMessages', 'setChatMessage', 'setChatMessages', 'createChatMessages', 'deleteChatMessages',
                            'getLastMessageId', 'refreshOneMessage', 'retrieveDisplayedMessage', 'formatAsDisplayedMessage',
                            'getCharData', 'getCharAvatarPath',
                            'getWorldbook', 'getWorldbookNames', 'getCharWorldbookNames', 'getGlobalWorldbookNames',
                            'replaceWorldbook', 'updateWorldbookWith',
                            'getLorebookEntries', 'setLorebookEntries', 'createLorebookEntries', 'deleteLorebookEntries', 'getCurrentCharPrimaryLorebook',
                            'substitudeMacros', 'substituteMacros',
                            'generate', 'generateRaw', 'getModelList', 'stopGenerationById', 'stopAllGeneration'
                        ];
                        for (var i = 0; i < fns.length; i++) {
                            var k = fns[i];
                            if (typeof p.TavernHelper[k] === 'function' && window[k] === undefined) {
                                window[k] = p.TavernHelper[k];
                            }
                        }
                    } catch (_) {}
                })();

                // 语音框桥接：美化卡会把正文放进 iframe，点击发生在 iframe 内部，
                // 父页面的事件委托收不到，因此这里把点击转交给父页面的朗读入口。
                window.triggerVoiceLine = function(el) {
                    if (!el || !window.parent || !window.parent.triggerVoiceLine) return;
                    window.parent.triggerVoiceLine({
                        text: el.getAttribute('data-tts-text') || '',
                        name: el.getAttribute('data-tts-name') || '',
                        emotion: el.getAttribute('data-tts-emotion') || ''
                    });
                };

                document.addEventListener('click', function(event) {
                    var target = event.target && event.target.closest && event.target.closest('.tts-voice-btn');
                    if (target) {
                        event.preventDefault();
                        event.stopPropagation();
                        window.triggerVoiceLine(target);
                    }
                }, true);

                let lastHeight = 0;
                let lastViewportWidth = window.innerWidth || 0;
                let isUpdating = false;
                let lastGrowAt = 0;
                let rapidGrowStreak = 0;
                let lastUserActionAt = 0;

                function measureAndApplyHeight(reason) {
                    var body = document.body;
                    var html = document.documentElement;
                    if (!window.frameElement || !body || !html) return;
                    var currentWidth = window.innerWidth || 0;
                    if (currentWidth && currentWidth !== lastViewportWidth) {
                        lastViewportWidth = currentWidth;
                        rapidGrowStreak = 0;
                    }
                    var currentFrameHeight = html.clientHeight || lastHeight || 0;
                    var maxBottom = 0;
                    var fixedMaxBottom = 0;
                    for (var i = 0; i < body.children.length; i++) {
                        var child = body.children[i];
                        if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.tagName === 'LINK') continue;
                        var style = window.getComputedStyle(child);
                        if (style.display === 'none' || style.visibility === 'hidden') continue;
                        var rect = child.getBoundingClientRect();
                        if (style.position === 'fixed') {
                            var isFullViewportOverlay = style.top === '0px' && style.bottom === '0px' && rect.height >= (currentFrameHeight - 2);
                            if (!isFullViewportOverlay && rect.height > 0 && rect.bottom > 0) {
                                var fixedMax = Math.max(rect.bottom, child.scrollHeight || 0);
                                if (fixedMax > fixedMaxBottom) fixedMaxBottom = fixedMax;
                            }
                            continue;
                        }
                        var itemMax = Math.max(rect.bottom, child.offsetTop + child.offsetHeight);
                        if (itemMax > maxBottom) maxBottom = itemMax;
                    }
                    var effectiveBottom = Math.max(maxBottom, fixedMaxBottom);
                    var bodyStyle = window.getComputedStyle(body);
                    var marginBottom = parseFloat(bodyStyle.marginBottom) || 0;
                    // 避免每次计算无条件 +4 叠加 100vh/min-height:100% 触发无限增高死循环：
                    // 若子元素本身已经给出明确底部，优先取 effectiveBottom + marginBottom；
                    // 仅在 scrollHeight 合理大于 effectiveBottom 时取 scrollHeight。
                    var contentHeight = effectiveBottom > 0
                        ? Math.max(effectiveBottom + marginBottom, Math.min(body.scrollHeight, effectiveBottom + marginBottom + 24))
                        : body.scrollHeight;
                    var newHeight = Math.ceil(contentHeight);
                    if (!Number.isFinite(newHeight) || newHeight <= 0) return;

                    var now = Date.now();
                    var isIntentional = reason === 'click' || reason === 'img' || reason === 'width';
                    if (isIntentional) {
                        rapidGrowStreak = 0;
                    } else if (lastHeight > 0 && newHeight > lastHeight) {
                        if (now - lastUserActionAt > 800 && now - lastGrowAt < 350) {
                            rapidGrowStreak += 1;
                            if (rapidGrowStreak >= 6) return;
                        } else if (now - lastGrowAt >= 350) {
                            rapidGrowStreak = 0;
                        }
                    }

                    var maxSafeHeight = Math.max(12000, ((window.parent && window.parent.innerHeight) || 900) * 12);
                    if (newHeight > maxSafeHeight) newHeight = maxSafeHeight;

                    if (Math.abs(newHeight - lastHeight) >= 2) {
                        if (newHeight > lastHeight) lastGrowAt = now;
                        lastHeight = newHeight;
                        window.frameElement.style.height = newHeight + 'px';
                    }
                }

                function updateHeight(reason) {
                    if (!window.frameElement || isUpdating) return;
                    if (lastHeight === 0) {
                        measureAndApplyHeight(reason);
                        return;
                    }
                    isUpdating = true;
                    requestAnimationFrame(function() {
                        try {
                            measureAndApplyHeight(reason);
                        } finally {
                            isUpdating = false;
                        }
                    });
                }

                window.addEventListener('load', function() {
                    updateHeight('load');
                    setTimeout(function() { updateHeight('load'); }, 200);
                    setTimeout(function() { updateHeight('load'); }, 800);
                });
                // 仅在宽度真正变化（例如窗口缩放、进入/退出全屏）时重算高度；
                // 忽略设置 iframe.style.height 自己触发的纯高度 resize，彻底阻断 100vh 自增循环。
                window.addEventListener('resize', function() {
                    var currentWidth = window.innerWidth || 0;
                    if (currentWidth && currentWidth !== lastViewportWidth) {
                        lastViewportWidth = currentWidth;
                        rapidGrowStreak = 0;
                        updateHeight('width');
                    }
                });
                window.addEventListener('click', function(event) {
                    lastUserActionAt = Date.now();
                    rapidGrowStreak = 0;
                    var slashTarget = event.target && event.target.closest && event.target.closest('[data-slash]');
                    if (slashTarget) {
                        event.preventDefault();
                        var command = slashTarget.getAttribute('data-slash');
                        if (command) window.triggerSlash(command);
                    }
                    var start = Date.now();
                    var tick = function() {
                        if (Date.now() - start >= 600) return;
                        updateHeight('click');
                        requestAnimationFrame(tick);
                    };
                    tick();
                });
                window.addEventListener('DOMContentLoaded', function() {
                    document.querySelectorAll('img').forEach(function(img) {
                        img.addEventListener('load', function() { updateHeight('img'); });
                    });
                    document.addEventListener('load', function(event) {
                        if (event && event.target && event.target.tagName === 'IMG') updateHeight('img');
                    }, true);
                    if (window.MutationObserver && document.body) {
                        var mo = new MutationObserver(function() { updateHeight('mutation'); });
                        mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'open'] });
                    }
                    // 卡片里的记忆引用 [M12]：借父页面同一套处理加角标，点击回到父页面打开判断依据。
                    var citations = window.parent && window.parent.RPHubMemoryCitations;
                    if (citations && citations.decorate(document)) {
                        var citationStyle = document.createElement('style');
                        citationStyle.textContent = citations.frameStyle();
                        document.head.appendChild(citationStyle);
                        document.addEventListener('click', function(event) {
                            var cite = event.target.closest && event.target.closest('.memory-cite, .memory-cite-text');
                            if (cite) citations.open(cite.getAttribute('data-memory-nos'));
                        });
                    }
                    updateHeight('dom');
                });
                if (window.ResizeObserver) {
                    var ro = new ResizeObserver(function() { updateHeight('ro'); });
                    if (document.body) ro.observe(document.body);
                } else {
                    setInterval(function() { updateHeight('timer'); }, 1000);
                }
                if (document.readyState === 'complete') updateHeight('complete');
            <\/script>
        `;

        const content = rawHtml || '';
        const trimmed = content.trim();
        if (/^\s*(<!doctype|<html)/i.test(trimmed)) {
            const headRegex = /<head(\s[^>]*)?>/i;
            const headCloseRegex = /<\/head\s*>/i;
            const htmlRegex = /<html(\s[^>]*)?>/i;
            if (headRegex.test(content)) {
                let injected = content.replace(headRegex, match => match + metaViewport + jqueryScript + scriptShim);
                // 把 resetStyle 放在 </head> 之前，确保 html/body { height: auto !important; min-height: 0 !important }
                // 优先级高于卡片自带的 body { min-height: 100vh }，防止 100vh 撑高死循环。
                if (headCloseRegex.test(injected)) {
                    injected = injected.replace(headCloseRegex, match => resetStyle + match);
                } else {
                    injected = injected.replace(headRegex, match => match + resetStyle);
                }
                return injected;
            }
            if (htmlRegex.test(content)) {
                return content.replace(htmlRegex, match => match + '<head>' + metaViewport + jqueryScript + scriptShim + resetStyle + '</head>');
            }
            return metaViewport + jqueryScript + scriptShim + resetStyle + content;
        }

        return `<!DOCTYPE html>
<html>
<head>
${metaViewport}
${jqueryScript}
${scriptShim}
${resetStyle}
</head>
<body>
${content}
</body>
</html>`;
    };

    const createExecutableHtmlIframe = (rawHtml, extraClass = '') => {
        const iframe = document.createElement('iframe');
        const prefersTransparent = /(?:html|body)[^{}]*\{[^}]*background(?:-color)?\s*:\s*transparent/i.test(String(rawHtml || ''));
        const bgClass = prefersTransparent ? 'bg-transparent' : 'bg-white';
        iframe.className = `w-full ${bgClass} block executable-html-frame ${extraClass}`.trim();
        if (prefersTransparent) iframe.setAttribute('allowtransparency', 'true');
        iframe.style.height = 'auto';
        iframe.style.minHeight = '0';
        iframe.style.overflow = 'hidden';
        iframe.style.margin = '0';
        iframe.style.padding = '0';
        iframe.setAttribute('scrolling', 'no');
        iframe.setAttribute('sandbox', htmlIframeSandbox);
        iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen; autoplay; encrypted-media; picture-in-picture');
        iframe.srcdoc = buildExecutableHtmlDocument(rawHtml);
        return iframe;
    };

    const renderExecutableHtmlFrame = (rawHtml, extraClass = '') => {
        const container = document.createElement('div');
        container.className = 'html-card-container ui-template-frame-container';
        container.style.margin = '0';
        container.style.padding = '0';
        container.style.overflow = 'hidden';
        container.appendChild(createExecutableHtmlIframe(rawHtml, extraClass));
        return container.outerHTML;
    };

    const renderUiTemplateHtml = (template) => {
        if (!template || !template.htmlTemplate) return '';
        const variables = template.variableState || {};
        const html = renderUiTemplateString(stripUiTemplateCodeFence(template.htmlTemplate), variables);
        return renderExecutableHtmlFrame(html, 'ui-template-iframe');
    };

    const stringifyUiSchema = (schema) => {
        if (!schema) return '';
        return typeof schema === 'string' ? schema : JSON.stringify(schema, null, 2);
    };

    const findUiTemplateUpdateBlock = (text) => {
        const source = String(text || '');
        const taggedCandidate = window.RPHubCardUtils.findLastUnprotectedMatch(
            source, /<ui_template_updates\b[^>]*>/i, { includeUiTemplateUpdates: true }
        );
        const taggedTail = taggedCandidate ? source.slice(taggedCandidate.index).trimEnd() : '';
        const tagged = taggedTail.match(/^<ui_template_updates\b[^>]*>([\s\S]*?)(?:<\/ui_template_updates>)?$/i);
        if (tagged) {
            const result = [taggedTail, tagged[1]];
            result.index = taggedCandidate.index;
            return result;
        }
        return null;
    };

    const stripUiTemplateUpdateBlock = (text) => {
        const source = String(text || '');
        const match = findUiTemplateUpdateBlock(source);
        return match ? source.slice(0, match.index).trimEnd() : source;
    };

    const extractBalancedJsonCandidate = (text) => {
        const str = String(text || '');
        const startIdx = str.search(/[{[]/);
        if (startIdx === -1) return str.trim();
        const openChar = str[startIdx];
        const closeChar = openChar === '{' ? '}' : ']';
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = startIdx; i < str.length; i++) {
            const ch = str[i];
            if (inString) {
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') { inString = true; continue; }
            if (ch === openChar) depth++;
            else if (ch === closeChar) {
                depth--;
                if (depth === 0) return str.slice(startIdx, i + 1).trim();
            }
        }
        return str.slice(startIdx).trim();
    };

    const parseJsonLenient = (raw) => {
        const direct = String(raw || '').trim();
        try {
            return JSON.parse(direct);
        } catch (firstErr) {
            const fenced = direct.match(/```(?:json)?\s*([\s\S]*?)```/i);
            const candidate = extractBalancedJsonCandidate(fenced ? fenced[1] : direct);
            const cleaned = candidate.replace(/,\s*([}\]])/g, '$1');
            try {
                return JSON.parse(cleaned);
            } catch {
                throw firstErr;
            }
        }
    };

    const parseUiTemplateUpdates = (rawContent, expectedTemplates = []) => {
        const source = String(rawContent || '').trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
        if (!source) return { updates: [] };
        let parsed;
        try {
            parsed = parseJsonLenient(source);
        } catch (error) {
            const parseError = new SyntaxError(`JSON变量块格式错误：${error.message}`);
            parseError.jsonSource = source;
            throw parseError;
        }
        const isUpdateEntry = (item) => Boolean(
            item && typeof item === 'object' && !Array.isArray(item)
            && Object.prototype.hasOwnProperty.call(item, 'variables')
            && (item.id === undefined || typeof item.id === 'string')
        );
        // 兼容 { updates: [...] } 包装格式
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.updates)) {
            if (parsed.updates.every(isUpdateEntry)) {
                return {
                    updates: parsed.updates.map(item => ({
                        id: typeof item.id === 'string' ? item.id.trim() : '',
                        variables: item.variables
                    }))
                };
            }
        }
        // 兼容单模板或多模板返回 [{ id, variables }] 数组格式
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isUpdateEntry)) {
            return {
                updates: parsed.map(item => ({
                    id: typeof item.id === 'string' ? item.id.trim() : '',
                    variables: item.variables
                }))
            };
        }
        // 兼容单模板返回 { id, variables } 对象格式
        if (isUpdateEntry(parsed) && Object.keys(parsed).every(k => k === 'id' || k === 'variables')) {
            return {
                updates: [{
                    id: typeof parsed.id === 'string' ? parsed.id.trim() : '',
                    variables: parsed.variables
                }]
            };
        }
        return { updates: [{ id: '', variables: parsed }] };
    };

    const normalizeUiTemplateUpdateList = (parsed, expectedTemplates = []) => {
        const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
        const isUnsafeKey = key => ['__proto__', 'prototype', 'constructor'].includes(String(key));
        const valueType = value => Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
        const issues = [];
        const updates = isRecord(parsed) && Array.isArray(parsed.updates) ? parsed.updates : [];
        if (!isRecord(parsed) || !Array.isArray(parsed.updates)) issues.push('变量块缺少有效的JSON更新内容');
        if (!issues.length && !updates.length) return updates;
        const templatesById = new Map(expectedTemplates.map(template => [String(template.id), template]));
        const receivedById = new Map();
        updates.forEach((update, index) => {
            const location = '第 ' + (index + 1) + ' 项';
            if (!isRecord(update)) { issues.push(location + '不是有效对象'); return; }
            if (!Object.prototype.hasOwnProperty.call(update, 'variables')) { issues.push(location + '缺少 variables 字段'); return; }
            if (update.variables === null || typeof update.variables !== 'object') { issues.push(location + '的 variables 必须是对象或数组'); return; }
            const unknownFields = Object.keys(update).filter(key => !['id', 'variables'].includes(key));
            if (unknownFields.length) issues.push(location + '包含未定义字段：' + unknownFields.join('、'));
            const explicitId = typeof update.id === 'string' ? update.id.trim() : '';
            const id = explicitId || (expectedTemplates.length === 1 ? String(expectedTemplates[0].id) : '');
            if (!id) { issues.push(expectedTemplates.length > 1 ? location + '缺少模板ID；多模板必须使用JSON数组成员的 id 字段' : location + '缺少有效模板ID'); return; }
            if (!templatesById.has(id)) { issues.push(location + '使用了未知模板ID“' + id + '”'); return; }
            if (!receivedById.has(id)) receivedById.set(id, []);
            receivedById.get(id).push({ variables: update.variables });
        });
        const dynamicSamplesFor = (expected, path, schemaText) => {
            if (!path) return undefined;
            const escaped = String(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const hasIdMarker = String(schemaText || '').includes(path + '.{id}')
                || String(schemaText || '').includes(path + '{id}');
            const allowsNewKey = new RegExp('新增(?:键|\\s*id)[^\\n]*' + escaped, 'i').test(schemaText);
            if (!hasIdMarker && !allowsNewKey) return undefined;
            return expected.flatMap(Object.values);
        };
        const validateValue = (samples, actual, path, schemaText, unknownNames, invalidNames) => {
            const typedSamples = samples.filter(sample => sample !== null && sample !== undefined);
            if (actual === null && samples.includes(null)) return;
            if (typedSamples.length && !typedSamples.some(sample => valueType(sample) === valueType(actual))) {
                invalidNames.push(path || '$root');
                return;
            }
            if (Array.isArray(actual)) {
                // 所有原始成员共同定义合法字段；空数组不推断成员结构，但仍检查危险键。
                const items = typedSamples.filter(Array.isArray).flat();
                actual.forEach((item, index) => validateValue(items, item, (path || '$root') + '[' + index + ']', schemaText, unknownNames, invalidNames));
                return;
            }
            if (isRecord(actual)) {
                const objects = typedSamples.filter(isRecord);
                Object.entries(actual).forEach(([key, value]) => {
                    if (isUnsafeKey(key)) { unknownNames.push(path ? path + '.' + key : key); return; }
                    const childPath = path ? path + '.' + key : key;
                    let childSamples = objects.filter(object => Object.prototype.hasOwnProperty.call(object, key)).map(object => object[key]);
                    if (!childSamples.length && objects.length) {
                        childSamples = dynamicSamplesFor(objects, path, schemaText);
                        if (childSamples === undefined) { unknownNames.push(childPath); return; }
                    }
                    validateValue(childSamples, value, childPath, schemaText, unknownNames, invalidNames);
                });
            }
        };
        receivedById.forEach((received, id) => {
            const template = templatesById.get(id);
            const label = template.name || id;
            if (received.length > 1) issues.push('模板“' + label + '”重复输出了 ' + received.length + ' 次');
            const unknownNames = [];
            const invalidNames = [];
            // 字段定义不随运行状态缩减；旧模板沿用已有的初始状态推断。
            validateValue([inferInitialUiTemplateState(template)], received[0].variables, '', stringifyUiSchema(template.variableSchema), unknownNames, invalidNames);
            if (unknownNames.length) issues.push('模板“' + label + '”输出了未定义变量：' + unknownNames.join('、'));
            if (invalidNames.length) issues.push('模板“' + label + '”变量类型或结构错误：' + invalidNames.join('、'));
        });
        if (issues.length) throw new Error(issues.join('；'));
        return updates;
    };
    const applyUiTemplateUpdateListToTemplate = (template, updates, { model = '', turn = null, source = 'ai' } = {}) => {
        let fieldCount = 0;
        let changed = false;
        updates.forEach(update => {
            if (!template || !update || typeof update !== 'object') return;
            if (update.id && update.id !== template.id) return;
            if (update.variables === null || typeof update.variables !== 'object') return;
            const changes = {};
            const variableEntries = [];
            const collectEntries = (value, path = '') => {
                if (Array.isArray(value) || value === null || typeof value !== 'object') {
                    if (path) variableEntries.push([path, value]);
                    return;
                }
                const entries = Object.entries(value);
                if (!entries.length && path) variableEntries.push([path, value]);
                entries.forEach(([key, child]) => {
                    const childPath = path ? `${path}.${key}` : key;
                    const current = getUiTemplateValue(template.variableState || {}, childPath);
                    if (child && typeof child === 'object' && !Array.isArray(child)
                        && current && typeof current === 'object' && !Array.isArray(current)) collectEntries(child, childPath);
                    else variableEntries.push([childPath, child]);
                });
            };
            if (Array.isArray(update.variables)) variableEntries.push(['$root', update.variables]);
            else collectEntries(update.variables);
            variableEntries.forEach(([key, value]) => {
                const oldValue = key === '$root'
                    ? template.variableState
                    : getUiTemplateValue(template.variableState || {}, key);
                if (JSON.stringify(oldValue) !== JSON.stringify(value)) {
                    template.variableState = setUiTemplateValue(template.variableState || {}, key, value);
                    changes[key] = { from: oldValue, to: value };
                }
            });
            if (Object.keys(changes).length > 0) {
                if (!Array.isArray(template.changeLog)) template.changeLog = [];
                template.changeLog.unshift({
                    id: generateUUID(),
                    time: Date.now(),
                    source,
                    model,
                    turn,
                    changes
                });
                template.changeLog = template.changeLog.slice(0, 50);
                fieldCount += Object.keys(changes).length;
                changed = true;
            }
        });
        return { changed, fieldCount };
    };

    window.RPHubUiTemplateUtils = {
        applyUiTemplateUpdateListToTemplate,
        buildExecutableHtmlDocument,
        cloneUiObject,
        cloneUiValue,
        createExecutableHtmlIframe,
        findUiTemplateUpdateBlock,
        getUiTemplateValue,
        inferInitialUiTemplateState,
        normalizeUiTemplate,
        normalizeUiTemplateUpdateList,
        parseUiTemplateUpdates,
        renderUiTemplateHtml,
        renderUiTemplateString,
        sanitizeUiTemplateImportEntry,
        setUiTemplateValue,
        stringifyUiSchema,
        stripUiTemplateCodeFence,
        stripUiTemplateUpdateBlock
    };
})();
