// ACP 本地脱敏用量账本与方案 C 自适应缓存保鲜估算（纯 node:*，零第三方依赖）。
//
// 职责：
//   1. 本地脱敏用量账本（<dataDir>/acp-usage-ledger.json）的原子持久化、滚动上限与按日归档；
//      只落盘数值与脱敏元数据，绝不写入任何 prompt / reply / secret / token 正文。
//   2. 纯函数周期聚合（today / 7d / 30d / all）：汇总、三色比例、按小时/按天趋势桶、
//      平均 TTFT、平均 tok/s、会话复用率、按模型/按会话排行。
//   3. 方案 C 基于本机账本的自适应缓存保鲜估算（computeModelCacheFreshness）。

import fs from 'node:fs';
import path from 'node:path';

export const MAX_LEDGER_RECORDS = 500;
export const MAX_DAILY_ARCHIVE_DAYS = 1095;
export const LEDGER_FILE_NAME = 'acp-usage-ledger.json';
export const ACP_USAGE_LEDGER_VERSION = 1;
export const CHAT_LABEL_MAX_LENGTH = 48;
export const UNNAMED_CHAT_LABEL = '未命名会话';
export const SHORT_SESSION_ID_MAX_LENGTH = 12;
export const DEFAULT_USAGE_PERIOD = 'today';

const FRESHNESS_GAP_MIN_SEC = 120;
const FRESHNESS_GAP_MAX_SEC = 7200;
const FRESHNESS_MIN_TOTAL_INPUT_TOKENS = 5000;
const FRESHNESS_DROP_HIT_RATE = 0.15;
const FRESHNESS_HELD_HIT_RATE = 0.7;
const FRESHNESS_PREV_WARM_HIT_RATE = 0.5;
const FRESHNESS_MIN_INPUT_RETENTION_RATIO = 0.75;
const FRESHNESS_PROVEN_BAND_MIN_HELD = 2;
const FRESHNESS_PROVEN_BAND_HOLD_RATE = 0.65;
const FRESHNESS_PROVEN_BAND_LOWER_RATIO = 0.25;
const FRESHNESS_MAX_OBSERVED_GAP_SEC = 86_400;

const REFERENCE_TTL_HYDROGEN_CLAUDE_SEC = 300;
const REFERENCE_TTL_NEON_SEC = 1800;

const ARCHIVE_DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ARCHIVE_HOUR_KEY_PATTERN = /^(?:[01]\d|2[0-3])$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const SENSITIVE_LABEL_PATTERNS = [
    /\bbearer\b/i,
    /\bsk-[A-Za-z0-9_-]{6,}/,
    /\bapi[\s_-]?key\b/i,
    /\b(?:access|refresh|auth|id)?[\s_-]?token\b/i,
    /\bsecret\b/i,
    /\bpassw(?:or)?d\b/i,
    /\bauthorization\b/i,
    /\bcookie\b/i,
    /\bya29\.[A-Za-z0-9._-]{10,}/,
    /\b1\/\/[A-Za-z0-9._-]{10,}/,
    /\bgh[pousr]_[A-Za-z0-9]{10,}/,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    /[A-Za-z0-9_-]{32,}/
];

const nonNegativeInt = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    return Math.trunc(numeric);
};

const nullablePositiveNumber = (value) => {
    if (value === null || value === undefined) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return Math.trunc(numeric);
};

const positiveIntOrNull = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.trunc(numeric);
};

const normalizePositiveInt = (value, fallback) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
    return Math.trunc(numeric);
};

const round1 = (value) => {
    if (!Number.isFinite(value)) return 0;
    return Math.round(value * 10) / 10;
};

const nullableRate = (value) => {
    if (value === null || value === undefined) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return round1(numeric);
};

const normalizeModelId = (raw) => {
    if (typeof raw !== 'string') return '';
    const value = raw.trim();
    if (!value) return '';
    return MODEL_ID_PATTERN.test(value) ? value : value.slice(0, 128);
};

export const normalizeUsagePeriod = (raw) => {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (value === 'today') return 'today';
    if (value === '7d') return '7d';
    if (value === '30d') return '30d';
    if (value === 'all') return 'all';
    return DEFAULT_USAGE_PERIOD;
};

export const sanitizeChatLabel = (raw) => {
    if (typeof raw !== 'string') return UNNAMED_CHAT_LABEL;
    const flattened = raw
        .replace(/[\u0000-\u001F\u007F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!flattened) return UNNAMED_CHAT_LABEL;
    if (SENSITIVE_LABEL_PATTERNS.some((pattern) => pattern.test(flattened))) {
        return UNNAMED_CHAT_LABEL;
    }
    const truncated = flattened.slice(0, CHAT_LABEL_MAX_LENGTH).trim();
    return truncated || UNNAMED_CHAT_LABEL;
};

export const sanitizeShortSessionId = (raw) => {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]/g, '');
    return cleaned.slice(0, SHORT_SESSION_ID_MAX_LENGTH);
};

export const computeTokensPerSec = (outputTokens, thoughtTokens, generationMs, elapsedMs) => {
    const numerator = nonNegativeInt(outputTokens) + nonNegativeInt(thoughtTokens);
    if (numerator <= 0) return null;
    const minimumDenominatorMs = 50;
    let denominator = Number(generationMs);
    if (!Number.isFinite(denominator) || denominator < minimumDenominatorMs) {
        denominator = Number(elapsedMs);
    }
    if (!Number.isFinite(denominator) || denominator < minimumDenominatorMs) {
        return null;
    }
    return round1(numerator / (denominator / 1000));
};

