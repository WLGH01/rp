// 前端拆分 ES Modules 与优化逻辑回归测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createMemoryContext } from '../assets/js/modules/memory-context.js';
import {
    createLruCache,
    createRafCoalescer,
    debounce,
    stripHeavyMarkupForMemory
} from '../assets/js/modules/perf-helpers.js';
import {
    REGEX_GROUPS,
    getRegexScriptGroupId,
    groupRegexScripts,
    countRegexGroups
} from '../assets/js/modules/regex-groups.js';
import {
    normalizeCharacterSortMode,
    normalizeCharacterRating,
    formatCharacterRating,
    compareCharacters
} from '../assets/js/modules/character-sort.js';
import {
    UNCATEGORIZED_KEY,
    isCharacterFavorited,
    normalizeCharacterCategory,
    normalizeCharacterTags,
    normalizeTagFilterList,
    collectCharacterTaxonomy,
    filterCharactersByTaxonomy,
    applyBatchTaxonomyPatch
} from '../assets/js/modules/character-taxonomy.js';
import {
    SELECTIVE_LOGIC,
    normalizeSelectiveLogic,
    estimateLorebookTokens,
    worldInfoKeyMatchesText,
    evaluateEntryKeysAgainstText,
    resolveWorldInfoEntries
} from '../assets/js/modules/lorebook-engine.js';
import { getPwaState } from '../assets/js/modules/pwa-register.js';
import { formatMediaUsageLabel } from '../assets/js/modules/server-auth-admin.js';
import { normalizeBodyTarget } from '../assets/js/modules/acp-console-controller.js';
import {
    isCharacterCardJsonFile,
    isCharacterCardPngFile,
    characterCardFingerprint
} from '../assets/js/modules/character-batch-import.js';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db/database.js';
import { createDataRepo } from '../server/db/data-repo.js';
import { createUsersRepo } from '../server/db/users-repo.js';

const ROOT = path.resolve(import.meta.dirname, '..');

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
        passed += 1;
    } catch (error) {
        console.error(`  ✗ ${name}\n    ${error.stack || error.message}`);
        failed += 1;
    }
};

console.log('\n[1] perf-helpers ES Module');
await test('createLruCache 正确淘汰最久未用项并刷新命中顺序', () => {
    const cache = createLruCache(16);
    for (let i = 0; i < 16; i += 1) cache.set(`k${i}`, i);
    assert.equal(cache.get('k0'), 0);
    cache.set('k16', 16);
    assert.equal(cache.has('k0'), true);
    assert.equal(cache.has('k1'), false);
    assert.equal(cache.size, 16);
});

await test('createRafCoalescer 在无 rAF 环境下同步执行且可取消', () => {
    let count = 0;
    const c = createRafCoalescer(() => { count += 1; });
    c.schedule();
    c.flush();
    assert.equal(count, 2);
});

await test('stripHeavyMarkupForMemory 剥离大体积 HTML/CSS/SVG/生图与语音标记', () => {
    const raw = [
        '主角走进了房间。',
        '```html\n<div class="panel"><style>.a{color:red}</style><script>alert(1)</script></div>\n```',
        '<style>.x{display:none}</style><svg><path d="M0 0"/></svg>',
        'image###1girl, sunset, masterwork###',
        '[[voice:女主|温柔|你好呀]]',
        '“晚安。”'
    ].join('\n');
    const clean = stripHeavyMarkupForMemory(raw);
    assert.ok(clean.includes('主角走进了房间。'));
    assert.ok(clean.includes('“晚安。”'));
    assert.ok(!clean.includes('<style>'));
    assert.ok(!clean.includes('<svg>'));
    assert.ok(!clean.includes('image###'));
    assert.ok(!clean.includes('[[voice:'));
});

await test('debounce 支持 cancel 取消未触发调用', () => {
    let called = 0;
    const fn = debounce(() => { called += 1; }, 50);
    fn();
    fn.cancel();
    assert.equal(called, 0);
});

console.log('\n[2] regex-groups ES Module');
await test('按 TTS / 换图生图 / 角色卡 / 预设 / 其他准确分组并统计', () => {
    const scripts = [
        { name: '自动语音-对话块', scope: 'global', regex: '\\[\\[voice:.*\\]\\]' },
        { name: 'NAI画图正则', scope: 'global', regex: 'image###(.+?)###' },
        { name: '角色专属立绘', scope: 'character', regex: 'foo' },
        { name: 'Eclipse 思考隐藏', scope: 'global', category: 'preset', regex: '<cot>' },
        { name: '自定义全局清理', scope: 'global', regex: 'bar' }
    ];
    assert.equal(REGEX_GROUPS.length, 5);
    assert.equal(getRegexScriptGroupId(scripts[0]), 'tts');
    assert.equal(getRegexScriptGroupId(scripts[1]), 'image');
    assert.equal(getRegexScriptGroupId(scripts[2]), 'character');
    assert.equal(getRegexScriptGroupId(scripts[3]), 'preset');
    assert.equal(getRegexScriptGroupId(scripts[4]), 'other');

    const counts = countRegexGroups(scripts);
    assert.deepEqual(counts, { all: 5, tts: 1, image: 1, character: 1, preset: 1, other: 1 });

    const onlyTts = groupRegexScripts(scripts, 'tts');
    assert.equal(onlyTts.length, 1);
    assert.equal(onlyTts[0].id, 'tts');
    assert.equal(onlyTts[0].items[0].index, 0);
});

