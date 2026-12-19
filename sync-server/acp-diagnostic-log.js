// ACP 内存诊断日志与上游错误码分类/解释词典（纯 node:*，零第三方依赖）。
//
// 设计红线：
//   1. 纯内存环形队列（默认上限 200 条），绝不落盘；
//   2. 严格脱敏：绝不记录或回显对话正文、提示词、密钥、票据、授权码或凭据；
//   3. 零定时轮询，仅在事件发生时同步入队，由 /v1/acp/logs 按需只读查询；
//   4. Debug 详细诊断日志默认关闭：isDebugEnabled() 为 false 时 recordDebug() 立即 return，
//      连工厂函数、对象拼装与脱敏正则都不执行。

export const ACP_DIAGNOSTIC_LOG_MAX_ENTRIES = 200;

const ACP_DEBUG_ENTRY_RETENTION_FACTOR = 3;
const ACP_DEBUG_ENTRY_HARD_CAP = ACP_DEBUG_ENTRY_RETENTION_FACTOR * 1000;
const DEBUG_FIRST_USE_HINT = 'Debug 详细诊断日志已开始记录：本轮起会写入分阶段耗时与脱敏状态码，绝不包含对话正文、提示词或任何密钥';

const SENSITIVE_META_KEY_RE = /secret|token|cookie|password|passwd|apikey|api_key|bearer|prompt|content|reply|message|transcript|credential/i;
const SAFE_META_CODE_KEYS = new Set([
    'errorcode',
    'rpccode',
    'upstreamcode',
    'httpstatus',
    'statuscode',
    'exitcode'
]);
const SAFE_META_AUTH_KEYS = new Set([
    'authstate',
    'authmode',
    'authstatus',
    'authbusy',
    'authkind',
    'authmethod'
]);

const isSensitiveMetaKey = (lowerKey) => {
    if (SAFE_META_CODE_KEYS.has(lowerKey)) return false;
    if (SENSITIVE_META_KEY_RE.test(lowerKey)) return true;
    if (lowerKey.endsWith('code')) return true;
    if (lowerKey.startsWith('auth') && !SAFE_META_AUTH_KEYS.has(lowerKey)) return true;
    return false;
};

const SECRET_VALUE_RE = new RegExp([
    'bearer\\s+[A-Za-z0-9._~+/=-]{8,}',
    'ya29\\.[A-Za-z0-9._-]{12,}',
    '1\\/\\/[A-Za-z0-9._-]{10,}',
    'AIza[0-9A-Za-z_-]{20,}',
    'sk-[A-Za-z0-9_-]{12,}',
    '\\b[a-f0-9]{64}\\b'
].join('|'), 'gi');

