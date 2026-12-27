// 世界书（Lorebook）高阶触发引擎（兼容浏览器 ES Module 与 Node 测试）。
// 支持：
//   - 主关键词 + 正则匹配 + 大小写敏感 / 全词匹配
//   - 次级关键词逻辑（AND ANY / NOT ALL / NOT ANY / AND ALL）
//   - 递归扫描（全局开关、最大步数、excludeRecursion / preventRecursion / delayUntilRecursion）
//     * 递归阶段主词扫描上一轮新增正文，次级词允许结合当前聊天上下文与递归正文评估
//   - 定时效果（Delay 延迟 / Sticky 粘性 / Cooldown 冷却）
//     * 使用与最终触发完全统一的前向评估流程（包含概率、递归、延迟与 Token 预算裁剪）
//   - Token 预算上限（按优先级纳入；ignoreBudget 豁免裁剪且不消耗普通条目的预算池）

export const SELECTIVE_LOGIC = Object.freeze({
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3
});

export const SELECTIVE_LOGIC_OPTIONS = Object.freeze([
    { value: 0, label: '包含任一次级词 (AND ANY)' },
    { value: 1, label: '不含全部次级词 (NOT ALL)' },
    { value: 2, label: '不含任一次级词 (NOT ANY)' },
    { value: 3, label: '包含全部次级词 (AND ALL)' }
]);

const toNonNegativeNumber = (value, fallback = 0) => {
    if (value === null || value === undefined || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : fallback;
};

const toNonNegativeInt = (value, fallback = 0) => Math.floor(toNonNegativeNumber(value, fallback));

export const normalizeSelectiveLogic = (value) => {
    if (typeof value === 'string') {
        const lower = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (lower === 'and_any' || lower === '0') return SELECTIVE_LOGIC.AND_ANY;
        if (lower === 'not_all' || lower === '1') return SELECTIVE_LOGIC.NOT_ALL;
        if (lower === 'not_any' || lower === '2') return SELECTIVE_LOGIC.NOT_ANY;
        if (lower === 'and_all' || lower === '3') return SELECTIVE_LOGIC.AND_ALL;
    }
    const num = Number(value);
    if (num === 1 || num === 2 || num === 3) return num;
    return SELECTIVE_LOGIC.AND_ANY;
};

export const estimateLorebookTokens = (text) => {
    const raw = String(text || '');
    if (!raw) return 0;
    let cjkChars = 0;
    let otherChars = 0;
    for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (
            (code >= 0x4e00 && code <= 0x9fff) ||
            (code >= 0x3400 && code <= 0x4dbf) ||
            (code >= 0x3000 && code <= 0x30ff) ||
            (code >= 0xac00 && code <= 0xd7af) ||
            (code >= 0xff00 && code <= 0xffef)
        ) {
            cjkChars += 1;
        } else {
            otherChars += 1;
        }
    }
    return Math.max(1, Math.ceil(cjkChars * 0.75 + otherChars * 0.3));
};

