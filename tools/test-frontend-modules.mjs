// 前端拆分 ES Modules 与优化逻辑回归测试。
import assert from 'node:assert/strict';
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

let passed = 0;
let failed = 0;
const test = (name, fn) => {
    try {
        fn();
        console.log(`  ✓ ${name}`);
        passed += 1;
    } catch (error) {
        console.error(`  ✗ ${name}\n    ${error.stack || error.message}`);
        failed += 1;
    }
};

console.log('\n[1] perf-helpers ES Module');
test('createLruCache 正确淘汰最久未用项并刷新命中顺序', () => {
    const cache = createLruCache(16);
    for (let i = 0; i < 16; i += 1) cache.set(`k${i}`, i);
    assert.equal(cache.get('k0'), 0); // 刷新 k0 为最新
    cache.set('k16', 16); // 应淘汰 k1 而非 k0
    assert.equal(cache.has('k0'), true);
    assert.equal(cache.has('k1'), false);
    assert.equal(cache.size, 16);
});

test('createRafCoalescer 在无 rAF 环境下同步执行且可取消', () => {
    let count = 0;
    const c = createRafCoalescer(() => { count += 1; });
    c.schedule();
    c.flush();
    assert.equal(count, 2);
});

test('stripHeavyMarkupForMemory 剥离大体积 HTML/CSS/SVG/生图与语音标记', () => {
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

test('debounce 支持 cancel 取消未触发调用', () => {
    let called = 0;
    const fn = debounce(() => { called += 1; }, 50);
    fn();
    fn.cancel();
    assert.equal(called, 0);
});

console.log('\n[2] regex-groups ES Module');
test('按 TTS / 换图生图 / 角色卡 / 预设 / 其他准确分组并统计', () => {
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
test('normalizeCharacterRating 与 formatCharacterRating 正确处理 0~10 小数评分', () => {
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

test('评分排序优先把高评分角色卡排在前面（如 9.9 > 9.4），同分按收藏与导入时间排序', () => {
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

test('按导入时间排序支持最新在前（created_desc）与最早在前（created_asc）', () => {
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

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
