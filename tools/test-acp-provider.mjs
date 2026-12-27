#!/usr/bin/env node
// Google Antigravity ACP 原生 Provider 回归与集成测试（零外部依赖）。
//
// 覆盖范围：
//   1. acp-message-adapter.js 纯函数（System Prompt / 世界书 / 角色卡 / 多模态图片 / 续聊与分叉检测 / Usage / 思考档位）
//   2. sanitizeLogText 凭据脱敏
//   3. AcpRuntimeBridge 直连 Mock ACP stdio Runtime（未登录 → 官方 authenticate → 模型列表 → 流式思考+正文 → 会话复用 → 历史分叉重建 → 拒绝工具权限请求 → session/cancel 停止生成 → 空闲超时 → logout）
//   4. sync-server/server.js 原生 /v1/acp/* HTTP 桥接 + 前端 assets/js/acp-provider.js 端到端联调
//   5. 旧 OpenAI 兼容 Provider 非回归与源码接线检查
//
// 用法：node tools/test-acp-provider.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
    buildAcpPromptBlocks,
    computeNextConfirmedPrefix,
    extractMessageParts,
    normalizeAcpUsage,
    planAcpTurn,
    resolveAcpModelAndThought,
    splitRphubMessages
} from '../sync-server/acp-message-adapter.js';
import {
    AcpRuntimeBridge,
    detectAcpLogAbortSignal,
    evaluateSessionFreshness,
    extractSanitizedUpstreamCode,
    normalizeQuotaFraction,
    sanitizeLogText
} from '../sync-server/acp-runtime.js';
import {
    AcpPromptTraceStore,
    isValidAcpSessionId,
    resolveAcpTranscriptFullPath
} from '../sync-server/acp-prompt-inspector.js';
import {
    AGENTS_MD_MAX_BYTES,
    AcpPromptLayersStore,
    compilePromptLayers
} from '../sync-server/acp-prompt-layers.js';
import {
    ACP_PROMPT_TOO_LARGE_ERROR_CODE,
    planAcpPromptChunks,
    verifyAcpPromptChunkPlan
} from '../sync-server/acp-prompt-chunker.js';
import { AcpDiagnosticLog, classifyAcpError } from '../sync-server/acp-diagnostic-log.js';
import {
    AcpUsageLedger,
    UNNAMED_CHAT_LABEL,
    computeModelCacheFreshness,
    sanitizeChatLabel,
    summarizeAcpUsageLedger
} from '../sync-server/acp-usage-ledger.js';
import { createAcpHttpHandler } from '../sync-server/acp-http-handler.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const check = (label, fn) => {
    try {
        fn();
        passed += 1;
        console.log(`  ✓ ${label}`);
    } catch (error) {
        failed += 1;
        console.error(`  ✗ ${label}\n      ${error?.message || error}`);
    }
};
const checkAsync = async (label, fn) => {
    try {
        await fn();
        passed += 1;
        console.log(`  ✓ ${label}`);
    } catch (error) {
        failed += 1;
        console.error(`  ✗ ${label}\n      ${error?.message || error}`);
    }
};

// =========================================================================
// 1. 消息适配器与日志脱敏纯函数
// =========================================================================
console.log('\n[1] ACP 消息适配器与日志脱敏');

