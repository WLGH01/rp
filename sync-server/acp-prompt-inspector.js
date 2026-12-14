// ACP 提示词检视器（纯 node:*，零第三方依赖）。
//
// 隐私红线：
//   1. 绝不把 prompt / reply 正文落盘或写入日志；
//   2. 运行期只保留极小的 RAM 环形缓冲（每会话最多 20 回合、最多 10 个会话，LRU 淘汰），
//      服务进程退出即消失；
//   3. 按需只读 agy acp 自身生成的 transcript_full.jsonl（仅用于重启后回溯历史），
//      严格校验 sessionId 白名单与路径边界，彻底杜绝路径穿越。

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const ACP_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
export const ACP_PROMPT_MAX_TRACE_TURNS = 20;
export const ACP_PROMPT_MAX_TRACE_SESSIONS = 10;
export const ACP_PROMPT_MAX_TRANSCRIPT_TURNS = 120;
const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;

export const isValidAcpSessionId = (raw) => (
    typeof raw === 'string' && ACP_SESSION_ID_PATTERN.test(raw)
);

/**
 * 轻量本地 Token 估算器（与中英文混合文本比例贴近，仅用于检视器对照展示）。
 */
export const estimatePromptTokens = (text) => {
    const str = String(text ?? '');
    if (!str) return 0;
    let cjk = 0;
    let other = 0;
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (
            (code >= 0x4e00 && code <= 0x9fff)
            || (code >= 0x3400 && code <= 0x4dbf)
            || (code >= 0x3000 && code <= 0x303f)
            || (code >= 0xff00 && code <= 0xffef)
        ) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    return Math.max(1, Math.round(cjk * 0.65 + other * 0.28));
};

const isPathStrictlyInside = (rootDir, targetPath) => {
    try {
        const root = path.resolve(rootDir);
        const target = path.resolve(targetPath);
        const relative = path.relative(root, target);
        if (!relative) return false;
        if (path.isAbsolute(relative)) return false;
        if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
        return true;
    } catch {
        return false;
    }
};

export const resolveAcpTranscriptFullPath = (brainDir, sessionId) => {
    if (!isValidAcpSessionId(sessionId)) return null;
    const base = String(brainDir || '').trim();
    if (!base) return null;
    try {
        const candidate = path.join(base, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
        return isPathStrictlyInside(base, candidate) ? candidate : null;
    } catch {
        return null;
    }
};

export const resolveAcpSessionIdByPrefix = (brainDir, sessionIdOrPrefix) => {
    if (!isValidAcpSessionId(sessionIdOrPrefix)) return '';
    const base = String(brainDir || '').trim();
    if (!base) return sessionIdOrPrefix;
    const exact = resolveAcpTranscriptFullPath(base, sessionIdOrPrefix);
    if (exact && fs.existsSync(exact)) return sessionIdOrPrefix;
    try {
        const entries = fs.readdirSync(base);
        let bestId = '';
        let bestMtime = -1;
        for (const entry of entries) {
            if (!entry.startsWith(sessionIdOrPrefix)) continue;
            if (!isValidAcpSessionId(entry)) continue;
            const fullPath = resolveAcpTranscriptFullPath(base, entry);
            if (!fullPath) continue;
            try {
                const stat = fs.statSync(fullPath);
                if (!stat.isFile()) continue;
                if (stat.mtimeMs >= bestMtime) {
                    bestMtime = stat.mtimeMs;
                    bestId = entry;
                }
            } catch {
                // skip
            }
        }
        return bestId || sessionIdOrPrefix;
    } catch {
        return sessionIdOrPrefix;
    }
};

const SECTION_META = new Map([
    ['Story Guidelines & World Settings', { role: 'system', label: '系统设定与世界书' }],
    ['Conversation History', { role: 'history', label: '历史对话' }],
    ['Context & Worldbook Notes', { role: 'notes', label: '动态世界书/注记' }],
    ['Post-History & Scene Instructions', { role: 'trailing', label: '后置指令' }],
    ['Instruction', { role: 'notice', label: '续写指令' }]
]);

const makeSegment = (id, role, label, content) => {
    const text = String(content ?? '').trim();
    if (!text) return null;
    return {
        id,
        role,
        label,
        tokens: estimatePromptTokens(text),
        content: text
    };
};

/**
 * 将 RPHub 发送给 ACP 的 promptBlocks 解析为结构化分段（供检视器渲染）。
 */
export const parseRphubPromptBlocksToSegments = (promptBlocks = [], turnNumber = 1, mode = 'incremental') => {
    const segments = [];
    let seq = 0;
    const push = (role, label, content) => {
        const seg = makeSegment(`seg-${turnNumber}-${seq}`, role, label, content);
        if (!seg) return;
        seq += 1;
        segments.push(seg);
    };

    const blocks = Array.isArray(promptBlocks) ? promptBlocks : [];
    for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'image') {
            const mime = String(block.mimeType || 'image/*');
            const approxKb = Math.max(1, Math.round((String(block.data || '').length * 0.75) / 1024));
            segments.push({
                id: `seg-${turnNumber}-${seq++}`,
                role: 'image',
                label: '图片附件',
                tokens: 258,
                content: `[内联图片 ${mime} · 约 ${approxKb} KB]`
            });
            continue;
        }
        if (block.type !== 'text' || typeof block.text !== 'string') continue;

        const raw = block.text.replace(/\r\n?/g, '\n');
        const headingRe = /^\[(Story Guidelines & World Settings|Conversation History|Context & Worldbook Notes|Post-History & Scene Instructions|Instruction|Current User Message(?:\s*\([^)]+\))?)\]\s*$/gm;
        const marks = [];
        let match;
        while ((match = headingRe.exec(raw)) !== null) {
            marks.push({
                title: match[1],
                start: match.index,
                end: match.index + match[0].length
            });
        }

        if (!marks.length) {
            push(mode === 'incremental' ? 'incremental' : 'user', mode === 'incremental' ? '本轮增量输入' : '用户输入', raw);
            continue;
        }

        const leading = raw.slice(0, marks[0].start).trim();
        if (leading) {
            push(mode === 'incremental' ? 'incremental' : 'user', mode === 'incremental' ? '本轮增量输入' : '用户输入', leading);
        }

        for (let i = 0; i < marks.length; i += 1) {
            const mark = marks[i];
            const bodyEnd = i + 1 < marks.length ? marks[i + 1].start : raw.length;
            const body = raw.slice(mark.end, bodyEnd).trim();
            if (!body) continue;
            if (mark.title.startsWith('Current User Message')) {
                push('user', '当前用户消息', body);
            } else {
                const spec = SECTION_META.get(mark.title) || { role: 'system', label: mark.title };
                push(spec.role, spec.label, body);
            }
        }
    }

    return segments;
};

