// TavernHelper (JS-Slash-Runner) 兼容层 + 预设正则 + Eclipse 预设专项单测
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function assert(label, condition, detail = '') {
    if (condition) {
        passed += 1;
        console.log(`  ✓ ${label}`);
    } else {
        failed += 1;
        console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    }
}

function section(title) {
    console.log(`\n${title}`);
}

const sandbox = {
    window: {},
    console,
    setTimeout,
    clearTimeout
};
sandbox.globalThis = sandbox;
sandbox.window.RPHubBuiltinContent = { imageStyleArtists: {}, activeTools: [] };

vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'assets/js/core-utils.js'), 'utf8'), sandbox);
vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'assets/js/tavern-helper.js'), 'utf8'), sandbox);

const chatPresets = sandbox.window.RPHubChatPresets;
const cardUtils = sandbox.window.RPHubCardUtils;
const thMod = sandbox.window.RPHubTavernHelper;

// 1. minDepth / maxDepth = 0 边界与酒馆正则归一化
section('1) 正则归一化：保留 id、trimStrings、substituteRegex 与 0 深度边界');
const rxZero = cardUtils.normalizeImportedRegexScript({
    id: 'rx-zero-1',
    scriptName: '零深度测试',
    findRegex: '/<foo>([\\s\\S]*?)<\\/foo>/gi',
    replaceString: '<span>$1</span>',
    trimStrings: ['foo'],
    placement: [2],
    disabled: false,
    markdownOnly: true,
    promptOnly: false,
    substituteRegex: 2,
    minDepth: 0,
    maxDepth: 0
}, { fallbackScope: 'global' });
assert('id 保留', rxZero.id === 'rx-zero-1');
assert('minDepth=0 不被吞成 null', rxZero.minDepth === 0);
assert('maxDepth=0 不被吞成 null', rxZero.maxDepth === 0);
assert('trimStrings 保留', Array.isArray(rxZero.trimStrings) && rxZero.trimStrings[0] === 'foo');
assert('substituteRegex=2 保留', rxZero.substituteRegex === 2);
assert('enabled=true', rxZero.enabled === true);

// 2. 完整 TavernHelper 运行时 + Eclipse 真实预设（如存在）或合成预设测试
const eclipsePath = 'd:/角色卡/破甲/日月-gemin4专属-Eclipse_v1.4.json';
const hasRealEclipse = fs.existsSync(eclipsePath);

const presetRaw = hasRealEclipse
    ? JSON.parse(fs.readFileSync(eclipsePath, 'utf8'))
    : {
        temperature: 1,
        top_p: 1,
        openai_max_tokens: 65536,
        prompts: [
            { identifier: 'main', name: '✨ 身份 · 主提示', enabled: true, role: 'system', content: '主提示 {{get_global_variable::gkey}}' },
            { identifier: 'chatHistory', name: '📘 聊天历史', enabled: true, marker: true, role: 'system', content: '' },
            { identifier: 'c9553c58-5dad-4e65-b851-aa61c7d7a02b', name: '👤 用户 · 共创', enabled: true, role: 'system', content: '共创模式' }
        ],
        prompt_order: [{ character_id: 100001, order: [
            { identifier: 'main', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'c9553c58-5dad-4e65-b851-aa61c7d7a02b', enabled: true }
        ] }],
        extensions: {
            regex_scripts: [
                {
                    id: 'b1000009-7279-4000-8000-000000000009',
                    scriptName: '正文美化',
                    findRegex: '/<content>([\\s\\S]*?)<\\/content>/gi',
                    replaceString: '<div class="ry-body">$1</div>',
                    placement: [2],
                    disabled: true,
                    markdownOnly: true,
                    promptOnly: false
                }
            ],
            tavern_helper: {
                scripts: [
                    {
                        id: '1194e5d4-6ea1-4dd0-a6b8-45c9e36c29db',
                        name: '☀️🌙 日月神识控制台',
                        enabled: true,
                        type: 'script',
                        info: '测试控制台',
                        content: '// noop',
                        button: { enabled: true, buttons: [{ name: '☀️🌙 日月控制台', visible: true }] },
                        data: {}
                    },
                    {
                        id: '7bb15068-76d4-4970-9f41-d7364204b627',
                        name: '⚡ 前缀缓存优化 · 绿灯词条分流',
                        enabled: false,
                        type: 'script',
                        info: '分流脚本',
                        content: '// noop',
                        button: { enabled: false, buttons: [] },
                        data: {}
                    }
                ],
                variables: { presetFlag: 'v1' }
            }
        }
    };

