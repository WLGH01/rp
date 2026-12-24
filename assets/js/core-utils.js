// RP-Hub core: shared utilities, character-card parsing and application configuration.

// --- Shared utilities ---
(function () {
const defaultAvatar = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj48cmVjdCB3aWR0aD0iMTAwIiBoZWlnaHQ9IjEwMCIgZmlsbD0iI2U1ZTdlYiIvPjwvc3ZnPg==';

const generateUUID = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
        const random = Math.random() * 16 | 0;
        const value = character === 'x' ? random : (random & 0x3 | 0x8);
        return value.toString(16);
    });
};

const parseCotCache = new Map();
const parseCot = (text) => {
    if (!text) return { cot: '', rawCot: '', ranges: [], closingTags: '', main: '', isFinished: false };
    if (parseCotCache.has(text)) return parseCotCache.get(text);

    // 重复开标签仍属于分析；只有真正的闭合标签才能放行正文。
    // 兼容 Gemini / Claude 可能输出的 <thought> / <antThinking> / <analysis> 以及标准 <thinking> / <think> / <cot>。
    const tokens = /<(html|script|style|ui_template_updates)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<!--[\s\S]*?(?:-->|$)|```[\s\S]*?(?:```|$)|`[^`\r\n]*`|<\s*(\/?)\s*(thinking|think|thought|antthinking|cot|analysis)\s*>|<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
    const openTags = [];
    const ranges = [];
    let blockStart = 0;
    let cotContent = '';
    let mainContent = '';
    let cursor = 0;
    let hasCot = false;
    const append = (part) => {
        if (openTags.length) cotContent += part;
        else mainContent += part;
    };
    for (const match of text.matchAll(tokens)) {
        append(text.slice(cursor, match.index));
        if (!match[3]) append(match[0]);
        else {
            const tag = match[3].toLowerCase();
            if (!match[2]) {
                hasCot = true;
                if (!openTags.length) blockStart = match.index;
                if (!openTags.includes(tag)) openTags.push(tag);
                if (cotContent) cotContent += '\n';
            } else if (openTags[openTags.length - 1] === tag) {
                openTags.pop();
                if (!openTags.length) ranges.push({ start: blockStart, end: match.index + match[0].length });
            }
        }
        cursor = match.index + match[0].length;
    }
    // 流式拆开的标签暂不展示，下一段到达后会重新解析完整文本。
    append(text.slice(cursor).replace(/<\s*\/?\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking|tho|thou|thoug|though|thought|a|an|ant|antt|antth|antthi|antthin|antthink|antthinki|antthinkin|antthinking|c|co|cot)?\s*$/i, ''));

    if (openTags.length) ranges.push({ start: blockStart, end: text.length });
    const rawCot = cotContent.trim();
    const cot = rawCot.split(/(```[\s\S]*?(?:```|$)|`[^`\r\n]*`)/)
        .map((part, index) => index % 2 ? part : part.replace(/</g, '&lt;')).join('');
    const closingTags = [...openTags].reverse().map(tag => `</${tag}>`).join('');
    const result = { cot, rawCot, ranges, closingTags, main: mainContent.trim(), isFinished: hasCot && !openTags.length };
    parseCotCache.set(text, result);
    // Limit cache size to prevent memory leaks in extremely long sessions
    if (parseCotCache.size > 2000) {
        const firstKey = parseCotCache.keys().next().value;
        parseCotCache.delete(firstKey);
    }
    return result;
};

// 必须以闭合的 ### 或物理换行结束，禁止匹配流式输出末尾的 $，避免流式打字期间因部分提示词提前触发多次重复生图。
const getImageTagRegex = () => /image###((?:(?!image###|###)[^\r\n])+?)(?:###|(?=\r?\n))/gi;