/**
 * 估算原始 RPHub messages[] 的总 Token（用于对照增量模式节省了多少 Token）。
 */
export const estimateRawMessagesTokens = (messages = []) => {
    if (!Array.isArray(messages) || !messages.length) return 0;
    let total = 0;
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        if (typeof msg.content === 'string') {
            total += estimatePromptTokens(msg.content);
        } else if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
                if (!part) continue;
                if (typeof part === 'string') total += estimatePromptTokens(part);
                else if (typeof part.text === 'string') total += estimatePromptTokens(part.text);
                else if (part.type === 'image_url' || part.type === 'image') total += 258;
            }
        }
    }
    return total;
};

/**
 * 纯内存环形追踪存储（LRU 会话淘汰 + 每会话环形回合队列，绝不落盘）。
 */
export class AcpPromptTraceStore {
    constructor({
        maxSessions = ACP_PROMPT_MAX_TRACE_SESSIONS,
        maxTurnsPerSession = ACP_PROMPT_MAX_TRACE_TURNS
    } = {}) {
        this.maxSessions = Math.max(1, Math.trunc(Number(maxSessions) || ACP_PROMPT_MAX_TRACE_SESSIONS));
        this.maxTurnsPerSession = Math.max(1, Math.trunc(Number(maxTurnsPerSession) || ACP_PROMPT_MAX_TRACE_TURNS));
        // sessionId -> { sessionId, conversationKey, turns: [] }
        this.sessions = new Map();
    }

    record(trace) {
        if (!trace || typeof trace !== 'object') return;
        const sessionId = String(trace.sessionId || '').trim();
        if (!sessionId) return;

        let bucket = this.sessions.get(sessionId);
        if (bucket) {
            // 刷新 LRU 位置
            this.sessions.delete(sessionId);
            this.sessions.set(sessionId, bucket);
        } else {
            bucket = {
                sessionId,
                conversationKey: String(trace.conversationKey || ''),
                turns: []
            };
            this.sessions.set(sessionId, bucket);
            while (this.sessions.size > this.maxSessions) {
                const oldestKey = this.sessions.keys().next().value;
                if (oldestKey) this.sessions.delete(oldestKey);
                else break;
            }
        }

        if (trace.conversationKey) bucket.conversationKey = String(trace.conversationKey);
        const turnNumber = bucket.turns.length
            ? (bucket.turns[bucket.turns.length - 1].turnNumber + 1)
            : 1;