section(`2) 酒馆预设导入导出闭环（${hasRealEclipse ? '真实 Eclipse_v1.4.json' : '合成固件'}）`);
const parsed = chatPresets.parsePresetImport(presetRaw, { fileName: '日月-gemin4专属-Eclipse_v1.4.json' });
const activeSet = chatPresets.normalizePresetSet({
    id: 'set-eclipse',
    name: parsed.name,
    builtin: false,
    source: 'sillytavern',
    prompts: parsed.prompts,
    params: parsed.params,
    regexScripts: parsed.regexScripts.map(r => ({
        ...cardUtils.normalizeImportedRegexScript({ ...r, scope: 'global' }, { fallbackScope: 'global' }),
        scope: 'global',
        category: 'preset',
        source: 'preset',
        presetSetId: 'set-eclipse'
    })),
    tavernHelper: parsed.tavernHelper,
    stMeta: parsed.stMeta
}, 1);

assert('提示词条目保留 identifier', activeSet.prompts.every(p => typeof p.identifier === 'string' && p.identifier.length > 0));
assert('预设正则全部导入', activeSet.regexScripts.length === (hasRealEclipse ? 29 : 1));
assert('酒馆助手脚本全部导入', activeSet.tavernHelper.scripts.length === (hasRealEclipse ? 11 : 2));
assert('stMeta 保留 marker/空条目', Array.isArray(activeSet.stMeta?.extraPrompts) && activeSet.stMeta.extraPrompts.length > 0);
const exported = chatPresets.toPresetSetExportEntry(activeSet);
const reimported = chatPresets.parsePresetImport(exported, { fileName: 'roundtrip.json' });
assert('导出→再导入保留 tavernHelper 脚本数', reimported.tavernHelper.scripts.length === activeSet.tavernHelper.scripts.length);
assert('导出→再导入保留正则数', reimported.regexScripts.length === activeSet.regexScripts.length);
assert('导出→再导入保留 stMeta', Boolean(reimported.stMeta?.prompt_order?.length));

section('3) TavernHelper 运行时：Preset / Regex / ScriptTrees / Variables / Chat / Worldbook / Events / Slash');
const state = {
    settings: {
        temperature: 1,
        stream: true,
        tavernHelper: thMod.normalizeTavernHelperConfig({})
    },
    presetSets: [activeSet],
    globalRegexScripts: activeSet.regexScripts.slice(),
    charRegexScripts: [],
    chatHistory: [
        { id: 'm0', role: 'assistant', name: '艾琳', content: '<content>你好，冒险者</content>' },
        { id: 'm1', role: 'user', name: '旅行者', content: '出发吧' }
    ],
    characters: [{ uuid: 'char-1', name: '艾琳', description: '向导', avatar: '/a.png', worldInfo: [] }],
    currentCharacterIndex: 0,
    user: { name: '旅行者', persona: '勇者' },
    worldInfo: [{ comment: '初始地标', keys: ['城镇'], content: '一座海港城', enabled: true, scope: 'character' }],
    globalWorldInfo: [],
    refreshCount: 0,
    saveCount: 0,
    chatSaveCount: 0,
    lastInputText: '',
    toasts: []
};

const runtime = thMod.createRuntime({
    getSettings: () => state.settings,
    getPresetSets: () => state.presetSets,
    getActivePresetSet: () => state.presetSets[0],
    setActivePresetSetById: () => {},
    syncLiveFromActivePreset: () => {},
    saveData: () => { state.saveCount += 1; },
    saveChat: () => { state.chatSaveCount += 1; },
    getGlobalRegexScripts: () => state.globalRegexScripts,
    setGlobalRegexScripts: (list) => { state.globalRegexScripts = list; },
    getCharacterRegexScripts: () => state.charRegexScripts,
    setCharacterRegexScripts: (list) => { state.charRegexScripts = list; },
    processRegex: (text) => text.replace(/<content>([\s\S]*?)<\/content>/gi, '<div class="ry-body">$1</div>'),
    refreshMessages: () => { state.refreshCount += 1; },
    getChatHistory: () => state.chatHistory,
    setChatHistory: (list) => { state.chatHistory = list; },
    getCurrentCharacter: () => state.characters[0],
    getCharacters: () => state.characters,
    getCurrentCharacterIndex: () => state.currentCharacterIndex,
    getUser: () => state.user,
    getWorldInfo: () => state.worldInfo,
    setWorldInfo: (list) => { state.worldInfo = list; },
    getGlobalWorldInfo: () => state.globalWorldInfo,
    setGlobalWorldInfo: (list) => { state.globalWorldInfo = list; },
    setInputText: (val) => { state.lastInputText = val; },
    showToast: (msg, type) => { state.toasts.push({ msg, type }); }
});

