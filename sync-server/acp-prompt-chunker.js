// ACP 单轮 USER_INPUT 四级语义分片模块（纯 node:*，零第三方依赖）。
//
// 背景：底层 agy 对单条 USER_INPUT 存在 192,000 字节硬截断。一旦首轮全量
// 或极端超大增量轮越过这条线，尾部规则区会被静默截断，表现为「模型忽然不守格式」且无报错。
//
// 两条硬不变量：
//   1. chunks.map(c => c.rawBody).join('') 与原文本逐字节同序无丢失；
//   2. 每一片 Buffer.byteLength(chunk.framedText, 'utf8') <= maxChunkBytes。
//
// 四级切分优先级（绝对保序）：
//   1. 完整分区 / 完整条目（### 分区 + [Role] 条目）；
//   2. XML 闭合标签边界（</tag>\n）或空行段落（\n\n）；
//   3. 单换行（\n）或句末标点（。！？.!?）；
//   4. Unicode 码点切分（绝不切碎多字节中文或代理对）。

import { Buffer } from 'node:buffer';

export const ACP_USER_INPUT_HARD_LIMIT_BYTES = 192_000;
export const ACP_USER_INPUT_SAFE_CHUNK_BYTES = 180_000;
export const ACP_USER_INPUT_MAX_CHUNKS = 6;
export const ACP_CONTEXT_WINDOW_HARD_RATIO = 0.85;
export const ACP_ESTIMATED_BYTES_PER_TOKEN = 2.6;
export const ACP_PROMPT_TOO_LARGE_ERROR_CODE = 'ACP_PROMPT_TOO_LARGE';
export const ACP_PROMPT_TOO_LARGE_ERROR_TYPE = 'acp_prompt_too_large';

const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');

const positiveInt = (raw, fallback) => {
    const value = Math.trunc(Number(raw));
    return Number.isFinite(value) && value > 0 ? value : fallback;
};

const nonNegativeInt = (raw) => {
    const value = Math.trunc(Number(raw));
    return Number.isFinite(value) && value > 0 ? value : 0;
};

const toKb = (bytes) => Math.max(0, Math.round(Math.max(0, bytes) / 1024));

const buildLeadingFrame = (index1, total) => (
    `[上下文分片 ${index1}/${total}] 以下为本轮输入的第 ${index1}/${total} 部分，后续还有剩余内容。请先记住全部内容，仅回复「已收到」，不要提前开始正文创作或解释。\n\n`
);

const buildFinalFrame = (total) => (
    `[上下文分片 ${total}/${total} · 最后部分] 以上前置分片与以下内容共同构成完整的本轮输入，请结合全部内容直接完成回复。\n\n`
);

const frameChunkBody = (index1, total, rawBody) => {
    const head = index1 < total ? buildLeadingFrame(index1, total) : buildFinalFrame(total);
    return head + rawBody;
};

const computeFramingReserve = (maxChunks) => {
    const upper = Math.max(1, Math.trunc(maxChunks) || 1);
    let worst = utf8Bytes(buildFinalFrame(upper));
    for (let index = 1; index <= upper; index += 1) {
        worst = Math.max(worst, utf8Bytes(buildLeadingFrame(index, upper)));
    }
    return worst + 64;
};