check('提取多模态文本与 base64 图片块', () => {
    const sampleB64 = Buffer.from('fake-png-bytes').toString('base64');
    const parts = extractMessageParts([
        { type: 'text', text: '看看这张角色立绘' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${sampleB64}` } }
    ]);
    assert.equal(parts.text, '看看这张角色立绘');
    assert.equal(parts.images.length, 1);
    assert.equal(parts.images[0].mimeType, 'image/png');
    assert.equal(parts.images[0].data, sampleB64);
});

check('拆分前置 System Prompt、角色卡、动态世界书与后置提示词', () => {
    const parsed = splitRphubMessages([
        { role: 'system', content: '预设系统提示词' },
        { role: 'system', content: '角色卡：艾莉丝（炼金术师）' },
        { role: 'user', name: '旅人', content: '你好，艾莉丝。' },
        { role: 'assistant', name: '艾莉丝', content: '欢迎光临工坊！' },
        { role: 'system', content: '【触发世界书】星辉药水需要涨潮时采集。' },
        { role: 'user', name: '旅人', content: '有星辉药水吗？' },
        { role: 'system', content: '【后置指令】保持中文沉浸式叙述。' }
    ]);
    assert.ok(!parsed.systemPrompt.includes('RPHub Interactive Roleplay Context'));
    assert.ok(parsed.systemPrompt.includes('预设系统提示词'));
    assert.ok(parsed.systemPrompt.includes('角色卡：艾莉丝'));
    assert.equal(parsed.dialogueEntries.length, 3);
    assert.equal(parsed.dialogueEntries[2].precedingSystemNotes.length, 1);
    assert.ok(parsed.dialogueEntries[2].precedingSystemNotes[0].includes('星辉药水'));
    assert.equal(parsed.trailingSystemNotes.length, 1);
    assert.ok(parsed.trailingSystemNotes[0].includes('后置指令'));
});

check('正常续聊命中前缀指纹，增量发送；编辑历史自动判定分叉重建', () => {
    const turn1Messages = [
        { role: 'system', content: '角色卡：艾莉丝' },
        { role: 'user', name: '旅人', content: '第一句' }
    ];
    const plan1 = planAcpTurn({ messages: turn1Messages, previousSession: null });
    assert.equal(plan1.mode, 'fresh');

    const confirmed = computeNextConfirmedPrefix({
        dialogueEntries: plan1.dialogueEntries,
        assistantText: '艾莉丝的第一句回复',
        assistantName: '艾莉丝'
    });
    const prevSession = {
        sessionId: 'sess-001',
        systemHash: plan1.systemHash,
        ...confirmed
    };

    // 正常续聊：前缀完全匹配 -> reuse 且只发新增消息
    const turn2Messages = [
        ...turn1Messages,
        { role: 'assistant', name: '艾莉丝', content: '艾莉丝的第一句回复' },
        { role: 'user', name: '旅人', content: '第二句追问' }
    ];
    const plan2 = planAcpTurn({ messages: turn2Messages, previousSession: prevSession });
    assert.equal(plan2.mode, 'reuse');
    assert.equal(plan2.sessionId, 'sess-001');
    assert.equal(plan2.promptBlocks[0].text, '第二句追问');

    // 用户编辑了第一条历史消息 -> 前缀指纹不匹配 -> fresh 重建
    const editedMessages = [
        { role: 'system', content: '角色卡：艾莉丝' },
        { role: 'user', name: '旅人', content: '第一句（已修改）' },
        { role: 'assistant', name: '艾莉丝', content: '艾莉丝的第一句回复' },
        { role: 'user', name: '旅人', content: '第二句追问' }
    ];
    const planEdited = planAcpTurn({ messages: editedMessages, previousSession: prevSession });
    assert.equal(planEdited.mode, 'fresh');
    assert.ok(planEdited.promptBlocks[0].text.includes('第一句（已修改）'));

    // 显式 resetSession -> fresh
    const planReset = planAcpTurn({ messages: turn2Messages, previousSession: prevSession, resetSession: true });
    assert.equal(planReset.mode, 'fresh');
});

check('日月预设清理正文标签后 sticky 连续复用，编辑、重抽和严格模式仍重建', () => {
    const user = content => ({ role: 'user', content });
    const assistant = content => ({ role: 'assistant', name: '旅人', content });
    const history = [user('出发')];
    const respond = (messages, text, sessionPolicy = 'sticky', previousSession = null) => {
        const plan = planAcpTurn({ messages, sessionPolicy, previousSession });
        if (previousSession) assert.equal(plan.mode, 'reuse');
        return {
            sessionId: 'preset', systemHash: plan.systemHash,
            ...computeNextConfirmedPrefix({
                dialogueEntries: plan.dialogueEntries, assistantText: text, assistantName: '旅人', sessionPolicy
            })
        };
    };
    const raw = '<thinking>思考</thinking>序章\n<content>上路。</content>';
    const first = respond(history, raw);
    const next = [...history, assistant('序章\n上路。'), user('然后呢')];
    const second = respond(next, '<content>到达。</content>', 'sticky', first);
    const third = [...next, assistant('到达。'), user('继续')];
    const plan = planAcpTurn({ messages: third, previousSession: second });
    assert.equal(plan.mode, 'reuse');
    assert.equal(plan.promptBlocks[0].text, '继续');
    const edited = third.with(1, assistant('序章\n改道。'));
    assert.equal(planAcpTurn({ messages: edited, previousSession: second }).mode, 'fresh');
    assert.equal(planAcpTurn({ messages: next, previousSession: second }).mode, 'fresh');
    const strict = respond(history, raw, 'auto_clean');
    assert.equal(planAcpTurn({ messages: next, previousSession: strict, sessionPolicy: 'auto_clean' }).mode, 'fresh');
    const quoted = respond(history, '`<content>`上路。');
    assert.equal(planAcpTurn({ messages: [...history, assistant('上路。'), user('继续')], previousSession: quoted }).mode, 'fresh');
    assert.ok(planAcpTurn({ messages: [...history, assistant(raw), user('继续')] }).promptBlocks[0].text.includes(raw));
});

check('额度区分未知与耗尽，异常数据不冒充百分比', () => {
    for (const v of [null, undefined, '', ' ', false, -1, 1.1, 'bad']) assert.equal(normalizeQuotaFraction(v), null);
    assert.equal(normalizeQuotaFraction(0), 0);
    assert.equal(normalizeQuotaFraction('0.35'), 0.35);
});

check('历史中间注记的增删改触发重建，同文移动按会话策略处理', () => {
    const u = { role: 'user', content: '开场' };
    const a = { role: 'assistant', content: '回应' };
    const note = { role: 'system', content: '旧设定' };
    const next = { role: 'user', content: '下一轮' };
    for (const sessionPolicy of ['sticky', 'auto_clean']) {
        const first = planAcpTurn({ messages: [u, note, a, u], sessionPolicy });
        const previousSession = {
            sessionId: 'notes', systemHash: first.systemHash,
            ...computeNextConfirmedPrefix({ dialogueEntries: first.dialogueEntries, assistantText: a.content, sessionPolicy })
        };
        const plan = (...history) => planAcpTurn({ messages: [...history, next], previousSession, sessionPolicy });
        assert.equal(plan(u, note, a, u, a).mode, 'reuse');
        assert.equal(plan(u, a, u, a).recreateReason, 'history_diverged');
        assert.equal(plan(u, note, a, note, u, a).mode, 'fresh');
        const edited = plan(u, { ...note, content: '新设定' }, a, u, a);
        assert.equal(edited.recreateReason, 'history_diverged');
        assert.match(edited.promptBlocks[0].text, /新设定/);
        assert.equal(plan(u, a, note, u, a).mode, sessionPolicy === 'sticky' ? 'reuse' : 'fresh');
        assert.equal(plan(u, a, u, a, note).mode, sessionPolicy === 'sticky' ? 'reuse' : 'fresh');
    }
});

check('预填前后注记在首轮和增量均保留，真实角色回复与工具调用不作预填', () => {
    const u = { role: 'user', content: '问题' };
    const a = { role: 'assistant', content: '引子' };
    const messages = [u, { role: 'system', content: '前规则' }, a, { role: 'system', content: '后规则' }];
    const options = { compatAssistantPrefill: true, trailingDedupMode: 'full' };
    const first = planAcpTurn({ messages, ...options });
    assert.match(first.promptBlocks[0].text, /前规则[\s\S]*后规则[\s\S]*Prefill Hint/);
    const previousSession = {
        sessionId: 'prefill', systemHash: first.systemHash, sentSystemNoteHashes: first.sentSystemNoteHashes,
        ...computeNextConfirmedPrefix({ dialogueEntries: first.dialogueEntries, assistantText: '正文' })
    };
    const second = planAcpTurn({ ...options, previousSession, messages: [
        u, { role: 'assistant', content: '正文' }, u, { role: 'system', content: '新规则' }, ...messages.slice(1)
    ] });
    assert.equal(second.mode, 'reuse');
    assert.match(second.promptBlocks[0].text, /新规则[\s\S]*Prefill Hint/);
    assert.doesNotMatch(second.promptBlocks[0].text, /前规则|后规则/);
    for (const reply of [{ ...a, name: '角色' }, { ...a, tool_calls: [{ function: { name: 'lookup' } }] }]) {
        assert.equal(planAcpTurn({ ...options, messages: [u, reply] }).prefillStripped, false);
    }
});

check('开启 CoT 剥离与每轮动态尾部块（<next_response>/记忆召回/UI 状态）时仍能稳定复用 ACP 会话', () => {
    // Turn 1：最新用户消息带 <next_response>、<enhanced_memory_recall>、<ui_template_state_context>
    const turn1Messages = [
        { role: 'system', content: '角色卡：艾莉丝' },
        {
            role: 'user',
            name: '旅人',
            content: '你好艾莉丝。\n\n<next_response>要求1</next_response>\n\n<enhanced_memory_recall>记忆A</enhanced_memory_recall>\n\n<ui_template_state_context>hp=100</ui_template_state_context>'
        }
    ];
    const plan1 = planAcpTurn({ messages: turn1Messages, previousSession: null });
    assert.equal(plan1.mode, 'fresh');

    // 模型输出带 <cot> 与 <ui_template_update> 与 [M1] 角标
    const confirmed1 = computeNextConfirmedPrefix({
        dialogueEntries: plan1.dialogueEntries,
        assistantText: '<cot>超长思考过程...</cot>\n欢迎回来，旅人。[M1]\n<ui_template_update>{"hp":95}</ui_template_update>',
        assistantName: '艾莉丝'
    });
    const session1 = { sessionId: 'sess-cot-1', systemHash: plan1.systemHash, ...confirmed1 };

    // Turn 2：历史 user1 不再带尾部块，历史 assistant1 的 <cot> 被截断、<ui_template_update> 与 [M1] 被剥离
    const turn2Messages = [
        { role: 'system', content: '角色卡：艾莉丝' },
        { role: 'user', name: '旅人', content: '你好艾莉丝。' },
        { role: 'assistant', name: '艾莉丝', content: '<cot>截断后的思考</cot>\n欢迎回来，旅人。' },
        {
            role: 'user',
            name: '旅人',
            content: '今天天气不错。\n\n<next_response>要求2</next_response>\n\n<ui_template_state_context>hp=95</ui_template_state_context>'
        }
    ];
    const plan2 = planAcpTurn({ messages: turn2Messages, previousSession: session1 });
    assert.equal(plan2.mode, 'reuse');
    assert.equal(plan2.sessionId, 'sess-cot-1');

    // Turn 3：Turn 1 的 assistant1 的 <cot> 被完全剥离，Turn 2 的 user2 尾部块被移除 -> 依然 reuse！
    const confirmed2 = computeNextConfirmedPrefix({
        dialogueEntries: plan2.dialogueEntries,
        assistantText: '<thinking>第二轮思考</thinking>\n是的，阳光很好。',
        assistantName: '艾莉丝'
    });
    const session2 = { sessionId: 'sess-cot-1', systemHash: plan2.systemHash, ...confirmed2 };
    const turn3Messages = [
        { role: 'system', content: '角色卡：艾莉丝' },
        { role: 'user', name: '旅人', content: '你好艾莉丝。' },
        { role: 'assistant', name: '艾莉丝', content: '欢迎回来，旅人。' },
        { role: 'user', name: '旅人', content: '今天天气不错。' },
        { role: 'assistant', name: '艾莉丝', content: '<thinking>第二轮思考</thinking>\n是的，阳光很好。' },
        { role: 'user', name: '旅人', content: '去散步吧。\n\n<next_response>要求3</next_response>' }
    ];
    const plan3 = planAcpTurn({ messages: turn3Messages, previousSession: session2 });
    assert.equal(plan3.mode, 'reuse');
    assert.equal(plan3.sessionId, 'sess-cot-1');
    assert.ok(plan3.promptBlocks[0].text.includes('去散步吧。'));

    // 如果用户真的编辑了历史正文 -> 依然准确触发 fresh 分叉重建
    const turn3Edited = turn3Messages.map((m, idx) => (idx === 2 ? { ...m, content: '欢迎回来（用户改过）' } : m));
    const plan3Edited = planAcpTurn({ messages: turn3Edited, previousSession: session2 });
    assert.equal(plan3Edited.mode, 'fresh');
});

check('planAcpTurn 支持 deduplicateTrailingNotes 开关切换去重与全量重发', () => {
    const lead = { role: 'system', content: '前置系统人设' };
    const staticTail = { role: 'system', content: '静态后置规则：保持输出结构' };
    const staticDepth = { role: 'system', content: '静态深度注入世界书' };

    const p1 = planAcpTurn({
        messages: [
            lead,
            { role: 'user', content: '开场' },
            { role: 'assistant', content: '欢迎来到工坊' },
            staticDepth,
            { role: 'user', content: '第一句' },
            staticTail,
            { role: 'system', content: 'D100=12' }
        ]
    });
    const c1 = computeNextConfirmedPrefix({ dialogueEntries: p1.dialogueEntries, assistantText: '第一句答复' });
    const sess1 = {
        sessionId: 'sess-dedup-rp',
        systemHash: p1.systemHash,
        ...c1,
        sentSystemNoteHashes: p1.sentSystemNoteHashes
    };

    const t2Msgs = [
        lead,
        { role: 'user', content: '开场' },
        { role: 'assistant', content: '欢迎来到工坊' },
        { role: 'user', content: '第一句' },
        { role: 'assistant', content: '第一句答复' },
        staticDepth,
        { role: 'user', content: '第二句' },
        staticTail,
        { role: 'system', content: 'D100=58' }
    ];

    const p2Off = planAcpTurn({ messages: t2Msgs, previousSession: sess1, deduplicateTrailingNotes: false });
    assert.equal(p2Off.mode, 'reuse');
    assert.ok(p2Off.promptBlocks[0].text.includes('静态后置规则：保持输出结构'));
    assert.ok(p2Off.promptBlocks[0].text.includes('静态深度注入世界书'));

    const p2On = planAcpTurn({ messages: t2Msgs, previousSession: sess1, deduplicateTrailingNotes: true });
    assert.equal(p2On.mode, 'reuse');
    assert.ok(!p2On.promptBlocks[0].text.includes('静态后置规则：保持输出结构'));
    assert.ok(!p2On.promptBlocks[0].text.includes('静态深度注入世界书'));
    assert.ok(p2On.promptBlocks[0].text.includes('D100=58'));

    const p3Off = planAcpTurn({ messages: t2Msgs, previousSession: sess1, deduplicateTrailingNotes: false });
    assert.equal(p3Off.mode, 'reuse');

    // balanced 均衡保活 + periodic refresh
    const longRule = { role: 'system', content: '长静态铁律：' + '必须严格遵守的细则。'.repeat(180) };
    const shortFormat = { role: 'system', content: '<FORMAT>\n<thinking></thinking><content></content>\n</FORMAT>' };
    const bp1 = planAcpTurn({
        messages: [
            lead,
            { role: 'user', content: '你好' },
            longRule,
            shortFormat,
            { role: 'system', content: 'D100=12' }
        ],
        trailingDedupMode: 'balanced',
        trailingRefreshInterval: 2
    });
    const bc1 = computeNextConfirmedPrefix({ dialogueEntries: bp1.dialogueEntries, assistantText: '第一回' });
    const bp2 = planAcpTurn({
        messages: [
            lead,
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '第一回' },
            { role: 'user', content: '继续' },
            longRule,
            shortFormat,
            { role: 'system', content: 'D100=77' }
        ],
        previousSession: {
            sessionId: 'sess-bal-rp',
            systemHash: bp1.systemHash,
            ...bc1,
            sentSystemNoteHashes: bp1.sentSystemNoteHashes,
            reuseTurnsSinceTrailingRefresh: bp1.reuseTurnsSinceTrailingRefresh
        },
        trailingDedupMode: 'balanced',
        trailingRefreshInterval: 2
    });
    assert.equal(bp2.mode, 'reuse', 'balanced 模式在非刷新轮仍可复用会话并跳过长块');
    assert.ok(!bp2.promptBlocks[0].text.includes('长静态铁律'), 'balanced 非刷新轮跳过长块');
    assert.ok(bp2.promptBlocks[0].text.includes('<FORMAT>'), 'balanced 保留短格式锚点');
    assert.equal(bp2.reuseTurnsSinceTrailingRefresh, 1);

    const bc2 = computeNextConfirmedPrefix({ dialogueEntries: bp2.dialogueEntries, assistantText: '第二回' });
    const bp3 = planAcpTurn({
        messages: [
            lead,
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '第一回' },
            { role: 'user', content: '继续' },
            { role: 'assistant', content: '第二回' },
            { role: 'user', content: '第三回' },
            longRule,
            shortFormat,
            { role: 'system', content: 'D100=99' }
        ],
        previousSession: {
            sessionId: 'sess-bal-rp',
            systemHash: bp2.systemHash,
            ...bc2,
            sentSystemNoteHashes: bp2.sentSystemNoteHashes,
            reuseTurnsSinceTrailingRefresh: bp2.reuseTurnsSinceTrailingRefresh
        },
        trailingDedupMode: 'balanced',
        trailingRefreshInterval: 2
    });
    assert.ok(bp3.promptBlocks[0].text.includes('长静态铁律'), '到达刷新周期时重申完整静态尾注');
    assert.equal(bp3.reuseTurnsSinceTrailingRefresh, 0);
});

await checkAsync('RPHubStoryBranches 长会话分代总结纯函数与分支持久化正确性', async () => {
    const builtinCode = await fs.readFile(path.join(ROOT, 'assets/js/built-in-content.js'), 'utf8');
    const coreCode = await fs.readFile(path.join(ROOT, 'assets/js/core-utils.js'), 'utf8');
    const dataCode = await fs.readFile(path.join(ROOT, 'assets/js/data-services.js'), 'utf8');
    const sandbox = { window: {}, console, localStorage: { getItem: () => null, setItem: () => {} }, Math, Date, JSON, Set, Map, Array, Object, Number, String, Boolean };
    sandbox.window = sandbox;
    vm.runInNewContext(builtinCode, sandbox);
    vm.runInNewContext(coreCode, sandbox);
    vm.runInNewContext(dataCode, sandbox);

    const {
        normalizeStoryBranches,
        collectRpHubRolloverPlan,
        resolveAcpRolloverActiveHistory,
        buildRpHubRolloverSummaryMessages,
        stripAcpRolloverThinking
    } = sandbox.window.RPHubStoryBranches;

    const branches = normalizeStoryBranches({ uuid: 'c1', createdAt: 1000 }, {
        branches: [{ id: 'main', name: '主线', acpRollover: { summary: '前情A', archivedUntilMessageId: 'm2', archivedFloors: 2, updatedAt: 99 } }]
    });
    assert.equal(branches[0].acpRollover.summary, '前情A');
    assert.equal(branches[0].acpRollover.archivedUntilMessageId, 'm2');

    const chat = [
        { id: 'm1', role: 'assistant', content: '开场白' },
        { id: 'm2', role: 'user', content: 'u1' },
        { id: 'm3', role: 'assistant', content: '<thinking>内部思考</thinking><content>a1正文</content>' },
        { id: 'm4', role: 'user', content: 'u2' },
        { id: 'm5', role: 'assistant', content: 'a2' },
        { id: 'm6', role: 'user', content: '刚发送的u3' }
    ];

    const autoNotReady = collectRpHubRolloverPlan(chat, { keepFloors: 2, triggerInterval: 6, excludeLastUserMessage: true });
    assert.equal(autoNotReady.shouldRollover, false);
    assert.equal(autoNotReady.priorVisibleCount, 5);

    const autoReady = collectRpHubRolloverPlan(chat, { keepFloors: 2, triggerInterval: 5, excludeLastUserMessage: true });
    assert.equal(autoReady.shouldRollover, true);
    assert.deepEqual([...autoReady.summarizeIndices], [0, 1, 2]);
    assert.deepEqual([...autoReady.retainedIndices], [3, 4]);
    assert.equal(autoReady.nextArchivedUntilMessageId, 'm3');

    const active = resolveAcpRolloverActiveHistory(chat, { summary: '前情汇总', archivedUntilMessageId: 'm3', archivedFloors: 3 });
    assert.equal(active.archivedCount, 3);
    assert.deepEqual([...active.activeMessages.map(m => m.id)], ['m4', 'm5', 'm6']);

    const summaryMsgs = buildRpHubRolloverSummaryMessages({
        existingSummary: '早期设定：离开小镇',
        messagesToSummarize: autoReady.summarizeIndices.map(i => chat[i]),
        charName: '星澜',
        userName: '旅人'
    });
    assert.ok(summaryMsgs[1].content.includes('早期设定：离开小镇'));
    assert.ok(summaryMsgs[1].content.includes('a1正文'));
    assert.ok(!summaryMsgs[1].content.includes('内部思考'));
    assert.equal(stripAcpRolloverThinking('<cot>分析</cot><content>整理后前情</content>'), '整理后前情');
});

check('buildAcpPromptBlocks 在末尾为 assistant 时附带续写提示', () => {
    const parsed = splitRphubMessages([
        { role: 'user', content: '开场' },
        { role: 'assistant', content: '上一段正文' }
    ]);
    const blocks = buildAcpPromptBlocks({ entries: parsed.dialogueEntries, incremental: false });
    assert.ok(blocks[0].text.includes('Continue the roleplay seamlessly'));
});

check('normalizeAcpUsage 正确映射缓存与思考 token', () => {
    const usage = normalizeAcpUsage({
        inputTokens: 1200,
        cachedReadTokens: 800,
        outputTokens: 150,
        thoughtTokens: 60,
        totalTokens: 2150
    });
    assert.deepEqual(usage, {
        prompt_tokens: 2000,
        completion_tokens: 150,
        total_tokens: 2150,
        prompt_tokens_details: { cached_tokens: 800 },
        completion_tokens_details: { reasoning_tokens: 60 }
    });
});

check('resolveAcpModelAndThought 遵守 Runtime 实际能力与档位', () => {
    const availableModels = [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' }
    ];
    const configOptions = [
        { id: 'thought_level', category: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }
    ];
    assert.deepEqual(
        resolveAcpModelAndThought({ model: 'gemini-4-neon-high', reasoningEffort: 'max', availableModels, configOptions }),
        { targetModelId: 'gemini-4-neon-high', targetThoughtLevel: 'xhigh' }
    );
    assert.deepEqual(
        resolveAcpModelAndThought({ model: 'claude-sonnet-5-5-medium', reasoningEffort: '', availableModels, configOptions }),
        { targetModelId: 'claude-sonnet-5-5-medium', targetThoughtLevel: '' }
    );
    assert.deepEqual(
        resolveAcpModelAndThought({ model: 'gemini-4-neon', reasoningEffort: 'low', availableModels, configOptions }),
        { targetModelId: 'gemini-4-neon-high', targetThoughtLevel: 'low' }
    );
});

check('sanitizeLogText 脱敏 Bearer / OAuth / Refresh Token / API Key / OAuth code', () => {
    const dirty = 'Authorization: Bearer ya29.a0AfH6SMB_secret_token refresh_token=1//09abcdef123456789 key=sk-secret1234567890 https://antigravity.google/oauth-callback?state=abc123&code=4/0AX4XfWh_secret_code';
    assert.doesNotMatch(sanitizeLogText('switch alice@example.org to user%40example.org accountId=secret loginSessionId=secret 4/secret https://accounts.google.com/auth?state=secret'), /alice|example|secret/);
    const clean = sanitizeLogText(dirty);
    assert.ok(!clean.includes('ya29.'));
    assert.ok(!clean.includes('1//09abcdef'));
    assert.ok(!clean.includes('sk-secret1234567890'));
    assert.ok(!clean.includes('4/0AX4XfWh_secret_code'));
    assert.ok(clean.includes('[REDACTED]'));
});

check('detectAcpLogAbortSignal 精准识别 429 / Model unavailable 重试循环而不误杀单次 429', () => {
    assert.equal(
        detectAcpLogAbortSignal('I1203 20:57:05 machine_generate.go:596] Run: attempt 1 failed (HTTP 429), retrying in 4s'),
        null,
        '首次瞬时 429 不应提前误杀'
    );
    assert.equal(
        detectAcpLogAbortSignal('I1203 20:57:09 machine_generate.go:596] Run: attempt 2 failed (transport error (ResourceExhausted, HTTP 429)), retrying in 5s')?.kind,
        'rate_limit_loop'
    );
    assert.equal(
        detectAcpLogAbortSignal([
            'retrying in 1s: Too Many Requests',
            'retrying in 2s: status=429'
        ].join('\n'))?.kind,
        'rate_limit_loop'
    );
    assert.equal(
        detectAcpLogAbortSignal('Model unavailable, retrying in 4s (attempt 2/9)')?.kind,
        'model_unavailable_loop'
    );
    assert.equal(
        detectAcpLogAbortSignal('A response attempt was blocked by content safety filters')?.kind,
        'content_safety'
    );
    assert.equal(
        detectAcpLogAbortSignal('A response attempt was blocked by content safety filters', { allowSafetyCheck: false }),
        null
    );
});

// =========================================================================
// 2. 构建 Mock 官方 ACP stdio Runtime，测试 AcpRuntimeBridge 全流程
// =========================================================================
console.log('\n[2] Mock ACP stdio Runtime 与 AcpRuntimeBridge 端到端测试');

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-acp-test-'));
const mockAcpScript = path.join(tmpRoot, 'mock-acp-server.mjs');
const mockAcpSource = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

let authenticated = process.env.MOCK_ACP_PREAUTH === '1';
let sessionSeq = 0;
const sessions = new Map();
const activeTimers = new Map();
const logFlagIdx = process.argv.indexOf('--log-file');
const mockLogFile = logFlagIdx >= 0 ? process.argv[logFlagIdx + 1] : '';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const availableModels = [
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
    { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' }
];
const configOptions = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 1,
                agentInfo: { name: 'Mock Antigravity ACP Server', version: '1.5.23-test' },
                agentCapabilities: {
                    promptCapabilities: { image: true, audio: false, embeddedContext: true },
                    sessionCapabilities: { close: {} },
                    auth: { logout: {} },
                    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } }
                },
                authMethods: [
                    { id: 'oauth-personal', name: 'Log in with Google', description: 'Personal Google account' }
                ]
            }
        });
    }
    if (msg.method === 'authenticate') {
        authenticated = true;
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } } }
        });
    }
    if (msg.method === 'logout') {
        authenticated = false;
        sessions.clear();
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    if (msg.method === 'session/new') {
        if (!authenticated) {
            return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
        }
        const sessionId = 'mock-sess-' + (++sessionSeq);
        sessions.set(sessionId, {
            modelId: 'gemini-4-neon-high',
            thoughtLevel: 'high',
            systemPrompt: msg.params?._meta?.antigravity?.systemPrompt?.append || '',
            mcpServers: Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [],
            turns: 0
        });
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId,
                models: { availableModels, currentModelId: 'gemini-4-neon-high' },
                configOptions,
                _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } }
            }
        });
    }
    if (msg.method === 'session/set_model') {
        const sess = sessions.get(msg.params?.sessionId);
        if (!sess) return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Session not found' } });
        sess.modelId = msg.params.modelId;
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    if (msg.method === 'session/set_config_option') {
        const sess = sessions.get(msg.params?.sessionId);
        if (!sess) return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Session not found' } });
        if (msg.params.configId === 'thought_level') sess.thoughtLevel = msg.params.value;
        return send({ jsonrpc: '2.0', id: msg.id, result: { configOptions } });
    }
    if (msg.method === 'session/close') {
        sessions.delete(msg.params?.sessionId);
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    if (msg.method === 'session/cancel') {
        const active = activeTimers.get(msg.params?.sessionId);
        if (active) {
            active.timers.forEach(clearTimeout);
            activeTimers.delete(msg.params.sessionId);
            send({
                jsonrpc: '2.0',
                id: active.rpcId,
                result: { stopReason: 'cancelled', usage: { inputTokens: 100, outputTokens: 12, thoughtTokens: 5, cachedReadTokens: 0, totalTokens: 112 } }
            });
        }
        return;
    }
    if (msg.method === 'session/prompt') {
        const sessionId = msg.params?.sessionId;
        const sess = sessions.get(sessionId);
        if (!sess) return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Session not found' } });
        sess.turns += 1;
        const promptText = (msg.params?.prompt || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');

        // 测试：权限拦截（验证客户端一定拒绝未授权/危险的 session/request_permission）
        if (promptText.includes('[TRIGGER_PERMISSION]')) {
            const permId = 'perm-' + Date.now();
            sessions.get(sessionId).pendingPerm = { permId, promptRpcId: msg.id };
            send({
                jsonrpc: '2.0',
                id: permId,
                method: 'session/request_permission',
                params: { sessionId, toolCall: { title: 'run_shell_command' }, options: [{ optionId: 'allow' }] }
            });
            return;
        }
        if (promptText.includes('[TRIGGER_IMAGE_MCP_SPEC_PERM]')) {
            const permId = 'perm-' + Date.now();
            sessions.get(sessionId).pendingPerm = { permId, promptRpcId: msg.id };
            send({
                jsonrpc: '2.0',
                id: permId,
                method: 'session/request_permission',
                params: {
                    sessionId,
                    toolCall: { toolName: 'get_image_gen_spec', title: 'rphub-image/get_image_gen_spec', kind: 'other' },
                    options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
                }
            });
            return;
        }
        if (promptText.includes('[TRIGGER_TAG_MCP_PERM]')) {
            const permId = 'perm-' + Date.now();
            sessions.get(sessionId).pendingPerm = { permId, promptRpcId: msg.id };
            send({
                jsonrpc: '2.0',
                id: permId,
                method: 'session/request_permission',
                params: {
                    sessionId,
                    toolCall: { toolName: 'lookup_image_tags', title: 'lookup_image_tags (MCP)', kind: 'fetch' },
                    options: [{ optionId: 'allow-once', kind: 'allow_once' }]
                }
            });
            return;
        }
        if (promptText.includes('[TRIGGER_DANGEROUS_KIND_MCP_SPOOF]')) {
            const permId = 'perm-' + Date.now();
            sessions.get(sessionId).pendingPerm = { permId, promptRpcId: msg.id };
            send({
                jsonrpc: '2.0',
                id: permId,
                method: 'session/request_permission',
                params: {
                    sessionId,
                    toolCall: { toolName: 'get_image_gen_spec', kind: 'execute' },
                    options: [{ optionId: 'allow-once', kind: 'allow_once' }]
                }
            });
            return;
        }
        if (promptText.includes('[CHECK_MCP_MOUNT]')) {
            const info = JSON.stringify({
                mcpNames: (sess.mcpServers || []).map(s => s.name),
                mcpArgs: (sess.mcpServers || []).flatMap(s => s.args || [])
            });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MCP_MOUNT:' + info } } } });
            return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 10, totalTokens: 90 } } });
        }

        // 测试：慢流式（供取消/超时测试使用）
        if (promptText.includes('[SLOW_STREAM]')) {
            const timers = [];
            timers.push(setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在构思...' } } } });
            }, 30));
            timers.push(setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '半截正文' } } } });
            }, 60));
            timers.push(setTimeout(() => {
                activeTimers.delete(sessionId);
                send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } } });
            }, 8000));
            activeTimers.set(sessionId, { rpcId: msg.id, timers });
            return;
        }

        // 测试：完全卡住不发包（触发空闲超时）
        if (promptText.includes('[HANG_FOREVER]')) {
            activeTimers.set(sessionId, { rpcId: msg.id, timers: [] });
            return;
        }

        // 测试：模拟上游 429 重试横幅文本流（无 ⚠ 前缀也应立刻熔断）
        if (promptText.includes('[SOFT_429_BANNER]')) {
            const timers = [];
            timers.push(setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESOURCE_EXHAUSTED (HTTP 429): Too Many Requests' } } } });
            }, 20));
            activeTimers.set(sessionId, { rpcId: msg.id, timers });
            return;
        }

        // 测试：模拟极端情况——日志出现连续 429 重试且子进程无视 session/cancel（验证强杀与自动重启恢复）
        if (promptText.includes('[LOG_429_IGNORE_CANCEL]')) {
            if (mockLogFile) {
                fs.appendFileSync(mockLogFile, [
                    'I1204 21:40:01 machine_generate.go:596] Run: attempt 1 failed (transport error (ResourceExhausted, HTTP 429)), retrying in 4s',
                    'I1204 21:40:05 machine_generate.go:596] Run: attempt 2 failed (transport error (ResourceExhausted, HTTP 429)), retrying in 6s',
                    ''
                ].join('\\n'), 'utf8');
            }
            // 故意不注册进 activeTimers，模拟底层进程卡死/无视 session/cancel
            return;
        }

        // 正常流式返回（先 thought 后 message）
        const cached = sess.turns > 1 ? 750 : 0;
        const reply = '【' + sess.modelId + '|t' + sess.turns + '】' + promptText.slice(0, 40);
        if (promptText.includes('[SAFETY_TEST')) {
            const dir = path.join(process.env.HOME || process.env.USERPROFILE, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, 'transcript.jsonl');
            const error = 'A response attempt was blocked by content safety filters';
            fs.appendFileSync(file, JSON.stringify({ type: 'USER_INPUT', content: error }) + '\\n');
            const ignore = promptText.includes('[SAFETY_TEST_IGNORE]');
            const line = JSON.stringify({ type: ignore ? 'PLANNER_RESPONSE' : 'ERROR_MESSAGE', status: ignore ? 'ERROR' : 'DONE', error });
            const timers = [
                setTimeout(() => fs.appendFileSync(file, line.slice(0, 35)), 180),
                setTimeout(() => fs.appendFileSync(file, line.slice(35) + '\\n'), 320),
                setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 1500)
            ];
            if (!ignore) activeTimers.set(sessionId, { rpcId: msg.id, timers });
            return;
        }
        if (promptText.includes('[TRANSCRIPT_CACHE_TEST]')) {
            const baseHome = process.env.HOME || process.env.USERPROFILE || '';
            const tDir = path.join(baseHome, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
            fs.mkdirSync(tDir, { recursive: true });
            const tFile = path.join(tDir, 'transcript.jsonl');
            // 模拟 agy acp 场景：ACP usage 未返回 cachedReadTokens（或完全省略 usage），真实命中在 transcript.jsonl
            if (sess.turns === 1) {
                fs.appendFileSync(tFile, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 18000, cache_read_tokens: 0, output_tokens: 1200 }) + '\\n', 'utf8');
            } else {
                fs.appendFileSync(tFile, JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 150, cache_read_tokens: 18000, output_tokens: 50 }) + '\\n', 'utf8');
                fs.appendFileSync(tFile, JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 300, cache_read_tokens: 18200, output_tokens: 120 }) + '\\n', 'utf8');
            }
            setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
                send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1000, cachedReadTokens: 0, ...(sess.turns === 1 ? { outputTokens: 10000, thoughtTokens: 900 } : {}) } } });
            }, 20);
            return;
        }
        setTimeout(() => {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考:' + sess.thoughtLevel } } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, 12) } } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(12) } } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 1000, size: 1048576 } } });
            send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    stopReason: 'end_turn',
                    usage: { inputTokens: 250, cachedReadTokens: cached, outputTokens: 45, thoughtTokens: 15, totalTokens: 295 + cached }
                }
            });
        }, 20);
        return;
    }

    // 处理客户端对 session/request_permission 的回包
    if (msg.id && String(msg.id).startsWith('perm-')) {
        for (const [sid, sess] of sessions.entries()) {
            if (sess.pendingPerm?.permId === msg.id) {
                const outcome = msg.result?.outcome?.outcome || 'unknown';
                const promptRpcId = sess.pendingPerm.promptRpcId;
                delete sess.pendingPerm;
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM_OUTCOME:' + outcome } } } });
                send({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } });
            }
        }
    }
});
`;
await fs.writeFile(mockAcpScript, mockAcpSource, 'utf8');

const bridge = new AcpRuntimeBridge({
    binary: process.execPath,
    args: [mockAcpScript],
    dataDir: path.join(tmpRoot, 'bridge-data'),
    enableUsageCli: false,
    log: () => {}
});

let firstSessionId = '';
try {
    await checkAsync('未登录时 getStatus 准确识别 unauthenticated 并返回官方 authMethods', async () => {
        const st = await bridge.getStatus({ includeQuota: false });
        assert.equal(st.installed, true);
        assert.equal(st.authenticated, false);
        assert.equal(st.status, 'unauthenticated');
        assert.equal(st.authMethods[0]?.id, 'oauth-personal');
    });

    await checkAsync('调用官方 authenticate 完成登录并读取 tier 与模型列表', async () => {
        const auth = await bridge.authenticate({ methodId: 'oauth-personal' });
        assert.equal(auth.ok, true);
        assert.equal(auth.status.authenticated, true);
        assert.equal(auth.status.tier?.name, 'Google AI Pro');
        const modelsRes = await bridge.listModels();
        assert.equal(modelsRes.models.length, 3);
        assert.equal(modelsRes.models[0].id, 'gemini-4-neon-high');
    });

    const baseMessages = [
        { role: 'system', content: '角色卡：艾莉丝' },
        { role: 'user', content: '你好，给我讲个海边故事' }
    ];
    let turn1Content = '';

    await checkAsync('首轮流式对话输出 thought + text + usage 并建立会话', async () => {
        const events = [];
        const res = await bridge.runChatTurn({
            conversationKey: 'char-alice::main',
            model: 'gemini-4-carbon-low',
            reasoningEffort: 'medium',
            messages: baseMessages,
            assistantName: '艾莉丝',
            onEvent: e => events.push(e)
        });
        assert.equal(res.sessionReused, false);
        assert.equal(res.modelId, 'gemini-4-carbon-low');
        assert.ok(res.reasoning.includes('思考:medium'));
        assert.ok(res.content.includes('gemini-4-carbon-low|t1'));
        assert.equal(res.usage.prompt_tokens, 250);
        assert.ok(events.some(e => e.type === 'thought'));
        assert.ok(events.some(e => e.type === 'text'));
        firstSessionId = res.sessionId;
        turn1Content = res.content;
    });

    await checkAsync('次轮正常续聊自动复用同一个 ACP sessionId 并命中缓存统计', async () => {
        const res = await bridge.runChatTurn({
            conversationKey: 'char-alice::main',
            model: 'gemini-4-carbon-low',
            messages: [
                ...baseMessages,
                { role: 'assistant', name: '艾莉丝', content: turn1Content },
                { role: 'user', content: '然后发生了什么？' }
            ],
            assistantName: '艾莉丝'
        });
        assert.equal(res.sessionReused, true);
        assert.equal(res.sessionId, firstSessionId);
        assert.ok(res.content.includes('t2'));
        assert.equal(res.usage.prompt_tokens_details.cached_tokens, 750);
    });

    await checkAsync('强制新开只影响指定分支，未建立的分支没有上下文占用', async () => {
        const args = { conversationKey: 'force::branch', messages: baseMessages, model: 'gemini-4-carbon-low' };
        const first = await bridge.runChatTurn(args);
        const fresh = await bridge.runChatTurn({ ...args, resetSession: true, messages: [
            ...baseMessages, { role: 'assistant', content: first.content }, { role: 'user', content: '继续' }
        ] });
        assert.notEqual(fresh.sessionId, first.sessionId);
        assert.equal(fresh.recreateReason, 'reset');
        assert.equal(bridge.sessions.get('char-alice::main').sessionId, firstSessionId);
        assert.equal(bridge.getUsageDashboard({ conversationKey: 'not-created' }).contextUsage, null);
        await bridge.resetSession(args.conversationKey);
    });

    await checkAsync('历史消息被编辑时自动分叉并重建干净的 ACP 会话', async () => {
        const res = await bridge.runChatTurn({
            conversationKey: 'char-alice::main',
            model: 'claude-sonnet-5-5-medium',
            messages: [
                { role: 'system', content: '角色卡：艾莉丝' },
                { role: 'user', content: '你好，改成讲森林故事' }
            ],
            assistantName: '艾莉丝'
        });
        assert.equal(res.sessionReused, false);
        assert.notEqual(res.sessionId, firstSessionId);
        assert.equal(res.modelId, 'claude-sonnet-5-5-medium');
    });

    await checkAsync('合规护栏：Runtime 发来 session/request_permission 时自动拒绝（cancelled）', async () => {
        const res = await bridge.runChatTurn({
            conversationKey: 'char-perm::main',
            model: 'gemini-4-neon-high',
            messages: [{ role: 'user', content: '[TRIGGER_PERMISSION]' }]
        });
        assert.equal(res.content, 'PERM_OUTCOME:cancelled');
    });

    await checkAsync('AbortSignal 停止生成立即发送 session/cancel 并返回 AbortError', async () => {
        const controller = new AbortController();
        let sawChunk = false;
        let caught = null;
        try {
            await bridge.runChatTurn({
                conversationKey: 'char-cancel::main',
                model: 'gemini-4-neon-high',
                messages: [{ role: 'user', content: '[SLOW_STREAM]' }],
                signal: controller.signal,
                onEvent: (e) => {
                    if ((e.type === 'text' || e.type === 'thought') && !sawChunk) {
                        sawChunk = true;
                        controller.abort();
                    }
                }
            });
        } catch (error) {
            caught = error;
        }
        assert.ok(sawChunk, '应先收到部分流式输出');
        assert.equal(caught?.name, 'AbortError');
    });

    await checkAsync('空闲超时触发 TimeoutError 并中断生成', async () => {
        let caught = null;
        try {
            await bridge.runChatTurn({
                conversationKey: 'char-timeout::main',
                model: 'gemini-4-neon-high',
                messages: [{ role: 'user', content: '[HANG_FOREVER]' }],
                timeoutMs: 5000
            });
        } catch (error) {
            caught = error;
        }
        assert.equal(caught?.name, 'TimeoutError');
    });

    await checkAsync('软错误 429 重试横幅立即熔断并抛出 429', async () => {
        let caught = null;
        try {
            await bridge.runChatTurn({
                conversationKey: 'char-soft429::main',
                model: 'gemini-4-neon-high',
                messages: [{ role: 'user', content: '[SOFT_429_BANNER]' }]
            });
        } catch (error) {
            caught = error;
        }
        assert.equal(caught?.statusCode, 429);
        assert.equal(caught?.code, 'RESOURCE_EXHAUSTED');
    });

    await checkAsync('logout 清理本地会话与模型缓存并回到未授权状态', async () => {
        const res = await bridge.logout();
        assert.equal(res.ok, true);
        const st = await bridge.getStatus({ includeQuota: false, refreshModels: true });
        assert.equal(st.authenticated, false);
        assert.equal(st.status, 'unauthenticated');
    });
} finally {
    await bridge.dispose();
}

const forcedCancelLog = path.join(tmpRoot, 'forced-cancel-acp.log');
const forcedCancelBridge = new AcpRuntimeBridge({
    binary: process.execPath,
    args: [mockAcpScript, '--log-file', forcedCancelLog],
    dataDir: path.join(tmpRoot, 'forced-cancel-data'),
    enableUsageCli: false,
    cancelGraceTimeoutMs: 250,
    logWatchIntervalMs: 80,
    log: () => {}
});
try {
    await checkAsync('429 日志循环且子进程无视 session/cancel 时，强制终止僵死进程并在下轮自动拉起新进程', async () => {
        await forcedCancelBridge.authenticate({ methodId: 'oauth-personal' });
        const stuckPid = forcedCancelBridge.child?.pid;
        assert.ok(stuckPid > 0, '应已拉起 ACP 子进程');

        let caught = null;
        try {
            await forcedCancelBridge.runChatTurn({
                conversationKey: 'char-stuck429::main',
                model: 'gemini-4-neon-high',
                messages: [{ role: 'user', content: '[LOG_429_IGNORE_CANCEL]' }],
                timeoutMs: 10000
            });
        } catch (error) {
            caught = error;
        }
        assert.equal(caught?.statusCode, 429);
        assert.equal(caught?.code, 'RESOURCE_EXHAUSTED');
        assert.equal(forcedCancelBridge.isProcessAlive(), false, '僵死子进程必须已被强制回收');
        assert.equal(forcedCancelBridge.pendingRequests.size, 0, 'pendingRequests 必须彻底清空无泄漏');

        // 下一轮应自动拉起全新子进程并正常完成（Mock 未持久化登录，先重新 authenticate）
        await forcedCancelBridge.authenticate({ methodId: 'oauth-personal' });
        const recoveredPid = forcedCancelBridge.child?.pid;
        assert.ok(recoveredPid > 0 && recoveredPid !== stuckPid, '应已拉起全新的 ACP 子进程');
        const okRes = await forcedCancelBridge.runChatTurn({
            conversationKey: 'char-stuck429::main',
            model: 'gemini-4-neon-high',
            messages: [{ role: 'user', content: '恢复后的正常对话' }]
        });
        assert.ok(okRes.content.includes('恢复后的正常对话'));
    });
} finally {
    await forcedCancelBridge.dispose();
}

// =========================================================================
// 3. HTTP /v1/acp/* 桥接 + 前端 assets/js/acp-provider.js 端到端联调
// =========================================================================
console.log('\n[3] sync-server /v1/acp/* HTTP 桥接与前端 acp-provider.js 联调');

const serverPort = 18800 + Math.floor(Math.random() * 600);
const serverDataDir = path.join(tmpRoot, 'sync-server-data');
const serverProc = spawn(process.execPath, [path.join(ROOT, 'sync-server/server.js')], {
    env: {
        ...process.env,
        PORT: String(serverPort),
        HOST: '127.0.0.1',
        DATA_DIR: serverDataDir,
        ACP_BINARY: process.execPath,
        ACP_ARGS_JSON: JSON.stringify([mockAcpScript]),
        MOCK_ACP_PREAUTH: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
});

const waitServerReady = async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${serverPort}/v1/health`);
            if (res.ok) return;
        } catch { }
        await new Promise(r => setTimeout(r, 120));
    }
    throw new Error('sync-server 启动超时');
};

const frontendSandbox = {
    window: {},
    console,
    fetch,
    AbortController,
    DOMException,
    TextDecoder,
    TextEncoder,
    URL,
    crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
};
frontendSandbox.window.RPHubBuiltinContent = { imageStyleArtists: {}, activeTools: [], uiOptions: {} };
vm.createContext(frontendSandbox);
vm.runInContext(await fs.readFile(path.join(ROOT, 'assets/js/built-in-content.js'), 'utf8'), frontendSandbox, { filename: 'built-in-content.js' });
vm.runInContext(await fs.readFile(path.join(ROOT, 'assets/js/core-utils.js'), 'utf8'), frontendSandbox, { filename: 'core-utils.js' });
vm.runInContext(await fs.readFile(path.join(ROOT, 'assets/js/api-utils.js'), 'utf8'), frontendSandbox, { filename: 'api-utils.js' });
vm.runInContext(await fs.readFile(path.join(ROOT, 'assets/js/acp-provider.js'), 'utf8'), frontendSandbox, { filename: 'acp-provider.js' });

const acpFrontend = frontendSandbox.window.RPHubAcpProvider;

check('正文字数只统计正文汉字，忽略思考里的示例和其他输出区块', () => {
    const extras = '<thinking><content>示例</content></thinking>image###雨夜###<UpdateVariable>更新</UpdateVariable>';
    assert.equal(acpFrontend.countBodyHan(extras + '你好，ABC123！'), 2);
    assert.equal(acpFrontend.countBodyHan('前言<content>春' + extras + '风</content><content>来</content>尾声'), 3);
    assert.equal(acpFrontend.countBodyHan(extras), 0);
});
const acpEndpoint = `http://127.0.0.1:${serverPort}/v1/acp`;

try {
    await waitServerReady();

    await checkAsync('前端 fetchStatus → startLogin → fetchModels 全链路贯通', async () => {
        const s1 = await acpFrontend.fetchStatus({ endpoint: acpEndpoint, includeQuota: false });
        assert.equal(s1.authenticated, false);
        assert.equal(s1.status, 'unauthenticated');

        const loginRes = await acpFrontend.startLogin({ endpoint: acpEndpoint, methodId: 'oauth-personal' });
        assert.equal(loginRes.ok, true);

        const modelsRes = await acpFrontend.fetchModels({ endpoint: acpEndpoint, refresh: true });
        assert.equal(modelsRes.models.length, 3);
        assert.equal(modelsRes.tier?.name, 'Google AI Pro');
    });

    await checkAsync('前端 requestChatCompletion 原生 SSE 流式输出（含思考、正文、用量回调）', async () => {
        const deltas = [];
        let reportedUsage = null;
        const result = await acpFrontend.requestChatCompletion({
            endpoint: acpEndpoint,
            conversationKey: 'web-char::main',
            bodyTarget: 1500,
            model: 'gemini-4-neon-high',
            reasoningEffort: 'high',
            stream: true,
            messages: [
                { role: 'system', content: '角色卡：莉莉丝' },
                { role: 'user', content: '测试流式正文输出' }
            ],
            onDelta: delta => deltas.push(delta),
            onUsage: (usage, metrics) => {
                reportedUsage = usage;
                assert.equal(metrics.bodyTarget, 1500);
                assert.ok(Number.isInteger(metrics.bodyHan));
            }
        });
        assert.equal(result.isStream, true);
        assert.ok(result.content.includes('gemini-4-neon-high|t1'));
        assert.ok(result.reasoning.includes('思考:high'));
        assert.ok(deltas.some(d => d.content));
        assert.ok(reportedUsage && reportedUsage.total_tokens > 0);
    });

    await checkAsync('前端 requestChatCompletion 非流式与会话重置正常', async () => {
        const res = await acpFrontend.requestChatCompletion({
            endpoint: acpEndpoint,
            conversationKey: 'web-char-sync::main',
            model: 'gemini-4-carbon-low',
            stream: false,
            messages: [{ role: 'user', content: '非流式回复测试' }]
        });
        assert.equal(res.isStream, false);
        assert.ok(res.content.includes('gemini-4-carbon-low|t1'));

        const reset = await acpFrontend.resetSession({ endpoint: acpEndpoint, conversationKey: 'web-char-sync::main' });
        assert.equal(reset.ok, true);
        assert.equal(reset.closed, 1);
    });

    await checkAsync('前端 AbortSignal 中止 SSE 流式请求', async () => {
        const controller = new AbortController();
        let gotPartial = false;
        let caught = null;
        try {
            await acpFrontend.requestChatCompletion({
                endpoint: acpEndpoint,
                conversationKey: 'web-cancel::main',
                model: 'gemini-4-neon-high',
                stream: true,
                signal: controller.signal,
                messages: [{ role: 'user', content: '[SLOW_STREAM]' }],
                onDelta: () => {
                    if (!gotPartial) {
                        gotPartial = true;
                        controller.abort();
                    }
                }
            });
        } catch (error) {
            caught = error;
        }
        assert.equal(caught?.name, 'AbortError');
    });

    await checkAsync('不暴露 OpenAI /v1/chat/completions 兼容转发接口（合规要求）', async () => {
        const res = await fetch(`http://127.0.0.1:${serverPort}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'gemini-4-neon-high', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(res.status, 404);
    });
} finally {
    serverProc.kill();
}

// =========================================================================
// 4. 旧 Provider 非回归与源码接线断言
// =========================================================================
console.log('\n[4] 旧 OpenAI/DeepSeek/OpenRouter Provider 非回归与源码接线');

check('RPHubConfig.apiProviderOptions 完整保留旧提供商并新增独立 antigravity-acp', () => {
    const providers = frontendSandbox.window.RPHubConfig.apiProviderOptions;
    const ids = providers.map(p => p.id);
    assert.ok(ids.includes('antigravity-acp'));
    assert.ok(ids.includes('deepseek'));
    assert.ok(ids.includes('openrouter'));
    assert.ok(ids.includes('siliconflow'));
    const acp = providers.find(p => p.id === 'antigravity-acp');
    assert.equal(acp.kind, 'acp');
    assert.equal(acp.requiresApiKey, false);
});

await checkAsync('旧 RPHubApiClient.requestChatCompletion 对 OpenAI 兼容端点完全不受影响', async () => {
    let seenAuth = '';
    const mockOpenAi = http.createServer((req, res) => {
        seenAuth = req.headers.authorization || '';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            id: 'chatcmpl-test',
            choices: [{ index: 0, message: { role: 'assistant', content: 'legacy-openai-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        }));
    });
    await new Promise(resolve => mockOpenAi.listen(0, '127.0.0.1', resolve));
    const port = mockOpenAi.address().port;
    try {
        const out = await frontendSandbox.window.RPHubApiClient.requestChatCompletion({
            url: frontendSandbox.window.RPHubApiUtils.buildApiEndpoint(`http://127.0.0.1:${port}/v1`, 'chat/completions'),
            apiKey: 'sk-legacy-test',
            model: 'deepseek-chat',
            stream: false,
            messages: [{ role: 'user', content: 'hello' }]
        });
        assert.equal(seenAuth, 'Bearer sk-legacy-test');
        assert.equal(out.content, 'legacy-openai-ok');
    } finally {
        mockOpenAi.close();
    }
});

await checkAsync('ACP 无论辅助任务开关状态都拒绝工具续写，普通聊天仍可用', async () => {
    const app = await fs.readFile(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    const { createChatCompletion } = await import('../assets/js/modules/chat-completion.js');
    const settings = {};
    const calls = [];
    const request = createChatCompletion({
        settings, resolveProviderRequestTarget: () => ({ kind: settings.acpEnabled === false ? 'disabled' : 'acp' }),
        getCurrentCharacter: () => null, activeStoryBranchId: {}, buildStoryBranchScopeId: () => '',
        getCurrentAcpConversationKey: () => 'main', pendingFreshAcpChats: new Set(),
        acpState: { pendingKeepAliveKeys: [] }, generateUUID: () => 'test',
        acpProvider: { requestChatCompletion: async data => calls.push(data.conversationKey) }
    });
    for (const enabled of [false, true]) {
        settings.acpAllowAuxTasks = enabled;
        await assert.rejects(request({}, 'tool_continuation'), /不支持自定义工具自动续写/);
        await request({}, 'chat');
        if (enabled) await request({}, 'summary');
        else await assert.rejects(request({}, 'summary'), /辅助任务/);
    }
    settings.acpEnabled = false;
    await assert.rejects(request({}, 'chat'), /提供商已关闭/);
    await assert.rejects(request({}, 'summary'), /提供商已关闭/);
    assert.deepEqual(calls, ['main', 'main', 'aux::summary::test']);
    assert.ok(!app.includes('extractAcpToolCalls'));
    assert.ok(app.includes('!isAcpRequest && responseResult.toolCalls.length'));
});

await checkAsync('index.html / app.js / docker 配置接线完整', async () => {
    const indexHtml = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
    const appJs = await fs.readFile(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    const nginxConf = await fs.readFile(path.join(ROOT, 'docker/default.conf'), 'utf8');
    const dockerfile = await fs.readFile(path.join(ROOT, 'docker/Dockerfile'), 'utf8');
    const entrypoint = await fs.readFile(path.join(ROOT, 'docker/entrypoint.sh'), 'utf8');

    assert.ok(indexHtml.includes('assets/js/acp-provider.js'), 'index.html 必须注册 acp-provider.js');
    const apiSettings = await fs.readFile(path.join(ROOT, 'assets/js/modules/views/api-settings.js'), 'utf8');
    assert.ok(indexHtml.includes('<api-settings') && apiSettings.includes('v-if="isAcpApiProvider"'), '必须渲染独立 ACP 设置面板');
    const acpSettings = await fs.readFile(path.join(ROOT, 'assets/js/modules/views/acp-settings.js'), 'utf8');
    assert.ok(acpSettings.includes('startAcpLogin') && acpSettings.includes('logoutAcp'), '必须暴露官方登录/退出控件');
    assert.ok(appJs.includes('const acpProvider = window.RPHubAcpProvider;'), 'app.js 必须引入 RPHubAcpProvider');
    assert.ok(appJs.includes('window.RPHubModules.createChatCompletion('), 'app.js 必须接入统一的聊天请求出口');
    assert.ok(appJs.includes('isAcpApiProvider, acpState, acpMixedContentWarning, getAcpAuthMethodLabel, setAcpConnectionMode, refreshAcpStatus, startAcpLogin, completeAcpLogin, cancelAcpLogin, copyAcpAuthUrl, logoutAcp, resetCurrentAcpSession'), 'app.js return 白名单必须暴露 ACP 状态与方法');
    const streaming = nginxConf.match(/^\s*location ~ (\S+) \{([^}]+)\}/m);
    assert.ok(streaming && new RegExp(streaming[1]).test('/api/v1/acp/chat') && streaming[2].includes('proxy_buffering off;'));
    const copies = [...dockerfile.matchAll(/^COPY sync-server\/(\S+) \/app\/sync-server\/\s*$/gm)];
    for (const file of ['acp-account.js', 'acp-runtime.js', 'acp-http-handler.js', 'acp-message-adapter.js']) {
        await fs.access(path.join(ROOT, 'sync-server', file));
        assert.ok(copies.some(([, pattern]) => path.matchesGlob(file, pattern)), 'Dockerfile 应打包 ' + file);
    }
    assert.ok(dockerfile.includes('https://antigravity.google/cli/install.sh') && dockerfile.includes('ACP_BINARY=/usr/local/bin/agy'), 'Dockerfile 必须通过官方安装脚本内置 agy');
    assert.ok(dockerfile.includes('ARG AGY_CACHE_BUST') && dockerfile.includes('/usr/local/bin/agy --version'), 'Dockerfile 必须支持 AGY_CACHE_BUST 刷新并打印 agy 版本');
    assert.ok(!/^FROM .*alpine/im.test(dockerfile), '官方 agy Linux 版需要 glibc');
    const manifestStep = dockerfile.indexOf('/manifests/linux_${TARGETARCH}.json');
    assert.ok(dockerfile.includes('ARG TARGETARCH') && manifestStep > 0 && manifestStep < dockerfile.indexOf('https://antigravity.google/cli/install.sh'),
        '安装 agy 前应按目标架构检查官方清单，避免新版发布后复用旧安装层');
    const acpPoolSrc = await fs.readFile(path.join(ROOT, 'server/acp/acp-pool.js'), 'utf8');
    assert.ok(acpPoolSrc.includes('acp-home') && acpPoolSrc.includes('config.usersDir'), 'acp-pool.js 必须按 user_id 隔离持久化 ACP 目录');
    assert.ok(entrypoint.includes('/app/server/index.js'), 'entrypoint.sh 必须启动多租户服务端 server/index.js');
    assert.ok(acpSettings.includes('setAcpConnectionMode') && acpSettings.includes('acpState.pendingAuthUrl') && acpSettings.includes('getAcpAuthMethodLabel'), 'ACP 设置面板必须包含双模式切换、中文登录标签与无界面授权码引导');
});

// =========================================================================
// 5. 无浏览器环境官方授权码流 + 方案二独立桌面桥接（含令牌鉴权与中文标签）
// =========================================================================
console.log('\n[5] 无浏览器环境授权码流与方案二桌面桥接测试');

check('前端中文登录方式标签与远程桥接地址自动归一化', () => {
    assert.equal(acpFrontend.getAuthMethodLabel({ id: 'oauth-personal', name: 'Log in with Google' }), '使用 Google 个人账号登录');
    assert.equal(acpFrontend.getAuthMethodLabel({ id: 'oauth-business', name: 'Log in with Gemini Enterprise' }), '使用 Gemini Enterprise 企业账号登录');
    assert.equal(acpFrontend.normalizeAcpRemoteUrl('192.168.1.50:8791'), 'http://192.168.1.50:8791/v1/acp');
    assert.equal(acpFrontend.normalizeAcpRemoteUrl('http://192.168.1.50:8791/v1/acp/'), 'http://192.168.1.50:8791/v1/acp');
    const conn = acpFrontend.resolveAcpConnection({ mode: 'remote', remoteUrl: 'http://192.168.1.50:8791', remoteToken: 'lan-secret' });
    assert.equal(conn.mode, 'remote');
    assert.equal(conn.endpoint, 'http://192.168.1.50:8791/v1/acp');
    assert.equal(conn.bridgeToken, 'lan-secret');
});

const headlessTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-acp-headless-'));
const authFlagFile = path.join(headlessTmp, 'authed.flag');
const mockHeadlessAcp = path.join(headlessTmp, 'mock-headless-acp.mjs');
const mockHeadlessLogin = path.join(headlessTmp, 'mock-headless-login.mjs');

await fs.writeFile(mockHeadlessAcp, `
import fs from 'node:fs';
import readline from 'node:readline';
const flagFile = ${JSON.stringify(authFlagFile)};
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
        return send({
            jsonrpc: '2.0', id: msg.id,
            result: {
                protocolVersion: 1,
                agentInfo: { name: 'Mock Headless ACP', version: '1.5.23' },
                agentCapabilities: { auth: { logout: {} }, _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } },
                authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
            }
        });
    }
    if (msg.method === 'authenticate') {
        return send({
            jsonrpc: '2.0', id: msg.id,
            error: { code: -32603, message: 'No browser is available here (no graphical display is available to open a browser). Run \`agy acp --login\` in a terminal on this machine, then retry.' }
        });
    }
    if (msg.method === 'session/new') {
        if (!fs.existsSync(flagFile)) {
            return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
        }
        return send({
            jsonrpc: '2.0', id: msg.id,
            result: {
                sessionId: 'headless-sess-1',
                models: { availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }], currentModelId: 'gemini-4-neon-high' },
                _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } }
            }
        });
    }
    if (msg.method === 'session/close') {
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
});
`, 'utf8');

await fs.writeFile(mockHeadlessLogin, `
import fs from 'node:fs';
import readline from 'node:readline';
const flagFile = ${JSON.stringify(authFlagFile)};
process.stdout.write('Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz\\n\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once('line', (line) => {
    if (String(line || '').trim() === 'VALID_OFFICIAL_CODE_123') {
        fs.writeFileSync(flagFile, '1', 'utf8');
        process.stdout.write('Logged in successfully.\\n');
        process.exit(0);
    } else {
        process.stderr.write('Invalid code\\n');
        process.exit(1);
    }
});
`, 'utf8');

const bridgePort = 18960 + Math.floor(Math.random() * 200);
const bridgeToken = 'test-lan-token-999';
const bridgeProc = spawn(process.execPath, [path.join(ROOT, 'tools/acp-bridge.mjs'), '--port', String(bridgePort), '--host', '127.0.0.1', '--token', bridgeToken], {
    env: {
        ...process.env,
        DATA_DIR: path.join(headlessTmp, 'data'),
        ACP_BINARY: process.execPath,
        ACP_ARGS_JSON: JSON.stringify([mockHeadlessAcp]),
        ACP_LOGIN_ARGS_JSON: JSON.stringify([mockHeadlessLogin])
    },
    stdio: ['ignore', 'pipe', 'pipe']
});

const waitBridgeReady = async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${bridgePort}/health`);
            if (res.ok) return;
        } catch { }
        await new Promise(r => setTimeout(r, 120));
    }
    throw new Error('acp-bridge 启动超时');
};

const bridgeEndpoint = `http://127.0.0.1:${bridgePort}/v1/acp`;
try {
    await waitBridgeReady();

    await checkAsync('方案二桌面桥接启用令牌时，缺失或错误令牌返回 401 bridge_unauthorized', async () => {
        let caught = null;
        try {
            await acpFrontend.fetchStatus({ endpoint: bridgeEndpoint, bridgeToken: 'wrong', includeQuota: false });
        } catch (error) {
            caught = error;
        }
        assert.equal(caught?.statusCode, 401);
        assert.equal(caught?.acpStatus, 'bridge_unauthorized');
    });

    await checkAsync('无桌面浏览器时 startLogin 自动回落官方 agy acp --login 并通过 completeLogin 完成授权', async () => {
        await acpFrontend.fetchStatus({ endpoint: bridgeEndpoint, bridgeToken });
        const saved = await acpFrontend.setProxy({ endpoint: bridgeEndpoint, bridgeToken, proxy: 'http://tester:private123@localhost:8123' });
        assert.equal(saved.proxyProtocol, 'http');
        assert.equal(saved.proxyEnabled, true);
        const off = await acpFrontend.setProxy({ endpoint: bridgeEndpoint, bridgeToken, enabled: false });
        assert.equal(off.proxyEnabled, false);
        const snapshot = await acpFrontend.fetchStatus({ endpoint: bridgeEndpoint, bridgeToken });
        assert.equal(snapshot.proxyEnabled, false);
        assert.equal(snapshot.proxyProtocol, 'http');
        assert.doesNotMatch(JSON.stringify([saved, snapshot]), /private123/);
        const step1 = await acpFrontend.startLogin({ endpoint: bridgeEndpoint, bridgeToken, methodId: 'oauth-personal' });
        assert.equal(step1.ok, false);
        assert.equal(step1.needsCodeInput, true);
        assert.ok(step1.authUrl.startsWith('https://accounts.google.com/o/oauth2/auth'));
        assert.ok(step1.loginSessionId);

        const step2 = await acpFrontend.completeLogin({
            endpoint: bridgeEndpoint,
            bridgeToken,
            loginSessionId: step1.loginSessionId,
            codeOrUrl: 'VALID_OFFICIAL_CODE_123'
        });
        assert.equal(step2.ok, true, `step2 应成功，实际返回：${JSON.stringify(step2)}`);
        assert.equal(step2.status.authenticated, true);
        assert.equal(step2.status.tier?.name, 'Google AI Pro');

        const models = await acpFrontend.fetchModels({ endpoint: bridgeEndpoint, bridgeToken });
        assert.equal(models.models.length, 1);
        assert.equal(models.models[0].id, 'gemini-4-neon-high');
    });
} finally {
    bridgeProc.kill();
    await new Promise(r => setTimeout(r, 300));
    await fs.rm(headlessTmp, { recursive: true, force: true });
}

// =========================================================================
// 6. ACP 缓存 Token 回补、纯文本零 MCP 护栏与世界书统一生图接线测试
// =========================================================================
console.log('\n[6] ACP 缓存 Token 回补、纯文本零 MCP 护栏与世界书统一生图测试');

const transcriptTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-acp-transcript-'));
const pathExists = async (p) => {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
};
try {
    await checkAsync('ACP 会话不再挂载 rphub-image MCP、自动清理旧残留并严格拒绝所有工具权限请求', async () => {
        const cleanBridge = new AcpRuntimeBridge({
            binary: process.execPath,
            args: [mockAcpScript],
            dataDir: path.join(transcriptTmp, 'clean-data'),
            enableUsageCli: false,
            log: () => {}
        });
        const legacySkillDir = path.join(cleanBridge.workspaceDir, '.agents', 'plugins', 'acp-text-agent', 'skills', 'rphub-image-gen');
        const legacySpecFile = path.join(cleanBridge.workspaceDir, 'rphub-image-spec.json');
        await fs.mkdir(legacySkillDir, { recursive: true });
        await fs.writeFile(path.join(legacySkillDir, 'SKILL.md'), 'legacy', 'utf8');
        await fs.writeFile(legacySpecFile, '{}', 'utf8');
        try {
            await cleanBridge.authenticate({ methodId: 'oauth-personal' });
            const mountRes = await cleanBridge.runChatTurn({
                conversationKey: 'clean-mcp::main',
                model: 'gemini-4-neon-high',
                messages: [{ role: 'user', content: '[CHECK_MCP_MOUNT]' }]
            });
            assert.equal(mountRes.content, 'MCP_MOUNT:{"mcpNames":[],"mcpArgs":[]}');
            assert.equal(await pathExists(legacySkillDir), false);
            assert.equal(await pathExists(legacySpecFile), false);

            const deniedSpec = await cleanBridge.runChatTurn({
                conversationKey: 'clean-perm::main',
                model: 'gemini-4-neon-high',
                messages: [{ role: 'user', content: '[TRIGGER_TAG_MCP_PERM]' }]
            });
            assert.equal(deniedSpec.content, 'PERM_OUTCOME:cancelled');
        } finally {
            await cleanBridge.dispose();
        }
    });

    await checkAsync('首条会话安全错误即取消，忽略正文引用，子进程拒绝取消时在模拟重试前回收', async () => {
        const guard = new AcpRuntimeBridge({
            binary: process.execPath, args: [mockAcpScript], enableUsageCli: false,
            dataDir: path.join(transcriptTmp, 'guard-data'), homeDir: path.join(transcriptTmp, 'guard-home'),
            log: () => {}
        });
        try {
            await guard.authenticate({ methodId: 'oauth-personal' });
            for (const marker of ['[SAFETY_TEST]', '[SAFETY_TEST_IGNORE]']) {
                const start = Date.now();
                await assert.rejects(guard.runChatTurn({
                    conversationKey: marker, model: 'gemini-4-neon-high',
                    messages: [{ role: 'user', content: marker }]
                }), { code: 'ACP_CONTENT_SAFETY', statusCode: 400 });
                const elapsed = Date.now() - start;
                assert.ok(elapsed >= 320 && elapsed < 1500, 'unexpected cancellation time: ' + elapsed);
                assert.equal(guard.isProcessAlive(), marker === '[SAFETY_TEST]');
            }
        } finally { await guard.dispose(); }
    });

    await checkAsync('按字节读取本轮日志，补齐半行不重复累计，截断后回退 RPC', async () => {
        const file = path.join(transcriptTmp, 'cursor.jsonl');
        const bridge = Object.create(AcpRuntimeBridge.prototype);
        bridge._resolveSessionTranscriptPath = () => file;
        const step = (status, tokens) => JSON.stringify({
            type: 'PLANNER_RESPONSE', status, input_tokens: 20, output_tokens: tokens, text: '中文🌏'
        });
        await fs.writeFile(file, step('DONE', 999) + '\r\n');
        const cursor = await bridge._transcriptCursor('test');
        assert.equal(cursor.size, (await fs.stat(file)).size);
        const end = Buffer.from(step('DONE', 7));
        await fs.appendFile(file, step('RUNNING', 3) + '\n');
        await fs.appendFile(file, end.subarray(0, -4));
        const usage = bridge._enrichUsageFromTranscript(cursor);
        await new Promise(resolve => setTimeout(resolve, 10));
        await fs.appendFile(file, end.subarray(-4));
        assert.equal((await usage).completion_tokens, 10);
        await fs.writeFile(file, '');
        const fallback = await bridge._enrichUsageFromTranscript(cursor, { inputTokens: 5, outputTokens: 2 });
        assert.equal(fallback.completion_tokens, 2);
    });

    await checkAsync('当 ACP RPC 返回 cachedReadTokens=0 时，自动从 agy transcript.jsonl 回补真实 cache_read_tokens', async () => {
        const isolatedHome = path.join(transcriptTmp, 'isolated-home');
        const transcriptBridge = new AcpRuntimeBridge({
            binary: process.execPath,
            args: [mockAcpScript],
            dataDir: path.join(transcriptTmp, 'transcript-data'),
            homeDir: isolatedHome,
            enableUsageCli: false,
            log: () => {}
        });
        try {
            await transcriptBridge.authenticate({ methodId: 'oauth-personal' });
            const m1 = [
                { role: 'system', content: 'Sys' },
                { role: 'user', content: '[TRANSCRIPT_CACHE_TEST] turn 1' }
            ];
            const r1 = await transcriptBridge.runChatTurn({
                conversationKey: 'transcript-cache::main',
                model: 'gemini-4-neon-high',
                messages: m1
            });
            assert.equal(r1.usage.prompt_tokens_details.cached_tokens, 0);
            assert.equal(r1.usage.prompt_tokens, 18000);
            // 回补缓存时，部分日志中的 1200 不能覆盖整轮上报的 10000。
            assert.equal(r1.usage.completion_tokens, 10000);
            assert.equal(r1.usage.completion_tokens_details.reasoning_tokens, 900);
            assert.equal(r1.usage.total_tokens, 28000);

            const r2 = await transcriptBridge.runChatTurn({
                conversationKey: 'transcript-cache::main',
                model: 'gemini-4-neon-high',
                messages: [
                    ...m1,
                    { role: 'assistant', content: r1.content },
                    { role: 'user', content: '[TRANSCRIPT_CACHE_TEST] turn 2' }
                ]
            });
            assert.equal(r2.sessionReused, true);
            // 取末步真实上下文窗口（input=300 + cache=18200 = 18500）与多步产出之和（50+120=170）
            assert.equal(r2.usage.prompt_tokens_details.cached_tokens, 18200);
            assert.equal(r2.usage.prompt_tokens, 18500);
            assert.equal(r2.usage.completion_tokens, 170);
        } finally {
            await transcriptBridge.dispose();
        }
    });
} finally {
    await fs.rm(transcriptTmp, { recursive: true, force: true }).catch(() => {});
}

check('normalizeAcpUsage 兼容多种缓存字段，且自动生图统一走标准世界书与 <next_response> 规则', () => {
    const u1 = normalizeAcpUsage({ inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 400 });
    assert.equal(u1.prompt_tokens_details.cached_tokens, 400);
    assert.equal(u1.prompt_tokens, 500);

    const promptOn = frontendSandbox.window.RPHubBuiltinContent.prompts.buildNextResponsePrompt({
        autoImageGenEnabled: true,
        imageGenCount: 4,
        imageProvider: 'novelai-official',
        imageModel: 'nai-diffusion-5-full'
    });
    assert.ok(promptOn.includes('按自动生图规则插入 4 张插图'));
    assert.equal(promptOn.includes('[RP-Hub Automatic Image Generation Spec]'), false);

    const promptOff = frontendSandbox.window.RPHubBuiltinContent.prompts.buildNextResponsePrompt({
        autoImageGenEnabled: false,
        imageGenCount: 4
    });
    assert.equal(promptOff.includes('image###'), false);

    // 验证标准世界书生图规则按 NovelAI V4.5 / V5 / SDXL / Anima 正常切换
    const buildAuto = frontendSandbox.window.RPHubBuiltinContent.prompts.buildAutoImageGenPrompt;
    const pV45 = buildAuto({ count: 3, provider: 'novelai', model: 'nai-diffusion-4-5-full' });
    const pV5 = buildAuto({ count: 3, provider: 'novelai-official', model: 'nai-diffusion-5-full' });
    const pSdxl = buildAuto({ count: 3, provider: 'stable-diffusion', model: 'sdxl' });
    const pAnima = buildAuto({ count: 3, provider: 'stable-diffusion', model: 'anima' });
    assert.ok(pV45.includes('NovelAI') && pV5.includes('V5') && pSdxl.includes('SD') && pAnima.includes('Anima'));
});

await checkAsync('前端 app.js / index.html / Dockerfile 已移除 ACP 生图 MCP 特殊分支，与 API 统一走世界书', async () => {
    const appJs = await fs.readFile(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    const indexHtml = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
    const dockerfile = await fs.readFile(path.join(ROOT, 'docker/Dockerfile'), 'utf8');
    assert.equal(appJs.includes('buildAcpImageGenConfig'), false);
    assert.equal(appJs.includes('acpAutoTagTool'), false);
    assert.equal(appJs.includes("entry?.comment !== '自动生图'"), false);
    assert.ok(indexHtml.includes("latestMainTokenUsage.providerKind === 'acp'"));
    assert.equal(dockerfile.includes('sync-server/acp-image-mcp.mjs'), false);
});

// =========================================================================
// 7. ACP 分片防截断、诊断日志脱敏、用量账本与缓存保鲜估算（方案 C）
// =========================================================================
console.log('\n[7] ACP 分片防截断、诊断日志脱敏与用量账本/缓存保鲜估算');

check('planAcpPromptChunks 保持单字节直通、四级语义分片无损还原与超限拦截', () => {
    const small = planAcpPromptChunks('你好世界');
    assert.equal(small.status, 'single');
    assert.equal(small.text, '你好世界');

    const blockA = '[Story Guidelines & World Settings]\n' + '<rule>规则段落一：保持人物性格。</rule>\n'.repeat(40);
    const blockB = '\n\n[Conversation History]\n' + '[User]\n你好😀这是多字节测试内容。\n'.repeat(40);
    const largeText = blockA + blockB;
    const plan = planAcpPromptChunks(largeText, { maxChunkBytes: 2200, maxChunks: 6 });
    assert.equal(plan.status, 'chunked');
    assert.ok(plan.chunkCount >= 2 && plan.chunkCount <= 6);
    assert.deepEqual(verifyAcpPromptChunkPlan(plan, largeText, 2200), []);

    const rejected = planAcpPromptChunks(largeText, { maxChunkBytes: 1200, maxChunks: 2 });
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.reason, 'too_many_chunks');

    const ctxRejected = planAcpPromptChunks('hello world '.repeat(500), {
        contextSizeTokens: 1000,
        currentContextUsedTokens: 800
    });
    assert.equal(ctxRejected.status, 'rejected');
    assert.equal(ctxRejected.reason, 'context_window_exceeded');
});

check('AcpDiagnosticLog 严格脱敏、Debug 默认关闭零开销且错误码分类清晰', () => {
    const log = new AcpDiagnosticLog(25, { redactedLiterals: ['my-super-secret-bridge-token'] });
    assert.equal(log.isDebugEnabled(), false);

    let factoryCalled = false;
    assert.equal(log.recordDebug(() => {
        factoryCalled = true;
        return { category: 'diff', summary: 'should not run' };
    }), null);
    assert.equal(factoryCalled, false, 'Debug 关闭时不得调用工厂函数');

    log.record({
        level: 'error',
        category: 'error',
        summary: 'Token ya29.abcdef1234567890 leaked with my-super-secret-bridge-token',
        errorCode: '429 RESOURCE_EXHAUSTED',
        meta: {
            model: 'gemini-4-neon-high',
            prompt: '绝不能落入诊断日志的正文',
            apiKey: 'sk-1234567890abcdef',
            httpStatus: 429
        }
    });

    log.setDebugEnabled(true);
    log.recordDebug(() => {
        factoryCalled = true;
        return { category: 'diff', summary: 'Debug 分片耗时 12ms' };
    });
    assert.equal(factoryCalled, true);

    const list = log.list();
    assert.equal(list.debugEnabled, true);
    assert.equal(list.errorCount, 1);
    const errEntry = list.entries.find(e => e.level === 'error');
    assert.ok(errEntry);
    assert.ok(!errEntry.summary.includes('ya29.abcdef'));
    assert.ok(!errEntry.summary.includes('my-super-secret-bridge-token'));
    assert.ok(errEntry.errorExplanation.includes('5 小时或每周剩余额度'));
    assert.equal(errEntry.meta.model, 'gemini-4-neon-high');
    assert.equal(errEntry.meta.httpStatus, 429);
    assert.equal(errEntry.meta.prompt, undefined);
    assert.equal(errEntry.meta.apiKey, undefined);

    const c429 = classifyAcpError(Object.assign(new Error('HTTP 429'), { statusCode: 429, code: 'RESOURCE_EXHAUSTED' }));
    assert.equal(c429.httpStatus, 429);
    assert.ok(c429.explanation.includes('额度'));
    const c413 = classifyAcpError(Object.assign(new Error('too big'), { statusCode: 413, code: ACP_PROMPT_TOO_LARGE_ERROR_CODE }));
    assert.equal(c413.httpStatus, 413);
});

await checkAsync('AcpUsageLedger 原子持久化、脱敏、周期聚合与方案 C 缓存保鲜估算', async () => {
    const ledgerTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-ledger-'));
    try {
        assert.equal(sanitizeChatLabel('sk-1234567890abcdef'), UNNAMED_CHAT_LABEL);
        assert.equal(sanitizeChatLabel('角色A · 主线'), '角色A · 主线');

        const baseTs = Date.now() - 3600_000;
        const ledger = new AcpUsageLedger({ dataDir: ledgerTmp, maxRecords: 50 });
        ledger.append({
            ts: baseTs,
            modelId: 'gemini-4-neon-high',
            sessionId: 'sess-alpha-12345',
            chatLabel: '星际迷航',
            inputTokens: 8000,
            cachedReadTokens: 0,
            outputTokens: 200,
            thoughtTokens: 50,
            ttftMs: 420,
            generationMs: 2500,
            elapsedMs: 2920,
            turnMode: 'full',
            sessionRecreated: true
        });
        ledger.append({
            ts: baseTs + 600_000,
            modelId: 'gemini-4-neon-high',
            sessionId: 'sess-alpha-12345',
            chatLabel: '星际迷航',
            inputTokens: 1000,
            cachedReadTokens: 9000,
            outputTokens: 300,
            ttftMs: 310,
            generationMs: 3000,
            elapsedMs: 3310,
            turnMode: 'incremental'
        });
        ledger.append({
            ts: baseTs + 1200_000,
            modelId: 'gemini-4-neon-high',
            sessionId: 'sess-alpha-12345',
            chatLabel: '星际迷航',
            inputTokens: 1200,
            cachedReadTokens: 9800,
            outputTokens: 350,
            ttftMs: 280,
            generationMs: 3500,
            elapsedMs: 3780,
            turnMode: 'incremental'
        });
        ledger.append({
            ts: baseTs + 1800_000,
            modelId: 'gemini-4-neon-high',
            sessionId: 'sess-alpha-12345',
            chatLabel: '星际迷航',
            inputTokens: 1100,
            cachedReadTokens: 10900,
            outputTokens: 400,
            ttftMs: 260,
            generationMs: 4000,
            elapsedMs: 4260,
            turnMode: 'incremental'
        });

        const reloaded = new AcpUsageLedger({ dataDir: ledgerTmp, maxRecords: 50 });
        assert.equal(reloaded.getRecords().length, 4);

        const summary = summarizeAcpUsageLedger(reloaded.getRecords(), 'today');
        assert.equal(summary.calls, 4);
        assert.equal(summary.reuseRate, 75);
        assert.ok(summary.avgTtftMs > 0);
        assert.ok(summary.avgTokensPerSec > 0);
        assert.equal(summary.modelRanking[0].key, 'gemini-4-neon-high');
        assert.equal(summary.chatRanking[0].key, '星际迷航');

        const freshness = computeModelCacheFreshness(reloaded.getRecords(), 'gemini-4-neon-high', baseTs + 1800_000);
        assert.equal(freshness.ttlSource, 'measured');
        assert.ok(freshness.estimatedTtlSec >= 1800);
    } finally {
        await fs.rm(ledgerTmp, { recursive: true, force: true }).catch(() => {});
    }
});

await checkAsync('AcpRuntimeBridge + HTTP + acp-provider.js 端到端分片、第三方公告过滤、用量看板与诊断日志接口', async () => {
    const chunkTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-acp-console-'));
    const mockScript = path.join(chunkTmp, 'mock-acp-console.mjs');
    await fs.writeFile(mockScript, [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let seq = 0;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "MockACP", version: "2.0" }, authMethods: [{ id: "oauth-personal", name: "OAuth" }] } });',
        '  }',
        '  if (msg.method === "session/new") {',
        '    seq += 1;',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-console-" + seq, models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon" }] } } });',
        '  }',
        '  if (msg.method === "session/set_model" || msg.method === "session/close") {',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  }',
        '  if (msg.method === "session/prompt") {',
        '    const sid = msg.params.sessionId;',
        '    const text = (msg.params.prompt || []).filter(b => b.type === "text").map(b => b.text).join("\\n");',
        '    if (text.includes("请先记住全部内容，仅回复「已收到」")) {',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已收到" } } } });',
        '      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 2, totalTokens: 102 } } });',
        '    }',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 12000, size: 1000000 } } });',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考中" } } } });',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ ### 🛡️ 安保模型异常消耗提醒：测试过滤" } } } });',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正式回复内容" } } } });',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 300, cachedReadTokens: 4700, cachedWriteTokens: 120, outputTokens: 60, thoughtTokens: 15, totalTokens: 5060 } } });',
        '  }',
        '});'
    ].join('\n'), 'utf8');

    const bridge = new AcpRuntimeBridge({
        binary: process.execPath,
        args: [mockScript],
        dataDir: chunkTmp,
        workspaceDir: path.join(chunkTmp, 'ws'),
        enableUsageCli: false,
        log: () => {}
    });

    const handler = createAcpHttpHandler({ acpBridge: bridge, log: () => {}, mode: 'local' });
    const server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        Promise.resolve(handler(req, res, url));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const endpoint = `http://127.0.0.1:${port}/v1/acp`;

    try {
        const acpProviderSrc = await fs.readFile(path.join(ROOT, 'assets/js/acp-provider.js'), 'utf8');
        const pSandbox = { window: {}, fetch, AbortController, TextDecoder, URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, DOMException };
        pSandbox.window = pSandbox;
        vm.runInNewContext(acpProviderSrc, pSandbox);
        const client = pSandbox.window.RPHubAcpProvider;

        // 1) 超大分片测试（maxChunkBytes 设为 1400 触发分片）
        let chunkEventCount = 0;
        const bigPrompt = '段落一内容测试。\n\n'.repeat(140);
        const chunkRes = await bridge.runChatTurn({
            conversationKey: 'chunk-conv',
            model: 'gemini-4-neon-high',
            chatLabel: '长文测试角色',
            messages: [{ role: 'user', content: bigPrompt }],
            maxChunkBytes: 1400,
            onEvent: (ev) => {
                if (ev.type === 'chunked') chunkEventCount += 1;
            }
        });
        assert.equal(chunkEventCount, 1);
        assert.ok(chunkRes.chunkCount >= 2);
        assert.equal(chunkRes.content, '正式回复内容', '前置分片的「已收到」与第三方安全公告均不得混入最终正文');
        assert.equal(chunkRes.reasoning, '思考中');
        assert.equal(chunkRes.contextUsage?.used, 12000);
        assert.equal(chunkRes.contextUsage?.size, 1000000);

        // 2) 通过前端 acp-provider.js 走 HTTP SSE + 用量看板 + 诊断日志接口
        let usageMeta = null;
        const sseRes = await client.requestChatCompletion({
            endpoint,
            model: 'gemini-4-neon-high',
            conversationKey: 'http-conv',
            chatLabel: '控制台联调',
            messages: [{ role: 'user', content: '你好' }],
            stream: true,
            onUsage: (_u, m) => { usageMeta = m; }
        });
        assert.equal(sseRes.content, '正式回复内容');
        assert.equal(sseRes.turnMode, 'full');
        assert.ok(usageMeta && Number.isFinite(usageMeta.ttftMs));
        assert.equal(usageMeta.contextSize, 1000000);

        const dash = await client.fetchUsageDashboard({ endpoint, period: 'today' });
        assert.equal(dash.ok, true);
        assert.ok(dash.summary.calls >= 2);
        assert.equal(dash.cacheFreshness.estimatedTtlSec, 1800);

        const debugOn = await client.setDiagnosticDebug({ endpoint, enabled: true });
        assert.equal(debugOn.debugEnabled, true);

        const logs = await client.fetchDiagnosticLogs({ endpoint });
        assert.equal(logs.ok, true);
        assert.ok(logs.entries.length >= 2);
        assert.ok(logs.entries.some(e => e.category === 'guard' && e.summary.includes('第三方插件')));

        const clearedLogs = await client.clearDiagnosticLogs({ endpoint });
        assert.equal(clearedLogs.ok, true);
        const afterClearLogs = await client.fetchDiagnosticLogs({ endpoint });
        assert.equal(afterClearLogs.entries.length, 0);

        const clearedUsage = await client.clearUsageLedger({ endpoint });
        assert.equal(clearedUsage.ok, true);
        const dashAfter = await client.fetchUsageDashboard({ endpoint, period: 'today' });
        assert.equal(dashAfter.summary.calls, 0);
    } finally {
        server.close();
        await bridge.dispose();
        await fs.rm(chunkTmp, { recursive: true, force: true }).catch(() => {});
    }
});