        const mode = trace.mode === 'full' ? 'full' : 'incremental';
        const sentSegments = Array.isArray(trace.sentSegments)
            ? trace.sentSegments
            : parseRphubPromptBlocksToSegments(trace.promptBlocks, turnNumber, mode);
        const sentTokens = sentSegments.reduce((sum, s) => sum + (Number(s?.tokens) || 0), 0);
        const rawTokens = Number.isFinite(Number(trace.rawTokens)) ? Math.max(0, Math.trunc(Number(trace.rawTokens))) : null;
        const thoughtText = String(trace.thought || '').trim();
        const replyText = String(trace.reply || '').trim();

        bucket.turns.push({
            turnId: String(trace.turnId || ''),
            turnNumber,
            mode,
            recreateReason: String(trace.recreateReason || ''),
            timestamp: new Date(Number(trace.ts) || Date.now()).toISOString(),
            model: String(trace.model || ''),
            rawTokens,
            sentTokens,
            savedTokens: rawTokens !== null ? Math.max(0, rawTokens - sentTokens) : 0,
            actualInputTokens: Number.isFinite(Number(trace.actualInputTokens)) ? Math.trunc(Number(trace.actualInputTokens)) : null,
            cacheReadTokens: Number.isFinite(Number(trace.cacheReadTokens)) ? Math.trunc(Number(trace.cacheReadTokens)) : null,
            outputTokens: Number.isFinite(Number(trace.outputTokens)) ? Math.trunc(Number(trace.outputTokens)) : null,
            chunkCount: Math.max(1, Number(trace.chunkCount) || 1),
            promptBytes: Number.isFinite(Number(trace.promptBytes)) ? Math.trunc(Number(trace.promptBytes)) : null,
            sentSegments,
            thought: thoughtText ? { id: `thought-${turnNumber}`, tokens: estimatePromptTokens(thoughtText), content: thoughtText } : null,
            reply: replyText ? { id: `reply-${turnNumber}`, tokens: estimatePromptTokens(replyText), content: replyText } : null
        });

        while (bucket.turns.length > this.maxTurnsPerSession) {
            bucket.turns.shift();
        }
    }

    findBySessionOrPrefix(sessionIdOrPrefix) {
        const key = String(sessionIdOrPrefix || '').trim();
        if (!key) return null;
        if (this.sessions.has(key)) return this.sessions.get(key);
        for (const [sid, bucket] of this.sessions.entries()) {
            if (sid.startsWith(key)) return bucket;
        }
        return null;
    }

    findLatestByConversationKey(conversationKey) {
        const key = String(conversationKey || '').trim();
        if (!key) return null;
        let matched = null;
        for (const bucket of this.sessions.values()) {
            if (bucket.conversationKey === key) matched = bucket;
        }
        return matched;
    }

    clear() {
        this.sessions.clear();
    }
}

const readTextLines = (filePath, onLine) => {
    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
    } catch {
        return false;
    }
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(TRANSCRIPT_READ_CHUNK_BYTES);
    let carry = '';
    try {
        for (;;) {
            let bytesRead = 0;
            try {
                bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
            } catch {
                break;
            }
            if (bytesRead <= 0) break;
            carry += decoder.write(buffer.subarray(0, bytesRead));
            let nl = carry.indexOf('\n');
            while (nl >= 0) {
                onLine(carry.slice(0, nl));
                carry = carry.slice(nl + 1);
                nl = carry.indexOf('\n');
            }
        }
        carry += decoder.end();
        if (carry.length > 0) onLine(carry);
        return true;
    } catch {
        return false;
    } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
    }
};

const extractFieldText = (record, keys) => {
    for (const k of keys) {
        const val = record?.[k];
        if (typeof val === 'string' && val.trim()) return val;
        if (Array.isArray(val)) {
            const joined = val.map(item => {
                if (typeof item === 'string') return item;
                if (item && typeof item === 'object') return String(item.text || item.content || '');
                return '';
            }).join('');
            if (joined.trim()) return joined;
        }
    }
    return '';
};

/**
 * 只读解析 agy transcript_full.jsonl 为结构化回合（当 RAM 中无记录时的只读回溯兜底）。
 */
