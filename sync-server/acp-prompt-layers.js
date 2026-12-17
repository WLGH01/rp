// ACP 三层提示词编排引擎与原子持久化存储（零外部依赖，纯 node:*）。
//
// 三层架构（对齐 antigravity-tavern-plugin）：
//   1. Layer 0 · AGENTS.md（最高优先级，UTF-8 硬上限 24,000 B，实时同步至 <workspaceDir>/AGENTS.md）；
//   2. Layer 0 · systemPrompt（系统层，随 session/new 注入，修改后可点击「换新会话生效」）；
//   3. Layer N · 尾部提醒（回复前敲黑板，不破前缀缓存；支持 off / every / interval / manual、
//      引用头部条目的锚点/全文样式、尾部独立条目，以及一次性「⚡ 下轮触发」预约）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const AGENTS_MD_MAX_BYTES = 24_000;
export const TAIL_INTERVAL_MIN = 2;
export const TAIL_INTERVAL_MAX = 50;
export const TAIL_INTERVAL_DEFAULT = 5;
export const PROMPT_LAYERS_FILE_NAME = 'acp-prompt-layers.json';
export const AGENTS_MD_FILE_NAME = 'AGENTS.md';

const utf8Bytes = (text) => Buffer.byteLength(String(text ?? ''), 'utf8');

const normalizeId = (raw) => {
    const val = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    return val || `pl_${crypto.randomBytes(4).toString('hex')}`;
};

const normalizeName = (raw) => String(raw ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 80) || '未命名';

const escapeTitle = (name) => normalizeName(name)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, ' ');

const anchorTitle = (name) => normalizeName(name)
    .replace(/\r\n?|\n/g, ' ')
    .replace(/」/g, '】')
    .trim() || '未命名';

const normalizeItems = (rawList) => {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        let id = normalizeId(item.id);
        while (seen.has(id)) id = `pl_${crypto.randomBytes(4).toString('hex')}`;
        seen.add(id);
        out.push({
            id,
            name: normalizeName(item.name),
            content: String(item.content ?? '').replace(/\r\n?/g, '\n'),
            enabled: item.enabled !== false
        });
    }
    return out;
};