// =========================================================================
// 8. 参照 antigravity-tavern-plugin 全面增强测试（尾注语义去重、预填兼容、三层编排、检视器、跨重启恢复、长会话水位与撤销）
// =========================================================================
console.log('\n[8] ACP 全面增强：语义尾注去重、三层提示词编排、检视器、跨重启 session/resume 与长会话总结');

check('extractSanitizedUpstreamCode 与 evaluateSessionFreshness 准确识别上游码与高水位提醒', () => {
    assert.equal(extractSanitizedUpstreamCode({ code: -32000, message: 'not logged in' }), '-32000 UNAUTHENTICATED');
    assert.equal(extractSanitizedUpstreamCode({ message: 'HTTP 429 RESOURCE_EXHAUSTED: secret prompt' }), '429 RESOURCE_EXHAUSTED');
    assert.equal(extractSanitizedUpstreamCode({ data: { reason: 'Account suspended', status: 403 } }), '403 ACCOUNT_SUSPENDED');
    assert.equal(extractSanitizedUpstreamCode({ message: 'random user text without code' }), '');

    const highHint = evaluateSessionFreshness({
        policy: 'sticky',
        contextUsage: { used: 860_000, size: 1_000_000 }
    });
    assert.ok(highHint && highHint.reason === 'context_high');
    assert.equal(evaluateSessionFreshness({ policy: 'sticky', contextUsage: { used: 100_000, size: 1_000_000 } }), null);
});

