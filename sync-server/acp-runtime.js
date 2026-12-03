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
import path from 'node:path';
import crypto from 'node:crypto';
import {
    computeNextConfirmedPrefix,
    normalizeAcpUsage,
    planAcpTurn,
    resolveAcpModelAndThought
} from './acp-message-adapter.js';

const PROTOCOL_VERSION = 1;
const CLIENT_INFO = { name: 'RPHub', version: '2.0.3' };
const MAX_CACHED_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_INIT_TIMEOUT_MS = 15000;
const DEFAULT_RPC_TIMEOUT_MS = 30000;
const DEFAULT_AUTH_TIMEOUT_MS = 180000;
const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 120000;

// 脱敏日志：防止任何意外的 token/bearer/key 字符串落入控制台。
export const sanitizeLogText = (value, maxLen = 400) => {
    const text = String(value ?? '')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
        .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '[REDACTED_OAUTH_TOKEN]')
        .replace(/\b1\/\/[A-Za-z0-9._-]{10,}/g, '[REDACTED_REFRESH_TOKEN]')
        .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]')
        .replace(/("?(?:access_token|refresh_token|id_token|api_key|apiKey|authorization)"?\s*[:=]\s*"?)[^",\s}]+/gi, '$1[REDACTED]');
    return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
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
    return ['acp', '--stdio', '--include-default-customizations=false'];
};

export class AcpRuntimeBridge {
    constructor(options = {}) {
        this.binary = options.binary || resolveDefaultBinary();
        this.args = parseConfiguredArgs(options.args);
        this.dataDir = options.dataDir || process.env.DATA_DIR || os.tmpdir();
        this.workspaceDir = options.workspaceDir || path.join(this.dataDir, 'acp-workspace');
        this.log = typeof options.log === 'function' ? options.log : (...args) => console.log(new Date().toISOString(), ...args);
        this.enableUsageCli = options.enableUsageCli ?? !process.env.ACP_ARGS_JSON;

        this.child = null;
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

        // 对话会话缓存：conversationKey -> { sessionId, systemHash, modelId, thoughtLevel, confirmedPrefixCount, confirmedPrefixHash, updatedAt, busy }
        this.sessions = new Map();
        // 活跃轮次监听：sessionId -> { turnId, onUpdate, cancel }
        this.activeTurnsBySession = new Map();
        this.activeTurnsById = new Map();
        this.disposed = false;
    }

    async ensureWorkspaceDir() {
        await fs.mkdir(this.workspaceDir, { recursive: true });
        return this.workspaceDir;
    }

    isProcessAlive() {
        return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    }

