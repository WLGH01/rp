// 额度 / Token 用量 / 缓存命中率 & ACP 手动刷新护栏端到端测试
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createAcpHttpHandler } from '../sync-server/acp-http-handler.js';
import { AcpRuntimeBridge } from '../sync-server/acp-runtime.js';
import { probeProviderQuota } from '../server/routes/llm-proxy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const checkAsync = async (name, fn) => {
    try {
        await fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}\n      ${err?.stack || err}`);
    }
};

// =========================================================================
// 1. core-utils.js 用量归一化、缓存命中率与通道识别
// =========================================================================
console.log('\n[1] core-utils.js 用量归一化、缓存命中率与通道识别');
const coreUtilsSrc = await fs.readFile(path.join(ROOT, 'assets/js/core-utils.js'), 'utf8');
const sandbox = {
    window: {},
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Map,
    Set,
    URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { createElement: () => ({}) },
    DOMPurify: { sanitize: (s) => s }
};
sandbox.window = sandbox;
sandbox.window.RPHubBuiltinContent = { activeTools: [], presets: [], regexScripts: [], worldInfo: [] };
vm.runInNewContext(coreUtilsSrc, sandbox);
const {
    normalizeApiUsage,
    classifyUsageProvider,
    computeCacheHitRate,
    formatCacheHitRate,
    matchesUsageModel
} = sandbox.window.RPHubUtils;

await checkAsync('DeepSeek usage（含 prompt_cache_hit_tokens / prompt_cache_miss_tokens）正确归一化', async () => {
    const u1 = normalizeApiUsage({
        prompt_tokens: 10000,
        completion_tokens: 600,
        total_tokens: 10600,
        prompt_cache_hit_tokens: 8500,
        prompt_cache_miss_tokens: 1500
    });
    assert.equal(u1.inputTokens, 10000);
    assert.equal(u1.cacheReadTokens, 8500);
    assert.equal(u1.outputTokens, 600);
    assert.equal(computeCacheHitRate(u1.inputTokens, u1.cacheReadTokens), 85);
    assert.equal(formatCacheHitRate(computeCacheHitRate(u1.inputTokens, u1.cacheReadTokens)), '85.0%');

    const u2 = normalizeApiUsage({
        prompt_cache_hit_tokens: 3000,
        prompt_cache_miss_tokens: 1000,
        completion_tokens: 200
    });
    assert.equal(u2.inputTokens, 4000);
    assert.equal(u2.cacheReadTokens, 3000);
    assert.equal(computeCacheHitRate(u2.inputTokens, u2.cacheReadTokens), 75);
});

await checkAsync('ACP / 常规 API usage 正确计算缓存命中率与思考 Token', async () => {
    const u = normalizeApiUsage({
        prompt_tokens: 20000,
        completion_tokens: 1200,
        prompt_tokens_details: { cached_tokens: 16400 },
        completion_tokens_details: { reasoning_tokens: 500 }
    });
    assert.equal(u.inputTokens, 20000);
    assert.equal(u.cacheReadTokens, 16400);
    assert.equal(u.reasoningTokens, 500);
    assert.equal(formatCacheHitRate(computeCacheHitRate(u.inputTokens, u.cacheReadTokens)), '82.0%');
    assert.equal(computeCacheHitRate(0, 0), null);
    assert.equal(formatCacheHitRate(null), '—');
});

await checkAsync('classifyUsageProvider 准确区分 ACP / DeepSeek / 其他 API', async () => {
    assert.equal(classifyUsageProvider({ providerId: 'antigravity-acp', apiUrl: '/api/v1/acp' }), 'acp');
    assert.equal(classifyUsageProvider({ apiUrl: 'http://192.168.1.50:8791/v1/acp' }), 'acp');
    assert.equal(classifyUsageProvider({ providerId: 'deepseek', apiUrl: 'https://api.deepseek.com/v1' }), 'deepseek');
    assert.equal(classifyUsageProvider({ apiUrl: 'https://api.deepseek.com/v1' }), 'deepseek');
    assert.equal(classifyUsageProvider({ providerId: 'custom', apiUrl: 'https://relay.example.com/v1' }), 'openai');
});

await checkAsync('matchesUsageModel 按模型名与渠道准确匹配并兼容老存档', async () => {
    assert.equal(matchesUsageModel({ model: 'gemini-4', providerId: 'antigravity-acp' }, 'gemini-4', 'antigravity-acp'), true);
    assert.equal(matchesUsageModel({ model: 'gemini-4', providerId: 'relay-1' }, 'gemini-4', 'antigravity-acp'), false);
    assert.equal(matchesUsageModel({ model: 'gemini-4', providerId: '' }, 'gemini-4', 'antigravity-acp'), true);
    assert.equal(matchesUsageModel({ model: 'deepseek-chat', providerId: 'deepseek' }, 'gemini-4', 'antigravity-acp'), false);
    assert.equal(matchesUsageModel({ model: 'gemini-4', providerId: 'antigravity-acp' }, '', 'antigravity-acp'), false);
});

await checkAsync('useTokenUsage 支持按模型筛选与按模型分组统计（含当前模型高亮与占比）', async () => {
    const runtimeSrc = await fs.readFile(path.join(ROOT, 'assets/js/runtime-services.js'), 'utf8');
    let currentModel = 'gemini-4';
    let currentProviderId = 'antigravity-acp';
    const rtSandbox = {
        window: { RPHubUtils: sandbox.window.RPHubUtils },
        Vue: {
            ref: (v) => ({ value: v }),
            computed: (fn) => ({ get value() { return fn(); } }),
            reactive: (o) => o,
            watch: () => {}
        },
        Date, Math, Number, String, Array, Object, Map, Set, Promise, console
    };
    rtSandbox.window.Vue = rtSandbox.Vue;
    vm.runInNewContext(runtimeSrc, rtSandbox);
    const { useTokenUsage } = rtSandbox.window.RPHubComposables;
    const usage = useTokenUsage({
        cloneForStorage: (v) => JSON.parse(JSON.stringify(v)),
        confirm: () => {},
        ensureStorage: async () => {},
        generateUUID: () => 'id-' + Math.random(),
        getApiKey: () => '',
        getApiUrl: () => '',
        getCurrentModel: () => currentModel,
        getCurrentProviderId: () => currentProviderId,
        getCurrentStoryScopeId: () => 'char-1::main',
        normalizeApiUsage,
        saveStoredValue: async () => {},
        toast: () => {}
    });
    const ds = {
        apiUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash',
        timestamp: Date.parse('2026-12-21T09:00:00+08:00'),
        inputTokens: 1000000, cacheReadTokens: 500000, outputTokens: 1000000
    };
    const google = {
        apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'models/gemini-3.1-pro-preview', timestamp: ds.timestamp,
        inputTokens: 200000, outputTokens: 1000000
    };
    const { estimateApiCost } = sandbox.window.RPHubUtils;
    assert.equal(estimateApiCost(ds).amount, 9.02);
    assert.equal(estimateApiCost({ ...ds, timestamp: ds.timestamp + 3 * 3600000 }).amount, 4.51);
    assert.equal(estimateApiCost({ ...ds, timestamp: Date.parse('2026-10-01T09:00:00+08:00') }).amount, 4.51);
    assert.equal(estimateApiCost({ ...ds, apiUrl: 'https://api.deepseek.com.example.net', providerId: 'deepseek' }), null);
    assert.equal(estimateApiCost(google).amount, 12.4);
    assert.equal(estimateApiCost({ ...google, inputTokens: 200001 }).amount, 18.800004);
    assert.equal(normalizeApiUsage({ candidatesTokenCount: 7, thoughtsTokenCount: 3 }).outputTokens, 10);
    assert.equal(normalizeApiUsage({ completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 3 } }).outputTokens, 10);
    const costs = usage.summarizeUsageRecords([ds, google, { ...google, model: 'unknown' },
        { ...ds, outputTokens: null }, { ...google, providerKind: 'acp' }]).costs;
    assert.deepEqual(JSON.parse(JSON.stringify(costs)), [
        { provider: 'DeepSeek', currency: 'CNY', amount: 9.02, priced: 1, skipped: 1 },
        { provider: 'Google AI Studio', currency: 'USD', amount: 12.4, priced: 1, skipped: 1 }
    ]);
    const sf = { ...ds, apiUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V4-Flash' };
    const router = { apiUrl: 'https://openrouter.ai/api/v1', model: 'unknown' };
    assert.equal(estimateApiCost(sf).amount, 10.65);
    assert.equal(estimateApiCost({ ...sf, timestamp: ds.timestamp - 7 * 3600000 }).amount, 5.325);
    assert.equal(estimateApiCost({ ...sf, timestamp: ds.timestamp - 3600000 }).amount, 10.65);
    assert.equal(estimateApiCost({ ...sf, model: 'unknown' }).amount, null);
    assert.equal(estimateApiCost({ ...router, apiUrl: 'https://openrouter.ai.example.org', providerId: 'openrouter' }), null);
    assert.equal(estimateApiCost({ ...ds, ...router, model: 'deepseek/deepseek-v4-flash' }).amount, .182);
    usage.recordApiUsage({ cost: .003, prompt_tokens: 120, completion_tokens: 20 }, router);
    usage.recordApiUsage({ cost: 0 }, router);
    const mixed = usage.summarizeUsageRecords([ds, google, sf, router, ...usage.tokenUsageHistory.value]).costs;
    assert.equal(mixed.length, 4);
    assert.equal(mixed[2].currency, 'CNY');
    assert.deepEqual(JSON.parse(JSON.stringify(mixed[3])),
        { provider: 'OpenRouter', currency: 'USD', amount: .003, priced: 2, skipped: 1 });
    const now = Date.now();
    usage.tokenUsageHistory.value = [
        { id: '1', timestamp: now - 1000, type: 'chat', model: 'gemini-4', providerId: 'antigravity-acp', providerKind: 'acp', storyScopeId: 'char-1::main', chatLabel: '角色一', inputTokens: 1000, cacheReadTokens: 800, outputTokens: 200, ttftMs: 250, tokensPerSec: 40.5, turnMode: 'incremental' },
        { id: '2', timestamp: now - 2000, type: 'chat', model: 'deepseek-chat', providerId: 'deepseek', providerKind: 'deepseek', storyScopeId: 'char-1::main', chatLabel: '角色一', inputTokens: 2000, cacheReadTokens: 1000, outputTokens: 500, ttftMs: 550, tokensPerSec: 25.5 },
        { id: '3', timestamp: now - 3000, type: 'summary', model: 'gemini-4', providerId: 'relay-1', providerKind: 'openai', storyScopeId: 'char-2::main', chatLabel: '角色二', inputTokens: 500, cacheReadTokens: 0, outputTokens: 100 }
    ];
    assert.equal(usage.tokenUsageModelBreakdown.value.length, 2);
    assert.equal(usage.tokenUsageModelBreakdown.value[0].key, 'deepseek-chat');
    assert.equal(usage.tokenUsageModelBreakdown.value[0].stats.totalTokens, 2500);
    assert.equal(usage.tokenUsageModelBreakdown.value[1].key, 'gemini-4');
    assert.equal(usage.tokenUsageModelBreakdown.value[1].isCurrent, true);
    assert.equal(usage.tokenUsageModelBreakdown.value[1].stats.totalTokens, 1800);
    assert.equal(usage.tokenUsageStats.value.avgTtftMs, 400);
    assert.equal(usage.tokenUsageStats.value.avgTokensPerSec, 33);
    assert.equal(usage.tokenUsageStats.value.acpReuseRate, 100);
    assert.equal(usage.tokenUsageChatBreakdown.value.length, 2);
    assert.equal(usage.tokenUsageChatBreakdown.value[0].label, '角色一');
    assert.ok(usage.tokenUsageTrend.value.buckets.length >= 1);

    usage.tokenUsageModelFilter.value = '__current__';
    assert.equal(usage.filteredTokenUsageHistory.value.length, 1, '当前模型应按 model + providerId 排除不同渠道同名模型');
    assert.equal(usage.filteredTokenUsageHistory.value[0].id, '1');
    assert.equal(usage.tokenUsageModelFilterLabel.value, '当前: gemini-4');

    usage.tokenUsageModelFilter.value = 'deepseek-chat';
    assert.equal(usage.filteredTokenUsageHistory.value.length, 1);
    assert.equal(usage.tokenUsageStats.value.totalTokens, 2500);

    const optValues = usage.tokenUsageModelOptions.value.map(o => o.value);
    assert.ok(optValues.includes('all') && optValues.includes('__current__') && optValues.includes('deepseek-chat') && optValues.includes('gemini-4'));
});

// =========================================================================
// 2. ACP 额度不自动刷新护栏（严格仅手动触发）
// =========================================================================
console.log('\n[2] ACP 额度不自动刷新护栏');

await checkAsync('GET /v1/acp/status 默认与 refresh=1 绝不调用 CLI 查询额度，仅 quota=1 手动查询触发', async () => {
    let cliQuotaCalls = 0;
    const mockBridge = new AcpRuntimeBridge({ enableUsageCli: true, log: () => {} });
    mockBridge.ensureConnected = async () => {};
    mockBridge._sendRequest = async () => ({
        sessionId: 'mock-probe-1',
        models: { availableModels: [{ modelId: 'gemini-4', name: 'Gemini 4' }], currentModelId: 'gemini-4' }
    });
    mockBridge._closeSessionQuietly = async () => {};
    mockBridge.lastAuthOkAt = Date.now();
    mockBridge.cachedModels = [{ id: 'gemini-4', name: 'Gemini 4' }];
    mockBridge.cachedTier = { id: 'pro', name: 'Google AI Pro' };
    mockBridge._probeQuotaSummary = async () => {
        cliQuotaCalls++;
        const snapshot = [{
            name: 'Gemini',
            buckets: [{ id: '5h', name: '5h', window: '5h', remainingFraction: 0.78, resetTime: '' }]
        }];
        mockBridge.cachedQuota = snapshot;
        mockBridge.lastQuotaAt = Date.now();
        return snapshot;
    };

    const handler = createAcpHttpHandler({ acpBridge: mockBridge, log: () => {}, mode: 'embedded' });
    const server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        Promise.resolve(handler(req, res, url)).then(handled => {
            if (!handled && !res.writableEnded) {
                res.writeHead(404);
                res.end();
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/v1/acp`;

    try {
        const r1 = await (await fetch(`${base}/status`)).json();
        assert.equal(r1.ok, true);
        assert.equal(r1.quota, null);
        assert.equal(cliQuotaCalls, 0);

        const r2 = await (await fetch(`${base}/status?refresh=1`)).json();
        assert.equal(r2.ok, true);
        assert.equal(cliQuotaCalls, 0);

        const r3 = await (await fetch(`${base}/status?quota=1&forceQuota=1`)).json();
        assert.equal(r3.ok, true);
        assert.equal(cliQuotaCalls, 1);
        assert.equal(r3.quota[0].buckets[0].remainingFraction, 0.78);

        const r4 = await (await fetch(`${base}/status`)).json();
        assert.equal(cliQuotaCalls, 1);
        assert.equal(r4.quota[0].buckets[0].remainingFraction, 0.78);

        const acpProviderSrc = await fs.readFile(path.join(ROOT, 'assets/js/acp-provider.js'), 'utf8');
        const pSandbox = { window: {}, fetch, AbortController, setTimeout, clearTimeout, URL, console };
        pSandbox.window = pSandbox;
        vm.runInNewContext(acpProviderSrc, pSandbox);
        await pSandbox.window.RPHubAcpProvider.fetchStatus({ endpoint: base });
        assert.equal(cliQuotaCalls, 1, '前端 fetchStatus 默认不得调用 agy usage CLI');
        await pSandbox.window.RPHubAcpProvider.fetchStatus({ endpoint: base, includeQuota: true, forceQuota: true });
        assert.equal(cliQuotaCalls, 2, '显式 includeQuota=true & forceQuota=true 时才手动刷新');
    } finally {
        server.close();
    }
});

