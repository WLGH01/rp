// 角色卡开场白兼容性回归测试（alternate_greetings + HTML/CSS/JS/iframe/jQuery 开场白）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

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

const createFakeElement = (tagName = 'div') => {
    const attrs = new Map();
    return {
        tagName: String(tagName).toUpperCase(),
        className: '',
        style: {},
        children: [],
        setAttribute(k, v) { attrs.set(String(k), String(v)); },
        getAttribute(k) { return attrs.get(String(k)) ?? null; },
        appendChild(child) { this.children.push(child); return child; },
        get outerHTML() {
            const attrStr = [...attrs.entries()]
                .map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`)
                .join('');
            const cls = this.className ? ` class="${this.className}"` : '';
            const inner = this.children.map(c => c.outerHTML || '').join('');
            return `<${tagName.toLowerCase()}${cls}${attrStr}>${inner}</${tagName.toLowerCase()}>`;
        }
    };
};

const sandbox = {
    window: {},
    Vue: {
        computed: () => {},
        reactive: (x) => x,
        ref: (x) => ({ value: x }),
        watch: () => {}
    },
    document: {
        createElement: (tag) => createFakeElement(tag)
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    Blob
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
sandbox.window.RPHubBuiltinContent = { imageStyleArtists: {}, activeTools: [] };

vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'assets/js/core-utils.js'), 'utf8'), sandbox);
vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'assets/js/tavern-helper.js'), 'utf8'), sandbox);
vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'assets/js/data-services.js'), 'utf8'), sandbox);
vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'assets/js/runtime-services.js'), 'utf8'), sandbox);

const cardUtils = sandbox.window.RPHubCardUtils;
const thMod = sandbox.window.RPHubTavernHelper;
const uiUtils = sandbox.window.RPHubUiTemplateUtils;
const msgRendererMod = sandbox.window.RPHubMessageRenderer;

console.log('\n[1] alternate_greetings 导入、导出与 TavernHelper 读取');
test('parseImportedCharacterCard 保留 V2 data.alternate_greetings 并过滤空白项', () => {
    const parsed = cardUtils.parseImportedCharacterCard({
        spec: 'chara_card_v2',
        data: {
            name: '清漪',
            first_mes: '<img src="cover.jpg">',
            alternate_greetings: ['开场一：初见', '', '   ', '开场二：夜访']
        }
    });
    assert.deepEqual(parsed.alternate_greetings, ['开场一：初见', '开场二：夜访']);
});

test('切换开场白后变量和面板互相独立，存档往返保留手动编辑', () => {
    const msg = { content: '已编辑', tavernVariables: { stat_data: { hp: 12 } }, uiTemplateBlocks: { top: ['A'] } };
    cardUtils.applyGreetingSwipe(msg, ['A', 'B'], 0, 1);
    assert.equal(msg.content, 'B');
    assert.equal(msg.tavernVariables, undefined);
    assert.equal(msg.uiTemplateBlocks, undefined);
    msg.tavernVariables = { stat_data: { hp: 5 } };
    const saved = JSON.parse(JSON.stringify(msg));
    cardUtils.applyGreetingSwipe(saved, saved.swipes, 1, 0);
    assert.equal(saved.content, '已编辑');
    assert.equal(saved.tavernVariables.stat_data.hp, 12);
    assert.equal(saved.uiTemplateBlocks.top[0], 'A');
    cardUtils.applyGreetingSwipe(saved, saved.swipes, 0, 1);
    assert.equal(saved.tavernVariables.stat_data.hp, 5);
});

test('buildCharacterCardData 导出 alternate_greetings', () => {
    const exported = cardUtils.buildCharacterCardData({
        name: '清漪',
        first_mes: '<img src="cover.jpg">',
        alternate_greetings: ['开场一', '开场二'],
        worldInfo: [],
        regexScripts: [],
        uiTemplates: []
    });
    assert.deepEqual(exported.data.alternate_greetings, ['开场一', '开场二']);
});

test('酒馆占位符所需的场景和示例对话在导入导出后保留', () => {
    const data = { name: '测试', scenario: '清晨的车站', mes_example: '<START>\n{{char}}: 早。' };
    const card = cardUtils.parseImportedCharacterCard({ spec: 'chara_card_v2', data });
    const exported = cardUtils.buildCharacterCardData({ ...card, worldInfo: [] });
    assert.equal(exported.data.scenario, data.scenario);
    assert.equal(exported.data.mes_example, data.mes_example);
});

test('TavernHelper.getCharData 暴露 alternate_greetings', () => {
    const charObj = {
        uuid: 'char-alt-1',
        name: '清漪',
        first_mes: '<img src="cover.jpg">',
        alternate_greetings: ['路线 A', '路线 B']
    };
    const runtime = thMod.createRuntime({
        getCurrentCharacter: () => charObj,
        getCharacters: () => [charObj]
    });
    const data = runtime.api.getCharData('current');
    assert.deepEqual(data.alternate_greetings, ['路线 A', '路线 B']);
    assert.deepEqual(data.data.alternate_greetings, ['路线 A', '路线 B']);
});

console.log('\n[2] 可执行 HTML iframe 垫片与高度自适应');
test('buildExecutableHtmlDocument 同步加载本地 jQuery 且不带 defer', () => {
    const doc = uiUtils.buildExecutableHtmlDocument('<div><button id="b">选我</button></div><script>$("#b").on("click", function(){});</script>');
    assert.ok(doc.includes('<script src="assets/vendor/jquery/jquery.min.js"></script>'));
    assert.ok(!doc.includes('jquery.min.js" defer'));
    assert.ok(doc.includes('window.triggerSlashWithResult'));
    assert.ok(doc.includes('window.getMessageId'));
    assert.ok(doc.includes('MutationObserver'));
    assert.ok(doc.includes('fixedMaxBottom'));
});

console.log('\n[3] 片段式 HTML+CSS+JS 开场白渲染保护');
test('同一帧的布局检测和正文复用美化结果，不跨正文、深度或缓存刷新复用', () => {
    let calls = 0;
    const renderer = msgRendererMod.createMessageRenderer({
        processRegex: text => { calls++; return text; },
        replaceUserPlaceholder: text => text,
        marked: { Renderer: function Renderer() {}, parse: text => text },
        DOMPurify: { sanitize: text => text }
    });
    const render = (text, depth = 0) => renderer.renderMarkdown(text, 'assistant', false, true, depth, true);
    renderer.contentUsesHtmlFrame('第一段');
    assert.equal(render('第一段'), '第一段');
    assert.equal(calls, 1);
    renderer.contentUsesHtmlFrame('第二段');
    assert.equal(render('正文'), '正文');
    renderer.contentUsesHtmlFrame('第三段');
    render('第三段', 1);
    renderer.contentUsesHtmlFrame('第四段');
    renderer.clearCaches();
    render('第四段');
    assert.equal(calls, 7);
});

test('复杂卡合并高频流式片段，普通卡逐帧刷新，结束和中断均清空缓冲', () => {
    const source = fs.readFileSync(path.join(rootDir, 'assets/js/app.js'), 'utf8');
    const start = source.indexOf('const complexCard =');
    const gate = source.slice(start, source.indexOf('const responseResult = await requestTrackedChatCompletion', start));
    assert.ok(source.includes('.finally(flushPendingStreamBuffers)'));
    for (const kind of ['simple', 'template', 'style']) {
        let now = 0, frame = null;
        const message = { content: '', reasoning: '' };
        const api = vm.runInNewContext(gate + `
            ({ push(text) {
                pendingStreamContent += text;
                pendingStreamReasoning += '.';
                scheduleStreamBufferFlush();
            }, flush: flushPendingStreamBuffers })`, {
            activeUiTemplates: { value: kind === 'template' ? [{}] : [] },
            regexScripts: { value: kind === 'style' ? [{ scope: 'character', replacement: '<style>.a{}</style>' }] : [] },
            performance: { now: () => now },
            requestAnimationFrame: callback => { frame = callback; return 1; },
            cancelAnimationFrame: () => { frame = null; },
            assistantMessage: message, isThinking: {}, collapseNativeReasoning: () => {},
            appendAssistantText: (target, field, value) => { target[field] += value; }
        });
        for (const text of 'abc') {
            api.push(text);
            now += 16;
            const callback = frame;
            frame = null;
            callback();
        }
        assert.equal(message.content, kind === 'simple' ? 'abc' : 'a');
        api.push('d');
        api.flush();
        api.flush();
        assert.equal(frame, null);
        assert.deepEqual(message, { content: 'abcd', reasoning: '....' });
    }
});
test('含 <style> 与 <script> 的开场白整块进可执行 iframe，不被 marked 拆碎', () => {
    let markedCalls = 0;
    const renderer = msgRendererMod.createMessageRenderer({
        processRegex: (t) => t,
        replaceUserPlaceholder: (t) => t,
        createExecutableHtmlIframe: (html) => {
            const el = createFakeElement('iframe');
            el.setAttribute('srcdoc', html);
            return el;
        },
        marked: {
            Renderer: function Renderer() {},
            parse: (txt) => {
                markedCalls += 1;
                return `<p>${txt}</p>`;
            }
        },
        DOMPurify: {
            sanitize: (txt) => txt
        }
    });

    const opening = [
        '<style>.wrap { color: #fff; }</style>',
        '<div class="wrap">',
        '  <img src="cover.jpg">',
        '',
        '    <div class="choices"><button class="opt">选项一</button></div>',
        '</div>',
        '<script>$(".opt").on("click", () => triggerSlash("/send 选项一"));</script>'
    ].join('\n');

    assert.equal(renderer.contentUsesHtmlFrame(opening, 'assistant', false, 0), true);
    const html = renderer.renderMarkdown(opening, 'assistant', false, true, 0);
    assert.equal(markedCalls, 0);
    assert.ok(html.includes('html-card-container'));
    assert.ok(html.includes('<iframe'));
    assert.ok(html.includes('choices'));
    assert.ok(html.includes('triggerSlash'));
});

test('纯 HTML+CSS 片段开场白跳过 marked.parse 并保留表单与 data-slash 交互', () => {
    let markedCalls = 0;
    let lastCleanConfig = null;
    const renderer = msgRendererMod.createMessageRenderer({
        processRegex: (t) => t,
        replaceUserPlaceholder: (t) => t,
        createExecutableHtmlIframe: (html) => {
            const el = createFakeElement('iframe');
            el.setAttribute('srcdoc', html);
            return el;
        },
        marked: {
            Renderer: function Renderer() {},
            parse: (txt) => {
                markedCalls += 1;
                return `<p>${txt}</p>`;
            }
        },
        DOMPurify: {
            sanitize: (txt, cfg) => {
                lastCleanConfig = cfg;
                return txt;
            }
        }
    });

    const openingNoScript = [
        '<style>.btn { padding: 8px; }</style>',
        '<div class="wrap">',
        '  <img src="cover.jpg">',
        '',
        '    <button class="btn" data-slash="选择路线A">路线A</button>',
        '</div>'
    ].join('\n');

    const html = renderer.renderMarkdown(openingNoScript, 'assistant', false, true, 0);
    assert.equal(markedCalls, 0);
    assert.ok(html.includes('data-slash="选择路线A"'));
    assert.ok(lastCleanConfig.ADD_TAGS.includes('select'));
    assert.ok(lastCleanConfig.ADD_ATTR.includes('onchange'));
});

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