export const computeCacheHitRate = (uncachedInputTokens, cachedReadTokens) => {
    const cachedRead = nonNegativeInt(cachedReadTokens);
    const input = nonNegativeInt(uncachedInputTokens);
    const denominator = input + cachedRead;
    if (denominator <= 0) return null;
    const percent = (cachedRead / denominator) * 100;
    if (!Number.isFinite(percent)) return null;
    return round1(Math.min(100, Math.max(0, percent)));
};

export const resolveReferenceCacheTtlSec = (modelId) => {
    const value = String(modelId ?? '').trim().toLowerCase();
    if (!value) return null;
    if (value.includes('hydrogen') || value.includes('claude')) {
        return REFERENCE_TTL_HYDROGEN_CLAUDE_SEC;
    }
    if (value.includes('neon')) return REFERENCE_TTL_NEON_SEC;
    return null;
};

const percentile = (sortedAsc, p) => {
    if (sortedAsc.length === 0) return 0;
    const ratio = Math.min(1, Math.max(0, p));
    const index = Math.min(
        sortedAsc.length - 1,
        Math.max(0, Math.ceil(ratio * sortedAsc.length) - 1)
    );
    return sortedAsc[index] ?? 0;
};

const clampFreshnessSec = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return FRESHNESS_GAP_MIN_SEC;
    return Math.min(
        FRESHNESS_GAP_MAX_SEC,
        Math.max(FRESHNESS_GAP_MIN_SEC, Math.floor(numeric))
    );
};

const normalizeLastTurnAt = (value) => {
    if (value === null || value === undefined) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.trunc(numeric);
};

const computeObservedIdleGapSec = (prev, curr) => {
    const wallGapMs = Number(curr.ts) - Number(prev.ts);
    if (!Number.isFinite(wallGapMs) || wallGapMs <= 0) return 0;
    const currElapsedMs = nonNegativeInt(curr.elapsedMs);
    const effectiveMs = currElapsedMs > 0 && currElapsedMs < wallGapMs
        ? wallGapMs - currElapsedMs
        : wallGapMs;
    return effectiveMs / 1000;
};

const findProvenSafeHeldSec = (sortedHeld, sortedDrops) => {
    if (sortedHeld.length < FRESHNESS_PROVEN_BAND_MIN_HELD) return 0;
    for (let i = sortedHeld.length - 1; i >= 0; i -= 1) {
        const candidate = sortedHeld[i] ?? 0;
        if (candidate <= 0) continue;
        const bandLow = candidate * FRESHNESS_PROVEN_BAND_LOWER_RATIO;
        let heldInBand = 0;
        for (const h of sortedHeld) {
            if (h >= bandLow && h <= candidate) heldInBand += 1;
        }
        if (heldInBand < FRESHNESS_PROVEN_BAND_MIN_HELD) continue;
        let dropsInBand = 0;
        for (const d of sortedDrops) {
            if (d >= bandLow && d <= candidate) dropsInBand += 1;
        }
        const bandHoldRate = heldInBand / (heldInBand + dropsInBand);
        if (bandHoldRate >= FRESHNESS_PROVEN_BAND_HOLD_RATE) {
            return candidate;
        }
    }
    return 0;
};

const convergeSafeTtlWithDropBound = (dropBound, safeAnchor, reference) => {
    const cap = Math.floor(dropBound * 0.85);
    if (safeAnchor > 0) {
        const refFloor = reference !== null ? Math.min(cap, reference) : 0;
        return Math.min(dropBound, Math.max(safeAnchor, refFloor));
    }
    if (reference !== null) {
        return Math.min(cap, reference);
    }
    return cap;
};

/**
 * 方案 C：基于本机脱敏账本，自适应估算某模型的缓存安全保鲜时长（零 IO、只读）。
 */