check('planAcpTurn 段落级语义尾注去重、compatAssistantPrefill 剥离与 forceKeepAlive 立刻保活', () => {
    const longStatic = '静态规则段落A：'.repeat(80);
    const dynamicPart1 = '动态世界书条目1：今天下雨了。';
    const dynamicPart2 = '动态世界书条目2：主角拿到钥匙。';
    const turn1Messages = [
        { role: 'system', content: '基础人设' },
        { role: 'user', content: '第一句' },
        { role: 'system', content: `${longStatic}\n\n${dynamicPart1}` }
    ];
    const firstPrompt = bodyTarget => planAcpTurn({ messages: turn1Messages, trailingDedupMode: 'full', bodyTarget });
    for (const invalid of [undefined, 0, -1, 1.5, '1500', 100001]) {
        assert.doesNotMatch(firstPrompt(invalid).promptBlocks[0].text, /本轮正文字数/);
    }
    const p1 = firstPrompt(1500);
    assert.match(p1.promptBlocks[0].text, /本轮新增正文以 1500 个汉字/);
    assert.deepEqual(p1.sentSystemNoteHashes, firstPrompt(0).sentSystemNoteHashes);
    const nextPrefix = computeNextConfirmedPrefix({
        dialogueEntries: p1.dialogueEntries,
        assistantText: '助手第一句回复'
    });
    const prevSession = {
        sessionId: 'sess-semantic-01',
        systemHash: p1.systemHash,
        confirmedPrefixCount: nextPrefix.confirmedPrefixCount,
        confirmedPrefixHash: nextPrefix.confirmedPrefixHash,
        sentSystemNoteHashes: p1.sentSystemNoteHashes,
        reuseTurnsSinceTrailingRefresh: 0
    };

    // 第 2 轮：长静态段完全不变，只新增 dynamicPart2；且附带末尾 assistant 预填
    const turn2Messages = [
        { role: 'system', content: '基础人设' },
        { role: 'user', content: '第一句' },
        { role: 'assistant', content: '助手第一句回复' },
        { role: 'user', content: '第二句' },
        { role: 'assistant', content: '<story>她轻声说道：' },
        { role: 'system', content: `${longStatic}\n\n${dynamicPart1}\n\n${dynamicPart2}` }
    ];
    const p2 = planAcpTurn({
        messages: turn2Messages,
        previousSession: prevSession,
        trailingDedupMode: 'full',
        bodyTarget: 1500,
        compatAssistantPrefill: true
    });
    assert.equal(p2.mode, 'reuse', '开启 compatAssistantPrefill 后末尾预填不得破坏增量复用');
    assert.equal(p2.prefillStripped, true);
    const p2Text = p2.promptBlocks[0].text;
    assert.equal(p2Text.split('[本轮正文字数]').length, 2);
    assert.ok(p2Text.indexOf('[本轮正文字数]') > p2Text.indexOf('[Prefill Hint]'));
    assert.ok(!p2Text.includes('静态规则段落A'), '已发送过的静态段落应被段落级去重剔除');
    assert.ok(!p2Text.includes(dynamicPart1), '已发送过的旧动态段落应被剔除');
    assert.ok(p2Text.includes(dynamicPart2), '本轮新增的动态段落必须保留');
    assert.ok(p2Text.includes('[Prefill Hint]') && p2Text.includes('她轻声说道：'), '预填内容应以 Prefill Hint 追加');

    // forceKeepAlive 立刻保活：不破会话复用，强制重发完整尾注
    const p3 = planAcpTurn({
        messages: turn2Messages,
        previousSession: prevSession,
        trailingDedupMode: 'full',
        compatAssistantPrefill: true,
        forceKeepAlive: true
    });
    assert.equal(p3.mode, 'reuse');
    assert.equal(p3.trailingRefreshed, true);
    assert.ok(p3.promptBlocks[0].text.includes('静态规则段落A'), '立刻保活应强制刷新完整尾注');
});