// =========================================================================
// 3. DeepSeek 总余额探测（probeProviderQuota）
// =========================================================================
console.log('\n[3] DeepSeek 总余额探测（probeProviderQuota）');

const mockApiServer = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer test-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };

    if (url.pathname === '/deepseek/user/balance') {
        return json(200, {
            is_available: true,
            balance_infos: [
                { currency: 'CNY', total_balance: '25.60', granted_balance: '5.60', topped_up_balance: '20.00' }
            ]
        });
    }
    return json(404, { error: 'not found' });
});

await new Promise(resolve => mockApiServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockApiServer.address().port;
const mockBase = `http://127.0.0.1:${mockPort}`;

try {
    await checkAsync('DeepSeek /user/balance 仅提取并返回总余额', async () => {
        const res = await probeProviderQuota({
            apiUrl: `${mockBase}/deepseek/v1`,
            providerId: 'deepseek',
            apiKey: 'test-key'
        });
        assert.equal(res.ok, true);
        assert.equal(res.supported, true);
        assert.equal(res.providerType, 'deepseek');
        assert.equal(res.currency, 'CNY');
        assert.equal(res.totalBalance, 25.6);
        assert.equal(res.grantedBalance, undefined);
        assert.equal(res.toppedUpBalance, undefined);
    });

    await checkAsync('非 DeepSeek OpenAPI 接口不再探测余额，直接返回 supported=false', async () => {
        const res = await probeProviderQuota({
            apiUrl: `${mockBase}/plain-openai/v1`,
            providerId: 'custom',
            apiKey: 'test-key'
        });
        assert.equal(res.ok, true);
        assert.equal(res.supported, false);
    });
} finally {
    mockApiServer.close();
}

// =========================================================================
// 4. 前端 UI 与接线检查
// =========================================================================
console.log('\n[4] 底部工具栏（分支旁）独立面板、当前/全部聊天拆分与 ACP 手动查询接线检查');

await checkAsync('index.html 与 app.js 正确将额度/用量放在底部分支按钮旁，并支持当前聊天/全部聊天拆分', async () => {
    const indexHtml = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
    const appJs = await fs.readFile(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    const runtimeServicesJs = await fs.readFile(path.join(ROOT, 'assets/js/runtime-services.js'), 'utf8');
    const acpRuntimeJs = await fs.readFile(path.join(ROOT, 'sync-server/acp-runtime.js'), 'utf8');

    // 1) 不再混在酒馆助手预设设置卡里，改为独立 .island-button 放在剧情分支按钮旁 + 统一 .chat-quick-panel 浮层
    assert.ok(!indexHtml.includes("chatPresetCardTab === 'usage'"), '酒馆助手预设设置卡不应再包含额度/用量标签页');
    assert.ok(indexHtml.includes('id="chat-usage-panel"') && indexHtml.includes('class="chat-quick-panel rounded-2xl'), '独立额度与用量面板必须复用 chat-quick-panel 统一样式');
    const toolbarIdx = indexHtml.indexOf('class="island-toolbar"');
    const branchBtnIdx = indexHtml.indexOf('@click="openStoryBranchModal"', toolbarIdx);
    const usageBtnIdx = indexHtml.indexOf('@click.stop="toggleChatUsagePanel"', toolbarIdx);
    const betweenButtons = indexHtml.slice(branchBtnIdx, usageBtnIdx);
    assert.ok(toolbarIdx > 0 && branchBtnIdx > toolbarIdx && usageBtnIdx > branchBtnIdx && (betweenButtons.match(/<button\b/g) || []).length === 1, '额度与用量按钮必须紧邻底部分支按钮（openStoryBranchModal）右侧');

    // 2) 当前聊天 / 全部聊天 × 当前模型 / 全部模型 Token 拆分统计与统计页模型筛选/分组
    assert.ok(indexHtml.includes("id: 'current_chat', label: '当前聊天'") && indexHtml.includes("id: 'all_chats', label: '全部聊天'"), '额度面板必须提供当前聊天 / 全部聊天切换');
    assert.ok(indexHtml.includes("id: 'current_model', label: '当前模型'") && indexHtml.includes("id: 'all_models', label: '全部模型'"), '额度面板必须提供当前模型 / 全部模型切换');
    assert.ok(appJs.includes("const chatUsageModelScope = ref('current_model')"), 'chatUsageModelScope 应默认聚焦当前模型');
    assert.ok(runtimeServicesJs.includes('storyScopeId: String(meta.storyScopeId'), 'recordApiUsage 必须记录 storyScopeId 以区分不同聊天/分支');
    assert.ok(appJs.includes('tokenUsageChatScope') && indexHtml.includes(':chat-scope="tokenUsageChatScope"'), '完整用量统计页也必须支持当前聊天 / 全部聊天筛选');
    assert.ok(appJs.includes('tokenUsageModelFilter') && indexHtml.includes(':model-filter="tokenUsageModelFilter"') && indexHtml.includes(':model-breakdown="tokenUsageModelBreakdown"'), '完整用量统计页必须接入模型筛选与按模型分组统计');
    const uiComponentsJs = await fs.readFile(path.join(ROOT, 'assets/js/modules/views/token-usage.js'), 'utf8');
    assert.ok(uiComponentsJs.includes('按模型统计') && uiComponentsJs.includes('usage-model-card'), 'TokenUsageView 必须渲染按模型统计卡片');

    // 3) ACP 手动查额度 & DeepSeek 仅总余额
    assert.ok(indexHtml.includes('refreshAcpQuota()'), 'ACP 面板必须提供手动查询额度按钮');
    assert.ok(indexHtml.includes("refreshApiProviderQuota('deepseek')"), 'DeepSeek 面板必须支持手动查总余额');
    assert.ok(indexHtml.includes('DeepSeek 总余额'), 'DeepSeek 卡片应只展示总余额');
    assert.ok(!indexHtml.includes('充值余额') && !indexHtml.includes('赠送余额'), 'DeepSeek 卡片不应再显示充值/赠送拆分');
    assert.ok(!indexHtml.includes('OpenAPI 额度'), '面板不应包含 OpenAPI 余额查询卡片');
    assert.ok(appJs.includes('acpCurrentModelQuotaPercent'), '应按当前聊天 ACP 模型匹配额度分组');

    assert.ok(!appJs.includes('refreshAcpStatus({ includeQuota: true'), 'app.js 不应存在自动触发 includeQuota: true 的 refreshAcpStatus 调用');
    assert.ok(!acpRuntimeJs.includes('this.getStatus({ includeQuota: true'), 'acp-runtime.js 登录流程不得自动触发 includeQuota: true');

    // 4) 控制台三页签、缓存保鲜估算、调用明细与诊断日志接线
    assert.ok(uiComponentsJs.includes('usage-console-tabs') && uiComponentsJs.includes('ACP 诊断日志'), 'TokenUsageView 必须提供用量概览/调用明细/诊断日志三页签');
    assert.ok(uiComponentsJs.includes('前缀缓存保鲜估算') && uiComponentsJs.includes('ACP 上下文窗口占用'), 'TokenUsageView 必须展示缓存保鲜估算与上下文窗口占用');
    assert.ok(indexHtml.includes('acpCacheFreshnessDisplay') && indexHtml.includes(':console-tab="acpConsoleTab"'), 'index.html 必须接线缓存保鲜与控制台页签');
    assert.ok(appJs.includes('refreshAcpUsageDashboard') && appJs.includes('refreshAcpDiagnosticLogs'), 'app.js 必须实现按需刷新的看板与诊断日志方法');
});

console.log(`\n结果: ${failed === 0 ? '通过' : '失败'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed === 0 ? 0 : 1);