export const computeModelCacheFreshness = (records, modelId, activeSessionLastTurnAt) => {
    const lastTurnAt = normalizeLastTurnAt(activeSessionLastTurnAt);
    const wantedModel = normalizeModelId(modelId).toLowerCase();
    const reference = resolveReferenceCacheTtlSec(modelId);

    const sameModel = (Array.isArray(records) ? records.slice() : [])
        .filter((record) => record && typeof record === 'object')
        .filter((record) => !wantedModel || String(record.modelId ?? '').trim().toLowerCase() === wantedModel)
        .filter((record) => Number.isFinite(Number(record.ts)) && Number(record.ts) > 0)
        .sort((left, right) => Number(left.ts) - Number(right.ts) || Number(left.id) - Number(right.id));

    const rawDropGaps = [];
    const heldGaps = [];

    for (let index = 1; index < sameModel.length; index += 1) {
        const prev = sameModel[index - 1];
        const curr = sameModel[index];
        if (!prev || !curr) continue;

        const prevSession = String(prev.shortSessionId ?? '').trim();
        const currSession = String(curr.shortSessionId ?? '').trim();
        if (!prevSession || !currSession || prevSession !== currSession) continue;

        const prevChat = String(prev.chatLabel ?? '').trim();
        const currChat = String(curr.chatLabel ?? '').trim();
        if (
            prevChat && currChat
            && prevChat !== UNNAMED_CHAT_LABEL && currChat !== UNNAMED_CHAT_LABEL
            && prevChat !== currChat
        ) {
            continue;
        }

        if (curr.sessionRecreated === true || curr.turnMode === 'full' || curr.prefixChanged === true) {
            continue;
        }

        const gapSec = computeObservedIdleGapSec(prev, curr);
        if (!Number.isFinite(gapSec) || gapSec <= 0 || gapSec > FRESHNESS_MAX_OBSERVED_GAP_SEC) continue;

        const prevCached = nonNegativeInt(prev.cachedReadTokens);
        const currCached = nonNegativeInt(curr.cachedReadTokens);
        const prevTotalIn = nonNegativeInt(prev.inputTokens) + prevCached;
        const currTotalIn = nonNegativeInt(curr.inputTokens) + currCached;
        if (prevTotalIn < FRESHNESS_MIN_TOTAL_INPUT_TOKENS || currTotalIn < FRESHNESS_MIN_TOTAL_INPUT_TOKENS) {
            continue;
        }

        const currHitRate = currCached / currTotalIn;
        if (currHitRate >= FRESHNESS_HELD_HIT_RATE) {
            heldGaps.push(gapSec);
            continue;
        }

        if (currCached === 0 || currHitRate < FRESHNESS_DROP_HIT_RATE) {
            if (gapSec < FRESHNESS_GAP_MIN_SEC) continue;
            if (currTotalIn < prevTotalIn * FRESHNESS_MIN_INPUT_RETENTION_RATIO) continue;

            const prevHitRate = prevCached / prevTotalIn;
            const prevWasWarm = prevCached > 0 && prevHitRate >= FRESHNESS_PREV_WARM_HIT_RATE;
            if (prevWasWarm) {
                rawDropGaps.push(gapSec);
                continue;
            }
            if (reference !== null && gapSec > reference) {
                rawDropGaps.push(gapSec);
            }
        }
    }

    const sortedRawDrops = rawDropGaps.slice().sort((a, b) => a - b);
    const sortedHeld = heldGaps.slice().sort((a, b) => a - b);
    const maxHeld = sortedHeld.length > 0 ? sortedHeld[sortedHeld.length - 1] : 0;

    const provenSafeHeld = findProvenSafeHeldSec(sortedHeld, sortedRawDrops);
    const sortedDrops = provenSafeHeld > 0
        ? sortedRawDrops.filter((gap) => gap >= provenSafeHeld)
        : sortedRawDrops;
    const sampleCount = sortedHeld.length + sortedDrops.length;

    let estimatedTtlSec = null;
    let ttlSource = 'unknown';

    if (sortedDrops.length >= 2) {
        const dropBound = percentile(sortedDrops, 0.25);
        const heldBelowDrop = sortedHeld.filter((gap) => gap <= dropBound);
        const maxHeldBelow = heldBelowDrop.length > 0 ? heldBelowDrop[heldBelowDrop.length - 1] : 0;
        const safeAnchor = provenSafeHeld > 0 && provenSafeHeld <= dropBound ? provenSafeHeld : maxHeldBelow;
        estimatedTtlSec = clampFreshnessSec(convergeSafeTtlWithDropBound(dropBound, safeAnchor, reference));
        ttlSource = 'measured';
    } else if (sortedDrops.length === 1 && sortedHeld.length >= 2) {
        const drop = sortedDrops[0];
        const heldBelowDrop = sortedHeld.filter((gap) => gap < drop);
        const maxHeldBelowDrop = heldBelowDrop.length > 0 ? heldBelowDrop[heldBelowDrop.length - 1] : 0;
        const anchorHeld = provenSafeHeld > 0 && provenSafeHeld < drop ? provenSafeHeld : maxHeldBelowDrop;
        estimatedTtlSec = clampFreshnessSec(convergeSafeTtlWithDropBound(drop, anchorHeld, reference));
        ttlSource = 'measured';
    } else if (sortedHeld.length >= 3 && maxHeld > 0) {
        const secondMaxHeld = sortedHeld[sortedHeld.length - 2] ?? maxHeld;
        const measuredHeldSec = provenSafeHeld > 0 ? provenSafeHeld : secondMaxHeld;
        const base = reference ?? 0;
        estimatedTtlSec = Math.min(FRESHNESS_GAP_MAX_SEC, Math.max(base, Math.floor(measuredHeldSec)));
        ttlSource = 'measured';
    } else if (reference !== null) {
        estimatedTtlSec = reference;
        ttlSource = 'reference';
    }

    return { lastTurnAt, estimatedTtlSec, ttlSource, sampleCount };
};