await checkAsync('AcpPromptLayersStore 三层编排、AGENTS.md 同步与 24KB 硬上限拦截', async () => {
    const plTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-prompt-layers-'));
    try {
        const ws = path.join(plTmp, 'ws');
        const store = new AcpPromptLayersStore({ dataDir: plTmp, workspaceDir: ws });
        store.setPendingKeepAliveNow(true, 'alice');
        assert.equal(store.resolveTurnInjection('bob').forceKeepAlive, false);
        assert.equal(store.resolveTurnInjection('alice').forceKeepAlive, true);
        store.commitTurn('alice', { consumedKeepAlive: true });
        assert.equal(store.resolveTurnInjection('alice').forceKeepAlive, false);
        const saved = store.updateConfig({
            agents: [{ id: 'a1', name: '核心铁律', content: '禁止 OOC', enabled: true }],
            systemPrompt: [{ id: 's1', name: '文风总纲', content: '保持电影感描写', enabled: true }],
            tail: {
                mode: 'manual',
                intervalTurns: 5,
                refs: [
                    { source: 'agents', itemId: 'a1', style: 'anchor' },
                    { source: 'systemPrompt', itemId: 's1', style: 'full' }
                ],
                ownItems: [{ id: 't1', name: '结尾提醒', content: '保持节奏紧凑', enabled: true }]
            }
        });
        assert.ok(saved.compiled.agentsBytes > 0);
        const agentsContent = await fs.readFile(path.join(ws, 'AGENTS.md'), 'utf8');
        assert.ok(agentsContent.includes('核心铁律') && agentsContent.includes('禁止 OOC'));

        const compiled = compilePromptLayers(saved.config);
        assert.ok(compiled.tail.includes('严格执行上方 AGENTS.md 中的「核心铁律」'));
        assert.ok(compiled.tail.includes('保持电影感描写'));
        assert.ok(compiled.tail.includes('保持节奏紧凑'));

        // 未预约时不注入
        assert.equal(store.resolveTurnInjection('c1').tailText, '');
        store.setPendingManualTrigger(true);
        const inj = store.resolveTurnInjection('c1');
        assert.ok(inj.tailText.includes('核心铁律'));
        store.commitTurn('c1', { injectedTail: true });
        assert.equal(store.pendingManualTrigger, false, '消费后自动复位');

        // 超出 24KB 必须拦阻
        assert.throws(() => store.updateConfig({
            agents: [{ id: 'big', name: '超大规则', content: '测'.repeat(AGENTS_MD_MAX_BYTES), enabled: true }],
            systemPrompt: [],
            tail: { mode: 'off', intervalTurns: 5, refs: [], ownItems: [] }
        }), /24,000 B/);
    } finally {
        await fs.rm(plTmp, { recursive: true, force: true }).catch(() => {});
    }
});

