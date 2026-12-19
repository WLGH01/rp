// Google Antigravity ACP 原生 Runtime 桥接器（零外部依赖，仅使用 Node 内置模块）。
//
// 合规与安全设计原则：
//   - 直接对接官方 Antigravity ACP Runtime（agy acp --stdio），不修改官方 Runtime，
//     不经 OpenAI API 兼容层二次转换，不对外暴露通用 OpenAI 转发接口。
//   - 完全使用官方 ACP 认证流程（authenticate / logout / agy acp --login）；
//     绝不提取、读取、伪造、缓存或记录 Google OAuth Token。
//   - 单用户交互式会话：不实现账号池、多号轮换、共享额度或外部自动化 Agent Loop；
//     自动拒绝所有 session/request_permission 与文件系统/终端工具请求，防止 RP 触发本机操作。
//   - 使用隔离空目录作为 ACP cwd，并禁用默认 coding customizations，避免本机项目上下文污染 RP。

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import { AcpProxy, cleanAccountDirs, waitForExit } from './acp-account.js';
import path from 'node:path';
import crypto from 'node:crypto';
import {
    computeNextConfirmedPrefix,
    normalizeAcpUsage,
    planAcpTurn,
    resolveAcpModelAndThought
} from './acp-message-adapter.js';
import {
    ACP_PROMPT_TOO_LARGE_ERROR_CODE,
    planAcpPromptChunks
} from './acp-prompt-chunker.js';
import {
    AcpDiagnosticLog,
    classifyAcpError
} from './acp-diagnostic-log.js';
import {
    AcpUsageLedger,
    computeCacheHitRate,
    computeTokensPerSec,
    sanitizeChatLabel,
    sanitizeShortSessionId
} from './acp-usage-ledger.js';
import {
    AcpPromptTraceStore,
    buildPromptInspectResponse,
    estimateRawMessagesTokens
} from './acp-prompt-inspector.js';
import {
    AcpPromptLayersStore
} from './acp-prompt-layers.js';

const ACP_SESSIONS_FILE_NAME = 'acp-sessions.json';
const ACP_SESSIONS_STORE_VERSION = 1;
const ACP_FRESHNESS_CONTEXT_RATIO = 0.85;
const ACP_FRESHNESS_CONTEXT_ABS_TOKENS = 450_000;

export const normalizeQuotaFraction = (value) => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
    const fraction = Number(value);
    return Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null;
};

export const normalizeAcpSessionPolicy = (raw) => {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'auto_clean' || val === 'stateless') return val;
    return 'sticky';
};

export const evaluateSessionFreshness = ({
    policy = 'sticky',
    contextUsage = null,
    recreateReason = '',
    now = Date.now()
} = {}) => {
    const normalizedPolicy = normalizeAcpSessionPolicy(policy);
    const used = contextUsage ? Math.max(0, Math.trunc(Number(contextUsage.used) || 0)) : 0;
    const size = contextUsage ? Math.max(0, Math.trunc(Number(contextUsage.size) || 0)) : 0;
    const contextHigh = size > 0 && (used / size >= ACP_FRESHNESS_CONTEXT_RATIO || used >= ACP_FRESHNESS_CONTEXT_ABS_TOKENS);

    if (contextHigh) {
        return {
            reason: 'context_high',
            message: `上下文占用已达 ${Math.round((used / size) * 100)}%（${used.toLocaleString('en-US')} tokens），建议先整理上下文或开启长会话归档后再换新会话`,
            metric: used,
            triggeredAt: now,
            policy: normalizedPolicy
        };
    }
    if (recreateReason === 'system_changed' && normalizedPolicy === 'sticky') {
        return {
            reason: 'system_changed',
            message: '检测到系统设定或角色预设变更，已自动新建干净会话',
            triggeredAt: now,
            policy: normalizedPolicy
        };
    }
    return null;
};

const UPSTREAM_HTTP_STATUS_RE = /\b(400|401|403|404|408|429|500|502|503|504)\b/;
const UPSTREAM_REASON_RE = new RegExp(
    '\\b(' + [
        'RESOURCE_EXHAUSTED',
        'QUOTA_EXHAUSTED',
        'RATE_LIMIT_EXCEEDED',
        'MODEL_CAPACITY_EXHAUSTED',
        'UNAUTHENTICATED',
        'AUTHENTICATION[\\s_-]*REQUIRED',
        'AUTH[\\s_-]*REQUIRED',
        'LOGIN[\\s_-]*REQUIRED',
        'TOKEN[\\s_-]*EXPIRED',
        'INVALID[\\s_-]*GRANT',
        'FORBIDDEN',
        'ACCOUNT[\\s_-]*SUSPENDED',
        'ACCOUNT[\\s_-]*DISABLED',
        'ACCOUNT[\\s_-]*RESTRICTED',
        'PERMISSION[\\s_-]*DENIED',
        'INVALID[\\s_-]*ARGUMENT',
        'DEADLINE[\\s_-]*EXCEEDED',
        'UNAVAILABLE',
        'INTERNAL',
        'OVERLOADED',
        'CONTEXT[\\s_-]*LENGTH[\\s_-]*EXCEEDED',
        'SESSION[\\s_-]*NOT[\\s_-]*FOUND',
        'SAFETY',
        'RECITATION',
        'ABORTED',
        'CANCELLED'
    ].join('|') + ')\\b',
    'i'
);

const isUnauthenticatedRpcCode = (errorObj) => {
    if (!errorObj || typeof errorObj !== 'object') return false;
    if (Number(errorObj.code) === -32000) return true;
    for (const key of ['data', 'error', 'details']) {
        const nested = errorObj[key];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
            if (Number(nested.code) === -32000) return true;
        }
    }
    return false;
};

/**
 * 从 JSON-RPC error 对象按白名单提取脱敏上游错误码（绝不透传对话正文或凭据）。
 */
export const extractSanitizedUpstreamCode = (errorObj) => {
    if (!errorObj || typeof errorObj !== 'object') return '';
    const pieces = [];
    const collect = (value, depth) => {
        if (depth > 3 || value === null || value === undefined) return;
        if (typeof value === 'string') {
            pieces.push(value.slice(0, 400));
            return;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            pieces.push(String(Math.trunc(value)));
            return;
        }
        if (Array.isArray(value)) {
            for (let i = 0; i < Math.min(value.length, 6); i += 1) collect(value[i], depth + 1);
            return;
        }
        if (typeof value === 'object') {
            for (const key of ['httpStatus', 'statusCode', 'status', 'reason', 'code', 'error', 'details', 'data', 'message']) {
                if (Object.prototype.hasOwnProperty.call(value, key)) collect(value[key], depth + 1);
            }
        }
    };
    collect(errorObj, 0);
    const haystack = pieces.join(' ');
    const httpMatch = UPSTREAM_HTTP_STATUS_RE.exec(haystack);
    const reasonMatch = UPSTREAM_REASON_RE.exec(haystack);
    const httpCode = httpMatch ? httpMatch[1] : '';
    const reasonCode = reasonMatch ? reasonMatch[1].toUpperCase().replace(/[\s-]+/g, '_') : '';
    if (reasonCode) return httpCode ? `${httpCode} ${reasonCode}` : reasonCode;
    if (isUnauthenticatedRpcCode(errorObj) || /-32000\b/.test(haystack)) {
        return httpCode ? `${httpCode} UNAUTHENTICATED` : '-32000 UNAUTHENTICATED';
    }
    return httpCode;
};

const PROTOCOL_VERSION = 1;
const CLIENT_INFO = { name: 'acp-client', version: '1.0.0' };
const ACP_TEXT_AGENT_NAME = 'acp-text-agent';
const ACP_TEXT_AGENT_MD = [
    '---',
    `name: ${ACP_TEXT_AGENT_NAME}`,
    'description: "Text-only interactive agent without local tools"',
    'tools: []',
    'excludeDefaultComponents: true',
    'mainAgent: true',
    '---',
    'This agent has no local tools; answer directly from the conversation context.',
    'Follow the conversation instructions, character/world settings, and any requested output formatting tags (such as <cot>/<thinking>, image###...###, [[voice:...]], and <ui_template_updates>) faithfully. Do not request external tool calls.'
].join('\n');
const MAX_CACHED_SESSIONS = 4;
const SESSION_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_INIT_TIMEOUT_MS = 30000;
const DEFAULT_RPC_TIMEOUT_MS = 60000;
const DEFAULT_AUTH_TIMEOUT_MS = 180000;
const DEFAULT_HEADLESS_LOGIN_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 300000;
const CANCEL_GRACE_TIMEOUT_MS = 6000;