// 时间辅助函数
const startOfLocalDay = (ms) => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
};
const shiftLocalDays = (ms, deltaDays) => {
    const d = new Date(ms);
    d.setDate(d.getDate() + deltaDays);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
};
const shiftLocalHours = (ms, deltaHours) => {
    const d = new Date(ms);
    d.setHours(d.getHours() + deltaHours, 0, 0, 0);
    return d.getTime();
};
const pad2 = (v) => String(v).padStart(2, '0');
const hourKey = (ms) => pad2(new Date(ms).getHours());
const hourLabel = (ms) => `${hourKey(ms)}时`;
const dayKey = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const dayLabel = (ms) => {
    const d = new Date(ms);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const periodStartMs = (period, todayStart) => {
    if (period === 'today') return todayStart;
    if (period === '7d') return shiftLocalDays(todayStart, -6);
    if (period === '30d') return shiftLocalDays(todayStart, -29);
    return Number.NEGATIVE_INFINITY;
};

const filterRecordsByPeriod = (records, period, todayStart, nowMs) => {
    const start = periodStartMs(period, todayStart);
    const out = [];
    for (const record of records) {
        if (!record) continue;
        const ts = Number(record.ts);
        if (!Number.isFinite(ts)) continue;
        if (ts < start) continue;
        if (period !== 'all' && ts > nowMs) continue;
        out.push(record);
    }
    return out;
};

const filterArchivedDays = (archivedDays, period, todayStart) => {
    if (!Array.isArray(archivedDays) || !archivedDays.length) return [];
    const todayKey = dayKey(todayStart);
    const startKey = period === 'today'
        ? todayKey
        : period === '7d'
            ? dayKey(shiftLocalDays(todayStart, -6))
            : period === '30d'
                ? dayKey(shiftLocalDays(todayStart, -29))
                : '';
    const out = [];
    for (const bucket of archivedDays) {
        if (!bucket || typeof bucket.date !== 'string') continue;
        if (!ARCHIVE_DATE_KEY_PATTERN.test(bucket.date)) continue;
        if (bucket.calls <= 0 && bucket.totalTokens <= 0) continue;
        if (period !== 'all' && (bucket.date < startKey || bucket.date > todayKey)) continue;
        out.push(bucket);
    }
    return out;
};

const foldRecordIntoDailyArchive = (archive, record) => {
    const ts = Number(record?.ts);
    if (!Number.isFinite(ts) || ts <= 0) return;
    const date = dayKey(ts);
    let bucket = archive.get(date);
    if (!bucket) {
        bucket = {
            date,
            calls: 0,
            totalTokens: 0,
            inputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            outputTokens: 0,
            thoughtTokens: 0,
            hourly: {},
            byModel: {},
            byChat: {}
        };
        archive.set(date, bucket);
    }
    const total = nonNegativeInt(record.totalTokens);
    const input = nonNegativeInt(record.inputTokens);
    const cachedRead = nonNegativeInt(record.cachedReadTokens);
    const cachedWrite = nonNegativeInt(record.cachedWriteTokens);
    const output = nonNegativeInt(record.outputTokens);
    const thought = nonNegativeInt(record.thoughtTokens);

    bucket.calls += 1;
    bucket.totalTokens += total;
    bucket.inputTokens += input;
    bucket.cachedReadTokens += cachedRead;
    bucket.cachedWriteTokens += cachedWrite;
    bucket.outputTokens += output;
    bucket.thoughtTokens += thought;

    const hour = hourKey(ts);
    if (!bucket.hourly) bucket.hourly = {};
    const h = bucket.hourly[hour] ?? { totalTokens: 0, calls: 0 };
    h.totalTokens += total;
    h.calls += 1;
    bucket.hourly[hour] = h;

    const rate = Number(record.tokensPerSec);
    const validRate = Number.isFinite(rate) && rate > 0 ? rate : 0;
    const addRank = (map, rawKey) => {
        const existing = map[rawKey] ?? {
            totalTokens: 0,
            calls: 0,
            inputTokens: 0,
            cachedReadTokens: 0,
            rateSum: 0,
            rateCount: 0
        };
        existing.totalTokens += total;
        existing.calls += 1;
        existing.inputTokens += input;
        existing.cachedReadTokens += cachedRead;
        if (validRate > 0) {
            existing.rateSum = round1(existing.rateSum + validRate);
            existing.rateCount += 1;
        }
        map[rawKey] = existing;
    };
    const modelKey = typeof record.modelId === 'string' && record.modelId.trim()
        ? normalizeModelId(record.modelId)
        : 'unknown';
    addRank(bucket.byModel, modelKey || 'unknown');
    const chatKey = typeof record.chatLabel === 'string' && record.chatLabel.trim()
        ? sanitizeChatLabel(record.chatLabel)
        : UNNAMED_CHAT_LABEL;
    addRank(bucket.byChat, chatKey);
};

const pruneDailyArchive = (archive) => {
    if (archive.size <= MAX_DAILY_ARCHIVE_DAYS) return;
    const sortedDates = Array.from(archive.keys()).sort();
    const removeCount = sortedDates.length - MAX_DAILY_ARCHIVE_DAYS;
    for (let i = 0; i < removeCount; i += 1) {
        if (sortedDates[i]) archive.delete(sortedDates[i]);
    }
};

const buildTrendSkeleton = (period, todayStart, nowMs, records, archivedDays = []) => {
    if (period === 'today') {
        const buckets = [];
        const lastHour = new Date(nowMs);
        lastHour.setMinutes(0, 0, 0);
        const lastHourMs = lastHour.getTime();
        for (let cursor = todayStart; cursor <= lastHourMs; cursor = shiftLocalHours(cursor, 1)) {
            buckets.push({ key: hourKey(cursor), label: hourLabel(cursor), totalTokens: 0, calls: 0 });
        }
        return { granularity: 'hour', buckets };
    }
    if (period === '7d' || period === '30d') {
        const spanDays = period === '7d' ? 7 : 30;
        const buckets = [];
        let cursor = shiftLocalDays(todayStart, -(spanDays - 1));
        for (let i = 0; i < spanDays; i += 1) {
            buckets.push({ key: dayKey(cursor), label: dayLabel(cursor), totalTokens: 0, calls: 0 });
            cursor = shiftLocalDays(cursor, 1);
        }
        return { granularity: 'day', buckets };
    }
    const byKey = new Map();
    for (const record of records) {
        const ts = Number(record.ts);
        if (!Number.isFinite(ts)) continue;
        const key = dayKey(ts);
        if (!byKey.has(key)) byKey.set(key, { key, label: dayLabel(ts), totalTokens: 0, calls: 0 });
    }
    for (const archived of archivedDays) {
        if (!archived || !ARCHIVE_DATE_KEY_PATTERN.test(archived.date)) continue;
        if (!byKey.has(archived.date)) {
            byKey.set(archived.date, { key: archived.date, label: archived.date.slice(5), totalTokens: 0, calls: 0 });
        }
    }
    const buckets = Array.from(byKey.keys()).sort().map((k) => byKey.get(k));
    return { granularity: 'day', buckets };
};

const accumulateTrend = (buckets, granularity, records, archivedDays = []) => {
    const byKey = new Map();
    for (const bucket of buckets) byKey.set(bucket.key, bucket);
    for (const record of records) {
        const ts = Number(record.ts);
        if (!Number.isFinite(ts)) continue;
        const key = granularity === 'hour' ? hourKey(ts) : dayKey(ts);
        const bucket = byKey.get(key);
        if (!bucket) continue;
        bucket.totalTokens += nonNegativeInt(record.totalTokens);
        bucket.calls += 1;
    }
    for (const archived of archivedDays) {
        if (!archived) continue;
        if (granularity === 'hour') {
            if (!archived.hourly) continue;
            for (const [hour, entry] of Object.entries(archived.hourly)) {
                const bucket = byKey.get(hour);
                if (!bucket || !entry) continue;
                bucket.totalTokens += nonNegativeInt(entry.totalTokens);
                bucket.calls += nonNegativeInt(entry.calls);
            }
        } else {
            const bucket = byKey.get(archived.date);
            if (!bucket) continue;
            bucket.totalTokens += nonNegativeInt(archived.totalTokens);
            bucket.calls += nonNegativeInt(archived.calls);
        }
    }
    return buckets.slice();
};

const pickPeakBucket = (buckets) => {
    let peak = null;
    for (const bucket of buckets) {
        if (!bucket || bucket.totalTokens <= 0) continue;
        if (!peak || bucket.totalTokens > peak.totalTokens) peak = bucket;
    }
    return peak ? { ...peak } : null;
};

const accumulateRank = (table, key, label, record) => {
    let item = table.get(key);
    if (!item) {
        item = { key, label, totalTokens: 0, calls: 0, rateSum: 0, rateCount: 0, inputTokens: 0, cachedReadTokens: 0 };
        table.set(key, item);
    }
    item.totalTokens += nonNegativeInt(record.totalTokens);
    item.calls += 1;
    item.inputTokens += nonNegativeInt(record.inputTokens);
    item.cachedReadTokens += nonNegativeInt(record.cachedReadTokens);
    const rate = Number(record.tokensPerSec);
    if (Number.isFinite(rate) && rate > 0) {
        item.rateSum += rate;
        item.rateCount += 1;
    }
};

const accumulateArchivedRank = (table, key, label, entry) => {
    let item = table.get(key);
    if (!item) {
        item = { key, label, totalTokens: 0, calls: 0, rateSum: 0, rateCount: 0, inputTokens: 0, cachedReadTokens: 0 };
        table.set(key, item);
    }
    item.totalTokens += nonNegativeInt(entry.totalTokens);
    item.calls += nonNegativeInt(entry.calls);
    item.inputTokens += nonNegativeInt(entry.inputTokens);
    item.cachedReadTokens += nonNegativeInt(entry.cachedReadTokens);
    const rateSum = Number(entry.rateSum);
    const rateCount = nonNegativeInt(entry.rateCount);
    if (Number.isFinite(rateSum) && rateSum > 0 && rateCount > 0) {
        item.rateSum += rateSum;
        item.rateCount += rateCount;
    }
};

const finalizeRanking = (table) => {
    const items = Array.from(table.values()).map((item) => ({
        key: item.key,
        label: item.label,
        totalTokens: item.totalTokens,
        calls: item.calls,
        avgTokensPerSec: item.rateCount > 0 ? round1(item.rateSum / item.rateCount) : null,
        cacheHitRate: computeCacheHitRate(item.inputTokens, item.cachedReadTokens)
    }));
    items.sort((left, right) => (
        (right.totalTokens - left.totalTokens)
        || (right.calls - left.calls)
        || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    ));
    return items;
};

export const summarizeAcpUsageLedger = (
    records,
    period = DEFAULT_USAGE_PERIOD,
    nowMs = Date.now(),
    archivedDays = []
) => {
    const normalizedPeriod = normalizeUsagePeriod(period);
    const now = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.trunc(Number(nowMs)) : Date.now();
    const todayStart = startOfLocalDay(now);
    const scoped = filterRecordsByPeriod(Array.isArray(records) ? records : [], normalizedPeriod, todayStart, now);
    const scopedArchived = filterArchivedDays(archivedDays, normalizedPeriod, todayStart);

    let calls = scoped.length;
    let totalTokens = 0;
    let inputTokens = 0;
    let cachedReadTokens = 0;
    let cachedWriteTokens = 0;
    let outputTokens = 0;
    let thoughtTokens = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let speedSum = 0;
    let speedCount = 0;
    let reusedCount = 0;
    const modelTable = new Map();
    const chatTable = new Map();

    for (const record of scoped) {
        totalTokens += nonNegativeInt(record.totalTokens);
        inputTokens += nonNegativeInt(record.inputTokens);
        cachedReadTokens += nonNegativeInt(record.cachedReadTokens);
        cachedWriteTokens += nonNegativeInt(record.cachedWriteTokens);
        outputTokens += nonNegativeInt(record.outputTokens);
        thoughtTokens += nonNegativeInt(record.thoughtTokens);
        if (Number.isFinite(Number(record.ttftMs)) && Number(record.ttftMs) >= 0) {
            ttftSum += Number(record.ttftMs);
            ttftCount += 1;
        }
        if (Number.isFinite(Number(record.tokensPerSec)) && Number(record.tokensPerSec) > 0) {
            speedSum += Number(record.tokensPerSec);
            speedCount += 1;
        }
        if (record.turnMode === 'incremental') reusedCount += 1;

        const modelKey = typeof record.modelId === 'string' && record.modelId.trim() ? record.modelId.trim() : 'unknown';
        accumulateRank(modelTable, modelKey, modelKey, record);
        const chatKey = typeof record.chatLabel === 'string' && record.chatLabel.trim() ? record.chatLabel.trim() : UNNAMED_CHAT_LABEL;
        accumulateRank(chatTable, chatKey, chatKey, record);
    }

    for (const archived of scopedArchived) {
        calls += nonNegativeInt(archived.calls);
        totalTokens += nonNegativeInt(archived.totalTokens);
        inputTokens += nonNegativeInt(archived.inputTokens);
        cachedReadTokens += nonNegativeInt(archived.cachedReadTokens);
        cachedWriteTokens += nonNegativeInt(archived.cachedWriteTokens);
        outputTokens += nonNegativeInt(archived.outputTokens);
        thoughtTokens += nonNegativeInt(archived.thoughtTokens);
        if (archived.byModel && typeof archived.byModel === 'object') {
            for (const [modelKey, entry] of Object.entries(archived.byModel)) {
                if (!entry) continue;
                const safeKey = modelKey.trim() || 'unknown';
                accumulateArchivedRank(modelTable, safeKey, safeKey, entry);
            }
        }
        if (archived.byChat && typeof archived.byChat === 'object') {
            for (const [chatKey, entry] of Object.entries(archived.byChat)) {
                if (!entry) continue;
                const safeKey = chatKey.trim() || UNNAMED_CHAT_LABEL;
                accumulateArchivedRank(chatTable, safeKey, safeKey, entry);
            }
        }
    }

    const newInputTokens = inputTokens;
    const outputWithThoughtTokens = outputTokens + thoughtTokens;
    const colourDenominator = newInputTokens + cachedReadTokens + outputWithThoughtTokens;
    const share = (part) => (colourDenominator > 0 ? round1((part / colourDenominator) * 100) : 0);

    const skeleton = buildTrendSkeleton(normalizedPeriod, todayStart, now, scoped, scopedArchived);
    const trend = accumulateTrend(skeleton.buckets, skeleton.granularity, scoped, scopedArchived);

    return {
        period: normalizedPeriod,
        totalTokens,
        calls,
        inputTokens,
        newInputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        outputTokens,
        thoughtTokens,
        outputWithThoughtTokens,
        cacheHitRate: computeCacheHitRate(inputTokens, cachedReadTokens),
        avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
        avgTokensPerSec: speedCount > 0 ? round1(speedSum / speedCount) : null,
        reuseRate: scoped.length > 0 ? round1((reusedCount / scoped.length) * 100) : null,
        newInputPercent: share(newInputTokens),
        cachedReadPercent: share(cachedReadTokens),
        outputPercent: share(outputWithThoughtTokens),
        trendGranularity: skeleton.granularity,
        trend,
        peakBucket: pickPeakBucket(trend),
        modelRanking: finalizeRanking(modelTable),
        chatRanking: finalizeRanking(chatTable)
    };
};

const normalizeStoredArchivedRankMap = (raw, sanitizeKey) => {
    const result = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
    for (const [rawKey, rawValue] of Object.entries(raw)) {
        if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) continue;
        const key = sanitizeKey(rawKey);
        if (!key) continue;
        const totalTokens = nonNegativeInt(rawValue.totalTokens);
        const calls = nonNegativeInt(rawValue.calls);
        if (calls <= 0 && totalTokens <= 0) continue;
        result[key] = {
            totalTokens,
            calls,
            inputTokens: nonNegativeInt(rawValue.inputTokens),
            cachedReadTokens: nonNegativeInt(rawValue.cachedReadTokens),
            rateSum: Number.isFinite(Number(rawValue.rateSum)) && Number(rawValue.rateSum) > 0 ? round1(Number(rawValue.rateSum)) : 0,
            rateCount: nonNegativeInt(rawValue.rateCount)
        };
    }
    return result;
};