const normalizeRefs = (rawList) => {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const source = item.source === 'systemPrompt' ? 'systemPrompt' : (item.source === 'agents' ? 'agents' : '');
        const itemId = String(item.itemId || '').trim();
        if (!source || !itemId) continue;
        const key = `${source}:${itemId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            source,
            itemId,
            style: item.style === 'full' ? 'full' : 'anchor'
        });
    }
    return out;
};

export const createEmptyPromptLayersConfig = () => ({
    version: 1,
    agents: [],
    systemPrompt: [],
    tail: {
        mode: 'off', // 'off' | 'every' | 'interval' | 'manual'
        intervalTurns: TAIL_INTERVAL_DEFAULT,
        refs: [],
        ownItems: []
    }
});

export const normalizePromptLayersConfig = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return createEmptyPromptLayersConfig();
    }
    const tailRaw = raw.tail && typeof raw.tail === 'object' ? raw.tail : {};
    const mode = ['off', 'every', 'interval', 'manual'].includes(tailRaw.mode) ? tailRaw.mode : 'off';
    const intervalNum = Math.trunc(Number(tailRaw.intervalTurns));
    const intervalTurns = Number.isFinite(intervalNum)
        ? Math.min(TAIL_INTERVAL_MAX, Math.max(TAIL_INTERVAL_MIN, intervalNum))
        : TAIL_INTERVAL_DEFAULT;

    return {
        version: 1,
        agents: normalizeItems(raw.agents),
        systemPrompt: normalizeItems(raw.systemPrompt),
        tail: {
            mode,
            intervalTurns,
            refs: normalizeRefs(tailRaw.refs),
            ownItems: normalizeItems(tailRaw.ownItems)
        }
    };
};

export const compileHeadItems = (items = []) => {
    const blocks = [];
    for (const item of (Array.isArray(items) ? items : [])) {
        if (!item || item.enabled !== true) continue;
        const content = String(item.content ?? '').trim();
        if (!content) continue;
        blocks.push(`<prompt name="${escapeTitle(item.name)}">\n${content}\n</prompt>`);
    }
    return blocks.join('\n\n');
};

export const compileTailSection = (config) => {
    const norm = normalizePromptLayersConfig(config);
    const byKey = new Map();
    for (const item of norm.agents) byKey.set(`agents:${item.id}`, item);
    for (const item of norm.systemPrompt) byKey.set(`systemPrompt:${item.id}`, item);

    const anchorLines = [];
    const fullBlocks = [];
    for (const ref of norm.tail.refs) {
        const target = byKey.get(`${ref.source}:${ref.itemId}`);
        if (!target || target.enabled !== true || !String(target.content || '').trim()) continue;
        if (ref.style === 'full') {
            fullBlocks.push(`<prompt name="${escapeTitle(target.name)}">\n${String(target.content).trim()}\n</prompt>`);
        } else {
            const tag = ref.source === 'systemPrompt' ? 'systemPrompt' : 'AGENTS.md';
            anchorLines.push(`- 严格执行上方 ${tag} 中的「${anchorTitle(target.name)}」`);
        }
    }

    const ownBlocks = [];
    for (const item of norm.tail.ownItems) {
        if (!item || item.enabled !== true) continue;
        const content = String(item.content ?? '').trim();
        if (!content) continue;
        ownBlocks.push(`<prompt name="${escapeTitle(item.name)}">\n${content}\n</prompt>`);
    }

    const sections = [];
    if (anchorLines.length) sections.push(anchorLines.join('\n'));
    if (fullBlocks.length) sections.push(fullBlocks.join('\n\n'));
    if (ownBlocks.length) sections.push(ownBlocks.join('\n\n'));
    return sections.join('\n\n');
};

export const compilePromptLayers = (config) => {
    const norm = normalizePromptLayersConfig(config);
    const agents = compileHeadItems(norm.agents);
    const systemPrompt = compileHeadItems(norm.systemPrompt);
    const tail = compileTailSection(norm);
    return {
        agents,
        systemPrompt,
        tail,
        stats: {
            agentsBytes: utf8Bytes(agents),
            systemPromptBytes: utf8Bytes(systemPrompt),
            tailBytes: utf8Bytes(tail),
            agentsMaxBytes: AGENTS_MD_MAX_BYTES
        }
    };
};

export class AcpPromptLayersStore {
    constructor({ dataDir = '', workspaceDir = '', persist = true } = {}) {
        this.dataDir = dataDir ? path.resolve(dataDir) : '';
        this.workspaceDir = workspaceDir ? path.resolve(workspaceDir) : '';
        this.persist = Boolean(persist && this.dataDir);
        this.filePath = this.dataDir ? path.join(this.dataDir, PROMPT_LAYERS_FILE_NAME) : '';
        this.config = createEmptyPromptLayersConfig();
        this.pendingManualTrigger = false;
        this.pendingKeepAliveNow = false;
        this.pendingKeepAliveKeys = new Set();
        this.tailTurnCounterByKey = new Map();
        this.lastAppliedSystemHash = '';
        if (this.persist) this._load();
        const compiled = compilePromptLayers(this.config);
        this.lastAppliedSystemHash = crypto.createHash('sha256').update(compiled.systemPrompt, 'utf8').digest('hex');
    }

    _load() {
        if (!this.filePath) return;
        try {
            const raw = fs.readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            this.config = normalizePromptLayersConfig(parsed?.config || parsed);
        } catch {
            // 文件不存在或损坏时使用空配置
        }
    }

    _saveToDisk() {
        if (!this.persist || !this.filePath) return;
        const payload = { version: 1, updatedAt: Date.now(), config: this.config };
        const tmp = `${this.filePath}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
            fs.renameSync(tmp, this.filePath);
        } catch {
            try { fs.copyFileSync(tmp, this.filePath); } catch { }
        } finally {
            try { fs.rmSync(tmp, { force: true }); } catch { }
        }
    }

    syncWorkspaceAgentsMd(workspaceDir = this.workspaceDir) {
        const dir = workspaceDir ? path.resolve(workspaceDir) : this.workspaceDir;
        if (!dir) return { written: false, bytes: 0 };
        const compiled = compilePromptLayers(this.config);
        const target = path.join(dir, AGENTS_MD_FILE_NAME);
        try {
            fs.mkdirSync(dir, { recursive: true });
            if (!compiled.agents.trim()) {
                if (fs.existsSync(target)) fs.rmSync(target, { force: true });
                return { written: false, bytes: 0 };
            }
            const tmp = `${target}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, `${compiled.agents}\n`, 'utf8');
            try {
                fs.renameSync(tmp, target);
            } catch {
                fs.copyFileSync(tmp, target);
            } finally {
                try { fs.rmSync(tmp, { force: true }); } catch { }
            }
            return { written: true, bytes: compiled.stats.agentsBytes };
        } catch {
            return { written: false, bytes: 0 };
        }
    }

    getPayload() {
        const compiled = compilePromptLayers(this.config);
        const currentSysHash = crypto.createHash('sha256').update(compiled.systemPrompt, 'utf8').digest('hex');
        return {
            ok: true,
            config: this.config,
            compiled: compiled.stats,
            pendingManualTrigger: this.pendingManualTrigger,
            pendingKeepAliveNow: this.pendingKeepAliveNow,
            pendingKeepAliveKeys: [...this.pendingKeepAliveKeys],
            systemPromptNeedsSessionRefresh: Boolean(compiled.systemPrompt) && currentSysHash !== this.lastAppliedSystemHash
        };
    }

    updateConfig(rawConfig) {
        const normalized = normalizePromptLayersConfig(rawConfig);
        const compiled = compilePromptLayers(normalized);
        if (compiled.stats.agentsBytes > AGENTS_MD_MAX_BYTES) {
            throw Object.assign(
                new Error(`AGENTS.md 超出 ${AGENTS_MD_MAX_BYTES.toLocaleString('en-US')} B 上限（当前 ${compiled.stats.agentsBytes.toLocaleString('en-US')} B），请精简后再保存`),
                { statusCode: 400, code: 'AGENTS_MD_TOO_LARGE' }
            );
        }
        this.config = normalized;
        this._saveToDisk();
        this.syncWorkspaceAgentsMd();
        return this.getPayload();
    }

    markSystemPromptApplied() {
        const compiled = compilePromptLayers(this.config);
        this.lastAppliedSystemHash = crypto.createHash('sha256').update(compiled.systemPrompt, 'utf8').digest('hex');
    }

    getCompiledSystemPrompt() {
        return compilePromptLayers(this.config).systemPrompt;
    }

    setPendingManualTrigger(enabled) {
        const next = Boolean(enabled);
        if (next) {
            const compiled = compilePromptLayers(this.config);
            if (!compiled.tail.trim()) {
                throw Object.assign(
                    new Error('当前尾部提醒没有已启用的条目或引用，请先添加条目后再预约下轮触发'),
                    { statusCode: 400 }
                );
            }
        }
        this.pendingManualTrigger = next;
        return { ok: true, pendingManualTrigger: this.pendingManualTrigger };
    }

    setPendingKeepAliveNow(enabled, conversationKey = '') {
        const key = String(conversationKey || '').trim();
        if (key) {
            if (enabled) this.pendingKeepAliveKeys.add(key);
            else this.pendingKeepAliveKeys.delete(key);
            return { ok: true, pendingKeepAliveNow: this.pendingKeepAliveKeys.has(key), pendingKeepAliveKeys: [...this.pendingKeepAliveKeys] };
        }
        this.pendingKeepAliveNow = Boolean(enabled);
        return { ok: true, pendingKeepAliveNow: this.pendingKeepAliveNow };
    }

    /**
     * 决策本轮是否应注入尾部提醒与是否应强制保活（仅在轮次成功后调用 commitTurn 推进计数）。
     */
    resolveTurnInjection(conversationKey = 'default') {
        const compiled = compilePromptLayers(this.config);
        const tailText = compiled.tail.trim();
        const mode = this.config.tail.mode;
        const interval = this.config.tail.intervalTurns || TAIL_INTERVAL_DEFAULT;
        const count = this.tailTurnCounterByKey.get(conversationKey) || 0;

        let shouldInjectTail = false;
        let tailReason = '';
        if (tailText) {
            if (this.pendingManualTrigger) {
                shouldInjectTail = true;
                tailReason = 'manual_trigger';
            } else if (mode === 'every') {
                shouldInjectTail = true;
                tailReason = 'every';
            } else if (mode === 'interval' && (count + 1) >= interval) {
                shouldInjectTail = true;
                tailReason = 'interval';
            }
        }

        return {
            tailText: shouldInjectTail ? tailText : '',
            tailReason,
            forceKeepAlive: this.pendingKeepAliveNow || this.pendingKeepAliveKeys.has(conversationKey)
        };
    }

    commitTurn(conversationKey = 'default', { injectedTail = false, consumedKeepAlive = false } = {}) {
        if (injectedTail) {
            this.pendingManualTrigger = false;
            this.tailTurnCounterByKey.set(conversationKey, 0);
        } else if (this.config.tail.mode === 'interval') {
            const prev = this.tailTurnCounterByKey.get(conversationKey) || 0;
            this.tailTurnCounterByKey.set(conversationKey, prev + 1);
        }
        if (consumedKeepAlive) {
            this.pendingKeepAliveKeys.delete(conversationKey);
            this.pendingKeepAliveNow = false;
        }
    }
}