const escapeRegexLiteral = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const createWorldInfoRegex = (pattern, { caseSensitive = false } = {}) => {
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

// 同一段扫描文本要和大量世界书关键词逐个比对，小写结果只算一次。
let lowerCaseCache = { text: '', lower: '' };

export const worldInfoKeyMatchesText = (entry, key, text) => {
    const rawKey = String(key || '').trim();
    const rawText = String(text || '');
    if (!rawKey || !rawText) return false;
    const caseSensitive = Boolean(entry?.caseSensitive);
    const matchWholeWords = Boolean(entry?.matchWholeWords);

    if (!entry?.useRegex) {
        if (matchWholeWords && /^[A-Za-z0-9_]+(?:[\s-][A-Za-z0-9_]+)*$/.test(rawKey)) {
            const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegexLiteral(rawKey)}(?![A-Za-z0-9_])`, caseSensitive ? '' : 'i');
            return re.test(rawText);
        }
        if (caseSensitive) {
            return rawText.includes(rawKey);
        }
        if (lowerCaseCache.text !== rawText) {
            lowerCaseCache = { text: rawText, lower: rawText.toLowerCase() };
        }
        return lowerCaseCache.lower.includes(rawKey.toLowerCase());
    }

    try {
        return createWorldInfoRegex(rawKey, { caseSensitive }).test(rawText);
    } catch (_) {
        if (typeof console !== 'undefined' && console.warn) {
            console.warn(`Invalid world info regex: ${rawKey}`);
        }
        return false;
    }
};

const cleanKeyList = (keys) => (Array.isArray(keys) ? keys : [])
    .map(key => String(key || '').trim())
    .filter(Boolean);

export const evaluateEntryKeysAgainstText = (entry, primaryText, secondaryText = primaryText) => {
    const primaryKeys = cleanKeyList(entry?.keys);
    if (!primaryKeys.length || !primaryText) return null;

    const matchedPrimary = primaryKeys.filter(key => worldInfoKeyMatchesText(entry, key, primaryText));
    if (!matchedPrimary.length) return null;

    const secondaryKeys = cleanKeyList(entry?.secondaryKeys);
    const useSelective = secondaryKeys.length > 0 && entry?.selective !== false;
    if (!useSelective) {
        return {
            score: matchedPrimary.length,
            matchedKeys: [...new Set(matchedPrimary)]
        };
    }

    const secTarget = String(secondaryText || '');
    const matchedSecondary = secondaryKeys.filter(key => worldInfoKeyMatchesText(entry, key, secTarget));
    const logic = normalizeSelectiveLogic(entry?.selectiveLogic);
    let passed = false;
    if (logic === SELECTIVE_LOGIC.AND_ANY) {
        passed = matchedSecondary.length > 0;
    } else if (logic === SELECTIVE_LOGIC.NOT_ALL) {
        passed = matchedSecondary.length < secondaryKeys.length;
    } else if (logic === SELECTIVE_LOGIC.NOT_ANY) {
        passed = matchedSecondary.length === 0;
    } else if (logic === SELECTIVE_LOGIC.AND_ALL) {
        passed = matchedSecondary.length === secondaryKeys.length;
    }
    if (!passed) return null;

    return {
        score: matchedPrimary.length + matchedSecondary.length,
        matchedKeys: [...new Set([...matchedPrimary, ...matchedSecondary])]
    };
};

// 统一归一化为非负整数，避免小数 scanDepth 导致索引越界或分支结果不一致。
const resolveScanDepthForEntry = (entry, settings) => {
    const rawScanDepth = toNonNegativeInt(entry?.scanDepth ?? settings?.scanDepth, 0);
    const maxScanDepth = toNonNegativeInt(settings?.maxDepth, 0);
    return maxScanDepth > 0 ? Math.min(rawScanDepth, maxScanDepth) : rawScanDepth;
};

const getSliceText = (chatMessages, endLen, scanDepth) => {
    const depth = Math.floor(scanDepth);
    if (depth <= 0 || endLen <= 0) return '';
    const start = Math.max(0, endLen - depth);
    let out = '';
    for (let i = start; i < endLen; i += 1) {
        if (i > start) out += '\n';
        out += chatMessages[i]?.content || '';
    }
    return out;
};

// 历史步确定性哈希伪随机，保证相同分支消息重放定时状态稳定可复现。
const deterministicUnitRandom = (entryIndex, stepLen, contentSalt = '') => {
    let hash = (2166136261 ^ (entryIndex * 16777619) ^ (stepLen * 2246822519)) >>> 0;
    const str = String(contentSalt || '').slice(0, 64);
    for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return (hash >>> 0) / 4294967296;
};

const evaluateSingleStep = ({
    activeEntries,
    chatMessages,
    stepLen,
    settings,
    timedStates,
    random,
    hasCustomRandom,
    hasTimedEntries,
    isHistoricalStep
}) => {
    const triggerMap = new Map();
    const scanTexts = new Map();
    const probabilityResults = new Map();

    const getScanText = (depth) => {
        if (!scanTexts.has(depth)) {
            scanTexts.set(depth, getSliceText(chatMessages, stepLen, depth));
        }
        return scanTexts.get(depth);
    };

    const passesProbability = (entry, entryIndex) => {
        const probability = Math.min(100, toNonNegativeNumber(entry?.probability, 100));
        if (entry?.useProbability === false || probability >= 100) return true;
        if (probability <= 0) return false;
        if (!probabilityResults.has(entry)) {
            // 当本世界书存在定时条目（Sticky / Cooldown）且未提供自定义 random 时，
            // 让所有参与该轮递归与预算评估的概率条目在历史步与当前步统一使用确定性步进伪随机，
            // 防止普通概率父条目或预算竞争条目在当前步与回放步结果漂移从而产生幽灵粘性。
            const useDeterministic = !hasCustomRandom && (isHistoricalStep || hasTimedEntries);
            const roll = useDeterministic
                ? deterministicUnitRandom(entryIndex, stepLen, chatMessages[stepLen - 1]?.content)
                : random();
            probabilityResults.set(entry, roll * 100 < probability);
        }
        return probabilityResults.get(entry) === true;
    };

    const passesDelay = (entry) => {
        const delay = toNonNegativeInt(entry?.delay, 0);
        return delay <= 0 || stepLen >= delay;
    };

    const newlyTriggered = [];
    activeEntries.forEach((entry, entryIndex) => {
        const state = timedStates.get(entry) || { stickyLeft: 0, cooldownLeft: 0 };

        if (entry.constant) {
            if (!passesDelay(entry)) return;
            triggerMap.set(entry, { score: Infinity, matchedKeys: ['常驻 (Constant)'], recursiveStep: 0 });
            newlyTriggered.push(entry);
            return;
        }

        if (state.stickyLeft > 0) {
            triggerMap.set(entry, { score: 1, matchedKeys: ['粘性延续 (Sticky)'], recursiveStep: 0, sticky: true });
            newlyTriggered.push(entry);
            return;
        }

        if (state.cooldownLeft > 0) return;
        if (!passesDelay(entry)) return;
        if (entry.delayUntilRecursion) return;

        const scanDepth = resolveScanDepthForEntry(entry, settings);
        const keys = cleanKeyList(entry.keys);
        if (scanDepth === 0 || keys.length === 0) return;

        const scanText = getScanText(scanDepth);
        const match = evaluateEntryKeysAgainstText(entry, scanText, scanText);
        if (match && passesProbability(entry, entryIndex)) {
            triggerMap.set(entry, { ...match, recursiveStep: 0 });
            newlyTriggered.push(entry);
        }
    });

    // 递归扫描阶段：主关键词只扫上一轮新增正文，次级词可结合当前聊天上下文 + 递归正文判断。
    const recursiveEnabled = settings?.recursive !== false;
    const configuredMaxSteps = toNonNegativeInt(settings?.maxRecursionSteps, 3);
    const maxSteps = recursiveEnabled ? (configuredMaxSteps > 0 ? Math.min(20, configuredMaxSteps) : 10) : 0;

    let frontier = newlyTriggered;
    for (let step = 1; step <= maxSteps && frontier.length > 0; step += 1) {
        const recursionBuffer = frontier
            .filter(entry => !entry?.preventRecursion)
            .map(entry => String(entry?.content || '').trim())
            .filter(Boolean)
            .join('\n');
        if (!recursionBuffer) break;

        const nextFrontier = [];
        activeEntries.forEach((entry, entryIndex) => {
            if (triggerMap.has(entry)) return;
            if (entry.constant || entry.excludeRecursion) return;
            const state = timedStates.get(entry) || { stickyLeft: 0, cooldownLeft: 0 };
            if (state.cooldownLeft > 0) return;
            if (!passesDelay(entry)) return;

            const keys = cleanKeyList(entry.keys);
            if (!keys.length) return;

            const scanDepth = resolveScanDepthForEntry(entry, settings);
            const chatContext = scanDepth > 0 ? getScanText(scanDepth) : '';
            const secondaryContext = chatContext ? `${chatContext}\n${recursionBuffer}` : recursionBuffer;
            const match = evaluateEntryKeysAgainstText(entry, recursionBuffer, secondaryContext);
            if (match && passesProbability(entry, entryIndex)) {
                triggerMap.set(entry, {
                    score: match.score,
                    matchedKeys: match.matchedKeys.map(k => `${k} (递归#${step})`),
                    recursiveStep: step
                });
                nextFrontier.push(entry);
            }
        });
        frontier = nextFrontier;
    }

    // 优先级排序：常驻优先，其次 order 降序
    const prioritizedEntries = [...triggerMap.keys()].sort((a, b) => {
        if (a.constant && !b.constant) return -1;
        if (!a.constant && b.constant) return 1;
        return (Number(b.order) || 0) - (Number(a.order) || 0);
    });

    // Token 预算控制（0 表示不限制；ignoreBudget 免裁剪且不侵占普通条目预算池）
    const tokenBudget = toNonNegativeInt(settings?.tokenBudget, 0);
    let usedTokens = 0;
    let usedBudgetedTokens = 0;
    const resolvedEntries = [];
    const budgetDropped = [];

    for (const entry of prioritizedEntries) {
        const tokens = estimateLorebookTokens(entry.content);
        if (tokenBudget <= 0) {
            usedTokens += tokens;
            resolvedEntries.push(entry);
        } else if (entry.ignoreBudget) {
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

// Keep only the most recent branches. Store immutable text and timer counters, never
// mutable message/entry objects (MVU may produce fresh entries on every generation).
const branchTimers = new Map();
const MAX_CACHED_BRANCHES = 4;
const MAX_CACHED_CHARS = 4 * 1024 * 1024;
const advanceTimers = (timers, timedStates, triggered) => {
    for (const { entry, sticky, cooldown } of timers) {
        const state = timedStates.get(entry);
        if (state.stickyLeft > 0) {
            state.stickyLeft--;
            if (!state.stickyLeft) state.cooldownLeft = cooldown;
        } else if (state.cooldownLeft > 0) {
            state.cooldownLeft--;
        } else if (triggered.has(entry)) {
            if (sticky > 1) state.stickyLeft = sticky - 1;
            else state.cooldownLeft = cooldown;
        }
    }
};

export const resolveWorldInfoEntries = (entries, messages, settings = {}, options = {}) => {
    const activeEntries = (Array.isArray(entries) ? entries : []).filter(entry => entry?.enabled !== false);
    const chatMessages = Array.isArray(messages) ? messages : [];
    const hasCustomRandom = typeof options.random === 'function';
    const random = hasCustomRandom ? options.random : Math.random;

    const messageCount = chatMessages.length;
    const timers = [];
    for (const entry of activeEntries) {
        if (entry.constant) continue;
        const sticky = toNonNegativeInt(entry.sticky, 0);
        const cooldown = toNonNegativeInt(entry.cooldown, 0);
        if (sticky || cooldown) timers.push({ entry, sticky, cooldown });
    }
    const hasTimedEntries = timers.length > 0;
    const timedStates = new Map();
    const scope = options.cacheScope;
    let cache, beforeFinal;
    const snapshot = () => timers.map(({ entry }) => ({ ...timedStates.get(entry) }));
    if (hasTimedEntries) {
        let firstStep = 1, counters;
        if (scope && !hasCustomRandom && messageCount) {
            const previous = branchTimers.get(scope);
            branchTimers.delete(scope);
            const signature = JSON.stringify([activeEntries, settings]);
            const texts = chatMessages.map(m => String(m?.content || ''));
            if (signature.length + texts.reduce((sum, text) => sum + text.length, 0) <= MAX_CACHED_CHARS) {
                cache = { signature, texts };
                // Check the entire processed prefix. Same-length edits, undo, rollover
                // and rule changes must run the original deterministic replay.
                if (previous?.signature === signature && previous.texts.length <= messageCount &&
                    previous.texts.every((text, i) => text === texts[i])) {
                    const repeated = previous.texts.length === messageCount;
                    firstStep = repeated ? messageCount : previous.texts.length + 1;
                    counters = repeated ? previous.beforeFinal : previous.afterFinal;
                }
            }
        }
        timers.forEach(({ entry }, i) => {
            timedStates.set(entry, counters?.[i] ?? { stickyLeft: 0, cooldownLeft: 0 });
        });
        for (let stepLen = firstStep; stepLen < messageCount; stepLen += 1) {
            const stepResult = evaluateSingleStep({
                activeEntries,
                chatMessages,
                stepLen,
                settings,
                timedStates,
                random,
                hasCustomRandom,
                hasTimedEntries,
                isHistoricalStep: true
            });
            advanceTimers(timers, timedStates, stepResult.triggerMap);
        }
        if (cache) beforeFinal = snapshot();
    }

    const finalStep = evaluateSingleStep({
        activeEntries,
        chatMessages,
        stepLen: messageCount,
        settings,
        timedStates,
        random,
        hasCustomRandom,
        hasTimedEntries,
        isHistoricalStep: false
    });

    if (cache) {
        advanceTimers(timers, timedStates, finalStep.triggerMap);
        branchTimers.set(scope, { ...cache, beforeFinal, afterFinal: snapshot() });
        if (branchTimers.size > MAX_CACHED_BRANCHES) branchTimers.delete(branchTimers.keys().next().value);
    }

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