const normalizeStoredDailyArchive = (raw) => {
    const archive = new Map();
    if (!Array.isArray(raw)) return archive;
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const date = typeof entry.date === 'string' ? entry.date.trim() : '';
        if (!ARCHIVE_DATE_KEY_PATTERN.test(date)) continue;
        const calls = nonNegativeInt(entry.calls);
        const totalTokens = nonNegativeInt(entry.totalTokens);
        if (calls <= 0 && totalTokens <= 0) continue;
        const hourly = {};
        if (entry.hourly && typeof entry.hourly === 'object' && !Array.isArray(entry.hourly)) {
            for (const [hour, hRec] of Object.entries(entry.hourly)) {
                if (!ARCHIVE_HOUR_KEY_PATTERN.test(hour) || !hRec || typeof hRec !== 'object') continue;
                const hTokens = nonNegativeInt(hRec.totalTokens);
                const hCalls = nonNegativeInt(hRec.calls);
                if (hTokens > 0 || hCalls > 0) hourly[hour] = { totalTokens: hTokens, calls: hCalls };
            }
        }
        archive.set(date, {
            date,
            calls,
            totalTokens,
            inputTokens: nonNegativeInt(entry.inputTokens),
            cachedReadTokens: nonNegativeInt(entry.cachedReadTokens),
            cachedWriteTokens: nonNegativeInt(entry.cachedWriteTokens),
            outputTokens: nonNegativeInt(entry.outputTokens),
            thoughtTokens: nonNegativeInt(entry.thoughtTokens),
            ...(Object.keys(hourly).length > 0 ? { hourly } : {}),
            byModel: normalizeStoredArchivedRankMap(entry.byModel, (k) => normalizeModelId(k) || 'unknown'),
            byChat: normalizeStoredArchivedRankMap(entry.byChat, (k) => sanitizeChatLabel(k))
        });
    }
    pruneDailyArchive(archive);
    return archive;
};