console.log('\n[3] character-sort ES Module');
await test('normalizeCharacterRating 与 formatCharacterRating 正确处理 0~10 小数评分', () => {
    assert.equal(normalizeCharacterRating(undefined), 0);
    assert.equal(normalizeCharacterRating(-2), 0);
    assert.equal(normalizeCharacterRating(9.4), 9.4);
    assert.equal(normalizeCharacterRating(9.94), 9.9);
    assert.equal(normalizeCharacterRating(12.5), 10);
    assert.equal(formatCharacterRating(0), '');
    assert.equal(formatCharacterRating(9.4), '9.4');
    assert.equal(formatCharacterRating(9), '9.0');
    assert.equal(formatCharacterRating(10), '10');
    assert.equal(normalizeCharacterSortMode('rating'), 'rating');
    assert.equal(normalizeCharacterSortMode('created_desc'), 'created_desc');
    assert.equal(normalizeCharacterSortMode('created_asc'), 'created_asc');
    assert.equal(normalizeCharacterSortMode('unknown'), 'rating');
});

await test('评分排序优先把高评分角色卡排在前面（如 9.9 > 9.4），同分按收藏与导入时间排序', () => {
    const cards = [
        { uuid: 'u1', name: '旧高收藏未评分', rating: 0, favoriteAt: 2000, createdAt: 100 },
        { uuid: 'u2', name: '9.4分角色', rating: 9.4, favoriteAt: 0, createdAt: 200 },
        { uuid: 'u3', name: '9.9分较旧', rating: 9.9, favoriteAt: 0, createdAt: 150 },
        { uuid: 'u4', name: '9.9分较新', rating: 9.9, favoriteAt: 0, createdAt: 300 },
        { uuid: 'u5', name: '未评分最新', rating: 0, favoriteAt: 0, createdAt: 500 }
    ];
    const sorted = [...cards].sort((a, b) => compareCharacters(a, b, 'rating'));
    assert.deepEqual(sorted.map(c => c.uuid), ['u4', 'u3', 'u2', 'u1', 'u5']);
});

await test('按导入时间排序支持最新在前（created_desc）与最早在前（created_asc）', () => {
    const cards = [
        { uuid: 'u1', rating: 5, favoriteAt: 9999, createdAt: 100 },
        { uuid: 'u2', rating: 1, favoriteAt: 0, createdAt: 300 },
        { uuid: 'u3', rating: 0, favoriteAt: 0, createdAt: 200 }
    ];
    const desc = [...cards].sort((a, b) => compareCharacters(a, b, 'created_desc'));
    assert.deepEqual(desc.map(c => c.uuid), ['u2', 'u3', 'u1']);
    const asc = [...cards].sort((a, b) => compareCharacters(a, b, 'created_asc'));
    assert.deepEqual(asc.map(c => c.uuid), ['u1', 'u3', 'u2']);
});

console.log('\n[4] lorebook-engine ES Module（世界书高阶触发引擎）');
await test('次级关键词支持 AND_ANY / NOT_ALL / NOT_ANY / AND_ALL 四种逻辑', () => {
    assert.equal(normalizeSelectiveLogic('and_any'), SELECTIVE_LOGIC.AND_ANY);
    assert.equal(normalizeSelectiveLogic('not_all'), SELECTIVE_LOGIC.NOT_ALL);
    assert.equal(normalizeSelectiveLogic('not_any'), SELECTIVE_LOGIC.NOT_ANY);
    assert.equal(normalizeSelectiveLogic('and_all'), SELECTIVE_LOGIC.AND_ALL);

    const base = { keys: ['魔法'], secondaryKeys: ['火焰', '冰霜'], selective: true };
    assert.ok(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.AND_ANY }, '使用火焰魔法'));
    assert.equal(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.AND_ANY }, '普通魔法'), null);

    assert.ok(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.AND_ALL }, '火焰与冰霜魔法'));
    assert.equal(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.AND_ALL }, '只有火焰魔法'), null);

    assert.ok(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.NOT_ALL }, '只有火焰魔法'));
    assert.equal(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.NOT_ALL }, '火焰和冰霜魔法'), null);

    assert.ok(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.NOT_ANY }, '雷电魔法'));
    assert.equal(evaluateEntryKeysAgainstText({ ...base, selectiveLogic: SELECTIVE_LOGIC.NOT_ANY }, '火焰魔法'), null);
});

await test('支持大小写敏感、英文全词匹配与小数 scanDepth 一致归一化', () => {
    assert.equal(worldInfoKeyMatchesText({ caseSensitive: true }, 'Elf', 'an elf walks by'), false);
    assert.equal(worldInfoKeyMatchesText({ caseSensitive: true }, 'Elf', 'an Elf walks by'), true);
    assert.equal(worldInfoKeyMatchesText({ matchWholeWords: true }, 'art', 'start the game'), false);
    assert.equal(worldInfoKeyMatchesText({ matchWholeWords: true }, 'art', 'fine art gallery'), true);

    const entry = { comment: '小数深度', keys: ['旧线索'], content: '内容', scanDepth: 1.5, order: 100 };
    const res = resolveWorldInfoEntries([entry], [{ content: '旧线索' }, { content: '最新消息' }], { scanDepth: 1.5 });
    // scanDepth 1.5 -> floor 1，只扫描最新 1 条，不应命中上一条
    assert.equal(res.entries.length, 0);
});

await test('递归扫描支持多级链式触发、防循环以及 excludeRecursion / preventRecursion / delayUntilRecursion', () => {
    const entries = [
        { comment: 'A-入口', keys: ['古堡'], content: '古堡属于血族长老。', order: 100 },
        { comment: 'B-二级', keys: ['血族长老'], content: '长老掌握禁咒秘典。', order: 90 },
        { comment: 'C-三级', keys: ['禁咒秘典'], content: '秘典藏于地窖。', delayUntilRecursion: true, order: 80 },
        { comment: 'D-排除递归', keys: ['血族长老'], content: '不应被递归触发', excludeRecursion: true, order: 70 },
        { comment: 'E-阻止向下', keys: ['古堡'], content: '内部提及暗影议会', preventRecursion: true, order: 60 },
        { comment: 'F-议会', keys: ['暗影议会'], content: '不应因E触发', order: 50 },
        { comment: 'G-递归+聊天次级词', keys: ['血族长老'], secondaryKeys: ['银剑'], selective: true, selectiveLogic: SELECTIVE_LOGIC.AND_ANY, content: '银剑克制血族', order: 40 }
    ];
    const msgs = [{ role: 'user', content: '我们手持银剑来到古堡门前' }];

    const res = resolveWorldInfoEntries(entries, msgs, { scanDepth: 2, recursive: true, maxRecursionSteps: 3 });
    const names = res.entries.map(e => e.comment);
    assert.ok(names.includes('A-入口'));
    assert.ok(names.includes('B-二级'));
    assert.ok(names.includes('C-三级'));
    assert.ok(names.includes('E-阻止向下'));
    assert.ok(names.includes('G-递归+聊天次级词'));
    assert.ok(!names.includes('D-排除递归'));
    assert.ok(!names.includes('F-议会'));

    const noRec = resolveWorldInfoEntries(entries, msgs, { scanDepth: 2, recursive: false });
    assert.deepEqual(noRec.entries.map(e => e.comment).sort(), ['A-入口', 'E-阻止向下']);
});