const OAUTH_CODE_QUERY_RE = /([?&](?:code|state|access_token|refresh_token|id_token)=)[^&\s"'<>]+/gi;
const WINDOWS_HOME_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s"']+/g;
const POSIX_HOME_PATH_RE = /\/(?:home|Users)\/[^/\s"']+/g;
const META_LONG_TEXT_MAX = 120;
const META_LONG_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]{35,}/;
const META_LONG_TEXT_PLACEHOLDER = '[长文本已省略]';

const sanitizeText = (raw, maxLen) => {
    const value = String(raw ?? '')
        .replace(/((?:https?|socks5):\/\/)[^\s/]+@/gi, '$1[REDACTED]@')
        .replace(/https?:\/\/accounts\.google\.com\/[^\s"'<>]+/gi, '[REDACTED_AUTH_URL]')
        .replace(/[\w.%+-]+(?:@|%40)[\w.-]+/gi, '[REDACTED_EMAIL]')
        .replace(/\b4\/[A-Za-z0-9._~-]+/g, '[REDACTED_CODE]')
        .replace(/(["']?\b(?:loginSessionId|account(?:Id)?|authuser|codeOrUrl|code_verifier|login_hint|authCode|authorization_code)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}&]+)/gi, '$1[REDACTED]')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(SECRET_VALUE_RE, '[REDACTED]')
        .replace(OAUTH_CODE_QUERY_RE, '$1[REDACTED]')
        .replace(WINDOWS_HOME_PATH_RE, '<home>')
        .replace(POSIX_HOME_PATH_RE, '<home>')
        .trim();
    if (!value) return '';
    return value.length > maxLen ? value.slice(0, maxLen) : value;
};

const sanitizeMetaString = (raw) => {
    const collapsed = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
    if (!collapsed) return '';
    if (collapsed.length > META_LONG_TEXT_MAX && META_LONG_CJK_RE.test(collapsed)) {
        return META_LONG_TEXT_PLACEHOLDER;
    }
    const clean = sanitizeText(collapsed, META_LONG_TEXT_MAX);
    if (!clean) return '';
    if (clean.length > 60 && META_LONG_CJK_RE.test(clean)) {
        return META_LONG_TEXT_PLACEHOLDER;
    }
    return clean;
};

const createLazySanitizer = (maxLen) => {
    let regex = null;
    return (raw) => {
        if (!regex) regex = new RegExp(SECRET_VALUE_RE.source, SECRET_VALUE_RE.flags);
        return sanitizeText(String(raw ?? '').replace(regex, '[REDACTED]'), maxLen);
    };
};

const sanitizeMeta = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out = {};
    let count = 0;
    for (const [keyRaw, val] of Object.entries(raw)) {
        if (count >= 16) break;
        const key = String(keyRaw ?? '').trim().slice(0, 40);
        if (!key) continue;
        if (isSensitiveMetaKey(key.toLowerCase())) continue;
        if (typeof val === 'boolean') {
            out[key] = val;
            count += 1;
        } else if (typeof val === 'number' && Number.isFinite(val)) {
            out[key] = val;
            count += 1;
        } else if (typeof val === 'string') {
            const clean = sanitizeMetaString(val);
            if (clean) {
                out[key] = clean;
                count += 1;
            }
        }
    }
    return count > 0 ? out : undefined;
};

const isAuthInvalidCode = (upper) => {
    if (!upper) return false;
    if (upper.includes('401') || upper.includes('UNAUTHENTICATED')) return true;
    return /AUTH(?:ENTICATION)?[\s_-]*REQUIRED/.test(upper)
        || /LOGIN[\s_-]*REQUIRED/.test(upper)
        || /TOKEN[\s_-]*EXPIRED/.test(upper)
        || /INVALID[\s_-]*GRANT/.test(upper);
};

const isAccountRestrictedCode = (upper) => {
    if (!upper) return false;
    return /ACCOUNT[\s_-]*(?:SUSPENDED|DISABLED|RESTRICTED)/.test(upper)
        || upper.includes('ACP_ACCOUNT_RESTRICTED');
};

const isPermissionDeniedCode = (upper) => {
    if (!upper) return false;
    return upper.includes('403') || /PERMISSION[\s_-]*DENIED/.test(upper) || upper.includes('FORBIDDEN');
};

export const explainAcpErrorCode = (rawCode) => {
    const upper = String(rawCode ?? '').trim().toUpperCase();
    if (!upper) {
        return '上游或本地服务返回了未分类错误，可先重试一次或复制诊断报告排查。';
    }
    if (
        upper.includes('429')
        || upper.includes('RESOURCE_EXHAUSTED')
        || upper.includes('QUOTA_EXHAUSTED')
        || upper.includes('RATE_LIMIT')
    ) {
        return '官方模型 5 小时或每周剩余额度可能已耗尽，或预设/提示词触发了上游瞬时限流；建议点击「查询额度」核对剩余额度、切换其他模型或精简预设后重试。';
    }
    if (isAuthInvalidCode(upper)) {
        return '官方账号登录态已过期或尚未授权（上游返回 401 / UNAUTHENTICATED）；建议前往「设置 → Google Antigravity ACP」重新完成官方登录。';
    }
    if (isAccountRestrictedCode(upper)) {
        return '当前 Google 账号可能已被停用、受限或未通过资格核验（403）；建议前往官方页面核查账号状态。';
    }
    if (upper.includes('ACP_PROMPT_TOO_LARGE')) {
        return '本轮输入体积超过底层单轮 192 KB 硬限制或模型上下文窗口的安全上限（> 6 片或估算占用 > 窗口 85%），已在发送前直接拦截，避免模型静默截断尾部规则；建议调低上下文上限、开启长会话归档或精简世界书后重试。';
    }
    if (upper.includes('CONTENT_SAFETY') || upper.includes('SAFETY') || upper.includes('RECITATION')) {
        return '上游内容安全审查拦截了本次输入或输出（常见于 Claude 下包含敏感/破限预设）；可调整预设或切换至 Gemini 模型后重试。';
    }
    if (isPermissionDeniedCode(upper)) {
        return '当前账号无权访问所选模型或触发了权限拒绝（403）；请核查账号状态或切换可用模型后重试。';
    }
    if (upper.includes('CONTEXT_LENGTH') || upper.includes('TOKEN_LIMIT')) {
        return '当前会话上下文已超过所选模型的窗口上限；建议重置 ACP 会话或使用「总结开新会话」开启全新上下文。';
    }
    if (upper.includes('400') || upper.includes('INVALID_ARGUMENT')) {
        return '上游拒绝了本次请求参数（可能为模型不可用或上下文格式异常）；建议核对所选模型或重置会话。';
    }
    if (
        upper.includes('503')
        || upper.includes('ACP_MODEL_UNAVAILABLE')
        || upper.includes('UNAVAILABLE')
        || upper.includes('OVERLOADED')
    ) {
        return '官方模型服务瞬时过载、不可用或正在维护，桥接器已自动熔断重试循环；建议稍候几十秒或切换其他模型重试。';
    }
    if (
        upper.includes('504')
        || upper.includes('408')
        || upper.includes('DEADLINE_EXCEEDED')
        || upper.includes('ACP_TIMEOUT')
        || upper.includes('TIMEOUT')
    ) {
        return '上游等待首字或生成响应超时；可稍后重试，或重置 ACP 会话减小上下文体积。';
    }
    if (upper.includes('-32002') || upper.includes('SESSION_NOT_FOUND')) {
        return '旧的 ACP 会话已失效（例如服务重启或上游会话过期）；桥接器会自动尝试重建新会话。';
    }
    if (
        upper.includes('ENOENT')
        || upper.includes('ACP_SPAWN_FAILED')
        || upper.includes('ACP_PROCESS_EXITED')
        || upper.includes('ACP_NOT_RUNNING')
        || upper.includes('ACP_NOT_CONNECTED')
    ) {
        return '本地 agy acp 子进程未安装、启动失败或意外退出；请确认官方 Antigravity CLI 可用并刷新 ACP 状态恢复连接。';
    }
    if (upper.includes('500') || upper.includes('INTERNAL')) {
        return '上游模型服务端内部异常（500 / INTERNAL）；属于偶发波动，建议稍候重试。';
    }
    return '上游或本地桥接返回了非预期错误代码；可先重试一次，或复制诊断报告进一步排查。';
};

const inferHttpAndType = (upper) => {
    if (
        upper.includes('429')
        || upper.includes('RESOURCE_EXHAUSTED')
        || upper.includes('QUOTA_EXHAUSTED')
        || upper.includes('RATE_LIMIT')
    ) {
        return { httpStatus: 429, errorType: 'acp_quota_exhausted' };
    }
    if (isAuthInvalidCode(upper)) {
        return { httpStatus: 401, errorType: 'acp_auth_required' };
    }
    if (isAccountRestrictedCode(upper)) {
        return { httpStatus: 403, errorType: 'acp_account_restricted' };
    }
    if (isPermissionDeniedCode(upper)) {
        return { httpStatus: 403, errorType: 'acp_permission_denied' };
    }
    if (upper.includes('ACP_PROMPT_TOO_LARGE')) {
        return { httpStatus: 413, errorType: 'acp_prompt_too_large' };
    }
    if (upper.includes('CONTENT_SAFETY') || upper.includes('SAFETY') || upper.includes('RECITATION')) {
        return { httpStatus: 502, errorType: 'acp_content_filtered' };
    }
    if (upper.includes('400') || upper.includes('INVALID_ARGUMENT') || upper.includes('CONTEXT_LENGTH')) {
        return { httpStatus: 400, errorType: 'acp_invalid_request' };
    }
    if (
        upper.includes('503')
        || upper.includes('ACP_MODEL_UNAVAILABLE')
        || upper.includes('UNAVAILABLE')
        || upper.includes('OVERLOADED')
    ) {
        return { httpStatus: 503, errorType: 'acp_overloaded' };
    }
    if (
        upper.includes('504')
        || upper.includes('408')
        || upper.includes('DEADLINE_EXCEEDED')
        || upper.includes('ACP_TIMEOUT')
        || upper.includes('TIMEOUT')
    ) {
        return { httpStatus: 504, errorType: 'acp_timeout' };
    }
    if (upper.includes('-32002') || upper.includes('SESSION_NOT_FOUND')) {
        return { httpStatus: 502, errorType: 'acp_session_expired' };
    }
    if (
        upper.includes('ENOENT')
        || upper.includes('ACP_SPAWN_FAILED')
        || upper.includes('ACP_PROCESS_EXITED')
        || upper.includes('ACP_NOT_RUNNING')
    ) {
        return { httpStatus: 500, errorType: 'acp_process_error' };
    }
    return { httpStatus: 502, errorType: 'acp_upstream_error' };
};

export const classifyAcpError = (error) => {
    const record = error && typeof error === 'object' ? error : null;
    const upstreamCode = record && typeof record.upstreamCode === 'string' ? sanitizeText(record.upstreamCode, 80) : '';
    const rawCode = record && typeof record.code === 'string' ? sanitizeText(record.code, 64) : '';
    const rawName = record && typeof record.name === 'string' ? sanitizeText(record.name, 64) : '';
    const rawMsg = record && typeof record.message === 'string'
        ? record.message
        : (typeof error === 'string' ? error : '');
    const statusCode = Number(record?.statusCode);
    const rpcCode = record && typeof record.rpcCode === 'number' && Number.isFinite(record.rpcCode)
        ? Math.trunc(record.rpcCode)
        : (record && typeof record.code === 'number' && Number.isFinite(record.code) ? Math.trunc(record.code) : undefined);

    let inferredCode = upstreamCode || rawCode;
    const msgLower = rawMsg.toLowerCase();
    if (!inferredCode) {
        if (statusCode === 429 || /resource_exhausted|code 429|http 429|too many requests/.test(msgLower)) {
            inferredCode = '429 RESOURCE_EXHAUSTED';
        } else if (statusCode === 503 || /model unavailable/.test(msgLower)) {
            inferredCode = 'ACP_MODEL_UNAVAILABLE';
        } else if (/content safety|prohibited use policy/.test(msgLower)) {
            inferredCode = 'CONTENT_SAFETY';
        } else if (statusCode === 401 || /unauthenticated|not logged in|oauth/.test(msgLower)) {
            inferredCode = 'ACP_UNAUTHENTICATED';
        } else if (statusCode === 504 || /timeout|超时/.test(msgLower)) {
            inferredCode = 'ACP_TIMEOUT';
        } else if (statusCode === 413) {
            inferredCode = 'ACP_PROMPT_TOO_LARGE';
        } else {
            inferredCode = rawName || 'ACP_UPSTREAM_ERROR';
        }
    } else if (inferredCode === 'RESOURCE_EXHAUSTED' || statusCode === 429) {
        inferredCode = '429 RESOURCE_EXHAUSTED';
    } else if (/content safety|prohibited use policy/.test(msgLower) && inferredCode === 'ACP_UPSTREAM_ERROR') {
        inferredCode = 'CONTENT_SAFETY';
    }

    const upper = `${inferredCode} ${rawCode} ${statusCode || ''}`.toUpperCase();
    const inferred = inferHttpAndType(upper);
    const httpStatus = Number.isFinite(statusCode) && statusCode >= 400 ? statusCode : inferred.httpStatus;
    const explanation = explainAcpErrorCode(inferredCode);
    const userMessage = `请求失败（错误码：${inferredCode}）`;

    return {
        errorCode: inferredCode,
        errorType: inferred.errorType,
        httpStatus,
        userMessage,
        explanation,
        ...(rpcCode !== undefined ? { rpcCode } : {})
    };
};

export class AcpDiagnosticLog {
    constructor(maxEntries = ACP_DIAGNOSTIC_LOG_MAX_ENTRIES, options = {}) {
        this.maxEntries = Math.max(20, Math.min(1000, Math.trunc(Number(maxEntries) || ACP_DIAGNOSTIC_LOG_MAX_ENTRIES)));
        this.debugMaxEntries = Math.max(
            this.maxEntries,
            Math.min(ACP_DEBUG_ENTRY_HARD_CAP, this.maxEntries * ACP_DEBUG_ENTRY_RETENTION_FACTOR)
        );
        this.entries = [];
        this.nextId = 1;
        this.debugEnabled = false;
        this.debugEntryCount = 0;
        this.debugSanitize = null;
        this.debugFirstHintWritten = false;
        this.redactedLiterals = new Set();

        const seeded = options?.redactedLiterals;
        if (seeded) {
            try {
                for (const secret of seeded) this.registerRedactedLiteral(secret);
            } catch {
                // ignore
            }
        }
    }

    registerRedactedLiteral(secret) {
        const value = typeof secret === 'string' ? secret.trim() : '';
        if (value.length < 8) return;
        if (this.redactedLiterals.size >= 32 && !this.redactedLiterals.has(value)) return;
        this.redactedLiterals.add(value);
    }

    isDebugEnabled() {
        return this.debugEnabled === true;
    }

    setDebugEnabled(enabled) {
        const next = enabled === true;
        const previous = this.debugEnabled;
        if (next === previous) return previous;
        this.debugEnabled = next;
        if (next) {
            if (!this.debugSanitize) this.debugSanitize = createLazySanitizer(300);
            this.debugEntryCount = 0;
            this.debugFirstHintWritten = false;
        } else {
            this.debugSanitize = null;
            this.debugEntryCount = 0;
            this.debugFirstHintWritten = false;
        }
        try {
            this.record({
                level: 'info',
                category: 'system',
                summary: next ? '已开启 Debug 详细诊断日志' : '已关闭 Debug 详细诊断日志',
                meta: { debugEnabled: next }
            });
        } catch {
            // ignore
        }
        return this.debugEnabled;
    }

    recordDebug(input) {
        if (this.debugEnabled !== true) return null;
        let payload;
        try {
            payload = typeof input === 'function' ? input() : input;
        } catch {
            return null;
        }
        if (!payload || typeof payload !== 'object') return null;

        const sanitize = (this.debugSanitize ??= createLazySanitizer(300));
        const summary = sanitize(this._redactLiterals(String(payload.summary ?? '')));
        if (!summary && !payload.errorCode) return null;
        const errorCode = sanitize(this._redactLiterals(String(payload.errorCode ?? '')));
        const errorExplanation = payload.errorExplanation
            ? sanitize(this._redactLiterals(String(payload.errorExplanation)))
            : undefined;
        const meta = this._scrubMeta(payload.meta);

        if (!this.debugFirstHintWritten) {
            this.debugFirstHintWritten = true;
            try {
                this.record({
                    level: 'info',
                    category: 'system',
                    summary: DEBUG_FIRST_USE_HINT,
                    meta: { debugEnabled: true }
                });
            } catch {
                // ignore
            }
        }

        try {
            return this.record({
                level: 'debug',
                category: payload.category || 'system',
                summary: summary || '详细诊断事件',
                ...(errorCode ? { errorCode } : {}),
                ...(errorExplanation ? { errorExplanation } : {}),
                ...(meta ? { meta } : {}),
                ...(typeof payload.ts === 'number' && Number.isFinite(payload.ts) && payload.ts > 0
                    ? { ts: Math.trunc(payload.ts) }
                    : {})
            });
        } catch {
            return null;
        }
    }

    debugEntryTotal() {
        return this.debugEntryCount;
    }

    _redactLiterals(text) {
        if (!text || this.redactedLiterals.size === 0) return text;
        const ordered = Array.from(this.redactedLiterals).sort((a, b) => b.length - a.length);
        let out = text;
        for (const secret of ordered) {
            if (!secret) continue;
            out = out.split(secret).join('[REDACTED]');
        }
        return out;
    }

    _scrub(raw, maxLen) {
        return sanitizeText(this._redactLiterals(String(raw ?? '')), maxLen);
    }

    _scrubMeta(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const withLiterals = {};
        for (const [key, val] of Object.entries(raw)) {
            withLiterals[key] = typeof val === 'string' ? this._redactLiterals(val) : val;
        }
        return sanitizeMeta(withLiterals);
    }

    record(input = {}) {
        const level = (input.level === 'error' || input.level === 'warn')
            ? input.level
            : (input.level === 'debug' && this.debugEnabled === true ? 'debug' : 'info');
        const category = String(input.category || 'system').trim() || 'system';
        const summary = this._scrub(input.summary, 240) || '事件记录';
        const errorCode = this._scrub(input.errorCode, 80);
        const errorExplanation = this._scrub(input.errorExplanation, 400)
            || (errorCode ? explainAcpErrorCode(errorCode) : '');
        const meta = this._scrubMeta(input.meta);
        const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts > 0
            ? Math.trunc(input.ts)
            : Date.now();

        const entry = {
            id: this.nextId++,
            ts,
            level,
            category,
            summary,
            ...(errorCode ? { errorCode } : {}),
            ...(errorExplanation ? { errorExplanation } : {}),
            ...(meta ? { meta } : {})
        };
        this.entries.push(entry);
        if (level === 'debug') this.debugEntryCount += 1;
        this._trimEntries();
        return entry;
    }

    _trimEntries() {
        while (this.entries.length > this.maxEntries) {
            let index = this.entries.findIndex((item) => item.level === 'debug');
            if (index < 0) index = 0;
            if (this.entries[index]?.level === 'debug') {
                this.debugEntryCount = Math.max(0, this.debugEntryCount - 1);
            }
            this.entries.splice(index, 1);
        }
        if (this.debugEntryCount > this.debugMaxEntries) {
            let excess = this.debugEntryCount - this.debugMaxEntries;
            for (let i = 0; i < this.entries.length && excess > 0; i += 1) {
                if (this.entries[i]?.level !== 'debug') continue;
                this.entries.splice(i, 1);
                i -= 1;
                excess -= 1;
                this.debugEntryCount -= 1;
            }
        }
    }

    list(options = {}) {
        const levelFilter = String(options.level ?? 'all').trim().toLowerCase();
        const categoryFilter = String(options.category ?? 'all').trim().toLowerCase();
        const limitRaw = Math.trunc(Number(options.limit) || this.maxEntries);
        const limit = Math.max(1, Math.min(this.maxEntries, limitRaw));

        const filtered = [];
        let errorCount = 0;
        let warnCount = 0;
        for (let i = this.entries.length - 1; i >= 0; i -= 1) {
            const item = this.entries[i];
            if (item.level === 'error') errorCount += 1;
            else if (item.level === 'warn') warnCount += 1;

            if (levelFilter === 'error' && item.level !== 'error') continue;
            if (levelFilter === 'warn' && item.level !== 'warn' && item.level !== 'error') continue;
            if (levelFilter === 'info' && item.level !== 'info') continue;
            if (levelFilter === 'debug' && item.level !== 'debug') continue;
            if (categoryFilter && categoryFilter !== 'all' && String(item.category).toLowerCase() !== categoryFilter) continue;

            filtered.push({
                ...item,
                ...(item.meta ? { meta: { ...item.meta } } : {})
            });
        }
        return {
            total: filtered.length,
            totalAll: this.entries.length,
            errorCount,
            warnCount,
            entries: filtered.slice(0, limit),
            debugEnabled: this.debugEnabled === true
        };
    }

    clear() {
        const count = this.entries.length;
        this.entries.length = 0;
        this.debugEntryCount = 0;
        this.debugFirstHintWritten = false;
        return count;
    }
}