const serializeDailyArchive = (archive) => (
    Array.from(archive.keys()).sort().map((date) => {
        const b = archive.get(date);
        return {
            date: b.date,
            calls: b.calls,
            totalTokens: b.totalTokens,
            inputTokens: b.inputTokens,
            cachedReadTokens: b.cachedReadTokens,
            cachedWriteTokens: b.cachedWriteTokens,
            outputTokens: b.outputTokens,
            thoughtTokens: b.thoughtTokens,
            ...(b.hourly && Object.keys(b.hourly).length ? { hourly: b.hourly } : {}),
            byModel: b.byModel,
            byChat: b.byChat
        };
    })
);

const normalizeStoredRecord = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = positiveIntOrNull(raw.id);
    if (id === null) return null;
    const ts = Number(raw.ts);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const turnMode = raw.turnMode === 'incremental' || raw.turnMode === 'full' ? raw.turnMode : undefined;
    const sessionRecreated = raw.sessionRecreated === true ? true : undefined;
    const prefixChanged = raw.prefixChanged === true ? true : undefined;
    const recreateReason = typeof raw.recreateReason === 'string' && raw.recreateReason.trim()
        ? raw.recreateReason.trim().slice(0, 32)
        : undefined;
    const stopReason = typeof raw.stopReason === 'string' && raw.stopReason.trim()
        ? raw.stopReason.trim().slice(0, 32)
        : undefined;
    return {
        id,
        ts: Math.trunc(ts),
        modelId: normalizeModelId(raw.modelId),
        shortSessionId: sanitizeShortSessionId(raw.shortSessionId),
        chatLabel: sanitizeChatLabel(raw.chatLabel),
        inputTokens: nonNegativeInt(raw.inputTokens),
        cachedReadTokens: nonNegativeInt(raw.cachedReadTokens),
        cachedWriteTokens: nonNegativeInt(raw.cachedWriteTokens),
        outputTokens: nonNegativeInt(raw.outputTokens),
        thoughtTokens: nonNegativeInt(raw.thoughtTokens),
        totalTokens: nonNegativeInt(raw.totalTokens),
        ttftMs: nullablePositiveNumber(raw.ttftMs),
        generationMs: nullablePositiveNumber(raw.generationMs),
        elapsedMs: nonNegativeInt(raw.elapsedMs),
        tokensPerSec: nullableRate(raw.tokensPerSec),
        contextUsed: nullablePositiveNumber(raw.contextUsed),
        contextSize: nullablePositiveNumber(raw.contextSize),
        cacheHitRate: nullableRate(raw.cacheHitRate),
        ...(turnMode ? { turnMode } : {}),
        ...(sessionRecreated ? { sessionRecreated: true } : {}),
        ...(prefixChanged ? { prefixChanged: true } : {}),
        ...(recreateReason ? { recreateReason } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(positiveIntOrNull(raw.chunkCount) ? { chunkCount: positiveIntOrNull(raw.chunkCount) } : {}),
        ...(positiveIntOrNull(raw.promptBytes) ? { promptBytes: positiveIntOrNull(raw.promptBytes) } : {})
    };
};