await test('定时效果（Delay / Sticky / Cooldown）与概率、递归、预算裁剪完全一致', () => {
    const entryDelay = { comment: '延迟条目', keys: ['秘密'], content: '真相', delay: 3, order: 100 };
    assert.equal(resolveWorldInfoEntries([entryDelay], [{ content: '秘密' }, { content: '继续' }], { scanDepth: 2 }).entries.length, 0);
    assert.equal(resolveWorldInfoEntries([entryDelay], [{ content: '一' }, { content: '二' }, { content: '秘密' }], { scanDepth: 2 }).entries.length, 1);

    // 基础 Sticky=2, Cooldown=2
    const entryTimed = { comment: '限时法阵', keys: ['法阵'], content: '激活中', sticky: 2, cooldown: 2, scanDepth: 1, order: 100 };
    const m1 = [{ content: '启动法阵' }];
    const m2 = [...m1, { content: '无关对话' }];
    const m3 = [...m2, { content: '再次呼喊法阵' }];
    const m4 = [...m3, { content: '再次呼喊法阵' }];
    const m5 = [...m4, { content: '重新激活法阵' }];
    assert.equal(resolveWorldInfoEntries([entryTimed], m1, { scanDepth: 1 }).entries.length, 1);
    const r2 = resolveWorldInfoEntries([entryTimed], m2, { scanDepth: 1 });
    assert.equal(r2.entries.length, 1);
    assert.equal(r2.triggerMap.get(entryTimed)?.sticky, true);
    assert.equal(resolveWorldInfoEntries([entryTimed], m3, { scanDepth: 1 }).entries.length, 0);
    assert.equal(resolveWorldInfoEntries([entryTimed], m4, { scanDepth: 1 }).entries.length, 0);
    assert.equal(resolveWorldInfoEntries([entryTimed], m5, { scanDepth: 1 }).entries.length, 1);

    // 边界 1：probability: 0 不触发，下一条绝不错误进入 Sticky
    const zeroProb = { comment: '零概率', keys: ['开关'], content: '不会触发', probability: 0, useProbability: true, sticky: 2, scanDepth: 1 };
    assert.equal(resolveWorldInfoEntries([zeroProb], [{ content: '开关' }, { content: '下轮' }], { scanDepth: 1 }).entries.length, 0);

    // 边界 2：delayUntilRecursion + 关闭递归时，下一条绝不错误进入 Sticky
    const recOnly = { comment: '仅递归', keys: ['信号'], content: '内容', delayUntilRecursion: true, sticky: 2, scanDepth: 1 };
    assert.equal(resolveWorldInfoEntries([recOnly], [{ content: '信号' }, { content: '下轮' }], { scanDepth: 1, recursive: false }).entries.length, 0);

    // 边界 3：仅通过递归命中时，正确进入 Sticky 与 Cooldown
    const recParent = { comment: '父条目', keys: ['触发父'], content: '引出子词', order: 100 };
    const recChildSticky = { comment: '递归粘性子条目', keys: ['引出子词'], content: '子内容', delayUntilRecursion: true, sticky: 2, cooldown: 2, order: 90 };
    const rm1 = [{ content: '触发父' }];
    const rm2 = [...rm1, { content: '无关对话' }];
    const rm3 = [...rm2, { content: '触发父' }];
    assert.equal(resolveWorldInfoEntries([recParent, recChildSticky], rm1, { scanDepth: 1, recursive: true }).entries.length, 2);
    const rr2 = resolveWorldInfoEntries([recParent, recChildSticky], rm2, { scanDepth: 1, recursive: true });
    assert.deepEqual(rr2.entries.map(e => e.comment), ['递归粘性子条目']);
    // 第 3 轮进入冷却，即使父条目再次触发也不应被递归触发
    const rr3 = resolveWorldInfoEntries([recParent, recChildSticky], rm3, { scanDepth: 1, recursive: true });
    assert.deepEqual(rr3.entries.map(e => e.comment), ['父条目']);

    // 边界 4：上一轮被 Token 预算裁掉的条目不会获得 Sticky
    const heavyHigh = { comment: '占满预算', keys: ['战'], content: '很长的正文内容'.repeat(20), order: 200 };
    const droppedSticky = { comment: '被裁粘性', keys: ['战'], content: '同样很长的正文'.repeat(20), sticky: 2, order: 50 };
    const tightBudget = estimateLorebookTokens(heavyHigh.content) + 2;
    const rb2 = resolveWorldInfoEntries([heavyHigh, droppedSticky], [{ content: '战' }, { content: '和平' }], { scanDepth: 1, tokenBudget: tightBudget });
    assert.equal(rb2.entries.length, 0);

    // 边界 5：概率 50% 的定时条目在固定 random=0.99 失败后，第 2 轮绝不出现幽灵 Sticky；
    // 在默认无自定义 random 时，第 1 轮实时结果与第 2 轮回放结果也必须 100% 一致。
    const probSticky = { comment: '概率粘性', keys: ['骰子'], content: '命运', probability: 50, useProbability: true, sticky: 2, scanDepth: 1 };
    assert.equal(resolveWorldInfoEntries([probSticky], [{ content: '骰子' }], { scanDepth: 1 }, { random: () => 0.99 }).entries.length, 0);
    assert.equal(resolveWorldInfoEntries([probSticky], [{ content: '骰子' }, { content: '无词' }], { scanDepth: 1 }, { random: () => 0.99 }).entries.length, 0);
    for (let i = 0; i < 20; i += 1) {
        const msg1 = [{ content: `骰子测试-${i}` }];
        const msg2 = [...msg1, { content: '无关内容' }];
        const hit1 = resolveWorldInfoEntries([probSticky], msg1, { scanDepth: 1 }).entries.length === 1;
        const hit2 = resolveWorldInfoEntries([probSticky], msg2, { scanDepth: 1 }).entries.length === 1;
        assert.equal(hit2, hit1, `第 1 轮触发(${hit1})与第 2 轮 Sticky(${hit2}) 必须严格一致`);
    }

    // 边界 5b：普通概率父条目递归触发 Sticky 子条目 + 普通概率条目与 Sticky 条目竞争预算（主引擎 & 回退引擎各 100 次均 0 幽灵 Sticky）
    const dsCtx = vm.createContext({
        window: { RPHubBuiltinContent: { prompts: {} }, RPHubUtils: {} },
        console,
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    });
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets/js/data-services.js'), 'utf8'), dsCtx);
    const engines = [
        ['lorebook-engine', resolveWorldInfoEntries],
        ['data-services fallback', dsCtx.window.RPHubContextUtils.resolveWorldInfoEntries]
    ];
    for (const [label, engineFn] of engines) {
        const recEntries = [
            { comment: '概率父', keys: ['go'], content: 'bridge', probability: 50, useProbability: true, order: 100 },
            { comment: '粘性子', keys: ['bridge'], content: 'echo', delayUntilRecursion: true, sticky: 2, order: 90 }
        ];
        const budgetEntries = [
            { comment: '概率大条目', keys: ['fight'], content: '很长的随机内容'.repeat(20), probability: 50, useProbability: true, order: 200 },
            { comment: '粘性小条目', keys: ['fight'], content: '同样很长的内容'.repeat(20), sticky: 2, order: 50 }
        ];
        const compBudget = estimateLorebookTokens(budgetEntries[0].content) + 2;
        for (let i = 0; i < 100; i += 1) {
            const r1 = engineFn(recEntries, [{ content: `go${i}` }], { scanDepth: 1, recursive: true }).entries.some(e => e.comment === '粘性子');
            const r2 = engineFn(recEntries, [{ content: `go${i}` }, { content: 'none' }], { scanDepth: 1, recursive: true }).entries.some(e => e.comment === '粘性子');
            assert.equal(r2, r1, `[${label}] 概率父条目递归 Sticky 漂移 i=${i}`);

            const b1 = engineFn(budgetEntries, [{ content: `fight${i}` }], { scanDepth: 1, tokenBudget: compBudget }).entries.some(e => e.comment === '粘性小条目');
            const b2 = engineFn(budgetEntries, [{ content: `fight${i}` }, { content: 'calm' }], { scanDepth: 1, tokenBudget: compBudget }).entries.some(e => e.comment === '粘性小条目');
            assert.equal(b2, b1, `[${label}] 预算竞争概率 Sticky 漂移 i=${i}`);
        }
    }

    // 边界 6：data-services.js 上下文查看器遇到小数 scanDepth 不抛 TypeError
    const dsEntry = { comment: '小数查看器', keys: ['钥匙'], content: '门开了', scanDepth: 1.5, order: 100 };
    const dsMsgs = [{ role: 'user', content: '旧消息' }, { role: 'user', content: '找到钥匙' }];
    const dsRes = dsCtx.window.RPHubContextUtils.resolveWorldInfoEntries([dsEntry], dsMsgs, { scanDepth: 1.5 });
    const viewerState = dsCtx.window.RPHubContextUtils.buildContextViewerState({
        messages: [],
        budgetedEntries: dsRes.entries,
        triggeredEntries: dsRes.triggerMap,
        postprocessedChatHistory: dsMsgs,
        worldInfoSettings: { scanDepth: 1.5, maxDepth: 0 }
    });
    assert.equal(viewerState.triggeredWorldInfos.length, 1);
});