export const readTurnsFromTranscriptFile = (transcriptPath, maxTurns = ACP_PROMPT_MAX_TRANSCRIPT_TURNS) => {
    if (!transcriptPath) return [];
    const turns = [];
    let current = null;

    const flush = () => {
        if (!current) return;
        const turnNumber = turns.length + 1;
        const mode = current.userText.includes('[Story Guidelines & World Settings]') || turnNumber === 1
            ? 'full'
            : 'incremental';
        const sentSegments = parseRphubPromptBlocksToSegments([{ type: 'text', text: current.userText }], turnNumber, mode);
        const sentTokens = sentSegments.reduce((sum, s) => sum + s.tokens, 0);
        turns.push({
            turnId: '',
            turnNumber,
            mode,
            recreateReason: '',
            timestamp: current.timestamp || '',
            model: current.model || '',
            rawTokens: null,
            sentTokens,
            savedTokens: 0,
            actualInputTokens: current.actualInputTokens,
            cacheReadTokens: current.cacheReadTokens,
            outputTokens: current.outputTokens,
            chunkCount: 1,
            promptBytes: Buffer.byteLength(current.userText, 'utf8'),
            sentSegments,
            thought: current.thought ? { id: `thought-${turnNumber}`, tokens: estimatePromptTokens(current.thought), content: current.thought } : null,
            reply: current.reply ? { id: `reply-${turnNumber}`, tokens: estimatePromptTokens(current.reply), content: current.reply } : null
        });
        current = null;
    };

    const ok = readTextLines(transcriptPath, (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        let entry;
        try {
            entry = JSON.parse(line);
        } catch {
            return;
        }
        const type = String(entry?.type || '').toUpperCase();
        if (type === 'USER_INPUT') {
            flush();
            const userText = extractFieldText(entry, ['text', 'user_response', 'content', 'prompt']);
            if (!userText) return;
            current = {
                userText,
                timestamp: String(entry.timestamp || entry.created_at || ''),
                model: String(entry.model || ''),
                actualInputTokens: null,
                cacheReadTokens: null,
                outputTokens: null,
                thought: '',
                reply: ''
            };
        } else if (type === 'PLANNER_RESPONSE' && current) {
            const thought = extractFieldText(entry, ['thinking', 'thought', 'reasoning']);
            const reply = extractFieldText(entry, ['response', 'text', 'content']);
            if (thought) current.thought = current.thought ? `${current.thought}\n${thought}` : thought;
            if (reply) current.reply = current.reply ? `${current.reply}\n${reply}` : reply;
            if (entry.model) current.model = String(entry.model);
            if (Number.isFinite(Number(entry.input_tokens))) current.actualInputTokens = Math.trunc(Number(entry.input_tokens));
            if (Number.isFinite(Number(entry.cache_read_tokens))) current.cacheReadTokens = Math.trunc(Number(entry.cache_read_tokens));
            if (Number.isFinite(Number(entry.output_tokens))) current.outputTokens = Math.trunc(Number(entry.output_tokens));
        }
    });
    if (!ok) return [];
    flush();

    return turns.length > maxTurns ? turns.slice(-maxTurns) : turns;
};

export const buildPromptInspectResponse = ({
    traceStore,
    brainDir = '',
    sessionId = '',
    conversationKey = '',
    turnId = '',
    contextUsage = null
} = {}) => {
    let bucket = null;
    let resolvedSessionId = String(sessionId || '').trim();

    if (resolvedSessionId && traceStore) {
        bucket = traceStore.findBySessionOrPrefix(resolvedSessionId);
        if (bucket) resolvedSessionId = bucket.sessionId;
    }
    if (!bucket && conversationKey && traceStore) {
        bucket = traceStore.findLatestByConversationKey(conversationKey);
        if (bucket) resolvedSessionId = bucket.sessionId;
    }

    let turns = bucket ? bucket.turns.slice() : [];
    let source = turns.length ? 'memory' : 'empty';

    if (!turns.length && resolvedSessionId && brainDir && isValidAcpSessionId(resolvedSessionId)) {
        const fullId = resolveAcpSessionIdByPrefix(brainDir, resolvedSessionId);
        const transcriptPath = resolveAcpTranscriptFullPath(brainDir, fullId);
        if (transcriptPath) {
            const diskTurns = readTurnsFromTranscriptFile(transcriptPath);
            if (diskTurns.length) {
                resolvedSessionId = fullId;
                turns = diskTurns;
                source = 'transcript';
            }
        }
    }

    if (turnId && turns.length) {
        const matched = turns.filter(t => t.turnId === turnId);
        if (matched.length) turns = matched;
    }

    const totalSavedTokens = turns.reduce((sum, t) => sum + (Number(t.savedTokens) || 0), 0);
    return {
        ok: true,
        sessionId: resolvedSessionId || null,
        conversationKey: bucket?.conversationKey || String(conversationKey || ''),
        contextUsage: contextUsage && Number(contextUsage.size) > 0 ? contextUsage : null,
        totalSavedTokens,
        source,
        turns
    };
};