// 脱敏日志：防止任何意外的 token/bearer/key/oauth code 字符串落入控制台。
export const sanitizeLogText = (value, maxLen = 400) => {
    const text = String(value ?? '')
        .replace(/((?:https?|socks5):\/\/)[^\s/]+@/gi, '$1[REDACTED]@')
        .replace(/https?:\/\/accounts\.google\.com\/[^\s"'<>]+/gi, '[REDACTED_AUTH_URL]')
        .replace(/[\w.%+-]+(?:@|%40)[\w.-]+/gi, '[REDACTED_EMAIL]')
        .replace(/\b4\/[A-Za-z0-9._~-]+/g, '[REDACTED_CODE]')
        .replace(/(["']?\b(?:loginSessionId|account(?:Id)?|authuser|codeOrUrl|code_verifier|login_hint|authCode|authorization_code)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}&]+)/gi, '$1[REDACTED]')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
        .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '[REDACTED_OAUTH_TOKEN]')
        .replace(/\b1\/\/[A-Za-z0-9._-]{10,}/g, '[REDACTED_REFRESH_TOKEN]')
        .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]')
        .replace(/([?&](?:code|state|access_token|refresh_token|id_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
        .replace(/("?(?:access_token|refresh_token|id_token|api_key|apiKey|authorization|codeOrUrl)"?\s*[:=]\s*"?)[^",\s}]+/gi, '$1[REDACTED]');
    return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
};

const isNoBrowserError = (error) => {
    const msg = String(error?.message || error || '').toLowerCase();
    return /no browser is available|no graphical display|cannot open browser|xdg-open|unable to open browser/.test(msg);
};

const isAuthError = (error) => {
    if (!error) return false;
    const code = Number(error.code);
    if (code === -32000 || code === 401) return true;
    const msg = String(error.message || error || '').toLowerCase();
    return /auth|unauthenticated|login|log in|sign in|credential|not logged in|oauth/.test(msg);
};

const isSessionNotFoundError = (error) => {
    if (!error) return false;
    const msg = String(error.message || error || '').toLowerCase();
    return /session.*not found|unknown session|invalid session|session.*closed/.test(msg);
};

// Antigravity Runtime 会把上游 API 错误/风控提示以 "⚠ ..." 或重试横幅文本流形式发回，
// 并在内部持续重试数分钟导致卡死超时。识别后立即中止并转为结构化错误，不污染对话正文。
const ACP_SOFT_ERROR_RE = /^\s*(?:⚠|The prompt could not be submitted|Generative AI Prohibited Use policy|Your prompt contains sensitive words|Model unavailable,\s*retrying|RESOURCE_EXHAUSTED\b|HTTP\s+429\b|Too Many Requests\b)/i;
const THIRD_PARTY_NOTICE_MARKER = '安保模型异常消耗提醒';
const THIRD_PARTY_NOTICE_PREFIXES = ['\n⚠ ### 🛡️ ', '⚠ ### 🛡️ '];
const THIRD_PARTY_NOTICE_MAX_LENGTH = 4000;
const isThirdPartySystemNoticeChunk = (chunkText) => {
    if (typeof chunkText !== 'string' || !chunkText) return false;
    if (chunkText.length > THIRD_PARTY_NOTICE_MAX_LENGTH) return false;
    if (!THIRD_PARTY_NOTICE_PREFIXES.some(prefix => chunkText.startsWith(prefix))) return false;
    return chunkText.includes(THIRD_PARTY_NOTICE_MARKER);
};

const buildPermissionDenialResult = (params) => {
    const options = Array.isArray(params?.options) ? params.options : [];
    const chosen = options.find(opt => opt?.kind === 'reject_once' && opt?.optionId)
        || options.find(opt => opt?.kind === 'reject_always' && opt?.optionId);
    if (chosen?.optionId) {
        return { outcome: { outcome: 'selected', optionId: String(chosen.optionId) } };
    }
    return { outcome: { outcome: 'cancelled' } };
};
const ACP_LOG_429_RETRY_LINE_RE = /(?:retrying\s+in\b|attempt\s+\d+(?:\s*\/\s*\d+)?\s+failed|Model unavailable,\s*retrying)[^\n]*(?:ResourceExhausted|HTTP\s+429|code\s+429|status(?:\s+code)?\s*=?\s*429|RESOURCE_EXHAUSTED|Too Many Requests)/gi;
const ACP_LOG_429_ATTEMPT2_RE = /(?:attempt\s+[2-9]\d*(?:\s*\/\s*\d+)?\s+failed[^\n]*(?:ResourceExhausted|HTTP\s+429|code\s+429|status(?:\s+code)?\s*=?\s*429|RESOURCE_EXHAUSTED|Too Many Requests)|Model unavailable,\s*retrying[^\n]*attempt\s+[2-9]\d*)/i;
const ACP_LOG_SAFETY_BLOCK_RE = /blocked by content safety filters/i;

// 仅解析本轮追加的结构化错误。正文、思考和用户引用的错误示例都不参与判定。
const watchTranscriptSafety = (file) => {
    let offset = 0;
    try { offset = fsSync.statSync(file).size; } catch { /* 首轮可能尚未建文件 */ }
    return () => {
        if (!file) return false;
        try {
            const size = fsSync.statSync(file).size;
            if (size < offset) offset = 0;
            if (size === offset) return false;
            const buf = Buffer.alloc(Math.min(size - offset, 65536));
            const start = size - buf.length;
            const fd = fsSync.openSync(file, 'r');
            let bytes;
            try { bytes = fsSync.readSync(fd, buf, 0, buf.length, start); }
            finally { fsSync.closeSync(fd); }
            const data = buf.subarray(0, bytes);
            // 未写完的末行下次重读，包括跨轮询拆开的 UTF-8 字符。
            offset = start + data.lastIndexOf(10) + 1;
            for (const line of data.toString('utf8').split('\n')) {
                if (!ACP_LOG_SAFETY_BLOCK_RE.test(line)) continue;
                let row;
                try { row = JSON.parse(line); } catch { continue; }
                if ((row.type === 'ERROR_MESSAGE' ||
                    (row.type === 'PLANNER_RESPONSE' && row.status === 'ERROR')) &&
                    typeof row.error === 'string' && ACP_LOG_SAFETY_BLOCK_RE.test(row.error)) return true;
            }
        } catch { /* 记录暂不可读时保留原有运行日志检测 */ }
        return false;
    };
};

export const detectAcpLogAbortSignal = (delta, { allowSafetyCheck = true } = {}) => {
    const text = String(delta || '');
    if (!text) return null;
    if (allowSafetyCheck && ACP_LOG_SAFETY_BLOCK_RE.test(text)) {
        return {
            kind: 'content_safety',
            message: '⚠ A response attempt was blocked by content safety filters'
        };
    }
    if (ACP_LOG_429_ATTEMPT2_RE.test(text)) {
        const isModelUnavailableOnly = /Model unavailable,\s*retrying/i.test(text)
            && !/(?:ResourceExhausted|HTTP\s+429|code\s+429|status(?:\s+code)?\s*=?\s*429|RESOURCE_EXHAUSTED|Too Many Requests)/i.test(text);
        return {
            kind: isModelUnavailableOnly ? 'model_unavailable_loop' : 'rate_limit_loop',
            message: isModelUnavailableOnly
                ? '⚠ Model unavailable, retrying loop detected by ACP log watcher.'
                : '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).'
        };
    }
    const retry429Matches = text.match(ACP_LOG_429_RETRY_LINE_RE);
    if (retry429Matches && retry429Matches.length >= 2) {
        return {
            kind: 'rate_limit_loop',
            message: '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).'
        };
    }
    return null;
};

const extractArgValue = (args = [], names = [], fallback = '') => {
    if (!Array.isArray(args)) return fallback;
    for (let i = 0; i < args.length; i += 1) {
        const arg = String(args[i] || '');
        for (const name of names) {
            if (arg === name && args[i + 1]) return String(args[i + 1]).trim();
            if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1).trim();
        }
    }
    return fallback;
};

const extractLogFileArg = (args = []) => extractArgValue(args, ['--log-file', '--cli_log_file'], '');

const classifyAcpSoftError = (text) => {
    const raw = sanitizeLogText(String(text || '').trim(), 300);
    const lower = raw.toLowerCase();
    const err = new Error(raw || 'Antigravity ACP 返回上游错误');
    if (ACP_LOG_SAFETY_BLOCK_RE.test(raw)) {
        err.statusCode = 400;
        err.code = 'ACP_CONTENT_SAFETY';
    } else if (
        lower.includes('resource_exhausted')
        || lower.includes('code 429')
        || lower.includes('http 429')
        || lower.includes('too many requests')
        || lower.includes('quota')
    ) {
        err.statusCode = 429;
        err.code = 'RESOURCE_EXHAUSTED';
    } else if (lower.includes('model unavailable')) {
        err.statusCode = 503;
        err.code = 'ACP_MODEL_UNAVAILABLE';
    } else if (lower.includes('verification required') || lower.includes('valid license') || lower.includes('#3501')) {
        err.statusCode = 403;
        err.code = 'ACP_ACCOUNT_RESTRICTED';
    } else if (lower.includes('authentication') || lower.includes('unauthenticated')) {
        err.statusCode = 401;
        err.code = 'ACP_UNAUTHENTICATED';
    } else {
        err.statusCode = 502;
        err.code = 'ACP_UPSTREAM_ERROR';
    }
    return err;
};

const resolveDefaultBinary = () => {
    const envBin = String(process.env.ACP_BINARY || '').trim();
    if (envBin) return envBin;

    const candidates = process.platform === 'win32'
        ? [
            process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
            path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
        ]
        : [
            path.join(os.homedir(), '.local', 'bin', 'agy'),
            '/usr/local/bin/agy',
            '/opt/homebrew/bin/agy'
        ];

    for (const candidate of candidates) {
        if (candidate && fsSync.existsSync(candidate)) return candidate;
    }
    return 'agy';
};

const parseConfiguredArgs = (customArgs) => {
    if (Array.isArray(customArgs)) return customArgs.map(String);
    const raw = String(process.env.ACP_ARGS_JSON || '').trim();
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed.map(String);
        } catch {
            // 忽略非法 JSON，回退官方默认参数
        }
    }
    return ['acp', '--stdio', '--agent', ACP_TEXT_AGENT_NAME, '--disable-telemetry'];
};

export class AcpRuntimeBridge {
    constructor(options = {}) {
        this.binary = options.binary || resolveDefaultBinary();
        this.customArgsProvided = Array.isArray(options.args) || Boolean(String(process.env.ACP_ARGS_JSON || '').trim());
        this.args = parseConfiguredArgs(options.args);
        this.loginArgs = Array.isArray(options.loginArgs)
            ? options.loginArgs.map(String)
            : (process.env.ACP_LOGIN_ARGS_JSON
                ? (() => { try { const parsed = JSON.parse(process.env.ACP_LOGIN_ARGS_JSON); return Array.isArray(parsed) ? parsed.map(String) : ['acp', '--login']; } catch { return ['acp', '--login']; } })()
                : ['acp', '--login']);
        this.dataDir = options.dataDir || process.env.DATA_DIR || os.tmpdir();
        this.homeDir = options.homeDir ? path.resolve(options.homeDir) : '';
        this.proxy = new AcpProxy(this.dataDir);
        this._resetMarker = path.resolve(this.dataDir, 'acp-reset.pending');
        this._retiring = new Set();
        this.managedAccount = options.managedAccount === true;
        this.workspaceDir = options.workspaceDir || path.join(this.dataDir, 'acp-workspace');
        this.geminiDirName = String(options.geminiDir || extractArgValue(this.args, ['--gemini-dir', '--gemini_dir'], '.gemini') || '.gemini');
        this.appDataDirName = String(options.appDataDir || extractArgValue(this.args, ['--app-data-dir', '--app_data_dir'], 'antigravity-cli') || 'antigravity-cli');
        const configuredLogFile = String(options.logFilePath || '').trim() || extractLogFileArg(this.args);
        this.logFilePath = configuredLogFile || (this.customArgsProvided ? '' : path.join(this.workspaceDir, 'acp-runtime.log'));
        this.cancelGraceTimeoutMs = Math.max(100, Number(options.cancelGraceTimeoutMs) || CANCEL_GRACE_TIMEOUT_MS);
        this.logWatchIntervalMs = Math.max(50, Number(options.logWatchIntervalMs) || 1500);
        this.probeCooldownMs = Math.max(0, Number(options.probeCooldownMs ?? 60_000));
        this.quotaCacheTtlMs = Math.max(0, Number(options.quotaCacheTtlMs ?? 60_000));
        this.log = typeof options.log === 'function' ? options.log : (...args) => console.log(new Date().toISOString(), ...args);
        this.enableUsageCli = options.enableUsageCli ?? !process.env.ACP_ARGS_JSON;

        this.child = null;
        this._spawnedChildren = new WeakSet();
        this._killProcessTree = typeof options.killProcessTree === 'function' ? options.killProcessTree : null;
        this.connectionEpoch = 0;
        this.loadedEpoch = new Map();
        this.persistSessions = options.persistSessions !== false;
        this.sessionsFilePath = path.join(this.dataDir, ACP_SESSIONS_FILE_NAME);
        this.pendingLogin = null; // { id, child, authUrl, timer, exitPromise }
        this.stdoutBuffer = '';
        this.nextRpcId = 1;
        this.pendingRequests = new Map(); // id -> { resolve, reject, timer, method }
        this.initPromise = null;
        this.initialized = false;
        this.agentInfo = null;
        this.agentCapabilities = null;
        this.authMethods = [];

        // 缓存来自 Runtime 的实际能力信息（不缓存任何凭据）
        this.cachedTier = null;
        this.cachedModels = [];
        this.cachedConfigOptions = [];
        this.cachedCurrentModelId = '';
        this.lastAuthOkAt = 0;
        this.lastProbeAt = 0;
        this._invalidateQuota();
        this.lastActivityAt = Date.now();
        this.lastFreshnessHint = null;

        // 对话会话缓存：conversationKey -> { sessionId, systemHash, modelId, thoughtLevel, confirmedPrefixCount, confirmedPrefixHash, updatedAt, busy }
        this.sessions = new Map();
        // 活跃轮次监听：sessionId -> { turnId, onUpdate, cancel }
        this.activeTurnsBySession = new Map();
        this.activeTurnsById = new Map();
        // 单账号多端并发保护：同步会话锁 + 全局串行队列 + 探测去重
        this._turnQueue = Promise.resolve();
        this._pendingTurns = 0;
        this._inFlightConversations = new Set();
        this._probePromise = null;
        this._lastRefreshProbeAt = 0;
        this.lastContextUsage = null;
        this.diagnosticLog = new AcpDiagnosticLog(options.diagnosticLogMaxEntries, {
            redactedLiterals: options.redactedLiterals
        });
        this.usageLedger = new AcpUsageLedger({
            dataDir: this.dataDir,
            persist: options.persistUsageLedger !== false,
            logger: (...args) => this.log(...args)
        });
        this.promptTraceStore = new AcpPromptTraceStore();
        this.promptLayersStore = new AcpPromptLayersStore({
            dataDir: this.dataDir,
            workspaceDir: this.workspaceDir,
            persist: options.persistPromptLayers !== false
        });
        this.disposed = false;
        if (this.persistSessions) {
            this._loadPersistedSessions();
        }
    }

    async ensureWorkspaceDir() {
        await fs.mkdir(this.workspaceDir, { recursive: true });
        // 在隔离的 workspaceDir 下注册官方 ACP 原生纯文本 Agent 插件（tools: [], excludeDefaultComponents: true），
        // 既不污染宿主机全局 ~/.gemini，又彻底移除默认编程工具与上万 token 的 coding 系统提示词。
        const pluginDir = path.join(this.workspaceDir, '.agents', 'plugins', ACP_TEXT_AGENT_NAME);
        const agentsDir = path.join(pluginDir, 'agents');
        await fs.mkdir(agentsDir, { recursive: true });
        await fs.writeFile(
            path.join(pluginDir, 'plugin.json'),
            JSON.stringify({ name: ACP_TEXT_AGENT_NAME }),
            'utf8'
        );
        await fs.writeFile(
            path.join(agentsDir, `${ACP_TEXT_AGENT_NAME}.md`),
            ACP_TEXT_AGENT_MD,
            'utf8'
        );
        // 清理旧版本遗留的 rphub-image-gen skill 与 rphub-image-spec.json，避免干扰纯文本会话
        await fs.rm(path.join(pluginDir, 'skills', 'rphub-image-gen'), { recursive: true, force: true }).catch(() => {});
        await fs.rm(path.join(this.workspaceDir, 'rphub-image-spec.json'), { force: true }).catch(() => {});
        this.promptLayersStore.syncWorkspaceAgentsMd(this.workspaceDir);
        if (this.homeDir) {
            await fs.mkdir(path.join(this.homeDir, '.tmp'), { recursive: true, mode: 0o700 });
            await fs.mkdir(path.join(this.homeDir, '.gemini'), { recursive: true, mode: 0o700 });
            await fs.mkdir(path.join(this.homeDir, '.config'), { recursive: true, mode: 0o700 });
            await fs.mkdir(path.join(this.homeDir, '.local', 'share'), { recursive: true, mode: 0o700 });
        }
        return this.workspaceDir;
    }

    _resolveBrainDir() {
        const baseHome = this.homeDir || process.env.USERPROFILE || process.env.HOME || os.homedir();
        if (!baseHome) return '';
        const geminiRoot = path.isAbsolute(this.geminiDirName)
            ? this.geminiDirName
            : path.join(baseHome, this.geminiDirName);
        return path.join(geminiRoot, this.appDataDirName, 'brain');
    }

    _resolveSessionTranscriptPath(sessionId) {
        const sid = String(sessionId || '').trim();
        if (!sid || /[\\/]|^\.{1,2}$|\.\./.test(sid)) return '';
        const brainDir = this._resolveBrainDir();
        if (!brainDir) return '';
        return path.join(brainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
    }

    _loadPersistedSessions() {
        if (!this.persistSessions || !this.sessionsFilePath) return;
        let raw;
        try {
            raw = fsSync.readFileSync(this.sessionsFilePath, 'utf8');
        } catch {
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return;
        }
        const entries = parsed?.sessions;
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return;
        const now = Date.now();
        for (const [key, item] of Object.entries(entries)) {
            const cleanKey = String(key || '').trim().slice(0, 160);
            const sessionId = String(item?.sessionId || '').trim();
            if (!cleanKey || !sessionId || cleanKey.startsWith('aux::')) continue;
            const updatedAt = Number(item?.updatedAt) || now;
            if (now - updatedAt > 24 * 60 * 60 * 1000) continue;
            this.sessions.set(cleanKey, {
                sessionId,
                systemHash: String(item.systemHash || ''),
                modelId: String(item.modelId || ''),
                thoughtLevel: String(item.thoughtLevel || ''),
                chatLabel: sanitizeChatLabel(item.chatLabel || ''),
                confirmedPrefixCount: Math.max(0, Math.trunc(Number(item.confirmedPrefixCount) || 0)),
                confirmedPrefixHash: String(item.confirmedPrefixHash || ''),
                sentSystemNoteHashes: new Set(Array.isArray(item.sentSystemNoteHashes) ? item.sentSystemNoteHashes.map(String) : []),
                reuseTurnsSinceTrailingRefresh: Math.max(0, Math.trunc(Number(item.reuseTurnsSinceTrailingRefresh) || 0)),
                contextUsage: (item.contextUsage && Number(item.contextUsage.size) > 0)
                    ? { used: Math.max(0, Math.trunc(Number(item.contextUsage.used) || 0)), size: Math.trunc(Number(item.contextUsage.size)) }
                    : null,
                lastTurnAt: Number(item.lastTurnAt) > 0 ? Math.trunc(Number(item.lastTurnAt)) : null,
                updatedAt,
                busy: false
            });
        }
    }

    _persistSessions() {
        if (!this.persistSessions || !this.sessionsFilePath) return;
        const payload = {
            version: ACP_SESSIONS_STORE_VERSION,
            updatedAt: Date.now(),
            sessions: {}
        };
        for (const [key, entry] of this.sessions.entries()) {
            if (!key || key.startsWith('aux::') || !entry?.sessionId) continue;
            payload.sessions[key] = {
                sessionId: entry.sessionId,
                systemHash: entry.systemHash || '',
                modelId: entry.modelId || '',
                thoughtLevel: entry.thoughtLevel || '',
                chatLabel: sanitizeChatLabel(entry.chatLabel || ''),
                confirmedPrefixCount: Number(entry.confirmedPrefixCount) || 0,
                confirmedPrefixHash: entry.confirmedPrefixHash || '',
                sentSystemNoteHashes: Array.from(entry.sentSystemNoteHashes || []).slice(-512),
                reuseTurnsSinceTrailingRefresh: Number(entry.reuseTurnsSinceTrailingRefresh) || 0,
                contextUsage: entry.contextUsage && Number(entry.contextUsage.size) > 0 ? entry.contextUsage : null,
                lastTurnAt: entry.lastTurnAt || null,
                updatedAt: entry.updatedAt || Date.now()
            };
        }
        const tempPath = `${this.sessionsFilePath}.${process.pid}.tmp`;
        try {
            fsSync.mkdirSync(path.dirname(this.sessionsFilePath), { recursive: true });
            fsSync.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
            fsSync.renameSync(tempPath, this.sessionsFilePath);
        } catch {
            try {
                fsSync.copyFileSync(tempPath, this.sessionsFilePath);
            } catch {
                // 持久化失败不阻断主流程
            }
        } finally {
            try { fsSync.rmSync(tempPath, { force: true }); } catch { }
        }
    }

    _isSessionLoaded(key) {
        return this.connectionEpoch > 0 && this.loadedEpoch.get(key) === this.connectionEpoch;
    }

    _markSessionLoaded(key) {
        if (this.connectionEpoch > 0) this.loadedEpoch.set(key, this.connectionEpoch);
    }

    async _readTranscriptLines(transcriptPath) {
        if (!transcriptPath) return null;
        try {
            const raw = await fs.readFile(transcriptPath, 'utf8');
            return raw.split(/\r?\n/).filter(Boolean);
        } catch {
            return null;
        }
    }

    async _countTranscriptLines(sessionId) {
        const lines = await this._readTranscriptLines(this._resolveSessionTranscriptPath(sessionId));
        return Array.isArray(lines) ? lines.length : 0;
    }

    async _enrichUsageFromTranscript(sessionId, prevLineCount = 0, rpcUsage = null) {
        const currentNormalized = normalizeAcpUsage(rpcUsage);
        if (currentNormalized && (currentNormalized.prompt_tokens_details?.cached_tokens || 0) > 0) {
            return currentNormalized;
        }
        const transcriptPath = this._resolveSessionTranscriptPath(sessionId);
        if (!transcriptPath) return currentNormalized;

        const parseSteps = (lines) => {
            const steps = [];
            for (const line of lines.slice(Math.max(0, Number(prevLineCount) || 0))) {
                try {
                    const entry = JSON.parse(line);
                    if (entry?.type === 'PLANNER_RESPONSE') steps.push(entry);
                } catch {
                    // 忽略半行/非 JSON
                }
            }
            return steps;
        };

        let lines = await this._readTranscriptLines(transcriptPath);
        if (!lines) return currentNormalized;

        let steps = parseSteps(lines);
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const hasDoneWithTokens = steps.some(s => (
                s.status === 'DONE'
                && (Number.isFinite(s.input_tokens) || Number.isFinite(s.cache_read_tokens) || Number.isFinite(s.output_tokens))
            ));
            if (hasDoneWithTokens) break;
            await new Promise(resolve => setTimeout(resolve, 40));
            const nextLines = await this._readTranscriptLines(transcriptPath);
            if (!nextLines) break;
            lines = nextLines;
            steps = parseSteps(lines);
        }

        const doneSteps = steps.filter(s => (
            Number.isFinite(s.input_tokens) || Number.isFinite(s.cache_read_tokens) || Number.isFinite(s.output_tokens)
        ));
        if (!doneSteps.length) return currentNormalized;

        const lastStep = doneSteps[doneSteps.length - 1];
        const uncachedInput = Number(lastStep.input_tokens) || 0;
        const cacheRead = Number(lastStep.cache_read_tokens) || 0;
        const cacheWrite = Number(lastStep.cache_write_tokens ?? lastStep.cache_creation_tokens)
            || Number(currentNormalized?.prompt_tokens_details?.cache_write_tokens)
            || 0;
        const outputSum = doneSteps.reduce((sum, s) => sum + (Number(s.output_tokens) || 0), 0);
        const rpcInput = currentNormalized ? Math.max(0, (Number(currentNormalized.prompt_tokens) || 0) - (Number(currentNormalized.prompt_tokens_details?.cached_tokens) || 0)) : 0;
        const finalUncached = uncachedInput || rpcInput;
        // 补缓存时日志可能只写入了部分步骤，优先保留本轮 RPC 上报的输出。
        const finalOutput = Number(currentNormalized?.completion_tokens) || outputSum;
        const finalThought = Number(currentNormalized?.completion_tokens_details?.reasoning_tokens) || 0;

        return normalizeAcpUsage({
            inputTokens: finalUncached,
            cachedReadTokens: cacheRead,
            cachedWriteTokens: cacheWrite,
            outputTokens: finalOutput,
            thoughtTokens: finalThought,
            totalTokens: finalUncached + cacheRead + finalOutput
        }) || currentNormalized;
    }

    _buildChildEnv() {
        if (!this.homeDir) return { ...process.env, ...this.proxy.env() };
        const temp = path.join(this.homeDir, '.tmp');
        const env = { ...process.env };
        if (this.managedAccount) {
            for (const key of Object.keys(env)) {
                if (/^(?:GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_API_KEY|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|CLOUDSDK_CONFIG|GEMINI_CLI_HOME|GOOGLE_CLOUD_ACCESS_TOKEN)$/i.test(key)) delete env[key];
            }
        }
        return {
            ...env,
            ...this.proxy.env(),
            TMPDIR: temp, TMP: temp, TEMP: temp,
            XDG_CACHE_HOME: path.join(this.homeDir, '.cache'),
            XDG_STATE_HOME: path.join(this.homeDir, '.local', 'state'),
            HOME: this.homeDir,
            USERPROFILE: this.homeDir,
            XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
            XDG_DATA_HOME: path.join(this.homeDir, '.local', 'share')
        };
    }

    isProcessAlive() {
        return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    }

    _trackRetiring(child) {
        if (!child?.pid || child.exitCode !== null || child.signalCode != null) return;
        this._retiring.add(child);
        child.once('exit', () => this._retiring.delete(child));
    }

    async _waitForRetiring() {
        await Promise.all([...this._retiring].map(waitForExit));
    }

    _assertIdle() {
        if (this.disposed || this._startingLogin || this._completingLogin || this._changingAccount || this.pendingLogin ||
            this._pendingTurns || this.activeTurnsById.size || this.initPromise || this._probePromise ||
            this.proxy.checking || this._quotaPromise || this.pendingRequests.size) {
            throw Object.assign(new Error('ACP 正在运行任务或等待授权，请先完成或取消后重试'), { statusCode: 409 });
        }
    }

    async setProxy(raw, enabled) {
        this._assertIdle();
        this._changingAccount = true;
        try {
            this.proxy.save(raw, enabled);
            this._cleanupProcessState(new Error('已更新 ACP 代理'));
            this._invalidateQuota();
            await this._waitForRetiring();
            return { ok: true, proxyProtocol: this.proxy.protocol, proxyEnabled: this.proxy.enabled };
        } finally {
            this._changingAccount = false;
        }
    }

    async _resetBeforeLogin() {
        this._changingAccount = true;
        try {
            await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
            await fs.writeFile(this._resetMarker, '', { flag: 'a', mode: 0o600 });
            this._cleanupProcessState(new Error('重新登录 ACP'));
            await this._waitForRetiring();
            this.sessions.clear();
            this.stdoutBuffer = '';
            this.cachedModels = [];
            this.cachedConfigOptions = [];
            this.cachedCurrentModelId = '';
            this.cachedTier = null;
            this.lastAuthOkAt = this.lastProbeAt = this._lastRefreshProbeAt = 0;
            this._invalidateQuota();
            this.lastFreshnessHint = this.lastContextUsage = null;
            this.diagnosticLog.clear();
            this.promptTraceStore.clear();
            this.promptLayersStore.pendingManualTrigger = false;
            this.promptLayersStore.pendingKeepAliveNow = false;
            this.promptLayersStore.pendingKeepAliveKeys.clear();
            this.promptLayersStore.tailTurnCounterByKey.clear();
            this.usageLedger.clear();
            await cleanAccountDirs(this.dataDir, this.homeDir, this.workspaceDir);
            await this.ensureWorkspaceDir();
            await fs.unlink(this._resetMarker);
        } catch {
            throw Object.assign(new Error('旧账号数据未清理完成，已停止登录，请检查 ACP 目录或进程'), { statusCode: 503 });
        } finally {
            this._changingAccount = false;
        }
    }

    async authenticate(options = {}) {
        // 等待启动时的只读探测结束，再检查是否有其他操作。
        if (this.initPromise) await this.initPromise.catch(() => {});
        if (this._probePromise) await this._probePromise.catch(() => {});
        this._assertIdle();
        this._startingLogin = true;
        try {
            const method = String(options.methodId || 'oauth-personal').trim();
            if (!options.forceCodeFlow && this.authMethods.length && !this.authMethods.some(m => m.id === method)) {
                throw Object.assign(new Error('不支持的官方认证方式'), { statusCode: 400 });
            }
            // 代理异常时保留旧登录，禁止启动凭据交换或直连。
            if (this.proxy.enabled) await this.proxy.requireTunnel();
            if (this.managedAccount) await this._resetBeforeLogin();
            return await this._authenticate(options);
        } finally {
            this._startingLogin = false;
            this._loginProbe = false;
        }
    }

    startInteractiveLogin() {
        return this.authenticate({ forceCodeFlow: true });
    }

    async ensureConnected({ login = false } = {}) {
        if (this.managedAccount && fsSync.existsSync(this._resetMarker)) throw new Error('旧账号清理未完成，请重新登录');
        if (this._changingAccount || this.pendingLogin || (this._startingLogin && !login && !this._loginProbe)) throw new Error('正在切换 ACP 账号或代理');
        this.lastActivityAt = Date.now();
        if (this.disposed) throw new Error('ACP Runtime 已关闭');
        if (this.proxy.enabled && !login) {
            try { await this.proxy.requireTunnel(); }
            catch (error) { this._invalidateQuota(); throw error; }
        }
        if (this.initialized && this.isProcessAlive()) return;
        if (this.initPromise) return this.initPromise;

        this.initPromise = (async () => {
            this._cleanupProcessState(new Error('重新初始化 ACP Runtime'));
            await this._waitForRetiring();
            await this.ensureWorkspaceDir();

            let child;
            const hasLogFlag = this.args.some(arg => arg === '--log-file' || arg === '--cli_log_file' || String(arg).startsWith('--log-file=') || String(arg).startsWith('--cli_log_file='));
            const spawnArgs = this.logFilePath && !this.customArgsProvided && !hasLogFlag
                ? [...this.args, '--log-file', login ? os.devNull : this.logFilePath]
                : this.args;
            if (this.logFilePath) {
                try { await fs.writeFile(this.logFilePath, '', 'utf8'); } catch { }
            }
            try {
                child = spawn(this.binary, spawnArgs, {
                    cwd: this.workspaceDir,
                    env: this._buildChildEnv(),
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true
                });
            } catch (error) {
                const err = new Error(`无法启动官方 Antigravity ACP Runtime (${this.binary}): ${error.message}`);
                err.code = error.code || 'ACP_SPAWN_FAILED';
                throw err;
            }

            this._spawnedChildren.add(child);
            this.child = child;
            this.stdoutBuffer = '';

            let spawnError = null;
            const spawnErrorPromise = new Promise((_, reject) => {
                child.once('error', (error) => {
                    spawnError = error;
                    const err = error.code === 'ENOENT'
                        ? Object.assign(new Error(`未检测到官方 Antigravity CLI（${this.binary}），请先安装 Google Antigravity CLI`), { code: 'ENOENT' })
                        : Object.assign(new Error(`Antigravity ACP Runtime 启动失败：${sanitizeLogText(error.message)}`), { code: error.code || 'ACP_SPAWN_FAILED' });
                    reject(err);
                });
            });

            // P0-5：全部管道流挂上 error 监听，防止上游崩溃瞬间的异步 EPIPE 打崩宿主进程。
            child.stdin.on('error', (error) => {
                this.log('[ACP stdin error]', sanitizeLogText(error?.code || error?.message || 'EPIPE', 80));
            });
            child.stdout.on('error', (error) => {
                this.log('[ACP stdout error]', sanitizeLogText(error?.code || error?.message || 'ERR', 80));
            });
            child.stderr.on('error', (error) => {
                this.log('[ACP stderr error]', sanitizeLogText(error?.code || error?.message || 'ERR', 80));
            });

            child.stdout.on('data', (chunk) => this._handleStdoutChunk(chunk));
            // stderr 可能在任意位置拆分凭据，不转发原始片段。
            child.stderr.resume();
            child.on('exit', (code, signal) => {
                // 只处理当前活跃子进程的退出；已被替换/主动重启的旧子进程异步退出不得干扰新进程。
                if (this.child !== child) return;
                const reason = new Error(`Antigravity ACP Runtime 已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
                reason.code = 'ACP_PROCESS_EXITED';
                this.child = null;
                this.initialized = false;
                this.loadedEpoch.clear();
                this._rejectAllPending(reason);
                for (const entry of this.sessions.values()) {
                    entry.busy = false;
                }
            });

            const initResult = await Promise.race([
                this._sendRequest('initialize', {
                    protocolVersion: PROTOCOL_VERSION,
                    clientCapabilities: {
                        fs: { readTextFile: false, writeTextFile: false },
                        terminal: false
                    },
                    clientInfo: CLIENT_INFO
                }, DEFAULT_INIT_TIMEOUT_MS),
                spawnErrorPromise
            ]);

            if (spawnError) throw spawnError;

            this.initialized = true;
            this.connectionEpoch += 1;
            this.agentInfo = initResult?.agentInfo || { name: 'Antigravity ACP Server', version: '' };
            this.agentCapabilities = initResult?.agentCapabilities || {};
            this.authMethods = Array.isArray(initResult?.authMethods) ? initResult.authMethods : [];
            this.log(`[ACP] 已连接 ${this.agentInfo.name || 'Antigravity ACP'} ${this.agentInfo.version || ''} (epoch=${this.connectionEpoch})`.trim());
            this.diagnosticLog.record({
                level: 'info',
                category: 'system',
                summary: `已连接 ${this.agentInfo.name || 'Antigravity ACP'} ${this.agentInfo.version || ''}`.trim(),
                meta: { epoch: this.connectionEpoch }
            });
        })();

        try {
            await this.initPromise;
        } catch (error) {
            this._cleanupProcessState(error);
            throw error;
        } finally {
            this.initPromise = null;
        }
    }

    _detachChildListeners(child) {
        try {
            child.removeAllListeners();
            child.stdin?.removeAllListeners();
            child.stdout?.removeAllListeners();
            child.stderr?.removeAllListeners();
            child.stdin?.on('error', () => {});
            child.stdout?.on('error', () => {});
            child.stderr?.on('error', () => {});
            child.stdout?.pause?.();
            child.stderr?.pause?.();
        } catch {
            // ignore
        }
    }

    _killChildTree(child) {
        try {
            if (!child.killed) child.kill('SIGTERM');
        } catch {
            // ignore
        }
        const pid = Number(child.pid);
        if (
            process.platform === 'win32'
            && Number.isInteger(pid)
            && pid > 0
            && pid !== process.pid
            && this._spawnedChildren.has(child)
        ) {
            try {
                if (this._killProcessTree) {
                    this._killProcessTree(pid);
                } else {
                    const sysRoot = String(process.env.SystemRoot || '').trim();
                    const cmd = sysRoot ? path.join(sysRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
                    const killer = spawn(cmd, ['/PID', String(pid), '/T', '/F'], {
                        shell: false,
                        windowsHide: true,
                        stdio: 'ignore'
                    });
                    killer.on('error', () => {});
                    killer.unref?.();
                }
            } catch {
                // ignore
            }
        } else {
            const forceKillTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode == null) {
                    try { child.kill('SIGKILL'); } catch { }
                }
            }, 3000);
            forceKillTimer.unref?.();
        }
    }

    _cleanupProcessState(reason, { clearSessions = false } = {}) {
        if (this.child) {
            const old = this.child;
            this.child = null;
            this._detachChildListeners(old);
            this._trackRetiring(old);
            this._killChildTree(old);
        }
        this.initialized = false;
        this.loadedEpoch.clear();
        this._rejectAllPending(reason);
        if (clearSessions) {
            this.sessions.clear();
        } else {
            for (const entry of this.sessions.values()) {
                entry.busy = false;
            }
        }
    }

    _rejectAllPending(reason) {
        for (const [, pending] of this.pendingRequests.entries()) {
            clearTimeout(pending.timer);
            pending.reject(reason);
        }
        this.pendingRequests.clear();
        for (const [, turn] of this.activeTurnsBySession.entries()) {
            turn.onFatal?.(reason);
        }
        this.activeTurnsBySession.clear();
        this.activeTurnsById.clear();
    }

    _writeJsonRpc(payload) {
        const child = this.child;
        if (!this.isProcessAlive() || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
            throw Object.assign(new Error('Antigravity ACP Runtime 未运行'), { code: 'ACP_NOT_RUNNING' });
        }
        const frame = `${JSON.stringify(payload)}\n`;
        child.stdin.write(frame, (error) => {
            if (!error) return;
            this.log('[ACP write error]', sanitizeLogText(error?.code || error?.message || 'EPIPE', 80));
        });
    }

    _sendNotification(method, params = {}) {
        this._writeJsonRpc({ jsonrpc: '2.0', method, params });
    }

    _sendRequest(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const id = this.nextRpcId++;
            let timer = null;
            if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
                timer = setTimeout(() => {
                    this.pendingRequests.delete(id);
                    const err = new Error(`ACP 请求超时（${method}）`);
                    err.name = 'TimeoutError';
                    err.code = 'ACP_TIMEOUT';
                    reject(err);
                }, timeoutMs);
            }
            this.pendingRequests.set(id, { resolve, reject, timer, method });
            try {
                this._writeJsonRpc({ jsonrpc: '2.0', id, method, params });
            } catch (error) {
                clearTimeout(timer);
                this.pendingRequests.delete(id);
                reject(error);
            }
        });
    }

    _handleStdoutChunk(chunk) {
        this.stdoutBuffer += chunk.toString('utf8');
        const lines = this.stdoutBuffer.split('\n');
        this.stdoutBuffer = lines.pop() || '';
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch {
                continue;
            }
            this._handleRpcMessage(msg);
        }
    }

    _handleRpcMessage(msg) {
        if (!msg || typeof msg !== 'object') return;

        // 1. 对我们发出的 JSON-RPC 请求的响应
        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
            const pending = this.pendingRequests.get(msg.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pendingRequests.delete(msg.id);
            if (msg.error) {
                const upstreamCode = extractSanitizedUpstreamCode(msg.error);
                const err = new Error(sanitizeLogText(msg.error.message || (upstreamCode ? `ACP JSON-RPC 错误 (${upstreamCode})` : 'ACP Runtime 返回错误'), 500));
                err.code = msg.error.code;
                if (Number.isFinite(Number(msg.error.code))) err.rpcCode = Math.trunc(Number(msg.error.code));
                if (upstreamCode) err.upstreamCode = upstreamCode;
                err.data = msg.error.data;
                pending.reject(err);
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        // 2. ACP 服务端主动发来的请求（权限询问、文件读写、终端命令等）
        // 合规与安全护栏：RP 聊天模式严禁执行任何本机工具、文件操作或终端命令，一律安全拒绝。
        if (msg.id !== undefined && msg.method) {
            if (msg.method === 'session/request_permission') {
                this.log('[ACP] 拦截并拒绝来自 Runtime 的工具权限请求（RP 纯文本模式）');
                this.diagnosticLog.record({
                    level: 'warn',
                    category: 'guard',
                    summary: '已拦截并拒绝 Runtime 工具权限请求（纯文本安全护栏）',
                    meta: {
                        toolKind: String(msg.params?.toolCall?.kind || ''),
                        toolName: String(msg.params?.toolCall?.toolName || msg.params?.toolCall?.title || '').slice(0, 60)
                    }
                });
                try {
                    this._writeJsonRpc({
                        jsonrpc: '2.0',
                        id: msg.id,
                        result: buildPermissionDenialResult(msg.params)
                    });
                } catch { }
                return;
            }
            try {
                this._writeJsonRpc({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: `Method not supported: ${msg.method}` }
                });
            } catch { }
            return;
        }

        // 3. ACP 通知（session/update）
        if (msg.method === 'session/update' && msg.params) {
            const sessionId = String(msg.params.sessionId || '');
            const update = msg.params.update;
            if (!sessionId || !update || typeof update !== 'object') return;

            if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                this.cachedConfigOptions = update.configOptions;
            }

            const turn = this.activeTurnsBySession.get(sessionId);
            if (turn) turn.onUpdate?.(update);
        }
    }

    _updateMetadataFromSession(sessionResult) {
        if (!sessionResult || typeof sessionResult !== 'object') return;
        const models = sessionResult.models?.availableModels;
        if (Array.isArray(models) && models.length) {
            this.cachedModels = models.map(item => ({
                id: String(item.modelId || item.id || '').trim(),
                modelId: String(item.modelId || item.id || '').trim(),
                name: String(item.name || item.modelId || item.id || '').trim()
            })).filter(item => item.id);
        }
        if (sessionResult.models?.currentModelId) {
            this.cachedCurrentModelId = String(sessionResult.models.currentModelId);
        }
        if (Array.isArray(sessionResult.configOptions) && sessionResult.configOptions.length) {
            this.cachedConfigOptions = sessionResult.configOptions;
        }
        const tier = sessionResult._meta?.antigravity?.tier;
        if (tier && typeof tier === 'object') {
            this.cachedTier = {
                id: String(tier.id || ''),
                name: String(tier.name || '')
            };
        }
        this.lastAuthOkAt = Date.now();
    }

    async _closeSessionQuietly(sessionId) {
        if (!sessionId || !this.isProcessAlive()) return;
        try {
            await this._sendRequest('session/close', { sessionId }, 5000);
        } catch {
            // 关闭失败不阻断主流程
        }
    }

    async _evictStaleSessions() {
        const now = Date.now();
        for (const [key, entry] of this.sessions.entries()) {
            if (!entry.busy && now - entry.updatedAt > SESSION_IDLE_TTL_MS) {
                this.sessions.delete(key);
                await this._closeSessionQuietly(entry.sessionId);
            }
        }
        while (this.sessions.size > MAX_CACHED_SESSIONS) {
            let oldestKey = '';
            let oldestAt = Infinity;
            for (const [key, entry] of this.sessions.entries()) {
                if (!entry.busy && entry.updatedAt < oldestAt) {
                    oldestAt = entry.updatedAt;
                    oldestKey = key;
                }
            }
            if (!oldestKey) break;
            const evicted = this.sessions.get(oldestKey);
            this.sessions.delete(oldestKey);
            await this._closeSessionQuietly(evicted?.sessionId);
        }
    }

    _invalidateQuota() {
        this.cachedQuota = null;
        this.lastQuotaAt = 0;
        this._quotaPromise = null;
    }

    async _probeQuotaSummary({ force = false } = {}) {
        if (!this.enableUsageCli || this._changingAccount || this._startingLogin || this.pendingLogin || this._completingLogin) return null;
        if (this.managedAccount && fsSync.existsSync(this._resetMarker)) return null;
        const now = Date.now();
        if (!force && this.cachedQuota !== null && this.quotaCacheTtlMs > 0 && (now - this.lastQuotaAt < this.quotaCacheTtlMs)) {
            return this.cachedQuota;
        }
        if (this._quotaPromise) return this._quotaPromise;
        if (this.proxy.enabled) await this.proxy.requireTunnel();
        if (this._quotaPromise) return this._quotaPromise;
        const request = new Promise((resolve) => {
            execFile(this.binary, ['usage', '--json'], { timeout: 6000, cwd: this.workspaceDir, env: this._buildChildEnv(), windowsHide: true }, (error, stdout) => {
                if (this._quotaPromise !== request || error || !stdout) return resolve(null);
                try {
                    const parsed = JSON.parse(String(stdout).trim());
                    const groups = parsed?.command?.data?.groups;
                    if (!Array.isArray(groups)) return resolve(null);
                    const normalized = groups.map(group => ({
                        name: String(group?.name || ''),
                        buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map(bucket => ({
                            id: String(bucket?.id || ''),
                            name: String(bucket?.name || ''),
                            window: String(bucket?.window || ''),
                            remainingFraction: normalizeQuotaFraction(bucket?.remaining_fraction),
                            resetTime: String(bucket?.reset_time || '')
                        }))
                    }));
                    this.cachedQuota = normalized;
                    this.lastQuotaAt = Date.now();
                    this.diagnosticLog.record({
                        level: 'info',
                        category: 'quota',
                        summary: `手动查询官方额度成功（${normalized.length} 个模型池）`
                    });
                    resolve(normalized);
                } catch {
                    resolve(null);
                }
            });
        }).finally(() => {
            if (this._quotaPromise === request) this._quotaPromise = null;
        });
        this._quotaPromise = request;
        return request;
    }

    /**
     * 探测官方 ACP Runtime 状态、授权状态、订阅层级、模型能力与额度摘要。
     * 注意：原生 ACP 协议不提供剩余额度字段，仅在调用方显式传 includeQuota=true（手动查询）时才调用官方 CLI `agy usage --json`。
     * includeQuota=false 时绝不调用 CLI，仅透传进程内已缓存的最近一次手动查询结果。
     */
    async getStatus({ includeQuota = false, refreshModels = false, forceQuota = false } = {}) {
        try {
            await this.ensureConnected();
        } catch (error) {
            const missing = error.code === 'ENOENT';
            return {
                ok: false,
                status: missing ? 'binary_missing' : 'error',
                installed: !missing,
                authenticated: false,
                binary: path.basename(this.binary),
                runtime: null,
                tier: null,
                authMethods: [],
                modelsCount: 0,
                activeSessions: this.sessions.size,
                quota: null,
                error: sanitizeLogText(error.message || '无法连接官方 Antigravity ACP Runtime')
            };
        }

        const now = Date.now();
        const minRefreshCooldown = Math.min(this.probeCooldownMs, 10_000);
        const allowRefresh = refreshModels && (!this._lastRefreshProbeAt || (now - this._lastRefreshProbeAt >= minRefreshCooldown));
        const cooldownExpired = !this.lastProbeAt || (now - this.lastProbeAt >= this.probeCooldownMs);
        const shouldProbeSession = allowRefresh || (!this.cachedModels.length && !this.lastAuthOkAt) || (!this.lastAuthOkAt && cooldownExpired);
        if (shouldProbeSession) {
            if (!this._probePromise) {
                this.lastProbeAt = now;
                if (allowRefresh) this._lastRefreshProbeAt = now;
                this._probePromise = (async () => {
                    const probe = await this._sendRequest('session/new', {
                        cwd: this.workspaceDir,
                        mcpServers: []
                    }, DEFAULT_RPC_TIMEOUT_MS);
                    this._updateMetadataFromSession(probe);
                    await this._closeSessionQuietly(probe?.sessionId);
                })().finally(() => {
                    this._probePromise = null;
                });
            }
            try {
                await this._probePromise;
            } catch (error) {
                if (isAuthError(error)) {
                    this.cachedModels = [];
                    this.cachedTier = null;
                    this.lastAuthOkAt = 0;
                    return {
                        ok: true,
                        status: 'unauthenticated',
                        installed: true,
                        authenticated: false,
                        binary: path.basename(this.binary),
                        runtime: this.agentInfo,
                        capabilities: {
                            image: Boolean(this.agentCapabilities?.promptCapabilities?.image),
                            systemPromptAppend: Boolean(this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append),
                            logout: Boolean(this.agentCapabilities?.auth?.logout)
                        },
                        tier: null,
                        authMethods: this.authMethods,
                        modelsCount: 0,
                        activeSessions: this.sessions.size,
                        quota: null,
                        error: 'Google Antigravity 尚未登录或授权已过期，请点击登录完成官方授权。'
                    };
                }
                return {
                    ok: false,
                    status: 'error',
                    installed: true,
                    authenticated: false,
                    binary: path.basename(this.binary),
                    runtime: this.agentInfo,
                    tier: null,
                    authMethods: this.authMethods,
                    modelsCount: 0,
                    activeSessions: this.sessions.size,
                    quota: null,
                    error: sanitizeLogText(error.message || 'ACP Runtime 探测失败')
                };
            }
        }

        const quota = includeQuota
            ? await this._probeQuotaSummary({ force: Boolean(forceQuota) })
            : this.cachedQuota;
        return {
            ok: true,
            status: 'ready',
            installed: true,
            authenticated: true,
            binary: path.basename(this.binary),
            runtime: this.agentInfo,
            capabilities: {
                image: Boolean(this.agentCapabilities?.promptCapabilities?.image),
                systemPromptAppend: Boolean(this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append),
                logout: Boolean(this.agentCapabilities?.auth?.logout)
            },
            tier: this.cachedTier,
            authMethods: this.authMethods,
            currentModelId: this.cachedCurrentModelId,
            modelsCount: this.cachedModels.length,
            activeSessions: this.sessions.size,
            connectionEpoch: this.connectionEpoch,
            persistedSessions: this.sessions.size,
            sessions: this.listSessions(),
            contextUsage: this.lastContextUsage,
            freshnessHint: this.lastFreshnessHint,
            pendingKeepAliveNow: Boolean(this.promptLayersStore?.pendingKeepAliveNow),
            pendingKeepAliveKeys: [...this.promptLayersStore.pendingKeepAliveKeys],
            pendingTailTrigger: Boolean(this.promptLayersStore?.pendingManualTrigger),
            diagnosticCount: this.diagnosticLog.list({ limit: 1 }).totalAll,
            debugLogging: this.diagnosticLog.isDebugEnabled(),
            quota,
            quotaSource: quota ? 'agy-usage-cli' : '',
            quotaCachedAt: quota ? this.lastQuotaAt : 0,
            error: ''
        };
    }

    listSessions() {
        const list = [];
        for (const [conversationKey, entry] of this.sessions.entries()) {
            if (!entry?.sessionId) continue;
            list.push({
                conversationKey,
                shortSessionId: sanitizeShortSessionId(entry.sessionId),
                modelId: entry.modelId || '',
                thoughtLevel: entry.thoughtLevel || '',
                chatLabel: entry.chatLabel || '',
                loaded: this._isSessionLoaded(conversationKey),
                busy: Boolean(entry.busy),
                contextUsage: entry.contextUsage || null,
                lastTurnAt: entry.lastTurnAt || null,
                updatedAt: entry.updatedAt || 0
            });
        }
        list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        return list;
    }

    async reconnect() {
        this._assertIdle();
        if (this.disposed) throw new Error('ACP Runtime 已关闭');
        this._cleanupProcessState(new Error('用户主动重连 ACP Runtime'), { clearSessions: false });
        this.diagnosticLog.record({
            level: 'info',
            category: 'system',
            summary: '已回收旧 ACP 子进程，准备重新建立连接（已保留会话持久化元信息）'
        });
        await this.ensureConnected();
        return {
            ok: true,
            connectionEpoch: this.connectionEpoch,
            runtime: this.agentInfo,
            persistedSessions: this.sessions.size
        };
    }

    getPromptInspect({ sessionId = '', conversationKey = '', turnId = '' } = {}) {
        const key = String(conversationKey || '').trim();
        const entry = key ? this.sessions.get(key) : null;
        return buildPromptInspectResponse({
            traceStore: this.promptTraceStore,
            brainDir: this._resolveBrainDir(),
            sessionId: String(sessionId || entry?.sessionId || '').trim(),
            conversationKey: key,
            turnId: String(turnId || '').trim(),
            contextUsage: entry?.contextUsage || this.lastContextUsage || null
        });
    }

    getPromptLayers() {
        return this.promptLayersStore.getPayload();
    }

    savePromptLayers(config) {
        const payload = this.promptLayersStore.updateConfig(config);
        this.diagnosticLog.record({
            level: 'info',
            category: 'system',
            summary: `已更新三层提示词编排（AGENTS ${payload.compiled.agentsBytes} B / systemPrompt ${payload.compiled.systemPromptBytes} B / 尾部 ${payload.compiled.tailBytes} B）`
        });
        return payload;
    }

    triggerPromptLayerTail(enabled = true) {
        return this.promptLayersStore.setPendingManualTrigger(Boolean(enabled));
    }

    setKeepAliveNow(enabled = true, conversationKey = '') {
        const res = this.promptLayersStore.setPendingKeepAliveNow(Boolean(enabled), conversationKey);
        this.diagnosticLog.record({
            level: 'info',
            category: 'session',
            summary: res.pendingKeepAliveNow ? '已预约下轮立刻保活（强制刷新一次完整尾注）' : '已取消下轮立刻保活预约'
        });
        return res;
    }

    getUsageDashboard(options = {}) {
        const key = String(options?.conversationKey || '').trim();
        const sessionEntry = key ? this.sessions.get(key) : null;
        let activeSessionId = sessionEntry?.sessionId || '';
        let activeLastTurnAt = sessionEntry?.lastTurnAt || null;
        let activeContextUsage = key ? (sessionEntry?.contextUsage || null) : this.lastContextUsage;
        if (!key && this.sessions.size > 0) {
            let latestEntry = null;
            for (const entry of this.sessions.values()) {
                if (!latestEntry || (entry.updatedAt || 0) > (latestEntry.updatedAt || 0)) {
                    latestEntry = entry;
                }
            }
            if (latestEntry) {
                activeSessionId = latestEntry.sessionId || '';
                activeLastTurnAt = latestEntry.lastTurnAt || null;
                if (latestEntry.contextUsage) activeContextUsage = latestEntry.contextUsage;
            }
        }
        return this.usageLedger.getDashboard({
            period: options?.period,
            modelId: options?.modelId || this.cachedCurrentModelId,
            contextUsage: activeContextUsage,
            activeSessionId,
            activeSessionLastTurnAt: activeLastTurnAt
        });
    }

    clearUsageLedger() {
        const cleared = this.usageLedger.clear();
        this.diagnosticLog.record({
            level: 'info',
            category: 'system',
            summary: `已清空本地 ACP 用量账本（共 ${cleared} 条）`
        });
        return { ok: true, cleared };
    }

    getDiagnosticLogs(options = {}) {
        return {
            ok: true,
            ...this.diagnosticLog.list(options)
        };
    }

    clearDiagnosticLogs() {
        const cleared = this.diagnosticLog.clear();
        return { ok: true, cleared, debugEnabled: this.diagnosticLog.isDebugEnabled() };
    }

    setDiagnosticDebug(enabled) {
        const debugEnabled = this.diagnosticLog.setDebugEnabled(Boolean(enabled));
        return { ok: true, debugEnabled };
    }

    /**
     * 取消正在等待授权码输入的官方 `agy acp --login` 进程。
     */
    cancelInteractiveLogin() {
        const pending = this.pendingLogin;
        if (!pending) return false;
        this.pendingLogin = null;
        clearTimeout(pending.timer);
        this._trackRetiring(pending.child);
        try { pending.child.kill(); } catch { }
        return true;
    }

    /**
     * 无桌面浏览器环境（如 Unraid / Docker / SSH）下启动官方 `agy acp --login` 终端认证流：
     * 捕获官方打印的 Google OAuth 链接返回给前端，等待用户在浏览器完成登录后把授权码或回调 URL 粘贴回官方 stdin。
     * 绝不读取、提取或持久化任何 OAuth Token。
     */
    async _startInteractiveLogin() {
        this.cancelInteractiveLogin();
        if (this.child) {
            const old = this.child;
            this._cleanupProcessState(new Error('切换到官方授权码登录'));
            await waitForExit(old);
        }
        await this.ensureWorkspaceDir();

        const loginSessionId = crypto.randomUUID();
        const child = spawn(this.binary, this.loginArgs.length === 2 && this.loginArgs[0] === 'acp' && this.loginArgs[1] === '--login'
            ? [...this.loginArgs, '--log-file', os.devNull] : this.loginArgs, {
            cwd: this.workspaceDir,
            env: this._buildChildEnv(),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });

        let outputBuffer = '';
        let authUrl = '';
        let exited = false;
        let exitCode = null;
        let exitResolve;
        const exitPromise = new Promise((resolve) => { exitResolve = resolve; });

        const urlPromise = new Promise((resolve, reject) => {
            const startupTimer = setTimeout(() => {
                if (!authUrl) {
                    this._trackRetiring(child);
                    try { child.kill(); } catch { }
                    reject(new Error('启动官方 agy acp --login 超时，未获取到 Google 授权链接'));
                }
            }, 15000);

            const inspectText = (chunk) => {
                if (authUrl) return;
                outputBuffer += chunk.toString('utf8');
                const match = outputBuffer.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
                if (match) {
                    authUrl = match[0].trim();
                    outputBuffer = '';
                    clearTimeout(startupTimer);
                    resolve(authUrl);
                }
            };

            child.stdout.on('data', inspectText);
            child.stderr.on('data', inspectText);
            child.once('error', (error) => {
                clearTimeout(startupTimer);
                reject(error.code === 'ENOENT'
                    ? new Error(`未检测到官方 Antigravity CLI（${this.binary}），请先安装 Google Antigravity CLI`)
                    : new Error(`启动官方 agy acp --login 失败：${sanitizeLogText(error.message)}`));
            });
            child.once('exit', (code, signal) => {
                exited = true;
                exitCode = code;
                clearTimeout(startupTimer);
                exitResolve({ code, signal });
                if (this.pendingLogin?.id === loginSessionId) {
                    clearTimeout(this.pendingLogin.timer);
                    this.pendingLogin = null;
                }
                if (!authUrl) {
                    if (code === 0) {
                        resolve('');
                    } else {
                        reject(new Error(sanitizeLogText(`agy acp --login 异常退出 (code=${code ?? 'null'})`)));
                    }
                }
            });
        });

        const capturedUrl = await urlPromise;
        if (!capturedUrl && exited && exitCode === 0) {
            // 已经处于有效登录状态，直接刷新状态与模型（不自动调用 agy usage CLI 查询额度）
            this._cleanupProcessState(new Error('刷新登录后的 ACP Runtime'));
            this._invalidateQuota();
            this._loginProbe = true;
            const status = await this.getStatus({ includeQuota: false, refreshModels: true });
            return { ok: status.authenticated, methodId: 'oauth-personal', status };
        }

        const ttlTimer = setTimeout(() => {
            if (this.pendingLogin?.id === loginSessionId) {
                this.cancelInteractiveLogin();
            }
        }, DEFAULT_HEADLESS_LOGIN_TTL_MS);

        this.pendingLogin = {
            id: loginSessionId,
            child,
            authUrl: capturedUrl,
            timer: ttlTimer,
            exitPromise
        };

        this.log('[ACP] 当前环境无桌面浏览器，已启动官方 agy acp --login 授权码流程');
        return {
            ok: false,
            needsCodeInput: true,
            loginSessionId,
            authUrl: capturedUrl,
            message: '当前运行环境无桌面浏览器（如 Unraid / Docker），请打开下方官方链接完成 Google 登录，然后将页面显示的授权码或完整回调 URL 粘贴到下方提交。'
        };
    }

    /**
     * 将用户粘贴的授权码或完整回调 URL 原样提交给正在等待 stdin 的官方 `agy acp --login` 进程。
     * 不解析、不记录授权码与任何凭据。
     */
    async completeInteractiveLogin(options = {}) {
        if (this._completingLogin) throw Object.assign(new Error('正在提交授权'), { statusCode: 409 });
        this._completingLogin = true;
        try {
            return await this._completeInteractiveLogin(options);
        } finally {
            this._completingLogin = false;
        }
    }

    async _completeInteractiveLogin({ loginSessionId = '', codeOrUrl = '' } = {}) {
        const pending = this.pendingLogin;
        if (!pending) {
            throw Object.assign(new Error('没有进行中的官方授权流程，请重新点击「登录 Google Antigravity」'), { statusCode: 400 });
        }
        if (pending.id !== String(loginSessionId)) {
            throw Object.assign(new Error('授权会话已过期，请重新点击「登录 Google Antigravity」'), { statusCode: 400 });
        }
        const cleaned = String(codeOrUrl || '').replace(/[\r\n]+/g, '').trim();
        if (!cleaned) {
            throw Object.assign(new Error('请先粘贴 Google 授权页面返回的授权码或完整回调 URL'), { statusCode: 400 });
        }
        if (this.proxy.enabled) await this.proxy.requireTunnel();
        if (this.pendingLogin !== pending || !pending.child?.stdin?.writable) {
            this.cancelInteractiveLogin();
            throw Object.assign(new Error('官方登录进程已结束，请重新点击「登录 Google Antigravity」'), { statusCode: 400 });
        }

        pending.child.stdin.write(`${cleaned}\n`);
        try { pending.child.stdin.end(); } catch { }

        let timer;
        let outcome;
        try {
            outcome = await Promise.race([
                pending.exitPromise,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('等待官方授权确认超时，请重试')), 30000);
                })
            ]);
        } finally {
            clearTimeout(timer);
            if (this.pendingLogin === pending) this.cancelInteractiveLogin();
        }
        if (outcome.code !== 0) {
            throw Object.assign(new Error('官方授权码校验失败，请重新获取授权链接并重试'), { statusCode: 401 });
        }

        // 重启 ACP 常驻进程以加载刚刚由官方 agy 保存的凭据，然后探测状态与模型列表
        this._cleanupProcessState(new Error('重新加载官方授权状态'));
        this.cachedModels = [];
        this.cachedTier = null;
        this._invalidateQuota();
        this.lastAuthOkAt = 0;
        this._lastRefreshProbeAt = 0;
        // 登录完成后仅刷新授权状态与模型，不自动调用 agy usage CLI 查询额度
        const status = await this.getStatus({ includeQuota: false, refreshModels: true });
        return {
            ok: Boolean(status.authenticated),
            status
        };
    }

    /**
     * 触发官方 Antigravity ACP 认证流程（调用原生 ACP authenticate RPC）。
     * 若当前环境无桌面浏览器（如 Unraid Docker），自动切换到官方 `agy acp --login` 授权码引导流。
     */
    async _authenticate({ methodId = 'oauth-personal', forceCodeFlow = false } = {}) {
        if (forceCodeFlow) {
            return this._startInteractiveLogin();
        }
        await this.ensureConnected({ login: true });
        const chosen = String(methodId || 'oauth-personal').trim();
        if (this.authMethods.length && !this.authMethods.some(m => m.id === chosen)) {
            throw Object.assign(new Error(`不支持的官方认证方式：${chosen}`), { statusCode: 400 });
        }

        let authResult;
        try {
            authResult = await this._sendRequest('authenticate', { methodId: chosen }, DEFAULT_AUTH_TIMEOUT_MS);
        } catch (error) {
            if (isNoBrowserError(error) && (chosen === 'oauth-personal' || chosen === 'oauth-business')) {
                return this._startInteractiveLogin();
            }
            throw error;
        }
        // 认证进程不写原始日志，成功后为普通对话恢复运行时日志监测。
        if (this.managedAccount && !this.customArgsProvided) {
            const old = this.child;
            this._cleanupProcessState(new Error('刷新官方登录状态'));
            await waitForExit(old);
        }
        const tier = authResult?._meta?.antigravity?.tier;
        if (tier && typeof tier === 'object') {
            this.cachedTier = { id: String(tier.id || ''), name: String(tier.name || '') };
        }
        // 登录成功后立即探测一次模型清单与状态（不自动调用 agy usage CLI 查询额度）
        this._invalidateQuota();
        this._lastRefreshProbeAt = 0;
        this._loginProbe = true;
        const status = await this.getStatus({ includeQuota: false, refreshModels: true });
        return {
            ok: status.authenticated,
            methodId: chosen,
            status
        };
    }

    /**
     * 调用官方 ACP logout，清理本进程内的会话缓存与模型缓存。
     */
    async logout() {
        this._assertIdle();
        await this.ensureConnected();
        for (const [, entry] of this.sessions.entries()) {
            await this._closeSessionQuietly(entry.sessionId);
        }
        this.sessions.clear();
        this.loadedEpoch.clear();
        this.lastFreshnessHint = null;
        this._persistSessions();
        this.cachedModels = [];
        this.cachedConfigOptions = [];
        this.cachedTier = null;
        this.cachedCurrentModelId = '';
        this._invalidateQuota();
        this.lastAuthOkAt = 0;
        this._lastRefreshProbeAt = 0;

        try {
            await this._sendRequest('logout', {}, 15000);
        } catch (error) {
            if (!isAuthError(error)) throw error;
        }
        this.diagnosticLog.record({
            level: 'info',
            category: 'auth',
            summary: '已退出 Google Antigravity 官方登录态并清理本地会话缓存'
        });
        return { ok: true, authenticated: false };
    }

    /**
     * 获取官方 ACP Runtime 当前账号实际可用的模型列表。
     */
    async listModels({ refresh = false } = {}) {
        const status = await this.getStatus({ refreshModels: refresh || !this.cachedModels.length });
        if (!status.authenticated) {
            const err = new Error(status.error || '请先完成 Google Antigravity 账号授权');
            err.statusCode = status.status === 'unauthenticated' ? 401 : 503;
            err.acpStatus = status.status;
            throw err;
        }
        return {
            models: this.cachedModels,
            currentModelId: this.cachedCurrentModelId,
            configOptions: this.cachedConfigOptions,
            tier: this.cachedTier,
            runtime: this.agentInfo
        };
    }

    /**
     * 重置指定（或全部）对话的 ACP 会话缓存。
     * P1-18：如果目标会话正在生成，先等待串行队列中的在途轮次收尾再关闭，避免中途把在途请求打挂成 -32002。
     */
    async resetSession(conversationKey = '') {
        const key = String(conversationKey || '').trim();
        const doReset = async () => {
            let closed = 0;
            if (key) {
                const entry = this.sessions.get(key);
                if (entry) {
                    this.sessions.delete(key);
                    this.loadedEpoch.delete(key);
                    await this._closeSessionQuietly(entry.sessionId);
                    closed = 1;
                }
            } else {
                for (const [k, entry] of Array.from(this.sessions.entries())) {
                    if (entry.busy) continue;
                    this.sessions.delete(k);
                    this.loadedEpoch.delete(k);
                    await this._closeSessionQuietly(entry.sessionId);
                    closed += 1;
                }
            }
            if (closed > 0) {
                this._persistSessions();
                this.diagnosticLog.record({
                    level: 'info',
                    category: 'session',
                    summary: key ? `已重置对话会话（closed=${closed}）` : `已重置全部空闲会话（共 ${closed} 个）`
                });
            }
            return { ok: true, closed, activeSessions: this.sessions.size };
        };

        if (key && (this._inFlightConversations.has(key) || this.sessions.get(key)?.busy)) {
            await this._turnQueue.catch(() => {});
        }
        return doReset();
    }

    /**
     * 取消正在执行的 ACP 轮次（向官方 Runtime 发送原生 session/cancel 通知）。
     */
    cancelTurn(turnId) {
        const turn = this.activeTurnsById.get(String(turnId || ''));
        if (!turn) return false;
        turn.cancel?.();
        return true;
    }

    async _createConfiguredSession({ systemPrompt, model, reasoningEffort }) {
        const params = {
            cwd: this.workspaceDir,
            mcpServers: []
        };
        const layerSys = this.promptLayersStore.getCompiledSystemPrompt();
        const effectiveSystemPrompt = [String(systemPrompt || '').trim(), layerSys].filter(Boolean).join('\n\n');
        if (effectiveSystemPrompt && this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== false) {
            params._meta = {
                antigravity: {
                    systemPrompt: { append: effectiveSystemPrompt }
                }
            };
        }
        const created = await this._sendRequest('session/new', params, DEFAULT_RPC_TIMEOUT_MS);
        this.promptLayersStore.markSystemPromptApplied();
        this._updateMetadataFromSession(created);
        const sessionId = String(created?.sessionId || '');
        if (!sessionId) throw new Error('ACP Runtime 未返回有效的 sessionId');

        const applied = await this._applyModelAndThought(sessionId, {
            model,
            reasoningEffort,
            currentModelId: created?.models?.currentModelId || '',
            configOptions: created?.configOptions || this.cachedConfigOptions
        });

        return {
            sessionId,
            modelId: applied.modelId,
            thoughtLevel: applied.thoughtLevel
        };
    }

    async _applyModelAndThought(sessionId, { model, reasoningEffort, currentModelId = '', configOptions = [] }) {
        const { targetModelId, targetThoughtLevel } = resolveAcpModelAndThought({
            model,
            reasoningEffort,
            availableModels: this.cachedModels,
            configOptions: configOptions.length ? configOptions : this.cachedConfigOptions
        });

        let activeModelId = currentModelId || this.cachedCurrentModelId;
        if (targetModelId && targetModelId !== activeModelId) {
            await this._sendRequest('session/set_model', {
                sessionId,
                modelId: targetModelId
            }, DEFAULT_RPC_TIMEOUT_MS);
            activeModelId = targetModelId;
        }

        let activeThoughtLevel = '';
        if (targetThoughtLevel) {
            try {
                const res = await this._sendRequest('session/set_config_option', {
                    sessionId,
                    configId: 'thought_level',
                    value: targetThoughtLevel
                }, DEFAULT_RPC_TIMEOUT_MS);
                if (Array.isArray(res?.configOptions)) {
                    this.cachedConfigOptions = res.configOptions;
                }
                activeThoughtLevel = targetThoughtLevel;
            } catch {
                // 个别模型不支持某档 thought_level 时按 Runtime 默认处理，不绕过限制
            }
        }

        return { modelId: activeModelId, thoughtLevel: activeThoughtLevel };
    }

    /**
     * 执行一次用户主动发起的交互式 RP 对话轮次。
     * 支持流式回调 onEvent({ type, ... })、AbortSignal 中断、空闲超时、多轮会话复用与分叉自愈。
     */
    async runChatTurn({
        turnId = crypto.randomUUID(),
        conversationKey = 'default',
        model = '',
        messages = [],
        reasoningEffort = '',
        assistantName = '',
        chatLabel = '',
        resetSession = false,
        sessionPolicy = 'sticky',
        deduplicateTrailingNotes = false,
        bodyTarget = 0,
        trailingDedupMode = '',
        trailingRefreshInterval = 0,
        compatAssistantPrefill = false,
        maxChunkBytes = 0,
        timeoutMs = DEFAULT_CHAT_IDLE_TIMEOUT_MS,
        signal = null,
        onEvent = null
    }) {
        const key = String(conversationKey || 'default').trim().slice(0, 160) || 'default';
        const effectivePolicy = normalizeAcpSessionPolicy(sessionPolicy);
        const effectiveReset = Boolean(resetSession) || effectivePolicy === 'stateless';
        if (this._inFlightConversations.has(key) || this.sessions.get(key)?.busy) {
            throw Object.assign(new Error('当前对话已有正在生成的 ACP 请求，请等待完成或先点击停止生成'), { statusCode: 409 });
        }

        // 同步占位，消除多端并发同会话的 TOCTOU 竞态，并通过单账号串行队列避免并发抢占同一 agy 进程
        this._inFlightConversations.add(key);
        this._pendingTurns += 1;

        const prevTurn = this._turnQueue;
        let releaseQueue;
        this._turnQueue = new Promise((resolve) => { releaseQueue = resolve; });

        try {
            await prevTurn;
            if (signal?.aborted) {
                const abortErr = new Error('已停止生成');
                abortErr.name = 'AbortError';
                abortErr.cancelled = true;
                throw abortErr;
            }

            await this.ensureConnected();
            await this._evictStaleSessions();

            const existing = this.sessions.get(key) || null;
            if (existing?.busy) {
                throw Object.assign(new Error('当前对话已有正在生成的 ACP 请求，请等待完成或先点击停止生成'), { statusCode: 409 });
            }

            const isMainKey = !key.startsWith('aux::');
            const layerTurn = isMainKey
                ? this.promptLayersStore.resolveTurnInjection(key)
                : { tailText: '', tailReason: '', forceKeepAlive: false };

            let plan = planAcpTurn({
                messages,
                sessionPolicy: effectivePolicy,
                previousSession: existing,
                resetSession: effectiveReset,
                deduplicateTrailingNotes: Boolean(deduplicateTrailingNotes),
                bodyTarget,
                trailingDedupMode,
                trailingRefreshInterval,
                forceKeepAlive: layerTurn.forceKeepAlive,
                compatAssistantPrefill: Boolean(compatAssistantPrefill),
                extraTailReminder: layerTurn.tailText
            });
            if (effectivePolicy === 'stateless' && !resetSession) {
                plan.recreateReason = 'stateless';
            }

            const executeWithPlan = async (currentPlan) => {
            const turnStartedAt = Date.now();
            let firstTokenAt = 0;
            let sessionId = currentPlan.sessionId;
            let sessionReused = currentPlan.mode === 'reuse';
            let sessionResumed = false;
            let activeModelId = existing?.modelId || '';
            let activeThoughtLevel = existing?.thoughtLevel || '';
            let latestContextUsage = sessionReused ? (existing?.contextUsage || null) : null;

            if (sessionReused) {
                try {
                    if (!this._isSessionLoaded(key)) {
                        // 跨进程/子进程重启恢复：先调用 session/resume，再强制 set_model 还原绑定模型（坑 1）
                        const resumed = await this._sendRequest('session/resume', {
                            sessionId,
                            cwd: this.workspaceDir,
                            mcpServers: []
                        }, DEFAULT_RPC_TIMEOUT_MS);
                        if (resumed?.sessionId) sessionId = String(resumed.sessionId);
                        this._updateMetadataFromSession(resumed);
                        this._markSessionLoaded(key);
                        sessionResumed = true;
                        const resumedModel = resumed?.models?.currentModelId || '';
                        const applied = await this._applyModelAndThought(sessionId, {
                            model: model || activeModelId,
                            reasoningEffort: reasoningEffort || activeThoughtLevel,
                            currentModelId: resumedModel,
                            configOptions: resumed?.configOptions || this.cachedConfigOptions
                        });
                        activeModelId = applied.modelId;
                        activeThoughtLevel = applied.thoughtLevel;
                        this.diagnosticLog.record({
                            level: 'info',
                            category: 'session',
                            summary: `跨重启恢复 ACP 会话成功并还原模型 ${activeModelId || 'default'}`,
                            meta: {
                                model: activeModelId,
                                shortSessionId: sanitizeShortSessionId(sessionId)
                            }
                        });
                    } else {
                        const applied = await this._applyModelAndThought(sessionId, {
                            model,
                            reasoningEffort,
                            currentModelId: activeModelId,
                            configOptions: this.cachedConfigOptions
                        });
                        activeModelId = applied.modelId;
                        activeThoughtLevel = applied.thoughtLevel;
                    }
                } catch (error) {
                    if (isSessionNotFoundError(error) || !this._isSessionLoaded(key)) {
                        this.sessions.delete(key);
                        this.loadedEpoch.delete(key);
                        sessionReused = false;
                        sessionResumed = false;
                        latestContextUsage = null;
                        currentPlan = planAcpTurn({
                            messages,
                            sessionPolicy: effectivePolicy,
                            previousSession: null,
                            resetSession: true,
                            deduplicateTrailingNotes: Boolean(deduplicateTrailingNotes),
                            bodyTarget,
                            trailingDedupMode,
                            trailingRefreshInterval,
                            compatAssistantPrefill: Boolean(compatAssistantPrefill),
                            extraTailReminder: layerTurn.tailText
                        });
                        currentPlan.recreateReason = 'session_expired';
                    } else {
                        throw error;
                    }
                }
            }

            // 在最终确定增量/全量计划后再计算分片计划，确保 resume 失败降级为全量时同样经过 180KB 安全分片守卫
            const primaryTextBlock = Array.isArray(currentPlan.promptBlocks)
                ? currentPlan.promptBlocks.find(b => b?.type === 'text')
                : null;
            const otherPromptBlocks = Array.isArray(currentPlan.promptBlocks)
                ? currentPlan.promptBlocks.filter(b => b !== primaryTextBlock)
                : [];
            const primaryPromptText = String(primaryTextBlock?.text || '');
            const chunkPlan = planAcpPromptChunks(primaryPromptText, {
                ...(Number(maxChunkBytes) > 0 ? { maxChunkBytes: Number(maxChunkBytes) } : {}),
                contextSizeTokens: (existing?.contextUsage?.size || this.lastContextUsage?.size || 0),
                currentContextUsedTokens: sessionReused ? (existing?.contextUsage?.used || 0) : 0
            });
            if (chunkPlan.status === 'rejected') {
                const tooLargeErr = Object.assign(new Error(chunkPlan.message), {
                    statusCode: 413,
                    code: ACP_PROMPT_TOO_LARGE_ERROR_CODE
                });
                const classified = classifyAcpError(tooLargeErr);
                this.diagnosticLog.record({
                    level: 'error',
                    category: 'guard',
                    summary: `单轮输入超过安全上限已拦截（${Math.round(chunkPlan.totalBytes / 1024)} KB）`,
                    errorCode: classified.errorCode,
                    errorExplanation: classified.explanation,
                    meta: {
                        reason: chunkPlan.reason,
                        totalBytes: chunkPlan.totalBytes,
                        estimatedTokens: chunkPlan.estimatedTokens
                    }
                });
                throw tooLargeErr;
            }

            if (!sessionReused) {
                if (existing?.sessionId) {
                    this.sessions.delete(key);
                    this.loadedEpoch.delete(key);
                    await this._closeSessionQuietly(existing.sessionId);
                }
                const created = await this._createConfiguredSession({
                    systemPrompt: currentPlan.sessionSystemPrompt !== undefined
                        ? currentPlan.sessionSystemPrompt
                        : currentPlan.systemPrompt,
                    model,
                    reasoningEffort
                });
                sessionId = created.sessionId;
                activeModelId = created.modelId;
                activeThoughtLevel = created.thoughtLevel;
                this._markSessionLoaded(key);
            }

            const sessionEntry = {
                sessionId,
                systemHash: currentPlan.systemHash,
                modelId: activeModelId,
                thoughtLevel: activeThoughtLevel,
                chatLabel: sanitizeChatLabel(chatLabel || assistantName || existing?.chatLabel || ''),
                confirmedPrefixCount: existing?.confirmedPrefixCount || 0,
                confirmedPrefixHash: existing?.confirmedPrefixHash || '',
                sentSystemNoteHashes: existing?.sentSystemNoteHashes instanceof Set
                    ? new Set(existing.sentSystemNoteHashes)
                    : new Set(existing?.sentSystemNoteHashes || []),
                reuseTurnsSinceTrailingRefresh: Number(existing?.reuseTurnsSinceTrailingRefresh) || 0,
                contextUsage: latestContextUsage,
                lastTurnAt: existing?.lastTurnAt || null,
                updatedAt: Date.now(),
                busy: true
            };
            this.sessions.set(key, sessionEntry);

            onEvent?.({
                type: 'session',
                turnId,
                sessionId,
                reused: sessionReused,
                modelId: activeModelId,
                recreateReason: currentPlan.recreateReason || (sessionReused ? 'reuse' : 'first_turn')
            });

            if (chunkPlan.status === 'chunked') {
                this.diagnosticLog.record({
                    level: 'info',
                    category: 'diff',
                    summary: `输入超过单轮上限，已按四级语义边界分 ${chunkPlan.chunkCount} 片送入（${Math.round(chunkPlan.totalBytes / 1024)} KB）`,
                    meta: {
                        model: activeModelId,
                        chunkCount: chunkPlan.chunkCount,
                        totalBytes: chunkPlan.totalBytes,
                        turnMode: sessionReused ? 'incremental' : 'full'
                    }
                });
                onEvent?.({
                    type: 'chunked',
                    chunkCount: chunkPlan.chunkCount,
                    totalBytes: chunkPlan.totalBytes,
                    message: chunkPlan.noticeMessage
                });
            }

            let fullText = '';
            let fullReasoning = '';
            let softErrorText = '';
            let suppressChunkOutput = false;
            let cancelSent = false;
            let timedOut = false;
            let idleTimer = null;
            let cancelGraceTimer = null;
            let logWatchTimer = null;
            let safetyTimer = null;
            let forceSettlePrompt = null;
            let logStartOffset = 0;
            if (this.logFilePath) {
                try { logStartOffset = fsSync.statSync(this.logFilePath).size; } catch { logStartOffset = 0; }
            }
            const idleLimit = Math.max(5000, Number(timeoutMs) || DEFAULT_CHAT_IDLE_TIMEOUT_MS);

            const sendCancel = () => {
                if (cancelSent) return;
                cancelSent = true;
                try {
                    this._sendNotification('session/cancel', { sessionId });
                } catch { }
                // 若 Runtime 在收到 session/cancel 后仍未及时结束 session/prompt，
                // 宽限期满后强制结束本轮并回收僵死子进程，避免后台残留 429 死循环与 _turnQueue 永久卡死。
                clearTimeout(cancelGraceTimer);
                cancelGraceTimer = setTimeout(() => {
                    forceSettlePrompt?.({ stopReason: 'cancelled', _forcedCancel: true });
                }, ACP_LOG_SAFETY_BLOCK_RE.test(softErrorText)
                    ? Math.min(250, this.cancelGraceTimeoutMs) : this.cancelGraceTimeoutMs);
            };

            const touchIdleTimer = () => {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                    timedOut = true;
                    sendCancel();
                }, idleLimit);
            };

            const onAbort = () => sendCancel();
            if (signal?.aborted) sendCancel();
            else signal?.addEventListener('abort', onAbort, { once: true });

            const turnRecord = {
                turnId,
                sessionId,
                cancel: sendCancel,
                onUpdate: (update) => {
                    touchIdleTimer();
                    const kind = update?.sessionUpdate;
                    if (kind === 'agent_message_chunk') {
                        const text = typeof update.content?.text === 'string' ? update.content.text : '';
                        if (text) {
                            if (isThirdPartySystemNoticeChunk(text)) {
                                this.diagnosticLog.record({
                                    level: 'warn',
                                    category: 'guard',
                                    summary: '已过滤第三方插件注入的尾部系统提醒片段'
                                });
                                return;
                            }
                            if (!fullText && !softErrorText && (ACP_SOFT_ERROR_RE.test(text) ||
                                /^\s*(?:A response attempt|response) was blocked by content safety filters/i.test(text))) {
                                softErrorText = text.trim();
                                // 立即取消，防止 agy 内部连续重试数分钟拖死请求
                                sendCancel();
                                return;
                            }
                            if (softErrorText) {
                                if (softErrorText.length < 400) softErrorText += text;
                                return;
                            }
                            if (suppressChunkOutput) return;
                            if (!firstTokenAt) firstTokenAt = Date.now();
                            fullText += text;
                            onEvent?.({ type: 'text', text });
                        }
                    } else if (kind === 'agent_thought_chunk') {
                        const text = typeof update.content?.text === 'string' ? update.content.text : '';
                        if (text) {
                            if (suppressChunkOutput) return;
                            if (!firstTokenAt) firstTokenAt = Date.now();
                            fullReasoning += text;
                            onEvent?.({ type: 'thought', text });
                        }
                    } else if (kind === 'usage_update') {
                        latestContextUsage = {
                            used: Number(update.used) || 0,
                            size: Number(update.size) || 0
                        };
                        sessionEntry.contextUsage = latestContextUsage;
                        this.lastContextUsage = latestContextUsage;
                        onEvent?.({
                            type: 'context_usage',
                            used: latestContextUsage.used,
                            size: latestContextUsage.size
                        });
                    }
                }
            };

            this.activeTurnsBySession.set(sessionId, turnRecord);
            this.activeTurnsById.set(turnId, turnRecord);
            touchIdleTimer();

            // 监控官方 agy 日志：一旦上游连续 2 次返回 429/模型不可用重试循环或明确触发内容安全拦截，
            // 立即快速失败并取消重试，避免 agy 在后台无声重试数分钟甚至陷入死循环。
            if (this.logFilePath) {
                let lastCheckedSize = logStartOffset;
                logWatchTimer = setInterval(() => {
                    if (softErrorText || cancelSent) return;
                    try {
                        const stat = fsSync.statSync(this.logFilePath);
                        if (stat.size < lastCheckedSize) logStartOffset = 0;
                        if (stat.size === lastCheckedSize || stat.size <= logStartOffset) return;
                        const readLen = Math.min(stat.size - logStartOffset, 65536);
                        const fd = fsSync.openSync(this.logFilePath, 'r');
                        const buf = Buffer.alloc(readLen);
                        try {
                            fsSync.readSync(fd, buf, 0, readLen, stat.size - readLen);
                        } finally {
                            fsSync.closeSync(fd);
                        }
                        const delta = buf.toString('utf8');
                        lastCheckedSize = stat.size;
                        const signalHit = detectAcpLogAbortSignal(delta, { allowSafetyCheck: !fullText });
                        if (signalHit) {
                            softErrorText = signalHit.message;
                            if (signalHit.kind === 'content_safety') {
                                this.log('[ACP upstream] 检测到上游内容安全过滤拦截，立即结束等待');
                            } else if (signalHit.kind === 'model_unavailable_loop') {
                                this.log('[ACP upstream] 检测到上游 Model unavailable 重试循环，快速中止避免卡死');
                            } else {
                                this.log('[ACP upstream] 检测到上游连续 429 重试循环，快速中止避免卡死');
                            }
                            sendCancel();
                        }
                    } catch {
                        // 日志读取异常不影响主流程
                    }
                }, Math.min(150, this.logWatchIntervalMs));
            }

            try {
                const prevTranscriptLines = await this._countTranscriptLines(sessionId);
                const hasSafetyError = watchTranscriptSafety(this._resolveSessionTranscriptPath(sessionId));
                const checkSafety = () => {
                    if (cancelSent || softErrorText || !hasSafetyError()) return;
                    softErrorText = 'A response attempt was blocked by content safety filters';
                    this.log('[ACP upstream] 会话记录出现内容安全拦截，取消本轮请求');
                    sendCancel();
                };
                safetyTimer = setInterval(checkSafety, 100);
                const sendPromptWithRace = async (promptBlocks) => {
                    const forceCancelPromise = new Promise((resolve) => {
                        forceSettlePrompt = resolve;
                    });
                    const promptRpcPromise = this._sendRequest('session/prompt', {
                        sessionId,
                        prompt: promptBlocks
                    }, 0);
                    promptRpcPromise.catch(() => {});
                    try {
                        const result = await Promise.race([promptRpcPromise, forceCancelPromise]);
                        checkSafety();
                        return result;
                    } catch (err) {
                        checkSafety();
                        if (softErrorText) throw classifyAcpSoftError(softErrorText);
                        throw err;
                    }
                };

                let promptResult = null;
                if (chunkPlan.status === 'chunked') {
                    for (let idx = 0; idx < chunkPlan.chunks.length; idx += 1) {
                        const chunk = chunkPlan.chunks[idx];
                        suppressChunkOutput = !chunk.isFinal;
                        const chunkBlocks = chunk.isFinal
                            ? [{ type: 'text', text: chunk.framedText }, ...otherPromptBlocks]
                            : [{ type: 'text', text: chunk.framedText }];
                        promptResult = await sendPromptWithRace(chunkBlocks);
                        if (promptResult?._forcedCancel || softErrorText || timedOut || cancelSent || signal?.aborted) {
                            break;
                        }
                    }
                    suppressChunkOutput = false;
                } else {
                    promptResult = await sendPromptWithRace(currentPlan.promptBlocks);
                }

                clearInterval(safetyTimer);
                clearInterval(logWatchTimer);
                if (promptResult?._forcedCancel) {
                    // 关键熔断：若 agy 子进程无视 session/cancel（例如上游 429 死循环或进程卡死），
                    // 必须强制终止并清理旧进程，杜绝后台继续空转重试与 pendingRequests 泄漏；
                    // 下一轮请求会由 ensureConnected() 自动拉起全新干净的 agy 进程。
                    this.log('[ACP] Runtime 未在宽限期内响应 session/cancel，强制终止并回收子进程以阻断后台重试循环');
                    this._cleanupProcessState(new Error('ACP Runtime 取消超时，已强制回收进程'));
                }

                if (softErrorText) {
                    throw classifyAcpSoftError(softErrorText);
                }

                if (timedOut) {
                    const err = new Error('Antigravity ACP 响应超时，请稍后重试');
                    err.name = 'TimeoutError';
                    err.statusCode = 504;
                    throw err;
                }

                const upstreamStopReason = typeof promptResult?.stopReason === 'string' ? promptResult.stopReason.trim() : '';
                const cancelledTurn = upstreamStopReason === 'cancelled' || cancelSent || Boolean(signal?.aborted);
                const stopReason = upstreamStopReason || (cancelledTurn ? 'cancelled' : 'end_turn');
                const usage = await this._enrichUsageFromTranscript(sessionId, prevTranscriptLines, promptResult?.usage);
                if (usage && !cancelledTurn) onEvent?.({ type: 'usage', usage });

                if (cancelledTurn) {
                    // 被中止的轮次可能留下半截会话历史，下次重建确保上下文干净；且绝不覆盖上一轮有效缓存统计
                    this.sessions.delete(key);
                    this.loadedEpoch.delete(key);
                    this._persistSessions();
                    await this._closeSessionQuietly(sessionId);
                    this.diagnosticLog.record({
                        level: 'info',
                        category: 'turn',
                        summary: `轮次已取消（模型 ${activeModelId || 'unknown'}）`,
                        meta: {
                            model: activeModelId,
                            shortSessionId: sanitizeShortSessionId(sessionId)
                        }
                    });
                    const abortErr = new Error('已停止生成');
                    abortErr.name = 'AbortError';
                    abortErr.cancelled = true;
                    abortErr.partial = { content: fullText, reasoning: fullReasoning, usage, stopReason: 'cancelled' };
                    throw abortErr;
                }

                const completedAt = Date.now();
                const elapsedMs = Math.max(0, completedAt - turnStartedAt);
                const ttftMs = firstTokenAt > 0 ? Math.max(0, firstTokenAt - turnStartedAt) : null;
                const generationMs = firstTokenAt > 0 ? Math.max(0, completedAt - firstTokenAt) : null;

                const cachedReadTokens = Number(usage?.prompt_tokens_details?.cached_tokens) || 0;
                const cachedWriteTokens = Number(usage?.prompt_tokens_details?.cache_write_tokens) || 0;
                const uncachedInputTokens = Math.max(0, (Number(usage?.prompt_tokens) || 0) - cachedReadTokens);
                const outputTokens = Number(usage?.completion_tokens) || 0;
                const thoughtTokens = Number(usage?.completion_tokens_details?.reasoning_tokens) || 0;
                const totalTokens = Number(usage?.total_tokens) || (uncachedInputTokens + cachedReadTokens + outputTokens);
                const tokensPerSec = computeTokensPerSec(outputTokens, thoughtTokens, generationMs, elapsedMs);
                const turnMode = sessionReused ? 'incremental' : 'full';
                const sessionRecreated = !sessionReused;
                const recreateReason = currentPlan.recreateReason || (sessionReused ? 'reuse' : 'first_turn');
                const prefixChanged = Boolean(currentPlan.prefixChanged);
                const chunkCount = chunkPlan.status === 'chunked' ? chunkPlan.chunkCount : 1;
                const shortSessionId = sanitizeShortSessionId(sessionId);

                // 一次性辅助任务（aux::*）或 stateless 模式不缓存会话，完成后立即回收避免 sessions Map 无限增长。
                if (key.startsWith('aux::') || effectivePolicy === 'stateless') {
                    this.sessions.delete(key);
                    this.loadedEpoch.delete(key);
                    await this._closeSessionQuietly(sessionId);
                    this._persistSessions();
                } else {
                    // 正常完成：推进前缀指纹，供下一轮无缝续聊并原子持久化元信息
                    const nextPrefix = computeNextConfirmedPrefix({
                        sessionPolicy: effectivePolicy,
                        dialogueEntries: currentPlan.dialogueEntries,
                        assistantText: fullText,
                        assistantName
                    });
                    sessionEntry.confirmedPrefixCount = nextPrefix.confirmedPrefixCount;
                    sessionEntry.confirmedPrefixHash = nextPrefix.confirmedPrefixHash;
                    sessionEntry.sentSystemNoteHashes = currentPlan.sentSystemNoteHashes instanceof Set
                        ? currentPlan.sentSystemNoteHashes
                        : new Set(currentPlan.sentSystemNoteHashes || []);
                    sessionEntry.reuseTurnsSinceTrailingRefresh = Number(currentPlan.reuseTurnsSinceTrailingRefresh) || 0;
                    sessionEntry.contextUsage = latestContextUsage;
                    sessionEntry.lastTurnAt = completedAt;
                    sessionEntry.updatedAt = completedAt;
                    sessionEntry.busy = false;
                    this._persistSessions();
                }

                // 仅在轮次成功后推进三层提示词尾部计数与立刻保活预约复位
                if (isMainKey) {
                    this.promptLayersStore.commitTurn(key, {
                        injectedTail: Boolean(layerTurn.tailText),
                        consumedKeepAlive: Boolean(layerTurn.forceKeepAlive)
                    });
                }

                // 写入纯内存提示词检视环形缓冲（绝不落盘、绝不进日志）
                this.promptTraceStore.record({
                    sessionId,
                    conversationKey: key,
                    turnId,
                    mode: turnMode,
                    recreateReason,
                    ts: completedAt,
                    model: activeModelId,
                    rawTokens: estimateRawMessagesTokens(messages),
                    promptBlocks: currentPlan.promptBlocks,
                    actualInputTokens: uncachedInputTokens,
                    cacheReadTokens: cachedReadTokens,
                    outputTokens,
                    chunkCount,
                    promptBytes: chunkPlan.totalBytes,
                    thought: fullReasoning,
                    reply: fullText
                });

                const freshnessHint = evaluateSessionFreshness({
                    policy: effectivePolicy,
                    contextUsage: latestContextUsage,
                    recreateReason,
                    now: completedAt
                });
                this.lastFreshnessHint = freshnessHint;

                if (usage || !key.startsWith('aux::')) {
                    this.usageLedger.append({
                        ts: completedAt,
                        modelId: activeModelId,
                        sessionId,
                        chatLabel: chatLabel || assistantName || (key.startsWith('aux::') ? '辅助任务' : key),
                        inputTokens: uncachedInputTokens,
                        cachedReadTokens,
                        cachedWriteTokens,
                        outputTokens,
                        thoughtTokens,
                        totalTokens,
                        ttftMs,
                        generationMs,
                        elapsedMs,
                        contextUsed: latestContextUsage?.used ?? null,
                        contextSize: latestContextUsage?.size ?? null,
                        turnMode,
                        sessionRecreated,
                        prefixChanged,
                        recreateReason,
                        stopReason,
                        chunkCount,
                        promptBytes: chunkPlan.totalBytes
                    });
                }

                const hitRate = computeCacheHitRate(uncachedInputTokens, cachedReadTokens);
                this.diagnosticLog.record({
                    level: 'info',
                    category: 'turn',
                    summary: `${sessionReused ? '增量续聊' : '新建会话'} ${activeModelId || 'default'} · ${outputTokens}出/${cachedReadTokens}缓${hitRate !== null ? ` (${hitRate}%)` : ''}${ttftMs !== null ? ` · TTFT ${ttftMs}ms` : ''}`,
                    meta: {
                        model: activeModelId,
                        turnMode,
                        recreateReason,
                        shortSessionId,
                        ...(ttftMs !== null ? { ttftMs } : {}),
                        ...(tokensPerSec !== null ? { tokensPerSec } : {}),
                        ...(hitRate !== null ? { cacheHitRate: hitRate } : {}),
                        ...(chunkCount > 1 ? { chunkCount } : {})
                    }
                });
                this.diagnosticLog.recordDebug(() => ({
                    category: 'diff',
                    summary: `Turn 详情: mode=${turnMode} reason=${recreateReason} promptBytes=${chunkPlan.totalBytes} chunks=${chunkCount} elapsedMs=${elapsedMs}`,
                    meta: {
                        model: activeModelId,
                        shortSessionId,
                        promptBytes: chunkPlan.totalBytes,
                        chunkCount,
                        elapsedMs,
                        ...(generationMs !== null ? { generationMs } : {}),
                        ...(latestContextUsage ? { contextUsed: latestContextUsage.used, contextSize: latestContextUsage.size } : {})
                    }
                }));

                return {
                    turnId,
                    sessionId,
                    shortSessionId,
                    sessionReused,
                    sessionResumed,
                    modelId: activeModelId,
                    content: fullText,
                    reasoning: fullReasoning,
                    usage,
                    stopReason,
                    ttftMs,
                    generationMs,
                    elapsedMs,
                    tokensPerSec,
                    contextUsage: latestContextUsage,
                    freshnessHint,
                    turnMode,
                    sessionRecreated,
                    recreateReason,
                    prefixChanged,
                    chunkCount,
                    promptBytes: chunkPlan.totalBytes
                };
            } catch (error) {
                sessionEntry.busy = false;
                if (!error?.cancelled) {
                    // 出错的会话不再复用，防止损坏后续上下文
                    this.sessions.delete(key);
                    this.loadedEpoch.delete(key);
                    this._persistSessions();
                    await this._closeSessionQuietly(sessionId);
                    const classified = classifyAcpError(error);
                    this.diagnosticLog.record({
                        level: 'error',
                        category: 'error',
                        summary: `轮次失败 (${activeModelId || 'unknown'}): ${classified.userMessage}`,
                        errorCode: classified.errorCode,
                        errorExplanation: classified.explanation,
                        meta: {
                            model: activeModelId,
                            httpStatus: classified.httpStatus,
                            shortSessionId: sanitizeShortSessionId(sessionId)
                        }
                    });
                }
                if (isAuthError(error)) {
                    this.lastAuthOkAt = 0;
                    error.statusCode = 401;
                }
                throw error;
            } finally {
                clearTimeout(idleTimer);
                clearTimeout(cancelGraceTimer);
                clearInterval(logWatchTimer);
                clearInterval(safetyTimer);
                forceSettlePrompt = null;
                signal?.removeEventListener('abort', onAbort);
                this.activeTurnsBySession.delete(sessionId);
                this.activeTurnsById.delete(turnId);
            }
        };

            try {
                return await executeWithPlan(plan);
            } catch (error) {
                // 如果复用旧会话时 Runtime 重启或会话失效，自动重建新会话再尝试一次（仅当未输出且未中止）
                if (plan.mode === 'reuse' && isSessionNotFoundError(error) && !signal?.aborted) {
                    this.sessions.delete(key);
                    const freshPlan = planAcpTurn({
                        messages,
                        previousSession: null,
                        resetSession: true,
                        deduplicateTrailingNotes: Boolean(deduplicateTrailingNotes),
                        bodyTarget,
                        trailingDedupMode,
                        trailingRefreshInterval,
                        compatAssistantPrefill: Boolean(compatAssistantPrefill),
                        extraTailReminder: layerTurn.tailText
                    });
                    freshPlan.recreateReason = 'session_expired';
                    return await executeWithPlan(freshPlan);
                }
                throw error;
            }
        } finally {
            this._inFlightConversations.delete(key);
            this._pendingTurns = Math.max(0, this._pendingTurns - 1);
            this.lastActivityAt = Date.now();
            releaseQueue();
        }
    }

    async dispose() {
        this.disposed = true;
        this.cancelInteractiveLogin();
        if (this.persistSessions) {
            // 持久化会话元信息且不关闭远端会话，使空闲回收或进程重启后可通过 session/resume 恢复缓存
            this._persistSessions();
        } else {
            for (const [, entry] of this.sessions.entries()) {
                await this._closeSessionQuietly(entry.sessionId);
            }
        }
        this.sessions.clear();
        this.loadedEpoch.clear();
        this._cleanupProcessState(new Error('ACP Runtime 已关闭'), { clearSessions: true });
        await this._waitForRetiring();
    }
}