await test('Token 预算上限按优先级纳入，ignoreBudget 豁免裁剪且不消耗普通条目预算池', () => {
    const bigA = { comment: '高优先', keys: ['城'], content: '这是一段很长的设定内容'.repeat(20), order: 200 };
    const bigB = { comment: '低优先', keys: ['城'], content: '另一段同样很长的设定内容'.repeat(20), order: 50 };
    const mustKeep = { comment: '必留规则', keys: ['城'], content: '核心规则'.repeat(30), order: 300, ignoreBudget: true };
    const budget = estimateLorebookTokens(bigA.content) + 5;

    // 即使 mustKeep 优先级最高且超过全部预算，也不应挤掉高优先普通条目 bigA
    const res = resolveWorldInfoEntries([bigB, mustKeep, bigA], [{ content: '进城' }], { scanDepth: 2, tokenBudget: budget });
    const names = res.entries.map(e => e.comment);
    assert.ok(names.includes('必留规则'));
    assert.ok(names.includes('高优先'));
    assert.ok(!names.includes('低优先'));
    assert.equal(res.budgetDropped.length, 1);
    assert.equal(res.budgetDropped[0].entry.comment, '低优先');
});

console.log('\n[5] character-taxonomy ES Module 与服务端摘要清空/归一化');
await test('标签与分组归一化、聚合统计、超 20 标签筛选与批量清空补丁准确无误', () => {
    assert.equal(normalizeCharacterCategory('  奇幻  世界 '), '奇幻 世界');
    assert.equal(normalizeCharacterCategory(UNCATEGORIZED_KEY), '');
    assert.deepEqual(normalizeCharacterTags('奇幻，#热血, 奇幻, 日常'), ['奇幻', '热血', '日常']);
    assert.equal(isCharacterFavorited({ favoriteAt: 1000 }), true);
    assert.equal(isCharacterFavorited({ favoriteAt: 0, isFavorite: true }), false);

    // 超过 20 个筛选标签不应被截断
    const manyTags = Array.from({ length: 25 }, (_, i) => `t${i + 1}`);
    assert.equal(normalizeTagFilterList(manyTags).length, 25);
    const card25 = [{ uuid: 'c25', name: '多标', tags: ['t25'] }];
    assert.equal(filterCharactersByTaxonomy(card25, { tags: manyTags, tagMatchMode: 'any' }).length, 1);
    assert.equal(filterCharactersByTaxonomy(card25, { tags: manyTags, tagMatchMode: 'all' }).length, 0);

    const cards = [
        { uuid: '1', name: '艾琳', description: '精灵法师', category: '奇幻', tags: ['魔法', '治愈'], favoriteAt: 1000 },
        { uuid: '2', name: '零号', description: '机甲少女', category: '科幻', tags: ['机甲', '热血'] },
        { uuid: '3', name: '林夏', description: '同桌少女', category: '', tags: ['日常', '治愈'] }
    ];
    const tax = collectCharacterTaxonomy(cards);
    assert.equal(tax.totalCount, 3);
    assert.equal(tax.favoriteCount, 1);
    assert.equal(tax.uncategorizedCount, 1);
    assert.deepEqual(tax.categories.map(c => c.name), ['科幻', '奇幻']);
    assert.equal(tax.tags[0].name, '治愈');
    assert.equal(tax.tags[0].count, 2);

    assert.deepEqual(filterCharactersByTaxonomy(cards, { category: '奇幻' }).map(c => c.uuid), ['1']);
    assert.deepEqual(filterCharactersByTaxonomy(cards, { category: UNCATEGORIZED_KEY }).map(c => c.uuid), ['3']);
    assert.deepEqual(filterCharactersByTaxonomy(cards, { favoritesOnly: true }).map(c => c.uuid), ['1']);
    assert.deepEqual(filterCharactersByTaxonomy(cards, { tags: ['治愈', '魔法'], tagMatchMode: 'all' }).map(c => c.uuid), ['1']);
    assert.deepEqual(filterCharactersByTaxonomy(cards, { tags: ['机甲', '日常'], tagMatchMode: 'any' }).map(c => c.uuid), ['2', '3']);
    assert.deepEqual(filterCharactersByTaxonomy(cards, { query: '机甲' }).map(c => c.uuid), ['2']);

    const patched = applyBatchTaxonomyPatch(cards[2], { setCategory: true, category: '校园', addTags: ['热门'], removeTags: ['日常'] });
    assert.equal(patched.category, '校园');
    assert.deepEqual(patched.tags, ['治愈', '热门']);
    // 显式保留 '' 和 []，确保服务端摘要合并时明确删除旧值
    const cleared = applyBatchTaxonomyPatch(patched, { setCategory: true, category: '', removeTags: ['治愈', '热门'] });
    assert.equal(cleared.category, '');
    assert.deepEqual(cleared.tags, []);
});