    async ensureConnected() {
        if (this.disposed) throw new Error('ACP Runtime 已关闭');
        if (this.initialized && this.isProcessAlive()) return;
        if (this.initPromise) return this.initPromise;

        this.initPromise = (async () => {
            await this.ensureWorkspaceDir();
            this._cleanupProcessState(new Error('重新初始化 ACP Runtime'));

            let child;
            try {
                child = spawn(this.binary, this.args, {
                    cwd: this.workspaceDir,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true
                });
            } catch (error) {
                const err = new Error(`无法启动官方 Antigravity ACP Runtime (${this.binary}): ${error.message}`);
                err.code = error.code || 'ACP_SPAWN_FAILED';
                throw err;
            }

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

            child.stdout.on('data', (chunk) => this._handleStdoutChunk(chunk));
            child.stderr.on('data', (chunk) => {
                const line = sanitizeLogText(chunk.toString('utf8').trim(), 300);
                if (line && process.env.ACP_DEBUG === '1') {
                    this.log('[ACP stderr]', line);
                }
            });
            child.on('exit', (code, signal) => {
                const reason = new Error(`Antigravity ACP Runtime 已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
                reason.code = 'ACP_PROCESS_EXITED';
                if (this.child === child) {
                    this.child = null;
                    this.initialized = false;
                }
                this._rejectAllPending(reason);
                this.sessions.clear();
            });

            const initResult = await Promise.race([
                this._sendRequest('initialize', {
                    protocolVersion: PROTOCOL_VERSION,
                    clientCapabilities: {},
                    clientInfo: CLIENT_INFO
                }, DEFAULT_INIT_TIMEOUT_MS),
                spawnErrorPromise
            ]);

            if (spawnError) throw spawnError;

            this.initialized = true;
            this.agentInfo = initResult?.agentInfo || { name: 'Antigravity ACP Server', version: '' };
            this.agentCapabilities = initResult?.agentCapabilities || {};
            this.authMethods = Array.isArray(initResult?.authMethods) ? initResult.authMethods : [];
            this.log(`[ACP] 已连接 ${this.agentInfo.name || 'Antigravity ACP'} ${this.agentInfo.version || ''}`.trim());
        })();

        try {
            await this.initPromise;
        } finally {
            this.initPromise = null;
        }
    }

    _cleanupProcessState(reason) {
        if (this.child) {
            const old = this.child;
            this.child = null;
            try { old.kill(); } catch { }
        }
        this.initialized = false;
        this._rejectAllPending(reason);
        this.sessions.clear();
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
        if (!this.isProcessAlive() || !this.child?.stdin?.writable) {
            throw Object.assign(new Error('Antigravity ACP Runtime 未运行'), { code: 'ACP_NOT_RUNNING' });
        }
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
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
                const err = new Error(sanitizeLogText(msg.error.message || 'ACP Runtime 返回错误', 500));
                err.code = msg.error.code;
                err.data = msg.error.data;
                pending.reject(err);
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        // 2. ACP 服务端主动发来的请求（权限询问、文件读写、终端命令等）
        // 合规与安全护栏：RP 聊天模式严禁执行本机文件操作或终端命令，全部拒绝。
        if (msg.id !== undefined && msg.method) {
            if (msg.method === 'session/request_permission') {
                this.log('[ACP] 拦截并拒绝来自 Runtime 的工具权限请求（RP 纯文本模式）');
                try {
                    this._writeJsonRpc({
                        jsonrpc: '2.0',
                        id: msg.id,
                        result: { outcome: { outcome: 'cancelled' } }
                    });
                } catch { }
                return;
            }
            try {
                this._writeJsonRpc({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: `Method not enabled in RPHub interactive RP client: ${msg.method}` }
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

    async _probeQuotaSummary() {
        if (!this.enableUsageCli) return null;
        return new Promise((resolve) => {
            execFile(this.binary, ['usage', '--json'], { timeout: 6000, windowsHide: true }, (error, stdout) => {
                if (error || !stdout) return resolve(null);
                try {
                    const parsed = JSON.parse(String(stdout).trim());
                    const groups = parsed?.command?.data?.groups;
                    if (!Array.isArray(groups)) return resolve(null);
                    resolve(groups.map(group => ({
                        name: String(group?.name || ''),
                        buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map(bucket => ({
                            id: String(bucket?.id || ''),
                            name: String(bucket?.name || ''),
                            window: String(bucket?.window || ''),
                            remainingFraction: Number(bucket?.remaining_fraction),
                            resetTime: String(bucket?.reset_time || '')
                        }))
                    })));
                } catch {
                    resolve(null);
                }
            });
        });
    }

    /**
     * 探测官方 ACP Runtime 状态、授权状态、订阅层级、模型能力与额度摘要。
     */
    async getStatus({ includeQuota = false, refreshModels = false } = {}) {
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

        const shouldProbeSession = refreshModels || !this.cachedModels.length || !this.lastAuthOkAt;
        if (shouldProbeSession) {
            try {
                const probe = await this._sendRequest('session/new', {
                    cwd: this.workspaceDir,
                    mcpServers: []
                }, DEFAULT_RPC_TIMEOUT_MS);
                this._updateMetadataFromSession(probe);
                await this._closeSessionQuietly(probe?.sessionId);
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

        const quota = includeQuota ? await this._probeQuotaSummary() : null;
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
            quota,
            error: ''
        };
    }

    /**
     * 触发官方 Antigravity ACP 认证流程（调用原生 ACP authenticate RPC）。
     */
    async authenticate({ methodId = 'oauth-personal' } = {}) {
        await this.ensureConnected();
        const chosen = String(methodId || 'oauth-personal').trim();
        if (this.authMethods.length && !this.authMethods.some(m => m.id === chosen)) {
            throw Object.assign(new Error(`不支持的官方认证方式：${chosen}`), { statusCode: 400 });
        }

        const authResult = await this._sendRequest('authenticate', { methodId: chosen }, DEFAULT_AUTH_TIMEOUT_MS);
        const tier = authResult?._meta?.antigravity?.tier;
        if (tier && typeof tier === 'object') {
            this.cachedTier = { id: String(tier.id || ''), name: String(tier.name || '') };
        }
        // 登录成功后立即探测一次模型清单与状态
        const status = await this.getStatus({ includeQuota: true, refreshModels: true });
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
        await this.ensureConnected();
        for (const [, entry] of this.sessions.entries()) {
            await this._closeSessionQuietly(entry.sessionId);
        }
        this.sessions.clear();
        this.cachedModels = [];
        this.cachedConfigOptions = [];
        this.cachedTier = null;
        this.cachedCurrentModelId = '';
        this.lastAuthOkAt = 0;

        try {
            await this._sendRequest('logout', {}, 15000);
        } catch (error) {
            if (!isAuthError(error)) throw error;
        }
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
     */
    async resetSession(conversationKey = '') {
        const key = String(conversationKey || '').trim();
        let closed = 0;
        if (key) {
            const entry = this.sessions.get(key);
            if (entry) {
                this.sessions.delete(key);
                await this._closeSessionQuietly(entry.sessionId);
                closed = 1;
            }
        } else {
            for (const [k, entry] of this.sessions.entries()) {
                if (entry.busy) continue;
                this.sessions.delete(k);
                await this._closeSessionQuietly(entry.sessionId);
                closed += 1;
            }
        }
        return { ok: true, closed };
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
        if (systemPrompt && this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== false) {
            params._meta = {
                antigravity: {
                    systemPrompt: { append: systemPrompt }
                }
            };
        }
        const created = await this._sendRequest('session/new', params, DEFAULT_RPC_TIMEOUT_MS);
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
        resetSession = false,
        timeoutMs = DEFAULT_CHAT_IDLE_TIMEOUT_MS,
        signal = null,
        onEvent = null
    }) {
        await this.ensureConnected();
        await this._evictStaleSessions();

        const key = String(conversationKey || 'default').trim().slice(0, 160) || 'default';
        const existing = this.sessions.get(key) || null;
        if (existing?.busy) {
            throw Object.assign(new Error('当前对话已有正在生成的 ACP 请求，请等待完成或先点击停止生成'), { statusCode: 409 });
        }

        let plan = planAcpTurn({
            messages,
            previousSession: existing,
            resetSession: Boolean(resetSession)
        });

        const executeWithPlan = async (currentPlan) => {
            let sessionId = currentPlan.sessionId;
            let sessionReused = currentPlan.mode === 'reuse';
            let activeModelId = existing?.modelId || '';
            let activeThoughtLevel = existing?.thoughtLevel || '';

            if (sessionReused) {
                try {
                    const applied = await this._applyModelAndThought(sessionId, {
                        model,
                        reasoningEffort,
                        currentModelId: activeModelId,
                        configOptions: this.cachedConfigOptions
                    });
                    activeModelId = applied.modelId;
                    activeThoughtLevel = applied.thoughtLevel;
                } catch (error) {
                    if (isSessionNotFoundError(error)) {
                        this.sessions.delete(key);
                        sessionReused = false;
                        currentPlan = planAcpTurn({ messages, previousSession: null, resetSession: true });
                    } else {
                        throw error;
                    }
                }
            }

            if (!sessionReused) {
                if (existing?.sessionId) {
                    this.sessions.delete(key);
                    await this._closeSessionQuietly(existing.sessionId);
                }
                const created = await this._createConfiguredSession({
                    systemPrompt: currentPlan.systemPrompt,
                    model,
                    reasoningEffort
                });
                sessionId = created.sessionId;
                activeModelId = created.modelId;
                activeThoughtLevel = created.thoughtLevel;
            }

            const sessionEntry = {
                sessionId,
                systemHash: currentPlan.systemHash,
                modelId: activeModelId,
                thoughtLevel: activeThoughtLevel,
                confirmedPrefixCount: existing?.confirmedPrefixCount || 0,
                confirmedPrefixHash: existing?.confirmedPrefixHash || '',
                updatedAt: Date.now(),
                busy: true
            };
            this.sessions.set(key, sessionEntry);

            onEvent?.({
                type: 'session',
                turnId,
                sessionId,
                reused: sessionReused,
                modelId: activeModelId
            });

            let fullText = '';
            let fullReasoning = '';
            let cancelSent = false;
            let timedOut = false;
            let idleTimer = null;
            const idleLimit = Math.max(5000, Number(timeoutMs) || DEFAULT_CHAT_IDLE_TIMEOUT_MS);

            const sendCancel = () => {
                if (cancelSent) return;
                cancelSent = true;
                try {
                    this._sendNotification('session/cancel', { sessionId });
                } catch { }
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
                            fullText += text;
                            onEvent?.({ type: 'text', text });
                        }
                    } else if (kind === 'agent_thought_chunk') {
                        const text = typeof update.content?.text === 'string' ? update.content.text : '';
                        if (text) {
                            fullReasoning += text;
                            onEvent?.({ type: 'thought', text });
                        }
                    } else if (kind === 'usage_update') {
                        onEvent?.({
                            type: 'context_usage',
                            used: Number(update.used) || 0,
                            size: Number(update.size) || 0
                        });
                    }
                }
            };

            this.activeTurnsBySession.set(sessionId, turnRecord);
            this.activeTurnsById.set(turnId, turnRecord);
            touchIdleTimer();

            try {
                // 不给 _sendRequest 设总时长硬超时，由 idleTimer 按「无响应间隔」控制超时，
                // 持续流式输出的长 RP 回复不会被误杀。
                const promptResult = await this._sendRequest('session/prompt', {
                    sessionId,
                    prompt: currentPlan.promptBlocks
                }, 0);

                if (timedOut) {
                    const err = new Error('Antigravity ACP 响应超时，请稍后重试');
                    err.name = 'TimeoutError';
                    err.statusCode = 504;
                    throw err;
                }

                const stopReason = String(promptResult?.stopReason || 'end_turn');
                const usage = normalizeAcpUsage(promptResult?.usage);
                if (usage) onEvent?.({ type: 'usage', usage });

                if (stopReason === 'cancelled' || cancelSent || signal?.aborted) {
                    // 被中止的轮次可能留下半截会话历史，下次重建确保上下文干净
                    this.sessions.delete(key);
                    await this._closeSessionQuietly(sessionId);
                    const abortErr = new Error('已停止生成');
                    abortErr.name = 'AbortError';
                    abortErr.cancelled = true;
                    abortErr.partial = { content: fullText, reasoning: fullReasoning, usage, stopReason: 'cancelled' };
                    throw abortErr;
                }

                // 正常完成：推进前缀指纹，供下一轮无缝续聊
                const nextPrefix = computeNextConfirmedPrefix({
                    dialogueEntries: currentPlan.dialogueEntries,
                    assistantText: fullText,
                    assistantName
                });
                sessionEntry.confirmedPrefixCount = nextPrefix.confirmedPrefixCount;
                sessionEntry.confirmedPrefixHash = nextPrefix.confirmedPrefixHash;
                sessionEntry.updatedAt = Date.now();
                sessionEntry.busy = false;

                return {
                    turnId,
                    sessionId,
                    sessionReused,
                    modelId: activeModelId,
                    content: fullText,
                    reasoning: fullReasoning,
                    usage,
                    stopReason
                };
            } catch (error) {
                sessionEntry.busy = false;
                if (!error?.cancelled) {
                    // 出错的会话不再复用，防止损坏后续上下文
                    this.sessions.delete(key);
                    await this._closeSessionQuietly(sessionId);
                }
                if (isAuthError(error)) {
                    this.lastAuthOkAt = 0;
                    error.statusCode = 401;
                }
                throw error;
            } finally {
                clearTimeout(idleTimer);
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
                const freshPlan = planAcpTurn({ messages, previousSession: null, resetSession: true });
                return await executeWithPlan(freshPlan);
            }
            throw error;
        }
    }

    async dispose() {
        this.disposed = true;
        for (const [, entry] of this.sessions.entries()) {
            await this._closeSessionQuietly(entry.sessionId);
        }
        this.sessions.clear();
        this._cleanupProcessState(new Error('ACP Runtime 已关闭'));
    }
}