const compressImage = (source, maxWidth = 300, quality = 0.7) => new Promise((resolve) => {
    const image = new Image();
    image.src = source;
    image.onload = () => {
        const scale = Math.min(1, maxWidth / image.width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(image.width * scale);
        canvas.height = Math.round(image.height * scale);
        const context = canvas.getContext('2d');
        context.fillStyle = '#FFFFFF';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
    };
    image.onerror = () => resolve(source);
});

// 头像专用压缩参数。
// 头像在界面里最大也就渲染到卡片封面那么大（几百像素），
// 而导入原始 PNG 立绘可能是 1773×2364、单张 9.4MB（实测）——
// 这 70+MB 过去会被原样 base64 内联进快照，是磁盘与内存的大头。
// 512 宽 + JPEG 0.85 在肉眼几乎无差别的前提下能把单张压到 30~80KB。
const AVATAR_MAX_WIDTH = 512;
const AVATAR_QUALITY = 0.85;

// data URL 的体量估算：base64 部分每 4 个字符 3 字节。
const estimateDataUrlBytes = (dataUrl) => {
    const text = String(dataUrl || '');
    const comma = text.indexOf(',');
    if (comma < 0) return 0;
    const payload = text.length - comma - 1;
    if (!/;base64/i.test(text.slice(0, comma))) return payload;
    const padding = text.endsWith('==') ? 2 : (text.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor(payload / 4) * 3 - padding);
};

// 把头像压到适合内联存储的大小。
//   * 本来就不是 data URL（例如 http 地址、空值）→ 原样返回
//   * 已经是小图（未超过阈值且体积不大）→ 原样返回，避免每次加载都重编码
//   * 压缩后反而更大（小图转 JPEG 可能变大）→ 保留原图
// 失败一律退回原值：宁可头像大一点，也不能把头像弄丢。
const shrinkAvatarDataUrl = async (dataUrl, options = {}) => {
    const text = String(dataUrl || '');
    if (!text.startsWith('data:image/')) return text;

    const maxWidth = Number(options.maxWidth) > 0 ? Number(options.maxWidth) : AVATAR_MAX_WIDTH;
    const quality = Number(options.quality) > 0 ? Number(options.quality) : AVATAR_QUALITY;
    // SVG 等矢量图体积本来就小，重编码成位图只会变糊。
    if (/^data:image\/svg/i.test(text)) return text;

    const originalBytes = estimateDataUrlBytes(text);
    const minBytes = Number(options.minBytes) > 0 ? Number(options.minBytes) : 64 * 1024;
    if (originalBytes > 0 && originalBytes <= minBytes) return text;

    try {
        const image = await new Promise((resolve, reject) => {
            const element = new Image();
            element.onload = () => resolve(element);
            element.onerror = () => reject(new Error('头像解码失败'));
            element.src = text;
        });
        // 尺寸已经很小且体积不大时没必要重编码。
        if (image.width <= maxWidth && originalBytes <= minBytes * 4) return text;

        const scale = Math.min(1, maxWidth / image.width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext('2d');
        // 头像可能是透明 PNG：先铺白底，避免转 JPEG 后透明区域变黑。
        context.fillStyle = '#FFFFFF';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const compressed = canvas.toDataURL('image/jpeg', quality);
        // 压完更大就用原图（小尺寸 PNG 转 JPEG 常见）。
        return estimateDataUrlBytes(compressed) < originalBytes ? compressed : text;
    } catch {
        return text;
    }
};

// 直接从 Blob 压缩头像（ObjectURL → Canvas JPEG），避免大 PNG 先转几十 MB Base64 再解码导致卡顿。
const shrinkAvatarBlob = async (blob, options = {}) => {
    if (!blob || !blob.size) return '';
    const maxWidth = Number(options.maxWidth) > 0 ? Number(options.maxWidth) : AVATAR_MAX_WIDTH;
    const quality = Number(options.quality) > 0 ? Number(options.quality) : AVATAR_QUALITY;
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Image !== 'undefined') {
        const objectUrl = URL.createObjectURL(blob);
        try {
            const image = await new Promise((resolve, reject) => {
                const element = new Image();
                element.onload = () => resolve(element);
                element.onerror = () => reject(new Error('头像解码失败'));
                element.src = objectUrl;
            });
            const scale = Math.min(1, maxWidth / Math.max(1, image.width),
                options.maxHeight > 0 ? options.maxHeight / image.height : 1);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(image.width * scale));
            canvas.height = Math.max(1, Math.round(image.height * scale));
            const context = canvas.getContext('2d');
            context.fillStyle = '#FFFFFF';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            const compressed = canvas.toDataURL('image/jpeg', quality);
            if (compressed && compressed.startsWith('data:image/')) {
                return compressed;
            }
        } catch {
            // 回落下方常规 DataURL 压缩链路
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    }
    return shrinkAvatarDataUrl(await window.RPHubCardUtils.blobToDataUrl(blob), options);
};

// 判断一个头像是否值得压缩（给「一键压缩」统计用）。
const isAvatarWorthShrinking = (dataUrl) => {
    const text = String(dataUrl || '');
    if (!text.startsWith('data:image/')) return false;
    if (/^data:image\/svg/i.test(text)) return false;
    if (/^data:image\/jpeg/i.test(text)) return false;
    return estimateDataUrlBytes(text) > 64 * 1024;
};

const readUsageNumber = (...values) => {
    for (const value of values) {
        const number = Number(value);
        if (Number.isFinite(number) && number >= 0) return Math.round(number);
    }
    return null;
};

const getApiUsagePayload = (data) => {
    if (data?.usage && typeof data.usage === 'object') return data.usage;
    if (data?.usageMetadata && typeof data.usageMetadata === 'object') return data.usageMetadata;
    return null;
};


const normalizeApiUsage = (usage) => {
    const source = usage && typeof usage === 'object' ? usage : {};
    const promptDetails = source.prompt_tokens_details || source.input_tokens_details || {};
    const completionDetails = source.completion_tokens_details || source.output_tokens_details || {};
    const cacheReadTokens = readUsageNumber(
        promptDetails.cached_tokens,
        promptDetails.cache_read_tokens,
        source.prompt_cache_hit_tokens,
        source.cache_read_input_tokens,
        source.cache_read_tokens,
        source.cachedContentTokenCount,
        source.cached_content_token_count
    );
    const reportedCacheWriteTokens = readUsageNumber(
        promptDetails.cache_creation_tokens,
        promptDetails.cache_write_tokens,
        source.cache_creation_input_tokens,
        source.cache_creation_tokens,
        source.cache_write_input_tokens,
        source.cache_write_tokens
    );
    const cacheWriteTokens = reportedCacheWriteTokens ?? 0;
    const promptTokens = readUsageNumber(
        source.prompt_tokens,
        source.promptTokenCount,
        source.inputTokenCount
    );
    const nativeInputTokens = readUsageNumber(source.input_tokens);
    const cacheMissTokens = readUsageNumber(source.prompt_cache_miss_tokens);
    const inputTokens = promptTokens !== null
        ? promptTokens
        : nativeInputTokens !== null
            ? nativeInputTokens + (cacheReadTokens || 0) + cacheWriteTokens
            : cacheMissTokens !== null
                ? cacheMissTokens + (cacheReadTokens || 0)
                : null;
    let outputTokens = readUsageNumber(
        source.completion_tokens,
        source.output_tokens,
        source.candidatesTokenCount,
        source.outputTokenCount
    );
    const reasoningTokens = readUsageNumber(
        completionDetails.reasoning_tokens,
        source.reasoning_tokens,
        source.thoughtsTokenCount
    );
    // Native Gemini separates thoughts. OpenAI completion_tokens already includes them.
    if (source.thoughtsTokenCount != null && source.completion_tokens == null && source.output_tokens == null) {
        outputTokens = (outputTokens ?? 0) + (reasoningTokens ?? 0);
    }
    let totalTokens = readUsageNumber(source.total_tokens, source.totalTokenCount);
    if (totalTokens === null && (inputTokens !== null || outputTokens !== null)) {
        totalTokens = (inputTokens || 0) + (outputTokens || 0);
    }
    const reported = [inputTokens, outputTokens, totalTokens, cacheReadTokens, reasoningTokens, reportedCacheWriteTokens]
        .some(value => value !== null);
    return { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, reported };
};

// Standard text rates per million tokens [uncached, cached, output], 2026-12-19.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// https://ai.google.dev/gemini-api/docs/pricing
const textRates = new Map([
    ['deepseek-flash', [1, .02, 4]],
    ['deepseek-v4-flash', [1, .02, 4]],
    ['deepseek-v4-flash-vision-exp', [1, .02, 4]],
    ['deepseek-v4-pro', [4.5, .15, 13.5]],
    ['gemini-4-carbon', [4, .2, 20]],
    ['gemini-4-neon', [3, .15, 15]],
    ['gemini-helium', [1.5, .075, 7.5]],
    ['gemini-4-hydrogen', [1.5, .075, 7.5]],
    ['gemini-3.8-flash', [.75, .075, 3.75]],
    ['gemini-3.6-flash', [.75, .075, 3.75]],
    ['gemini-3.5-flash-lite', [.3, .03, 2.5]],
    ['gemini-3.1-flash-lite', [.25, .025, 1.5]],
    ['gemini-3.1-pro-preview', [2, .2, 12]],
    ['gemini-3.1-pro-preview-customtools', [2, .2, 12]],
    ['gemini-3-flash-preview', [.5, .05, 3]]
]);
const holidayRanges = [
    [20260101, 20260103], [20260215, 20260223], [20260404, 20260406],
    [20260501, 20260505], [20260619, 20260621], [20260925, 20260927], [20261001, 20261007],
    [20270101, 20270103], [20270205, 20270213], [20270403, 20270405],
    [20270501, 20270505], [20270609, 20270609], [20270915, 20270915], [20271001, 20271007]
];
const isDeepSeekPeak = timestamp => {
    const date = new Date(timestamp + 8 * 3600000);
    const hour = date.getUTCHours();
    const day = date.getUTCFullYear() * 10000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
    return date.getUTCDay() % 6 !== 0 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))
        && !holidayRanges.some(([start, end]) => day >= start && day <= end);
};
// https://www.siliconflow.cn/pricing — CNY per million, same order as textRates.
const siliconRates = new Map([
    ['deepseek-ai/deepseek-v4.1-flash', [2, .04, 8]],
    ['deepseek-ai/deepseek-v4-flash', [3, .3, 9]],
    ['deepseek-ai/deepseek-v4-pro', [12, 1, 24]],
    ['deepseek-ai/deepseek-v3.2', [4, .4, 6]],
    ['pro/deepseek-ai/deepseek-v3.2', [4, .4, 6]],
    ['deepseek-ai/deepseek-v3.1-terminus', [4, .4, 12]],
    ['qwen/qwen3.8-27b', [3, 3, 12]],
    ['qwen/qwen3.6-35b-a3b', [1.8, 1.8, 10.8]],
    ['qwen/qwen3.6-27b', [3, 3, 18]],
    ['zai-org/glm-5.3-flash', [.8, .23, 2.8]],
    ['zai-org/glm-5.3', [8, 2, 28]],
    ['zai-org/glm-5.2', [8, 2, 28]],
    ['zai-org/glm-4.5-air', [1, 1, 6]],
    ['thudm/glm-4-32b-0414', [1.89, 1.89, 1.89]],
    ['thudm/glm-z1-9b-0414', [0, 0, 0]],
    ['moonshotai/kimi-k2.7-code', [6.5, 1.3, 27]],
    ['pro/moonshotai/kimi-k2.6', [6.5, 1.1, 27]],
    ['xingchenagi/xing4.1-preview', [.3, .015, 1.2]],
    ['inclusionai/ling-flash-2.0', [1, 1, 4]],
    ['meituan-longcat/longcat-2.0', [5, .1, 20]],
    ['bytedance-seed/seed-oss-36b-instruct', [1.5, 1.5, 4]]
]);
// OpenRouter model pages show indicative prices. Actual routing can vary.
const routerRates = new Map([
    ['deepseek/deepseek-v4-flash', [.07, .014, .14]],
    ['deepseek/deepseek-v4-pro', [.881228, .2, 1.5082]],
    ['google/gemini-3-flash-preview', [.5, .05, 3]],
    ['google/gemini-3.1-pro-preview', [2, .2, 12]]
]);
const estimateApiCost = record => {
    if (!record || record.providerKind === 'acp' || record.providerId === 'antigravity-acp') return null;
    const url = String(record.apiUrl || '').trim();
    const ds = url ? /^https:\/\/api\.deepseek\.com(?::443)?(?:\/|$)/i.test(url) : record.providerId === 'deepseek';
    const google = url ? /^https:\/\/generativelanguage\.googleapis\.com(?::443)?(?:\/|$)/i.test(url) : record.providerId === 'google-ai-studio';
    const sf = url ? /^https:\/\/api\.siliconflow\.cn(?::443)?(?:\/|$)/i.test(url) : record.providerId === 'siliconflow';
    const router = url ? /^https:\/\/openrouter\.ai(?::443)?(?:\/|$)/i.test(url) : record.providerId === 'openrouter';
    if (!ds && !google && !sf && !router) return null;
    const currency = ds || sf ? 'CNY' : 'USD';
    const provider = ds ? 'DeepSeek' : google ? 'Google AI Studio' : sf ? '硅基流动' : 'OpenRouter';
    if (router && Number.isFinite(record.reportedCost) && record.reportedCost >= 0) {
        return { provider, currency, amount: record.reportedCost };
    }
    const model = String(record.model || '').trim().toLowerCase().replace(/^models\//, '');
    const { inputTokens: input, outputTokens: output, timestamp } = record;
    const cached = record.cacheReadTokens ?? 0;
    let rates = sf ? siliconRates.get(model) : router ? routerRates.get(model) : textRates.get(model);
    if (router && model.endsWith(':free')) rates = [0, 0, 0];
    if (!rates || ((ds || google) && ds !== model.startsWith('deepseek-')) || cached > input ||
        ![input, output, cached, timestamp].every(n => Number.isFinite(n) && n >= 0)) {
        return { provider, currency, amount: null };
    }
    if (/^(?:google\/)?gemini-3\.1-pro-/.test(model) && input > 200000) rates = [4, .4, 18];
    let multiplier = 1;
    if (sf && /^deepseek-ai\/deepseek-v4(?:\.1)?-flash$/.test(model)) {
        const hour = new Date(timestamp + 8 * 3600000).getUTCHours();
        if (hour >= 2 && hour < 8) multiplier = .5;
    }
    if ((ds && isDeepSeekPeak(timestamp)) ||
        (google && /^gemini-3\.[68]-flash$/.test(model) && timestamp >= Date.UTC(2027, 0, 1))) multiplier = 2;
    const [miss, hit, generated] = rates;
    const amount = ((input - cached) * miss + cached * hit + output * generated) * multiplier / 1e6;
    return { provider, currency, amount };
};
const formatApiCost = ({ currency, amount }) => {
    if (amount == null) return '未计价';
    const symbol = currency === 'CNY' ? '¥' : '$';
    return amount > 0 && amount < .000001 ? '<' + symbol + '0.000001' : symbol + amount.toFixed(6);
};

const classifyUsageProvider = (record) => {
    const kind = String(record?.providerKind || '').trim().toLowerCase();
    const pid = String(record?.providerId || '').trim().toLowerCase();
    const apiUrl = String(record?.apiUrl || '').trim().toLowerCase();
    if (kind === 'acp' || pid === 'antigravity-acp' || /\/acp(?:\/|$|\?)/.test(apiUrl)) return 'acp';
    if (kind === 'deepseek' || pid === 'deepseek' || apiUrl.includes('api.deepseek.com')) return 'deepseek';
    return 'openai';
};

const matchesUsageModel = (record, targetModel, targetProviderId = '') => {
    const model = String(targetModel || '').trim();
    if (!model) return false;
    if (String(record?.model || '').trim() !== model) return false;
    const targetPid = String(targetProviderId || '').trim();
    const recordPid = String(record?.providerId || '').trim();
    if (targetPid && recordPid && targetPid !== recordPid) return false;
    return true;
};

const computeCacheHitRate = (inputTokens, cacheReadTokens) => {
    if (!Number.isFinite(inputTokens) || inputTokens <= 0) return null;
    if (!Number.isFinite(cacheReadTokens)) return null;
    const ratio = Math.min(1, Math.max(0, cacheReadTokens / inputTokens));
    return ratio * 100;
};

const formatCacheHitRate = (rate) => (
    Number.isFinite(rate) ? `${rate.toFixed(1)}%` : '—'
);

const stringifyErrorDetail = (detail) => {
    if (detail === null || detail === undefined) return '';
    if (typeof detail === 'string') return detail;
    try {
        return JSON.stringify(detail, null, 2);
    } catch (_) {
        return String(detail);
    }
};

const getApiErrorStatus = (payload, fallbackStatus) => {
    const candidates = [
        payload?.status,
        payload?.statusCode,
        payload?.code,
        payload?.error?.status,
        payload?.error?.statusCode,
        payload?.error?.code,
        fallbackStatus
    ];
    return candidates.find(value => (
        value !== undefined && value !== null && value !== '' && /^\d+$/.test(String(value))
    )) || '';
};

const formatApiErrorMessage = (status, detail) => {
    const lines = [];
    if (status !== undefined && status !== null && status !== '') lines.push(`API Error: ${status}`);
    lines.push(stringifyErrorDetail(detail).trim() || '请求失败');
    return lines.join('\n');
};

const extractApiErrorMessage = (payload, fallbackStatus = '') => {
    if (!payload || typeof payload !== 'object') return '';
    const error = payload.error;
    const status = getApiErrorStatus(payload, fallbackStatus);
    if (typeof error === 'string') return formatApiErrorMessage(status, error);
    if (error && typeof error === 'object') {
        return formatApiErrorMessage(
            status,
            error.message || error.detail || payload.message || payload.detail || error
        );
    }
    const detail = payload.message || payload.detail;
    return detail ? formatApiErrorMessage(status, detail) : '';
};

// 推理强度（reasoning_effort）的归一。
//
// 背景（实测 CLIProxyAPI v8.0.5，OpenAI 兼容 /v1/chat/completions）：Gemini 系模型
// **不传 reasoning_effort** 时 reasoning_content 恒为 null，而 reasoning_tokens 照常消耗
// ——即「思考照跑，只是不回传」，界面上的「默认」因此静默变成「看不到思考过程」。
// 同一条地址上 DeepSeek 系不传也会正常回传，于是现象看起来像「换了 API 地址就没思考」，
// 实际是 Gemini 侧对缺省值取了 none。实测各档位（同一网关、同一提示词）：
//   不传 → 无    none → 无    low → 视模型而定    medium / high / max → 有
// 界面「默认」的语义是「不干预」，不是「关闭思考」，故对 Gemini 缺省补 medium
// （实测能稳定吐出 reasoning_content 的最低档）；其余情况一律原样透传，
// 用户显式选的 none / low 不会被改写。
const REASONING_EFFORT_VALUES = ['none', 'minimal', 'low', 'medium', 'high', 'max'];
const DEFAULT_GEMINI_REASONING_EFFORT = 'medium';
const isGoogleAiStudio = url => /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai\/*$/i.test(String(url || '').trim());
const resolveRequestReasoningEffort = (model, effort, apiUrl) => {
    const explicit = String(effort ?? '').trim().toLowerCase();
    if (REASONING_EFFORT_VALUES.includes(explicit)) return explicit;
    if (isGoogleAiStudio(apiUrl)) return '';
    return /gemini/i.test(String(model ?? '')) ? DEFAULT_GEMINI_REASONING_EFFORT : '';
};


// Toast icons name the action the message reports, so call sites only pass a status.
const toastIcons = {
    success: '<path d="M20 6 9 17l-5-5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
    warning: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    error: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
    wait: '<path d="M5 22h14M5 2h14M17 22v-4.2a2 2 0 0 0-.6-1.4L12 12l-4.4 4.4a2 2 0 0 0-.6 1.4V22M7 2v4.2a2 2 0 0 0 .6 1.4L12 12l4.4-4.4a2 2 0 0 0 .6-1.4V2"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    trash: '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m5 5v6m4-6v6"/>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
    upload: '<path d="M12 15V3M7 8l5-5 5 5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
    starOff: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>',
    star: '<path fill="currentColor" d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8m0-5v5h-5"/>',
    rename: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    branch: '<path d="M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9"/>',
    model: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    swap: '<path d="m16 3 4 4-4 4M20 7H4m4 14-4-4 4-4m-4 4h16"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>'
};
// First match wins, so the more specific wording comes first.
const toastIconRules = [
    [/正在|稍后|等待/, 'wait'],
    [/复制/, 'copy'],
    [/删除|清空|清理|清除/, 'trash'],
    [/导出/, 'download'],
    [/导入/, 'upload'],
    [/取消收藏/, 'starOff'],
    [/收藏/, 'star'],
    [/图片|生图/, 'image'],
    [/重新生成|重试/, 'refresh'],
    [/改名|重命名/, 'rename'],
    [/分支/, 'branch'],
    [/模型/, 'model'],
    [/中止|停止/, 'stop'],
    [/切换|进入/, 'swap'],
    [/保存/, 'save']
];
const getToastIcon = (message, type = 'info') => {
    // A failure or caution should read as such, whatever the action was.
    if (type === 'error') return toastIcons.error;
    const icon = toastIconRules.find(([pattern]) => pattern.test(String(message)))?.[1];
    if (type === 'warning') return toastIcons[icon === 'wait' ? 'wait' : 'warning'];
    return toastIcons[icon] || toastIcons[type] || toastIcons.info;
};

window.RPHubUtils = {
    isGoogleAiStudio,
    AVATAR_MAX_WIDTH,
    AVATAR_QUALITY,
    compressImage,
    defaultAvatar,
    estimateDataUrlBytes,
    extractApiErrorMessage,
    formatApiErrorMessage,
    generateUUID,
    getApiUsagePayload,
    estimateApiCost,
    formatApiCost,
    classifyUsageProvider,
    computeCacheHitRate,
    formatCacheHitRate,
    matchesUsageModel,
    getImageTagRegex,
    getToastIcon,
    isAvatarWorthShrinking,
    normalizeApiUsage,
    parseCot,
    resolveRequestReasoningEffort,
    shrinkAvatarBlob,
    shrinkAvatarDataUrl,
    stringifyErrorDetail
};
})();

// --- Character-card utilities ---
(function () {
    const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
    const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

    const { imageStyleArtists } = window.RPHubBuiltinContent;

    // ===== 生图风格：自定义画师串的命名预设（保存 / 删除）=====
    //
    // 背景：生图风格原先只有内置那几项 + 一个「自定义」文本框，画师串只能现场手填，
    // 换一次就要重新粘一遍。这里允许把自定义画师串存成命名预设：存「可爱风格」，
    // 下拉里就显示「可爱风格(自定义)」，与内置风格并列。
    //
    // 为什么是全局资产（不进 IMAGE_PROFILE_FIELDS）：
    // 需求是「保存下来的风格在所有生图方式下都能选到」。若塞进生图预设的 profile，
    // 换个生图服务（NAI 网关 / 官方 API / SD / ComfyUI）就看不到自己存过的风格了。
    // 「当前选了哪一个」仍然是 imageStyle 字段本身，那个照旧随生图预设走。
    const IMAGE_STYLE_PRESET_PREFIX = 'custom:';
    const IMAGE_STYLE_PRESET_LIMIT = 50;

    // 预设 id 编进 imageStyle 的值里（'custom:<id>'），而不是另开一个「当前风格预设」字段：
    // 四个生图方式、生图正则、缓存指纹、界面上都只认 imageStyle 这一个字段，
    // 少一处状态就少一处能对不上的地方。
    const isImageStylePresetValue = (style) => String(style ?? '').startsWith(IMAGE_STYLE_PRESET_PREFIX);
    const parseImageStylePresetValue = (style) => (
        isImageStylePresetValue(style) ? String(style).slice(IMAGE_STYLE_PRESET_PREFIX.length) : ''
    );
    const imageStylePresetValue = (id) => `${IMAGE_STYLE_PRESET_PREFIX}${String(id ?? '')}`;

    const imageNegativeField = ({ imageProvider }) => {
        if (imageProvider === 'stable-diffusion') return 'sdNegativePrompt';
        if (imageProvider === 'comfyui') return 'comfyNegativePrompt';
        if (imageProvider === 'novelai-official' || imageProvider === 'langbai') return 'naiOfficialNegativePrompt';
        return 'naiGatewayNegativePrompt';
    };

    // Forge 的显式架构优先。没有架构时按底模名识别，未知底模按文件名隔离。
    const imageStyleModel = (settings) => {
        const comfy = settings.imageProvider === 'comfyui';
        if (!comfy && settings.imageProvider !== 'stable-diffusion') {
            const model = settings.imageProvider === 'langbai' ? settings.langbaiModel
                : settings.imageProvider === 'novelai-official' ? settings.naiOfficialModel : settings.imageModel;
            return /-3(?:-|$)/.test(model || '') ? 'nai3' : 'nai';
        }
        const arch = String(comfy ? settings.comfyStyleModel || '' : settings.sdUiPreset || '').trim().toLowerCase();
        if (arch) return arch;
        const file = String((comfy ? settings.comfyCheckpoint : settings.sdModel) || '')
            .split(/[\\/]/).pop().toLowerCase().replace(/\s*\[[a-f0-9]+\]$/, '').trim();
        if (/krea/.test(file)) return 'krea';
        if (/anima(?!te|tion|l)/.test(file)) return 'anima';
        if (/xl|illustrious|pony/.test(file)) return 'xl';
        return file ? 'model:' + file : comfy ? 'workflow' : 'server';
    };

    // 丢掉坏条目，按位置生成稳定的兜底 id，避免多次解析时选中项漂移。
    const normalizeImageStylePresets = (presets) => {
        const list = Array.isArray(presets) ? presets : [];
        const seen = new Set();
        const out = [];
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const name = String(item.name || '').trim();
            const artists = String(item.artists || '').trim();
            if (!name || !artists) continue;
            let id = String(item.id || '').trim() || `style-${out.length + 1}`;
            while (seen.has(id)) id = `${id}-1`;
            seen.add(id);
            const record = { id, name, artists };
            copyStylePreviews(record, item);
            if (item.model) record.model = String(item.model).trim();
            if (typeof item.negative === 'string') record.negative = item.negative.trim();
            out.push(record);
            if (out.length >= IMAGE_STYLE_PRESET_LIMIT) break;
        }
        return out;
    };

    const findImageStylePreset = (presets, id) => {
        const target = String(id ?? '');
        if (!target) return null;
        return normalizeImageStylePresets(presets).find(item => item.id === target) || null;
    };

    // 保存/更新一条。传 id 且命中则覆盖，同名也视为更新那一条
    // （否则连点两次「可爱风格」会出现两个一模一样的选择项）。
    // 返回 { presets, id, added, error }，由调用方决定提示文案。
    const upsertImageStylePreset = (presets, entry = {}) => {
        const list = normalizeImageStylePresets(presets);
        const name = String(entry.name || '').trim();
        const artists = String(entry.artists || '').trim();
        if (!name) return { presets: list, id: '', added: false, error: '预设名称不能为空' };
        if (!artists) return { presets: list, id: '', added: false, error: '画师串不能为空' };
        const targetId = String(entry.id || '').trim();
        const model = String(entry.model || '').trim();
        const sameModel = item => (item.model || '') === model;
        const index = targetId ? list.findIndex(item => item.id === targetId && sameModel(item)) : -1;
        const useIndex = index !== -1 ? index : list.findIndex(item => item.name === name && sameModel(item));
        if (useIndex === -1 && list.length >= IMAGE_STYLE_PRESET_LIMIT) {
            return { presets: list, id: '', added: false, error: `最多保存 ${IMAGE_STYLE_PRESET_LIMIT} 个风格预设` };
        }
        const record = {
            id: useIndex !== -1
                ? list[useIndex].id
                : `style-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            name,
            artists
        };
        if (model) record.model = model;
        copyStylePreviews(record, entry.previews || entry.preview != null ? entry : list[useIndex]);
        if (typeof entry.negative === 'string') record.negative = entry.negative.trim();
        if (useIndex !== -1) list[useIndex] = record;
        else list.push(record);
        return { presets: list, id: record.id, added: useIndex === -1 };
    };

    const removeImageStylePreset = (presets, id) => normalizeImageStylePresets(presets)
        .filter(item => item.id !== String(id ?? ''));

    // 风格下拉里的显示名：自定义预设统一带「(自定义)」后缀，
    // 一眼区分「内置风格」与「自己存的风格」。
    const imageStylePresetLabel = (name) => `${String(name || '').trim()}(自定义)`;

    const isStylePreview = value => typeof value === 'string' && value.length < 400000
        && value.startsWith('data:image/jpeg;base64,');
    // 第一张为封面，单图继续使用旧字段，避免重复存储图片。
    // 编辑时把缩略图和原图编号绑在一起，设封面、移除时两者同时移动。
    const styleImages = item => {
        const previews = Array.isArray(item?.previews) ? item.previews : [item?.preview];
        return previews.flatMap((preview, i) => {
            if (!isStylePreview(preview)) return [];
            const id = item?.originalIds?.[i];
            const original = typeof id === 'string' && /^(server|local):[a-zA-Z0-9_-]{1,100}$/.test(id) ? id : '';
            return [{ preview, original }];
        });
    };
    const stylePreviews = item => styleImages(item).map(image => image.preview);
    const copyStylePreviews = (target, source) => {
        const images = styleImages(source);
        if (images.length === 1) target.preview = images[0].preview;
        else if (images.length) target.previews = images.map(image => image.preview);
        if (images.some(image => image.original)) target.originalIds = images.map(image => image.original);
    };
    // 四个生图方式共用画师串解析。
    const getImageStyleArtists = (style, customArtists = '', stylePresets = [], overrides = {}) => {
        const rawStyle = String(style ?? '');
        if (isImageStylePresetValue(rawStyle)) {
            const preset = findImageStylePreset(stylePresets, parseImageStylePresetValue(rawStyle));
            // 文本框优先：选中预设时已把它的画师串载入文本框，用户改动即所见即所得。
            // 文本框为空（或预设被删掉）时退回预设里存的那一份，绝不静默换成内置风格出图。
            return customArtists || preset?.artists || '';
        }
        if (rawStyle === 'custom') return customArtists || '';
        const normalizedStyle = rawStyle === 'default' ? 'vertical' : rawStyle === 'hentai' ? 'r18' : rawStyle;
        return overrides?.[normalizedStyle]?.artists || imageStyleArtists[normalizedStyle] || imageStyleArtists.vertical;
    };

    const normalizeNativeReasoningPart = (value) => {
        if (value === null || value === undefined) return '';
        if (typeof value === 'string') return value;
        if (Array.isArray(value)) return value.map(normalizeNativeReasoningPart).join('');
        if (typeof value === 'object') {
            const keys = ['text', 'content', 'summary', 'reasoning', 'reasoning_content', 'thinking', 'thought', 'value'];
            for (const key of keys) {
                const text = normalizeNativeReasoningPart(value[key]);
                if (text) return text;
            }
            return '';
        }
        return String(value);
    };

    const isNativeReasoningPart = part => part?.thought === true
        || /reason|thinking|thought/i.test(String(part?.type || ''));

    const extractNativeReasoning = (source = {}) => {
        if (!source || typeof source !== 'object') return '';
        const directKeys = ['reasoning_content', 'reasoning', 'thinking', 'thinking_content', 'thought', 'thoughts', 'reasoning_text'];
        for (const key of directKeys) {
            const text = normalizeNativeReasoningPart(source[key]);
            if (text) return text;
        }
        if (Array.isArray(source.reasoning_details)) {
            const text = normalizeNativeReasoningPart(source.reasoning_details);
            if (text) return text;
        }
        if (Array.isArray(source.content)) {
            return source.content.filter(isNativeReasoningPart).map(normalizeNativeReasoningPart).join('');
        }
        return '';
    };

    const normalizeRegexModifiers = (pattern, flags = 'g') => {
        let normalizedPattern = pattern;
        let normalizedFlags = flags;
        for (const modifier of ['s', 'i', 'm']) {
            const marker = `(?${modifier})`;
            if (!normalizedPattern.includes(marker)) continue;
            normalizedPattern = normalizedPattern.split(marker).join('');
            if (!normalizedFlags.includes(modifier)) normalizedFlags += modifier;
        }
        return { pattern: normalizedPattern, flags: normalizedFlags };
    };

    const protectedContentPattern = /(<!DOCTYPE html>[\s\S]*?<\/html>|<html\b[^>]*>[\s\S]*?<\/html>|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!DOCTYPE html>[\s\S]*$|<html\b[^>]*>[\s\S]*$|<script\b[^>]*>[\s\S]*$|<style\b[^>]*>[\s\S]*$|<ui_template_updates\b[^>]*>[\s\S]*?(?:<\/ui_template_updates>|$)|<!--[\s\S]*?(?:-->|$)|```[\s\S]*?```|```[\s\S]*$|`[^`]+`|<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>)/gi;
    const exactProtectedContentPattern = new RegExp('^' + protectedContentPattern.source + '$', 'i');
    const splitProtectedText = (text) => {
        const source = String(text || '');
        const parts = [];
        const appendPlain = value => value.split(protectedContentPattern).forEach(part => {
            if (part) parts.push({ text: part, protected: exactProtectedContentPattern.test(part) });
        });
        let cursor = 0;
        for (const { start, end } of window.RPHubUtils.parseCot(source).ranges) {
            appendPlain(source.slice(cursor, start));
            parts.push({ text: source.slice(start, end), protected: true });
            cursor = end;
        }
        appendPlain(source.slice(cursor));
        return parts;
    };
    const transformUnprotectedText = (text, transform) => splitProtectedText(text)
        .map(part => part.protected ? part.text : transform(part.text))
        .join('');

    const findUnprotectedMatches = (text, pattern, { includeUiTemplateUpdates = false } = {}) => {
        const source = String(text || '');
        let offset = 0;
        const matches = [];
        splitProtectedText(source).forEach(({ text: part, protected: isProtected }) => {
            // 变量解析器只需看到块的开标签；块内 JSON 仍不参与普通匹配。
            const searchable = !isProtected ? part : includeUiTemplateUpdates
                ? (part.match(/^<ui_template_updates\b[^>]*>/i)?.[0] || '') : '';
            if (searchable) {
                const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
                const matcher = new RegExp(pattern.source, flags.replace('y', ''));
                let match;
                while ((match = matcher.exec(searchable)) !== null) {
                    match.index += offset;
                    matches.push(match);
                    if (!match[0]) matcher.lastIndex += 1;
                }
            }
            offset += part.length;
        });
        return matches;
    };
    const findLastUnprotectedMatch = (text, pattern, options) => {
        const match = findUnprotectedMatches(text, pattern, options).pop();
        return match ? { index: match.index, text: match[0] } : null;
    };

    const encodeUtf8 = (value) => {
        if (textEncoder) return textEncoder.encode(String(value ?? ''));
        const encoded = encodeURIComponent(String(value ?? ''));
        const bytes = [];
        for (let i = 0; i < encoded.length; i += 1) {
            if (encoded[i] === '%') {
                bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16));
                i += 2;
            } else {
                bytes.push(encoded.charCodeAt(i));
            }
        }
        return new Uint8Array(bytes);
    };

    const decodeUtf8 = (bytes) => {
        if (textDecoder) return textDecoder.decode(bytes);
        let encoded = '';
        for (let i = 0; i < bytes.length; i += 1) {
            const hex = bytes[i].toString(16);
            encoded += '%' + (hex.length === 1 ? '0' + hex : hex);
        }
        try {
            return decodeURIComponent(encoded);
        } catch (_) {
            let text = '';
            for (let i = 0; i < bytes.length; i += 1) {
                text += String.fromCharCode(bytes[i]);
            }
            return text;
        }
    };

    const toBytes = (value) => {
        if (value instanceof Uint8Array) return value;
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        if (ArrayBuffer.isView(value)) {
            return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        }
        throw new TypeError('Expected ArrayBuffer or Uint8Array');
    };

    const encodeBase64Utf8 = (value) => {
        const bytes = encodeUtf8(value);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 1) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    };

    const decodeBase64Utf8 = (value) => {
        try {
            const binary = atob(String(value || '').trim());
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) {
                bytes[i] = binary.charCodeAt(i);
            }
            return decodeUtf8(bytes);
        } catch (_) {
            return String(value || '');
        }
    };

    const readPngChunks = (buffer) => {
        const bytes = toBytes(buffer);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const chunks = {};
        let offset = 8;

        try {
            while (offset + 8 <= bytes.byteLength) {
                const length = view.getUint32(offset, false);
                const type = String.fromCharCode(
                    view.getUint8(offset + 4),
                    view.getUint8(offset + 5),
                    view.getUint8(offset + 6),
                    view.getUint8(offset + 7)
                );
                const dataStart = offset + 8;
                const dataEnd = dataStart + length;
                if (dataEnd + 4 > bytes.byteLength) break;

                const data = bytes.slice(dataStart, dataEnd);
                if (type === 'tEXt') {
                    const splitIndex = data.indexOf(0);
                    if (splitIndex !== -1) {
                        const key = decodeUtf8(data.slice(0, splitIndex));
                        chunks[key] = decodeUtf8(data.slice(splitIndex + 1));
                    }
                } else if (type === 'iTXt') {
                    let cursor = 0;
                    while (cursor < data.length && data[cursor] !== 0) cursor += 1;
                    const key = decodeUtf8(data.slice(0, cursor));
                    cursor += 1;

                    if (cursor + 2 <= data.length) {
                        const compressionFlag = data[cursor];
                        cursor += 2;
                        while (cursor < data.length && data[cursor] !== 0) cursor += 1;
                        cursor += 1;
                        while (cursor < data.length && data[cursor] !== 0) cursor += 1;
                        cursor += 1;

                        if (key && cursor < data.length && compressionFlag === 0) {
                            chunks[key] = decodeUtf8(data.slice(cursor));
                        }
                    }
                }

                offset += 12 + length;
            }
        } catch (error) {
            console.warn('PNG chunk read failed:', error);
        }

        return chunks;
    };

    const findPngCharacterPayload = (chunks) => {
        if (chunks.chara) return chunks.chara;
        if (chunks.ccv3) return chunks.ccv3;
        return Object.values(chunks).find((value) => {
            const text = String(value || '').trim();
            return text.length > 50 && (text.startsWith('{') || text.startsWith('ey'));
        }) || '';
    };

    const parseCharacterPayload = (payload) => {
        try {
            return JSON.parse(decodeBase64Utf8(payload));
        } catch (_) {
            return JSON.parse(String(payload || ''));
        }
    };

    const inflateZlibBytes = async (bytes) => {
        if (typeof DecompressionStream !== 'function') return null;
        try {
            const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
            const buf = await new Response(stream).arrayBuffer();
            return new Uint8Array(buf);
        } catch {
            return null;
        }
    };

    const readPngChunksAsync = async (buffer) => {
        const chunks = readPngChunks(buffer);
        if (chunks.chara || chunks.ccv3) return chunks;
        // 兜底：若角色卡使用了 zlib 压缩的 zTXt 或压缩 iTXt，通过原生 DecompressionStream 解压
        const bytes = toBytes(buffer);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 8;
        try {
            while (offset + 8 <= bytes.byteLength) {
                const length = view.getUint32(offset, false);
                const type = String.fromCharCode(
                    view.getUint8(offset + 4),
                    view.getUint8(offset + 5),
                    view.getUint8(offset + 6),
                    view.getUint8(offset + 7)
                );
                const dataStart = offset + 8;
                const dataEnd = dataStart + length;
                if (dataEnd + 4 > bytes.byteLength) break;

                if (type === 'zTXt' || type === 'iTXt') {
                    const data = bytes.slice(dataStart, dataEnd);
                    let cursor = 0;
                    while (cursor < data.length && data[cursor] !== 0) cursor += 1;
                    const key = decodeUtf8(data.slice(0, cursor));
                    cursor += 1;
                    if (type === 'zTXt' && key && cursor + 1 < data.length && data[cursor] === 0) {
                        const inflated = await inflateZlibBytes(data.slice(cursor + 1));
                        if (inflated) chunks[key] = decodeUtf8(inflated);
                    } else if (type === 'iTXt' && key && cursor + 2 <= data.length) {
                        const compressionFlag = data[cursor];
                        const compressionMethod = data[cursor + 1];
                        cursor += 2;
                        while (cursor < data.length && data[cursor] !== 0) cursor += 1;
                        cursor += 1;
                        while (cursor < data.length && data[cursor] !== 0) cursor += 1;
                        cursor += 1;
                        if (compressionFlag === 1 && compressionMethod === 0 && cursor < data.length) {
                            const inflated = await inflateZlibBytes(data.slice(cursor));
                            if (inflated) chunks[key] = decodeUtf8(inflated);
                        }
                    }
                }
                offset += 12 + length;
            }
        } catch (error) {
            console.warn('PNG compressed chunk read failed:', error);
        }
        return chunks;
    };

    const isPngBuffer = (bytes) => (
        bytes.byteLength >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
        && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
    );

    const parseCharacterCardBuffer = async (input) => {
        const bytes = toBytes(input);
        if (!bytes.byteLength) throw new Error('角色卡文件为空');
        if (isPngBuffer(bytes)) {
            const chunks = await readPngChunksAsync(bytes);
            const payload = findPngCharacterPayload(chunks);
            if (!payload) {
                const error = new Error('PNG 中未找到角色卡数据');
                error.chunks = chunks;
                throw error;
            }
            return { format: 'png', bytes, chunks, payload, data: parseCharacterPayload(payload) };
        }
        const text = decodeUtf8(bytes).replace(/^\uFEFF/, '').trim();
        if (text.startsWith('{')) {
            try {
                return { format: 'json', bytes, data: JSON.parse(text) };
            } catch (error) {
                throw new Error(`角色卡 JSON 解析失败：${error.message}`);
            }
        }
        throw new Error('不支持的角色卡文件格式（仅支持 PNG / JSON）');
    };

    const parsePngCharacterData = (buffer) => {
        const chunks = readPngChunks(buffer);
        const payload = findPngCharacterPayload(chunks);
        if (!payload) {
            const error = new Error('No character data found in PNG');
            error.chunks = chunks;
            throw error;
        }
        return {
            chunks,
            payload,
            data: parseCharacterPayload(payload)
        };
    };

    const mapExportItems = (items, mapper) => (
        Array.isArray(items) ? items.map((item, index) => mapper(item, index)) : []
    );

    const cloneJsonValue = (value, fallback) => {
        if (value === undefined || value === null) return fallback;
        try {
            return JSON.parse(JSON.stringify(value));
        } catch (_) {
            return fallback;
        }
    };

    const toNumber = (value, fallback = null) => {
        if (value === undefined || value === null || value === '') return fallback;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    };

    const toBoolean = (value, fallback = false) => {
        if (value === undefined || value === null || value === '') return fallback;
        if (typeof value === 'string') {
            const normalized = value.trim().toLowerCase();
            if (normalized === 'true') return true;
            if (normalized === 'false') return false;
        }
        return !!value;
    };

    const normalizeOptionalDepth = (value) => {
        if (value === null || value === undefined || value === '') return null;
        const num = Number(value);
        return Number.isFinite(num) ? num : null;
    };

    const normalizeRegexScript = (script = {}, options = {}) => {
        const normalized = { ...script };
        const fallbackScope = options.fallbackScope || 'character';
        const systemNames = Array.isArray(options.systemNames) ? options.systemNames : [];
        if (normalized.disabled !== undefined) normalized.enabled = !normalized.disabled;
        else if (normalized.enabled === undefined) normalized.enabled = true;
        if (!normalized.name && normalized.scriptName) normalized.name = normalized.scriptName;
        if (!normalized.regex && normalized.findRegex) normalized.regex = normalized.findRegex;
        if (!normalized.replacement && normalized.replaceString !== undefined) normalized.replacement = normalized.replaceString;
        if (!normalized.flags && normalized.regexFlags) normalized.flags = normalized.regexFlags;
        if (!normalized.flags) normalized.flags = 'g';
        if (!Array.isArray(normalized.placement)) normalized.placement = [1, 2];
        if (normalized.markdownOnly === undefined) normalized.markdownOnly = false;
        if (normalized.promptOnly === undefined) normalized.promptOnly = false;
        if (normalized.runOnEdit === undefined) normalized.runOnEdit = false;
        normalized.minDepth = normalizeOptionalDepth(normalized.minDepth);
        normalized.maxDepth = normalizeOptionalDepth(normalized.maxDepth);
        if (Array.isArray(normalized.trimStrings)) {
            normalized.trimStrings = normalized.trimStrings.map(s => String(s ?? ''));
        } else if (Array.isArray(normalized.trim_strings)) {
            normalized.trimStrings = normalized.trim_strings.map(s => String(s ?? ''));
        }
        if (normalized.substituteRegex !== undefined) {
            const subNum = Number(normalized.substituteRegex);
            normalized.substituteRegex = Number.isFinite(subNum) ? subNum : 0;
        }
        normalized.scope = normalized.scope === 'global'
            || fallbackScope === 'global'
            || systemNames.includes(normalized.name || normalized.scriptName)
            ? 'global'
            : 'character';
        delete normalized.disabled;
        return normalized;
    };

    const normalizeImportedRegexScript = (script = {}, options = {}) => {
        const normalized = { ...script };
        if (!normalized.name) normalized.name = normalized.scriptName || normalized.script_name || 'Regex Script';
        if (!normalized.regex) normalized.regex = normalized.findRegex || normalized.find_regex || '';
        if (normalized.regex.startsWith('/') && normalized.regex.lastIndexOf('/') > 0) {
            const lastSlash = normalized.regex.lastIndexOf('/');
            const possibleFlags = normalized.regex.slice(lastSlash + 1);
            if (/^[gimsuy]*$/.test(possibleFlags)) {
                normalized.flags = possibleFlags;
                normalized.regex = normalized.regex.slice(1, lastSlash);
            }
        }
        if (normalized.replacement === undefined && normalized.replaceString !== undefined) normalized.replacement = normalized.replaceString;
        if (normalized.replacement === undefined && normalized.replace_string !== undefined) normalized.replacement = normalized.replace_string;
        if (!normalized.flags) normalized.flags = normalized.regexFlags || 'g';
        if (!normalized.placement) normalized.placement = script.placement || [1, 2];
        if (normalized.markdownOnly === undefined) normalized.markdownOnly = script.markdownOnly || false;
        if (normalized.promptOnly === undefined) normalized.promptOnly = script.promptOnly || false;
        if (normalized.runOnEdit === undefined) normalized.runOnEdit = script.runOnEdit || false;
        normalized.minDepth = normalizeOptionalDepth(normalized.minDepth !== undefined ? normalized.minDepth : script.minDepth);
        normalized.maxDepth = normalizeOptionalDepth(normalized.maxDepth !== undefined ? normalized.maxDepth : script.maxDepth);
        return normalizeRegexScript(normalized, options);
    };

    const normalizeWorldInfoEntry = (entry = {}, options = {}) => {
        const mergedEntry = { ...entry };
        Object.entries(entry.extensions || {}).forEach(([key, value]) => {
            if (value !== undefined && value !== null) mergedEntry[key] = value;
        });
        delete mergedEntry.extensions;
        const systemNames = Array.isArray(options.systemNames) ? options.systemNames : [];
        const normalizeBoolean = (value, fallback) => {
            if (value === undefined || value === null) return fallback;
            if (typeof value === 'string') {
                if (value.toLowerCase() === 'false') return false;
                if (value.toLowerCase() === 'true') return true;
            }
            return !!value;
        };
        const getValue = (keys, fallback) => {
            for (const key of keys) {
                if (mergedEntry[key] !== undefined && mergedEntry[key] !== null) return mergedEntry[key];
            }
            return fallback;
        };

        let keys = mergedEntry.keys || mergedEntry.key || [];
        if (typeof keys === 'string') keys = keys.split(/[,，]/).map(key => key.trim()).filter(Boolean);
        else if (!Array.isArray(keys)) keys = [];

        let secondaryKeys = mergedEntry.secondaryKeys ?? mergedEntry.secondary_keys ?? mergedEntry.keysecondary ?? [];
        if (typeof secondaryKeys === 'string') secondaryKeys = secondaryKeys.split(/[,，]/).map(key => key.trim()).filter(Boolean);
        else if (!Array.isArray(secondaryKeys)) secondaryKeys = [];
        else secondaryKeys = secondaryKeys.map(key => String(key || '').trim()).filter(Boolean);

        const rawLogic = getValue(['selectiveLogic', 'selective_logic'], 0);
        let selectiveLogic = 0;
        if (typeof rawLogic === 'string') {
            const lowerLogic = rawLogic.trim().toLowerCase().replace(/[\s-]+/g, '_');
            if (lowerLogic === 'not_all' || lowerLogic === '1') selectiveLogic = 1;
            else if (lowerLogic === 'not_any' || lowerLogic === '2') selectiveLogic = 2;
            else if (lowerLogic === 'and_all' || lowerLogic === '3') selectiveLogic = 3;
        } else {
            const numLogic = Number(rawLogic);
            if (numLogic === 1 || numLogic === 2 || numLogic === 3) selectiveLogic = numLogic;
        }
        const toNonNegInt = (val) => {
            const n = toNumber(val, 0);
            return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
        };

        const validPositions = ['system_top', 'global_note', 'before_char', 'after_char', 'at_depth', 'user_top', 'assistant_top'];
        const positionAliases = {
            before_character: 'before_char',
            after_character: 'after_char',
            character_top: 'before_char',
            character_bottom: 'after_char',
            before_examples: 'before_char',
            after_examples: 'after_char',
            example_top: 'before_char',
            example_bottom: 'after_char',
            an_top: 'global_note',
            author_note: 'global_note',
            an_bottom: 'global_note'
        };
        let position = 'at_depth';
        const rawPosition = mergedEntry.position;
        if (typeof rawPosition === 'string') {
            const normalizedPosition = rawPosition.toLowerCase().replace(/ /g, '_');
            const mappedPosition = positionAliases[normalizedPosition] || normalizedPosition;
            if (validPositions.includes(mappedPosition)) position = mappedPosition;
        } else if (typeof rawPosition === 'number') {
            position = ({ 0: 'before_char', 1: 'after_char', 2: 'global_note', 3: 'global_note', 4: 'at_depth' })[rawPosition]
                || 'at_depth';
        }

        const comment = getValue(['comment', 'name'], '');
        return {
            comment,
            content: getValue(['content'], ''),
            enabled: normalizeBoolean(getValue(['enabled'], true), true)
                && !normalizeBoolean(getValue(['disable', 'disabled'], false), false),
            scope: systemNames.includes(comment) || getValue(['scope'], 'character') === 'global' ? 'global' : 'character',
            keys,
            secondaryKeys,
            selective: normalizeBoolean(getValue(['selective'], secondaryKeys.length > 0), secondaryKeys.length > 0),
            selectiveLogic,
            useRegex: normalizeBoolean(getValue(['use_regex', 'useRegex'], false), false),
            caseSensitive: normalizeBoolean(getValue(['case_sensitive', 'caseSensitive'], false), false),
            matchWholeWords: normalizeBoolean(getValue(['match_whole_words', 'matchWholeWords'], false), false),
            constant: normalizeBoolean(getValue(['constant'], false), false),
            excludeRecursion: normalizeBoolean(getValue(['exclude_recursion', 'excludeRecursion'], false), false),
            preventRecursion: normalizeBoolean(getValue(['prevent_recursion', 'preventRecursion'], false), false),
            delayUntilRecursion: normalizeBoolean(getValue(['delay_until_recursion', 'delayUntilRecursion'], false), false),
            sticky: toNonNegInt(getValue(['sticky'], 0)),
            cooldown: toNonNegInt(getValue(['cooldown'], 0)),
            delay: toNonNegInt(getValue(['delay'], 0)),
            ignoreBudget: normalizeBoolean(getValue(['ignore_budget', 'ignoreBudget'], false), false),
            position,
            order: toNumber(getValue(['insertion_order', 'order'], 0), 0),
            depth: toNumber(getValue(['depth'], 4), 4),
            scanDepth: toNumber(getValue(['scan_depth', 'scanDepth'], null), null),
            probability: toNumber(getValue(['probability'], 100), 100),
            useProbability: normalizeBoolean(getValue(['useProbability', 'use_probability'], true), true)
        };
    };

    const parseWorldInfoKeysText = (text, preserveRegex = false) => {
        const rawText = String(text || '');
        if (!preserveRegex) return rawText.split(/[,，]/).map(key => key.trim()).filter(Boolean);

        const parts = [];
        let current = '';
        let inRegex = false;
        let inClass = false;
        let escaped = false;
        for (const character of rawText) {
            if (escaped) {
                current += character;
                escaped = false;
            } else if (inRegex) {
                current += character;
                if (character === '\\') escaped = true;
                else if (character === '[') inClass = true;
                else if (character === ']') inClass = false;
                else if (character === '/' && !inClass) inRegex = false;
            } else if (character === ',' || character === '，') {
                parts.push(current);
                current = '';
            } else {
                if (character === '/' && !current.trim()) inRegex = true;
                current += character;
            }
        }
        parts.push(current);
        return parts.map(key => key.trim()).filter(Boolean);
    };

    // Store only the inactive openings' overrides, keeping the current message editable.
    const applyGreetingSwipe = (msg, choices, oldIndex, nextIndex) => {
        const swipes = choices.slice();
        swipes[oldIndex] = msg.content;
        const snapshots = msg.greetingStates ||= {};
        const fields = ['tavernVariables', 'uiTemplateBlocks'];
        const previous = {};
        for (const key of fields) {
            if (msg[key] != null) previous[key] = msg[key];
            if (snapshots[nextIndex]?.[key] != null) msg[key] = snapshots[nextIndex][key];
            else delete msg[key];
        }
        if (Object.keys(previous).length) snapshots[oldIndex] = previous;
        delete snapshots[nextIndex];
        msg.swipes = swipes;
        msg.swipe_id = nextIndex;
        msg.content = swipes[nextIndex];
        msg.showRaw = false;
    };

    const normalizeAlternateGreetings = (list) => {
        if (!Array.isArray(list)) return [];
        return list
            .map(item => (item === undefined || item === null ? '' : String(item)))
            .filter(text => text.trim().length > 0);
    };

    const parseImportedCharacterCard = (rawData = {}) => {
        const source = rawData && typeof rawData === 'object' ? rawData : {};
        const character = source.data && typeof source.data === 'object' ? source.data : source;
        const characterBook = character.character_book || source.character_book || null;
        const regexScripts = character.extensions?.regex_scripts
            || source.extensions?.regex_scripts
            || character.regex_scripts
            || source.regex_scripts
            || [];
        const uiTemplates = character.uiTemplates
            || character.ui_templates
            || source.uiTemplates
            || source.ui_templates
            || character.extensions?.ui_templates
            || character.extensions?.rp_hub_ui_templates
            || source.extensions?.ui_templates
            || source.extensions?.rp_hub_ui_templates
            || [];

        const tavernHelperRaw = character.extensions?.tavern_helper
            || source.extensions?.tavern_helper
            || character.tavernHelper
            || source.tavernHelper
            || null;

        let worldInfoEntries = [];
        if (Array.isArray(characterBook?.entries)) worldInfoEntries = characterBook.entries;
        else if (characterBook?.entries && typeof characterBook.entries === 'object') {
            worldInfoEntries = Object.values(characterBook.entries);
        } else if (Array.isArray(characterBook)) worldInfoEntries = characterBook;

        const alternateGreetings = normalizeAlternateGreetings(
            character.alternate_greetings
            || source.alternate_greetings
            || []
        );

        const rawTags = character.tags ?? source.tags ?? [];
        const tags = (Array.isArray(rawTags) ? rawTags : (typeof rawTags === 'string' ? rawTags.split(/[,，]/) : []))
            .map(tag => String(tag || '').trim())
            .filter(Boolean)
            .filter((tag, idx, arr) => arr.indexOf(tag) === idx);
        const category = String(
            character.category
            ?? source.category
            ?? character.extensions?.rp_hub_category
            ?? source.extensions?.rp_hub_category
            ?? ''
        ).trim();

        return {
            name: character.name || character.char_name || 'Unknown',
            description: character.description || character.char_persona || '',
            personality: character.personality || '',
            scenario: String(character.scenario || ''),
            mes_example: String(character.mes_example || ''),
            first_mes: character.first_mes || '',
            alternate_greetings: alternateGreetings,
            creator_notes: character.creator_notes || character.creatorcomment || character.creator_comment || '',
            tags,
            ...(category ? { category } : {}),
            regexScripts: Array.isArray(regexScripts) ? regexScripts : [],
            uiTemplates: Array.isArray(uiTemplates) ? uiTemplates : [],
            tavernHelper: tavernHelperRaw && (typeof tavernHelperRaw === 'object') ? tavernHelperRaw : null,
            worldInfoEntries
        };
    };

    const toWorldInfoExportEntry = (entry = {}) => {
        const secondaryKeys = Array.isArray(entry.secondaryKeys)
            ? entry.secondaryKeys.map(k => String(k || '').trim()).filter(Boolean)
            : [];
        const selectiveLogic = [1, 2, 3].includes(Number(entry.selectiveLogic)) ? Number(entry.selectiveLogic) : 0;
        const sticky = Math.max(0, Math.floor(toNumber(entry.sticky, 0) || 0));
        const cooldown = Math.max(0, Math.floor(toNumber(entry.cooldown, 0) || 0));
        const delay = Math.max(0, Math.floor(toNumber(entry.delay, 0) || 0));
        return {
            comment: entry.comment || entry.name || '',
            content: entry.content || '',
            enabled: toBoolean(entry.enabled, true),
            scope: entry.scope || 'character',
            keys: Array.isArray(entry.keys) ? entry.keys : [],
            secondary_keys: secondaryKeys,
            selective: toBoolean(entry.selective, secondaryKeys.length > 0),
            selectiveLogic,
            useRegex: toBoolean(entry.useRegex, false),
            case_sensitive: toBoolean(entry.caseSensitive, false),
            match_whole_words: toBoolean(entry.matchWholeWords, false),
            constant: toBoolean(entry.constant, false),
            exclude_recursion: toBoolean(entry.excludeRecursion, false),
            prevent_recursion: toBoolean(entry.preventRecursion, false),
            delay_until_recursion: toBoolean(entry.delayUntilRecursion, false),
            sticky,
            cooldown,
            delay,
            ignore_budget: toBoolean(entry.ignoreBudget, false),
            position: entry.position || 'at_depth',
            order: toNumber(entry.order, 0),
            depth: toNumber(entry.depth, 4),
            scanDepth: toNumber(entry.scanDepth, null),
            probability: toNumber(entry.probability, 100),
            useProbability: toBoolean(entry.useProbability, true)
        };
    };

    const toRegexExportEntry = (script = {}) => {
        const placement = Array.isArray(script.placement)
            ? script.placement.map(Number).filter(value => value === 1 || value === 2)
            : [1, 2];
        const markdownOnly = toBoolean(script.markdownOnly, false);
        const promptOnly = markdownOnly ? false : toBoolean(script.promptOnly, false);

        return {
            name: script.name || script.scriptName || '',
            regex: script.regex || script.findRegex || '',
            flags: script.flags || script.regexFlags || 'g',
            replacement: script.replacement !== undefined ? script.replacement : (script.replaceString || ''),
            placement: placement.length ? placement : [2],
            markdownOnly,
            promptOnly,
            runOnEdit: toBoolean(script.runOnEdit, false),
            minDepth: toNumber(script.minDepth, null),
            maxDepth: toNumber(script.maxDepth, null),
            scope: script.scope || 'character',
            disabled: script.disabled !== undefined
                ? toBoolean(script.disabled, false)
                : !toBoolean(script.enabled, true)
        };
    };

    const toUiTemplateExportEntry = (template = {}, options = {}) => {
        const variableState = cloneJsonValue(template.variableState, {});
        return {
            id: template.id,
            name: template.name || 'UI模板',
            enabled: template.enabled !== false,
            scope: options.scope || template.scope || 'character',
            order: toNumber(template.order, 100),
            placement: ['top', 'bottom'].includes(template.placement) ? template.placement : 'bottom',
            htmlTemplate: template.htmlTemplate || template.template || '',
            initialVariableState: cloneJsonValue(template.initialVariableState, variableState),
            variableSchema: (typeof template.variableSchema === 'string' || typeof template.variableSchema === 'object')
                ? cloneJsonValue(template.variableSchema, template.variableSchema)
                : '',
            updateMode: template.updateMode || 'merge'
        };
    };

    const buildCharacterCardData = (character = {}, options = {}) => {
        const worldInfoMapper = options.worldInfoMapper || toWorldInfoExportEntry;
        const regexScriptMapper = options.regexScriptMapper || toRegexExportEntry;
        const uiTemplateMapper = options.uiTemplateMapper || toUiTemplateExportEntry;
        const includeUiTemplates = options.includeUiTemplates !== false;
        const worldEntries = mapExportItems(
            character.worldInfo,
            worldInfoMapper
        );
        const regexScripts = mapExportItems(
            character.regexScripts,
            regexScriptMapper
        );
        const uiTemplates = includeUiTemplates
            ? mapExportItems(character.uiTemplates, uiTemplateMapper)
            : [];

        const rawTh = character.tavernHelper || character.extensions?.tavern_helper || null;
        const hasCharTavernHelper = Boolean(
            rawTh && typeof rawTh === 'object' && (
                (Array.isArray(rawTh.scripts) && rawTh.scripts.length > 0)
                || (rawTh.variables && typeof rawTh.variables === 'object' && Object.keys(rawTh.variables).length > 0)
                || (Array.isArray(rawTh) && rawTh.length > 0)
            )
        );
        const exportedTavernHelper = hasCharTavernHelper ? cloneJsonValue(rawTh, null) : null;

        const alternateGreetings = normalizeAlternateGreetings(character.alternate_greetings);
        const exportedTags = Array.isArray(character.tags)
            ? character.tags.map(tag => String(tag || '').trim()).filter(Boolean)
            : [];
        const exportedCategory = String(character.category || '').trim();

        const data = {
            name: character.name,
            description: character.description,
            personality: character.personality,
            ...(character.scenario ? { scenario: character.scenario } : {}),
            ...(character.mes_example ? { mes_example: character.mes_example } : {}),
            first_mes: character.first_mes,
            ...(alternateGreetings.length > 0 ? { alternate_greetings: alternateGreetings } : {}),
            creator_notes: character.creator_notes || 'Exported from RolePlay Hub',
            ...(exportedTags.length > 0 ? { tags: exportedTags } : {}),
            ...(includeUiTemplates ? { uiTemplates } : {}),
            extensions: {
                rp_hub_watermark: 'rp-hub',
                regex_scripts: regexScripts,
                ...(exportedCategory ? { rp_hub_category: exportedCategory } : {}),
                ...(includeUiTemplates ? { rp_hub_ui_templates: uiTemplates } : {}),
                ...(exportedTavernHelper ? { tavern_helper: exportedTavernHelper } : {})
            },
            character_book: worldEntries.length > 0 ? { entries: worldEntries } : undefined
        };

        return { data };
    };

    const crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        crc32Table[i] = c;
    }

    const crc32 = (bytes) => {
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i += 1) {
            crc = (crc >>> 8) ^ crc32Table[(crc ^ bytes[i]) & 0xFF];
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    };

    const createTextChunk = (key, value) => {
        const type = encodeUtf8('tEXt');
        const keyData = encodeUtf8(key);
        const valueData = encodeUtf8(value);
        const chunkData = new Uint8Array(keyData.length + 1 + valueData.length);
        chunkData.set(keyData, 0);
        chunkData[keyData.length] = 0;
        chunkData.set(valueData, keyData.length + 1);

        const crcInput = new Uint8Array(type.length + chunkData.length);
        crcInput.set(type, 0);
        crcInput.set(chunkData, type.length);

        const fullChunk = new Uint8Array(12 + chunkData.length);
        const view = new DataView(fullChunk.buffer);
        view.setUint32(0, chunkData.length, false);
        fullChunk.set(type, 4);
        fullChunk.set(chunkData, 8);
        view.setUint32(8 + chunkData.length, crc32(crcInput), false);
        return fullChunk;
    };

    const injectPngTextChunk = (pngBuffer, key, value) => {
        const pngBytes = toBytes(pngBuffer);
        const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
        const textChunk = createTextChunk(key, value);
        let insertPos = 33;
        let offset = 8;

        while (offset + 8 <= pngBytes.byteLength) {
            const length = view.getUint32(offset, false);
            const type = String.fromCharCode(
                view.getUint8(offset + 4),
                view.getUint8(offset + 5),
                view.getUint8(offset + 6),
                view.getUint8(offset + 7)
            );
            const nextOffset = offset + 12 + length;
            if (type === 'IHDR') {
                insertPos = nextOffset;
                break;
            }
            offset = nextOffset;
        }

        const result = new Uint8Array(pngBytes.length + textChunk.length);
        result.set(pngBytes.slice(0, insertPos), 0);
        result.set(textChunk, insertPos);
        result.set(pngBytes.slice(insertPos), insertPos + textChunk.length);
        return result;
    };

    const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });

    const imageUrlToPngBytes = (src, options = {}) => new Promise((resolve, reject) => {
        const img = new Image();
        if (options.crossOrigin !== undefined && options.crossOrigin !== null) {
            img.crossOrigin = options.crossOrigin;
        }
        if (options.referrerPolicy) {
            img.referrerPolicy = options.referrerPolicy;
        }
        img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            canvas.toBlob(async (blob) => {
                if (!blob) {
                    reject(new Error('Could not create PNG blob'));
                    return;
                }
                try {
                    resolve(new Uint8Array(await blob.arrayBuffer()));
                } catch (error) {
                    reject(error);
                }
            }, 'image/png');
        };
        img.onerror = () => reject(new Error('Could not load image'));
        img.src = src;
    });

    const downloadBlob = (blob, filename, options = {}) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        if (options.targetBlank) a.target = '_blank';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();

        const cleanup = () => {
            if (a.parentNode) a.parentNode.removeChild(a);
            URL.revokeObjectURL(url);
        };
        const delay = Number(options.revokeDelay || 0);
        if (delay > 0) {
            setTimeout(cleanup, delay);
        } else {
            cleanup();
        }
    };

    window.RPHubCardUtils = {
        blobToDataUrl,
        buildCharacterCardData,
        decodeBase64Utf8,
        downloadBlob,
        encodeBase64Utf8,
        extractNativeReasoning,
        findPngCharacterPayload,
        findLastUnprotectedMatch,
        findUnprotectedMatches,
        isNativeReasoningPart,
        getImageStyleArtists,
        isStylePreview,
        stylePreviews,
        styleImages,
        copyStylePreviews,
        imageStyleModel,
        imageNegativeField,
        isImageStylePresetValue,
        parseImageStylePresetValue,
        imageStylePresetValue,
        imageStylePresetLabel,
        normalizeImageStylePresets,
        findImageStylePreset,
        upsertImageStylePreset,
        removeImageStylePreset,
        imageStylePresetLimit: IMAGE_STYLE_PRESET_LIMIT,
        imageUrlToPngBytes,
        injectPngTextChunk,
        applyGreetingSwipe,
        normalizeAlternateGreetings,
        normalizeImportedRegexScript,
        normalizeRegexScript,
        normalizeRegexModifiers,
        normalizeWorldInfoEntry,
        parseImportedCharacterCard,
        parseCharacterCardBuffer,
        parseCharacterPayload,
        parseWorldInfoKeysText,
        parsePngCharacterData,
        readPngChunks,
        readPngChunksAsync,
        toBoolean,
        toNumber,
        toRegexExportEntry,
        toUiTemplateExportEntry,
        toWorldInfoExportEntry,
        transformUnprotectedText
    };
})();

// --- Chat preset sets (多预设集合 + 酒馆预设导入) ---
//
// 背景：本站的「预设」原本只是**一组**提示词条目（破限 / 防抢话 / 文风 / COT…），
// 存成 `presets` 数组，随聊天一起生效。酒馆（SillyTavern）那边「预设」是一整套
// **可切换的集合**：prompts + prompt_order + 采样参数 + 自带正则。
// 于是这里把预设升级成「预设集」：
//
//   - 默认预设（id = default，builtin）由代码每次启动重建，界面上不可修改，只保留开关；
//   - 用户/导入的预设集各自保存自己的条目与采样参数，切换即整套生效；
//   - 导入酒馆预设时按 prompt_order 还原顺序与开关，并读走采样参数与自带正则。
//
// 本模块只做纯函数（解析/归一化），不碰 Vue 状态，便于 Node 侧单测直接覆盖。
(function () {
    const DEFAULT_PRESET_SET_ID = 'default';
    const DEFAULT_PRESET_SET_NAME = '默认预设';
    const PRESET_SET_LIMIT = 60;
    const PRESET_SET_NAME_MAX = 60;
    const PRESET_ENTRY_ROLES = Object.freeze(['system', 'user', 'assistant']);
    // 采样参数白名单：null = 未设置（请求里不下发该字段）。
    // 与酒馆字段的对应关系：
    //   temperature → temperature        top_p → topP
    //   frequency_penalty → frequencyPenalty   presence_penalty → presencePenalty
    //   openai_max_tokens → maxTokens    reasoning_effort → reasoningEffort
    // 酒馆还有 top_k / min_p / top_a / repetition_penalty，OpenAI 兼容的
    // chat/completions 没有对应字段，导入时忽略（不猜、也不塞进 URL）。
    const PRESET_PARAM_KEYS = Object.freeze([
        'temperature', 'topP', 'frequencyPenalty', 'presencePenalty', 'maxTokens', 'reasoningEffort'
    ]);
    // 酒馆的 openai_max_tokens 默认值是 65535，语义接近「不限制」。原样下发会让多数网关
    // 直接 400（超过模型自身上限，DeepSeek 只有 8192），因此高于阈值一律视为「不下发」。
    const MAX_TOKENS_UNLIMITED_THRESHOLD = 32000;
    // 与上方 resolveRequestReasoningEffort 的档位保持一致；那边是另一个闭包，这里另存一份。
    const PRESET_REASONING_EFFORT_VALUES = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'max']);

    const toFiniteNumber = (value) => {
        if (value === null || value === undefined || value === '') return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    };
    const clampNumber = (value, min, max) => {
        const number = toFiniteNumber(value);
        if (number === null) return null;
        return Math.min(max, Math.max(min, number));
    };
    // 酒馆的 65535（不限制）与负数/0 都收敛成 null；其余夹到 1..32000。
    const normalizeMaxTokens = (value) => {
        const number = toFiniteNumber(value);
        if (number === null || number <= 0) return null;
        if (number >= MAX_TOKENS_UNLIMITED_THRESHOLD) return null;
        return Math.max(1, Math.round(number));
    };
    const normalizePresetParams = (params = {}) => {
        const source = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
        const effort = String(source.reasoningEffort ?? '').trim().toLowerCase();
        return {
            temperature: clampNumber(source.temperature, 0, 2),
            topP: clampNumber(source.topP, 0, 1),
            frequencyPenalty: clampNumber(source.frequencyPenalty, -2, 2),
            presencePenalty: clampNumber(source.presencePenalty, -2, 2),
            maxTokens: normalizeMaxTokens(source.maxTokens),
            reasoningEffort: PRESET_REASONING_EFFORT_VALUES.includes(effort) ? effort : ''
        };
    };
    const normalizePresetEntry = (entry = {}) => {
        const source = entry && typeof entry === 'object' ? entry : {};
        const group = String(source.group || '').trim().slice(0, 60);
        const identifier = String(source.identifier ?? source.id ?? '').trim();
        const out = {
            name: String(source.name || '').trim() || '未命名条目',
            content: String(source.content || ''),
            enabled: source.enabled !== false,
            role: PRESET_ENTRY_ROLES.includes(source.role) ? source.role : 'system',
            ...(group ? { group } : {})
        };
        if (identifier) out.identifier = identifier;
        if (source.injection_position !== undefined) out.injection_position = Number(source.injection_position) || 0;
        if (source.injection_depth !== undefined) out.injection_depth = Number(source.injection_depth) || 0;
        if (source.injection_order !== undefined) out.injection_order = toFiniteNumber(source.injection_order) ?? 100;
        if (source.system_prompt !== undefined) out.system_prompt = Boolean(source.system_prompt);
        if (source.forbid_overrides !== undefined) out.forbid_overrides = Boolean(source.forbid_overrides);
        if (Array.isArray(source.injection_trigger)) out.injection_trigger = source.injection_trigger.slice();
        return out;
    };

    const normalizeTavernHelperScriptNode = (node = {}, index = 0) => {
        const src = node && typeof node === 'object' ? node : {};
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
                    ? src.scripts.map((child, idx) => normalizeTavernHelperScriptNode(child, idx))
                    : []
            };
        }
        const rawBtn = src.button && typeof src.button === 'object' ? src.button : {};
        const buttons = Array.isArray(rawBtn.buttons)
            ? rawBtn.buttons
                .filter(b => b && typeof b === 'object' && String(b.name || '').trim())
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
                enabled: rawBtn.enabled === true || buttons.length > 0 && rawBtn.enabled !== false,
                buttons
            },
            data: src.data && typeof src.data === 'object' && !Array.isArray(src.data)
                ? JSON.parse(JSON.stringify(src.data))
                : {}
        };
    };

    const normalizeTavernHelperBundle = (raw) => {
        let src = {};
        if (Array.isArray(raw)) {
            // 兼容老版本酒馆助手角色卡的二维键值对数组格式：[["scripts", [...]], ["variables", {...}]]
            const isTupleEntries = raw.every(item => Array.isArray(item) && typeof item[0] === 'string');
            if (isTupleEntries) {
                for (const [key, val] of raw) {
                    if (key === 'scripts' && Array.isArray(val)) src.scripts = val;
                    else if (key === 'variables' && val && typeof val === 'object' && !Array.isArray(val)) src.variables = val;
                }
            } else {
                src.scripts = raw;
            }
        } else if (raw && typeof raw === 'object') {
            src = raw;
        }
        const scripts = Array.isArray(src.scripts)
            ? src.scripts.filter(item => item && typeof item === 'object').map((item, idx) => normalizeTavernHelperScriptNode(item, idx))
            : [];
        const variables = src.variables && typeof src.variables === 'object' && !Array.isArray(src.variables)
            ? JSON.parse(JSON.stringify(src.variables))
            : {};
        return { scripts, variables };
    };

    const clonePlainObject = (value) => {
        if (!value || typeof value !== 'object') return null;
        try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
    };

    const normalizeStMeta = (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const out = {};
        if (Array.isArray(raw.prompt_order)) out.prompt_order = clonePlainObject(raw.prompt_order) || [];
        if (Array.isArray(raw.extraPrompts)) out.extraPrompts = clonePlainObject(raw.extraPrompts) || [];
        if (raw.extensions && typeof raw.extensions === 'object' && !Array.isArray(raw.extensions)) {
            out.extensions = clonePlainObject(raw.extensions) || {};
        }
        return Object.keys(out).length ? out : null;
    };

    // 当酒馆预设没有使用空分隔条（如 Eclipse 系列用 "📜 规则 · 通用输出设定" 这种 "前缀 · 标题" 格式）时，
    // 自动提取 " · " 之前的部分作为分组名，保持同样清晰的折叠层级。
    const extractPrefixGroupTitle = (name) => {
        const raw = String(name || '').trim();
        const sepIdx = raw.indexOf(' · ');
        if (sepIdx <= 0 || sepIdx > 24) return '';
        return raw.slice(0, sepIdx).trim();
    };

    /**
     * 轻量 SillyTavern 宏求值器：按条目顺序解析 {{// 注释}}、{{setvar::k::v}}、{{addvar::k::v}}、
     * {{getvar::k}}、{{random::a::b}}、{{roll:NdM}}、{{lastUserMessage}}、{{trim}} 等常见酒馆宏。
     * 不含 `{{` 的普通预设走 O(1) 快速路径原样返回，零性能与兼容性影响。
     */
    const evaluateSillyTavernMacros = (entries = [], context = {}) => {
        const list = Array.isArray(entries) ? entries : [];
        if (!list.some(item => String(item?.content || '').includes('{{'))) {
            return list;
        }
        const vars = Object.create(null);
        const scopedVars = {
            global: Object.create(null),
            preset: Object.create(null),
            character: Object.create(null),
            chat: Object.create(null),
            message: Object.create(null)
        };
        const seedMap = (target, obj) => {
            if (!obj || typeof obj !== 'object') return;
            for (const [k, v] of Object.entries(obj)) {
                if (v !== undefined && v !== null) {
                    target[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
                }
            }
        };
        seedMap(scopedVars.global, context.globalVariables);
        seedMap(scopedVars.preset, context.presetVariables);
        seedMap(scopedVars.character, context.characterVariables);
        seedMap(scopedVars.chat, context.chatVariables);
        seedMap(scopedVars.message, context.messageVariables);
        seedMap(vars, context.globalVariables);
        seedMap(vars, context.presetVariables);
        seedMap(vars, context.characterVariables);
        seedMap(vars, context.chatVariables);
        seedMap(vars, context.initialVars);
        const lastUserMessage = String(context.lastUserMessage || '');
        const lastCharMessage = String(context.lastCharMessage || '');
        const lastGenType = String(context.lastGenerationType || 'normal');
        const charName = String(context.charName || '');
        const userName = String(context.userName || '');

        const resolveText = (input) => {
            let text = String(input || '');
            if (!text.includes('{{')) return text;

            // 1. 移除注释宏 {{// ...}} 与 {{comment:...}}
            text = text.replace(/\{\{\/\/[\s\S]*?\}\}/g, '');
            text = text.replace(/\{\{comment:[\s\S]*?\}\}/gi, '');

            // 2. 迭代解析变量与动态宏（支持 2 层嵌套，如 {{setvar::a::{{getvar::b}}}}）
            for (let pass = 0; pass < 3 && text.includes('{{'); pass += 1) {
                let changed = false;
                const next = text.replace(/\{\{([^{}]+)\}\}/g, (full, inner) => {
                    const raw = String(inner || '').trim();
                    const lower = raw.toLowerCase();

                    if (lower === 'trim') { changed = true; return '\u0000TRIM\u0000'; }
                    if (lower === 'lastusermessage') { changed = true; return lastUserMessage; }
                    if (lower === 'lastcharmessage') { changed = true; return lastCharMessage; }
                    if (lower === 'lastgenerationtype') { changed = true; return lastGenType; }
                    if (lower === 'char' && charName) { changed = true; return charName; }
                    if (lower === 'user' && userName) { changed = true; return userName; }

                    const setMatch = raw.match(/^(?:setvar|setglobalvar)::([^:]+)::([\s\S]*)$/i);
                    if (setMatch) {
                        const key = setMatch[1].trim();
                        vars[key] = setMatch[2];
                        changed = true;
                        return '';
                    }
                    const addMatch = raw.match(/^(?:addvar|addglobalvar)::([^:]+)::([\s\S]*)$/i);
                    if (addMatch) {
                        const key = addMatch[1].trim();
                        const prev = vars[key] ?? '';
                        const val = addMatch[2];
                        if (prev !== '' && Number.isFinite(Number(prev)) && val.trim() !== '' && Number.isFinite(Number(val))) {
                            vars[key] = String(Number(prev) + Number(val));
                        } else {
                            vars[key] = String(prev) + val;
                        }
                        changed = true;
                        return '';
                    }
                    const getScopedMatch = raw.match(/^get_(global|preset|character|chat|message)_variable::([^:]+)$/i);
                    if (getScopedMatch) {
                        const scopeName = getScopedMatch[1].toLowerCase();
                        const key = getScopedMatch[2].trim();
                        changed = true;
                        return String(scopedVars[scopeName]?.[key] ?? vars[key] ?? '');
                    }
                    const getMatch = raw.match(/^(?:getvar|getglobalvar)::([^:]+)$/i);
                    if (getMatch) {
                        const key = getMatch[1].trim();
                        changed = true;
                        return String(vars[key] ?? '');
                    }
                    const randMatch = raw.match(/^random::([\s\S]+)$/i);
                    if (randMatch) {
                        const choices = randMatch[1].split('::');
                        changed = true;
                        return choices[Math.floor(Math.random() * choices.length)] || '';
                    }
                    const rollMatch = raw.match(/^roll[:\s]+(?:(\d*)d)?(\d+)$/i);
                    if (rollMatch) {
                        const count = Math.min(20, Math.max(1, Number(rollMatch[1]) || 1));
                        const sides = Math.max(2, Number(rollMatch[2]) || 6);
                        let sum = 0;
                        for (let i = 0; i < count; i += 1) sum += 1 + Math.floor(Math.random() * sides);
                        changed = true;
                        return String(sum);
                    }
                    return full;
                });
                text = next;
                if (!changed) break;
            }

            if (text.includes('\u0000TRIM\u0000')) {
                text = text.replace(/[ \t\r\n]*\u0000TRIM\u0000[ \t\r\n]*/g, '');
            }
            return text.replace(/\n{3,}/g, '\n\n').trim();
        };

        return list
            .map((item) => {
                if (item?.marker) return item;
                const resolved = resolveText(item?.content);
                if (!String(resolved || '').trim()) return null;
                return { ...item, content: resolved };
            })
            .filter(Boolean);
    };
    const extractSillyTavernDividerTitle = (name) => {
        const raw = String(name || '').trim();
        if (!raw) return '';
        if (!/^[-─—_=*#━•·\s]{2,}|[-─—_=*#━•·\s]{2,}$/.test(raw)) return '';
        const cleaned = raw
            .replace(/^[-─—_=*#━•·\s]+/, '')
            .replace(/[-─—_=*#━•·\s]+$/, '')
            .trim();
        return cleaned.slice(0, 60);
    };
    // 「代码上一次发出去的条目内容」快照：{ 条目名 → content }。
    // 用途见 syncBuiltinPresetEntries —— 它让「用户改过的条目」与「用户没碰过的条目」分开处理。
    const normalizePresetBaseline = (baseline) => {
        const source = baseline && typeof baseline === 'object' && !Array.isArray(baseline) ? baseline : {};
        const out = {};
        for (const [key, value] of Object.entries(source)) {
            const name = String(key || '').trim();
            if (!name || typeof value !== 'string') continue;
            out[name] = value;
        }
        return out;
    };
    /**
     * 把「代码内置的默认预设条目」合并进默认预设。
     *
     * 需求（用户明确）：默认预设**可以修改**，只是不能删除。
     * 于是这里不能像过去那样每次启动都拿代码内容覆盖一遍（那等于「改了也没用」），
     * 而是按「用户有没有动过这一条」分开处理：
     *
     *   - 用户改过的条目：内容与顺序原样保留，代码永不覆盖；
     *   - 用户没动过的条目：内容跟随代码升级（新版本改了内置提示词能自动生效）；
     *   - 用户删掉的条目：不再补回来（记进 removed 持久化）；
     *   - 代码新增的条目：补进来；
     *   - 用户自己新增的条目：原样保留。
     *
     * 「用户动过」的判据是 baseline —— 代码上一次发出去的内容快照。
     * 现内容 ≠ 快照，说明是用户改的；相等则说明还没碰过。
     *
     * @param {object} input
     * @param {Array} input.prompts   当前默认预设的条目
     * @param {Array} input.defaults  代码内置条目 [{ name, content, role, enabled? }]
     * @param {object} input.baseline 上次代码内容快照 { 条目名: content }
     * @param {Array} input.removed   用户删掉的条目名
     * @returns {{ prompts: Array, baseline: object, removed: Array, changed: boolean }}
     */
    const syncBuiltinPresetEntries = ({ prompts, defaults, baseline, removed } = {}) => {
        const current = (Array.isArray(prompts) ? prompts : []).map(normalizePresetEntry);
        const builtinList = (Array.isArray(defaults) ? defaults : [])
            .filter(item => item && String(item.name || '').trim())
            .map(item => normalizePresetEntry(item));
        const prevBaseline = normalizePresetBaseline(baseline);
        const removedSet = new Set((Array.isArray(removed) ? removed : []).map(item => String(item || '').trim()).filter(Boolean));
        const defaultByName = new Map(builtinList.map(item => [item.name, item]));
        const before = JSON.stringify(current.map(item => [item.name, item.content, item.enabled, item.role]));

        const out = [];
        const presentNames = new Set();
        for (const entry of current) {
            presentNames.add(entry.name);
            const builtin = defaultByName.get(entry.name);
            if (!builtin) {
                // 用户自己新增的条目：原样保留。
                out.push(entry);
                continue;
            }
            // 用户把它删过，但现在又存在（可能是手动加回来的）：撤销删除标记，按普通条目处理。
            removedSet.delete(entry.name);
            const untouched = prevBaseline[entry.name] !== undefined
                && prevBaseline[entry.name] === entry.content;
            if (!untouched) {
                // 用户改过：内容、顺序、角色一律尊重用户的。
                out.push(entry);
                continue;
            }
            // 没动过：跟随代码升级，只保留用户对开关的选择。
            out.push({ ...builtin, enabled: entry.enabled });
        }

        // 补上代码新增的条目（用户删过的除外），插在它前面那个内置条目之后。
        builtinList.forEach((builtin) => {
            if (presentNames.has(builtin.name) || removedSet.has(builtin.name)) return;
            const canonicalIndex = builtinList.findIndex(item => item.name === builtin.name);
            let insertAt = out.length;
            for (let index = canonicalIndex - 1; index >= 0; index -= 1) {
                const anchor = out.findIndex(entry => entry.name === builtinList[index].name);
                if (anchor !== -1) { insertAt = anchor + 1; break; }
            }
            out.splice(insertAt, 0, { ...builtin });
            presentNames.add(builtin.name);
        });

        // 记录「上次代码发出去的内容」，供下次判断用户是否改过。
        const nextBaseline = {};
        builtinList.forEach((item) => { nextBaseline[item.name] = item.content; });
        const nextRemoved = [...removedSet];
        const after = JSON.stringify(out.map(item => [item.name, item.content, item.enabled, item.role]));
        return {
            prompts: out,
            baseline: nextBaseline,
            removed: nextRemoved,
            changed: before !== after
                || JSON.stringify(prevBaseline) !== JSON.stringify(nextBaseline)
                || JSON.stringify([...removedSet].sort()) !== JSON.stringify(nextRemoved.slice().sort())
        };
    };

    const clonePresetParams = (params) => ({ ...normalizePresetParams(params) });

    const PRESET_BOUND_MODELS_LIMIT = 100;
    const normalizePresetBoundModels = (list, legacyModel = '', legacyProviderId = '') => {
        const raw = Array.isArray(list) ? list : [];
        const seen = new Set();
        const out = [];
        const push = (model, providerId = '') => {
            const m = String(model || '').trim();
            if (!m) return;
            const pid = String(providerId || '').trim();
            const key = `${pid}::${m}`;
            if (seen.has(key) || out.length >= PRESET_BOUND_MODELS_LIMIT) return;
            seen.add(key);
            out.push({ model: m, providerId: pid });
        };
        raw.forEach((item) => {
            if (typeof item === 'string') push(item, '');
            else if (item && typeof item === 'object') push(item.model || item.id, item.providerId);
        });
        if (!out.length && legacyModel) push(legacyModel, legacyProviderId);
        return out;
    };

    const normalizePresetSet = (set = {}, index = 0) => {
        const source = set && typeof set === 'object' ? set : {};
        const isBuiltin = source.builtin === true || source.id === DEFAULT_PRESET_SET_ID;
        const fallbackName = isBuiltin ? DEFAULT_PRESET_SET_NAME : `预设 ${index + 1}`;
        const name = String(source.name || '').trim() || fallbackName;
        const boundModels = normalizePresetBoundModels(source.boundModels, source.boundModel, source.boundModelProviderId);
        return {
            id: String(source.id || '').trim() || (isBuiltin ? DEFAULT_PRESET_SET_ID : `set-${index + 1}`),
            name: name.slice(0, PRESET_SET_NAME_MAX),
            builtin: isBuiltin,
            prompts: (Array.isArray(source.prompts) ? source.prompts : []).map(normalizePresetEntry),
            params: normalizePresetParams(source.params),
            // 代码上次发出去的内容快照（只对默认预设有意义，见 syncBuiltinPresetEntries）。
            builtinBaseline: normalizePresetBaseline(source.builtinBaseline),
            // 动态生成条目（COT / 破限预注入）上次由代码生成的内容：
            // 它们随设置变化，需要单独一份基准来判断用户有没有改过。
            dynamicBaseline: normalizePresetBaseline(source.dynamicBaseline),
            // 用户主动删掉的默认预设条目名：默认预设里「删了就别再补回来」。
            removedBuiltinEntries: (Array.isArray(source.removedBuiltinEntries) ? source.removedBuiltinEntries : [])
                .map(item => String(item || '').trim()).filter(Boolean),
            source: source.source === 'sillytavern' ? 'sillytavern'
                : source.source === 'rp-hub' ? 'rp-hub' : '',
            importedAt: Number(source.importedAt) || 0,
            boundModels,
            boundModel: boundModels[0]?.model || '',
            boundModelProviderId: boundModels[0]?.providerId || '',
            regexScripts: Array.isArray(source.regexScripts)
                ? source.regexScripts.filter(s => s && typeof s === 'object').map(s => ({ ...s }))
                : [],
            tavernHelper: normalizeTavernHelperBundle(source.tavernHelper || source.extensions?.tavern_helper),
            ...(normalizeStMeta(source.stMeta) ? { stMeta: normalizeStMeta(source.stMeta) } : {})
        };
    };

    // 存档里的预设集列表按不可信输入处理：丢坏条目、去重 id、夹住数量上限。
    // 默认预设一定存在且排在第一位（其余顺序保持用户拖动后的样子）。
    // 注意：条目「空数组」是合法状态（用户把某套预设的条目全删了），要保留；
    // 只有根本不是对象的条目（null / 字符串 / 数字）才丢掉。
    const normalizePresetSets = (sets) => {
        const list = Array.isArray(sets) ? sets : [];
        const seen = new Set();
        const out = [];
        const push = (item, index) => {
            const normalized = normalizePresetSet(item, index);
            if (seen.has(normalized.id)) return;
            seen.add(normalized.id);
            out.push(normalized);
        };
        const builtin = list.find(item => item && typeof item === 'object'
            && (item.builtin === true || item.id === DEFAULT_PRESET_SET_ID));
        push(builtin || { id: DEFAULT_PRESET_SET_ID, name: DEFAULT_PRESET_SET_NAME, builtin: true }, 0);
        for (const item of list) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            if (item === builtin) continue;
            if (item.builtin === true || item.id === DEFAULT_PRESET_SET_ID) continue;
            if (out.length >= PRESET_SET_LIMIT) break;
            push(item, out.length);
        }
        return out;
    };

    // 预设集重名会让人分不清哪套在生效，因此新增时统一走这里取一个不冲突的名字。
    const uniquePresetSetName = (sets, base) => {
        const taken = new Set((Array.isArray(sets) ? sets : []).map(item => String(item?.name || '').trim()));
        const clean = String(base || '').trim().slice(0, PRESET_SET_NAME_MAX) || '新预设';
        if (!taken.has(clean)) return clean;
        for (let index = 2; index <= PRESET_SET_LIMIT + 1; index += 1) {
            const candidate = `${clean} (${index})`.slice(0, PRESET_SET_NAME_MAX);
            if (!taken.has(candidate)) return candidate;
        }
        return `${clean} (${Date.now()})`.slice(0, PRESET_SET_NAME_MAX);
    };

    const presetNameFromFileName = (fileName) => String(fileName || '')
        .replace(/^.*[\\/]/, '')
        .replace(/\.json$/i, '')
        .trim();

    // --- 酒馆预设解析 ---
    const isSillyTavernPreset = (data) => !!data && typeof data === 'object' && !Array.isArray(data)
        && Array.isArray(data.prompts)
        && (Array.isArray(data.prompt_order)
            || data.openai_max_context !== undefined
            || data.temperature !== undefined
            || data.top_p !== undefined);

    const isRpHubPresetSet = (data) => !!data && typeof data === 'object' && !Array.isArray(data)
        && data.type === 'rp-hub-preset-set';

    // 酒馆把「顺序 + 开关」放在 prompt_order 里，且按角色分别存一份（角色卡 100000/100001…）。
    // 优先使用酒馆全局顺序 100001；老格式没有全局项时沿用最长列表。
    const resolveSillyTavernPromptOrder = (data) => {
        const orders = Array.isArray(data?.prompt_order) ? data.prompt_order : [];
        const global = orders.find(row => Number(row?.character_id) === 100001 && Array.isArray(row.order) && row.order.length);
        if (global) return global.order;
        let best = [];
        for (const order of orders) {
            const list = Array.isArray(order?.order) ? order.order : [];
            if (list.length > best.length) best = list;
        }
        return best;
    };

    // 只依据酒馆元数据识别，RP-HUB 导出的普通预设集也可能标有 source=sillytavern。
    const usesTavernLayout = set => !!set && !set.builtin && Array.isArray(set.stMeta?.prompt_order);
    const prepareTavernPrompts = (meta, entries, generationType) => {
        const order = resolveSillyTavernPromptOrder(meta);
        const markers = (Array.isArray(meta.extraPrompts) ? meta.extraPrompts : []).filter(p => p?.marker);
        const byId = new Map([...markers, ...entries].filter(p => p.identifier).map(p => [p.identifier, p]));
        const seen = new Set();
        const result = [];
        const add = (prompt, enabled) => {
            if (!prompt || seen.has(prompt)) return;
            seen.add(prompt);
            const triggers = prompt.injection_trigger;
            const active = enabled && (!Array.isArray(triggers) || !triggers.length || triggers.includes(generationType));
            if (prompt.marker) result.push({ ...prompt, enabled: active });
            else if (active && prompt.content.trim()) result.push(prompt);
        };
        for (const item of order) {
            const prompt = byId.get(item?.identifier);
            // 普通条目使用界面当前开关，避免重新打开导入后已关闭的条目。
            add(prompt, prompt?.marker ? (item.enabled ?? prompt.enabled) !== false : prompt?.enabled !== false);
        }
        // 手工新增条目没有 identifier。未排入当前列表的酒馆条目仅留在编辑器里。
        for (const entry of entries) {
            if (!order.length || !entry.identifier) add(entry, entry.enabled !== false);
        }
        // 酒馆明确移出顺序表的占位符不走缺省补齐。
        if (order.length) for (const marker of markers) add(marker, false);
        return result;
    };

    const assembleTavernMessages = ({ prompts, history, blocks, system = [], depthEntries = [] }) => {
        const relative = [];
        const slots = new Set();
        const insertions = new Map();
        const insert = (index, row, order) => {
            const at = Math.max(0, index);
            if (!insertions.has(at)) insertions.set(at, []);
            insertions.get(at).push({ row, order });
        };
        const historyOff = prompts.some(p => p.marker && p.identifier === 'chatHistory' && !p.enabled);
        const turns = historyOff ? history.filter(m => m.role === 'user' && m._sourceIndexes?.length).slice(-1) : history;
        for (const p of prompts) {
            if (p.marker) {
                slots.add(p.identifier);
                if (p.identifier === 'chatHistory') relative.push(null);
                else if (p.enabled && Object.hasOwn(blocks, p.identifier)) {
                    const block = blocks[p.identifier];
                    relative.push(['system', 'assistant', 'user'].includes(p.role) ? { ...block, role: p.role } : block);
                }
            } else {
                const row = { role: p.role, content: p.content };
                if (p.injection_position === 1) {
                    const depth = Math.max(0, Math.trunc(p.injection_depth ?? 4));
                    insert(turns.length - depth, row, p.injection_order ?? 100);
                } else relative.push(row);
            }
        }
        // RP-HUB 世界书深度 0 位于最新发言前。与预设共用原始楼层定位，插入后不再挪动其他锚点。
        for (const entry of depthEntries) {
            const depth = Math.max(0, Math.trunc(Number(entry.depth ?? 4) || 0));
            insert(turns.length - depth - 1, { role: 'system', content: '[' + (entry.comment || 'Entry') + ']\n' + entry.content,
                _worldInfoEntries: [entry] }, Number(entry.order ?? 100));
        }
        const expanded = [];
        const roleOrder = { assistant: 0, user: 1, system: 2 };
        for (let i = 0; i <= turns.length; i++) {
            const group = insertions.get(i) || [];
            group.sort((a, b) => a.order - b.order || roleOrder[a.row.role] - roleOrder[b.row.role]);
            for (const item of group) expanded.push(item.row);
            if (i < turns.length) expanded.push(turns[i]);
        }
        if (!slots.has('chatHistory')) relative.push(null);
        // 部分预设仅提供文本条目，缺省标记在历史前补齐，显式禁用则不补。
        const fallback = Object.entries(blocks).filter(([key]) => !slots.has(key)).map(([, value]) => value);
        return [...system, ...relative.flatMap(row => row === null ? [...fallback, ...expanded] : [row])]
            .filter(row => row && String(row.content ?? '').trim());
    };

    const mapSillyTavernParams = (data = {}) => ({
        temperature: data.temperature,
        topP: data.top_p,
        frequencyPenalty: data.frequency_penalty,
        presencePenalty: data.presence_penalty,
        maxTokens: data.openai_max_tokens,
        // 酒馆的 auto 等于「不指定」，本站的「默认」也是空串，语义对齐。
        reasoningEffort: String(data.reasoning_effort ?? '').trim().toLowerCase() === 'auto'
            ? ''
            : data.reasoning_effort
    });

    /**
     * 把一份酒馆预设转成本站的「预设集」内容。
     * 丢弃项：marker 占位（Char Description / Chat History 等由本站自己拼）、空内容条目。
     * 排列、标记及深度由请求阶段根据当前历史和生成类型解析。
     */
    const parseSillyTavernPreset = (data, options = {}) => {
        const source = data && typeof data === 'object' ? data : {};
        const promptList = Array.isArray(source.prompts) ? source.prompts : [];
        const byIdentifier = new Map();
        promptList.forEach((prompt) => {
            if (prompt?.identifier) byIdentifier.set(String(prompt.identifier), prompt);
        });

        const ordered = [];
        const used = new Set();
        resolveSillyTavernPromptOrder(source).forEach((item) => {
            const identifier = String(item?.identifier ?? '');
            const prompt = identifier ? byIdentifier.get(identifier) : null;
            if (!prompt || used.has(identifier)) return;
            used.add(identifier);
            ordered.push({ prompt, orderEnabled: item.enabled });
        });
        // prompt_order 里没提到的条目照样保留（酒馆里它们只是没被排进当前角色）。
        promptList.forEach((prompt) => {
            const identifier = String(prompt?.identifier ?? '');
            if (!identifier || used.has(identifier)) return;
            used.add(identifier);
            ordered.push({ prompt, orderEnabled: undefined });
        });

        const prompts = [];
        const extraPrompts = [];
        let skippedMarkers = 0;
        let skippedEmpty = 0;
        let currentGroup = '';
        ordered.forEach(({ prompt, orderEnabled }) => {
            const effectiveEnabled = orderEnabled === undefined ? prompt.enabled !== false : orderEnabled !== false;
            if (prompt.marker) {
                skippedMarkers += 1;
                extraPrompts.push({ ...clonePlainObject(prompt), enabled: effectiveEnabled });
                return;
            }
            const content = String(prompt.content || '');
            if (!content.trim()) {
                const dividerTitle = extractSillyTavernDividerTitle(prompt.name);
                if (dividerTitle) currentGroup = dividerTitle;
                skippedEmpty += 1;
                extraPrompts.push({ ...clonePlainObject(prompt), enabled: effectiveEnabled });
                return;
            }
            const entryName = String(prompt.name || '').trim() || '未命名条目';
            const resolvedGroup = currentGroup;
            prompts.push(normalizePresetEntry({
                identifier: prompt.identifier,
                name: entryName,
                content,
                enabled: effectiveEnabled,
                role: prompt.role,
                injection_position: prompt.injection_position,
                injection_depth: prompt.injection_depth,
                injection_order: prompt.injection_order,
                system_prompt: prompt.system_prompt,
                forbid_overrides: prompt.forbid_overrides,
                injection_trigger: prompt.injection_trigger,
                ...(resolvedGroup ? { group: resolvedGroup } : {})
            }));
        });

        const rawRegexSources = [
            ...(Array.isArray(source.extensions?.regex_scripts) ? source.extensions.regex_scripts : []),
            ...(Array.isArray(source.extensions?.SPreset?.RegexBinding?.regexes) ? source.extensions.SPreset.RegexBinding.regexes : []),
            ...(Array.isArray(source.regex_scripts) ? source.regex_scripts : []),
            ...(Array.isArray(source.regexScripts) ? source.regexScripts : [])
        ];
        const seenRegexKeys = new Set();
        const regexScripts = rawRegexSources.filter((script) => {
            if (!script || typeof script !== 'object') return false;
            const key = String(script.id || '').trim()
                || `${String(script.scriptName || script.name || '').trim()}::${String(script.findRegex || script.regex || '').trim()}`;
            if (!key || seenRegexKeys.has(key)) return false;
            seenRegexKeys.add(key);
            return true;
        });

        const tavernHelper = normalizeTavernHelperBundle(source.extensions?.tavern_helper || source.tavernHelper);
        const preservedExtensions = {};
        if (source.extensions && typeof source.extensions === 'object') {
            for (const [extKey, extVal] of Object.entries(source.extensions)) {
                if (extKey === 'regex_scripts' || extKey === 'tavern_helper') continue;
                if (extKey === 'SPreset' && extVal && typeof extVal === 'object') {
                    const spCopy = clonePlainObject(extVal) || {};
                    if (spCopy.RegexBinding && typeof spCopy.RegexBinding === 'object') {
                        delete spCopy.RegexBinding.regexes;
                    }
                    preservedExtensions.SPreset = spCopy;
                } else {
                    const cloned = clonePlainObject(extVal);
                    if (cloned !== null) preservedExtensions[extKey] = cloned;
                }
            }
        }
        const stMeta = normalizeStMeta({
            prompt_order: resolveSillyTavernPromptOrder(source).length ? source.prompt_order : [{
                character_id: 100001,
                order: promptList.filter(p => p?.identifier).map(p => ({ identifier: p.identifier, enabled: p.enabled !== false }))
            }],
            extraPrompts,
            extensions: preservedExtensions
        });

        return {
            name: presetNameFromFileName(options.fileName) || '酒馆预设',
            prompts,
            params: normalizePresetParams(mapSillyTavernParams(source)),
            regexScripts,
            tavernHelper,
            ...(stMeta ? { stMeta } : {}),
            stats: {
                total: promptList.length,
                imported: prompts.length,
                enabled: prompts.filter(prompt => prompt.enabled).length,
                skippedMarkers,
                skippedEmpty,
                regexScripts: regexScripts.length,
                tavernHelperScripts: tavernHelper.scripts.length
            }
        };
    };

    /**
     * 识别一份预设文件并归一化成统一的导入结果。
     * 支持三种来源：
     *   1. 酒馆预设（prompts + prompt_order + 采样参数 + extensions.regex_scripts）
     *   2. 本站预设集（type = 'rp-hub-preset-set'）
     *   3. 本站旧的条目数组（导出的 presets.json）
     * @returns {{kind:'set'|'entries', name:string, prompts:Array, params:Object|null, regexScripts:Array, stats:Object}}
     */
    const parsePresetImport = (data, options = {}) => {
        const fileName = options.fileName || '';
        if (Array.isArray(data)) {
            const prompts = data.map(normalizePresetEntry).filter(entry => entry.content.trim() || entry.name);
            return {
                kind: 'entries',
                name: presetNameFromFileName(fileName) || '导入的预设',
                prompts,
                params: null,
                regexScripts: [],
                stats: { total: data.length, imported: prompts.length, enabled: prompts.filter(p => p.enabled).length, skippedMarkers: 0, skippedEmpty: 0, regexScripts: 0 }
            };
        }
        if (!data || typeof data !== 'object') throw new Error('无法识别的预设格式');
        if (data.type === 'script' && typeof data.content === 'string') {
            throw new Error('该文件是酒馆脚本插件（TavernHelper script），不是聊天预设文件（需包含 prompts 数组）');
        }
        if (isRpHubPresetSet(data)) {
            const normalized = normalizePresetSet({ ...data, id: 'imported', builtin: false }, 0);
            return {
                kind: 'set',
                name: String(data.name || '').trim() || presetNameFromFileName(fileName) || '导入的预设',
                prompts: normalized.prompts,
                params: clonePresetParams(normalized.params),
                boundModels: normalized.boundModels.map(item => ({ ...item })),
                boundModel: normalized.boundModel,
                boundModelProviderId: normalized.boundModelProviderId,
                regexScripts: Array.isArray(data.regexScripts) ? data.regexScripts.filter(s => s && typeof s === 'object') : [],
                tavernHelper: normalized.tavernHelper,
                ...(normalized.stMeta ? { stMeta: normalized.stMeta } : {}),
                stats: {
                    total: normalized.prompts.length,
                    imported: normalized.prompts.length,
                    enabled: normalized.prompts.filter(p => p.enabled).length,
                    skippedMarkers: 0,
                    skippedEmpty: 0,
                    regexScripts: Array.isArray(data.regexScripts) ? data.regexScripts.length : 0,
                    tavernHelperScripts: normalized.tavernHelper?.scripts?.length || 0
                }
            };
        }
        if (isSillyTavernPreset(data)) return { kind: 'set', ...parseSillyTavernPreset(data, options) };
        // 兜底：带了 prompts 数组就当酒馆预设处理（有些预设省掉了 prompt_order）。
        if (Array.isArray(data.prompts)) return { kind: 'set', ...parseSillyTavernPreset(data, options) };
        if (Array.isArray(data.presets)) {
            const prompts = data.presets.map(normalizePresetEntry);
            return {
                kind: 'entries',
                name: presetNameFromFileName(fileName) || '导入的预设',
                prompts,
                params: null,
                regexScripts: [],
                stats: { total: prompts.length, imported: prompts.length, enabled: prompts.filter(p => p.enabled).length, skippedMarkers: 0, skippedEmpty: 0, regexScripts: 0 }
            };
        }
        throw new Error('无法识别的预设格式');
    };

    // 导出用：本站预设集的自有格式（导入时按 type 识别，不会和酒馆预设混淆）。
    const toPresetSetExportEntry = (set = {}) => {
        const normalized = normalizePresetSet(set, 0);
        const hasTh = (normalized.tavernHelper?.scripts?.length || 0) > 0
            || Object.keys(normalized.tavernHelper?.variables || {}).length > 0;
        return {
            type: 'rp-hub-preset-set',
            version: 1,
            name: normalized.name,
            params: { ...normalized.params },
            ...(normalized.boundModels.length ? { boundModels: normalized.boundModels.map(item => ({ ...item })) } : {}),
            ...(normalized.boundModel ? { boundModel: normalized.boundModel } : {}),
            ...(normalized.boundModelProviderId ? { boundModelProviderId: normalized.boundModelProviderId } : {}),
            ...(normalized.regexScripts.length ? { regexScripts: normalized.regexScripts.map(script => ({ ...script })) } : {}),
            ...(hasTh ? { tavernHelper: normalized.tavernHelper } : {}),
            ...(normalized.stMeta ? { stMeta: normalized.stMeta } : {}),
            prompts: normalized.prompts.map(entry => ({ ...entry }))
        };
    };

    window.RPHubChatPresets = Object.freeze({
        DEFAULT_PRESET_SET_ID,
        DEFAULT_PRESET_SET_NAME,
        PRESET_SET_LIMIT,
        PRESET_SET_NAME_MAX,
        PRESET_PARAM_KEYS,
        MAX_TOKENS_UNLIMITED_THRESHOLD,
        clonePresetParams,
        evaluateSillyTavernMacros,
        usesTavernLayout,
        prepareTavernPrompts,
        assembleTavernMessages,
        isRpHubPresetSet,
        isSillyTavernPreset,
        mapSillyTavernParams,
        normalizeMaxTokens,
        normalizePresetBaseline,
        normalizePresetEntry,
        normalizePresetParams,
        normalizePresetSet,
        normalizePresetSets,
        normalizeTavernHelperBundle,
        normalizeTavernHelperScriptNode,
        parsePresetImport,
        parseSillyTavernPreset,
        presetNameFromFileName,
        resolveSillyTavernPromptOrder,
        syncBuiltinPresetEntries,
        toPresetSetExportEntry,
        uniquePresetSetName
    });
})();

// --- Application configuration ---
(function () {
    const naiSizes = [
        ['竖图', 832, 1216], ['横图', 1216, 832], ['方图', 1024, 1024],
        ['竖屏', 768, 1344], ['横屏', 1344, 768],
        ['长竖图', 704, 1408], ['长横图', 1408, 704]
    ].map(([name, width, height]) => ({
        name, value: width + 'x' + height, label: name + ' ' + width + '×' + height, width, height, free: true
    }));
    window.RPHubConfig = Object.freeze({
        systemRegexNames: Object.freeze(['NAI画图正则', '语音朗读正则', '语音语气词正则', '语音标记清理']),
        systemWorldInfoNames: Object.freeze(['自动生图', '生图Tag词典', '自动语音']),
        // 生图与聊天一样只走用户自填的接口；不再预置项目作者的网关。
        imageGenBaseUrl: '',
        defaultApiProviderId: 'custom',
        defaultApiConfig: Object.freeze({
            apiUrl: '',
            apiKey: '',
            model: '',
            qualityModel: '',
            balancedModel: '',
            fastModel: ''
        }),
        apiProviderOptions: Object.freeze([
            Object.freeze({
                id: 'antigravity-acp',
                name: 'Google Antigravity ACP',
                apiUrl: '/api/v1/acp',
                icon: 'assets/vendor/providers/antigravity.svg',
                kind: 'acp',
                requiresApiKey: false
            }),
            Object.freeze({
                id: 'google-ai-studio',
                name: 'Google AI Studio (Gemini)',
                apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
                icon: 'assets/vendor/providers/google-ai-studio.svg'
            }),
            Object.freeze({
                id: 'deepseek',
                name: 'DeepSeek',
                apiUrl: 'https://api.deepseek.com/v1',
                icon: 'assets/vendor/providers/deepseek.ico'
            }),
            Object.freeze({
                id: 'openrouter',
                name: 'OpenRouter',
                apiUrl: 'https://openrouter.ai/api/v1',
                icon: 'assets/vendor/providers/openrouter.ico'
            }),
            Object.freeze({
                id: 'siliconflow',
                name: 'SiliconFlow',
                apiUrl: 'https://api.siliconflow.cn/v1',
                icon: 'assets/vendor/providers/siliconflow.ico'
            })
        ]),
        activeTools: window.RPHubBuiltinContent.activeTools,
        uiOptions: Object.freeze({
            popularModelFamilies: Object.freeze(['claude', 'gemini', 'deepseek', 'llama', 'glm', 'minimax', 'moonshot', 'grok']),
            presetRoles: Object.freeze([
                { value: 'system', label: '系统提示词' },
                { value: 'user', label: 'User消息' },
                { value: 'assistant', label: 'AI消息' }
            ]),
            presetRoleDisplayLabels: Object.freeze({ system: '系统', user: 'User', assistant: 'AI' }),
            fontSizes: Object.freeze([12, 13, 14, 15, 16, 17, 18, 19, 20].map(size => ({
                value: size,
                label: `${size}px`
            }))),
            imageStyles: Object.freeze([
                { value: 'vertical', label: '韩漫小清新风' },
                { value: 'comicDoujin', label: '动漫同人风' },
                { value: 'r18', label: '2.5D唯美风' },
                { value: 'lolita25d', label: '2.5D唯美风（萝）' },
                { value: 'anime', label: '本子里番风' },
                { value: 'galgame', label: 'GalGame风' },
                { value: 'custom', label: '自定义' }
            ]),
            imageModels: Object.freeze([
                { value: 'nai-diffusion-4-5-full', label: 'V4.5 完整版（-1）' },
                { value: 'nai-diffusion-5-full', label: 'V5 完整版（-6）' }
            ]),
            // 生图方式：
            //   novelai          第三方网关（RP Hub 作者的 nai.sta1n.cn 那套）：POST /api/jobs → 轮询 → content 取图
            //   novelai-official NovelAI 官方 API：POST /ai/generate-image → ZIP 字节流
            //   stable-diffusion Forge/A1111 的 sdapi 同步返回 base64
            //   comfyui          提交 API 格式工作流 → 进度/历史 → /view 取图
            langbaiBaseUrl: 'https://nai.langbai.cc',
            imageProviders: Object.freeze([
                { value: 'novelai', label: 'Nai2API (RP HUB 网关)' },
                { value: 'novelai-official', label: 'NovelAI 官方 API' },
                { value: 'langbai', label: 'LangbaiAPI' },
                { value: 'stable-diffusion', label: 'Stable Diffusion（Forge / A1111）' },
                { value: 'comfyui', label: 'ComfyUI（API 工作流）' }
            ]),
            // NovelAI 官方 API 常量（取自官方文档与官方 Python 库实测值）。
            novelaiOfficialBaseUrl: 'https://image.novelai.net',
            // Nai2API (RP HUB 网关) 的出图参数默认值 = 网关自己的默认（nai.sta1n.cn 的 /api/settings）。
            // 以前本站硬编码成 steps=40 + 一条带残字的旧负面词，与网关界面/官方接口都对不上。
            naiGatewayDefaults: Object.freeze({
                steps: 28,
                scale: 6,
                cfg: 0,
                sampler: 'k_dpmpp_2m_sde',
                noiseSchedule: 'karras'
            }),
            // 三版世界书、网关和官方 API 共用同一份精简默认值。
            naiDefaultNegative: 'lowres, worst quality, blurry, jpeg artifacts, bad anatomy, bad proportions, malformed hands, extra fingers, missing fingers, fused fingers, extra limbs, missing limbs, duplicate, watermark, signature',
            // 仅用于识别旧存档中自动填入的 53 项默认词。
            naiLegacyGatewayNegative: '{{{{bad anatomy}}}},{bad feet},bad hands,{{{bad proportions}}},{blurry},cloned face,cropped,{{{deformed}}},{{{disfigured}}},error,{{{extra arms}}},{extra digit},{{{extra legs}}},extra limbs,{{extra limbs}},{fewer digits},{{{fused fingers}}},gross proportions,ink eyes,ink hair,jpeg artifacts,{{{{long neck}}}},low quality,{malformed limbs},{{missing arms}},{missing fingers}},{{missing legs}},{{{more than 2 nipples}}},mutated hands,{{{mutation}}},normal quality,owres,{{poorly drawn face}},{{poorly drawn hands}},reen eyes,signature,text,{{too many fingers}},{{{ugly}}},username,uta,watermark,worst quality,{{{more than 2 legs}}},awkward hand sign,weird hand gesture,contorted hand,unnatural finger pose,deformed hand gesture,{shaka},{hang loose},{{rock on}},{shaka sign}',
            // 网关采样器：value 必须用官方采样器 id（网关原样转给 NovelAI）。
            // 上一版（提交 5fe9b75）的默认值：网关服务端的「干净版」。仅在加载设置时做一次性比对，
            // 命中就清空该字段（= 用内置默认），用户自己写过的文本不受影响。
            naiLegacyCleanNegative: '{{{{bad anatomy}}}},{bad feet},bad hands,{{{bad proportions}}},{blurry},cloned face,cropped,{{{deformed}}},{{{disfigured}}},error,{{{extra arms}}},{extra digit},{{{extra legs}}},extra limbs,{{extra limbs}},{fewer digits},{{{fused fingers}}},gross proportions,jpeg artifacts,{{{{long neck}}}},low quality,{malformed limbs},{{missing arms}},{missing fingers},{{missing legs}},mutated hands,{{{mutation}}},normal quality,poorly drawn face,{{poorly drawn hands}},signature,text,{{too many fingers}},{{{ugly}}},username,watermark,worst quality',
            naiGatewaySamplers: Object.freeze([
                { value: 'k_dpmpp_2m_sde', label: 'DPM++ 2M SDE（网关默认）' },
                { value: 'k_dpmpp_2m', label: 'DPM++ 2M' },
                { value: 'k_dpmpp_sde', label: 'DPM++ SDE' },
                { value: 'k_dpmpp_2s_ancestral', label: 'DPM++ 2S Ancestral' },
                { value: 'k_euler_ancestral', label: 'Euler Ancestral' },
                { value: 'k_euler', label: 'Euler' }
            ]),
            novelaiOfficialModels: Object.freeze([
                ...(window.RPHubBuiltinContent.naiSharedModels || []),
                { value: 'nai-diffusion-4-full', label: 'V4 完整版（Full）' },
                { value: 'nai-diffusion-4-curated-preview', label: 'V4 精选版（Curated）' },
                { value: 'nai-diffusion-3', label: 'V3（Anime V3）' },
                // 官方库枚举里的写法就是 furry-3（不是 3-furry），不要顺手改名。
                { value: 'nai-diffusion-furry-3', label: 'V3 兽人（Furry）' }
            ]),
            // 官方采样器（来自官方库的 ImageSampler 枚举，去掉作者标注「不工作」的项）。
            novelaiOfficialSamplers: Object.freeze([
                'k_euler_ancestral', 'k_euler', 'k_dpmpp_2m', 'k_dpmpp_2m_sde',
                'k_dpmpp_sde', 'k_dpmpp_2s_ancestral', 'k_dpm_2', 'k_dpm_2_ancestral',
                'k_heun', 'k_lms', 'ddim', 'ddim_v3'
            ]),
            novelaiOfficialNoiseSchedules: Object.freeze([
                'native', 'karras', 'exponential', 'polyexponential'
            ]),
            // 负面提示词（UC）预设：官方是 0-4 的档位，不是文本。
            novelaiOfficialUcPresets: Object.freeze([
                { value: 0, label: '重度（Heavy）' },
                { value: 1, label: '轻量（Light）' },
                { value: 2, label: '人类优先（Human Focus）' },
                { value: 3, label: '兽人优先（Furry Focus）' },
                { value: 4, label: '无（None）' }
            ]),
            // 官方分辨率档位。
            // free=true 表示「Opus 订阅下不消耗 Anlas（免费）」——判定规则来自官方库
            // ImagePreset.calculate_cost：is_opus and steps <= 28 and 像素 <= 1024*1024。
            // 因此 1MP 及以下免费，超过 1MP 的（如 1024×1536、1472×1472、1088×1920）会扣 Anlas。
            novelaiOfficialResolutions: Object.freeze([
                ...naiSizes,
                { value: '640x640', label: '小方图 640×640', width: 640, height: 640, free: true },
                { value: '512x768', label: '小竖图 512×768', width: 512, height: 768, free: true },
                { value: '768x512', label: '小横图 768×512', width: 768, height: 512, free: true },
                { value: '512x512', label: '最小方图 512×512', width: 512, height: 512, free: true },
                { value: '1024x1536', label: '大竖图 1024×1536（1.57MP · 扣 Anlas）', width: 1024, height: 1536, free: false },
                { value: '1536x1024', label: '大横图 1536×1024（1.57MP · 扣 Anlas）', width: 1536, height: 1024, free: false },
                { value: '1472x1472', label: '大方图 1472×1472（2.17MP · 扣 Anlas）', width: 1472, height: 1472, free: false },
                { value: '1088x1920', label: '壁纸竖图 1088×1920（扣 Anlas）', width: 1088, height: 1920, free: false },
                { value: '1920x1088', label: '壁纸横图 1920×1088（扣 Anlas）', width: 1920, height: 1088, free: false }
            ]),
            // 官方 API 的免费挡位上限：步数 ≤28 且像素 ≤1MP。
            novelaiOfficialFreeSteps: 28,
            novelaiOfficialFreePixels: 1024 * 1024,
            novelaiOfficialSizeLimits: Object.freeze({ min: 64, max: 2048, step: 64 }),
            // ComfyUI 可调参数的角色：与具体节点类名解耦，探测结果可在设置页逐行改。
            comfyRoles: Object.freeze([
                { value: 'prompt', label: '正向提示词' },
                { value: 'negativePrompt', label: '负面提示词' },
                { value: 'width', label: '宽度' },
                { value: 'height', label: '高度' },
                { value: 'steps', label: '采样步数' },
                { value: 'cfg', label: 'CFG' },
                { value: 'sampler', label: '采样器' },
                { value: 'scheduler', label: '调度器' },
                { value: 'seed', label: '种子' },
                { value: 'batchSize', label: '批次数量' },
                { value: 'denoise', label: '重绘幅度' },
                { value: 'checkpoint', label: '底模' },
                { value: 'vae', label: 'VAE' },
                { value: 'filenamePrefix', label: '文件名前缀' },
                { value: 'none', label: '（不控制）' }
            ]),
            // ComfyUI 默认端口；仅作为输入框占位提示，不预置任何地址。
            comfyDefaultPort: 8188,
            naiSmallSizes: Object.freeze(naiSizes),
            imageSizes: Object.freeze(naiSizes.map(({ name, label }) => ({ value: name, label }))),
            imageSizePixels: Object.freeze(Object.fromEntries(naiSizes.map(({ name, width, height }) =>
                [name, { width, height }]))),
            // SD 自定义分辨率预设：宽高都取 8 的倍数（sdapi 的硬性要求），
            // 总像素量贴着 SDXL 原生档（约 1M）上下浮动，兼顾比例与显存。
            sdSizePresets: Object.freeze([
                { value: 'portrait-2-3', label: '竖图 2:3 · 832×1216', width: 832, height: 1216 },
                { value: 'portrait-3-4', label: '竖图 3:4 · 896×1152', width: 896, height: 1152 },
                { value: 'portrait-9-16', label: '竖屏 9:16 · 768×1344', width: 768, height: 1344 },
                { value: 'square-1-1', label: '方图 1:1 · 1024×1024', width: 1024, height: 1024 },
                { value: 'landscape-4-3', label: '横图 4:3 · 1152×896', width: 1152, height: 896 },
                { value: 'landscape-3-2', label: '横图 3:2 · 1216×832', width: 1216, height: 832 },
                { value: 'landscape-16-9', label: '宽屏 16:9 · 1344×768', width: 1344, height: 768 },
                { value: 'custom', label: '自定义（手动填宽高）', width: 0, height: 0 }
            ]),
            // SD 分辨率的取值范围与栅格：低于 64 无意义，高于 4096 基本必然 OOM。
            sdSizeLimits: Object.freeze({ min: 64, max: 4096, step: 8 }),
            // SD 采样器常见项；实际可用列表由 /sdapi/v1/samplers 动态拉取后合并。
            sdSamplers: Object.freeze([
                'Euler a', 'Euler', 'DPM++ 2M', 'DPM++ 2M Karras', 'DPM++ 2M SDE',
                'DPM++ SDE', 'DPM++ 2M SDE Karras', 'DDIM', 'UniPC', 'Restart'
            ]),
            sdSchedulers: Object.freeze([
                'Automatic', 'Karras', 'Exponential', 'Polyexponential', 'SGM Uniform', 'Simple', 'Normal', 'DDIM', 'Beta'
            ]),
            // Forge 的「UI Preset」= 架构档位（Forge 源码 modules_forge/presets.py 的 PresetArch）。
            // 服务端可用时，用 /sdapi/v1/options 里真实存在的 <arch>_t2i_sampler 键动态生成；
            // 这里是拉不到服务端时的兜底清单（顺序与 Forge 的 PresetArch 一致）。
            // value 必须原样是 Forge 认识的小写名字 —— 它会被写进 override_settings.forge_preset，
            // 而 Forge 正是按这个名字去读 forge_checkpoint_<arch> / <arch>_t2i_* 一整套选项。
            sdUiPresets: Object.freeze([
                { value: 'sd', label: 'SD 1.5（sd）' },
                { value: 'xl', label: 'SDXL（xl）' },
                { value: 'flux', label: 'Flux.1（flux）' },
                { value: 'klein', label: 'Flux.2（klein）' },
                { value: 'qwen', label: 'Qwen-Image（qwen）' },
                { value: 'lumina', label: 'Lumina-Image 2.0（lumina）' },
                { value: 'zit', label: 'Z-Image-Turbo（zit）' },
                { value: 'wan', label: 'Wan 2.2（wan）' },
                { value: 'anima', label: 'Anima（anima）' },
                { value: 'ernie', label: 'Ernie-Image（ernie）' },
                { value: 'pid', label: 'PiD（pid）' },
                { value: 'krea', label: 'Krea 2（krea）' }
            ]),
            // Forge 的 <arch>_t2i_dcfg 这一个滑杆在不同架构下语义不同
            // （见 Forge 源码 main_entry.py 的 on_preset_change）：
            //   - use_shift 的架构（xl / lumina / zit / wan / anima / ernie / pid / krea）→ 标签 "Shift"
            //   - DISTILL 的架构（flux / klein）→ 标签 "Distilled CFG Scale"
            //   - 其余（sd / qwen）→ 滑杆隐藏，不该下发
            // 两条路径在 Forge 里都落到 sdapi 的同一个 distilled_cfg_scale 字段
            // （processing.py 按 p.sd_model.use_distilled_cfg_scale / use_shift 分支取值），
            // 所以这里统一用一个字段承载，只是界面上按架构换标签。
            // 注意：Forge 的滑杆值取的是 abs(shift)（pid/krea 的原始常量是负数），
            // 所以这里的兜底默认值也一律取绝对值。
            sdPresetExtras: Object.freeze({
                xl: { kind: 'shift', default: 9.0 },
                lumina: { kind: 'shift', default: 6.0 },
                zit: { kind: 'shift', default: 9.0 },
                wan: { kind: 'shift', default: 5.0 },
                anima: { kind: 'shift', default: 3.0 },
                ernie: { kind: 'shift', default: 3.0 },
                pid: { kind: 'shift', default: 1.5 },
                krea: { kind: 'shift', default: 1.15 },
                flux: { kind: 'distill', default: 3.0 },
                klein: { kind: 'distill', default: 3.0 }
            }),
            // Shift / Distilled CFG 滑杆的取值范围（与 Forge 的 OptionInfo 一致）。
            sdPresetExtraLimits: Object.freeze({ min: 0, max: 24, step: 0.5 }),
            imageCounts: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8].map(count => ({
                value: count,
                label: `${count} 张`
            }))),
            imageWorldbookVersions: Object.freeze([
                { value: 'plus', label: '修改版 Plus（剧情还原 · 人物一致）' },
                { value: 'modified', label: '修改版（增强硬规则 · 推荐）' },
                { value: 'original', label: '原版（RP-Hub 原版 · 含自动模型切换）' }
            ]),
            uiTemplatePlacements: Object.freeze([
                { value: 'top', label: '对话顶部' },
                { value: 'bottom', label: '对话底部' }
            ]),
            worldInfoPositions: Object.freeze([
                { group: '系统提示词', value: 'system_top', label: '最顶层' },
                { group: '系统提示词', value: 'global_note', label: '全局备注' },
                { group: '系统提示词', value: 'before_char', label: '角色设定前' },
                { group: '系统提示词', value: 'after_char', label: '角色设定后' },
                { group: '对话中', value: 'at_depth', label: '按深度插入' },
                { group: '对话中', value: 'user_top', label: '用户消息顶部' },
                { group: '对话中', value: 'assistant_top', label: '助手消息顶部' }
            ])
        }),
        latestUpdate: window.RPHubLatestUpdate
    });
})();

// --- 生图地址 / 分辨率：纯函数，便于单测（tools/test-image-pipeline.mjs）---
//
// 这里集中放「切换生图地址后历史图仍要能显示」与「SD 自定义分辨率」两件事的判定逻辑，
// 它们不依赖 Vue、DOM 或网络，是这两处 bug 最容易回归的地方。
(function () {
    const uiOptions = () => window.RPHubConfig?.uiOptions || {};
    const sizeLimits = () => uiOptions().sdSizeLimits || { min: 64, max: 4096, step: 8 };
    const sizeTable = () => uiOptions().imageSizePixels || {};
    const sizePresets = () => uiOptions().sdSizePresets || [];

    // sdapi 要求宽高为 8 的倍数；同时夹到合理区间，避免误填 0 或 99999。
    const normalizeSdDimension = (value, fallback) => {
        const { min, max, step } = sizeLimits();
        const number = Math.round(Number(value));
        if (!Number.isFinite(number) || number <= 0) return fallback;
        return Math.max(min, Math.min(max, Math.round(number / step) * step));
    };

    // 实际出图尺寸：开启自定义就走自定义宽高，否则沿用「生图比例」的语义尺寸。
    const resolveSdSize = (settings = {}) => {
        const table = sizeTable();
        const fallback = table['竖图'] || { width: 832, height: 1216 };
        if (settings.imageProvider !== 'comfyui' && settings.sdCustomSizeEnabled) {
            return {
                width: normalizeSdDimension(settings.sdCustomWidth, fallback.width),
                height: normalizeSdDimension(settings.sdCustomHeight, fallback.height)
            };
        }
        const size = table[settings.imageSize] || fallback;
        return { width: size.width, height: size.height };
    };

    // 解析任务结果的图片地址。
    // 顺序很关键：resolvedUrl 是「生成当时」固化下来的绝对地址，
    // 一旦用户切换了生图地址，若还用新 baseUrl 去拼旧 job id，新服务不认识该 job → 404 → 历史图消失。
    const resolveGeneratedImageUrl = (job, task) => {
        if (!job) return '';
        if (job.resolvedUrl) return job.resolvedUrl;
        if (job.directImage && job.imageUrl) return job.imageUrl;
        if (job.imageUrl) {
            try {
                return new URL(job.imageUrl, task?.baseUrl || 'http://localhost/').href;
            } catch {
                return String(job.imageUrl);
            }
        }
        if (job.id) {
            return `${task?.baseUrl || ''}/api/jobs/${encodeURIComponent(job.id)}/content?token=${encodeURIComponent(task?.token || '')}`;
        }
        return '';
    };

    // 卡片宽高比：优先生成时记录的真实像素，其次当时记下的语义比例，最后才看当前 URL 参数。
    const resolveGeneratedImageAspect = (job, requestUrl) => {
        const table = sizeTable();
        let width = Number(job?.width) || 0;
        let height = Number(job?.height) || 0;
        if (!width || !height) {
            const recorded = table[job?.sizeLabel];
            if (recorded) {
                width = recorded.width;
                height = recorded.height;
            }
        }
        if (!width || !height) {
            let size = '';
            try {
                const parsed = new URL(String(requestUrl || ''), 'http://localhost/');
                width = Number(parsed.searchParams.get('w')) || 0;
                height = Number(parsed.searchParams.get('h')) || 0;
                size = parsed.searchParams.get('size') || '';
            } catch { /* 地址不可解析时走语义兜底 */ }
            if (!width || !height) {
                const fallback = table[size] || table['竖图'] || { width: 832, height: 1216 };
                width = fallback.width;
                height = fallback.height;
            }
        }
        return { width, height };
    };

    // 预设 → 宽高；选到「custom」返回 null，表示保留用户手填的数值。
    const resolveSdSizePreset = (value) => {
        const preset = sizePresets().find(item => item.value === value);
        if (!preset || preset.value === 'custom' || !preset.width || !preset.height) return null;
        return { width: preset.width, height: preset.height };
    };

    // VAE 覆盖值：留空 = 不使用（不下发 sd_vae，模型自带 VAE 照常生效）。
    // 返回 null 表示「这次请求不碰 VAE 设置」，调用方据此决定要不要写 override_settings。
    // 注意：不能下发空串，Forge/A1111 收到空串会当成无效 VAE 名而报错。
    const resolveSdVaeOverride = (settings = {}) => {
        const raw = String(settings?.sdVae || '').trim();
        return raw ? raw : null;
    };

    // 从服务端返回的 VAE 条目里取出可读名字。
    // A1111 与 Forge 的字段名不完全一致（model_name / title / name），且 filename 是绝对路径，
    // 这里统一兜底，避免某一版服务端返回的列表在下拉里显示成空白。
    const normalizeSdVaeEntry = (item) => {
        if (typeof item === 'string') return item.trim();
        if (!item || typeof item !== 'object') return '';
        const direct = item.model_name || item.title || item.name || item.value;
        if (typeof direct === 'string' && direct.trim()) return direct.trim();
        const file = String(item.filename || item.path || '').split(/[\\/]/).pop() || '';
        return file.replace(/\.(safetensors|ckpt|pt|bin)$/i, '').trim();
    };

    // Forge 的 /sdapi/v1/sd-modules 把 VAE 与 text_encoder 混在同一个列表里返回
    // （Forge 源码里该接口就叫 get_sd_vaes_and_text_encoders，UI 标签是 "VAE / Text Encoder"）。
    // 这里按目录名把 text_encoder 剔掉，只留真正的 VAE。
    // 拿不到路径信息时不敢乱排除，宁可多留一项。
    const isSdVaeModulePath = (filepath) => {
        const normalized = String(filepath || '').replace(/\\/g, '/').toLowerCase();
        if (!normalized) return true;
        return !/(^|\/)text_encoder\//.test(normalized);
    };

    // text_encoder 的判定（isSdVaeModulePath 的补集）。
    // 单独抽出来是因为它现在**另有用途**：Anima / Qwen-Image 这类架构必须同时挂
    // VAE 与 text_encoder，以前这里一律剔除，导致 text_encoder 在界面上根本选不到。
    const isSdTextEncoderModulePath = (filepath) => {
        const normalized = String(filepath || '').replace(/\\/g, '/').toLowerCase();
        if (!normalized) return false;
        return /(^|\/)text_encoder\//.test(normalized);
    };

    // 把服务端返回的模块列表拆成「VAE」与「text_encoder」两组，各自转成下拉选项。
    //
    // 与 parseSdVaeList 的关系：后者是「只要 VAE」的老口径（保留给 A1111 的 /sdapi/v1/sd-vae
    // 与既有测试）；这个函数是「两类都要」，供设置页的两个下拉分别使用。
    const parseSdModuleList = (items, options = {}) => {
        const usePath = options.usePath === true;
        const vaes = [];
        const textEncoders = [];
        const seenVae = new Set();
        const seenTe = new Set();
        for (const item of (Array.isArray(items) ? items : [])) {
            const filepath = item && typeof item === 'object' ? String(item.filename || item.path || '') : '';
            const label = normalizeSdVaeEntry(item);
            if (!label) continue;
            const value = usePath && filepath ? filepath : label;
            const target = isSdTextEncoderModulePath(filepath) ? textEncoders : vaes;
            const seen = target === vaes ? seenVae : seenTe;
            if (seen.has(value)) continue;
            seen.add(value);
            target.push({ value, label });
        }
        return { vaes, textEncoders };
    };

    // 把服务端返回的 VAE 列表统一成下拉选项 [{value, label}]。
    //
    // 两个服务端的差异（都实测过）：
    //   - 标准 A1111: GET /sdapi/v1/sd-vae → sd_vae 传 VAE 名称（如 x.safetensors）
    //   - Forge neo : 没有 sd-vae，改用 GET /sdapi/v1/sd-modules；
    //                 且 sd_vae 必须传【绝对路径】，传文件名会 500「Model is corrupt or invalid」
    //                 （Forge 把该值直接交给 load_torch_file，不做名字解析）
    // 因此 value 就是「应当下发给服务端的值」，由 usePath 决定用路径还是名字。
    const parseSdVaeList = (items, options = {}) => {
        const usePath = options.usePath === true;
        const list = [];
        const seen = new Set();
        for (const item of (Array.isArray(items) ? items : [])) {
            const filepath = item && typeof item === 'object' ? String(item.filename || item.path || '') : '';
            if (usePath && !isSdVaeModulePath(filepath)) continue;
            const label = normalizeSdVaeEntry(item);
            if (!label) continue;
            const value = usePath && filepath ? filepath : label;
            if (seen.has(value)) continue;
            seen.add(value);
            list.push({ value, label });
        }
        return list;
    };

    // ===== Forge 专属：UI Preset（架构档位）与附加模块 =====
    //
    // 背景（Anima 之前根本切不过去）：
    //   Forge 的「UI Preset」= 架构档位（modules_forge/presets.py 的 PresetArch）。
    //   切档位在 Forge 界面上是 Gradio 回调 on_preset_change，它会顺手把
    //   forge_checkpoint_<arch> / forge_additional_modules_<arch> / <arch>_t2i_* 一整套
    //   写进全局选项。但 sdapi 的 /sdapi/v1/options 只走 sysinfo.set_config，
    //   而 forge_preset 这个 OptionInfo **没有 onchange 回调**，所以单发 forge_preset
    //   只会改一个字符串：底模、VAE/TE、采样器全都不会跟着换。
    //   结论：想真正从 SDXL 切到 Anima，必须一次把这三样都下发：
    //     forge_preset + sd_model_checkpoint + forge_additional_modules
    //   （采样器/步数/CFG 由本站自己的 sdSampler/sdSteps/sdCfgScale 决定。）

    // UI Preset 覆盖值：留空 = 不干预（沿用服务端当前档位）。
    // 不能下发空串：Forge 会拿它当架构名去查 <name>_t2i_* 选项。
    const resolveSdUiPresetOverride = (settings = {}) => {
        const raw = String(settings?.sdUiPreset || '').trim();
        return raw || null;
    };

    // 附加模块（forge_additional_modules）：Forge 用它挂「非底模自带」的权重，
    // Anima / Qwen-Image 这类架构的 VAE 与 text_encoder 都走这里。
    //
    // 为什么不能只用 sd_vae：
    //   Forge 的 sd_vae 只能承载**一个 VAE**（processing.py 里是从 forge_additional_modules
    //   里挑一个替换掉），text_encoder 完全没法通过它下发。Anima 两样都要，所以必须走模块列表。
    // 顺序：VAE 在前、text_encoder 在后，与 Forge 自己界面的勾选顺序一致（便于两边对照）。
    // 这些值一律是文件路径，所以只收非空字符串：坏存档里的对象/数字直接丢掉，
    // 免得 String() 成 "[object Object]" 被原样发给 Forge。
    const resolveSdAdditionalModulesOverride = (settings = {}) => {
        const list = [];
        const seen = new Set();
        const push = (value) => {
            if (typeof value !== 'string') return;
            const text = value.trim();
            if (!text || seen.has(text)) return;
            seen.add(text);
            list.push(text);
        };
        push(settings?.sdVae);
        // text_encoder 允许选多个（Forge 的该下拉本身就是 multiselect）。
        for (const item of (Array.isArray(settings?.sdTextEncoders) ? settings.sdTextEncoders : [])) push(item);
        return list;
    };

    // Shift / Distilled CFG Scale：Forge 里同一个滑杆（<arch>_t2i_dcfg），
    // 语义按架构分两种（见 uiOptions.sdPresetExtras 的说明），sdapi 侧统一叫 distilled_cfg_scale。
    // 返回 null = 不干预（不让服务端这个值被本站改写）。
    const resolveSdPresetExtraOverride = (settings = {}) => {
        const raw = settings?.sdPresetExtra;
        if (raw === '' || raw === null || raw === undefined) return null;
        const number = Number(raw);
        if (!Number.isFinite(number)) return null;
        const { min, max } = (uiOptions().sdPresetExtraLimits || { min: 0, max: 24 });
        return Math.max(min, Math.min(max, number));
    };

    // 当前架构下这个滑杆叫什么、默认多少。
    // 返回 null 表示该架构在 Forge 里根本不显示这个滑杆（sd / qwen），界面上应当隐藏。
    // 必须用 hasOwnProperty 查表：直接 table[name] 会让 'constructor' / 'toString' 这类
    // 名字命中 Object.prototype 上的成员，凭空返回一个「有 Shift 滑杆」的假结果。
    const describeSdPresetExtra = (arch) => {
        const table = uiOptions().sdPresetExtras || {};
        const key = String(arch || '').trim();
        if (!key || !Object.prototype.hasOwnProperty.call(table, key)) return null;
        const entry = table[key];
        if (!entry) return null;
        const limits = uiOptions().sdPresetExtraLimits || { min: 0, max: 24, step: 0.5 };
        return {
            kind: entry.kind,
            label: entry.kind === 'shift' ? 'Shift' : 'Distilled CFG Scale',
            default: entry.default,
            ...limits
        };
    };

    // 从 /sdapi/v1/options 的原始返回里解析出「这台 Forge 真正支持哪些 UI Preset」。
    //
    // 判据：Forge 会为每个架构注册 <arch>_t2i_sampler（presets.py 的 register）。
    // 这样既拿到了准确的可用清单，又不会把本站硬编码的清单当成服务端事实
    // （不同版本的 Forge 架构数不一样，老版本没有 anima/krea 这些）。
    // 拿不到 options 时返回空数组，调用方回落到 uiOptions.sdUiPresets 兜底。
    const parseSdUiPresetList = (options) => {
        if (!options || typeof options !== 'object' || Array.isArray(options)) return [];
        const labels = new Map((uiOptions().sdUiPresets || []).map(item => [item.value, item.label]));
        const found = [];
        for (const key of Object.keys(options)) {
            const matched = /^([a-z0-9]+)_t2i_sampler$/.exec(key);
            if (!matched) continue;
            const arch = matched[1];
            if (!options[key]) continue;
            found.push({ value: arch, label: labels.get(arch) || arch });
        }
        return found;
    };

    // 从 /sdapi/v1/options 里读出某个架构「服务端存好的那套配置」。
    // 用途：用户选完 UI Preset 后点「套用服务端配置」，一键把底模与 VAE/TE 填成
    // Forge 界面里为该架构保存的那一份（等价于在 Forge 界面上切档位）。
    const readSdPresetFromOptions = (options, arch) => {
        const name = String(arch || '').trim();
        if (!options || typeof options !== 'object' || Array.isArray(options) || !name) return null;
        const modules = options[`forge_additional_modules_${name}`];
        const checkpoint = options[`forge_checkpoint_${name}`];
        const list = Array.isArray(modules) ? modules.map(item => String(item || '')).filter(Boolean) : [];
        return {
            checkpoint: String(checkpoint || '').trim(),
            vaes: list.filter(item => !isSdTextEncoderModulePath(item)),
            textEncoders: list.filter(item => isSdTextEncoderModulePath(item))
        };
    };

    // 组装这一次 sdapi 请求的 override_settings。
    //
    // 为什么单独抽成纯函数：这段决定「发什么」的逻辑最容易出回归
    // （例如又有人把 text_encoder 顺手过滤掉，Anima 就又加载不起来），
    // 放在这里可以被 tools/test-image-pipeline.mjs 直接断言。
    //
    // 各字段的下发条件（都是「留空/未选 = 完全不干预服务端」）：
    //   forge_preset              ← sdUiPreset（空则不发）
    //   sd_model_checkpoint       ← sdModel（空则不发）
    //   forge_additional_modules  ← 仅当**选了 text_encoder** 时发（见下）
    //   sd_vae                    ← 选了 VAE 且没有发模块列表时发（见下）
    //
    // 注意 distilled_cfg_scale（Shift / Distilled CFG）**不在这里**：
    //   它是 sdapi 的顶层请求字段，不是 Forge 的选项键。实测把它塞进 override_settings
    //   会直接 500（Forge 的 set_config 拿它去 shared.opts.set，键不存在就抛 KeyError）。
    //   因此由调用方写成 payload.distilled_cfg_scale，见 resolveSdPresetExtraOverride。
    //
    // VAE 为什么要分两条路：
    //   Forge 的 sd_vae 覆盖（processing.py 里 _vae_override 那段）只挑一个 VAE 替换，
    //   **会保留服务端其它模块**；而 forge_additional_modules 是整份替换。
    //   因此：只选 VAE 时走 sd_vae（对 Anima 这种全局已挂 text_encoder 的机器最安全，
    //   不会把 text_encoder 弄丢）；一旦选了 text_encoder，就必须走整份模块列表 ——
    //   sd_vae 根本承载不了 text_encoder。A1111 没有模块列表这个概念，只走 sd_vae。
    const buildSdOverrideSettings = (settings = {}, options = {}) => {
        const isForge = options.isForge === true;
        const overrides = {};
        const preset = resolveSdUiPresetOverride(settings);
        if (preset) overrides.forge_preset = preset;
        const model = String(settings?.sdModel || '').trim();
        if (model) overrides.sd_model_checkpoint = model;

        const modules = resolveSdAdditionalModulesOverride(settings);
        const hasTextEncoder = modules.some(item => isSdTextEncoderModulePath(item));
        const vae = resolveSdVaeOverride(settings);
        if (isForge && hasTextEncoder && modules.length) {
            // Anima / Qwen-Image 这类：VAE 与 text_encoder 一起挂。
            overrides.forge_additional_modules = modules;
        } else if (vae) {
            overrides.sd_vae = vae;
        }
        return overrides;
    };


    // 每个生图预设各自携带的「出图参数」：决定画面长什么样。
    // 刻意不含 imageGenBaseUrl / imageProvider / imageGenKey（那是「连哪儿」，本来就按预设存），
    // 也不含 imageGenCount（期望张数属于这一次生成的操作习惯，不该被切预设改掉）。
    const IMAGE_PROFILE_FIELDS = Object.freeze([
        'imageStyle', 'customImageArtists', 'imageModel', 'imageSize',
        // Nai2API (RP HUB 网关) 专用：这些是直接写进生图 URL 的出图参数。
        // 以前它们被硬编码在正则 URL 里（steps=40、那条旧负面词），界面上既看不到也改不了，
        // 于是「官方面板调的参数」与「网关实际收到的参数」对不上，两边永远对不齐。
        'naiGatewaySteps', 'naiGatewayScale', 'naiGatewayCfg', 'naiGatewaySampler',
        'naiGatewayNoiseSchedule', 'naiGatewayNegativePrompt',
        'sdModel', 'sdVae', 'sdSteps', 'sdCfgScale', 'sdSampler', 'sdScheduler',
        'sdLoras', 'sdPromptPrefix', 'sdNegativePrompt', 'sdKeepAspectRatio',
        'sdCustomSizeEnabled', 'sdSizePreset', 'sdCustomWidth', 'sdCustomHeight',
        // Forge 专属：UI Preset（架构档位）、text_encoder 多选、Shift/Distilled CFG。
        // 必须随预设走 —— 「本地 Forge 跑 Anima」与「远端 A1111 跑 SDXL」本来就是
        // 两套互不相干的配置，切预设时这三样要一起换过去。
        'sdUiPreset', 'sdTextEncoders', 'sdPresetExtra',
        // ComfyUI：工作流与绑定属于「这个服务上的这套配置」，随预设走。
        'comfyWorkflow', 'comfyBindings', 'comfyAutoDetect', 'comfyStyleModel',
        'comfyPrompt', 'comfyNegativePrompt', 'comfySteps', 'comfyCfg',
        'comfySampler', 'comfyScheduler', 'comfySeed', 'comfyRandomizeSeed',
        'comfyWidth', 'comfyHeight', 'comfyBatchSize', 'comfyDenoise',
        'comfyCheckpoint', 'comfyVae', 'comfyFilenamePrefix', 'comfyOverrideSize',
        'comfyTimeout', 'comfyAllowCancel',
        // NovelAI 官方 API：出图参数随预设走。
        // 刻意不含 naiOfficialToken —— 鉴权信息统一由 imageGenKey 管理，
        // 放进 profile 会让切预设时静默换掉密钥。
        // 地址也只有一个（通用 imageGenBaseUrl），由预设的 url 字段承载。
        'langbaiModel', 'langbaiSteps', 'langbaiResolution', 'langbaiCustomSizeEnabled',
        'langbaiCustomWidth', 'langbaiCustomHeight',
        'naiOfficialModel', 'naiOfficialResolution',
        'naiOfficialCustomSizeEnabled', 'naiOfficialCustomWidth', 'naiOfficialCustomHeight',
        'naiOfficialSteps', 'naiOfficialScale', 'naiOfficialSampler', 'naiOfficialNoiseSchedule',
        'naiOfficialUcPreset', 'naiOfficialCfgRescale', 'naiOfficialQualityToggle',
        'naiOfficialVarietyBoost', 'naiOfficialNegativePrompt', 'naiOfficialSeed'
    ]);

    // Langbai 单独保存模型、步数与画布，切换预设时不能覆盖官方的对应设置。
    const usesImageProfileField = (settings, field) => {
        if (field.startsWith('langbai')) return settings.imageProvider === 'langbai';
        if (settings.imageProvider === 'langbai' && /^naiOfficial(Model|Steps|Resolution|Custom)/.test(field)) return false;
        return true;
    };
    const captureImageProfile = (settings = {}) => {
        const profile = {};
        IMAGE_PROFILE_FIELDS.forEach(field => {
            if (usesImageProfileField(settings, field)) profile[field] = settings[field];
        });
        return profile;
    };

    // ===== 已完成图片缓存的「参数指纹」 =====
    // 起因：缓存原先只按提示词 tag 存。改了负面/风格/模型/步数后，同样的 tag 仍然命中旧图，
    // 表现为「参数改了却像没生效」。指纹把这些「决定画面长什么样」的输入算进去即可判定复用。
    // 注意：指纹只是**附加**在条目上，key 仍是 tag —— 老条目（没有指纹）按旧行为放行，
    // 避免升级后把历史图片全部重跑（官方 API 会花 Anlas）。
    const IMAGE_CACHE_VOLATILE_PARAMS = Object.freeze(['tag', 'token', 'nocache', 't']);

    // 只决定「画布多大」的字段与参数：它们**不进指纹**。
    //
    // 起因（第 51 条）：用户拿官方 API 出了一批横图，把分辨率切成竖图后，
    // 前面那批横图被判成「参数变了」而全部重跑（官方 API 花 Anlas，而且是白花）。
    // 比例是「接下来出多大」的意思，不是「把历史改写成竖图」的意思：
    //   - 历史图按自己生成时的真实像素渲染（缓存条目里存着 width/height 与 sizeLabel）；
    //   - 想按新比例重出某一张，点卡片右上角 ↻（走 fresh，绕过缓存重跑）；
    //   - 新消息是新 tag，本来就会按当前比例生成。
    // 因此这些字段留在「生图预设」里（切预设仍会带上），但一律不参与缓存复用判定。
    const IMAGE_CACHE_SIZE_FIELDS = Object.freeze([
        // 通用语义比例（网关 / SD / ComfyUI 的 w/h 都由它推出来）
        'imageSize',
        // NovelAI 官方 API：真正的画布尺寸来自分辨率档位或自定义宽高
        'naiOfficialResolution', 'naiOfficialCustomSizeEnabled',
        'naiOfficialCustomWidth', 'naiOfficialCustomHeight',
        'langbaiResolution', 'langbaiCustomSizeEnabled', 'langbaiCustomWidth', 'langbaiCustomHeight',
        // SD 自定义分辨率
        'sdCustomSizeEnabled', 'sdCustomWidth', 'sdCustomHeight',
        // ComfyUI 尺寸覆盖
        'comfyWidth', 'comfyHeight', 'comfyOverrideSize'
    ]);
    // 请求 URL 里同样代表画布尺寸的参数（各链路拼 URL 时都带上了）。
    const IMAGE_CACHE_SIZE_PARAMS = Object.freeze(['size', 'w', 'h']);

    // 「留空 = 完全不干预服务端」的字段：它们的空值对画面**没有任何影响**，
    // 因此空着的时候不进指纹。
    //
    // 起因（必须修，否则升级即回归）：这些字段是后加的，老存档里压根没有这些键。
    // 若把它们照常算进指纹，升级后老指纹（缺键）与新指纹（空值）就永远不相等，
    // 于是**所有历史图**都会被判成「按旧参数出的」——正是文档里「升级不重跑」要避免的事
    // （官方 API 一张图就是一次实打实的消耗）。
    // 反过来，只要用户真的选了值（非空），它就该参与比较：换了架构/Text Encoder
    // 本来就会改变画面，提示「按旧参数出的」是正确的。
    const IMAGE_CACHE_NEUTRAL_FIELDS = Object.freeze([
        'sdUiPreset', 'sdTextEncoders', 'sdPresetExtra', 'comfyStyleModel'
    ]);

    // 值是否等于「不干预」（空串 / 空数组 / null / undefined）。
    const isNeutralCacheValue = (value) => {
        if (value === undefined || value === null || value === '') return true;
        if (Array.isArray(value)) return value.length === 0;
        return false;
    };

    // 键排序后的稳定序列化：老存档里的指纹是按「旧字段表 + 旧过滤规则」算出来的字符串，
    // 升级后若直接比字符串，历史图会被判成「参数变了」而全部重跑一遍（正是这次要修的现象）。
    // 所以比较前先把两边都归一化（解析 → 丢掉尺寸类字段 → 键排序 → 再比），
    // 这样旧条目只需「本来就没变」就能继续命中缓存，不必为算法升级付一次全量重跑。
    const canonicalizeFingerprintValue = (value) => {
        if (Array.isArray(value)) return value.map(canonicalizeFingerprintValue);
        if (value && typeof value === 'object') {
            return Object.keys(value).sort().reduce((acc, key) => {
                acc[key] = canonicalizeFingerprintValue(value[key]);
                return acc;
            }, {});
        }
        return value === undefined ? null : value;
    };

    const strippedFingerprint = (parsed) => {
        if (!parsed || typeof parsed !== 'object') return parsed;
        if (parsed.profile && typeof parsed.profile === 'object') {
            IMAGE_CACHE_SIZE_FIELDS.forEach(field => { delete parsed.profile[field]; });
            // 「留空 = 不干预」的字段在空值时整个丢掉，让新老指纹能对上（见上方说明）。
            IMAGE_CACHE_NEUTRAL_FIELDS.forEach(field => {
                if (isNeutralCacheValue(parsed.profile[field])) delete parsed.profile[field];
            });
        }
        // 老版本的指纹里，URL 参数直接铺在顶层（没有 request 这一层包着）。
        IMAGE_CACHE_SIZE_PARAMS.forEach(param => { delete parsed[param]; });
        if (parsed.request && typeof parsed.request === 'object') {
            IMAGE_CACHE_SIZE_PARAMS.forEach(param => { delete parsed.request[param]; });
        }
        return parsed;
    };

    const normalizedFingerprintCache = new Map();
    const normalizeImageCacheFingerprint = (fingerprint) => {
        const text = typeof fingerprint === 'string' ? fingerprint : JSON.stringify(fingerprint ?? '');
        if (!text) return '';
        if (normalizedFingerprintCache.has(text)) return normalizedFingerprintCache.get(text);
        let normalized = text;
        try {
            normalized = JSON.stringify(canonicalizeFingerprintValue(strippedFingerprint(JSON.parse(text))));
        } catch { /* 不是 JSON 就原样比较（理论上不会有） */ }
        // 卡片数量有限，但给个上限避免长期停留时无限增长。
        if (normalizedFingerprintCache.size < 500) normalizedFingerprintCache.set(text, normalized);
        return normalized;
    };

    const resolveImageCacheFingerprint = ({ settings = {}, requestUrl = '' } = {}) => {
        const profile = captureImageProfile(settings);
        const override = settings.imageStyleOverrides?.[settings.imageStyle]?.artists;
        if (override) profile.styleArtists = override;
        // 仅在实际使用模型默认值时计入缓存，修改其他模型不影响这张图。
        const field = window.RPHubCardUtils.imageNegativeField(settings);
        const fallback = settings.imageNegativeDefaults?.[window.RPHubCardUtils.imageStyleModel(settings)];
        if (!String(profile[field] || '').trim() && typeof fallback === 'string' && fallback.trim()) {
            profile[field] = fallback.trim();
        }
        if (settings.imageProvider === 'langbai') profile.langbaiSteps = normalizeLangbaiSteps(settings.langbaiSteps);
        if (['langbai', 'novelai-official'].includes(settings.imageProvider)
            && window.RPHubBuiltinContent.isNaiMedium(resolveNativeNaiModel(settings))) {
            // Full 的隐藏参数不影响 Medium 出图，也不应令缓存过期。
            for (const key of ['langbaiSteps', 'naiOfficialSteps', 'naiOfficialSampler', 'naiOfficialNegativePrompt',
                'naiOfficialUcPreset', 'naiOfficialCfgRescale']) delete profile[key];
        }
        IMAGE_CACHE_SIZE_FIELDS.forEach(field => { delete profile[field]; });
        const parts = {
            provider: settings.imageProvider || '',
            baseUrl: settings.imageProvider === 'langbai' ? window.RPHubConfig.uiOptions.langbaiBaseUrl : settings.imageGenBaseUrl || '',
            profile
        };
        if (requestUrl) {
            try {
                // 请求 URL 里也带着一部分出图参数（网关的 steps/sampler/negative、SD 的 w/h）。
                const params = [...new URL(requestUrl, 'http://localhost').searchParams.entries()]
                    .filter(([key]) => !IMAGE_CACHE_VOLATILE_PARAMS.includes(key)
                        && !IMAGE_CACHE_SIZE_PARAMS.includes(key))
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
                parts.request = Object.fromEntries(params);
            } catch { /* 非法 URL 就只按设置算指纹 */ }
        }
        // 归一化后返回：新老条目并存时，比较结果只取决于「真正影响画面的参数」。
        return normalizeImageCacheFingerprint(parts);
    };

    // 卡片提示用的指纹摘要：**存进缓存条目的只是一段短哈希**，不是整份指纹 JSON。
    //
    // 起因（第 79 条）：缓存条目里那条完整指纹（provider + baseUrl + 约 45 个生图预设字段）
    // 单条约 1.4KB，比条目本体（一个短地址 ~200B）大六七倍。条目数一多，光指纹就能把
    // IndexedDB 与同步快照顶起来，于是当初只能给缓存条目数上限（100 条）——而 100 条
    // 一旦被写满，早先的图就「从缓存里消失」，重新进那个会话就整片重跑（真金白银的 Anlas）。
    // 换成摘要后条目只有几百字节，几千条也不过几百 KB，才撑得起「历史图全部留住」。
    //
    // 摘要只用于**相等比较**，不参与任何出图计算，因此哈希碰撞风险可以忽略。
    const IMAGE_FINGERPRINT_HASH_PREFIX = 'h1:';
    const hashImageCacheFingerprint = (fingerprint) => {
        // 先归一化再哈希：与 isCachedImageJobOutdated 的比较口径保持一致，
        // 这样「键顺序不同 / 带旧尺寸字段」的老指纹算出来的摘要也相同。
        const text = normalizeImageCacheFingerprint(fingerprint);
        let hash = 0x811c9dc5; // FNV-1a 32bit
        for (let index = 0; index < text.length; index += 1) {
            hash ^= text.charCodeAt(index);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return `${IMAGE_FINGERPRINT_HASH_PREFIX}${hash.toString(36)}`;
    };

    // 缓存条目跟**当前设置**相比，是不是「换过参数了」。
    //
    // 这个判定**不再**决定要不要重跑（第 53 条）：历史图是快照，改设置只影响之后新生成的图
    // 与手动 ↻。起因是「更换生图预设/方式后进入旧会话，历史图全部重跑」——官方 API 一张图
    // 就是一次实打实的消耗，进会话不该付这笔钱。现在它的唯一用途是给卡片打一个
    // 「这张是按旧参数出的」提示（↻ 按钮高亮 + 文案），想按新参数重出由用户自己点 ↻。
    // 没记指纹的老条目（升级兼容）一律不算过期。
    const isCachedImageJobOutdated = (entry, fingerprint) => {
        // 没有条目 = 本来就没有图可显示，谈不上「按旧参数出的」。
        if (!entry) return false;
        if (!entry.imageFingerprint) return false;
        const stored = String(entry.imageFingerprint);
        // 新条目存的是摘要；老条目（升级前）存的是整份指纹 JSON，两条路都要能比。
        if (stored.startsWith(IMAGE_FINGERPRINT_HASH_PREFIX)) {
            return stored !== hashImageCacheFingerprint(fingerprint);
        }
        return normalizeImageCacheFingerprint(stored)
            !== normalizeImageCacheFingerprint(fingerprint);
    };

    // ===== 生图缓存的持久化策略（第 79 条） =====
    //
    // 规则很简单：**能显示的历史图一条都不许悄悄丢**。
    // 曾经这里是 `slice(-100)`——只留最近生成的 100 条。用户实测：对话里有 677 个图 tag，
    // 缓存里只剩 100 条，于是切到早先的角色卡（或任何一次刷新 / 同步拉取之后）那一片图
    // 全部重新生成。官方 API 一张图就是一次消耗，这是实打实的钱。
    //
    // 现在的取舍：条目本体只有几百字节（指纹已改存摘要），几千条也就几百 KB，
    // 因此上限给得很宽松；真正触顶时按「最近用过」淘汰（lastUsedAt，命中缓存时会刷新），
    // 让久未露面的图先走。大块 base64 的老条目（还没归档、本机独有）排在最后保命，
    // 只有连它们都放不下时才会被丢。
    const IMAGE_CACHE_LIMITS = Object.freeze({
        // 条数上限：按每条 ~300B 估，2 万条约 5~6MB。
        // 这个值给得宽是有意的：条目多到两万条说明用户攒了大量历史图，
        // 那正是「一条都不该丢」的场景（用户明确要求按 2 万条设）。
        maxEntries: 20000,
        // 序列化后的字节上限（含 base64 老条目）：给同步快照留足余量，别把 413 顶回来。
        maxBytes: 12 * 1024 * 1024
    });

    /**
     * 从完整缓存里挑出「该落盘/该进快照」的那部分。
     * @param {Array<[string, object]>|Record<string, object>} entries Map 的 entries() 或普通对象
     * @returns {{ entries: Array<[string, object]>, dropped: number, bytes: number }}
     */
    const selectImageCacheEntriesForPersist = (entries, limits = {}) => {
        const { maxEntries, maxBytes } = { ...IMAGE_CACHE_LIMITS, ...limits };
        const source = Array.isArray(entries)
            ? entries
            : Object.entries(entries && typeof entries === 'object' ? entries : {});
        const list = source
            .filter(([, entry]) => entry && typeof entry === 'object')
            .map(([tag, entry], index) => {
                let size = 0;
                try { size = JSON.stringify(entry).length; } catch { size = 0; }
                return {
                    tag,
                    entry,
                    index,
                    size,
                    used: Number(entry.lastUsedAt) || 0,
                    // 还没归档的 base64 条目既大又只在本机有效：要丢的时候最后才轮到它们。
                    bulky: typeof entry.imageUrl === 'string' && entry.imageUrl.startsWith('data:')
                };
            });

        // 排序即优先级：最近用过的在前；都没用过时，先丢 base64（大块）。
        const ranked = [...list].sort((a, b) => {
            if (a.used !== b.used) return b.used - a.used;
            if (a.bulky !== b.bulky) return a.bulky ? 1 : -1;
            return a.index - b.index;
        });

        const kept = [];
        let bytes = 0;
        for (const item of ranked) {
            if (kept.length >= maxEntries) break;
            // 至少留一条：否则极端小的 maxBytes 会把缓存清空（与备份轮换同一原则）。
            if (kept.length > 0 && bytes + item.size > maxBytes) break;
            kept.push(item);
            bytes += item.size;
        }
        // 落盘顺序回到原来的插入顺序，避免每次保存都把整份对象顺序洗一遍。
        kept.sort((a, b) => a.index - b.index);
        return { entries: kept.map(item => [item.tag, item.entry]), dropped: ranked.length - kept.length, bytes };
    };


    // 只覆盖 profile 里真正带了的字段，缺字段保持原值（老预设向前兼容）。
    const applyImageProfile = (settings, profile) => {
        if (!settings || !profile || typeof profile !== 'object') return false;
        let applied = false;
        IMAGE_PROFILE_FIELDS.forEach(field => {
            if (profile[field] === undefined || !usesImageProfileField(settings, field)) return;
            settings[field] = field === 'imageModel' ? normalizeNaiGatewayModel(profile[field]) : profile[field];
            applied = true;
        });
        return applied;
    };

    // ===== 内置生图预设：不可删除 =====
    //
    // 启动时自动补的那几个示例预设（本站 /sd 反代、直连 7860、本机 ComfyUI 8188）
    // 是「新用户第一眼能直接用的配置」。以前它们与用户自己存的预设完全同权，
    // 手滑删掉后只能靠改存档或重置才能回来，所以这里给它们打上 builtin 标记：
    //   - 按 id 认（老存档里没有 builtin 字段，靠 id 兜底识别，升级后立刻生效）；
    //   - 只有这些内置项不可删，用户自己保存的一律可删。
    const BUILTIN_IMAGE_ENDPOINT_IDS = Object.freeze([
        'preset-forge-proxy',
        'preset-forge-direct',
        'preset-comfyui-local'
    ]);

    const isBuiltinImageEndpoint = (endpoint) => {
        if (!endpoint || typeof endpoint !== 'object') return false;
        if (endpoint.builtin === true) return true;
        // builtin === false 是显式「用户自己存的」，优先于 id 兜底。
        if (endpoint.builtin === false) return false;
        return BUILTIN_IMAGE_ENDPOINT_IDS.includes(String(endpoint.id || ''));
    };

    // 给老存档里的内置预设补 builtin 字段并落盘，让「不可删除」对既有用户也生效。
    const markBuiltinImageEndpoints = (endpoints) => {
        if (!Array.isArray(endpoints)) return false;
        let marked = false;
        endpoints.forEach(endpoint => {
            if (!endpoint || typeof endpoint !== 'object') return;
            if (Object.prototype.hasOwnProperty.call(endpoint, 'builtin')) return;
            if (!BUILTIN_IMAGE_ENDPOINT_IDS.includes(String(endpoint.id || ''))) return;
            endpoint.builtin = true;
            marked = true;
        });
        return marked;
    };

    // 生图预设名后面括注的方式标签（如「本机 ComfyUI (ComfyUI)」）。
    // 与「生图方式」下拉里的叫法保持一致：网关那套现在叫 Nai2API。
    // 官方 API 必须单独列一支：它和网关都以 'novelai' 开头（'novelai-official'），
    // 若只按「不是 comfyui / 不是 SD」兜底，官方预设会被错标成 Nai2API。
    const imageEndpointProviderTag = (provider) => {
        if (provider === 'comfyui') return 'ComfyUI';
        if (provider === 'stable-diffusion') return 'SD';
        if (provider === 'langbai') return 'LangbaiAPI';
        if (provider === 'novelai-official') return 'NovelAI';
        return 'Nai2API';
    };

    // 老存档的预设只有地址、没有出图参数：用当前这套补一份基线，
    // 让「每个预设各有一套参数」从升级当次就开始生效。
    const seedEndpointProfiles = (endpoints, settings) => {
        if (!Array.isArray(endpoints) || !endpoints.length) return false;
        const profile = captureImageProfile(settings);
        let seeded = false;
        endpoints.forEach(endpoint => {
            if (!endpoint || typeof endpoint !== 'object') return;
            if (endpoint.profile && typeof endpoint.profile === 'object') return;
            endpoint.profile = { ...profile };
            seeded = true;
        });
        return seeded;
    };

    // 缓存条目升级：归档成功后，把「图片本体」换成服务端地址。
    // 之前每台设备各自扛一份 base64 原图（SD 图 1–2MB/张，100 条就是上百 MB），
    // 换地址看别处的图还得重跑；换成短地址后，任何设备都直接取服务器上那一份。
    // 归档没给地址（服务不可用等）时原样返回，宁可继续留本地，也不让图片变成需要重新生成。
    const promoteImageJobToServer = (job, archive) => {
        if (!job || !archive) return job;
        const resolvedUrl = archive.url || archive.apiUrl;
        if (!resolvedUrl) return job;
        const next = { ...job, resolvedUrl };
        // SD 的整张图原本就存在 imageUrl 里（data URL），换成地址后本地不必再留着。
        if (typeof next.imageUrl === 'string' && next.imageUrl.startsWith('data:')) delete next.imageUrl;
        return next;
    };

    // 静态路径取不到图时（部署没配 nginx 的 /images/ 静态路径），退回同步服务的同源接口。
    // 入参是刚加载失败的那个地址；换不出更合适的地址就返回空串。
    const resolveArchivedImageFallbackUrl = (failedUrl, apiUrl) => {
        const match = String(failedUrl || '').match(/\/images\/([A-Za-z0-9._/-]+)$/);
        if (!match || !apiUrl) return '';
        return `${String(apiUrl).replace(/\/+$/, '')}/v1/images/${match[1]}`;
    };

    // 缓存里是否还留着「整张图」（base64）：用于把老条目按需补传到服务端。
    const isLocalBase64ImageJob = (job) => typeof job?.imageUrl === 'string' && job.imageUrl.startsWith('data:');

    // 缓存条目是否可以拿来直接回显。
    // 注意：归档后的 SD 条目只有 resolvedUrl（base64 已被替换掉），
    // 所以判断条件必须是「有地址」而不是「有 imageUrl」——否则重载后条目被丢掉，图会白白重生一次。
    const isRenderableImageJob = (job) => {
        if (!job || job.status !== 'done') return false;
        const hasResolved = typeof job.resolvedUrl === 'string' && job.resolvedUrl !== '';
        const hasInline = typeof job.imageUrl === 'string' && job.imageUrl !== '';
        return hasResolved || hasInline;
    };

    // 同步用的生图缓存整理：条目里只剩服务端短地址（几十字节）时可以随快照走，
    // 这样换设备也能直接看到旧图，不用各自重跑一遍；
    // 但升级前的老条目里是整张 base64（单张 1–2MB，100 张能顶到上百 MB，还撞过 128MB 的 413），
    // 这些一律只留本机、不进快照。
    const compactImageCacheForSync = (value) => {
        if (!value || typeof value !== 'object') return { entries: {}, dropped: 0 };
        const entries = {};
        let dropped = 0;
        for (const [tag, entry] of Object.entries(value)) {
            if (typeof entry?.imageUrl === 'string' && entry.imageUrl.startsWith('data:')) {
                dropped += 1;
                continue;
            }
            entries[tag] = entry;
        }
        return { entries, dropped };
    };

    // 两条 NAI 链路（RP Hub 网关 / 官方 API）共用的负面词取值：
    // 留空 = 用内置默认（网关历史值），这与 SD 面板「留空用内置默认」的语义一致。
    const resolveNaiNegativePrompt = value => {
        const text = String(value ?? '').trim();
        const ui = window.RPHubConfig?.uiOptions;
        return !text || text === ui?.naiLegacyGatewayNegative || text === ui?.naiLegacyCleanNegative
            ? String(ui?.naiDefaultNegative || '') : text;
    };

    const normalizeNaiGatewayModel = model => {
        const models = window.RPHubConfig.uiOptions.imageModels;
        return models.some(item => item.value === model) ? model : models[0].value;
    };

    // 网关接收带 | 的整行 tag。旧卡片若指定已移除的 Medium，重绘时使用当前网关模型。
    const buildNaiGatewayJobParams = (searchParams, backendTag, activeModel) => {
        const params = Object.fromEntries(searchParams.entries());
        if (window.RPHubBuiltinContent.isNaiMedium(params.model)) params.model = normalizeNaiGatewayModel(activeModel);
        const dims = sizeTable()[params.size];
        if (dims?.width) {
            Object.assign(params, dims);
            params.size = dims.width === dims.height ? '方图' : dims.width > dims.height ? '横图' : '竖图';
        }
        return { ...params, tag: normalizePromptText(backendTag) };
    };

    // ===== Nai2API (RP HUB 网关) 出图参数写回生图 URL =====
    //
    // 正则 replacement 里嵌的就是生图 URL（`data-image-request`）。网关按 query 取参数，
    // 所以改了步数/采样器/负面词必须把 URL 重写一遍——老存档里那条硬编码的 steps=40
    // 与旧负面词，就是靠这里被换成当前设置值的。纯字符串处理，便于直接回归测试。
    const applyNaiGatewayUrlParams = (replacement, params = {}) => {
        const text = String(replacement || '');
        if (!text.includes('generate?tag=')) return text; // 非网关链路（官方/SD/ComfyUI）不动
        const negative = encodeURIComponent(String(params.negative ?? ''));
        // 注意用 [^&"]* 而不是 [^&]*：URL 嵌在 HTML 属性 data-image-request="…" 里，
        // 最后一个参数后面紧跟的是 `"`，用 [^&]* 会把 `">` 一起吃掉、把卡片结构搞坏。
        let next = text
            .replace(/steps=[^&"]*/, 'steps=' + String(params.steps ?? ''))
            .replace(/scale=[^&"]*/, 'scale=' + String(params.scale ?? ''))
            .replace(/cfg=[^&"]*/, 'cfg=' + String(params.cfg ?? ''))
            .replace(/sampler=[^&"]*/, 'sampler=' + String(params.sampler ?? ''))
            .replace(/noise_schedule=[^&"]*/, 'noise_schedule=' + String(params.noiseSchedule ?? ''));
        // negative 一定在 nocache 之前（URL 模板就是这么拼的），非贪婪匹配到 &nocache= 为止。
        next = next.replace(/negative=[\s\S]*?&nocache=/, 'negative=' + negative + '&nocache=');
        return next;
    };

    // ===== 生图 Tag 写进 replacement 前的 URL 编码 =====
    //
    // 起因：NovelAI 官方互动语法允许 tag 里出现 `#`（如 `source#trampling`），而四条生图
    // URL 模板都是 `...?tag=$1&token=...` 这种**裸拼接**。浏览器解析 data-image-request 时
    // 会把 `#` 之后全部当成 fragment：tag 被截断在 `source`，后面的 token/model/size/nocache
    // 一起丢失。更致命的是卡片 URL 里的 tag 与 markLiveImageTagsByText 用原始正文匹配出的
    // 完整 tag 对不上，缓存与 liveImage 双双失配，那张图**一个请求都不会发**、永远显示占位框。
    //
    // 所以这里只做一件事：把捕获到的原始 tag 编码后填回 $1。URLSearchParams.get('tag')
    // 会自动解码 %23 回 `#`，因此解码后的 tag 与修复前逐字符一致 —— 生图缓存 key 不变，
    // 历史图不会失效（见 docs/REFACTOR-06 的硬约定）。
    //
    // 顺带解决属性安全：encodeURIComponent 会编码 `"` 与 `&`（前者会拼断 data-image-request="…"
    // 属性、后者会截断 query），而保留的 `'` `(` `)` `!` `*` `~` `-` `_` `.` 对 HTML 属性无害。
    // 结果里不含 `$`，因此可以安全地当作 String.replace 的替换串使用。
    const encodeImageTagInReplacement = (replacement, tag) => String(replacement || '')
        .replace(/\$1/g, encodeURIComponent(String(tag ?? '')));

    // ===== ComfyUI：API 格式工作流的解析、参数绑定与输出收集 =====
    //
    // ComfyUI 与 NAI/SD 的根本差异：它不认识「提示词」「步数」这些概念，只认识一张节点图。
    // 因此这里做的是「在用户自己的工作流里找到该改哪个节点的哪个输入」，而不是拼一份固定请求体。
    // 全部是纯函数（不碰 Vue/DOM/网络），便于 tools/test-image-pipeline.mjs 直接覆盖。

    // ComfyUI 的节点引用必须写成 [字符串节点id, 槽位]。
    // 部分工作流里 id 是数字（如 {"3": {...}} 被 JSON.stringify 后仍是字符串键，
    // 但手工粘贴的 JSON 可能写成 [3, 0]），这里统一转成字符串，避免服务端 KeyError。
    const normalizeComfyNodeRef = (ref) => {
        if (!Array.isArray(ref) || ref.length < 2) return null;
        const nodeId = ref[0];
        const slot = Number(ref[1]);
        if (nodeId === undefined || nodeId === null || !Number.isFinite(slot)) return null;
        return [String(nodeId), slot];
    };

    // 判断一个值是不是「节点引用」（形如 ["3", 0]），而不是普通标量。
    const isComfyNodeLink = (value) => Array.isArray(value)
        && value.length >= 2
        && (typeof value[0] === 'string' || typeof value[0] === 'number')
        && typeof value[1] === 'number';

    // 解析并校验一份 API 格式工作流。
    // 返回 { ok, prompt, nodes, error }；只有 ok 时才拿去提交，避免把坏 JSON 发到服务端才报错。
    const parseComfyWorkflow = (text) => {
        const raw = typeof text === 'string' ? text.trim() : text;
        if (!raw || (typeof raw === 'string' && !raw.length)) {
            return { ok: false, prompt: null, nodes: [], error: '工作流为空' };
        }
        let parsed = raw;
        if (typeof raw === 'string') {
            try {
                parsed = JSON.parse(raw);
            } catch (error) {
                return { ok: false, prompt: null, nodes: [], error: `JSON 解析失败：${error.message}` };
            }
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, prompt: null, nodes: [], error: '工作流必须是「节点id → 节点」的对象' };
        }
        // 容错：用户可能把 UI 图格式（含 nodes/links 数组）粘进来。
        // 这种格式不能直接运行，明确说清楚，而不是发出去让服务端报 key 错误。
        if (Array.isArray(parsed.nodes) && !parsed.class_type) {
            return {
                ok: false,
                prompt: null,
                nodes: [],
                error: '这看起来是 ComfyUI 的界面图格式（UI graph），请用「保存（API Format）」导出的 JSON'
            };
        }
        const nodes = [];
        for (const [nodeId, node] of Object.entries(parsed)) {
            if (!node || typeof node !== 'object') continue;
            if (!node.class_type) {
                // 顶层出现非节点键（如误把 _meta 放在最外层）时服务端会整份拒绝
                //（execution.py 的 validate_prompt 逐个顶层键要求 class_type），
                // 因此这里也说清楚是哪个键，而不是笼统报「缺少 class_type」。
                return {
                    ok: false,
                    prompt: null,
                    nodes: [],
                    error: `顶层键 ${nodeId} 不是节点（缺少 class_type）。注意 _meta 之类的元信息要放在节点内部，不能放在最外层`
                };
            }
            nodes.push({ id: String(nodeId), classType: String(node.class_type), inputs: node.inputs || {} });
        }
        if (!nodes.length) {
            return { ok: false, prompt: null, nodes: [], error: '工作流里没有可用节点' };
        }
        return { ok: true, prompt: parsed, nodes, error: '' };
    };

    // 从一个节点的 inputs 里挑出「可以被参数控制」的输入名（标量，不是节点连线）。
    // 节点连线（["3",0]）由工作流结构决定，不能当参数改。
    const scalarComfyInputs = (node) => Object.entries(node?.inputs || {})
        .filter(([, value]) => !isComfyNodeLink(value))
        .map(([name]) => name);

    // 各角色对应的「候选类名 → 候选输入名」，按优先级排列。
    // 探测是通用规则，不针对某个具体工作流；探测不到时用户可在设置页手改。
    //
    // textLike=true 的角色，其输入名在不同节点上写法不一（text / prompt / text_g…），
    // 因此找不到候选名时可以退而用第一个标量输入；
    // 其余角色的输入名是明确的（cfg 就是 cfg），**找不到就必须跳过**——
    // 否则会退化成「绑到第一个标量输入」，把 cfg 写进 steps 之类的字段，静默改坏生成参数。
    const COMFY_ROLE_RULES = Object.freeze({
        prompt: {
            classes: ['CLIPTextEncode', 'BNK_CLIPTextEncodeAdvanced', 'CLIPTextEncodeSDXL', 'TextEncodeQwenImageEdit', 'PromptExpansion'],
            inputs: ['text', 'prompt', 'positive', 'text_g', 'text_l'],
            textLike: true
        },
        negativePrompt: {
            classes: ['CLIPTextEncode', 'BNK_CLIPTextEncodeAdvanced', 'CLIPTextEncodeSDXL'],
            inputs: ['text', 'prompt'],
            textLike: true
        },
        width: { classes: ['EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyLatentImagePresets'], inputs: ['width'] },
        height: { classes: ['EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyLatentImagePresets'], inputs: ['height'] },
        batchSize: { classes: ['EmptyLatentImage', 'EmptySD3LatentImage'], inputs: ['batch_size'] },
        steps: { classes: ['KSampler', 'KSamplerAdvanced', 'SamplerCustom', 'KSamplerSelect'], inputs: ['steps', 'noise_seed_steps'] },
        cfg: { classes: ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'], inputs: ['cfg', 'cfg_scale'] },
        sampler: { classes: ['KSampler', 'KSamplerAdvanced', 'KSamplerSelect'], inputs: ['sampler_name', 'sampler'] },
        scheduler: { classes: ['KSampler', 'KSamplerAdvanced'], inputs: ['scheduler'] },
        seed: { classes: ['KSampler', 'KSamplerAdvanced', 'RandomNoise'], inputs: ['seed', 'noise_seed'] },
        denoise: { classes: ['KSampler', 'KSamplerAdvanced'], inputs: ['denoise'] },
        checkpoint: { classes: ['CheckpointLoaderSimple', 'CheckpointLoader', 'UNETLoader'], inputs: ['ckpt_name', 'unet_name'] },
        vae: { classes: ['VAELoader'], inputs: ['vae_name'] },
        filenamePrefix: { classes: ['SaveImage', 'SaveAnimatedWEBP'], inputs: ['filename_prefix'] }
    });

    // 找出工作流里「最终会落盘」的输出节点。
    // 输出节点 = 类名以 Save/Preview 开头，或是自定义节点里带 images/video/audio 输入且无输出的终端节点。
    const COMFY_OUTPUT_CLASS_RE = /^(Save|Preview)/;
    const comfyOutputNodes = (nodes) => nodes.filter(node => {
        const inputs = node?.inputs || {};
        const isNamedOutput = COMFY_OUTPUT_CLASS_RE.test(node?.classType || '');
        // SwarmUI/VHS 等自定义节点：类名不叫 Save，但吃 IMAGE/VIDEO/AUDIO 且没有下游输出。
        const hasMediaInput = ['images', 'image', 'video', 'audio', 'filename_prefix', 'frames']
            .some(name => name in inputs);
        return isNamedOutput || hasMediaInput;
    });

    // 自动探测参数绑定：为每个角色找一组 { nodeId, input }。
    //
    // 关键细节：CLIPTextEncode 有很多个（正/负提示词各一个），不能都绑到同一个。
    // 正向取「连到采样器 positive 槽」的那个，负向取「连到 negative 槽」的那个；
    // 找不到连线关系时退化为「第一个 / 第二个」并靠用户手工纠正。
    const detectComfyBindings = (nodes) => {
        const list = Array.isArray(nodes) ? nodes : [];
        const byId = new Map(list.map(node => [node.id, node]));
        const bindings = {};

        // 顺着 KSampler 的 positive/negative 输入回溯到文本节点。
        const findTextNodeVia = (slotName) => {
            for (const node of list) {
                if (!/^KSampler/.test(node.classType || '')) continue;
                const ref = normalizeComfyNodeRef(node.inputs?.[slotName]);
                if (!ref) continue;
                const upstream = byId.get(ref[0]);
                if (upstream && /CLIPTextEncode|TextEncode|Prompt/.test(upstream.classType || '')) return upstream.id;
            }
            return '';
        };
        const positiveId = findTextNodeVia('positive');
        const negativeId = findTextNodeVia('negative');

        // 其余文本节点（排除已认领的正/负向）作为负向的兜底候选。
        const textNodeIds = list
            .filter(node => /CLIPTextEncode|TextEncode/.test(node.classType || ''))
            .map(node => node.id);

        // 记录正向最终落在哪个节点：负向必须避开它，否则正负提示词会被写进同一个输入。
        // 依赖 COMFY_ROLE_RULES 的定义顺序（prompt 在 negativePrompt 之前）。
        let chosenPromptNodeId = '';

        for (const [role, rule] of Object.entries(COMFY_ROLE_RULES)) {
            const candidates = list.filter(node => rule.classes.some(name => name === node.classType));
            if (!candidates.length) continue;

            let chosen = candidates[0];
            if (role === 'prompt') {
                if (positiveId) chosen = byId.get(positiveId) || chosen;
                chosenPromptNodeId = chosen.id;
            } else if (role === 'negativePrompt') {
                // 明确排除「已认领为正向」的那一个，否则正负会被绑成同一个节点。
                const others = candidates.filter(node => node.id !== chosenPromptNodeId);
                if (negativeId && byId.get(negativeId) && byId.get(negativeId).id !== chosenPromptNodeId) {
                    chosen = byId.get(negativeId);
                } else if (others.length) {
                    chosen = others[0];
                } else if (textNodeIds.length > 1) {
                    chosen = byId.get(textNodeIds[1]) || chosen;
                }
                // 只剩一个文本节点时宁可不绑，也不要把正负写成同一个输入。
                if (chosen.id === chosenPromptNodeId) continue;
            }

            const inputs = scalarComfyInputs(chosen);
            // 先按候选名精确匹配；文本类角色才允许退回第一个标量输入。
            // 其余角色退回第一个输入会把 cfg 写成 steps（静默改坏参数），因此宁可不绑。
            let input = rule.inputs.find(name => inputs.includes(name));
            if (!input && rule.textLike) input = inputs[0];
            if (!input) continue;
            bindings[role] = { nodeId: chosen.id, input };
        }
        return bindings;
    };

    // 把绑定表整理成「只有真正可用的条目」：节点存在、输入名非空、角色合法。
    // 绑定存在 settings 里可能因为用户换了工作流而失效，应用前必须过滤。
    const normalizeComfyBindings = (bindings, nodes) => {
        const list = Array.isArray(nodes) ? nodes : [];
        const byId = new Map(list.map(node => [node.id, node]));
        const validRoles = new Set(Object.keys(COMFY_ROLE_RULES));
        const out = {};
        for (const [role, binding] of Object.entries(bindings || {})) {
            if (!validRoles.has(role)) continue;
            const nodeId = String(binding?.nodeId ?? '');
            const input = String(binding?.input ?? '');
            if (!nodeId || !input) continue;
            const node = byId.get(nodeId);
            if (!node) continue;
            out[role] = { nodeId, input };
        }
        return out;
    };

    // 把参数值写进工作流的一份深拷贝；返回 { prompt, applied, skipped }。
    // skipped 记录「想写但写不进去」的项（节点/输入不存在），由调用方决定是否提示用户，
    // 绝不静默改坏用户的图。
    const applyComfyParamValues = (workflow, bindings, values) => {
        const copy = JSON.parse(JSON.stringify(workflow || {}));
        const applied = [];
        const skipped = [];
        for (const [role, rawValue] of Object.entries(values || {})) {
            const binding = bindings?.[role];
            if (!binding) continue;
            if (rawValue === undefined || rawValue === null || rawValue === '') continue;
            const node = copy[binding.nodeId];
            if (!node || typeof node !== 'object') {
                skipped.push({ role, reason: `节点 ${binding.nodeId} 不存在` });
                continue;
            }
            if (!node.inputs || typeof node.inputs !== 'object') node.inputs = {};
            // 连线不能当参数覆盖，否则会把图结构改坏。
            if (isComfyNodeLink(node.inputs[binding.input])) {
                skipped.push({ role, reason: `${binding.nodeId}.${binding.input} 是节点连线` });
                continue;
            }
            node.inputs[binding.input] = rawValue;
            applied.push({ role, nodeId: binding.nodeId, input: binding.input, value: rawValue });
        }
        return { prompt: copy, applied, skipped };
    };

    // 从 /history/{prompt_id} 的结果里收集输出文件。
    // 结构：{ outputs: { "9": { images: [{filename, subfolder, type}] } } }
    // 视频类节点（VHS_VideoCombine）用 gifs/videos，音频用 audio，统一成同一种形状。
    const collectComfyOutputs = (historyEntry) => {
        const outputs = historyEntry?.outputs;
        if (!outputs || typeof outputs !== 'object') return [];
        const files = [];
        for (const [nodeId, output] of Object.entries(outputs)) {
            if (!output || typeof output !== 'object') continue;
            for (const key of ['images', 'gifs', 'videos', 'audio', 'files']) {
                const items = output[key];
                if (!Array.isArray(items)) continue;
                for (const item of items) {
                    if (!item || typeof item !== 'object' || !item.filename) continue;
                    files.push({
                        nodeId: String(nodeId),
                        kind: key,
                        filename: String(item.filename),
                        subfolder: String(item.subfolder || ''),
                        type: String(item.type || 'output'),
                        // 前端渲染 / 归档都需要一个可直接 GET 的地址。
                        url: buildComfyViewUrl(item)
                    });
                }
            }
        }
        return files;
    };

    // /view 的查询串：filename + subfolder + type，三者缺一不可（ComfyUI 用它们定位文件）。
    const buildComfyViewUrl = (file, baseUrl = '') => {
        const params = new URLSearchParams();
        params.set('filename', String(file?.filename || ''));
        if (file?.subfolder) params.set('subfolder', String(file.subfolder));
        params.set('type', String(file?.type || 'output'));
        const query = `/view?${params.toString()}`;
        return baseUrl ? `${String(baseUrl).replace(/\/+$/, '')}${query}` : query;
    };

    // 从 WS 的 progress_state 事件里算出「整体百分比」。
    //
    // ComfyUI 的进度是按节点报的（每个节点有自己的 value/max），没有全局百分比。
    // 这里用「已完成的采样步数 / 总步数」估算，只覆盖 value/max 有效且 max>0 的节点；
    // 拿不到任何有效进度时返回 null，调用方退回不确定态（转圈 + 文案），不假装有进度。
    const computeComfyProgress = (event) => {
        const nodes = event?.nodes;
        if (!nodes || typeof nodes !== 'object') return null;
        const entries = Object.values(nodes).filter(node => node && Number(node.max) > 0);
        if (!entries.length) return null;
        const finished = entries.filter(node => node.state === 'finished').length;
        // 未完成的节点按 value/max 折算，完成的直接算满。
        const partial = entries.reduce((sum, node) => {
            if (node.state === 'finished') return sum + 1;
            const ratio = Number(node.value) / Number(node.max);
            return sum + (Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0);
        }, 0);
        const percent = Math.round((Math.max(finished, partial) / entries.length) * 100);
        return Math.max(0, Math.min(100, percent));
    };

    // 从 progress_state 里挑出「当前正在跑」的节点，用于文案（如「采样中」）。
    const describeComfyProgress = (event) => {
        const percent = computeComfyProgress(event);
        if (percent === null) return '生成中';
        if (percent >= 100) return '生成中 100%';
        return `生成中 ${percent}%`;
    };

    // 工作流里是否有 KSampler 之类会真正出图的节点：
    // 没有的话多半是用户粘错了 JSON，提前给出可读的提示。
    const comfyWorkflowHasSampler = (nodes) => (Array.isArray(nodes) ? nodes : [])
        .some(node => /Sampler|SamplerCustom|RandomNoise|KSampler/.test(node?.classType || ''));

    // 汇总工作流里的可用下拉选项：从 object_info 里取该节点输入声明的 COMBO 列表。
    // 用于设置页给「底模 / VAE / 采样器」这类参数提供下拉，而不是让用户背文件名。
    const pickComfyComboOptions = (objectInfo, classType, inputName) => {
        const spec = objectInfo?.[classType]?.input;
        if (!spec) return [];
        for (const group of ['required', 'optional']) {
            const entry = spec[group]?.[inputName];
            if (!Array.isArray(entry)) continue;
            const first = entry[0];
            if (Array.isArray(first)) return first.map(item => ({ value: String(item), label: String(item) }));
        }
        return [];
    };

    // ===== ComfyUI 工作流库：保存多个工作流并按名字切换 =====
    //
    // 与生图预设（savedImageEndpoints）的关系：
    //   生图预设 = 「连哪个服务」+ 一套出图参数（其中包含 comfyWorkflow）
    //   工作流库 = 「这个服务上可以跑哪几张图」，是给 ComfyUI 用的、可复用的资产
    // 因此工作流库存的是「名字 + JSON + 绑定」，切工作流即把 JSON/绑定写进当前生图参数。

    const COMFY_LIBRARY_LIMIT = 50;

    // 给工作流起一个可读的默认名字：优先 JSON 里的 _meta.title（ComfyUI 导出会带），
    // 其次按节点构成猜测（文生图 / 图生图 / 视频…），最后退回序号。
    const suggestComfyWorkflowName = (nodes, fallbackIndex = 0) => {
        const list = Array.isArray(nodes) ? nodes : [];
        const classes = new Set(list.map(node => String(node?.classType || '')));
        const has = (re) => [...classes].some(name => re.test(name));
        if (has(/SaveVideo|VideoCombine|SaveWEBM|SaveAnimated/)) return `视频工作流 ${fallbackIndex}`;
        if (has(/LoadImage|LoadImageMask|ImageBatch|LoadImageSet/)) return `图生图工作流 ${fallbackIndex}`;
        if (has(/KSampler|SamplerCustom/)) return `文生图工作流 ${fallbackIndex}`;
        if (has(/Upscale|ImageScale/)) return `放大工作流 ${fallbackIndex}`;
        return `工作流 ${fallbackIndex}`;
    };

    // 从 API 格式 JSON 里尽量读出一个天然的名字（ComfyUI 的导出会写 _meta.title）。
    const readComfyWorkflowTitle = (text) => {
        try {
            const parsed = typeof text === 'string' ? JSON.parse(text) : text;
            const title = parsed?._meta?.title || parsed?._meta?.name;
            return typeof title === 'string' ? title.trim() : '';
        } catch {
            return '';
        }
    };

    // 整理工作流库：丢掉坏条目、去重 id、夹住数量上限。
    // 存档里可能有用户手改坏的数据，这里一律当不可信输入处理。
    const normalizeComfyWorkflowLibrary = (library) => {
        const list = Array.isArray(library) ? library : [];
        const seen = new Set();
        const out = [];
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const workflow = String(item.workflow || '');
            if (!workflow.trim()) continue;
            let id = String(item.id || '').trim() || `comfy-wf-${out.length}-${Date.now()}`;
            while (seen.has(id)) id = `${id}-1`;
            seen.add(id);
            out.push({
                id,
                name: String(item.name || '').trim() || suggestComfyWorkflowName([], out.length + 1),
                workflow,
                bindings: (item.bindings && typeof item.bindings === 'object' && !Array.isArray(item.bindings))
                    ? item.bindings
                    : {},
                // 记住保存时刻的自动探测开关，恢复时一并还原，避免「换工作流后绑定语义变了」。
                autoDetect: item.autoDetect !== false,
                note: String(item.note || '')
            });
            if (out.length >= COMFY_LIBRARY_LIMIT) break;
        }
        return out;
    };

    // 保存/更新一条工作流。传 id 且命中则覆盖，否则新增。
    // 返回 { library, id, added }，由调用方决定提示文案。
    const upsertComfyWorkflow = (library, entry = {}) => {
        const list = normalizeComfyWorkflowLibrary(library);
        const workflow = String(entry.workflow || '');
        if (!workflow.trim()) return { library: list, id: '', added: false, error: '工作流为空' };
        const name = String(entry.name || '').trim() || suggestComfyWorkflowName([], list.length + 1);
        const targetId = String(entry.id || '').trim();
        const index = targetId ? list.findIndex(item => item.id === targetId) : -1;
        const record = {
            id: index !== -1 ? list[index].id : `comfy-wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            name,
            workflow,
            bindings: (entry.bindings && typeof entry.bindings === 'object') ? entry.bindings : {},
            autoDetect: entry.autoDetect !== false,
            note: String(entry.note || '')
        };
        if (index !== -1) list[index] = record;
        else list.push(record);
        return { library: list.slice(0, COMFY_LIBRARY_LIMIT), id: record.id, added: index === -1 };
    };

    const removeComfyWorkflow = (library, id) => normalizeComfyWorkflowLibrary(library)
        .filter(item => item.id !== String(id || ''));

    const findComfyWorkflow = (library, id) => normalizeComfyWorkflowLibrary(library)
        .find(item => item.id === String(id || '')) || null;

    // ===== NovelAI 官方 API（image.novelai.net）=====
    //
    // 与「Nai2API (RP HUB 网关)」的区别（那套是作者自己的套壳，走 /api/jobs 异步任务）：
    //   - 端点  POST https://image.novelai.net/ai/generate-image
    //   - 鉴权  Authorization: Bearer <pst 开头的 access token>（不是 query token）
    //   - 请求体 { input, model, action, parameters }，参数全在 parameters 里
    //   - 响应  直接回一个 ZIP（内含 PNG），不是任务 id + 轮询
    // 以上均以官方文档与官方 Python 库（novelai_api）的实现为准。

    // 官方要求宽高必须为 64 的倍数。
    const normalizeNaiOfficialDimension = (value, fallback) => {
        const limits = (window.RPHubConfig?.uiOptions?.novaiOfficialSizeLimits)
            || (window.RPHubConfig?.uiOptions?.novelaiOfficialSizeLimits)
            || { min: 64, max: 2048, step: 64 };
        const number = Math.round(Number(value));
        if (!Number.isFinite(number) || number <= 0) return fallback;
        return Math.max(limits.min, Math.min(limits.max, Math.round(number / limits.step) * limits.step));
    };

    // Langbai 小图按模型收固定点数。界面与发包共用这套限制，旧预设也不能绕过。
    const LANGBAI_MAX_STEPS = 28;
    const LANGBAI_SIZE_LIMITS = Object.freeze({ min: 64, max: 2048, step: 64 });
    const LANGBAI_RESOLUTIONS = window.RPHubConfig.uiOptions.naiSmallSizes;
    const fitLangbaiSize = (width, height) => {
        const scale = Math.min(1, Math.sqrt(1048576 / (width * height)));
        const fit = n => Math.max(64, Math.floor(n * scale / 64) * 64);
        return { width: fit(width), height: fit(height) };
    };
    // 来自 /api/public/models 的小图参考价，实际报价优先使用 request-price。
    const LANGBAI_BASE_POINTS = Object.freeze({
        'nai-diffusion-4-5-full': 10, 'nai-diffusion-4-5-curated': 10,
        'nai-diffusion-5-full': 35, 'nai-diffusion-5-curated': 35, 'nai-diffusion-5-full-medium': 20
    });
    const normalizeLangbaiSteps = value => {
        if (value == null || value === '' || !Number.isFinite(Number(value))) return LANGBAI_MAX_STEPS;
        return Math.min(LANGBAI_MAX_STEPS, Math.max(1, Math.round(Number(value))));
    };
    const normalizeLangbaiDimension = (value, fallback) =>
        Math.min(LANGBAI_SIZE_LIMITS.max, normalizeNaiOfficialDimension(value, fallback));

    const readPoints = value => {
        if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
        const n = Number(value);
        return Number.isFinite(n) && n >= 0 ? n : null;
    };
    // /user/data 及 /user/subscription 的兼容字段单位均为站内点数。未知值不能当作零余额。
    const resolveLangbaiBalance = payload => {
        const data = payload?.data ?? payload;
        const sub = data?.subscription ?? data;
        for (const source of [data, sub, data?.wallet, data?.balance, data?.user]) {
            for (const key of ['balancePoints', 'pointsBalance', 'points', 'balance', 'credits', 'anlas']) {
                const points = readPoints(source?.[key]);
                if (points !== null) return points;
            }
        }
        const steps = sub?.trainingStepsLeft;
        const fixed = readPoints(steps?.fixedTrainingStepsLeft);
        const purchased = readPoints(steps?.purchasedTrainingSteps);
        return fixed === null && purchased === null ? null : (fixed ?? 0) + (purchased ?? 0);
    };

    // 只允许固定域名和只读端点。询价不提交聊天内容、画师串或用户的负面词。
    const fetchLangbaiInfo = async ({ token, settings, signal, fetchImpl = fetch }) => {
        if (!token?.startsWith('lb_nai_')) throw new Error('请先填写 lb_nai_ 开头的密钥');
        const request = async (path, body) => {
            const headers = { Authorization: 'Bearer ' + token };
            if (body) headers['Content-Type'] = 'application/json';
            const response = await fetchImpl(window.RPHubConfig.uiOptions.langbaiBaseUrl + path, {
                method: body ? 'POST' : 'GET', headers, signal, cache: 'no-store', redirect: 'error',
                body: body ? JSON.stringify(body) : undefined
            });
            if ([401, 403].includes(response.status)) throw new Error('密钥无效或已过期');
            if (!response.ok) throw new Error('查询失败（HTTP ' + response.status + '）');
            return response.json();
        };
        if (settings) {
            const body = buildNaiOfficialPayload({ settings, prompt: 'landscape' });
            const result = await request('/ai/generate-image/request-price', body);
            const price = readPoints(result?.price ?? result?.data?.price ?? result?.points ?? result);
            if (price === null) throw new Error('未识别报价，请查看 Langbai 价目表');
            return price;
        }
        const balance = resolveLangbaiBalance(await request('/user/data'))
            ?? resolveLangbaiBalance(await request('/user/subscription'));
        if (balance === null) throw new Error('未识别余额字段，请到 Langbai 钱包核对');
        return balance;
    };

    const resolveNativeNaiModel = settings => String(
        (settings.imageProvider === 'langbai' ? settings.langbaiModel : settings.naiOfficialModel)
        || 'nai-diffusion-5-full'
    );
    const resolveNativeNaiSteps = settings => window.RPHubBuiltinContent.isNaiMedium(resolveNativeNaiModel(settings))
        ? 14 : settings.imageProvider === 'langbai' ? normalizeLangbaiSteps(settings.langbaiSteps)
        : Math.max(1, Math.min(50, Math.round(Number(settings.naiOfficialSteps) || 28)));

    // 本次生成是否落在「Opus 免费额度」内（不扣 Anlas）。
    //
    // 规则直接来自官方库 ImagePreset.calculate_cost：
    //   opus_discount = is_opus and steps <= 28 and 像素 <= 1024*1024
    // 注意两点：
    //   1. V5 同样适用这条判定（官方 FAQ：V5 在 normal resolution 且 ≤28 步时不消耗 Anlas）。
    //   2. 免费与否跟「模型版本」无关，只跟步数与像素量有关。
    const isNaiOfficialFreeTier = (settings = {}) => {
        const uiOptions = window.RPHubConfig?.uiOptions || {};
        const maxSteps = Number(uiOptions.novelaiOfficialFreeSteps) || 28;
        const maxPixels = Number(uiOptions.novelaiOfficialFreePixels) || 1024 * 1024;
        const steps = resolveNativeNaiSteps(settings);
        const { width, height } = resolveNaiOfficialSize(settings);
        return steps <= maxSteps && width * height <= maxPixels;
    };

    // 官方出图尺寸：预设档位优先，其次自定义宽高，最后兜底竖图。
    const resolveNaiOfficialSize = (settings = {}) => {
        const uiOptions = window.RPHubConfig?.uiOptions || {};
        if (settings.imageProvider === 'langbai') {
            const preset = LANGBAI_RESOLUTIONS.find(item => item.value === settings.langbaiResolution)
                || LANGBAI_RESOLUTIONS[0];
            return settings.langbaiCustomSizeEnabled === true ? fitLangbaiSize(
                normalizeLangbaiDimension(settings.langbaiCustomWidth, preset.width),
                normalizeLangbaiDimension(settings.langbaiCustomHeight, preset.height)
            ) : { width: preset.width, height: preset.height };
        }
        const presets = uiOptions.novelaiOfficialResolutions || [];
        const fallback = presets[0] || { width: 832, height: 1216 };
        if (settings.naiOfficialCustomSizeEnabled) {
            return {
                width: normalizeNaiOfficialDimension(settings.naiOfficialCustomWidth, fallback.width),
                height: normalizeNaiOfficialDimension(settings.naiOfficialCustomHeight, fallback.height)
            };
        }
        const preset = presets.find(item => item.value === settings.naiOfficialResolution);
        const size = preset || fallback;
        return { width: size.width, height: size.height };
    };

    // 「超出免费额度」的说明文案；在免费额度内返回空串。
    // 用于设置页给出明确提示，而不是等用户被扣了 Anlas 才发现。
    const describeNaiOfficialFreeStatus = (settings = {}) => {
        const uiOptions = window.RPHubConfig?.uiOptions || {};
        const maxSteps = Number(uiOptions.novelaiOfficialFreeSteps) || 28;
        const maxPixels = Number(uiOptions.novelaiOfficialFreePixels) || 1024 * 1024;
        const steps = resolveNativeNaiSteps(settings);
        const { width, height } = resolveNaiOfficialSize(settings);
        const pixels = width * height;
        const reasons = [];
        if (steps > maxSteps) reasons.push(`步数 ${steps} > ${maxSteps}`);
        if (pixels > maxPixels) reasons.push(`像素 ${(pixels / 1e6).toFixed(2)}MP > 1.00MP`);
        if (!reasons.length) return '';
        return `超出 Opus 免费额度（${reasons.join('，')}），本次会消耗 Anlas`;
    };

    // skip_cfg_above_sigma 的默认值。
    // 注意顺序：必须先判 4-5，再判 4——"nai-diffusion-4-5-full" 里含有 "nai-diffusion-4"，
    // 反过来判会把 4.5 错当成 4。
    const naiOfficialSkipCfgAboveSigma = (model) => {
        const id = String(model || '');
        if (id.includes('4-5')) return 58;
        if (id.startsWith('nai-diffusion-4')) return 19;
        return null;
    };

    // ===== 官方 UC 预设：数字档位 → 字符串 id =====
    //
    // 官方网页端发的是 ucPresetId（heavy / light / humanFocus / furryFocus / none），
    // 且各模型可用的档位不同（V4 Full 只有 heavy/light/none）。这里逐字对照官方前端实现：
    // 先按界面档位取目标 id，该模型没有就按官方偏好表往下降级（furry → heavy → light → none）。
    const NAI_OFFICIAL_UC_PRESET_ID_BY_VALUE = Object.freeze({
        0: 'heavy', 1: 'light', 2: 'humanFocus', 3: 'furryFocus', 4: 'none'
    });
    const NAI_OFFICIAL_UC_PRESET_CATEGORY = Object.freeze({
        heavy: 'heavy', light: 'light', humanFocus: 'human', furryFocus: 'furry', none: 'none'
    });
    const NAI_OFFICIAL_UC_FALLBACK = Object.freeze({
        none: ['none', 'light', 'heavy'],
        light: ['light', 'none', 'heavy'],
        heavy: ['heavy', 'light', 'none'],
        human: ['human', 'heavy', 'light', 'none'],
        furry: ['furry', 'heavy', 'light', 'none']
    });

    const naiOfficialUcPresetIds = (model) => {
        const id = String(model || '');
        if (id.startsWith('nai-diffusion-5')) return ['heavy', 'light', 'furryFocus', 'humanFocus', 'none'];
        if (id.startsWith('nai-diffusion-4-5-full')) return ['heavy', 'light', 'furryFocus', 'humanFocus', 'none'];
        if (id.startsWith('nai-diffusion-4-5-curated')) return ['heavy', 'light', 'humanFocus', 'none'];
        if (id.startsWith('nai-diffusion-4')) return ['heavy', 'light', 'none'];
        if (id === 'nai-diffusion-3') return ['heavy', 'light', 'humanFocus', 'none'];
        if (id.startsWith('nai-diffusion-furry')) return ['heavy', 'light', 'none'];
        return ['none'];
    };

    // 界面档位 → 字符串 id。缺省（undefined / null / 空）与非法值一律当「无」：
    // 官方这三个默认值与网关对齐后就该是「什么都不加」，只有用户显式选了才加。
    const resolveNaiOfficialUcPresetId = (model, requested) => {
        const available = naiOfficialUcPresetIds(model);
        const numeric = (requested === undefined || requested === null || requested === '') ? 4 : Number(requested);
        const wanted = NAI_OFFICIAL_UC_PRESET_ID_BY_VALUE[numeric] || 'none';
        if (available.includes(wanted)) return wanted;
        const order = NAI_OFFICIAL_UC_FALLBACK[NAI_OFFICIAL_UC_PRESET_CATEGORY[wanted]] || ['none'];
        for (const category of order) {
            const hit = available.find(id => NAI_OFFICIAL_UC_PRESET_CATEGORY[id] === category);
            if (hit) return hit;
        }
        return 'none';
    };

    // 构建官方 API 的请求体。
    // 返回 { input, model, action, parameters }，可直接 JSON.stringify 后 POST。
    // ===== 多角色提示词（V4 及以上）=====
    //
    // 官方文档（docs.novelai.net/en/image/multiplecharacters）：
    //   - 基础提示词（base）管场景/风格/人数；每个角色单独一段，只写这个角色本人；
    //   - 人数 tag（`2girls` / `1boy`…）**只能写在 base 里**，角色段里写不带数字的 `girl` / `boy` / `other`；
    //   - 顺序默认「从上到下、从左到右」，也能给每个角色指定位置；
    //   - **V4 / V4.5 的位置只支持 5×5 网格**，V5 重做过定位（可自由放）；
    //   - V4 最多 6 个角色、V5 最多 22 个；
    //   - 交互动作用 `source#hug` / `target#hug` / `mutual#hug` 标明主动/被动。
    //
    // 本站的写法（AI 写在 `image###…###` 里，用官方文档里的 `|` 分隔）：
    //   `2girls, indoors, night | @左上 girl, purple hair, pointing | @右下 girl, long hair, blush`
    //   —— 段内可选的位置前缀 `@位置` 只是给官方 API 的 `char_captions.centers` 用的，
    //   解析后会被**从文本里剥掉**（它对我们不是可读的提示词内容）。
    const NAI_CHAR_POSITIONS = Object.freeze({
        '左上': [0.1, 0.1], '上': [0.5, 0.1], '右上': [0.9, 0.1],
        '左': [0.1, 0.5], '中': [0.5, 0.5], '右': [0.9, 0.5],
        '左下': [0.1, 0.9], '下': [0.5, 0.9], '右下': [0.9, 0.9]
    });

    // V4 / V4.5 只支持 5×5 网格 → 坐标吸附到 0.1 的格点；V5 可以自由放。
    const snapNaiCharPosition = (x, y, { grid = true } = {}) => {
        const clamp = (value) => Math.max(0, Math.min(1, Number(value)));
        if (!grid) return { x: clamp(x), y: clamp(y) };
        const snap = (value) => Math.max(0.1, Math.min(0.9, Math.round(clamp(value) * 10) / 10));
        return { x: snap(x), y: snap(y) };
    };

    // 把一段提示词拆成 { base, chars: [{ caption, centers }] }。
    // 没有 `|` 或没有角色段时 chars 为空 —— 调用方据此保持原来的单段行为。
    const parseNaiMultiCharacterPrompt = (prompt, { grid = true } = {}) => {
        const text = String(prompt || '').trim();
        const rawBlocks = text.split('|');
        const base = String(rawBlocks.shift() || '').trim();
        const chars = [];
        for (const raw of rawBlocks) {
            let block = String(raw || '').trim();
            if (!block) continue;
            let centers = null;
            // 位置前缀只有两种写法：`@左上`（九宫格关键字）或 `@0.2,0.8`（归一化坐标）。
            const match = block.match(/^@\s*([^\s,，、]+(?:\s*[,，]\s*[0-9.]+)?)\s*[,，、]?\s*([\s\S]*)$/);
            if (match) {
                const marker = String(match[1] || '').trim();
                const rest = String(match[2] || '').trim();
                if (rest) {
                    const keyword = NAI_CHAR_POSITIONS[marker.replace(/^@/, '')];
                    if (keyword) {
                        centers = [snapNaiCharPosition(keyword[0], keyword[1], { grid })];
                        block = rest;
                    } else {
                        const coords = marker.match(/^(-?[0-9.]+)\s*[,，]\s*([0-9.]+)$/);
                        if (coords) {
                            centers = [snapNaiCharPosition(Number(coords[1]), Number(coords[2]), { grid })];
                            block = rest;
                        }
                    }
                }
            }
            chars.push({ caption: block, centers });
        }
        return { base, chars, hasPositions: chars.some(item => !!item.centers) };
    };

    // ===== 提示词文本归一化（第 83 条）=====
    //
    // 画师串/附加前缀是**用户手写或从别处粘贴**的文本，最常见的三种脏东西：
    //   1. 换行：内置画师串本身就带 CRLF（一行一个权重组，这是给眼睛看的排版），
    //      而粘贴进来的副本常常把换行写成两个字面字符 `\n`；
    //   2. 逗号重复：`::,,`（画师串自带的）或前缀末尾带逗号，再和 `join(', ')` 拼一次，
    //      就变成界面里看到的那种 `no text, , 1girl`；
    //   3. 全角逗号 `，`（从中文排版里粘过来的）。
    //
    // 这些在出图时都只是分隔符噪音，但**两条链路表现不一致**：官方 API 会走
    // `.replace(/\s*,\s*/g, ', ')` 把换行吃掉、把 `,,` 变成 `, ,`；网关是原样转发，
    // 于是同一个 tag 在两边生成出来的提示词完全不同（用户实测对比过）。
    // 所以在**拼装处**统一归一化：换行（含字面量转义）→ 空格，逗号两侧统一成一个空格，
    // 连续逗号合并，首尾逗号去掉。
    const normalizePromptText = (text) => {
        let out = String(text ?? '');
        if (!out) return '';
        out = out
            .replace(/\\[nrt]/g, ' ')          // 字面量的 \n \r \t（两字符）→ 空格
            .replace(/[\r\n\t]+/g, ' ')        // 真换行/制表 → 空格
            .replace(/[，､]/g, ',')            // 全角逗号 → 半角
            .replace(/\s*,\s*/g, ', ')         // 逗号两侧统一成一个空格
            .replace(/(?:,\s*){2,}/g, ', ')    // 连续逗号合并（`::,,` / `no text, ,` → 一个逗号）
            .replace(/\s{2,}/g, ' ')           // 多余空格
            .replace(/^[\s,]+|[\s,]+$/g, '');  // 首尾逗号与空白
        return out;
    };

    // 官方 API 的载荷构建。
    // prompt 允许带多角色写法（`|` 分隔、段首可带 `@位置`）：
    //   - V4 / V5：解析成 v4_prompt.caption.{base_caption, char_captions}（官方推荐的写法，
    //     char_captions 能显著减少角色之间「串味」）；给了位置就 use_coords = true；
    //   - V3 / Furry V3：不解析，原样当普通提示词（这些模型没有这套结构）。
    const buildNaiOfficialPayload = ({ settings = {}, prompt = '', negativePrompt = '' } = {}) => {
        const uiOptions = window.RPHubConfig?.uiOptions || {};
        const langbai = settings.imageProvider === 'langbai';
        const model = resolveNativeNaiModel(settings);
        const medium = window.RPHubBuiltinContent.isNaiMedium(model);
        // Medium 不允许自定义 UC。两处负面字段均留空，不改写用户的 Full 设置。
        if (medium) negativePrompt = '';
        const { width, height } = resolveNaiOfficialSize(settings);
        if (langbai && !Object.hasOwn(LANGBAI_BASE_POINTS, model)) throw new Error('请选择支持的 LangbaiAPI 文生图模型');
        const steps = resolveNativeNaiSteps(settings);
        const scale = Number(settings.naiOfficialScale);
        const seedRaw = Number(settings.naiOfficialSeed);
        // 种子留空或 0 = 让服务端随机（官方语义：seed 0 由后端随机）。
        const seed = Number.isFinite(seedRaw) && seedRaw > 0 ? Math.floor(seedRaw) : Math.floor(Math.random() * 4294967295);
        const sampler = medium ? 'k_euler_ancestral' : String(settings.naiOfficialSampler || uiOptions.novelaiOfficialSamplers?.[0] || 'k_euler_ancestral');
        const noiseSchedule = String(settings.naiOfficialNoiseSchedule || 'karras');
        const cfgRescale = medium ? 0 : Number(settings.naiOfficialCfgRescale);

        const parameters = {
            width,
            height,
            n_samples: 1,
            seed,
            extra_noise_seed: seed,
            sampler,
            steps,
            scale: Number.isFinite(scale) ? scale : 5,
            negative_prompt: String(negativePrompt || ''),
            cfg_rescale: Number.isFinite(cfgRescale) ? cfgRescale : 0,
            // 噪声计划：用户选的调度器必须落到 noise_schedule，否则该选项完全没作用。
            noise_schedule: noiseSchedule,
            legacy: false,
            legacy_v3_extend: false
        };

        // 参数表版本：官方网页端**所有**模型现在都发 params_version 4，并用字符串 id
        // （ucPresetId / qualityPresetId）。旧版数字 ucPreset / 布尔 qualityToggle 已被官方
        // 前端迁移逻辑删掉——这正是「官方侧负面预设选了却像没生效」的原因之一。
        // V3 / Furry V3 走原来的旧字段（实测可用），不跟着改，避免影响老模型。
        const usesV4Schema = model.startsWith('nai-diffusion-4') || model.startsWith('nai-diffusion-5');
        if (usesV4Schema) {
            parameters.params_version = 4;
            parameters.ucPresetId = medium ? 'heavy' : resolveNaiOfficialUcPresetId(model, settings.naiOfficialUcPreset);
            // 质量标签默认关（网关没有这一项）；只有显式开启才发 standard。
            parameters.qualityPresetId = settings.naiOfficialQualityToggle === true ? 'standard' : 'none';
        } else {
            parameters.params_version = 3;
            parameters.qualityToggle = settings.naiOfficialQualityToggle === true;
            parameters.ucPreset = Number.isFinite(Number(settings.naiOfficialUcPreset))
                ? Number(settings.naiOfficialUcPreset)
                : 4;
        }

        const skipCfg = naiOfficialSkipCfgAboveSigma(model);
        // 多样性增强（Variety+）默认关：网关没有这个参数，开了就是多一个变量。
        if (skipCfg !== null && settings.naiOfficialVarietyBoost === true) {
            parameters.skip_cfg_above_sigma = skipCfg;
        }

        // V4 及以上才有 v4_prompt / v4_negative_prompt 这套结构。
        if (model.startsWith('nai-diffusion-4') || model.startsWith('nai-diffusion-5')) {
            // V4 / V4.5 的定位是 5×5 网格（官方文档明确）；V5 重做过定位，坐标不吸附。
            const grid = model.startsWith('nai-diffusion-4');
            const multi = parseNaiMultiCharacterPrompt(normalizePromptText(prompt), { grid });
            const charCaptions = multi.chars.map(item => ({
                char_caption: item.caption,
                centers: item.centers || [{ x: 0.5, y: 0.5 }]
            }));
            parameters.add_original_image = true;
            parameters.legacy_uc = false;
            parameters.v4_prompt = {
                caption: { base_caption: multi.base, char_captions: charCaptions },
                // 没给位置就交给模型自己排（官方界面里的「AI's Choice」）。
                use_coords: multi.hasPositions,
                use_order: true
            };
            parameters.v4_negative_prompt = {
                caption: { base_caption: String(negativePrompt || ''), char_captions: [] },
                use_coords: false,
                use_order: false
            };
            // input 保留「人看得懂的那份文本」：多角色时用 `|` 拼回原样（只是给人/归档看，
            // 服务端在 v4_prompt 存在时以 caption 为准）。
            const flat = [multi.base, ...multi.chars.map(item => item.caption)].filter(Boolean).join(' | ');
            return { input: flat || String(prompt || ''), model, action: 'generate', parameters };
        }

        return { input: String(prompt || ''), model, action: 'generate', parameters };
    };

    // ===== 官方 API 的并发闸门与退避重试 =====
    //
    // 官方账号侧是「全局并发 1」：同一账号同一时刻只允许一张在跑。而本站每张图都是一个
    // 独立任务（一次对话出 2 张 = 2 个任务），两张同时发 → 第二张必然 429。
    // 这里放两段可测的逻辑：并发度可配的 Promise 队列 + 429/5xx 退避重试的请求执行器。

    // 429/5xx/408 属于「等一会儿就好」；401/402/400 重试没有意义。
    const NAI_OFFICIAL_RETRYABLE_STATUS = Object.freeze([408, 429, 500, 502, 503, 504]);
    // 报错重试的默认策略：只重试 2 次，间隔刻意拉长到 3s / 5s。
    // 撞 429 说明服务端已经在限流，短间隔连打更容易被当成滥用；两次都不成就交回用户手动重试。
    const NAI_OFFICIAL_RETRY_DEFAULTS = Object.freeze({ retryMax: 2, delaysMs: Object.freeze([3000, 5000]) });
    const NAI_OFFICIAL_RETRY_MAX_LIMIT = 5;
    // 单次尝试的超时：官方生图通常 10～40 秒，卡住 120 秒就该重试而不是无限等（也会堵住队列）。
    const NAI_OFFICIAL_TIMEOUT_MS = 120000;

    // 并发度 1 的任务队列：超出并发度的任务排队，前面的跑完自动补位。
    // onWait(position, total) 只在「确实要等」和位次变化时回调，用来在卡片上显示排队位次。
    const createSerialTaskQueue = ({ concurrency = 1 } = {}) => {
        const limit = Math.max(1, Math.floor(Number(concurrency) || 1));
        const pending = [];
        let active = 0;

        const notify = () => {
            pending.forEach((entry, index) => entry.onWait?.(index + 1, pending.length));
        };

        const pump = () => {
            while (active < limit && pending.length) {
                const entry = pending.shift();
                active += 1;
                notify();
                Promise.resolve()
                    .then(() => entry.task())
                    .then(entry.resolve, entry.reject)
                    .finally(() => {
                        active -= 1;
                        pump();
                    });
            }
        };

        return {
            // task 需返回 Promise；onWait 可选。
            run(task, { onWait } = {}) {
                return new Promise((resolve, reject) => {
                    pending.push({ task, onWait, resolve, reject });
                    // 只有真要排队才报位次，避免立刻开跑的任务闪一下「排队中」。
                    if (active >= limit) notify();
                    pump();
                });
            },
            get activeCount() { return active; },
            get pendingCount() { return pending.length; }
        };
    };

    // 解析设置里的「重试间隔」：支持 "3,5" / "3，5" / "3、5" / "3 5"，单位秒，1～60 秒，回落默认。
    const parseNaiOfficialRetryDelays = (value) => {
        const defaults = NAI_OFFICIAL_RETRY_DEFAULTS.delaysMs;
        if (value === undefined || value === null || value === '') return [...defaults];
        const seconds = String(value)
            .split(/[,\uFF0C\u3001;\s]+/)
            .map(part => Math.round(Number(part)))
            .filter(ms => Number.isFinite(ms) && ms > 0)
            .map(seconds => Math.max(1, Math.min(60, seconds)) * 1000);
        return seconds.length ? seconds : [...defaults];
    };

    // 从设置解析这次生成要用的重试策略；次数 0 = 不自动重试（失败就直接报错，交用户手动重试）。
    const resolveNaiOfficialRetryPolicy = (settings = {}) => {
        const rawMax = Number(settings.naiOfficialRetryMax);
        const retryMax = Number.isFinite(rawMax)
            ? Math.max(0, Math.min(NAI_OFFICIAL_RETRY_MAX_LIMIT, Math.round(rawMax)))
            : NAI_OFFICIAL_RETRY_DEFAULTS.retryMax;
        return {
            retryMax,
            delaysMs: parseNaiOfficialRetryDelays(settings.naiOfficialRetryDelays)
        };
    };

    // 第 attempt（0 起）次重试前等多久；超出间隔表就沿用最后一个（不无限增长）。
    const naiOfficialRetryDelayMs = (attempt, policy = NAI_OFFICIAL_RETRY_DEFAULTS) => {
        const list = (Array.isArray(policy) ? policy : policy?.delaysMs) || NAI_OFFICIAL_RETRY_DEFAULTS.delaysMs;
        const delays = list.length ? list : NAI_OFFICIAL_RETRY_DEFAULTS.delaysMs;
        const index = Math.max(0, Math.round(Number(attempt) || 0));
        return delays[Math.min(index, delays.length - 1)];
    };

    const isNaiOfficialRetryableStatus = (status) => NAI_OFFICIAL_RETRYABLE_STATUS.includes(Number(status));

    const describeNaiOfficialHttpError = (status, detail = '') => {
        const text = String(detail || '').trim() || `HTTP ${status}`;
        if (status === 401) return `鉴权失败（401）：请检查 token 是否正确、是否已过期。${text}`;
        if (status === 402) return `需要有效订阅（402）：${text}`;
        if (status === 429) return `请求过于频繁或额度用尽（429）：${text}`;
        return text;
    };

    // 单次尝试的返回：{ outcome: 'ok' | 'http' | 'network' }。
    // 拆成「一次尝试」的好处：超时、网络中断、HTTP 状态码三条失败路径共用同一套重试判定，
    // 且读响应体（下载）失败也能进入重试，而不是把半截数据当成成品。
    const runNaiOfficialImageAttempt = async ({
        url,
        token,
        payload,
        doFetch,
        onProgress,
        timeoutMs = NAI_OFFICIAL_TIMEOUT_MS
    }) => {
        const canAbort = typeof AbortController === 'function';
        const controller = canAbort ? new AbortController() : null;
        const limitMs = Math.max(0, Math.round(Number(timeoutMs) || 0));
        const timer = controller && limitMs > 0 ? setTimeout(() => controller.abort(), limitMs) : null;

        const readOkBody = async (response) => {
            // 边读边报进度：官方 ZIP 通常几百 KB～数 MB，进度条能反映下载阶段。
            const total = Number(response.headers?.get?.('content-length')) || 0;
            let buffer;
            if (response.body && typeof response.body.getReader === 'function') {
                const reader = response.body.getReader();
                const chunks = [];
                let received = 0;
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(value);
                    received += value.length;
                    // 下载阶段占 10%～70%，剩余留给解压与渲染。
                    const ratio = total ? Math.min(1, received / total) : 0.5;
                    onProgress?.(Math.round(10 + ratio * 60));
                }
                buffer = new Uint8Array(received);
                let offset = 0;
                for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.length; }
            } else {
                buffer = new Uint8Array(await response.arrayBuffer());
            }
            return buffer;
        };

        try {
            onProgress?.(8);
            let response;
            try {
                response = await doFetch(url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify(payload),
                    ...(controller ? { signal: controller.signal } : {})
                });
            } catch (error) {
                return {
                    outcome: 'network',
                    timedOut: controller?.signal?.aborted === true,
                    message: error?.message || String(error)
                };
            }

            if (response.ok) {
                try {
                    const downloadStart = Date.now();
                    const buffer = await readOkBody(response);
                    const downloadMs = Math.max(0, Date.now() - downloadStart);
                    return {
                        outcome: 'ok', downloadMs,
                        arrayBuffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
                        contentType: response.headers?.get?.('content-type') || ''
                    };
                } catch (error) {
                    // 下载中断/超时：不能当成成品，走重试。
                    return {
                        outcome: 'network',
                        timedOut: controller?.signal?.aborted === true,
                        message: error?.message || String(error)
                    };
                }
            }

            // 官方错误体是 { statusCode, message }，把 message 带出来更有用。
            let text = '';
            try { text = await response.text(); } catch { /* 读不出就只用状态码 */ }
            let message = '';
            try { message = JSON.parse(text)?.message || ''; } catch { /* 非 JSON 就原样用 */ }
            if (!message) message = text.slice(0, 300);
            return { outcome: 'http', status: response.status, message };
        } finally {
            if (timer) clearTimeout(timer);
        }
    };

    // 提交一次官方生图请求并读回响应体。
    // 报错重试机制：HTTP 408/429/5xx、请求超时、网络中断都按「重试间隔」重试，
    // 默认只重试 2 次（3s / 5s），可在设置页改；401/402/400 这类重试也不会变的错误直接抛。
    // fetch / sleep 可注入（便于测试）；onProgress(percent) 报下载进度，onRetry(info) 报重试。
    // 返回 { arrayBuffer, contentType, downloadMs }。
    const fetchNaiOfficialImageBytes = async ({
        baseUrl,
        token,
        payload,
        fetchImpl,
        sleep,
        retryMax = NAI_OFFICIAL_RETRY_DEFAULTS.retryMax,
        retryDelaysMs = NAI_OFFICIAL_RETRY_DEFAULTS.delaysMs,
        timeoutMs = NAI_OFFICIAL_TIMEOUT_MS,
        onProgress,
        onRetry
    } = {}) => {
        const doFetch = fetchImpl || ((...args) => fetch(...args));
        const doSleep = sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
        const url = `${String(baseUrl || '').replace(/\/+$/, '')}/ai/generate-image`;
        const maxRetry = Math.max(0, Math.round(Number(retryMax) || 0));

        for (let attempt = 0; ; attempt += 1) {
            const result = await runNaiOfficialImageAttempt({ url, token, payload, doFetch, onProgress, timeoutMs });
            if (result.outcome === 'ok') {
                return { arrayBuffer: result.arrayBuffer, contentType: result.contentType, downloadMs: result.downloadMs };
            }

            const retryable = result.outcome === 'network' || isNaiOfficialRetryableStatus(result.status);
            if (retryable && attempt < maxRetry) {
                const delayMs = naiOfficialRetryDelayMs(attempt, retryDelaysMs);
                onRetry?.({
                    attempt: attempt + 1,
                    retryMax: maxRetry,
                    delayMs,
                    status: result.outcome === 'http' ? result.status : 0,
                    timedOut: result.outcome === 'network' && result.timedOut === true,
                    reason: result.outcome === 'network' ? result.message : ''
                });
                await doSleep(delayMs);
                continue;
            }

            if (result.outcome === 'network') {
                const why = result.timedOut ? '请求超时' : '网络错误';
                throw new Error(`${why}（已尝试 ${attempt + 1} 次）：${result.message}`);
            }
            const retried = attempt > 0 ? `（已重试 ${attempt} 次）` : '';
            if (baseUrl === window.RPHubConfig.uiOptions.langbaiBaseUrl) {
                const reason = result.status === 401 ? '请检查 lb_nai_ 密钥' : result.message;
                throw new Error(`LangbaiAPI 请求失败（HTTP ${result.status}）${reason || ''}${retried}`);
            }
            throw new Error(describeNaiOfficialHttpError(result.status, result.message) + retried);
        }
    };

    // --- 极简 ZIP 读取（浏览器内置解压，不引第三方库）---
    //
    // 官方 /ai/generate-image 直接回一个 ZIP 包着 PNG。浏览器侧用
    // DecompressionStream('deflate-raw') 解 inflate，无需依赖。
    // 只支持 ZIP 里常见的两种压缩法：0 = 存储，8 = deflate。
    const readZipEntries = async (buffer) => {
        const view = new DataView(buffer);
        const bytes = new Uint8Array(buffer);
        // 从尾部找 End of Central Directory（EOCD 签名 0x06054b50）。
        let eocd = -1;
        for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i -= 1) {
            if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
        }
        if (eocd < 0) throw new Error('响应不是有效的 ZIP（找不到 EOCD）');
        const count = view.getUint16(eocd + 10, true);
        let offset = view.getUint32(eocd + 16, true);

        const entries = [];
        for (let index = 0; index < count; index += 1) {
            if (view.getUint32(offset, true) !== 0x02014b50) break;
            const method = view.getUint16(offset + 10, true);
            const compressedSize = view.getUint32(offset + 20, true);
            const nameLength = view.getUint16(offset + 28, true);
            const extraLength = view.getUint16(offset + 30, true);
            const commentLength = view.getUint16(offset + 32, true);
            const localOffset = view.getUint32(offset + 42, true);
            const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
            offset += 46 + nameLength + extraLength + commentLength;

            // 本地头长度可能与中央目录不同（extra 字段），必须从本地头重新读。
            const localNameLength = view.getUint16(localOffset + 26, true);
            const localExtraLength = view.getUint16(localOffset + 28, true);
            const dataStart = localOffset + 30 + localNameLength + localExtraLength;
            const raw = bytes.subarray(dataStart, dataStart + compressedSize);

            let data;
            if (method === 0) {
                data = raw.slice();
            } else if (method === 8) {
                data = await inflateRaw(raw);
            } else {
                throw new Error(`ZIP 用了不支持的压缩方式（method=${method}）`);
            }
            entries.push({ name, data: new Uint8Array(data) });
        }
        return entries;
    };

    // 用浏览器内置 DecompressionStream 解 raw deflate。
    const inflateRaw = async (bytes) => {
        if (typeof DecompressionStream !== 'function') {
            throw new Error('当前环境不支持 DecompressionStream，无法解压 ZIP');
        }
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    };

    // 从官方响应里取出第一张 PNG 的字节。
    // 兼容三种返回：ZIP（常态）、裸 PNG 字节、以及 JSON 错误体。
    const extractNaiOfficialImage = async (buffer, contentType = '') => {
        const bytes = new Uint8Array(buffer);
        const type = String(contentType || '').toLowerCase();
        // 裸 PNG：直接看魔数，不看 content-type（有的网关会写错）。
        if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
            return { data: bytes, kind: 'png' };
        }
        // ZIP：看 PK 魔数（0x50 0x4b）。
        if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
            const entries = await readZipEntries(buffer);
            const image = entries.find(entry => /\.(png|webp|jpg|jpeg)$/i.test(entry.name)) || entries[0];
            if (!image) throw new Error('ZIP 里没有图片条目');
            return { data: image.data, kind: 'zip', name: image.name };
        }
        // 其余按 JSON 错误体处理，把服务端的话带出来。
        if (type.includes('json') || bytes[0] === 0x7b) {
            let message = '';
            try {
                const payload = JSON.parse(new TextDecoder().decode(bytes));
                message = payload?.message || payload?.error || payload?.detail || JSON.stringify(payload).slice(0, 300);
            } catch {
                message = new TextDecoder().decode(bytes).slice(0, 300);
            }
            throw new Error(message || '官方 API 返回了错误');
        }
        throw new Error(`无法识别的响应（content-type=${contentType || '未知'}）`);
    };

    // 字节流 → 可直接放进 <img> 的 data URL。
    const bytesToPngDataUrl = (bytes) => {
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return `data:image/png;base64,${btoa(binary)}`;
    };

    // 官方订阅等级（来自官方库的 SubscriptionTier 枚举）：0=PAPER 是免费试用档。
    const NAI_OFFICIAL_TIER_LABELS = Object.freeze(['免费试用（Paper）', 'Tablet', 'Scroll', 'Opus']);

    // ===== V5「充能条」（Opus 生成额度）=====
    //
    // 官方 /user/subscription 在「Opus 且订阅生效」时会多带一个 usage：
    //   { percent, isNegative, timeUntilNextPercent }
    // 三个字段的口径逐字对照官方前端（chunk 86321 / 266 / 5285）：
    //   percent              剩余百分比 —— 官方条上的文案是「[0]% of Opus Generations
    //                        remaining」，所以这是**剩余量**，不是已用量。
    //   isNegative           透支/用尽标记，为真时官方把它显示成 0%。
    //   timeUntilNextPercent 每回 1% 需要的**秒数**（不是「距离下次回充还有多少秒」）。
    // 官方前端还给了两个派生量，这里照抄同一套算式，不自己发明数字：
    //   回充速度 = 86400 / timeUntilNextPercent（%/天，保留 1 位小数）
    //   可出图数 ≈ 17.3 张 / %（官方条上「~N images」用的就是这个比例）
    // 两点必须记住：
    //   1. 这条额度**只被 V5 消耗**。官方前端里只有 nai-diffusion-5-* 带 opusUsageLimit，
    //      V4.5 及更早仍是「≤28 步且 ≤1MP 就免费」，不受充能条影响。
    //   2. 充能用尽 ≠ 不能出图：V5 会退回按 Anlas 计费（官方文案原话）。
    // 另外它跟 Anlas 余额是两回事：Anlas 余额官方 API 依旧查不到（见下）。
    const NAI_OFFICIAL_USAGE_IMAGES_PER_PERCENT = 17.3;

    // 官方 usage → 界面用的规范化结构；拿不到有效 percent 时返回 null（不假装是 0）。
    const resolveNaiOfficialUsage = (usage) => {
        if (!usage || typeof usage !== 'object') return null;
        const percent = Number(usage.percent);
        if (!Number.isFinite(percent)) return null;
        const perPercent = Number(usage.timeUntilNextPercent);
        return {
            // 官方原样保留（可能是 100 以上：Anlatan 发过 100% 奖励，超满也是合法状态）。
            percent,
            isNegative: usage.isNegative === true,
            // 每回 1% 的秒数；<= 0 或缺失一律记 null（= 回充已暂停/已满）。
            secondsPerPercent: Number.isFinite(perPercent) && perPercent > 0 ? perPercent : null
        };
    };

    // 条上真正显示的百分比：用尽记 0，下限 0，**不封顶**
    // （官方刻意保留 >100 的奖励额度，只有条的宽度才封顶到 100）。
    const naiOfficialUsagePercent = (usage) => {
        if (!usage) return null;
        if (usage.isNegative) return 0;
        return Math.max(0, Number(usage.percent) || 0);
    };

    // 条的填充宽度：封顶 100，且**只允许**用它。
    const naiOfficialUsageBarPercent = (usage) => {
        const percent = naiOfficialUsagePercent(usage);
        return percent === null ? 0 : Math.min(100, percent);
    };

    // 官方把「透支」或「不足 5%」都算作需要提醒的低位。
    const isNaiOfficialUsageLow = (usage) => {
        if (!usage) return false;
        return usage.isNegative === true || (Number(usage.percent) || 0) < 5;
    };

    // 回充速度（%/天）。timeUntilNextPercent 是「每 1% 的秒数」，所以是 86400 / 秒数。
    // 秒数缺失（已满 / 暂停回充）时返回 0，界面据此改说「回充已暂停」。
    const naiOfficialUsageRefillRatePerDay = (usage) => {
        if (!usage || !usage.secondsPerPercent) return 0;
        return Math.round(86400 / usage.secondsPerPercent * 10) / 10;
    };

    // 这条额度还能出多少张（官方条上「~N images」的同款估算）。
    const naiOfficialUsageImagesLeft = (usage) => {
        const percent = naiOfficialUsagePercent(usage);
        return percent === null ? null : Math.round(NAI_OFFICIAL_USAGE_IMAGES_PER_PERCENT * percent);
    };

    // 只有 V5 消耗这条充能（官方前端里 opusUsageLimit 只对 nai-diffusion-5-* 为真）。
    const isNaiOfficialUsageModel = (model) => String(model || '').startsWith('nai-diffusion-5-');

    // 一句话文案，直接给界面用。
    const describeNaiOfficialUsage = (usage) => {
        const percent = naiOfficialUsagePercent(usage);
        if (percent === null) return '';
        const shown = Math.round(percent * 10) / 10;
        const images = naiOfficialUsageImagesLeft(usage);
        const parts = [`V5 充能 剩余 ${shown}%`];
        if (images !== null) parts.push(`约 ${images} 张`);
        if (usage.isNegative) parts.push('已用尽，继续出图会消耗 Anlas');
        return parts.join(' · ');
    };

    // 把官方账户接口的响应整理成可直接显示的形态。
    //
    // 【重要事实】NovelAI 官方公开 API **不返回 Anlas 余额**：
    // swagger 里 anlas 出现 0 次，/user/subscription 与 /user/information 的 schema
    // 都没有该字段；维护中的社区实现也只把 Anlas 当「会被扣」的概念，从不查询余额。
    // 所以这里展示官方**真正给得出**的额度信息，不编造 Anlas：
    //   订阅等级 / 是否生效 / 到期时间 / 试用剩余张数 / 模块训练步数剩余 / V5 充能条
    // （V5 充能是 subscription.usage，属于「官方确实返回」的那一类，与 Anlas 余额无关。）
    const resolveNaiOfficialAccount = (payload) => {
        // 注意默认参数只对 undefined 生效，传 null 会在解构时抛错——这里统一收口。
        const source = (payload && typeof payload === 'object') ? payload : {};
        const sub = (source.subscription && typeof source.subscription === 'object') ? source.subscription : null;
        const info = (source.information && typeof source.information === 'object') ? source.information : null;
        if (!sub && !info) return null;
        const tierRaw = Number(sub?.tier);
        const tier = Number.isFinite(tierRaw) ? tierRaw : null;
        const steps = sub?.trainingStepsLeft || {};
        const fixed = Number(steps.fixedTrainingStepsLeft) || 0;
        const purchased = Number(steps.purchasedTrainingSteps) || 0;
        const expiry = Number(sub?.expiresAt);
        const trial = Number(info?.trialImagesLeft);
        const trialActions = Number(info?.trialActionsLeft);
        return {
            tier,
            tierLabel: tier === null ? '未知' : (NAI_OFFICIAL_TIER_LABELS[tier] || `等级 ${tier}`),
            active: sub?.active === true,
            expiresAt: Number.isFinite(expiry) && expiry > 0 ? expiry : null,
            // 免费试用剩余张数：对应官方 FAQ 里「注册送 30 张（≤1024×1024）」的那个计数器。
            trialImagesLeft: Number.isFinite(trial) ? trial : null,
            trialActionsLeft: Number.isFinite(trialActions) ? trialActions : null,
            trainingStepsLeft: fixed + purchased,
            fixedTrainingStepsLeft: fixed,
            purchasedTrainingSteps: purchased,
            // V5 充能（Opus 生成额度）：官方只在「Opus 且订阅生效」时返回，其余账号为 null。
            usage: resolveNaiOfficialUsage(sub?.usage)
        };
    };

    // 额度文案：一句话讲清「还能免费用多少 / 订阅状态」。
    const describeNaiOfficialAccount = (account) => {
        if (!account) return '';
        const parts = [account.tierLabel];
        if (account.active === false) parts.push('订阅未生效');
        if (account.trialImagesLeft !== null) parts.push(`试用剩余 ${account.trialImagesLeft} 张`);
        if (account.trainingStepsLeft > 0) parts.push(`训练步数 ${account.trainingStepsLeft}`);
        // 充能条是 V5 专属的额度，有就带上（没有的账号不硬凑一句话）。
        const usage = describeNaiOfficialUsage(account.usage);
        if (usage) parts.push(usage);
        return parts.join(' · ');
    };

    window.RPHubNaiOfficialUtils = Object.freeze({
        NAI_OFFICIAL_TIER_LABELS,
        resolveNaiOfficialAccount,
        describeNaiOfficialAccount,
        // V5 充能条（Opus 生成额度）的规范化与派生量
        NAI_OFFICIAL_USAGE_IMAGES_PER_PERCENT,
        resolveNaiOfficialUsage,
        naiOfficialUsagePercent,
        naiOfficialUsageBarPercent,
        isNaiOfficialUsageLow,
        naiOfficialUsageRefillRatePerDay,
        naiOfficialUsageImagesLeft,
        isNaiOfficialUsageModel,
        describeNaiOfficialUsage,
        normalizeNaiOfficialDimension,
        resolveNaiOfficialSize,
        resolveNativeNaiModel,
        LANGBAI_MAX_STEPS, LANGBAI_SIZE_LIMITS, LANGBAI_RESOLUTIONS, LANGBAI_BASE_POINTS,
        normalizeLangbaiSteps, normalizeLangbaiDimension, resolveLangbaiBalance, fetchLangbaiInfo,
        isNaiOfficialFreeTier,
        describeNaiOfficialFreeStatus,
        naiOfficialSkipCfgAboveSigma,
        naiOfficialUcPresetIds,
        resolveNaiOfficialUcPresetId,
        buildNaiOfficialPayload,
        // 提示词文本归一化（换行 / 重复逗号 / 全角逗号）
        normalizePromptText,
        // 多角色提示词（V4+）：解析 + 位置吸附
        NAI_CHAR_POSITIONS,
        snapNaiCharPosition,
        parseNaiMultiCharacterPrompt,
        NAI_OFFICIAL_RETRYABLE_STATUS,
        NAI_OFFICIAL_RETRY_DEFAULTS,
        NAI_OFFICIAL_RETRY_MAX_LIMIT,
        NAI_OFFICIAL_TIMEOUT_MS,
        parseNaiOfficialRetryDelays,
        resolveNaiOfficialRetryPolicy,
        createSerialTaskQueue,
        naiOfficialRetryDelayMs,
        isNaiOfficialRetryableStatus,
        describeNaiOfficialHttpError,
        fetchNaiOfficialImageBytes,
        readZipEntries,
        extractNaiOfficialImage,
        bytesToPngDataUrl
    });

    window.RPHubComfyUtils = Object.freeze({
        COMFY_ROLE_RULES,
        COMFY_LIBRARY_LIMIT,
        normalizeComfyNodeRef,
        isComfyNodeLink,
        parseComfyWorkflow,
        scalarComfyInputs,
        comfyOutputNodes,
        detectComfyBindings,
        normalizeComfyBindings,
        applyComfyParamValues,
        collectComfyOutputs,
        buildComfyViewUrl,
        computeComfyProgress,
        describeComfyProgress,
        comfyWorkflowHasSampler,
        pickComfyComboOptions,
        suggestComfyWorkflowName,
        readComfyWorkflowTitle,
        normalizeComfyWorkflowLibrary,
        upsertComfyWorkflow,
        removeComfyWorkflow,
        findComfyWorkflow
    });

    window.RPHubImageUtils = Object.freeze({
        IMAGE_PROFILE_FIELDS,
        // 尺寸/比例类字段与 URL 参数：留在生图预设里，但不进缓存指纹。
        IMAGE_CACHE_SIZE_FIELDS,
        IMAGE_CACHE_SIZE_PARAMS,
        normalizeImageCacheFingerprint,
        hashImageCacheFingerprint,
        normalizePromptText,
        resolveNaiNegativePrompt,
        resolveImageCacheFingerprint,
        isCachedImageJobOutdated,
        IMAGE_CACHE_LIMITS,
        selectImageCacheEntriesForPersist,
        normalizeNaiGatewayModel,
        buildNaiGatewayJobParams,
        applyNaiGatewayUrlParams,
        encodeImageTagInReplacement,
        normalizeSdDimension,
        resolveSdSize,
        resolveGeneratedImageUrl,
        resolveGeneratedImageAspect,
        resolveSdSizePreset,
        resolveSdVaeOverride,
        normalizeSdVaeEntry,
        isSdVaeModulePath,
        isSdTextEncoderModulePath,
        parseSdVaeList,
        parseSdModuleList,
        resolveSdUiPresetOverride,
        resolveSdAdditionalModulesOverride,
        resolveSdPresetExtraOverride,
        describeSdPresetExtra,
        parseSdUiPresetList,
        readSdPresetFromOptions,
        buildSdOverrideSettings,
        captureImageProfile,
        applyImageProfile,
        seedEndpointProfiles,
        isBuiltinImageEndpoint,
        markBuiltinImageEndpoints,
        imageEndpointProviderTag,
        promoteImageJobToServer,
        resolveArchivedImageFallbackUrl,
        isLocalBase64ImageJob,
        isRenderableImageJob,
        compactImageCacheForSync
    });
})();

