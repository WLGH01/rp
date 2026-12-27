// RP-Hub TavernHelper (JS-Slash-Runner) Compatibility Runtime Engine
// 完整兼容 SillyTavern JS-Slash-Runner (酒馆助手) 核心 API、脚本沙盒、预设/正则/世界书/变量/消息/事件/生成接口。
// 纯原生 JS 实现，零外部依赖，可在浏览器与 Node 单元测试环境中独立运行。

(function (globalScope) {
    'use strict';

    const TAVERN_EVENTS = Object.freeze({
        APP_READY: 'app_ready',
        EXTRAS_CONNECTED: 'extras_connected',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_SENT: 'message_sent',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_EDITED: 'message_edited',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_FILE_EMBEDDED: 'message_file_embedded',
        MESSAGE_REASONING_EDITED: 'message_reasoning_edited',
        MESSAGE_REASONING_DELETED: 'message_reasoning_deleted',
        IMPERSONATE_READY: 'impersonate_ready',
        CHAT_CHANGED: 'chat_id_changed',
        GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
        GENERATION_STARTED: 'generation_started',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_ENDED: 'generation_ended',
        EXTENSIONS_FIRST_LOAD: 'extensions_first_load',
        EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
        SETTINGS_LOADED: 'settings_loaded',
        SETTINGS_UPDATED: 'settings_updated',
        GROUP_UPDATED: 'group_updated',
        MOVABLE_PANELS_RESET: 'movable_panels_reset',
        SETTINGS_LOADED_BEFORE: 'settings_loaded_before',
        SETTINGS_LOADED_AFTER: 'settings_loaded_after',
        CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
        CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
        OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
        OAI_PRESET_EXPORT_READY: 'oai_preset_export_ready',
        OAI_PRESET_IMPORT_READY: 'oai_preset_import_ready',
        WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
        WORLDINFO_UPDATED: 'worldinfo_updated',
        CHARACTER_EDITED: 'character_edited',
        CHARACTER_PAGE_LOADED: 'character_page_loaded',
        CHARACTER_GROUP_OVERLAY_STATE_CHANGE_BEFORE: 'character_group_overlay_state_change_before',
        CHARACTER_GROUP_OVERLAY_STATE_CHANGE_AFTER: 'character_group_overlay_state_change_after',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        FORCE_SET_BACKGROUND: 'force_set_background',
        CHAT_DELETED: 'chat_deleted',
        CHAT_CREATED: 'chat_created',
        GROUP_CHAT_DELETED: 'group_chat_deleted',
        GROUP_CHAT_CREATED: 'group_chat_created',
        GENERATE_BEFORE_COMBINE_PROMPTS: 'generate_before_combine_prompts',
        GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts',
        GENERATE_AFTER_DATA: 'generate_after_data',
        GROUP_MEMBER_DRAFTED: 'group_member_drafted',
        WORLD_INFO_ACTIVATED: 'world_info_activated',
        TEXT_COMPLETION_SETTINGS_READY: 'text_completion_settings_ready',
        CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
        CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
        CHARACTER_FIRST_MESSAGE_SELECTED: 'character_first_message_selected',
        CHARACTER_DELETED: 'character_deleted',
        CHARACTER_DUPLICATED: 'character_duplicated',
        STREAM_TOKEN_RECEIVED: 'stream_token_received',
        FILE_ATTACHMENT_DELETED: 'file_attachment_deleted',
        WORLDINFO_FORCE_ACTIVATE: 'worldinfo_force_activate',
        OPEN_CHARACTER_LIBRARY: 'open_character_library',
        ONLINE_STATUS_CHANGED: 'online_status_changed',
        IMAGE_SWIPED: 'image_swiped',
        CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
        TOOL_CALLS_PERFORMED: 'tool_calls_performed',
        TOOL_CALLS_RENDERED: 'tool_calls_rendered',
        PRESET_CHANGED: 'oai_preset_changed_after',
        VARIABLE_UPDATED: 'tavern_helper_variable_updated',
        VARIABLE_INITIALIZED: 'tavern_helper_variable_initialized'
    });

    const IFRAME_EVENTS = Object.freeze({
        MESSAGE_IFRAME_RENDER_STARTED: 'message_iframe_render_started',
        MESSAGE_IFRAME_RENDER_ENDED: 'message_iframe_render_ended',
        GENERATION_STARTED: 'js_generation_started',
        STREAM_TOKEN_RECEIVED_FULLY: 'js_stream_token_received_fully',
        STREAM_TOKEN_RECEIVED_INCREMENTALLY: 'js_stream_token_received_incrementally',
        GENERATION_ENDED: 'js_generation_ended',
        SCRIPT_IFRAME_RENDER_STARTED: 'script_iframe_render_started',
        SCRIPT_IFRAME_RENDER_ENDED: 'script_iframe_render_ended'
    });

    const DEFAULT_TAVERN_HELPER_CONFIG = Object.freeze({
        enabled: true,
        allowGlobalScripts: true,
        allowPresetScripts: true,
        allowCharacterScripts: true,
        injectMessageIframeApi: true,
        showChatPresetCard: true,
        scripts: [],
        variables: {},
        chatVariables: {},
        extensionSettings: {}
    });

    const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

    const deepClone = (value, fallback = null) => {
        if (value === undefined) return fallback;
        if (value === null || typeof value !== 'object') return value;
        try {
            return JSON.parse(JSON.stringify(value));
        } catch (_) {
            return fallback;
        }
    };

    const deepMerge = (target, source) => {
        if (!isPlainObject(target) || !isPlainObject(source)) return deepClone(source);
        const out = { ...target };
        for (const [k, v] of Object.entries(source)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            if (isPlainObject(v) && isPlainObject(out[k])) {
                out[k] = deepMerge(out[k], v);
            } else {
                out[k] = deepClone(v);
            }
        }
        return out;
    };

    const deleteByPath = (obj, rawPath) => {
        if (!isPlainObject(obj)) return false;
        const path = String(rawPath || '').trim();
        if (!path) return false;
        if (Object.prototype.hasOwnProperty.call(obj, path)) {
            delete obj[path];
            return true;
        }
        const parts = path.split('.').filter(Boolean);
        if (!parts.length) return false;
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const key = parts[i];
            if (!isPlainObject(cur[key])) return false;
            cur = cur[key];
        }
        const last = parts[parts.length - 1];
        if (Object.prototype.hasOwnProperty.call(cur, last)) {
            delete cur[last];
            return true;
        }
        return false;
    };

    const parseRegexFromString = (input) => {
        if (input instanceof RegExp) return input;
        const raw = String(input || '');
        if (!raw) return null;
        try {
            if (raw.startsWith('/') && raw.lastIndexOf('/') > 0) {
                const lastSlash = raw.lastIndexOf('/');
                const flags = raw.slice(lastSlash + 1);
                if (/^[gimsuydv]*$/.test(flags)) {
                    return new RegExp(raw.slice(1, lastSlash), flags);
                }
            }
            return new RegExp(raw, 'g');
        } catch (_) {
            return null;
        }
    };

    const normalizeScriptNode = (node = {}, index = 0) => {
        const src = isPlainObject(node) ? node : {};
        const type = src.type === 'folder' ? 'folder' : 'script';
        const id = String(src.id || '').trim() || `th-${type}-${index + 1}-${Math.random().toString(16).slice(2, 8)}`;
        const name = String(src.name || '').trim() || (type === 'folder' ? `分组 ${index + 1}` : `脚本 ${index + 1}`);
        if (type === 'folder') {
            return {
                type: 'folder',
                id,
                name,
                icon: String(src.icon || ''),
                color: String(src.color || ''),
                scripts: Array.isArray(src.scripts)
                    ? src.scripts.filter(isPlainObject).map((child, idx) => normalizeScriptNode(child, idx))
                    : []
            };
        }
        const rawBtn = isPlainObject(src.button) ? src.button : {};
        const buttons = Array.isArray(rawBtn.buttons)
            ? rawBtn.buttons
                .filter(b => isPlainObject(b) && String(b.name || '').trim())
                .map(b => ({ name: String(b.name).trim(), visible: b.visible !== false }))
            : [];
        return {
            type: 'script',
            id,
            name,
            enabled: src.enabled !== false,
            info: String(src.info || ''),
            content: String(src.content || ''),
            button: {
                enabled: rawBtn.enabled === true || (buttons.length > 0 && rawBtn.enabled !== false),
                buttons
            },
            data: isPlainObject(src.data) ? deepClone(src.data, {}) : {}
        };
    };

    const normalizeTavernHelperConfig = (raw) => {
        const src = isPlainObject(raw) ? raw : {};
        return {
            enabled: src.enabled !== false,
            allowGlobalScripts: src.allowGlobalScripts !== false,
            allowPresetScripts: src.allowPresetScripts !== false,
            allowCharacterScripts: src.allowCharacterScripts !== false,
            injectMessageIframeApi: src.injectMessageIframeApi !== false,
            showChatPresetCard: src.showChatPresetCard !== false,
            scripts: Array.isArray(src.scripts)
                ? src.scripts.filter(isPlainObject).map((s, i) => normalizeScriptNode(s, i))
                : [],
            variables: isPlainObject(src.variables) ? deepClone(src.variables, {}) : {},
            chatVariables: isPlainObject(src.chatVariables) ? deepClone(src.chatVariables, {}) : {},
            extensionSettings: isPlainObject(src.extensionSettings) ? deepClone(src.extensionSettings, {}) : {}
        };
    };

    const flattenScriptTree = (nodes = [], out = [], folderPath = []) => {
        if (!Array.isArray(nodes)) return out;
        for (const node of nodes) {
            if (!isPlainObject(node)) continue;
            if (node.type === 'folder' && Array.isArray(node.scripts)) {
                flattenScriptTree(node.scripts, out, [...folderPath, node.name || '']);
            } else {
                out.push({ script: node, folderPath });
            }
        }
        return out;
    };

    const findScriptInTree = (nodes = [], scriptId) => {
        if (!Array.isArray(nodes) || !scriptId) return null;
        for (const node of nodes) {
            if (!isPlainObject(node)) continue;
            if (node.id === scriptId) return node;
            if (node.type === 'folder' && Array.isArray(node.scripts)) {
                const hit = findScriptInTree(node.scripts, scriptId);
                if (hit) return hit;
            }
        }
        return null;
    };

    // 转换 RP-HUB 正则 ↔ TavernRegex / SillyTavern Regex
    const formatFindRegexString = (script) => {
        const raw = String(script?.regex || script?.findRegex || script?.find_regex || '');
        if (!raw) return '';
        if (raw.startsWith('/') && raw.lastIndexOf('/') > 0) return raw;
        const flags = String(script?.flags || script?.regexFlags || 'g');
        return `/${raw}/${flags}`;
    };

    const toSillyTavernRegex = (script = {}) => {
        const enabled = script.enabled !== undefined ? Boolean(script.enabled) : !script.disabled;
        return {
            id: String(script.id || `${script.name || 'regex'}::${script.regex || ''}`),
            scriptName: String(script.name || script.scriptName || script.script_name || 'Regex Script'),
            findRegex: formatFindRegexString(script),
            replaceString: String(script.replacement !== undefined ? script.replacement : (script.replaceString ?? script.replace_string ?? '')),
            trimStrings: Array.isArray(script.trimStrings) ? script.trimStrings.slice() : (Array.isArray(script.trim_strings) ? script.trim_strings.slice() : []),
            placement: Array.isArray(script.placement) ? script.placement.slice() : [1, 2],
            disabled: !enabled,
            markdownOnly: Boolean(script.markdownOnly),
            promptOnly: Boolean(script.promptOnly),
            runOnEdit: Boolean(script.runOnEdit),
            substituteRegex: Number.isFinite(Number(script.substituteRegex)) ? Number(script.substituteRegex) : 0,
            minDepth: script.minDepth === null || script.minDepth === undefined || script.minDepth === '' ? null : Number(script.minDepth),
            maxDepth: script.maxDepth === null || script.maxDepth === undefined || script.maxDepth === '' ? null : Number(script.maxDepth)
        };
    };

    const toTavernRegex = (script = {}, scopeOverride = null) => {
        const st = toSillyTavernRegex(script);
        const placement = st.placement || [1, 2];
        const scope = scopeOverride
            || (script.category === 'preset' || script.source === 'preset' || script.presetSetId ? 'preset'
                : (script.scope === 'global' ? 'global' : 'character'));
        return {
            id: st.id,
            script_name: st.scriptName,
            scriptName: st.scriptName,
            enabled: !st.disabled,
            disabled: st.disabled,
            run_on_edit: st.runOnEdit,
            scope,
            find_regex: st.findRegex,
            findRegex: st.findRegex,
            replace_string: st.replaceString,
            replaceString: st.replaceString,
            trim_strings: st.trimStrings,
            trimStrings: st.trimStrings,
            source: {
                user_input: placement.includes(1),
                ai_output: placement.includes(2),
                slash_command: placement.includes(3),
                world_info: placement.includes(5),
                reasoning: placement.includes(6)
            },
            destination: {
                display: st.markdownOnly || !st.promptOnly,
                prompt: st.promptOnly
            },
            min_depth: st.minDepth,
            max_depth: st.maxDepth,
            minDepth: st.minDepth,
            maxDepth: st.maxDepth,
            substituteRegex: st.substituteRegex,
            placement: placement.slice(),
            markdownOnly: st.markdownOnly,
            promptOnly: st.promptOnly
        };
    };

    const fromTavernRegexToRpHub = (item = {}, existing = {}, extra = {}) => {
        const src = isPlainObject(item) ? item : {};
        const prev = isPlainObject(existing) ? existing : {};
        let enabled = prev.enabled !== false;
        if (typeof src.enabled === 'boolean') enabled = src.enabled;
        else if (typeof src.disabled === 'boolean') enabled = !src.disabled;

        let regex = src.regex ?? src.findRegex ?? src.find_regex ?? prev.regex ?? '';
        let flags = src.flags ?? src.regexFlags ?? prev.flags ?? 'g';
        regex = String(regex || '');
        if (regex.startsWith('/') && regex.lastIndexOf('/') > 0) {
            const lastSlash = regex.lastIndexOf('/');
            const potentialFlags = regex.slice(lastSlash + 1);
            if (/^[gimsuy]*$/.test(potentialFlags)) {
                flags = potentialFlags;
                regex = regex.slice(1, lastSlash);
            }
        }

        let placement = Array.isArray(src.placement) ? src.placement.slice() : null;
        if (!placement && isPlainObject(src.source)) {
            placement = [];
            if (src.source.user_input) placement.push(1);
            if (src.source.ai_output) placement.push(2);
            if (src.source.slash_command) placement.push(3);
            if (src.source.world_info) placement.push(5);
            if (src.source.reasoning) placement.push(6);
            if (!placement.length) placement = [1, 2];
        }
        if (!placement) placement = Array.isArray(prev.placement) ? prev.placement.slice() : [1, 2];

        let markdownOnly = prev.markdownOnly ?? false;
        let promptOnly = prev.promptOnly ?? false;
        if (isPlainObject(src.destination)) {
            markdownOnly = Boolean(src.destination.display);
            promptOnly = Boolean(src.destination.prompt);
        } else {
            if (src.markdownOnly !== undefined) markdownOnly = Boolean(src.markdownOnly);
            if (src.promptOnly !== undefined) promptOnly = Boolean(src.promptOnly);
        }

        const rawMin = src.min_depth !== undefined ? src.min_depth : (src.minDepth !== undefined ? src.minDepth : prev.minDepth);
        const rawMax = src.max_depth !== undefined ? src.max_depth : (src.maxDepth !== undefined ? src.maxDepth : prev.maxDepth);
        const parseDepth = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));

        return {
            ...prev,
            id: String(src.id || prev.id || `rx-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`),
            name: String(src.script_name || src.scriptName || src.name || prev.name || 'Regex Script'),
            regex,
            flags: String(flags || 'g'),
            replacement: String(src.replace_string !== undefined ? src.replace_string : (src.replaceString !== undefined ? src.replaceString : (src.replacement !== undefined ? src.replacement : (prev.replacement || '')))),
            trimStrings: Array.isArray(src.trim_strings) ? src.trim_strings.slice() : (Array.isArray(src.trimStrings) ? src.trimStrings.slice() : (Array.isArray(prev.trimStrings) ? prev.trimStrings.slice() : [])),
            placement,
            enabled,
            markdownOnly,
            promptOnly,
            runOnEdit: src.run_on_edit !== undefined ? Boolean(src.run_on_edit) : (src.runOnEdit !== undefined ? Boolean(src.runOnEdit) : Boolean(prev.runOnEdit)),
            substituteRegex: Number.isFinite(Number(src.substituteRegex)) ? Number(src.substituteRegex) : (Number.isFinite(Number(prev.substituteRegex)) ? Number(prev.substituteRegex) : 0),
            minDepth: parseDepth(rawMin),
            maxDepth: parseDepth(rawMax),
            ...extra
        };
    };

    const parseRangeIndices = (range, totalLength) => {
        const len = Math.max(0, Number(totalLength) || 0);
        if (len === 0) return [];
        const lastId = len - 1;
        const replaceLastIdMacro = (s) => String(s ?? '').trim().replace(/\{\{(?:last_message_id|lastMessageId)\}\}/gi, String(lastId));
        const resolveNum = (raw) => {
            const s = replaceLastIdMacro(raw);
            const n = Number(s);
            if (!Number.isFinite(n)) return null;
            return n < 0 ? Math.max(0, len + n) : Math.min(lastId, Math.max(0, Math.trunc(n)));
        };
        if (typeof range === 'number') {
            const idx = resolveNum(range);
            return idx === null ? [] : [idx];
        }
        const text = replaceLastIdMacro(range ?? `0-${lastId}`);
        if (!text) return [];
        const dashMatch = text.match(/^(-?\d+)\s*-\s*(-?\d+)$/);
        if (dashMatch) {
            const start = resolveNum(dashMatch[1]);
            const end = resolveNum(dashMatch[2]);
            if (start === null || end === null) return [];
            const lo = Math.min(start, end);
            const hi = Math.max(start, end);
            const out = [];
            for (let i = lo; i <= hi; i += 1) out.push(i);
            return out;
        }
        const single = resolveNum(text);
        return single === null ? [] : [single];
    };

    // --- Runtime Factory ---
    const createRuntime = (bridge = {}) => {
        const listenersByEvent = new Map(); // eventName -> Array<{ fn, once, ownerId }>
        const activeScriptFrames = new Map(); // scriptKey -> { iframe, script, scope, status, error, startedAt, buttons }
        const scriptStatuses = new Map(); // scriptKey -> { id, name, scope, enabled, status, error, startedAt }
        const runtimeLogs = [];
        const MAX_LOGS = 200;
        const cacheVariables = Object.create(null);
        const activeGenerations = new Map(); // genId -> AbortController
        let stateNotifyTimer = null;
        let runtimeHostEl = null;

        const safeCall = (fn, fallback = undefined) => {
            try { return typeof fn === 'function' ? fn() : fallback; }
            catch (_) { return fallback; }
        };

        const pushLog = (level, source, message) => {
            runtimeLogs.push({
                id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
                time: new Date().toLocaleTimeString(),
                level: String(level || 'info'),
                source: String(source || 'TavernHelper'),
                message: String(message || '')
            });
            if (runtimeLogs.length > MAX_LOGS) runtimeLogs.splice(0, runtimeLogs.length - MAX_LOGS);
            scheduleNotify();
        };

        const getConfig = () => {
            const settings = safeCall(bridge.getSettings, {}) || {};
            if (!isPlainObject(settings.tavernHelper)) {
                settings.tavernHelper = normalizeTavernHelperConfig({});
            }
            return settings.tavernHelper;
        };

        const saveDebounced = () => {
            safeCall(bridge.saveData);
        };
        const saveChatDebounced = () => safeCall(bridge.saveChat || bridge.saveData);
        const saveScriptDebounced = scope => safeCall((scope === 'character' && bridge.saveCharacter) || bridge.saveData);

        // --- Event System ---
        const getButtonEvent = (buttonName) => `button_event_${String(buttonName || '')}`;

        const removeListenerEntry = (eventName, fn) => {
            const list = listenersByEvent.get(eventName);
            if (!list) return;
            const idx = list.findIndex(item => item.fn === fn);
            if (idx !== -1) list.splice(idx, 1);
            if (!list.length) listenersByEvent.delete(eventName);
        };

        const addListener = (eventName, fn, options = {}) => {
            if (!eventName || typeof fn !== 'function') return { stop: () => {} };
            const name = String(eventName);
            if (!listenersByEvent.has(name)) listenersByEvent.set(name, []);
            const list = listenersByEvent.get(name);
            const entry = {
                fn,
                once: Boolean(options.once),
                ownerId: options.ownerId || null
            };
            if (options.first) list.unshift(entry);
            else list.push(entry);
            const stop = () => removeListenerEntry(name, fn);
            return { stop };
        };

        const eventOn = (eventName, fn, ownerId = null) => addListener(eventName, fn, { once: false, ownerId });
        const eventOnce = (eventName, fn, ownerId = null) => addListener(eventName, fn, { once: true, ownerId });
        const eventMakeFirst = (eventName, fn, ownerId = null) => addListener(eventName, fn, { first: true, ownerId });
        const eventMakeLast = (eventName, fn, ownerId = null) => addListener(eventName, fn, { first: false, ownerId });
        const eventOnButton = (buttonName, fn, ownerId = null) => eventOn(getButtonEvent(buttonName), fn, ownerId);

        const eventRemoveListener = (eventName, fn) => removeListenerEntry(String(eventName || ''), fn);
        const eventClearEvent = (eventName) => { listenersByEvent.delete(String(eventName || '')); };
        const eventClearListener = (fn) => {
            for (const [ev, list] of listenersByEvent.entries()) {
                for (let i = list.length - 1; i >= 0; i -= 1) {
                    if (list[i].fn === fn) list.splice(i, 1);
                }
                if (!list.length) listenersByEvent.delete(ev);
            }
        };
        const eventClearOwner = (ownerId) => {
            if (!ownerId) return;
            for (const [ev, list] of listenersByEvent.entries()) {
                for (let i = list.length - 1; i >= 0; i -= 1) {
                    if (list[i].ownerId === ownerId) list.splice(i, 1);
                }
                if (!list.length) listenersByEvent.delete(ev);
            }
        };
        const eventClearAll = () => { listenersByEvent.clear(); };

        const eventEmit = (eventName, ...args) => {
            const name = String(eventName || '');
            const list = listenersByEvent.get(name);
            if (!list || !list.length) return;
            const snapshot = list.slice();
            for (const entry of snapshot) {
                if (entry.once) removeListenerEntry(name, entry.fn);
                try {
                    entry.fn(...args);
                } catch (err) {
                    pushLog('error', `Event:${name}`, err?.message || String(err));
                }
            }
        };

        const eventEmitAndWait = async (eventName, ...args) => {
            const name = String(eventName || '');
            const list = listenersByEvent.get(name);
            if (!list || !list.length) return;
            const snapshot = list.slice();
            for (const entry of snapshot) {
                if (entry.once) removeListenerEntry(name, entry.fn);
                try {
                    await entry.fn(...args);
                } catch (err) {
                    pushLog('error', `Event:${name}`, err?.message || String(err));
                }
            }
        };

        const eventSource = {
            on: (ev, fn) => eventOn(ev, fn),
            once: (ev, fn) => eventOnce(ev, fn),
            makeFirst: (ev, fn) => eventMakeFirst(ev, fn),
            makeLast: (ev, fn) => eventMakeLast(ev, fn),
            removeListener: (ev, fn) => eventRemoveListener(ev, fn),
            off: (ev, fn) => eventRemoveListener(ev, fn),
            emit: (ev, ...args) => eventEmit(ev, ...args),
            emitAndWait: (ev, ...args) => eventEmitAndWait(ev, ...args)
        };

        // --- Toastr Bridge ---
        const notifyToast = (level, message, title) => {
            const text = title ? `${title}: ${message}` : String(message || '');
            if (typeof bridge.showToast === 'function') {
                bridge.showToast(text, level === 'warning' ? 'warning' : (level === 'error' ? 'error' : (level === 'success' ? 'success' : 'info')));
            }
        };
        const toastr = {
            info: (msg, title) => notifyToast('info', msg, title),
            success: (msg, title) => notifyToast('success', msg, title),
            warning: (msg, title) => notifyToast('warning', msg, title),
            error: (msg, title) => notifyToast('error', msg, title),
            clear: () => {},
            remove: () => {}
        };

        // --- Preset Helpers ---
        const promptOrderFor = preset => globalScope.RPHubChatPresets?.resolveSillyTavernPromptOrder?.(preset)
            ?? preset?.prompt_order?.[0]?.order ?? [];
        const promptPriority = value => Number.isFinite(Number(value ?? NaN)) ? Number(value) : 100;
        const resolvePresetSet = (presetName = 'in_use') => {
            const sets = safeCall(bridge.getPresetSets, []) || [];
            if (!presetName || presetName === 'in_use') {
                return safeCall(bridge.getActivePresetSet, null) || sets[0] || null;
            }
            return sets.find(s => s && (s.name === presetName || s.id === presetName)) || null;
        };

        const buildStPresetFromSet = (set) => {
            if (!set) return null;
            const stMeta = isPlainObject(set.stMeta) ? set.stMeta : {};
            const livePrompts = Array.isArray(set.prompts) ? set.prompts : [];
            const extraPrompts = Array.isArray(stMeta.extraPrompts) ? stMeta.extraPrompts : [];

            const byId = new Map();
            const allPrompts = [];
            const addedLocally = new Set();
            const addPromptRow = (raw, isMarkerOrEmpty = false) => {
                if (!isPlainObject(raw)) return;
                const id = String(raw.identifier || raw.id || `p-${allPrompts.length}`);
                if (!raw.identifier && !raw.id) addedLocally.add(id);
                if (byId.has(id)) return;
                const row = {
                    id,
                    identifier: id,
                    name: String(raw.name || ''),
                    enabled: raw.enabled !== false,
                    role: ['system', 'user', 'assistant'].includes(raw.role) ? raw.role : 'system',
                    content: String(raw.content || ''),
                    system_prompt: Boolean(raw.system_prompt),
                    marker: Boolean(raw.marker),
                    forbid_overrides: Boolean(raw.forbid_overrides),
                    injection_position: Number(raw.injection_position) || 0,
                    injection_depth: Number(raw.injection_depth ?? 4) || 0,
                    injection_order: promptPriority(raw.injection_order),
                    injection_trigger: Array.isArray(raw.injection_trigger) ? raw.injection_trigger.slice() : [],
                    position: Number(raw.injection_position) === 1
                        ? { type: 'in_chat', depth: Number(raw.injection_depth ?? 4) || 0, order: promptPriority(raw.injection_order) }
                        : { type: 'relative' },
                    _isExtra: isMarkerOrEmpty
                };
                byId.set(id, row);
                allPrompts.push(row);
            };

            livePrompts.forEach(p => addPromptRow(p, false));
            extraPrompts.forEach(p => addPromptRow(p, true));

            // 按 stMeta.prompt_order 排列，保留完整酒馆顺序
            let orderedPrompts = [];
            let orderItems = [];
            const bestOrder = promptOrderFor(stMeta);
            const usedIds = new Set();
            for (const item of bestOrder) {
                const id = String(item?.identifier || '');
                const row = byId.get(id);
                if (!row || usedIds.has(id)) continue;
                usedIds.add(id);
                orderedPrompts.push(row);
                orderItems.push({ identifier: id, enabled: row.enabled === true });
            }
            for (const row of allPrompts) {
                if (usedIds.has(row.identifier)) continue;
                usedIds.add(row.identifier);
                orderedPrompts.push(row);
                // 未排入当前顺序的酒馆条目继续可编辑，脚本读写预设时不要自动启用它们。
                if (!bestOrder.length || addedLocally.has(row.identifier)) {
                    orderItems.push({ identifier: row.identifier, enabled: row.enabled === true });
                }
            }

            const params = isPlainObject(set.params) ? set.params : {};
            const globalSettings = safeCall(bridge.getSettings, {}) || {};
            const stRegexes = (Array.isArray(set.regexScripts) ? set.regexScripts : []).map(toSillyTavernRegex);
            const thBundle = isPlainObject(set.tavernHelper) ? deepClone(set.tavernHelper, { scripts: [], variables: {} }) : { scripts: [], variables: {} };
            const baseExt = isPlainObject(stMeta.extensions) ? deepClone(stMeta.extensions, {}) : {};
            const extensions = {
                ...baseExt,
                regex_scripts: stRegexes,
                tavern_helper: thBundle
            };
            if (isPlainObject(extensions.SPreset)) {
                extensions.SPreset = {
                    ...extensions.SPreset,
                    RegexBinding: {
                        ...(isPlainObject(extensions.SPreset.RegexBinding) ? extensions.SPreset.RegexBinding : {}),
                        regexes: deepClone(stRegexes, [])
                    }
                };
            }

            const cleanPrompts = orderedPrompts.map(({ _isExtra, ...rest }) => rest);
            return {
                name: set.name,
                temperature: params.temperature ?? globalSettings.temperature ?? 1,
                top_p: params.topP ?? 1,
                frequency_penalty: params.frequencyPenalty ?? 0,
                presence_penalty: params.presencePenalty ?? 0,
                openai_max_tokens: params.maxTokens ?? 65536,
                reasoning_effort: params.reasoningEffort || 'auto',
                stream_openai: globalSettings.stream !== false,
                settings: {
                    temperature: params.temperature ?? globalSettings.temperature ?? 1,
                    top_p: params.topP ?? 1,
                    frequency_penalty: params.frequencyPenalty ?? 0,
                    presence_penalty: params.presencePenalty ?? 0,
                    max_tokens: params.maxTokens ?? 65536,
                    reasoning_effort: params.reasoningEffort || 'auto',
                    should_stream: globalSettings.stream !== false
                },
                prompts: cleanPrompts,
                prompts_unused: [],
                prompt_order: [{ character_id: 100001, order: orderItems }],
                extensions
            };
        };

        const applyStPresetToSet = (set, nextPreset, options = {}) => {
            if (!set || !isPlainObject(nextPreset)) return false;
            const nextPrompts = [];
            const nextExtra = [];
            const orderEnabledMap = new Map();
            const bestOrder = promptOrderFor(nextPreset);
            bestOrder.forEach(o => {
                if (o && o.identifier) orderEnabledMap.set(String(o.identifier), o.enabled === true);
            });

            const existingById = new Map();
            (Array.isArray(set.prompts) ? set.prompts : []).forEach(p => {
                if (p?.identifier) existingById.set(String(p.identifier), p);
            });

            const sourcePrompts = Array.isArray(nextPreset.prompts) ? nextPreset.prompts : [];
            for (const row of sourcePrompts) {
                if (!isPlainObject(row)) continue;
                const id = String(row.identifier ?? row.id ?? '').trim();
                const enabled = orderEnabledMap.has(id) ? orderEnabledMap.get(id) : (row.enabled !== false);
                if (row.marker || !String(row.content || '').trim()) {
                    nextExtra.push({ ...deepClone(row, {}), identifier: id || row.identifier, enabled });
                    continue;
                }
                const prev = id ? existingById.get(id) : null;
                const posType = row.position?.type;
                const injPos = posType === 'in_chat' ? 1 : (posType === 'relative' ? 0 : (Number(row.injection_position) || 0));
                const injDepth = posType === 'in_chat' ? (Number(row.position?.depth) || 0) : (Number(row.injection_depth ?? prev?.injection_depth ?? 4) || 0);
                const injOrder = promptPriority(posType === 'in_chat' ? row.position?.order : row.injection_order ?? prev?.injection_order);
                nextPrompts.push({
                    ...(prev || {}),
                    identifier: id || prev?.identifier,
                    name: String(row.name || prev?.name || '未命名条目'),
                    content: String(row.content || ''),
                    enabled,
                    role: ['system', 'user', 'assistant'].includes(row.role) ? row.role : (prev?.role || 'system'),
                    injection_position: injPos,
                    injection_depth: injDepth,
                    injection_order: injOrder,
                    ...(Array.isArray(row.injection_trigger) ? { injection_trigger: row.injection_trigger.slice() } : {}),
                    ...(row.system_prompt !== undefined ? { system_prompt: Boolean(row.system_prompt) } : {}),
                    ...(row.forbid_overrides !== undefined ? { forbid_overrides: Boolean(row.forbid_overrides) } : {}),
                    ...(prev?.group ? { group: prev.group } : {})
                });
            }

            if (Array.isArray(nextPreset.prompts)) {
                set.prompts = nextPrompts;
            }

            // 同步采样参数
            const s = isPlainObject(nextPreset.settings) ? nextPreset.settings : nextPreset;
            if (isPlainObject(s)) {
                const nextParams = { ...(isPlainObject(set.params) ? set.params : {}) };
                if (s.temperature !== undefined && Number.isFinite(Number(s.temperature))) nextParams.temperature = Number(s.temperature);
                if (s.top_p !== undefined && Number.isFinite(Number(s.top_p))) nextParams.topP = Number(s.top_p);
                if (s.frequency_penalty !== undefined && Number.isFinite(Number(s.frequency_penalty))) nextParams.frequencyPenalty = Number(s.frequency_penalty);
                if (s.presence_penalty !== undefined && Number.isFinite(Number(s.presence_penalty))) nextParams.presencePenalty = Number(s.presence_penalty);
                const rawMax = s.max_tokens ?? s.openai_max_tokens;
                if (rawMax !== undefined) {
                    const num = Number(rawMax);
                    nextParams.maxTokens = Number.isFinite(num) && num > 0 && num < 32000 ? Math.round(num) : null;
                }
                if (s.reasoning_effort !== undefined) {
                    const eff = String(s.reasoning_effort || '').trim().toLowerCase();
                    nextParams.reasoningEffort = eff === 'auto' ? '' : eff;
                }
                set.params = nextParams;
                if (s.should_stream !== undefined || s.stream_openai !== undefined) {
                    const globalSettings = safeCall(bridge.getSettings, null);
                    if (globalSettings) globalSettings.stream = Boolean(s.should_stream ?? s.stream_openai);
                }
            }

            // 同步 stMeta
            if (!isPlainObject(set.stMeta)) set.stMeta = {};
            if (Array.isArray(nextPreset.prompt_order)) set.stMeta.prompt_order = deepClone(nextPreset.prompt_order, []);
            if (nextExtra.length) set.stMeta.extraPrompts = nextExtra;

            // 同步 extensions.regex_scripts
            const ext = isPlainObject(nextPreset.extensions) ? nextPreset.extensions : null;
            let regexChanged = false;
            if (ext && Array.isArray(ext.regex_scripts)) {
                const prevById = new Map((Array.isArray(set.regexScripts) ? set.regexScripts : []).map(r => [String(r.id || r.name), r]));
                set.regexScripts = ext.regex_scripts.filter(isPlainObject).map(r => {
                    const prev = prevById.get(String(r.id || '')) || prevById.get(String(r.scriptName || r.name || '')) || {};
                    return fromTavernRegexToRpHub(r, prev, {
                        scope: 'global',
                        category: 'preset',
                        source: 'preset',
                        presetSetId: set.id
                    });
                });
                regexChanged = true;
            }

            // 同步 extensions.tavern_helper
            let scriptsChanged = false;
            if (ext && isPlainObject(ext.tavern_helper)) {
                if (!isPlainObject(set.tavernHelper)) set.tavernHelper = { scripts: [], variables: {} };
                if (Array.isArray(ext.tavern_helper.scripts)) {
                    set.tavernHelper.scripts = ext.tavern_helper.scripts.filter(isPlainObject).map((sc, i) => normalizeScriptNode(sc, i));
                    scriptsChanged = true;
                }
                if (isPlainObject(ext.tavern_helper.variables)) {
                    set.tavernHelper.variables = deepClone(ext.tavern_helper.variables, {});
                }
            }

            // 保留其他扩展（SPreset / baibaiToolkit）
            if (ext) {
                const kept = { ...(isPlainObject(set.stMeta.extensions) ? set.stMeta.extensions : {}) };
                for (const [k, v] of Object.entries(ext)) {
                    if (k === 'regex_scripts' || k === 'tavern_helper') continue;
                    kept[k] = deepClone(v);
                }
                set.stMeta.extensions = kept;
            }

            const activeSet = safeCall(bridge.getActivePresetSet, null);
            if (activeSet && activeSet.id === set.id) {
                safeCall(() => bridge.syncLiveFromActivePreset?.({ forceRegexSync: regexChanged, skipScriptSync: options.skipScriptSync }));
                if (regexChanged) safeCall(() => bridge.refreshMessages?.());
                if (scriptsChanged && !options.skipScriptSync) syncRunningScripts();
            }
            saveDebounced();
            eventEmit(TAVERN_EVENTS.OAI_PRESET_CHANGED_AFTER, set.name);
            eventEmit(TAVERN_EVENTS.SETTINGS_UPDATED);
            scheduleNotify();
            return true;
        };

        const getPreset = (presetName = 'in_use') => {
            const set = resolvePresetSet(presetName);
            return buildStPresetFromSet(set);
        };

        const getPresetNames = () => (safeCall(bridge.getPresetSets, []) || []).map(s => s?.name).filter(Boolean);
        const getLoadedPresetName = () => safeCall(bridge.getActivePresetSet, null)?.name || '';

        const replacePreset = async (presetName = 'in_use', nextPreset = null, options = {}) => {
            const set = resolvePresetSet(presetName);
            if (!set) throw new Error(`Preset "${presetName}" not found`);
            return applyStPresetToSet(set, nextPreset, options);
        };

        const setPreset = async (presetName = 'in_use', partial = {}, options = {}) => {
            const current = getPreset(presetName);
            if (!current) throw new Error(`Preset "${presetName}" not found`);
            const merged = {
                ...current,
                ...partial,
                settings: isPlainObject(partial?.settings) ? { ...current.settings, ...partial.settings } : current.settings,
                prompts: Array.isArray(partial?.prompts) ? partial.prompts : current.prompts,
                extensions: isPlainObject(partial?.extensions) ? { ...current.extensions, ...partial.extensions } : current.extensions
            };
            return replacePreset(presetName, merged, options);
        };

        const updatePresetWith = async (presetName = 'in_use', updater = null, options = {}) => {
            const current = getPreset(presetName);
            if (!current) throw new Error(`Preset "${presetName}" not found`);
            if (typeof updater !== 'function') return current;
            const updated = await updater(current);
            const finalPreset = isPlainObject(updated) ? updated : current;
            await replacePreset(presetName, finalPreset, options);
            return getPreset(presetName);
        };

        const loadPreset = async (presetName) => {
            const set = resolvePresetSet(presetName);
            if (!set) return false;
            safeCall(() => bridge.setActivePresetSetById?.(set.id));
            return true;
        };

        const isPresetNormalPrompt = (prompt) => Boolean(prompt && !prompt.marker && !prompt.system_prompt);

        // --- Regex API ---
        const getTavernRegexes = (option = {}) => {
            const opt = isPlainObject(option) ? option : {};
            const scope = opt.type === 'preset' ? 'preset' : String(opt.scope || 'all');
            const enableState = String(opt.enable_state || 'all');
            const out = [];

            const activeSet = resolvePresetSet(opt.type === 'preset' ? (opt.name || 'in_use') : 'in_use');
            const presetList = Array.isArray(activeSet?.regexScripts) ? activeSet.regexScripts : [];
            const globalList = (safeCall(bridge.getGlobalRegexScripts, []) || []).filter(r => r && !r.presetSetId);
            const charList = safeCall(bridge.getCharacterRegexScripts, []) || [];

            if (scope === 'all' || scope === 'global') {
                globalList.forEach(r => out.push(toTavernRegex(r, 'global')));
            }
            if (scope === 'all' || scope === 'preset') {
                presetList.forEach(r => out.push(toTavernRegex(r, 'preset')));
            }
            if (scope === 'all' || scope === 'character') {
                charList.forEach(r => out.push(toTavernRegex(r, 'character')));
            }

            if (enableState === 'enabled') return out.filter(r => r.enabled);
            if (enableState === 'disabled') return out.filter(r => !r.enabled);
            return out;
        };

        const replaceTavernRegexes = async (regexes = [], option = {}) => {
            const opt = isPlainObject(option) ? option : {};
            const scope = opt.type === 'preset' ? 'preset' : String(opt.scope || 'all');
            const list = Array.isArray(regexes) ? regexes : [];

            if (scope === 'preset') {
                const targetSet = resolvePresetSet(opt.name || 'in_use');
                if (!targetSet) return [];
                const prevById = new Map((targetSet.regexScripts || []).map(r => [String(r.id || r.name), r]));
                targetSet.regexScripts = list.map(r => {
                    const prev = prevById.get(String(r.id || '')) || prevById.get(String(r.script_name || r.scriptName || r.name || '')) || {};
                    return fromTavernRegexToRpHub(r, prev, {
                        scope: 'global',
                        category: 'preset',
                        source: 'preset',
                        presetSetId: targetSet.id
                    });
                });
                const activeSet = safeCall(bridge.getActivePresetSet, null);
                if (activeSet && activeSet.id === targetSet.id) {
                    safeCall(() => bridge.syncLiveFromActivePreset?.({ forceRegexSync: true, skipScriptSync: true }));
                }
            } else if (scope === 'global') {
                const activeSet = safeCall(bridge.getActivePresetSet, null);
                const presetScripts = (safeCall(bridge.getGlobalRegexScripts, []) || []).filter(r => r && r.presetSetId);
                const prevGlobal = (safeCall(bridge.getGlobalRegexScripts, []) || []).filter(r => r && !r.presetSetId);
                const prevById = new Map(prevGlobal.map(r => [String(r.id || r.name), r]));
                const nextGlobal = list.map(r => {
                    const prev = prevById.get(String(r.id || '')) || prevById.get(String(r.script_name || r.scriptName || r.name || '')) || {};
                    return fromTavernRegexToRpHub(r, prev, { scope: 'global' });
                });
                safeCall(() => bridge.setGlobalRegexScripts?.([...nextGlobal, ...presetScripts]));
                if (activeSet) safeCall(() => bridge.syncLiveFromActivePreset?.({ forceRegexSync: false, skipScriptSync: true }));
            } else if (scope === 'character') {
                const prevChar = safeCall(bridge.getCharacterRegexScripts, []) || [];
                const prevById = new Map(prevChar.map(r => [String(r.id || r.name), r]));
                const nextChar = list.map(r => {
                    const prev = prevById.get(String(r.id || '')) || prevById.get(String(r.script_name || r.scriptName || r.name || '')) || {};
                    return fromTavernRegexToRpHub(r, prev, { scope: 'character' });
                });
                safeCall(() => bridge.setCharacterRegexScripts?.(nextChar));
            } else {
                // scope === 'all': 按每条的 scope 分别写回
                const byScope = { global: [], preset: [], character: [] };
                list.forEach(r => {
                    const sc = r?.scope === 'preset' ? 'preset' : (r?.scope === 'character' ? 'character' : 'global');
                    byScope[sc].push(r);
                });
                await replaceTavernRegexes(byScope.preset, { scope: 'preset' });
                await replaceTavernRegexes(byScope.global, { scope: 'global' });
                await replaceTavernRegexes(byScope.character, { scope: 'character' });
                return getTavernRegexes(option);
            }

            saveDebounced();
            safeCall(() => bridge.refreshMessages?.());
            scheduleNotify();
            return getTavernRegexes(option);
        };

        const updateTavernRegexesWith = async (updater, option = {}) => {
            const current = getTavernRegexes(option);
            if (typeof updater !== 'function') return current;
            const next = await updater(current);
            return replaceTavernRegexes(Array.isArray(next) ? next : current, option);
        };

        const formatAsTavernRegexedString = (text, source = 'ai_output', destination = 'display', option = {}) => {
            const role = source === 'user_input' ? 'user' : 'assistant';
            const depth = Number.isFinite(Number(option?.depth)) ? Number(option.depth) : 0;
            const isDisplay = destination === 'display';
            const isPrompt = destination === 'prompt';
            if (typeof bridge.processRegex === 'function') {
                return bridge.processRegex(String(text || ''), { isDisplay, isPrompt, role, depth });
            }
            return String(text || '');
        };

        const isCharacterTavernRegexesEnabled = () => true;

        // --- Script Trees API (JS-Slash-Runner v4.8+) ---
        const resolveScriptTreeStore = (option = { type: 'global' }) => {
            const opt = isPlainObject(option) ? option : { type: 'global' };
            const type = String(opt.type || 'global');
            if (type === 'preset') {
                const set = resolvePresetSet(opt.name || 'in_use');
                if (!set) return null;
                if (!isPlainObject(set.tavernHelper)) set.tavernHelper = { scripts: [], variables: {} };
                if (!Array.isArray(set.tavernHelper.scripts)) set.tavernHelper.scripts = [];
                return {
                    type: 'preset',
                    owner: set,
                    get: () => set.tavernHelper.scripts,
                    set: (next) => { set.tavernHelper.scripts = next; }
                };
            }
            if (type === 'character') {
                const char = safeCall(bridge.getCurrentCharacter, null);
                if (!char) return null;
                if (!isPlainObject(char.tavernHelper)) char.tavernHelper = { scripts: [], variables: {} };
                if (!Array.isArray(char.tavernHelper.scripts)) char.tavernHelper.scripts = [];
                return {
                    type: 'character',
                    owner: char,
                    get: () => char.tavernHelper.scripts,
                    set: (next) => { char.tavernHelper.scripts = next; }
                };
            }
            const cfg = getConfig();
            return {
                type: 'global',
                owner: cfg,
                get: () => cfg.scripts,
                set: (next) => { cfg.scripts = next; }
            };
        };

        const getScriptTrees = (option = { type: 'global' }) => {
            const store = resolveScriptTreeStore(option);
            return store ? deepClone(store.get(), []) : [];
        };

        const replaceScriptTrees = async (trees = [], option = { type: 'global' }) => {
            const store = resolveScriptTreeStore(option);
            if (!store) return [];
            const normalized = (Array.isArray(trees) ? trees : [])
                .filter(isPlainObject)
                .map((n, i) => normalizeScriptNode(n, i));
            store.set(normalized);
            saveScriptDebounced(store.type);
            syncRunningScripts();
            scheduleNotify();
            return deepClone(normalized, []);
        };

        const updateScriptTreesWith = async (updater, option = { type: 'global' }) => {
            const current = getScriptTrees(option);
            if (typeof updater !== 'function') return current;
            const next = await updater(current);
            return replaceScriptTrees(Array.isArray(next) ? next : current, option);
        };

        // --- Variables API ---
        const resolveVariableStore = (option = { type: 'chat' }, scriptCtx = null) => {
            const opt = isPlainObject(option) ? option : { type: 'chat' };
            const type = String(opt.type || 'chat');
            const cfg = getConfig();
            if (type === 'global') {
                if (!isPlainObject(cfg.variables)) cfg.variables = {};
                return { type, get: () => cfg.variables, set: (v) => { cfg.variables = v; } };
            }
            if (type === 'preset') {
                const set = resolvePresetSet('in_use');
                if (!set) return { type, get: () => ({}), set: () => {} };
                if (!isPlainObject(set.tavernHelper)) set.tavernHelper = { scripts: [], variables: {} };
                if (!isPlainObject(set.tavernHelper.variables)) set.tavernHelper.variables = {};
                return { type, get: () => set.tavernHelper.variables, set: (v) => { set.tavernHelper.variables = v; } };
            }
            if (type === 'character') {
                const char = safeCall(bridge.getCurrentCharacter, null);
                if (!char) return { type, get: () => ({}), set: () => {} };
                if (!isPlainObject(char.tavernHelper)) char.tavernHelper = { scripts: [], variables: {} };
                if (!isPlainObject(char.tavernHelper.variables)) char.tavernHelper.variables = {};
                return { type, get: () => char.tavernHelper.variables, set: (v) => { char.tavernHelper.variables = v; } };
            }
            if (type === 'message') {
                const chat = safeCall(bridge.getChatHistory, []) || [];
                const id = opt.message_id === 'latest' || opt.message_id === undefined
                    ? chat.length - 1
                    : Number(opt.message_id);
                const index = id < 0 ? chat.length + id : id;
                const msg = chat[index];
                if (!msg) return { type, get: () => ({}), set: () => {} };
                return {
                    type,
                    get: () => {
                        const data = msg.tavernVariables || {};
                        const state = data.stat_data || bridge.getMvuState?.(index);
                        return state ? { ...data, stat_data: state } : data;
                    },
                    set: v => { msg.tavernVariables = v; bridge.onMessageVariablesChanged?.(); }
                };
            }
            if (type === 'script') {
                const targetScript = scriptCtx?.script || null;
                if (!targetScript) return { type, get: () => ({}), set: () => {} };
                if (!isPlainObject(targetScript.data)) targetScript.data = {};
                return { type, get: () => targetScript.data, set: (v) => { targetScript.data = v; } };
            }
            if (type === 'cache') {
                return {
                    type,
                    get: () => cacheVariables,
                    set: (v) => {
                        for (const k of Object.keys(cacheVariables)) delete cacheVariables[k];
                        if (isPlainObject(v)) Object.assign(cacheVariables, deepClone(v, {}));
                    }
                };
            }
            // default: chat scope (per character uuid)
            const char = safeCall(bridge.getCurrentCharacter, null);
            const charKey = String(char?.uuid || char?.name || '__default__');
            if (!isPlainObject(cfg.chatVariables)) cfg.chatVariables = {};
            if (!isPlainObject(cfg.chatVariables[charKey])) cfg.chatVariables[charKey] = {};
            return {
                type: 'chat',
                get: () => cfg.chatVariables[charKey],
                set: (v) => { cfg.chatVariables[charKey] = v; }
            };
        };

        const getVariables = (option = { type: 'chat' }, scriptCtx = null) => {
            const store = resolveVariableStore(option, scriptCtx);
            return deepClone(store.get(), {});
        };

        const replaceVariables = (variables = {}, option = { type: 'chat' }, scriptCtx = null) => {
            const store = resolveVariableStore(option, scriptCtx);
            const oldVars = deepClone(store.get(), {});
            const nextVars = isPlainObject(variables) ? deepClone(variables, {}) : {};
            store.set(nextVars);
            if (store.type === 'message') saveChatDebounced();
            else if (store.type !== 'cache') saveScriptDebounced(store.type === 'script' ? scriptCtx?.scope : store.type);
            eventEmit(TAVERN_EVENTS.VARIABLE_UPDATED, store.type, oldVars, nextVars);
            scheduleNotify();
            return deepClone(nextVars, {});
        };

        const insertOrAssignVariables = (variables = {}, option = { type: 'chat' }, scriptCtx = null) => {
            const current = getVariables(option, scriptCtx);
            const merged = deepMerge(current, isPlainObject(variables) ? variables : {});
            return replaceVariables(merged, option, scriptCtx);
        };

        const updateVariablesWith = (updater, option = { type: 'chat' }, scriptCtx = null) => {
            const current = getVariables(option, scriptCtx);
            if (typeof updater !== 'function') return current;
            const next = updater(current);
            return replaceVariables(isPlainObject(next) ? next : current, option, scriptCtx);
        };

        const deleteVariable = (variablePath, option = { type: 'chat' }, scriptCtx = null) => {
            const current = getVariables(option, scriptCtx);
            const deleteOccurred = deleteByPath(current, variablePath);
            if (deleteOccurred) replaceVariables(current, option, scriptCtx);
            return { variables: current, delete_occurred: deleteOccurred };
        };

        const getAllVariables = (scriptCtx = null) => ({
            ...getVariables({ type: 'global' }, scriptCtx),
            ...getVariables({ type: 'preset' }, scriptCtx),
            ...getVariables({ type: 'character' }, scriptCtx),
            ...getVariables({ type: 'chat' }, scriptCtx),
            ...getVariables({ type: 'message', message_id: 'latest' }, scriptCtx)
        });

        // --- Chat Messages API ---
        const getLastMessageId = () => {
            const chat = safeCall(bridge.getChatHistory, []) || [];
            return Math.max(-1, chat.length - 1);
        };

        const toChatMessageView = (msg, idx) => {
            const char = safeCall(bridge.getCurrentCharacter, null);
            const user = safeCall(bridge.getUser, {}) || {};
            const role = msg?.role === 'user' ? 'user' : (msg?.role === 'system' ? 'system' : 'assistant');
            return {
                message_id: idx,
                name: msg?.name || (role === 'user' ? (user.name || 'User') : (char?.name || 'Character')),
                role,
                is_hidden: Boolean(msg?.is_hidden),
                message: String(msg?.content || ''),
                data: getVariables({ type: 'message', message_id: idx }),
                extra: isPlainObject(msg?.extra) ? deepClone(msg.extra, {}) : {},
                swipes: idx === 0 && bridge.getGreetingSwipes?.(msg, idx)?.length
                    ? bridge.getGreetingSwipes(msg, idx).slice()
                    : Array.isArray(msg?.swipes) ? msg.swipes.slice() : [String(msg?.content || '')],
                swipe_id: Number.isFinite(Number(msg?.swipe_id)) ? Number(msg.swipe_id) : 0
            };
        };

        const getChatMessages = (range = '0-{{last_message_id}}', option = {}) => {
            const chat = safeCall(bridge.getChatHistory, []) || [];
            const opt = isPlainObject(option) ? option : {};
            const indices = parseRangeIndices(range, chat.length);
            const out = [];
            for (const idx of indices) {
                const msg = chat[idx];
                if (!msg) continue;
                const view = toChatMessageView(msg, idx);
                if (opt.role && opt.role !== 'all' && view.role !== opt.role) continue;
                if (opt.hide_state === 'hidden' && !view.is_hidden) continue;
                if (opt.hide_state === 'unhidden' && view.is_hidden) continue;
                out.push(view);
            }
            return out;
        };

        const setChatMessages = async (messages = [], option = {}) => {
            const chat = safeCall(bridge.getChatHistory, []) || [];
            const updates = Array.isArray(messages) ? messages : [];
            const swipe = updates[0];
            if (updates.length === 1 && bridge.switchGreeting && Number(swipe?.message_id) === 0
                && Number.isInteger(swipe.swipe_id) && Object.keys(swipe).every(k => ['message_id', 'swipe_id', 'message'].includes(k))) {
                const content = getChatMessages(0)[0]?.swipes[swipe.swipe_id];
                if (content != null && (swipe.message === undefined || swipe.message === content)) {
                    return await bridge.switchGreeting(0, swipe.swipe_id) === false ? [] : [0];
                }
            }
            const affected = [];
            for (const patch of updates) {
                if (!isPlainObject(patch)) continue;
                const idx = Number(patch.message_id);
                if (!Number.isInteger(idx) || idx < 0 || idx >= chat.length) continue;
                const target = chat[idx];
                if (patch.message !== undefined) target.content = String(patch.message);
                if (patch.name !== undefined) target.name = String(patch.name);
                if (patch.role !== undefined && ['user', 'assistant', 'system'].includes(patch.role)) {
                    target.role = patch.role;
                    target.isSelf = patch.role === 'user';
                }
                if (patch.is_hidden !== undefined) target.is_hidden = Boolean(patch.is_hidden);
                if (isPlainObject(patch.data)) target.tavernVariables = deepClone(patch.data, {});
                if (isPlainObject(patch.extra)) target.extra = deepMerge(target.extra || {}, patch.extra);
                if (Array.isArray(patch.swipes)) target.swipes = patch.swipes.slice();
                if (Number.isFinite(Number(patch.swipe_id))) {
                    const nextSwipeId = Number(patch.swipe_id);
                    target.swipe_id = nextSwipeId;
                    if (patch.message === undefined && Array.isArray(target.swipes) && typeof target.swipes[nextSwipeId] === 'string') {
                        target.content = target.swipes[nextSwipeId];
                    }
                }
                affected.push(idx);
            }
            if (affected.length) {
                saveChatDebounced();
                if (option?.refresh !== 'none') safeCall(() => bridge.refreshMessages?.());
                affected.forEach(id => {
                    if (id === 0 && updates.some(u => Number(u?.message_id) === 0 && u?.swipe_id !== undefined)) {
                        eventEmit(TAVERN_EVENTS.MESSAGE_SWIPED, 0);
                        eventEmit(TAVERN_EVENTS.CHARACTER_FIRST_MESSAGE_SELECTED, Number(chat[0]?.swipe_id || 0));
                    }
                    eventEmit(TAVERN_EVENTS.MESSAGE_EDITED, id);
                    eventEmit(TAVERN_EVENTS.MESSAGE_UPDATED, id);
                });
            }
            return affected;
        };

        const setChatMessage = async (message, messageId, option = {}) => {
            const id = Number(messageId);
            const patch = typeof message === 'string' ? { message } : { ...message };
            if (option.swipe_id != null) patch.swipe_id = Number(option.swipe_id);
            await setChatMessages([{ ...patch, message_id: id }], option);
        };

        const createChatMessages = async (messages = [], option = {}) => {
            const chat = safeCall(bridge.getChatHistory, []) || [];
            const list = Array.isArray(messages) ? messages : [];
            const char = safeCall(bridge.getCurrentCharacter, null);
            const user = safeCall(bridge.getUser, {}) || {};
            const insertAt = option?.insert_at === 'end' || option?.insert_at === undefined
                ? chat.length
                : Math.max(0, Math.min(chat.length, Number(option.insert_at) || chat.length));

            const created = list.filter(isPlainObject).map((item, offset) => {
                const role = ['user', 'assistant', 'system'].includes(item.role) ? item.role : 'assistant';
                return {
                    id: `msg-${Date.now()}-${offset}-${Math.random().toString(16).slice(2, 7)}`,
                    role,
                    isSelf: role === 'user',
                    name: item.name || (role === 'user' ? (user.name || 'User') : (char?.name || 'Character')),
                    content: String(item.message ?? item.content ?? ''),
                    is_hidden: Boolean(item.is_hidden),
                    tavernVariables: isPlainObject(item.data) ? deepClone(item.data, {}) : {},
                    extra: isPlainObject(item.extra) ? deepClone(item.extra, {}) : {},
                    timestamp: Date.now()
                };
            });
            if (created.length) {
                chat.splice(insertAt, 0, ...created);
                saveChatDebounced();
                if (option?.refresh !== 'none') safeCall(() => bridge.refreshMessages?.());
                created.forEach((m, i) => {
                    const id = insertAt + i;
                    eventEmit(m.role === 'user' ? TAVERN_EVENTS.MESSAGE_SENT : TAVERN_EVENTS.MESSAGE_RECEIVED, id);
                });
            }
            return created.map((m, i) => toChatMessageView(m, insertAt + i));
        };

        const deleteChatMessages = async (messageIds = [], option = {}) => {
            const chat = safeCall(bridge.getChatHistory, []) || [];
            const ids = [...new Set((Array.isArray(messageIds) ? messageIds : [messageIds])
                .map(Number)
                .filter(n => Number.isInteger(n) && n >= 0 && n < chat.length))]
                .sort((a, b) => b - a);
            for (const id of ids) {
                chat.splice(id, 1);
                eventEmit(TAVERN_EVENTS.MESSAGE_DELETED, id);
            }
            if (ids.length) {
                saveChatDebounced();
                if (option?.refresh !== 'none') safeCall(() => bridge.refreshMessages?.());
            }
            return ids;
        };

        const refreshOneMessage = async (messageId) => {
            safeCall(() => bridge.refreshMessages?.(messageId));
            return true;
        };

        const retrieveDisplayedMessage = (messageId) => {
            if (typeof document === 'undefined') return null;
            const el = document.querySelector(`.mes[mesid="${messageId}"] .mes_text`)
                || document.querySelector(`[data-chat-index="${messageId}"] .markdown-body`);
            if (!el) return null;
            return typeof globalScope.jQuery === 'function' ? globalScope.jQuery(el) : el;
        };

        const formatAsDisplayedMessage = (text, option = {}) => {
            const sub = substitudeMacros(String(text || ''));
            return formatAsTavernRegexedString(sub, 'ai_output', 'display', option);
        };

        const getCharData = (name = 'current') => {
            const chars = safeCall(bridge.getCharacters, []) || [];
            const char = (!name || name === 'current')
                ? safeCall(bridge.getCurrentCharacter, null)
                : chars.find(c => c && (c.name === name || c.uuid === name)) || null;
            if (!char) return null;
            return {
                name: char.name || '',
                avatar: char.avatar || '',
                description: char.description || '',
                personality: char.personality || '',
                scenario: char.scenario || '',
                first_mes: char.first_mes || '',
                alternate_greetings: Array.isArray(char.alternate_greetings) ? char.alternate_greetings.slice() : [],
                mes_example: char.mes_example || '',
                creator_notes: char.creator_notes || '',
                data: {
                    name: char.name || '',
                    description: char.description || '',
                    personality: char.personality || '',
                    scenario: char.scenario || '',
                    first_mes: char.first_mes || '',
                    alternate_greetings: Array.isArray(char.alternate_greetings) ? char.alternate_greetings.slice() : [],
                    mes_example: char.mes_example || '',
                    creator_notes: char.creator_notes || '',
                    extensions: {
                        tavern_helper: char.tavernHelper || { scripts: [], variables: {} }
                    }
                }
            };
        };

        const getCharAvatarPath = (name = 'current') => getCharData(name)?.avatar || '';

        // --- Worldbook / Lorebook API ---
        const GLOBAL_WB_NAME = 'Global Worldbook';
        const getCurrentCharPrimaryLorebook = () => {
            const char = safeCall(bridge.getCurrentCharacter, null);
            return char?.name ? `${char.name} Worldbook` : null;
        };

        const getCharWorldbookNames = () => ({
            primary: getCurrentCharPrimaryLorebook(),
            additional: []
        });

        const getGlobalWorldbookNames = () => {
            const gwi = safeCall(bridge.getGlobalWorldInfo, []) || [];
            return gwi.length ? [GLOBAL_WB_NAME] : [];
        };

        const getWorldbookNames = () => {
            const names = [];
            const primary = getCurrentCharPrimaryLorebook();
            if (primary) names.push(primary);
            names.push(GLOBAL_WB_NAME);
            return names;
        };

        const toWorldbookEntry = (entry = {}, uid = 0) => ({
            uid: Number.isFinite(Number(entry.uid)) ? Number(entry.uid) : uid,
            name: String(entry.comment || entry.name || ''),
            comment: String(entry.comment || entry.name || ''),
            enabled: entry.enabled !== false,
            content: String(entry.content || ''),
            keys: Array.isArray(entry.keys) ? entry.keys.slice() : [],
            key: Array.isArray(entry.keys) ? entry.keys.slice() : [],
            strategy: {
                type: entry.constant ? 'constant' : 'selective',
                keys: Array.isArray(entry.keys) ? entry.keys.slice() : [],
                keys_secondary: { logic: 'and_any', keys: [] },
                scan_depth: entry.scanDepth ?? 'same_as_global'
            },
            position: {
                type: entry.position || 'at_depth',
                role: 'system',
                depth: Number(entry.depth ?? 4),
                order: Number(entry.order ?? 100)
            },
            probability: Number(entry.probability ?? 100),
            useProbability: entry.useProbability !== false,
            constant: Boolean(entry.constant),
            selective: !entry.constant,
            order: Number(entry.order ?? 100),
            depth: Number(entry.depth ?? 4)
        });

        const fromWorldbookEntry = (entry = {}, scope = 'character') => {
            const keys = Array.isArray(entry.strategy?.keys) ? entry.strategy.keys
                : (Array.isArray(entry.keys) ? entry.keys : (Array.isArray(entry.key) ? entry.key : []));
            const constant = entry.strategy?.type === 'constant' || Boolean(entry.constant);
            const posType = isPlainObject(entry.position) ? entry.position.type : entry.position;
            const depth = isPlainObject(entry.position) ? entry.position.depth : entry.depth;
            const order = isPlainObject(entry.position) ? entry.position.order : entry.order;
            return {
                uid: entry.uid,
                comment: String(entry.name || entry.comment || ''),
                content: String(entry.content || ''),
                enabled: entry.enabled !== false,
                scope,
                keys: keys.map(k => String(k || '').trim()).filter(Boolean),
                useRegex: Boolean(entry.useRegex),
                constant,
                position: ['system_top', 'global_note', 'before_char', 'after_char', 'at_depth', 'user_top', 'assistant_top'].includes(posType)
                    ? posType : 'at_depth',
                order: Number.isFinite(Number(order)) ? Number(order) : 100,
                depth: Number.isFinite(Number(depth)) ? Number(depth) : 4,
                scanDepth: Number.isFinite(Number(entry.strategy?.scan_depth)) ? Number(entry.strategy.scan_depth) : null,
                probability: Number.isFinite(Number(entry.probability)) ? Number(entry.probability) : 100,
                useProbability: entry.useProbability !== false
            };
        };

        const getWorldbook = async (worldbookName) => {
            if (worldbookName === GLOBAL_WB_NAME) {
                return (safeCall(bridge.getGlobalWorldInfo, []) || []).map((e, i) => toWorldbookEntry(e, i));
            }
            const list = safeCall(bridge.getWorldInfo, []) || [];
            return list.map((e, i) => toWorldbookEntry(e, i));
        };

        const replaceWorldbook = async (worldbookName, entries = []) => {
            const isGlobal = worldbookName === GLOBAL_WB_NAME;
            const converted = (Array.isArray(entries) ? entries : [])
                .filter(isPlainObject)
                .map(e => fromWorldbookEntry(e, isGlobal ? 'global' : 'character'));
            if (isGlobal) safeCall(() => bridge.setGlobalWorldInfo?.(converted));
            else safeCall(() => bridge.setWorldInfo?.(converted));
            saveDebounced();
            eventEmit(TAVERN_EVENTS.WORLDINFO_UPDATED, worldbookName, converted);
            return converted.map((e, i) => toWorldbookEntry(e, i));
        };

        const updateWorldbookWith = async (worldbookName, updater) => {
            const current = await getWorldbook(worldbookName);
            if (typeof updater !== 'function') return current;
            const next = await updater(current);
            return replaceWorldbook(worldbookName, Array.isArray(next) ? next : current);
        };

        const getLorebookEntries = (name) => getWorldbook(name);
        const setLorebookEntries = async (name, entries) => updateWorldbookWith(name, current => {
            const map = new Map(current.map(e => [e.uid, e]));
            (Array.isArray(entries) ? entries : []).forEach(patch => {
                if (!isPlainObject(patch)) return;
                const prev = map.get(patch.uid) || {};
                map.set(patch.uid ?? map.size, { ...prev, ...patch });
            });
            return [...map.values()];
        });
        const createLorebookEntries = async (name, entries) => updateWorldbookWith(name, current => {
            const maxUid = current.reduce((m, e) => Math.max(m, Number(e.uid) || 0), -1);
            const added = (Array.isArray(entries) ? entries : []).map((e, i) => ({ ...e, uid: maxUid + 1 + i }));
            return [...current, ...added];
        });
        const deleteLorebookEntries = async (name, uids) => {
            const delSet = new Set((Array.isArray(uids) ? uids : [uids]).map(Number));
            return updateWorldbookWith(name, current => current.filter(e => !delSet.has(Number(e.uid))));
        };

        // --- Macros & Slash Commands ---
        const substitudeMacros = (text, scriptCtx = null) => {
            let out = String(text || '');
            if (!out.includes('{{')) return out;
            const char = safeCall(bridge.getCurrentCharacter, null);
            const user = safeCall(bridge.getUser, {}) || {};
            const chat = safeCall(bridge.getChatHistory, []) || [];
            const lastUser = [...chat].reverse().find(m => m?.role === 'user')?.content || '';
            const lastChar = [...chat].reverse().find(m => m?.role === 'assistant')?.content || '';
            const allVars = getAllVariables(scriptCtx);

            out = out.replace(/\{\{char\}\}/gi, char?.name || 'Character');
            out = out.replace(/\{\{user\}\}/gi, user?.name || 'User');
            out = out.replace(/\{\{(?:last_message_id|lastMessageId)\}\}/gi, String(Math.max(-1, chat.length - 1)));
            out = out.replace(/\{\{lastUserMessage\}\}/gi, String(lastUser));
            out = out.replace(/\{\{lastCharMessage\}\}/gi, String(lastChar));
            out = out.replace(/\{\{lastMessage\}\}/gi, String(chat[chat.length - 1]?.content || ''));

            if (globalScope.RPHubChatPresets?.evaluateSillyTavernMacros) {
                const evaluated = globalScope.RPHubChatPresets.evaluateSillyTavernMacros(
                    [{ content: out }],
                    {
                        lastUserMessage: String(lastUser),
                        lastCharMessage: String(lastChar),
                        charName: char?.name || '',
                        userName: user?.name || '',
                        globalVariables: getVariables({ type: 'global' }, scriptCtx),
                        presetVariables: getVariables({ type: 'preset' }, scriptCtx),
                        characterVariables: getVariables({ type: 'character' }, scriptCtx),
                        chatVariables: getVariables({ type: 'chat' }, scriptCtx),
                        initialVars: allVars
                    }
                );
                return evaluated[0]?.content ?? out;
            }
            return out;
        };

        const runSingleSlashCommand = async (rawCmd, pipeVal = '', scriptCtx = null) => {
            const cmdStr = substitudeMacros(String(rawCmd || '').replace(/\{\{pipe\}\}/gi, String(pipeVal ?? '')), scriptCtx).trim();
            if (!cmdStr) return pipeVal;
            if (!cmdStr.startsWith('/')) {
                if (typeof bridge.triggerNativeSlash === 'function') {
                    await bridge.triggerNativeSlash(cmdStr);
                }
                return cmdStr;
            }
            const spaceIdx = cmdStr.search(/\s/);
            const cmdName = (spaceIdx === -1 ? cmdStr.slice(1) : cmdStr.slice(1, spaceIdx)).toLowerCase();
            const rest = spaceIdx === -1 ? '' : cmdStr.slice(spaceIdx + 1).trim();

            // 解析 named args (key=value)
            const parseArgs = (input) => {
                const named = {};
                let pos = input;
                const re = /^([a-zA-Z_][\w-]*)=(?:"([^"]*)"|'([^']*)'|(\S+))\s*/;
                while (true) {
                    const m = pos.match(re);
                    if (!m) break;
                    named[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
                    pos = pos.slice(m[0].length);
                }
                return { named, text: pos.trim() };
            };
            const { named, text } = parseArgs(rest);

            switch (cmdName) {
                case 'echo':
                    notifyToast(named.severity || 'info', text || pipeVal, named.title || '');
                    return text || pipeVal;
                case 'pass':
                    return text || pipeVal;
                case 'setvar': {
                    const key = named.key || text.split(/\s+/)[0];
                    const val = named.key ? text : text.slice(key.length).trim();
                    if (key) insertOrAssignVariables({ [key]: val }, { type: 'chat' }, scriptCtx);
                    return val;
                }
                case 'getvar': {
                    const key = named.key || text;
                    const vars = getVariables({ type: 'chat' }, scriptCtx);
                    return vars[key] !== undefined ? String(vars[key]) : '';
                }
                case 'setglobalvar': {
                    const key = named.key || text.split(/\s+/)[0];
                    const val = named.key ? text : text.slice(key.length).trim();
                    if (key) insertOrAssignVariables({ [key]: val }, { type: 'global' }, scriptCtx);
                    return val;
                }
                case 'getglobalvar': {
                    const key = named.key || text;
                    const vars = getVariables({ type: 'global' }, scriptCtx);
                    return vars[key] !== undefined ? String(vars[key]) : '';
                }
                case 'flushvar': {
                    const key = named.key || text;
                    if (key) deleteVariable(key, { type: 'chat' }, scriptCtx);
                    return '';
                }
                case 'input':
                case 'setinput': {
                    const val = text || pipeVal;
                    safeCall(() => bridge.setInputText?.(val));
                    return val;
                }
                case 'send': {
                    const val = text || pipeVal;
                    if (val) await safeCall(() => bridge.sendUserMessage?.(val));
                    return val;
                }
                case 'sendas': {
                    const name = named.name || '';
                    const val = text || pipeVal;
                    await createChatMessages([{ role: 'assistant', name, message: val }]);
                    return val;
                }
                case 'sys': {
                    const val = text || pipeVal;
                    await createChatMessages([{ role: 'system', name: 'System', message: val }]);
                    return val;
                }
                case 'hide': {
                    const ids = parseRangeIndices(text || '-1', (safeCall(bridge.getChatHistory, []) || []).length);
                    await setChatMessages(ids.map(id => ({ message_id: id, is_hidden: true })));
                    return String(ids.length);
                }
                case 'unhide': {
                    const ids = parseRangeIndices(text || '-1', (safeCall(bridge.getChatHistory, []) || []).length);
                    await setChatMessages(ids.map(id => ({ message_id: id, is_hidden: false })));
                    return String(ids.length);
                }
                case 'del': {
                    const count = Math.max(1, Number(text) || 1);
                    const last = getLastMessageId();
                    const ids = [];
                    for (let i = 0; i < count && last - i >= 0; i += 1) ids.push(last - i);
                    await deleteChatMessages(ids);
                    return String(ids.length);
                }
                case 'trigger': {
                    if (typeof bridge.triggerGeneration === 'function') {
                        await bridge.triggerGeneration();
                    }
                    return '';
                }
                default: {
                    if (typeof bridge.triggerNativeSlash === 'function') {
                        await bridge.triggerNativeSlash(cmdStr);
                    }
                    return pipeVal;
                }
            }
        };

        const triggerSlashWithResult = async (command, scriptCtx = null) => {
            const raw = String(command || '').trim();
            if (!raw) return { pipe: '', isAborted: false };
            // 按未转义管道符 | 拆分链式 STscript
            const parts = raw.split(/\s*\|\s*(?=\/)/g);
            let pipe = '';
            for (const part of parts) {
                pipe = await runSingleSlashCommand(part, pipe, scriptCtx);
            }
            return { pipe: String(pipe ?? ''), isAborted: false };
        };

        const triggerSlash = async (command, scriptCtx = null) => {
            const res = await triggerSlashWithResult(command, scriptCtx);
            return res.pipe;
        };

        // --- Generation & Models API ---
        const getModelList = async (apiurl, key) => {
            const cleanUrl = String(apiurl || '').trim().replace(/\/+$/, '');
            if (!cleanUrl) {
                return (safeCall(bridge.getAvailableModels, []) || []).map(m => (typeof m === 'string' ? m : (m?.id || m?.name || ''))).filter(Boolean);
            }
            const endpoint = /\/models$/i.test(cleanUrl)
                ? cleanUrl
                : (/\/v1$/i.test(cleanUrl) ? `${cleanUrl}/models` : `${cleanUrl}/v1/models`);
            const headers = { 'Accept': 'application/json' };
            if (key) headers['Authorization'] = `Bearer ${String(key).trim()}`;
            const resp = await fetch(endpoint, { method: 'GET', headers });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const json = await resp.json();
            const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : (Array.isArray(json) ? json : []));
            return list.map(item => (typeof item === 'string' ? item : String(item?.id || item?.name || ''))).filter(Boolean);
        };

        const stopGenerationById = async (generationId) => {
            const ctrl = activeGenerations.get(String(generationId || ''));
            if (ctrl) {
                try { ctrl.abort(); } catch (_) {}
                activeGenerations.delete(String(generationId || ''));
                return true;
            }
            return false;
        };

        const stopAllGeneration = async () => {
            for (const [id, ctrl] of activeGenerations.entries()) {
                try { ctrl.abort(); } catch (_) {}
                activeGenerations.delete(id);
            }
            safeCall(() => bridge.stopMainGeneration?.());
            return true;
        };

        const runCustomApiCompletion = async ({ customApi, messages, shouldStream, signal, generationId }) => {
            const base = String(customApi.apiurl || '').trim().replace(/\/+$/, '');
            const endpoint = /\/chat\/completions$/i.test(base)
                ? base
                : globalScope.RPHubApiUtils?.buildApiEndpoint?.(base, 'chat/completions')
                    ?? (/\/v1$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`);
            const headers = { 'Content-Type': 'application/json' };
            if (customApi.key) headers['Authorization'] = `Bearer ${String(customApi.key).trim()}`;
            const body = {
                model: customApi.model || '',
                messages,
                stream: Boolean(shouldStream),
                ...(Number.isFinite(Number(customApi.temperature)) ? { temperature: Number(customApi.temperature) } : {}),
                ...(Number.isFinite(Number(customApi.max_tokens)) ? { max_tokens: Number(customApi.max_tokens) } : {})
            };
            const resp = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
            if (!resp.ok) throw new Error(`Custom API HTTP ${resp.status}`);
            if (!shouldStream || !resp.body) {
                const json = await resp.json();
                return String(json?.choices?.[0]?.message?.content || '');
            }
            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            let full = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split(/\r?\n/);
                buf = lines.pop() || '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) continue;
                    const payload = trimmed.slice(5).trim();
                    if (!payload || payload === '[DONE]') continue;
                    try {
                        const parsed = JSON.parse(payload);
                        const delta = parsed?.choices?.[0]?.delta?.content || '';
                        if (delta) {
                            full += delta;
                            eventEmit(IFRAME_EVENTS.STREAM_TOKEN_RECEIVED_INCREMENTALLY, delta, generationId);
                            eventEmit(IFRAME_EVENTS.STREAM_TOKEN_RECEIVED_FULLY, full, generationId);
                        }
                    } catch (_) {}
                }
            }
            return full;
        };

        const generateRaw = async (config = {}) => {
            const cfg = isPlainObject(config) ? config : {};
            const generationId = String(cfg.generation_id || `th-gen-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
            const controller = new AbortController();
            activeGenerations.set(generationId, controller);
            eventEmit(IFRAME_EVENTS.GENERATION_STARTED, generationId);

            try {
                let messages = [];
                if (Array.isArray(cfg.ordered_prompts) && cfg.ordered_prompts.length) {
                    for (const item of cfg.ordered_prompts) {
                        if (typeof item === 'string') {
                            if (item === 'chat_history') {
                                const chat = safeCall(bridge.getChatHistory, []) || [];
                                chat.forEach(m => {
                                    if (!m?.is_hidden && m?.content) {
                                        messages.push({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content) });
                                    }
                                });
                            } else if (item === 'char_description') {
                                const char = safeCall(bridge.getCurrentCharacter, null);
                                if (char?.description) messages.push({ role: 'system', content: String(char.description) });
                            }
                        } else if (isPlainObject(item) && item.content) {
                            messages.push({
                                role: ['system', 'user', 'assistant'].includes(item.role) ? item.role : 'user',
                                content: String(item.content)
                            });
                        }
                    }
                } else {
                    if (cfg.system_prompt) messages.push({ role: 'system', content: String(cfg.system_prompt) });
                    if (cfg.user_input) messages.push({ role: 'user', content: String(cfg.user_input) });
                }
                if (!messages.length) messages.push({ role: 'user', content: String(cfg.user_input || 'Continue.') });

                let text = '';
                if (isPlainObject(cfg.custom_api) && cfg.custom_api.apiurl) {
                    text = await runCustomApiCompletion({
                        customApi: cfg.custom_api,
                        messages,
                        shouldStream: Boolean(cfg.should_stream),
                        signal: controller.signal,
                        generationId
                    });
                } else if (typeof bridge.requestLlmCompletion === 'function') {
                    let full = '';
                    const res = await bridge.requestLlmCompletion({
                        messages,
                        stream: Boolean(cfg.should_stream),
                        signal: controller.signal,
                        onDelta: (delta) => {
                            const chunk = delta?.content || '';
                            if (!chunk) return;
                            full += chunk;
                            eventEmit(IFRAME_EVENTS.STREAM_TOKEN_RECEIVED_INCREMENTALLY, chunk, generationId);
                            eventEmit(IFRAME_EVENTS.STREAM_TOKEN_RECEIVED_FULLY, full, generationId);
                        }
                    });
                    text = String(res?.content ?? full ?? '');
                } else {
                    throw new Error('当前环境未提供 LLM 请求通道');
                }
                eventEmit(IFRAME_EVENTS.GENERATION_ENDED, text, generationId);
                return text;
            } finally {
                activeGenerations.delete(generationId);
            }
        };

        const generate = async (config = {}) => {
            const cfg = isPlainObject(config) ? config : {};
            const systemParts = [];
            const activeSet = resolvePresetSet('in_use');
            if (activeSet && Array.isArray(activeSet.prompts)) {
                activeSet.prompts.forEach(p => {
                    if (p?.enabled !== false && p?.content) systemParts.push(String(p.content));
                });
            }
            const ordered = [];
            if (systemParts.length) ordered.push({ role: 'system', content: systemParts.join('\n\n') });
            ordered.push('chat_history');
            if (Array.isArray(cfg.injects)) {
                cfg.injects.forEach(inj => {
                    if (inj?.content) ordered.push({ role: inj.role || 'system', content: String(inj.content) });
                });
            }
            if (cfg.user_input) ordered.push({ role: 'user', content: String(cfg.user_input) });
            return generateRaw({ ...cfg, ordered_prompts: ordered });
        };

        // --- SillyTavern Context Compatibility ---
        const getSillyTavernContext = () => {
            const cfg = getConfig();
            const chat = safeCall(bridge.getChatHistory, []) || [];
            const chars = safeCall(bridge.getCharacters, []) || [];
            const chid = safeCall(bridge.getCurrentCharacterIndex, -1);
            const char = safeCall(bridge.getCurrentCharacter, null);
            const user = safeCall(bridge.getUser, {}) || {};
            const settings = safeCall(bridge.getSettings, {}) || {};

            return {
                chat: chat.map((m, i) => ({
                    name: m?.name || (m?.role === 'user' ? user.name : char?.name) || '',
                    is_user: m?.role === 'user',
                    is_system: m?.role === 'system' || Boolean(m?.is_hidden),
                    mes: String(m?.content || ''),
                    extra: m?.extra || {},
                    swipes: m?.swipes || [String(m?.content || '')],
                    swipe_id: m?.swipe_id || 0,
                    _rphubIndex: i
                })),
                characters: chars,
                characterId: chid,
                this_chid: chid,
                name1: user.name || 'User',
                name2: char?.name || '',
                groupId: null,
                groups: [],
                eventSource,
                eventTypes: TAVERN_EVENTS,
                chatMetadata: {
                    variables: getVariables({ type: 'chat' })
                },
                extensionSettings: cfg.extensionSettings,
                powerUserSettings: {
                    persona_description: user.persona || ''
                },
                chatCompletionSettings: {
                    temperature: settings.temperature ?? 1,
                    top_p: settings.topP ?? 1,
                    frequency_penalty: settings.frequencyPenalty ?? 0,
                    presence_penalty: settings.presencePenalty ?? 0,
                    openai_max_tokens: settings.maxTokens ?? 65536,
                    stream_openai: settings.stream !== false
                },
                saveSettingsDebounced: saveDebounced,
                saveChat: saveChatDebounced,
                substituteParams: (str) => substitudeMacros(str),
                SlashCommandParser: {
                    commands: {}
                },
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                reloadCurrentChat: async () => { safeCall(() => bridge.refreshMessages?.()); }
            };
        };

        const createSillyTavernShim = () => {
            const cfg = getConfig();
            return {
                getContext: getSillyTavernContext,
                get extensionSettings() { return getConfig().extensionSettings; },
                saveSettingsDebounced: saveDebounced,
                eventSource,
                eventTypes: TAVERN_EVENTS
            };
        };

        // --- Script-Scoped API Builder ---
        const buildApiSurface = (scriptCtx = null) => {
            const ownerId = scriptCtx?.scriptKey || null;
            const scopedEventOn = (ev, fn) => eventOn(ev, fn, ownerId);
            const scopedEventOnce = (ev, fn) => eventOnce(ev, fn, ownerId);
            const scopedEventMakeFirst = (ev, fn) => eventMakeFirst(ev, fn, ownerId);
            const scopedEventMakeLast = (ev, fn) => eventMakeLast(ev, fn, ownerId);
            const scopedEventOnButton = (btnName, fn) => eventOnButton(btnName, fn, ownerId);

            const getScriptId = () => scriptCtx?.script?.id || '';
            const getScriptName = () => scriptCtx?.script?.name || '';
            const getScriptInfo = () => scriptCtx?.script?.info || '';
            const getScriptData = () => deepClone(scriptCtx?.script?.data, {});
            const replaceScriptData = (nextData) => {
                if (!scriptCtx?.script) return {};
                scriptCtx.script.data = isPlainObject(nextData) ? deepClone(nextData, {}) : {};
                saveScriptDebounced(scriptCtx.scope);
                return deepClone(scriptCtx.script.data, {});
            };
            const getScriptButtons = () => deepClone(scriptCtx?.script?.button?.buttons, []);
            const replaceScriptButtons = (buttons = []) => {
                if (!scriptCtx?.script) return [];
                const clean = (Array.isArray(buttons) ? buttons : [])
                    .filter(b => isPlainObject(b) && String(b.name || '').trim())
                    .map(b => ({ name: String(b.name).trim(), visible: b.visible !== false }));
                scriptCtx.script.button = {
                    enabled: clean.length > 0,
                    buttons: clean
                };
                saveScriptDebounced(scriptCtx.scope);
                scheduleNotify();
                return deepClone(clean, []);
            };
            const appendInexistentScriptButtons = (buttons = []) => {
                const current = getScriptButtons();
                const names = new Set(current.map(b => b.name));
                for (const b of (Array.isArray(buttons) ? buttons : [])) {
                    if (isPlainObject(b) && String(b.name || '').trim() && !names.has(String(b.name).trim())) {
                        current.push({ name: String(b.name).trim(), visible: b.visible !== false });
                        names.add(String(b.name).trim());
                    }
                }
                return replaceScriptButtons(current);
            };
            const getIframeName = () => scriptCtx?.iframeName || 'TH-host';
            const reloadIframe = () => {
                if (scriptCtx?.scriptKey) reloadScriptByKey(scriptCtx.scriptKey);
            };

            const api = {
                // Version & meta
                getTavernHelperVersion: () => '4.8.0-rphub',
                getTavernVersion: () => '1.12.14-rphub',
                getExtensionInstallationInfo: () => ({ installed: true, version: '4.8.0-rphub' }),
                toastr,
                tavern_events: TAVERN_EVENTS,
                iframe_events: IFRAME_EVENTS,
                // Events
                eventOn: scopedEventOn,
                eventOnce: scopedEventOnce,
                eventMakeFirst: scopedEventMakeFirst,
                eventMakeLast: scopedEventMakeLast,
                eventOnButton: scopedEventOnButton,
                eventEmit,
                eventEmitAndWait,
                eventRemoveListener,
                eventClearEvent,
                eventClearListener,
                eventClearAll,
                getButtonEvent,
                // Presets
                getPreset,
                setPreset,
                replacePreset,
                updatePresetWith,
                getPresetNames,
                getLoadedPresetName,
                loadPreset,
                isPresetNormalPrompt,
                // Regexes
                getTavernRegexes,
                replaceTavernRegexes,
                updateTavernRegexesWith,
                formatAsTavernRegexedString,
                isCharacterTavernRegexesEnabled,
                parseRegexFromString,
                // Script trees & buttons
                getScriptTrees,
                replaceScriptTrees,
                updateScriptTreesWith,
                getScriptId,
                getScriptName,
                getScriptInfo,
                getScriptData,
                replaceScriptData,
                getScriptButtons,
                replaceScriptButtons,
                appendInexistentScriptButtons,
                getIframeName,
                reloadIframe,
                // Variables
                errorCatched: fn => async function (...args) {
                    try { return await fn.apply(this, args); }
                    catch (err) {
                        pushLog('error', scriptCtx?.script?.name || 'iframe', err?.message || String(err));
                        throw err;
                    }
                },
                Mvu: {
                    events: { VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended' },
                    getMvuData: (opt = { type: 'message' }) => getVariables(opt, scriptCtx),
                    replaceMvuData: (data, opt = { type: 'message' }) => replaceVariables(data, opt, scriptCtx),
                    getMvuVariable: (data, path) => globalScope.RPHubMvu?.read(data.stat_data || {}, path)
                },
                waitGlobalInitialized: async name => {
                    if (name === 'Mvu') return hostApi.Mvu;
                    if (globalScope[name] != null) return globalScope[name];
                    throw Error('未提供该全局对象 ' + name);
                },
                getVariables: (opt) => getVariables(opt, scriptCtx),
                replaceVariables: (v, opt) => replaceVariables(v, opt, scriptCtx),
                insertOrAssignVariables: (v, opt) => insertOrAssignVariables(v, opt, scriptCtx),
                updateVariablesWith: (fn, opt) => updateVariablesWith(fn, opt, scriptCtx),
                deleteVariable: (path, opt) => deleteVariable(path, opt, scriptCtx),
                getAllVariables: () => getAllVariables(scriptCtx),
                // Messages & character
                getChatMessages,
                setChatMessage,
                setChatMessages,
                createChatMessages,
                deleteChatMessages,
                getLastMessageId,
                refreshOneMessage,
                retrieveDisplayedMessage,
                formatAsDisplayedMessage,
                getCharData,
                getCharAvatarPath,
                // Worldbook / Lorebook
                getWorldbook,
                getWorldbookNames,
                getCharWorldbookNames,
                getGlobalWorldbookNames,
                replaceWorldbook,
                updateWorldbookWith,
                getLorebookEntries,
                setLorebookEntries,
                createLorebookEntries,
                deleteLorebookEntries,
                getCurrentCharPrimaryLorebook,
                // Slash & macros
                triggerSlash: (cmd) => triggerSlash(cmd, scriptCtx),
                triggerSlashWithResult: (cmd) => triggerSlashWithResult(cmd, scriptCtx),
                substitudeMacros: (text) => substitudeMacros(text, scriptCtx),
                substituteMacros: (text) => substitudeMacros(text, scriptCtx),
                // Generation & models
                generate,
                generateRaw,
                getModelList,
                stopGenerationById,
                stopAllGeneration,
                builtin: {
                    parseRegexFromString,
                    addOneMessage: (msg) => createChatMessages([msg])
                }
            };
            return api;
        };

        // --- Script Sandbox Lifecycle ---
        const ensureRuntimeHost = () => {
            if (typeof document === 'undefined' || !document.body) return null;
            if (runtimeHostEl && document.body.contains(runtimeHostEl)) return runtimeHostEl;
            let el = document.getElementById('tavern-helper-runtime-host');
            if (!el) {
                el = document.createElement('div');
                el.id = 'tavern-helper-runtime-host';
                el.setAttribute('aria-hidden', 'true');
                el.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;';
                document.body.appendChild(el);
            }
            runtimeHostEl = el;
            return el;
        };

        const getDesiredActiveScripts = () => {
            const cfg = getConfig();
            if (!cfg.enabled) return [];
            const desired = [];
            if (cfg.allowGlobalScripts) {
                flattenScriptTree(cfg.scripts).forEach(({ script }) => {
                    if (script.enabled !== false) desired.push({ scope: 'global', scriptKey: `global::${script.id}`, script });
                });
            }
            if (cfg.allowPresetScripts) {
                const activeSet = resolvePresetSet('in_use');
                const scripts = activeSet?.tavernHelper?.scripts || [];
                flattenScriptTree(scripts).forEach(({ script }) => {
                    if (script.enabled !== false) desired.push({ scope: 'preset', presetId: activeSet.id, scriptKey: `preset:${activeSet.id}::${script.id}`, script });
                });
            }
            if (cfg.allowCharacterScripts) {
                const char = safeCall(bridge.getCurrentCharacter, null);
                const scripts = char?.tavernHelper?.scripts || [];
                const cid = char?.uuid || char?.name || 'char';
                flattenScriptTree(scripts).forEach(({ script }) => {
                    if (script.enabled !== false) desired.push({ scope: 'character', charId: cid, scriptKey: `char:${cid}::${script.id}`, script });
                });
            }
            return desired;
        };

        const stopScriptByKey = (scriptKey) => {
            const running = activeScriptFrames.get(scriptKey);
            if (!running) return;
            try {
                const win = running.iframe?.contentWindow;
                if (win) {
                    try { win.dispatchEvent(new Event('pagehide')); } catch (_) {}
                    try { win.dispatchEvent(new Event('unload')); } catch (_) {}
                }
            } catch (_) {}
            eventClearOwner(scriptKey);
            try { running.iframe?.remove(); } catch (_) {}
            activeScriptFrames.delete(scriptKey);
            scriptStatuses.delete(scriptKey);
        };

        const scriptHash = script => String(script.content || '');
        const startScriptEntry = (entry) => {
            const { scope, scriptKey, script } = entry;
            if (typeof document === 'undefined') {
                scriptStatuses.set(scriptKey, { id: script.id, name: script.name, scope, status: 'idle', error: '' });
                return;
            }
            const hostEl = ensureRuntimeHost();
            if (!hostEl) return;
            stopScriptByKey(scriptKey);

            // Imported MVU loaders are ES modules. Resolve known loaders locally
            // without requesting remote JavaScript or registering a second parser.
            const source = String(script.content || '').trim();
            const loader = /^import\s*['"]https:\/\/[^'"]+\/MagVarUpdate(?:@[^/'"]+)?\/artifact\/bundle\.js['"]\s*;?$/i.test(source);
            const schema = /^import\s*{\s*registerMvuSchema\s*}\s*from\s*['"]https:\/\/[^'"]+\/mvu_zod\.js['"]/i.test(source);
            if (globalScope.RPHubMvu && (loader || schema)) {
                const status = loader ? 'builtin' : 'schema-skipped';
                activeScriptFrames.set(scriptKey, { script, scope, scriptKey, status, contentHash: scriptHash(script) });
                scriptStatuses.set(scriptKey, { id: script.id, name: script.name, scope, status, startedAt: Date.now() });
                pushLog(loader ? 'info' : 'warn', script.name, loader
                    ? '使用内置 MVU 兼容层' : '未执行外部 Zod 结构脚本，使用初始变量和消息更新');
                return;
            }

            const iframe = document.createElement('iframe');
            const iframeName = `TH-script-${script.name || script.id}`;
            iframe.name = iframeName;
            iframe.setAttribute('data-th-script-key', scriptKey);
            iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-modals allow-popups allow-downloads allow-forms');
            iframe.style.cssText = 'width:0;height:0;border:0;';
            hostEl.appendChild(iframe);

            const scriptCtx = { scope, scriptKey, script, iframeName };
            const api = buildApiSurface(scriptCtx);
            const stShim = createSillyTavernShim();

            const record = {
                iframe,
                script,
                scope,
                scriptKey,
                contentHash: scriptHash(script),
                status: 'starting',
                error: '',
                startedAt: Date.now()
            };
            activeScriptFrames.set(scriptKey, record);
            scriptStatuses.set(scriptKey, { id: script.id, name: script.name, scope, status: 'starting', error: '', startedAt: record.startedAt });

            try {
                const win = iframe.contentWindow;
                const doc = iframe.contentDocument || win?.document;
                if (!win || !doc) throw new Error('无法初始化脚本沙盒窗口');

                doc.open();
                doc.write('<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body></body></html>');
                doc.close();

                // 注入 TavernHelper / SillyTavern / 全局 API 到沙盒 window
                win.TavernHelper = api;
                win.SillyTavern = stShim;
                win.toastr = toastr;
                win.tavern_events = TAVERN_EVENTS;
                win.iframe_events = IFRAME_EVENTS;
                if (typeof globalScope.jQuery === 'function') {
                    win.jQuery = globalScope.jQuery;
                    win.$ = globalScope.jQuery;
                }
                for (const [k, v] of Object.entries(api)) {
                    try { win[k] = v; } catch (_) {}
                }

                // 捕获沙盒内未处理错误与 console.error
                win.addEventListener('error', (ev) => {
                    const msg = ev?.error?.message || ev?.message || 'Unknown script error';
                    record.status = 'error';
                    record.error = msg;
                    scriptStatuses.set(scriptKey, { id: script.id, name: script.name, scope, status: 'error', error: msg, startedAt: record.startedAt });
                    pushLog('error', script.name || script.id, msg);
                });
                win.addEventListener('unhandledrejection', (ev) => {
                    const msg = ev?.reason?.message || String(ev?.reason || 'Unhandled promise rejection');
                    pushLog('warn', script.name || script.id, msg);
                });

                eventEmit(IFRAME_EVENTS.SCRIPT_IFRAME_RENDER_STARTED, iframeName);
                const scriptTag = doc.createElement('script');
                scriptTag.textContent = `${script.content || ''}\n//# sourceURL=tavern-helper://${encodeURIComponent(script.name || script.id)}.js`;
                doc.body.appendChild(scriptTag);

                if (record.status !== 'error') {
                    record.status = 'running';
                    scriptStatuses.set(scriptKey, { id: script.id, name: script.name, scope, status: 'running', error: '', startedAt: record.startedAt });
                    pushLog('info', script.name || script.id, '脚本已启动');
                }
                eventEmit(IFRAME_EVENTS.SCRIPT_IFRAME_RENDER_ENDED, iframeName);
            } catch (err) {
                const msg = err?.message || String(err);
                record.status = 'error';
                record.error = msg;
                scriptStatuses.set(scriptKey, { id: script.id, name: script.name, scope, status: 'error', error: msg, startedAt: record.startedAt });
                pushLog('error', script.name || script.id, msg);
            }
        };

        const reloadScriptByKey = (scriptKey) => {
            const desired = getDesiredActiveScripts();
            const target = desired.find(d => d.scriptKey === scriptKey);
            stopScriptByKey(scriptKey);
            if (target) startScriptEntry(target);
            scheduleNotify();
        };

        const syncRunningScripts = () => {
            const desired = getDesiredActiveScripts();
            const desiredKeys = new Set(desired.map(d => d.scriptKey));
            for (const existingKey of [...activeScriptFrames.keys()]) {
                if (!desiredKeys.has(existingKey)) stopScriptByKey(existingKey);
            }
            for (const entry of desired) {
                const hash = scriptHash(entry.script);
                const running = activeScriptFrames.get(entry.scriptKey);
                if (!running || running.contentHash !== hash) {
                    startScriptEntry(entry);
                } else {
                    running.script = entry.script;
                }
            }
            scheduleNotify();
        };

        const reloadAllScripts = () => {
            for (const key of [...activeScriptFrames.keys()]) stopScriptByKey(key);
            syncRunningScripts();
        };

        const destroyAll = () => {
            for (const key of [...activeScriptFrames.keys()]) stopScriptByKey(key);
            eventClearAll();
            scheduleNotify();
        };

        // --- Visible Script Buttons Collector (for Chat Preset Card & Toolbar) ---
        const getVisibleScriptButtons = () => {
            const desired = getDesiredActiveScripts();
            const out = [];
            const seen = new Set();
            for (const { scope, scriptKey, script } of desired) {
                if (!script?.button?.enabled || !Array.isArray(script.button.buttons)) continue;
                for (const btn of script.button.buttons) {
                    if (!btn || btn.visible === false || !String(btn.name || '').trim()) continue;
                    const name = String(btn.name).trim();
                    const dedupKey = `${script.id}::${name}`;
                    if (seen.has(dedupKey)) continue;
                    seen.add(dedupKey);
                    out.push({
                        name,
                        scriptId: script.id,
                        scriptName: script.name,
                        scriptKey,
                        scope
                    });
                }
            }
            return out;
        };

        const triggerScriptButton = (buttonName) => {
            const name = String(buttonName || '').trim();
            if (!name) return;
            eventEmit(getButtonEvent(name));
        };

        const getSnapshot = () => {
            const statuses = {};
            for (const [k, v] of scriptStatuses.entries()) statuses[k] = { ...v };
            const runningCount = [...scriptStatuses.values()].filter(s => s.status === 'running').length;
            const errorCount = [...scriptStatuses.values()].filter(s => s.status === 'error').length;
            return {
                statuses,
                runningCount,
                errorCount,
                buttons: getVisibleScriptButtons(),
                logs: runtimeLogs.slice(-80).reverse()
            };
        };

        const scheduleNotify = () => {
            if (typeof bridge.onStateChange !== 'function') return;
            if (stateNotifyTimer) return;
            stateNotifyTimer = setTimeout(() => {
                stateNotifyTimer = null;
                try { bridge.onStateChange(getSnapshot()); } catch (_) {}
            }, 20);
        };

        // --- Mount Global Shims on Host Window ---
        const hostApi = buildApiSurface(null);
        const hostSillyTavern = createSillyTavernShim();

        const mountToWindow = (targetWin = globalScope) => {
            if (!targetWin || typeof targetWin !== 'object') return;
            targetWin.TavernHelper = hostApi;
            targetWin.Mvu = hostApi.Mvu;
            targetWin.waitGlobalInitialized = hostApi.waitGlobalInitialized;
            targetWin.SillyTavern = hostSillyTavern;
            targetWin.toastr = toastr;
            targetWin.tavern_events = TAVERN_EVENTS;
            targetWin.iframe_events = IFRAME_EVENTS;
            // 同时挂载顶层便捷函数（兼容直接调用全局函数的脚本与控制台测试）
            const topLevelKeys = [
                'eventOn', 'eventOnce', 'eventMakeFirst', 'eventMakeLast', 'eventOnButton',
                'eventEmit', 'eventEmitAndWait', 'eventRemoveListener', 'eventClearEvent',
                'eventClearListener', 'eventClearAll', 'getButtonEvent',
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
            for (const key of topLevelKeys) {
                if (typeof hostApi[key] === 'function') targetWin[key] = hostApi[key];
            }
        };

        return {
            api: hostApi,
            SillyTavern: hostSillyTavern,
            toastr,
            TAVERN_EVENTS,
            IFRAME_EVENTS,
            mountToWindow,
            syncRunningScripts,
            reloadScriptByKey,
            reloadAllScripts,
            stopScriptByKey,
            destroyAll,
            getVisibleScriptButtons,
            triggerScriptButton,
            getSnapshot,
            clearLogs: () => { runtimeLogs.length = 0; scheduleNotify(); },
            emit: eventEmit,
            emitAndWait: eventEmitAndWait,
            triggerSlash,
            triggerSlashWithResult,
            substitudeMacros,
            getAllVariables
        };
    };

    const parseImportedTavernScriptFile = (data, fileName = '') => {
        if (!data || typeof data !== 'object') throw new Error('无法识别的酒馆脚本格式');
        // 单个 script 对象
        if (data.type === 'script' || (typeof data.content === 'string' && !Array.isArray(data.prompts))) {
            return [normalizeScriptNode({
                ...data,
                name: data.name || String(fileName || '').replace(/\.json$/i, '') || '导入脚本'
            }, 0)];
        }
        // scripts 数组或老版本二维键值数组 [["scripts", [...]], ["variables", {...}]]
        if (Array.isArray(data)) {
            const tupleScripts = data.find(item => Array.isArray(item) && item[0] === 'scripts' && Array.isArray(item[1]))?.[1];
            const sourceArr = Array.isArray(tupleScripts) ? tupleScripts : data;
            const list = sourceArr.filter(isPlainObject).map((s, i) => normalizeScriptNode(s, i));
            if (!list.length) throw new Error('文件中没有有效的脚本');
            return list;
        }
        // { scripts: [...] } 或 { extensions: { tavern_helper: ... } }
        const rawTh = data.tavern_helper || data.extensions?.tavern_helper || data.data?.extensions?.tavern_helper;
        let nested = data.scripts || rawTh?.scripts;
        if (!Array.isArray(nested) && Array.isArray(rawTh)) {
            nested = rawTh.find(item => Array.isArray(item) && item[0] === 'scripts' && Array.isArray(item[1]))?.[1];
        }
        if (Array.isArray(nested)) {
            const list = nested.filter(isPlainObject).map((s, i) => normalizeScriptNode(s, i));
            if (!list.length) throw new Error('文件中没有有效的脚本');
            return list;
        }
        throw new Error('无法识别的酒馆助手脚本格式（需为单脚本 JSON、脚本数组或含 tavern_helper.scripts 的文件）');
    };

    globalScope.RPHubTavernHelper = Object.freeze({
        TAVERN_EVENTS,
        IFRAME_EVENTS,
        DEFAULT_TAVERN_HELPER_CONFIG,
        normalizeScriptNode,
        normalizeTavernHelperConfig,
        flattenScriptTree,
        findScriptInTree,
        toSillyTavernRegex,
        toTavernRegex,
        fromTavernRegexToRpHub,
        parseRegexFromString,
        parseRangeIndices,
        parseImportedTavernScriptFile,
        createRuntime
    });
})(typeof window !== 'undefined' ? window : globalThis);