await test('服务端 SQLite 摘要合并正确清空分组/标签/收藏、统一字符串标签归一化并提供摘要指纹', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rphub-tax-'));
    try {
        const cfg = loadConfig({ dataDir: tmpDir, secretKey: 'test-secret-key-for-taxonomy-unit', defaultStorageQuotaMb: 0 });
        fs.mkdirSync(cfg.usersDir, { recursive: true });
        const db = openDatabase(cfg);
        const usersRepo = createUsersRepo(db, cfg);
        const dataRepo = createDataRepo(db, cfg);
        const user = usersRepo.createUser({ username: 'tester', passwordHash: 'scrypt:aa:bb', role: 'admin' });

        // POST 支持逗号字符串标签归一化
        const saved = dataRepo.upsertCharacter(user.id, {
            uuid: 'card-1',
            name: '测试角色',
            first_mes: '你好世界',
            category: '奇幻',
            tags: 'Red, Green, red',
            favoriteAt: 12345,
            isFavorite: true
        });
        assert.deepEqual(saved.tags, ['Red', 'Green']);
        assert.equal(saved.category, '奇幻');

        // summary 返回稳定 fingerprint
        const summaries = dataRepo.listCharacters(user.id, { summary: true });
        assert.equal(summaries.length, 1);
        assert.equal(
            characterCardFingerprint(summaries[0]),
            characterCardFingerprint({ name: '测试角色', first_mes: '你好世界' })
        );

        // 通过 _summary 摘要卡显式清空分组、标签与收藏
        const rev = dataRepo.revisionOf(user.id, 'cards');
        const clearedSummary = applyBatchTaxonomyPatch(summaries[0], { setCategory: true, category: '', removeTags: ['Red', 'Green'] });
        clearedSummary.favoriteAt = 0;
        clearedSummary.isFavorite = false;
        dataRepo.replaceCharacters(user.id, [clearedSummary], rev);

        const reloaded = dataRepo.getCharacter(user.id, 'card-1');
        assert.equal(reloaded.category, undefined);
        assert.equal(reloaded.tags, undefined);
        assert.equal(reloaded.favoriteAt, undefined);
        assert.equal(reloaded.first_mes, '你好世界'); // 摘要合并未破坏详情字段
        db.close();
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

await test('经典记忆按来源匹配，二次压缩仅计一次且保留最近楼层', () => {
    const history = Array.from({ length: 6 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user', id: 'm' + index, content: 'x'.repeat(20)
    }));
    const turns = [1, 2, 3].map(turn => ({
        turn, messageIndexes: [turn * 2 - 2, turn * 2 - 1],
        assistant: { _sourceIndexes: [turn * 2 - 1] }, user: { _sourceIndexes: [turn * 2 - 2] }
    }));
    const memory = { id: 'one', turn: 7, sourceAssistantIds: ['m1'], summary: 'abc' };
    const memories = [memory, { turn: 3, summary: 'recent' }, { turn: 2, summary: 'disabled', enabled: false }];
    const ctx = createMemoryContext({
        computed: get => ({ get value() { return get(); } }),
        memorySettings: { enabled: true, summaryKeepFloors: 2 }, chatHistory: { value: history },
        classicMemories: { value: memories }, conversationBodyLength: { value: 120 },
        getPostprocessedChatMessages: messages => messages,
        buildConversationTurnSnapshot: () => ({ turns }), parseCot: main => ({ main })
    });
    assert.equal(ctx.summaryCompressedBodyLength.value, 103);
    const secondary = { id: 'two', secondaryCompressed: true, turnStart: 1, turnEnd: 2, summary: 'compressed' };
    memories.push(secondary);
    assert.equal(ctx.summaryCompressedBodyLength.value, 40 + '总结记忆 第 1-2 轮'.length + secondary.summary.length);
});

console.log('\n[6] PWA 清单、图标与 Service Worker 隔离契约');
await test('三个页面使用预编译样式，保留响应式与任意值工具类', () => {
    for (const name of ['', 'character', 'novel']) {
        const html = fs.readFileSync(path.join(ROOT, name, 'index.html'), 'utf8').split('</head>')[0];
        const file = 'assets/css/' + (name ? name + '-' : '') + 'utilities.css';
        assert.ok(html.includes(file));
        assert.doesNotMatch(html, /tailwind-(?:play|theme)\.js/);
        const css = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.ok(css.includes('.md\\:flex{') && css.includes('.text-\\[11px\\]'));
    }
});
await test('manifest.webmanifest 有效、图标存在，sw.js 隔离清理缓存且不误删同源其他应用缓存', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
    for (const icon of manifest.icons) {
        assert.ok(fs.existsSync(path.join(ROOT, icon.src)), `缺失图标文件: ${icon.src}`);
    }

    const swText = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
    for (const prefix of ['/api/', '/llm/', '/sd/', '/mimo/', '/images/']) {
        assert.ok(swText.includes(prefix), `sw.js 必须放行 ${prefix}`);
    }
    assert.ok(swText.includes('text/event-stream'));

    // 模拟运行 sw.js activate 事件，验证绝不误删同源其他应用及 /root-admin/ 子作用域缓存
    const listeners = {};
    const cacheNames = new Set(['another-app-v1', 'rphub-root-admin-shell-v2', 'rphub-shell-v1', 'rphub-vendor-v1']);
    const openedCaches = new Map();
    const sandbox = {
        URL,
        Response,
        fetch: async (url) => {
            if (String(url).includes('app.js')) return { ok: false, status: 503 };
            return new Response(url);
        },
        self: {
            registration: { scope: 'https://example.com/' },
            location: { href: 'https://example.com/sw.js', origin: 'https://example.com' },
            addEventListener: (type, fn) => { listeners[type] = fn; },
            skipWaiting: async () => {},
            clients: { claim: async () => {} }
        },
        caches: {
            keys: async () => [...cacheNames],
            delete: async (k) => cacheNames.delete(k),
            open: async (name) => {
                cacheNames.add(name);
                if (!openedCaches.has(name)) openedCaches.set(name, new Map());
                const store = openedCaches.get(name);
                return { put: async (k, v) => store.set(k, v), match: async (k) => store.get(k) || null };
            }
        }
    };
    vm.runInNewContext(swText, sandbox);

    // 关键脚本 503 时 install 必须拒绝，不能误激活残缺离线壳
    let installPromise;
    listeners.install({ waitUntil: (p) => { installPromise = p; } });
    await assert.rejects(installPromise, /PWA precache incomplete/);

    let waitPromise;
    listeners.activate({ waitUntil: (p) => { waitPromise = p; } });
    await waitPromise;
    assert.equal(cacheNames.has('another-app-v1'), true, '不得误删同源其他应用缓存');
    assert.equal(cacheNames.has('rphub-root-admin-shell-v2'), true, '根作用域不得误删 /root-admin/ 子作用域缓存');
    assert.equal(cacheNames.has('rphub-shell-v1'), false, '根作用域应清理历史 v1 缓存');

    const urls = Object.keys(vm.runInNewContext('ASSET_REVISIONS', sandbox));
    assert.ok(urls.length >= 25, '预缓存应覆盖完整启动脚本与核心依赖');
    assert.ok(urls.includes('./assets/js/modules/views/image-settings.js'));
    assert.ok(!urls.some(url => url.includes('tailwind-play')));
    for (const u of urls) {
        assert.ok(fs.existsSync(path.join(ROOT, u.replace(/^\.\//, ''))), `SW 预缓存路径缺失: ${u}`);
    }

    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(html.includes('href="manifest.webmanifest"'));
    assert.ok(html.includes('assets/icons/icon-192.png'));

    // Retry the failed install, then update one file and reuse every other revision.
    const downloads = [];
    sandbox.fetch = async url => { downloads.push(url); return new Response(url); };
    listeners.install({ waitUntil: p => { installPromise = p; } });
    await installPromise;
    assert.deepEqual(downloads, ['https://example.com/assets/js/app.js']);
    downloads.length = 0;
    const updated = swText.replace(/const CACHE_VERSION = '[^']+'/, "const CACHE_VERSION = 'next'")
        .replace(/"(\.\/assets\/js\/app\.js)": "[^"]+"/, '"$1": "changed"');
    vm.runInNewContext(updated, { ...sandbox });
    listeners.install({ waitUntil: p => { installPromise = p; } });
    await installPromise;
    assert.deepEqual(downloads, ['https://example.com/assets/js/app.js']);
    listeners.activate({ waitUntil: p => { waitPromise = p; } });
    await waitPromise;
    const request = (path, options) => {
        let response;
        listeners.fetch({ request: new Request('https://example.com/' + path, options), respondWith: p => { response = p; } });
        return response;
    };
    assert.equal(await (await request('')).text(), 'https://example.com/index.html');
    assert.equal(await (await request('assets/js/app.js')).text(), 'https://example.com/assets/js/app.js');
    assert.equal(request('api/v1/health'), undefined);
    assert.equal(request('assets/js/app.js', { method: 'POST' }), undefined);
    assert.equal(request('assets/js/app.js', { headers: { accept: 'text/event-stream' } }), undefined);
    assert.equal(downloads.length, 1);

    const dockerfile = fs.readFileSync(path.join(ROOT, 'docker/Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('manifest.webmanifest'));
    assert.ok(dockerfile.includes('sw.js'));

    const state = getPwaState();
    assert.equal(state.supported, false);
    assert.equal(state.canInstall, false);
    assert.equal(state.offlineReady, false);
});

console.log('\n[7] 拆分控制器模块纯函数与 app.js 初始化契约');
await test('server-auth-admin / acp-console / character-batch-import 纯函数行为一致且无遗留未声明引用', () => {
    assert.equal(formatMediaUsageLabel({ storageQuotaMb: 0, storageUsedBytes: 2 * 1048576 }), '媒体已用 2.00 MB · 剩余 无限制');
    assert.equal(formatMediaUsageLabel({ storageQuotaMb: 100, storageUsedBytes: 25 * 1048576 }), '媒体已用 25.00 MB · 剩余 75.00 MB · 配额 100 MB');
    assert.equal(normalizeBodyTarget(2000), 2000);
    assert.equal(normalizeBodyTarget(-1), 1500);
    assert.equal(isCharacterCardJsonFile({ name: 'alice.json', type: '' }), true);
    assert.equal(isCharacterCardPngFile({ name: 'alice.PNG', type: '' }), true);
    assert.equal(
        characterCardFingerprint({ name: ' Alice ', first_mes: 'Hello' }),
        characterCardFingerprint({ name: 'alice', first_mes: 'Hello' })
    );

    const appSrc = fs.readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    assert.ok(!/\bacpAccountEpoch\b/.test(appSrc), 'app.js 不应直接引用已抽离的 acpAccountEpoch');
    const cacheDeclIdx = appSrc.indexOf('const providerModelCache = reactive({})');
    const authInitIdx = appSrc.indexOf('createServerAuthAdminController');
    const acpInitIdx = appSrc.indexOf('createAcpConsoleController');
    assert.ok(cacheDeclIdx > 0 && cacheDeclIdx < authInitIdx && cacheDeclIdx < acpInitIdx,
        'providerModelCache 必须在认证与 ACP 控制器初始化之前声明（杜绝 TDZ）');
    assert.ok(appSrc.includes('dirtyCharacterVersions') && appSrc.includes('markCharacterDirty(normalizedCharacterData.uuid)'),
        '待保存角色详情必须受 LRU 回收保护');
    assert.ok(appSrc.includes("silentSkip: !acpInUse, acpEpoch: epoch"),
        'ACP 缺少桥接地址时必须携带 acpEpoch 以保留错误提示');
});

await test('行为回归：重叠角色编辑在旧保存落盘后不受 SSE 远端同步覆盖（保留 v2）', async () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    const remoteSyncSrc = fs.readFileSync(path.join(ROOT, 'assets/js/remote-sync.js'), 'utf8');

    const sliceBetween = (src, startMarker, endMarker) => {
        const s = src.indexOf(startMarker);
        const e = src.indexOf(endMarker, s);
        assert.ok(s >= 0 && e > s, `未找到源码片段: ${startMarker}`);
        return src.slice(s, e);
    };

    const syncHead = sliceBetween(appSrc, 'let pendingCardSave = false;', '// --- Google Antigravity ACP 控制台与长会话 Rollover');
    const saveCharsStart = appSrc.indexOf('const saveCharactersNow = async () => {');
    const saveCharsEnd = appSrc.indexOf('\n        };', saveCharsStart) + 11;
    const saveCharsBlock = appSrc.slice(saveCharsStart, saveCharsEnd);
    const debounceBlock = sliceBetween(appSrc, '// Debounce function', 'let suspendCharacterAutoSaveCount = 0;');

    // 使用快速可控定时器缩短防抖，完整演练 v1 写入中 -> 编辑 v2 -> v1 落盘 -> SSE 到达 -> v2 落盘
    const fastDebounceBlock = debounceBlock.replaceAll(', 1000);', ', 40);');

    const savedSnapshots = [];
    let writeEpochVal = 1;
    let firstWriteGate = null;
    let remoteReadCount = 0;

    const ctx = vm.createContext({
        window: {},
        console,
        setTimeout,
        clearTimeout,
        Promise,
        Map,
        Set,
        JSON,
        serverAuth: { syncConflict: false },
        _initComplete: true,
        _characterSwitchEpoch: 1,
        _isApplyingCharacterScopedData: false,
        chatPersistence: { pending: false },
        storyBranchSwitching: { value: false },
        switchingCharacterIndex: { value: -1 },
        isConversationBusy: { value: false },
        isClassicBatchExtracting: { value: false },
        isCharacterAutoSaveSuspended: () => false,
        beginSuspendCharacterAutoSave: () => {},
        endSuspendCharacterAutoSave: () => {},
        getCurrentStoryBranchScopeId: () => 'char-b',
        getMainDb: () => true,
        unwrapForStorage: (v) => structuredClone(v),
        nextTick: async () => {},
        showToast: () => {},
        clearCurrentCharacterData: () => {},
        applyCharacterScopedResources: () => {},
        syncSecretStatusFromServer: () => {},
        scrollChatToBottom: async () => {},
        characters: { value: [{ uuid: 'char-a', name: 'A' }, { uuid: 'char-b', name: 'B', description: 'v1' }] },
        currentCharacterIndex: { value: 0 },
        get currentCharacter() { return { value: this.characters.value[this.currentCharacterIndex.value] }; },
        settings: {}, memorySettings: {}, worldInfoSettings: {}, user: {},
        userProfiles: { value: [] }, activeProfileId: { value: null },
        serverClient: {
            hasPendingWrites: () => false,
            writeEpoch: () => writeEpochVal,
            acceptCards: () => {},
            acceptBundle: () => {},
            readCards: async () => {
                remoteReadCount += 1;
                return {
                    characters: [
                        { uuid: 'char-a', name: 'A' },
                        { uuid: 'char-b', name: 'B', description: savedSnapshots.at(-1)?.[1]?.description || 'v1', _summary: true }
                    ]
                };
            },
            fetchCharacterDetail: async () => ({ uuid: 'char-a', name: 'A' })
        },
        setStoredValue: async (key, val) => {
            if (key !== 'characters') return;
            const snap = structuredClone(val);
            if (firstWriteGate) {
                const g = firstWriteGate;
                firstWriteGate = null;
                await g.promise;
            }
            writeEpochVal += 1;
            savedSnapshots.push(snap);
        }
    });

    vm.runInContext(remoteSyncSrc, ctx);
    vm.runInContext(`${syncHead}\n${saveCharsBlock}\n${fastDebounceBlock}\nthis._api = { handleRemoteSyncEvent, markCharacterDirty, debouncedCharacterSave, getState: () => ({ pendingCardSave, dirtySize: dirtyCharacterVersions.size }) };`, ctx);

    // 1. 触发 v1 防抖保存并卡住第一次落盘请求
    const gate = Promise.withResolvers();
    firstWriteGate = gate;
    ctx._api.markCharacterDirty('char-b');
    ctx._api.debouncedCharacterSave();
    await new Promise(r => setTimeout(r, 70));

    // 2. 首次写入尚未结束时，用户再次编辑为 v2 并重新触发防抖
    ctx.characters.value[1] = { uuid: 'char-b', name: 'B', description: 'v2' };
    ctx._api.markCharacterDirty('char-b');
    ctx._api.debouncedCharacterSave();

    // 3. 放行首次写入（v1 落盘），此时 v2 仍在防抖队列中
    gate.resolve();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(savedSnapshots.length, 1);
    assert.equal(savedSnapshots[0][1].description, 'v1');
    assert.equal(ctx._api.getState().pendingCardSave, true, '旧保存结束不得提前清除 v2 的 pendingCardSave');
    assert.equal(ctx._api.getState().dirtySize, 1, 'v2 脏版本必须保持未清理');

    // 4. 远端 SSE 立即推送 cards 更新：必须被 busy() 延迟，绝不能覆盖本地 v2
    ctx._api.handleRemoteSyncEvent({ entity: 'characters' });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(remoteReadCount, 0, 'v2 未落盘期间远端同步不得读取并覆盖本地角色列表');
    assert.equal(ctx.characters.value[1].description, 'v2');

    // 5. 等待 v2 防抖落盘完成
    await new Promise(r => setTimeout(r, 90));
    assert.equal(savedSnapshots.length, 2);
    assert.equal(savedSnapshots[1][1].description, 'v2', '最终落盘必须完整保留 v2');
    assert.equal(ctx._api.getState().pendingCardSave, false);
    assert.equal(ctx._api.getState().dirtySize, 0);
});

await test('行为回归：fetchModels 在 ACP 静默跳过且无可用提供商时不得误报 0/0 成功', async () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
    const start = appSrc.indexOf('const fetchModels = async (isManual = false) => {');
    const end = appSrc.indexOf('\n        };', start) + 11;
    assert.ok(start > 0 && end > start, '未找到 fetchModels');
    const fetchModelsSrc = appSrc.slice(start, end);

    const runScenario = async ({ acpInUse }) => {
        const toasts = [];
        const ctx = vm.createContext({
            Promise,
            Error,
            console: { warn: () => {} },
            allApiProviders: {
                value: [
                    { id: 'openai', name: 'OpenAI', kind: 'http', apiUrl: 'https://api.openai.com/v1' },
                    { id: 'antigravity-acp', name: 'Google Antigravity ACP', kind: 'acp' }
                ]
            },
            getApiProviderKey: () => '',
            serverAuth: { enabled: false },
            serverClient: { isProviderKeyConfiguredOnServer: () => false },
            isAcpApiProvider: { value: acpInUse },
            settings: {
                acpEnabled: true,
                modelProviderId: acpInUse ? 'antigravity-acp' : 'openai',
                chatModelSlots: [{ providerId: acpInUse ? 'antigravity-acp' : 'openai' }]
            },
            acpProvider: { ACP_PROVIDER_ID: 'antigravity-acp' },
            acpState: { authenticated: false, error: '', status: 'idle' },
            getAcpAccountEpoch: () => 3,
            resolveAcpConnectionConfig: () => ({ endpoint: '', bridgeToken: '' }),
            providerModelCache: {},
            reconcileModelProviderBindings: () => {},
            showToast: (msg, type) => toasts.push({ msg, type })
        });
        vm.runInContext(`${fetchModelsSrc}\nthis.fetchModels = fetchModels;`, ctx);
        await ctx.fetchModels(true);
        return toasts;
    };

    const skippedToasts = await runScenario({ acpInUse: false });
    const finalSkipped = skippedToasts.at(-1);
    assert.ok(finalSkipped && finalSkipped.type === 'info', `静默跳过且 activeCount=0 应弹出 info 提示，实际: ${JSON.stringify(skippedToasts)}`);
    assert.ok(!finalSkipped.msg.includes('0 个提供商'), `不得弹出 0/0 成功提示，实际: ${finalSkipped.msg}`);

    const failedToasts = await runScenario({ acpInUse: true });
    const finalFailed = failedToasts.at(-1);
    assert.ok(finalFailed && finalFailed.type === 'warning' && finalFailed.msg.includes('拉取失败'),
        `ACP 使用中且空端点应提示拉取失败，实际: ${JSON.stringify(failedToasts)}`);
});

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