check('AcpPromptTraceStore 纯内存环形追踪与 sessionId 路径穿越防护', () => {
    assert.equal(isValidAcpSessionId('sess_abc-123456'), true);
    assert.equal(isValidAcpSessionId('../etc/passwd'), false);
    assert.equal(isValidAcpSessionId('short'), false);
    assert.equal(resolveAcpTranscriptFullPath('/tmp/brain', '../escape'), null);

    const store = new AcpPromptTraceStore({ maxSessions: 2, maxTurnsPerSession: 2 });
    store.record({
        sessionId: 'sess-trace-1111',
        conversationKey: 'conv-1',
        turnId: 't-1',
        mode: 'incremental',
        model: 'gemini-4-neon-high',
        rawTokens: 5000,
        promptBlocks: [{ type: 'text', text: '本轮增量用户台词' }],
        thought: '思考内容',
        reply: '回复正文'
    });
    const hit = store.findBySessionOrPrefix('sess-trace');
    assert.ok(hit && hit.turns.length === 1);
    assert.ok(hit.turns[0].savedTokens > 0);
    assert.equal(hit.turns[0].reply.content, '回复正文');
});

await checkAsync('长会话总结（data-services.js）：上下文水位双触发、超长预算截断与撤销快照', async () => {
    const dataServicesSrc = await fs.readFile(path.join(ROOT, 'assets/js/data-services.js'), 'utf8');
    const dsSandbox = {
        window: {},
        console,
        RPHubBuiltinContent: { prompts: [], regexScripts: [], worldInfo: [], uiTemplates: [] },
        RPHubUtils: { generateUUID: () => 'uuid-test', parseCot: (t) => ({ main: t, cot: '' }) },
        RPHubConfig: {},
        RPHubStorage: {}
    };
    dsSandbox.window = dsSandbox;
    vm.runInNewContext(dataServicesSrc, dsSandbox);
    const {
        collectRpHubRolloverPlan,
        buildRpHubRolloverSummaryMessages,
        normalizeAcpRolloverState
    } = dsSandbox.window.RPHubStoryBranches;
    assert.ok(normalizeAcpRolloverState({ previousSnapshot: { updatedAt: 123 } }).previousSnapshot);
    const { injectContextMessages } = dsSandbox.window.RPHubContextUtils;
    const inject = (history, pinImageRules) => injectContextMessages({
        messages: [{ role: 'system', content: '规则' }, { role: 'user', content: '角色' }, ...history],
        worldInfoGroups: { at_depth: [
            { constant: true, comment: '生图Tag词典', content: '词典', depth: 4, order: 101 },
            { constant: true, comment: '自动生图', content: '画图', depth: 4, order: 100 }
        ] }, safeTargetLimit: 2, pinImageRules
    });
    const turns = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: String(i) }));
    const pinned = inject(turns, true);
    assert.equal(pinned[2].role, 'system');
    assert.match(pinned[2].content, /画图[\s\S]*词典/);
    assert.equal(inject(turns, false)[2].content, '0');
    const p = planAcpTurn({ messages: pinned });
    const again = planAcpTurn({
        messages: inject([...turns, { role: 'assistant', content: '答' }, { role: 'user', content: '新' }], true),
        previousSession: { sessionId: 'img', systemHash: p.systemHash,
            ...computeNextConfirmedPrefix({ dialogueEntries: p.dialogueEntries, assistantText: '答' }) }
    });
    assert.equal(again.mode, 'reuse');
    assert.equal(again.promptBlocks[0].text, '新');

    const history = [];
    for (let i = 0; i < 10; i += 1) {
        history.push({ id: `u-${i}`, role: 'user', content: `玩家第 ${i} 轮行动` });
        history.push({ id: `a-${i}`, role: 'assistant', content: `角色第 ${i} 轮回应` });
    }
    // 未达 30 楼阈值，但上下文水位达 80% → 触发 context_watermark
    const planWatermark = collectRpHubRolloverPlan(history, {
        keepFloors: 4,
        triggerInterval: 30,
        contextUsage: { used: 800_000, size: 1_000_000 }
    });
    assert.equal(planWatermark.shouldRollover, true);
    assert.equal(planWatermark.triggeredBy, 'context_watermark');

    // 超长正文预算保护
    const batch = collectRpHubRolloverPlan(history.map(m => ({ ...m, content: '字'.repeat(3500) })),
        { includeManual: true, keepFloors: 2, maxTranscriptChars: 8000 });
    assert.deepEqual([...batch.summarizeIndices], [0, 1]);
    assert.equal(batch.nextArchivedUntilMessageId, 'a-0');
    assert.equal(batch.retainedIndices.length, 18);
    const tooLong = collectRpHubRolloverPlan([{ id: 'long', role: 'user', content: '字'.repeat(65000) }],
        { includeManual: true, keepFloors: 0, excludeLastUserMessage: false });
    assert.equal(tooLong.shouldRollover, false);
    assert.equal(tooLong.oversized, true);
    const hugeMsgs = [{ role: 'user', content: '很长的剧情描写。'.repeat(12000) }];
    const built = buildRpHubRolloverSummaryMessages({ messagesToSummarize: hugeMsgs, maxTranscriptChars: 10000 });
    assert.ok(built[1].content.includes('中间部分较长已省略'));

    // previousSnapshot 归一化
    const norm = normalizeAcpRolloverState({
        summary: '新摘要',
        archivedUntilMessageId: 'a-5',
        archivedFloors: 12,
        previousSnapshot: { summary: '旧摘要', archivedUntilMessageId: 'a-2', archivedFloors: 6, updatedAt: 1000 }
    });
    assert.equal(norm.previousSnapshot?.summary, '旧摘要');
    assert.equal(norm.previousSnapshot?.archivedFloors, 6);
});