const api = runtime.api;

// Preset API
const livePreset = api.getPreset('in_use');
assert('getLoadedPresetName 返回当前预设名', api.getLoadedPresetName() === activeSet.name);
assert('getPreset("in_use") 重建完整提示词列表', livePreset.prompts.length === (hasRealEclipse ? 186 : 3));
assert('getPreset("in_use") 包含 extensions.regex_scripts', livePreset.extensions.regex_scripts.length === activeSet.regexScripts.length);
assert('getPreset("in_use") 包含 extensions.tavern_helper.scripts', livePreset.extensions.tavern_helper.scripts.length === activeSet.tavernHelper.scripts.length);

// updatePresetWith 开关提示词与预设正则（模拟日月神识控制台操作）
const targetPromptId = 'c9553c58-5dad-4e65-b851-aa61c7d7a02b';
const prevEnabled = livePreset.prompts.find(p => p.identifier === targetPromptId)?.enabled;
await api.updatePresetWith('in_use', preset => {
    const row = preset.prompts.find(p => p.identifier === targetPromptId);
    if (row) row.enabled = !prevEnabled;
    const ord = preset.prompt_order[0].order.find(o => o.identifier === targetPromptId);
    if (ord) ord.enabled = !prevEnabled;
    const rx = preset.extensions.regex_scripts.find(r => r.id === 'b1000009-7279-4000-8000-000000000009');
    if (rx) rx.disabled = false;
    return preset;
});
assert('updatePresetWith 回写预设条目开关', activeSet.prompts.find(p => p.identifier === targetPromptId)?.enabled === !prevEnabled);
assert('updatePresetWith 回写预设正则启用状态', activeSet.regexScripts.find(r => r.id === 'b1000009-7279-4000-8000-000000000009')?.enabled === true);
assert('正则变更触发了消息重绘刷新', state.refreshCount >= 1);
if (!hasRealEclipse) {
    await api.updatePresetWith('in_use', preset => {
        const item = preset.prompts.find(p => p.identifier === targetPromptId);
        item.position = { type: 'in_chat', depth: 0, order: 0 };
        item.injection_trigger = ['regenerate'];
        return preset;
    });
    const updated = api.getPreset('in_use').prompts.find(p => p.identifier === targetPromptId);
    assert('预设脚本可回写深度 0、优先级 0 和触发类型',
        updated.injection_depth === 0 && updated.injection_order === 0 && updated.injection_trigger[0] === 'regenerate');
}

// Regex API（模拟日月控制台 updateTavernRegexesWith({ type: 'preset', name: 'in_use' })）
const presetRegexList = api.getTavernRegexes({ type: 'preset', name: 'in_use' });
assert('getTavernRegexes(preset) 返回预设正则列表', presetRegexList.length === activeSet.regexScripts.length);
await api.updateTavernRegexesWith(list => list.map(r => (
    r.id === 'b1000009-7279-4000-8000-000000000009' ? { ...r, enabled: false } : r
)), { type: 'preset', name: 'in_use' });
assert('updateTavernRegexesWith 精确关闭正文美化正则', activeSet.regexScripts.find(r => r.id === 'b1000009-7279-4000-8000-000000000009')?.enabled === false);

// ScriptTrees & Buttons API
const trees = api.getScriptTrees({ type: 'preset', name: 'in_use' });
assert('getScriptTrees(preset) 返回脚本树', trees.length === activeSet.tavernHelper.scripts.length);
await api.updateScriptTreesWith(list => list.map(s => (
    s.id === '7bb15068-76d4-4970-9f41-d7364204b627' ? { ...s, enabled: true } : s
)), { type: 'preset', name: 'in_use' });
assert('updateScriptTreesWith 开启前缀缓存脚本', activeSet.tavernHelper.scripts.find(s => s.id === '7bb15068-76d4-4970-9f41-d7364204b627')?.enabled === true);
const buttons = runtime.getVisibleScriptButtons();
assert('可见脚本按钮收集到「☀️🌙 日月控制台」', buttons.some(b => b.name === '☀️🌙 日月控制台'));