// 第 1 级：顶级 ### 分区与 RPHub 角色/系统分区边界
const SECTION_HEADING_RE = /\n\n(?=(?:### |\[(?:Story Guidelines|Conversation History|Current User Message|Post-History|Context & Worldbook)))/g;
const DIALOGUE_ENTRY_RE = /\n\n(?=\[(?:Assistant|User|Tool|System Note|Context & Worldbook Notes)[^\]]*\])/g;
const PARAGRAPH_RE = /\n{2,}/g;
// 第 2 级：XML 闭合标签边界
const XML_CLOSE_TAG_RE = /<\/[A-Za-z0-9_\-\u4e00-\u9fff]+>[ \t]*\n/g;
// 第 3 级：单换行与句末标点
const LINE_BREAK_RE = /\n/g;
const SENTENCE_END_RE = /[。！？.!?]+/g;

const splitKeepSeparators = (text, pattern) => {
    if (!text) return [];
    const parts = [];
    const re = new RegExp(
        pattern.source,
        pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    );
    let last = 0;
    let guard = 0;
    let match = re.exec(text);
    while (match && guard <= text.length + 1) {
        guard += 1;
        const width = match[0].length;
        const boundary = match.index + width;
        if (width === 0) {
            re.lastIndex = match.index + 1;
        }
        if (boundary > last && boundary < text.length) {
            parts.push(text.slice(last, boundary));
            last = boundary;
        }
        match = re.exec(text);
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts.filter((part) => part.length > 0);
};

const splitByCodePoints = (text, budget) => {
    const out = [];
    let current = '';
    let currentBytes = 0;
    for (const codePoint of text) {
        const bytes = utf8Bytes(codePoint);
        if (current && currentBytes + bytes > budget) {
            out.push(current);
            current = '';
            currentBytes = 0;
        }
        current += codePoint;
        currentBytes += bytes;
    }
    if (current) out.push(current);
    return out;
};

const splitOversized = (text, budget, startLevel = 0) => {
    const levelPatterns = [
        [XML_CLOSE_TAG_RE],
        [PARAGRAPH_RE],
        [LINE_BREAK_RE, SENTENCE_END_RE]
    ];
    for (let level = startLevel; level < levelPatterns.length; level += 1) {
        for (const pattern of levelPatterns[level]) {
            const parts = splitKeepSeparators(text, pattern);
            if (parts.length <= 1) continue;
            const out = [];
            for (const part of parts) {
                if (utf8Bytes(part) <= budget) {
                    out.push(part);
                } else {
                    out.push(...splitOversized(part, budget, level + 1));
                }
            }
            return out;
        }
    }
    return splitByCodePoints(text, budget);
};

const splitLevelOne = (text) => {
    const atoms = [];
    for (const section of splitKeepSeparators(text, SECTION_HEADING_RE)) {
        const entries = splitKeepSeparators(section, DIALOGUE_ENTRY_RE);
        if (entries.length > 1) {
            atoms.push(...entries);
            continue;
        }
        atoms.push(...splitKeepSeparators(section, PARAGRAPH_RE));
    }
    return atoms;
};

const buildAtoms = (text, budget) => {
    const out = [];
    for (const atom of splitLevelOne(text)) {
        if (utf8Bytes(atom) <= budget) {
            out.push(atom);
        } else {
            out.push(...splitOversized(atom, budget, 0));
        }
    }
    return out;
};

// 尾重（前轻后重）贪心装片：从末尾原子向前装满每一片，再还原原始先后顺序，
// 尽量减少前置片未命中缓存时的重复输入损耗。
const packAtoms = (atoms, budget) => {
    const reversedChunks = [];
    let currentParts = [];
    let currentBytes = 0;
    for (let i = atoms.length - 1; i >= 0; i -= 1) {
        const atom = atoms[i];
        const bytes = utf8Bytes(atom);
        if (currentParts.length > 0 && currentBytes + bytes > budget) {
            currentParts.reverse();
            reversedChunks.push(currentParts.join(''));
            currentParts = [];
            currentBytes = 0;
        }
        currentParts.push(atom);
        currentBytes += bytes;
    }
    if (currentParts.length > 0) {
        currentParts.reverse();
        reversedChunks.push(currentParts.join(''));
    }
    reversedChunks.reverse();
    return reversedChunks;
};

const buildChunkedNoticeMessage = ({ totalKb, chunkCount }) => (
    `本轮输入共 ${totalKb} KB，超过底层单轮 192 KB 限制，已按语义边界自动分 ${chunkCount} 片送入以防止规则被截断；超大输入分片会略微增加首字等待，建议适度控制单次输入体积。`
);

const buildTooManyChunksMessage = ({ totalKb, requiredChunks, maxChunks, maxChunkBytes }) => {
    const safeKb = toKb(maxChunks * maxChunkBytes);
    return `本轮输入共 ${totalKb} KB，按单轮安全上限需要 ${requiredChunks} 片才能完整送入，超过安全分片上限（最多 ${maxChunks} 片，约 ${safeKb} KB）。为避免模型静默截断尾部规则，本次已拒绝发送；建议调低上下文上限、开启长会话总结归档，或精简世界书后重试。`;
};

const buildContextWindowMessage = ({ totalKb, estimatedTokens, currentUsedTokens, contextSizeTokens, limitTokens }) => (
    `本轮输入共 ${totalKb} KB（估算 ${estimatedTokens} tokens），加上当前会话已占用的 ${currentUsedTokens} tokens 后会超过模型上下文窗口的安全上限（窗口 ${contextSizeTokens} tokens，安全上限 ${limitTokens} tokens）。为避免上下文被静默截断，本次已拒绝发送；建议重置会话或总结归档后重试。`
);

/**
 * 规划本轮 USER_INPUT 发送方式：上下文窗口守卫 -> 单发直通 -> 四级语义分片 -> 分片数守卫。
 */
export const planAcpPromptChunks = (promptText, options = {}) => {
    const text = typeof promptText === 'string' ? promptText : String(promptText ?? '');
    const totalBytes = utf8Bytes(text);
    const estimatedTokens = Math.ceil(totalBytes / ACP_ESTIMATED_BYTES_PER_TOKEN);
    const requestedMaxChunkBytes = positiveInt(options?.maxChunkBytes, ACP_USER_INPUT_SAFE_CHUNK_BYTES);
    const maxChunkBytes = Math.max(
        1024,
        Math.min(requestedMaxChunkBytes, ACP_USER_INPUT_HARD_LIMIT_BYTES)
    );
    const maxChunks = Math.max(1, positiveInt(options?.maxChunks, ACP_USER_INPUT_MAX_CHUNKS));
    const contextSizeTokens = nonNegativeInt(options?.contextSizeTokens);
    const currentUsedTokens = nonNegativeInt(options?.currentContextUsedTokens);

    if (contextSizeTokens > 0) {
        const limitTokens = Math.floor(contextSizeTokens * ACP_CONTEXT_WINDOW_HARD_RATIO);
        if (currentUsedTokens + estimatedTokens > limitTokens) {
            return {
                status: 'rejected',
                reason: 'context_window_exceeded',
                totalBytes,
                estimatedTokens,
                maxChunks,
                contextSizeTokens,
                message: buildContextWindowMessage({
                    totalKb: toKb(totalBytes),
                    estimatedTokens,
                    currentUsedTokens,
                    contextSizeTokens,
                    limitTokens
                })
            };
        }
    }

    if (totalBytes <= maxChunkBytes) {
        return { status: 'single', totalBytes, estimatedTokens, text };
    }

    const framingReserve = computeFramingReserve(maxChunks);
    let bodyBudget = Math.max(1024, maxChunkBytes - framingReserve);
    const totalKb = toKb(totalBytes);
    let rawChunks = packAtoms(buildAtoms(text, bodyBudget), bodyBudget);

    for (let attempt = 0; attempt < 4; attempt += 1) {
        let worstFramed = 0;
        for (let index = 1; index <= rawChunks.length; index += 1) {
            worstFramed = Math.max(
                worstFramed,
                utf8Bytes(frameChunkBody(index, rawChunks.length, rawChunks[index - 1]))
            );
        }
        if (worstFramed <= maxChunkBytes) break;
        bodyBudget = Math.max(1024, bodyBudget - (worstFramed - maxChunkBytes) - 64);
        rawChunks = packAtoms(buildAtoms(text, bodyBudget), bodyBudget);
    }

    if (rawChunks.length > maxChunks) {
        return {
            status: 'rejected',
            reason: 'too_many_chunks',
            totalBytes,
            estimatedTokens,
            maxChunks,
            requiredChunks: rawChunks.length,
            message: buildTooManyChunksMessage({
                totalKb,
                requiredChunks: rawChunks.length,
                maxChunks,
                maxChunkBytes
            })
        };
    }

    const total = rawChunks.length;
    const chunks = rawChunks.map((rawBody, index) => {
        const index1 = index + 1;
        const framedText = frameChunkBody(index1, total, rawBody);
        return {
            index,
            total,
            rawBody,
            framedText,
            rawBytes: utf8Bytes(rawBody),
            framedBytes: utf8Bytes(framedText),
            isFinal: index1 === total
        };
    });

    return {
        status: 'chunked',
        totalBytes,
        estimatedTokens,
        chunkCount: total,
        chunks,
        noticeMessage: buildChunkedNoticeMessage({ totalKb, chunkCount: total })
    };
};

export const verifyAcpPromptChunkPlan = (
    plan,
    originalText,
    maxChunkBytes = ACP_USER_INPUT_SAFE_CHUNK_BYTES
) => {
    const issues = [];
    if (!plan || plan.status !== 'chunked') return issues;
    const joined = plan.chunks.map((chunk) => chunk.rawBody).join('');
    if (joined !== originalText) issues.push('分片正文拼接后与原文本不一致（存在丢失或错序）');
    if (plan.chunks.length !== plan.chunkCount) issues.push('chunkCount 与实际片数不一致');
    for (const chunk of plan.chunks) {
        if (chunk.framedBytes > maxChunkBytes) {
            issues.push(`第 ${chunk.index + 1} 片超限：${chunk.framedBytes} B`);
        }
        if (utf8Bytes(chunk.framedText) !== chunk.framedBytes) {
            issues.push(`第 ${chunk.index + 1} 片 framedBytes 记账偏差`);
        }
        if (chunk.isFinal !== (chunk.index === plan.chunks.length - 1)) {
            issues.push(`第 ${chunk.index + 1} 片 isFinal 标记错误`);
        }
    }
    return issues;
};