export class AcpUsageLedger {
    constructor(options = {}) {
        this.dataDir = typeof options?.dataDir === 'string' ? options.dataDir.trim() : '';
        this.persist = options?.persist !== false && Boolean(this.dataDir);
        this.ledgerFile = this.persist ? path.join(this.dataDir, LEDGER_FILE_NAME) : '';
        this.maxRecords = normalizePositiveInt(options?.maxRecords, MAX_LEDGER_RECORDS);
        this.now = typeof options?.now === 'function' ? options.now : () => Date.now();
        this.logger = typeof options?.logger === 'function' ? options.logger : () => {};

        this.records = [];
        this.dailyArchive = new Map();
        this.nextId = 1;
        this._load();
    }

    _nowMs() {
        try {
            const v = Number(this.now());
            return Number.isFinite(v) && v > 0 ? Math.trunc(v) : Date.now();
        } catch {
            return Date.now();
        }
    }

    _load() {
        if (!this.ledgerFile) return;
        let text = '';
        try {
            text = fs.readFileSync(this.ledgerFile, 'utf8');
        } catch {
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        this.dailyArchive = normalizeStoredDailyArchive(parsed.dailyArchive);
        const restored = [];
        let maxId = 0;
        if (Array.isArray(parsed.records)) {
            for (const item of parsed.records) {
                const norm = normalizeStoredRecord(item);
                if (!norm) continue;
                restored.push(norm);
                if (norm.id > maxId) maxId = norm.id;
            }
        }
        restored.sort((a, b) => b.ts - a.ts || b.id - a.id);
        this.records = restored.slice(0, this.maxRecords);
        const storedNextId = positiveIntOrNull(parsed.nextId) ?? 1;
        this.nextId = Math.max(storedNextId, maxId + 1);
    }

    _save() {
        if (!this.ledgerFile) return;
        try {
            fs.mkdirSync(this.dataDir, { recursive: true });
            const payload = JSON.stringify({
                version: ACP_USAGE_LEDGER_VERSION,
                updatedAt: this._nowMs(),
                nextId: this.nextId,
                records: this.records,
                dailyArchive: serializeDailyArchive(this.dailyArchive)
            }, null, 2);
            const tmpPath = `${this.ledgerFile}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf8');
            try {
                fs.renameSync(tmpPath, this.ledgerFile);
            } catch {
                fs.writeFileSync(this.ledgerFile, payload, 'utf8');
                try { fs.unlinkSync(tmpPath); } catch { }
            }
        } catch (err) {
            try { this.logger(`[ACP UsageLedger] 持久化失败: ${err?.message || err}`); } catch { }
        }
    }

    append(input = {}) {
        const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts > 0
            ? Math.trunc(input.ts)
            : this._nowMs();
        const uncachedInput = nonNegativeInt(input.inputTokens);
        const cachedRead = nonNegativeInt(input.cachedReadTokens);
        const cachedWrite = nonNegativeInt(input.cachedWriteTokens);
        const output = nonNegativeInt(input.outputTokens);
        const thought = nonNegativeInt(input.thoughtTokens);
        const total = nonNegativeInt(input.totalTokens) || (uncachedInput + cachedRead + output);
        const ttftMs = nullablePositiveNumber(input.ttftMs);
        const generationMs = nullablePositiveNumber(input.generationMs);
        const elapsedMs = nonNegativeInt(input.elapsedMs);
        const tokensPerSec = computeTokensPerSec(output, thought, generationMs, elapsedMs);
        const contextUsed = nullablePositiveNumber(input.contextUsed);
        const contextSize = positiveIntOrNull(input.contextSize);
        const turnMode = input.turnMode === 'incremental' || input.turnMode === 'full'
            ? input.turnMode
            : undefined;
        const record = {
            id: this.nextId++,
            ts,
            modelId: normalizeModelId(input.modelId),
            shortSessionId: sanitizeShortSessionId(input.sessionId || input.shortSessionId),
            chatLabel: sanitizeChatLabel(input.chatLabel),
            inputTokens: uncachedInput,
            cachedReadTokens: cachedRead,
            cachedWriteTokens: cachedWrite,
            outputTokens: output,
            thoughtTokens: thought,
            totalTokens: total,
            ttftMs,
            generationMs,
            elapsedMs,
            tokensPerSec,
            contextUsed,
            contextSize,
            cacheHitRate: computeCacheHitRate(uncachedInput, cachedRead),
            ...(turnMode ? { turnMode } : {}),
            ...(input.sessionRecreated === true ? { sessionRecreated: true } : {}),
            ...(input.prefixChanged === true ? { prefixChanged: true } : {}),
            ...(typeof input.recreateReason === 'string' && input.recreateReason.trim()
                ? { recreateReason: input.recreateReason.trim().slice(0, 32) }
                : {}),
            ...(typeof input.stopReason === 'string' && input.stopReason.trim()
                ? { stopReason: input.stopReason.trim().slice(0, 32) }
                : {}),
            ...(positiveIntOrNull(input.chunkCount) ? { chunkCount: positiveIntOrNull(input.chunkCount) } : {}),
            ...(positiveIntOrNull(input.promptBytes) ? { promptBytes: positiveIntOrNull(input.promptBytes) } : {})
        };

        this.records.unshift(record);
        if (this.records.length > this.maxRecords) {
            const overflow = this.records.splice(this.maxRecords);
            for (const oldRec of overflow) {
                foldRecordIntoDailyArchive(this.dailyArchive, oldRec);
            }
            pruneDailyArchive(this.dailyArchive);
        }
        this._save();
        return record;
    }

    getCacheFreshness(modelId, activeSessionLastTurnAt = null) {
        return computeModelCacheFreshness(this.records, modelId, activeSessionLastTurnAt);
    }

    getSessionLastTurnAt(sessionId) {
        const shortId = sanitizeShortSessionId(sessionId);
        if (!shortId) return null;
        let maxTs = null;
        for (const rec of this.records) {
            if (rec?.shortSessionId === shortId && Number.isFinite(rec.ts) && rec.ts > 0) {
                if (maxTs === null || rec.ts > maxTs) maxTs = rec.ts;
            }
        }
        return maxTs;
    }

    getRecords() {
        return this.records.slice();
    }

    clear() {
        const count = this.records.length;
        this.records = [];
        this.dailyArchive.clear();
        this._save();
        return count;
    }

    getDashboard({
        period = DEFAULT_USAGE_PERIOD,
        modelId = '',
        contextUsage = null,
        activeSessionId = '',
        activeSessionLastTurnAt = null
    } = {}) {
        const now = this._nowMs();
        const normalizedPeriod = normalizeUsagePeriod(period);
        const todayStart = startOfLocalDay(now);
        const filteredRecords = filterRecordsByPeriod(this.records, normalizedPeriod, todayStart, now);
        const targetModel = normalizeModelId(modelId) || (this.records[0]?.modelId || '');
        const resolvedLastTurnAt = activeSessionLastTurnAt ?? (activeSessionId ? this.getSessionLastTurnAt(activeSessionId) : null);

        return {
            ok: true,
            period: normalizedPeriod,
            contextUsage: contextUsage && Number(contextUsage.size) > 0
                ? { used: nonNegativeInt(contextUsage.used), size: nonNegativeInt(contextUsage.size) }
                : null,
            cacheFreshness: targetModel
                ? this.getCacheFreshness(targetModel, resolvedLastTurnAt)
                : { lastTurnAt: resolvedLastTurnAt, estimatedTtlSec: null, ttlSource: 'unknown', sampleCount: 0 },
            summary: summarizeAcpUsageLedger(
                this.records,
                normalizedPeriod,
                now,
                Array.from(this.dailyArchive.values())
            ),
            records: filteredRecords,
            totalRecordCount: this.records.length
        };
    }
}