// Button Event & Event System
let consoleTriggered = 0;
const handle = api.eventOn(api.getButtonEvent('☀️🌙 日月控制台'), () => { consoleTriggered += 1; });
runtime.triggerScriptButton('☀️🌙 日月控制台');
assert('点击脚本按钮触发对应 button event', consoleTriggered === 1);
handle.stop();
runtime.triggerScriptButton('☀️🌙 日月控制台');
assert('stop() 注销监听后不再触发', consoleTriggered === 1);

// Variables & Macros
api.insertOrAssignVariables({ stats: { hp: 100 }, gkey: 'HELLO_WORLD' }, { type: 'global' });
api.insertOrAssignVariables({ stats: { mp: 50 } }, { type: 'global' });
const gvars = api.getVariables({ type: 'global' });
assert('insertOrAssignVariables 深合并保留原有字段', gvars.stats.hp === 100 && gvars.stats.mp === 50);
const macroRes = api.substitudeMacros('你好 {{user}}，{{char}} 说 {{get_global_variable::gkey}}');
assert('substitudeMacros 解析角色/用户与全局变量宏', macroRes === '你好 旅行者，艾琳 说 HELLO_WORLD');
const delRes = api.deleteVariable('stats.mp', { type: 'global' });
assert('deleteVariable 支持点路径删除', delRes.delete_occurred === true && api.getVariables({ type: 'global' }).stats.mp === undefined);

// Chat Messages API
assert('getLastMessageId 返回 1', api.getLastMessageId() === 1);
const allMsgs = api.getChatMessages('0-{{last_message_id}}');
assert('getChatMessages 范围语法正确', allMsgs.length === 2 && allMsgs[1].message === '出发吧');
const beforeChat = { ...state };
await api.createChatMessages([{ role: 'assistant', message: '新楼层' }]);
assert('createChatMessages 追加新消息', api.getLastMessageId() === 2);
await api.setChatMessages([{ message_id: 2, message: '修改后楼层' }]);
assert('setChatMessages 修改指定楼层', api.getChatMessages(-1)[0].message === '修改后楼层');
await api.deleteChatMessages([2]);
assert('deleteChatMessages 删除指定楼层', api.getLastMessageId() === 1);
assert('楼层增改删只触发聊天保存', state.chatSaveCount === beforeChat.chatSaveCount + 3 && state.saveCount === beforeChat.saveCount);

// Worldbook API
const wbNames = api.getWorldbookNames();
assert('getWorldbookNames 返回角色与全局世界书', wbNames.length === 2);
await api.createLorebookEntries(wbNames[0], [{ name: '新设定', keys: ['魔法'], content: '魔力来自星辰' }]);
const wbEntries = await api.getWorldbook(wbNames[0]);
assert('createLorebookEntries 写入角色世界书', wbEntries.length === 2 && wbEntries[1].name === '新设定');

// Slash Commands
const pipeOut = await api.triggerSlash('/setvar hero 勇者 | /getvar hero');
assert('triggerSlash 支持管道链式 STscript 命令', pipeOut === '勇者');
await api.triggerSlash('/input 填入测试文本');
assert('triggerSlash /input 回填输入框', state.lastInputText === '填入测试文本');
await api.triggerSlash('/echo 提示测试');
assert('triggerSlash /echo 弹出通知', state.toasts.some(t => t.msg.includes('提示测试')));

// SillyTavern Context & Script Import
const stCtx = runtime.SillyTavern.getContext();
assert('SillyTavern.getContext 返回 chat/characters/eventSource', Array.isArray(stCtx.chat) && stCtx.name1 === '旅行者' && typeof stCtx.eventSource.on === 'function');
const importedScripts = thMod.parseImportedTavernScriptFile({
    type: 'script',
    id: 'imp-1',
    name: '外部脚本',
    content: 'console.log(1)',
    button: { enabled: true, buttons: [{ name: '测试按钮', visible: true }] }
});
assert('parseImportedTavernScriptFile 解析单脚本 JSON', importedScripts.length === 1 && importedScripts[0].button.buttons[0].name === '测试按钮');