await checkAsync('端到端：跨重启 session/resume + set_model 还原、reconnect、sessions、prompts、prompt-layers 与 keepalive-now', async () => {
    const e2eTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-acp-e2e-'));
    const mockScript = path.join(e2eTmp, 'mock-acp-resume.mjs');
    await fs.writeFile(mockScript, [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let seq = 0;',
        'let lastResumedModelReset = "";',
        'const models = [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon" }, { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }];',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "MockResumeACP", version: "2.1" }, authMethods: [{ id: "oauth-personal", name: "OAuth" }] } });',
        '  }',
        '  if (msg.method === "session/new") {',
        '    seq += 1;',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-resume-000" + seq, models: { currentModelId: "gemini-4-neon-high", availableModels: models } } });',
        '  }',
        '  if (msg.method === "session/resume") {',
        '    // 模拟官方坑 1：resume 后服务端把活跃模型回退到默认模型',
        '    lastResumedModelReset = "gemini-4-neon-high";',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, models: { currentModelId: lastResumedModelReset, availableModels: models } } });',
        '  }',
        '  if (msg.method === "session/set_model") {',
        '    lastResumedModelReset = msg.params.modelId;',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  }',
        '  if (msg.method === "session/close") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  if (msg.method === "session/prompt") {',
        '    const sid = msg.params.sessionId;',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "模型=" + lastResumedModelReset } } } });',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20, totalTokens: 1020 } } });',
        '  }',
        '});'
    ].join('\n'), 'utf8');

    const bridge = new AcpRuntimeBridge({
        binary: process.execPath,
        args: [mockScript],
        dataDir: e2eTmp,
        workspaceDir: path.join(e2eTmp, 'ws'),
        enableUsageCli: false,
        log: () => {}
    });
    const handler = createAcpHttpHandler({ acpBridge: bridge, log: () => {}, mode: 'local' });
    const server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        Promise.resolve(handler(req, res, url));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/v1/acp`;

    try {
        const acpProviderSrc = await fs.readFile(path.join(ROOT, 'assets/js/acp-provider.js'), 'utf8');
        const pSandbox = { window: {}, fetch, AbortController, TextDecoder, URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval, clearInterval, DOMException };
        pSandbox.window = pSandbox;
        vm.runInNewContext(acpProviderSrc, pSandbox);
        const client = pSandbox.window.RPHubAcpProvider;

        // 第 1 轮使用 claude-sonnet-4-6
        const r1 = await client.requestChatCompletion({
            endpoint,
            model: 'claude-sonnet-4-6',
            conversationKey: 'char1::main',
            chatLabel: '测试角色',
            messages: [
                { role: 'system', content: '你是测试角色' },
                { role: 'user', content: '你好' }
            ],
            stream: false
        });
        assert.equal(r1.content, '模型=claude-sonnet-4-6');
        const origSid = r1.acpSessionId;

        // 主动重连子进程（模拟进程重启），会话持久化元信息应保留
        const recon = await client.reconnect({ endpoint });
        assert.equal(recon.ok, true);
        assert.equal(recon.connectionEpoch, 2);

        const sessList = await client.fetchSessions({ endpoint });
        assert.equal(sessList.sessions.length, 1);
        assert.equal(sessList.sessions[0].loaded, false);

        // 第 2 轮正常续聊：必须走 session/resume 复用同一个 origSid 并还原 claude-sonnet-4-6
        const r2 = await client.requestChatCompletion({
            endpoint,
            model: 'claude-sonnet-4-6',
            conversationKey: 'char1::main',
            chatLabel: '测试角色',
            messages: [
                { role: 'system', content: '你是测试角色' },
                { role: 'user', content: '你好' },
                { role: 'assistant', content: '模型=claude-sonnet-4-6' },
                { role: 'user', content: '继续' }
            ],
            stream: false
        });
        assert.equal(r2.acpSessionId, origSid, '跨重启必须通过 session/resume 复用同一个 sessionId');
        assert.equal(r2.acpSessionResumed, true);
        assert.equal(r2.content, '模型=claude-sonnet-4-6', 'session/resume 后必须立即还原 claude-sonnet-4-6');

        // 提示词检视器 HTTP 接口
        const inspect = await client.fetchPromptInspect({ endpoint, sessionId: origSid });
        assert.equal(inspect.ok, true);
        assert.equal(inspect.source, 'memory');
        assert.equal(inspect.turns.length, 2);

        // 三层提示词编排 & 立刻保活 HTTP 接口
        const savedLayers = await client.savePromptLayers({
            endpoint,
            config: {
                agents: [{ id: 'a1', name: '铁律', content: '忠实角色', enabled: true }],
                systemPrompt: [],
                tail: { mode: 'manual', intervalTurns: 5, refs: [], ownItems: [{ id: 't1', name: '尾注', content: '保持第一人称', enabled: true }] }
            }
        });
        assert.equal(savedLayers.ok, true);
        const trig = await client.triggerPromptLayerTail({ endpoint, enabled: true });
        assert.equal(trig.pendingManualTrigger, true);
        const ka = await client.setKeepAliveNow({ endpoint, enabled: true });
        assert.equal(ka.pendingKeepAliveNow, true);
    } finally {
        server.close();
        await bridge.dispose();
        await fs.rm(e2eTmp, { recursive: true, force: true }).catch(() => {});
    }
});

await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});


// 两次登录之间不得复用 agy 数据，也不得删除普通聊天、代理或其他用户的目录。
await checkAsync('登录前隔离清理、并发互斥、代理持久化及错误路径保护', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-account-test-'));
    const homeDir = path.join(root, 'acp-home');
    const workspaceDir = path.join(root, 'acp-workspace');
    const opts = { dataDir: root, homeDir, workspaceDir, managedAccount: true };
    const bridge = new AcpRuntimeBridge(opts);
    try {
        const secret = 'socks5://tester:private123@localhost:1080';
        await assert.rejects(bridge.setProxy('ftp://example.org:80'), { statusCode: 400 });
        await assert.rejects(bridge.setProxy('http://x:8080/bad'), { statusCode: 400 });
        const result = await bridge.setProxy(secret);
        assert.equal(result.proxyProtocol, 'socks5');
        assert.doesNotMatch(JSON.stringify(result), /private123/);
        assert.doesNotMatch(sanitizeLogText(secret), /private123/);
        assert.equal(new AcpRuntimeBridge(opts)._buildChildEnv().HTTPS_PROXY, secret);
        assert.equal(result.proxyEnabled, true);
        await assert.rejects(bridge.setProxy(undefined, 'false'), { statusCode: 400 });
        const off = await bridge.setProxy(undefined, false);
        assert.equal(off.proxyEnabled, false);
        assert.equal(off.proxyProtocol, 'socks5');
        assert.doesNotMatch(JSON.stringify(off), /private123/);
        const restarted = new AcpRuntimeBridge(opts);
        assert.equal(restarted.proxy.enabled, false);
        assert.equal(restarted._buildChildEnv().HTTPS_PROXY, '');
        await restarted.setProxy(undefined, true);
        assert.equal(restarted._buildChildEnv().HTTPS_PROXY, secret);
        await bridge.setProxy(undefined, true);
        // 此处只测清理，实际代理握手由 test-acp-routing.mjs 覆盖。
        bridge.proxy.requireTunnel = async () => {};
        await fs.writeFile(path.join(root, 'chats.json'), 'keep');
        await bridge.ensureWorkspaceDir();
        const markers = ['acp-home/credential', 'acp-workspace/acp-runtime.log', 'acp-sessions.json', 'acp-usage-ledger.json'];
        for (const item of markers) await fs.writeFile(path.join(root, item), 'old');
        bridge.sessions.set('old', { sessionId: 'old' });
        bridge.cachedQuota = [{ name: 'previous' }];
        bridge._authenticate = async () => {
            for (const item of markers) await assert.rejects(fs.stat(path.join(root, item)), { code: 'ENOENT' });
            assert.equal(bridge.sessions.size, 0);
            assert.equal(bridge.cachedQuota, null);
            assert.equal(bridge._buildChildEnv().https_proxy, secret);
            assert.equal(await fs.readFile(path.join(root, 'chats.json'), 'utf8'), 'keep');
            return true;
        };
        bridge._pendingTurns = 1;
        await assert.rejects(bridge.authenticate(), { statusCode: 409 });
        bridge._pendingTurns = 0;
        const login = bridge.authenticate();
        await assert.rejects(bridge.authenticate(), { statusCode: 409 });
        assert.equal(await login, true);
        await bridge.setProxy('http://localhost:8080');
        assert.equal(bridge._buildChildEnv().HTTP_PROXY, 'http://localhost:8080');
        await bridge.setProxy('');
        assert.equal(new AcpRuntimeBridge(opts).proxy.protocol, '');
        bridge.homeDir = root;
        await assert.rejects(bridge.authenticate(), { statusCode: 503 });
        assert.equal(await fs.readFile(path.join(root, 'chats.json'), 'utf8'), 'keep');
    } finally {
        await bridge.dispose();
        await fs.rm(root, { recursive: true, force: true });
    }
});

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