// 4. 端到端验证：camelCase {{lastMessageId}} + 真实 Eclipse 脚本 6（📚 日月历史摘要窗口）压缩发包上下文
section('4) 预设记忆总结链路：{{lastMessageId}} + Eclipse 历史摘要窗口实战压缩');
const camelMsgs = api.getChatMessages('0-{{lastMessageId}}');
assert('getChatMessages 支持驼峰 {{lastMessageId}}', camelMsgs.length === 2 && camelMsgs[1].message === '出发吧');

if (hasRealEclipse) {
    // 构造 8 轮对话（16 楼），每楼 AI 回复均含正文 <content> 与 <outline_record> 小总结
    state.chatHistory = [];
    for (let turn = 1; turn <= 8; turn += 1) {
        state.chatHistory.push({
            id: `u-${turn}`,
            role: 'user',
            name: '旅行者',
            content: `第 ${turn} 轮用户指令：前往第 ${turn} 个据点探索`
        });
        state.chatHistory.push({
            id: `a-${turn}`,
            role: 'assistant',
            name: '艾琳',
            content: `<content>第 ${turn} 轮超长正文详情：${'风吹过青石板街道，阳光洒落在屋檐之上。'.repeat(12)}</content>\n<outline_record>【编码】：T00${turn}\n【时间】：第一日 第${turn}时\n【大纲】：完成第 ${turn} 个据点探索并发现线索${turn}。</outline_record>`
        });
    }

    // 模拟脚本 6 沙盒执行并注册 CHAT_COMPLETION_SETTINGS_READY 监听
    const script6 = activeSet.tavernHelper.scripts.find(s => s.id === 'a1000002-7279-4000-8000-000000000002');
    assert('找到 Eclipse 脚本 6（日月历史摘要窗口）', Boolean(script6?.content));

    const memStorage = new Map();
    const scriptSandbox = {
        console,
        setTimeout,
        clearTimeout,
        localStorage: {
            getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
            setItem: (k, v) => { memStorage.set(k, String(v)); },
            removeItem: (k) => { memStorage.delete(k); }
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        document: { querySelector: () => null, querySelectorAll: () => [] }
    };
    scriptSandbox.window = scriptSandbox;
    scriptSandbox.parent = scriptSandbox;
    scriptSandbox.globalThis = scriptSandbox;
    runtime.mountToWindow(scriptSandbox);

    vm.runInNewContext(script6.content, scriptSandbox);

    // 构造发给 API 的 messages 副本，触发 CHAT_COMPLETION_SETTINGS_READY
    const outgoingMessages = [
        { role: 'system', content: 'System Prompt' },
        ...state.chatHistory.map(m => ({ role: m.role, content: m.content }))
    ];
    const readyPayload = {
        messages: outgoingMessages,
        model: 'gemini-4',
        temperature: 1,
        type: 'normal',
        dryRun: false
    };
    await runtime.emitAndWait(thMod.TAVERN_EVENTS.CHAT_COMPLETION_SETTINGS_READY, readyPayload);

    // 默认保留最近 5 楼完整正文（索引 11..15），索引 0..10 中所有 AI 楼层（turn 1..5，对应 messages 索引 2,4,6,8,10）应被压缩为 <outline_record>【历史摘要】
    const earlyAiMsg = readyPayload.messages[2]; // turn 1 assistant
    const recentAiMsg = readyPayload.messages[readyPayload.messages.length - 1]; // turn 8 assistant
    assert('早期 AI 楼层（第1轮）已被压缩为【历史摘要】', earlyAiMsg.content.includes('<outline_record>【历史摘要】') && earlyAiMsg.content.includes('完成第 1 个据点探索'));
    assert('早期 AI 楼层超长正文 <content> 已被剥离', !earlyAiMsg.content.includes('超长正文详情'));
    assert('近期 AI 楼层（第8轮）保持完整正文未压缩', recentAiMsg.content.includes('第 8 轮超长正文详情'));
    assert('本地 chatHistory 原文未被破坏', state.chatHistory[1].content.includes('第 1 轮超长正文详情'));
}

// 5. 角色卡酒馆脚本自动加载：标准对象格式、老版本二维数组格式与导出闭环
section('5) 角色卡酒馆脚本：标准对象 / 二维数组格式导入、自动加载与导出闭环');
const objCharCard = {
    spec: 'chara_card_v2',
    data: {
        name: '星辰测试卡',
        description: '测试角色',
        first_mes: '你好',
        extensions: {
            tavern_helper: {
                scripts: [{
                    id: 'char-script-1',
                    type: 'script',
                    name: '角色状态面板',
                    enabled: true,
                    content: '// char panel',
                    button: { enabled: true, buttons: [{ name: '📊 状态面板', visible: true }] }
                }],
                variables: { affection: 60 }
            }
        }
    }
};
const parsedObjCard = cardUtils.parseImportedCharacterCard(objCharCard);
const normObjTh = chatPresets.normalizeTavernHelperBundle(parsedObjCard.tavernHelper);
assert('标准对象角色卡解析出脚本', normObjTh.scripts.length === 1 && normObjTh.scripts[0].name === '角色状态面板');
assert('标准对象角色卡解析出变量', normObjTh.variables.affection === 60);

const tupleCharCard = {
    spec: 'chara_card_v2',
    data: {
        name: '老版本数组角色卡',
        description: '兼容老酒馆卡',
        first_mes: '欢迎',
        extensions: {
            tavern_helper: [
                ['scripts', [{
                    id: 'tuple-script-1',
                    type: 'script',
                    name: '老卡扩展脚本',
                    enabled: true,
                    content: '// legacy tuple script',
                    button: { enabled: true, buttons: [{ name: '🧭 地图', visible: true }] }
                }]],
                ['variables', { gold: 999 }]
            ]
        }
    }
};
const parsedTupleCard = cardUtils.parseImportedCharacterCard(tupleCharCard);
const normTupleTh = chatPresets.normalizeTavernHelperBundle(parsedTupleCard.tavernHelper);
assert('老版本二维数组角色卡解析出脚本', normTupleTh.scripts.length === 1 && normTupleTh.scripts[0].name === '老卡扩展脚本');
assert('老版本二维数组角色卡解析出变量', normTupleTh.variables.gold === 999);

// 切换角色后运行时自动收集角色卡脚本按钮
state.characters[0].tavernHelper = normTupleTh;
const charButtons = runtime.getVisibleScriptButtons();
assert('切换角色后自动加载角色脚本按钮「🧭 地图」', charButtons.some(b => b.name === '🧭 地图' && b.scope === 'character'));

// 导出角色卡再导入闭环
const exportedCard = cardUtils.buildCharacterCardData({
    name: '星辰测试卡',
    description: '测试角色',
    personality: '',
    first_mes: '你好',
    worldInfo: [],
    regexScripts: [],
    uiTemplates: [],
    tavernHelper: normObjTh
});
assert('导出角色卡写入 extensions.tavern_helper', exportedCard.data?.extensions?.tavern_helper?.scripts?.length === 1);
const reimportedCard = cardUtils.parseImportedCharacterCard(exportedCard);
const reimportedTh = chatPresets.normalizeTavernHelperBundle(reimportedCard.tavernHelper);
assert('导出→再导入角色卡保留脚本与变量', reimportedTh.scripts.length === 1 && reimportedTh.variables.affection === 60);

// 独立导入二维数组格式脚本文件
const tupleImported = thMod.parseImportedTavernScriptFile(tupleCharCard);
assert('parseImportedTavernScriptFile 支持直接从二维数组角色卡 JSON 提取脚本', tupleImported.length === 1 && tupleImported[0].name === '老卡扩展脚本');

// setChatMessages 仅传 swipe_id 时自动同步 swipes[swipe_id] 到正文，且 getContext 含 chatMetadata.variables
state.chatHistory[0].swipes = ['开场零', '开场一', '开场二'];
state.chatHistory[0].swipe_id = 0;
state.chatHistory[0].content = '开场零';
let swipedEventCount = 0;
runtime.api.eventOn(thMod.TAVERN_EVENTS.MESSAGE_SWIPED, () => { swipedEventCount += 1; });
await runtime.api.setChatMessages([{ message_id: 0, swipe_id: 2 }]);
assert('setChatMessages 仅修改 swipe_id 时同步正文内容', state.chatHistory[0].swipe_id === 2 && state.chatHistory[0].content === '开场二');
assert('setChatMessages 切换开场白触发 MESSAGE_SWIPED 事件', swipedEventCount >= 1);
runtime.api.insertOrAssignVariables({ questFlag: 'active' }, { type: 'chat' });
const stCtxWithMeta = runtime.SillyTavern.getContext();
assert('SillyTavern.getContext() 包含 chatMetadata.variables', stCtxWithMeta.chatMetadata?.variables?.questFlag === 'active');

console.log(`\n结果: ${failed === 0 ? '通过' : '失败'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed === 0 ? 0 : 1);
