import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Run the application's watchers with the bundled Vue and the actual storage adapter.
const read = name => readFile(new URL('../assets/' + name + '.js', import.meta.url), 'utf8');
const app = await read('js/app');
const block = (from, to) => {
    const start = app.indexOf(from);
    const end = app.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return app.slice(start, end);
};
const writes = [];
let failNext = false;
const remote = {
    global_worldinfo: [{ name: 'remote' }], global_regex: [{ name: 'regex' }],
    global_ui_templates: [{ id: 'template' }], active_tools: [{ callName: 'test' }]
};
const noop = () => {};
const identity = x => x;
const ctx = vm.createContext({
    window: {}, console, AbortController, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 10000 ? ms : 5),
    async fetch(url, options) {
        if (options.method === 'GET') return Response.json({ revision: 7, data: remote[url.split('/').at(-1)] });
        writes.push({ url, body: JSON.parse(options.body), match: options.headers['If-Match'] });
        if (failNext) {
            failNext = false;
            return Response.json({ error: 'temporarily unavailable' }, { status: 503 });
        }
        return Response.json({ revision: Number(options.headers['If-Match']) + 1 });
    },
    serverAuth: { enabled: true }, _initComplete: true, _isApplyingCharacterScopedData: false,
    _characterSwitchEpoch: 0, chatPersistence: { pending: false }, getCurrentStoryBranchScopeId: () => 'a',
    getMainDb: () => true, MAX_CONTEXT_SIZE: 999, removeLegacyToolSettings: noop,
    normalizeWorldInfoEntry: identity, normalizeRegexScript: identity, normalizeUiTemplate: identity,
    cloneForStorage: x => JSON.parse(JSON.stringify(x)), unwrapForStorage: identity,
    loadGlobalUiTemplateRuntimeForCharacter: noop, showToast: assert.fail
});
for (const name of ['vendor/vue/vue.global.prod', 'js/server-client', 'js/remote-sync']) {
    vm.runInContext(await read(name), ctx);
}
const { ref, reactive, watch, nextTick } = ctx.Vue;
const client = ctx.window.RPHubServer;
const adapter = client.createServerStorageAdapter();
const initial = { settings: { contextSize: 999, nested: { a: 1 } }, revision: 1 };
client.acceptBundle(initial);
Object.assign(ctx, {
    serverClient: client, watch, nextTick, setStoredValue: adapter.setStoredValue,
    settings: reactive(initial.settings), memorySettings: reactive({}), worldInfoSettings: reactive({}),
    user: reactive({ name: 'A' }), userProfiles: ref([]), activeProfileId: ref('a'), presets: ref([]),
    currentCharacter: ref({ uuid: 'a' }), currentCharacterIndex: ref(0),
    characters: ref([{ uuid: 'a', worldInfo: [{ scope: 'character', name: 'local' }] }]),
    chatHistory: ref(Array.from({ length: 512 }, () => ({ role: 'user', content: 'x'.repeat(2048) }))),
    worldInfo: ref([{ scope: 'character', name: 'local' }]), globalWorldInfo: ref([]),
    regexScripts: ref([{ scope: 'character', name: 'local regex' }]), globalRegexScripts: ref([]),
    globalUiTemplates: ref([]), activeTools: ref([]), normalizeActiveTools: (items = ctx.activeTools.value) =>
        (ctx.activeTools.value = items),
    switchingCharacterIndex: ref(-1), isConversationBusy: ref(false),
    storyBranchSwitching: ref(false), isClassicBatchExtracting: ref(false)
});
vm.runInContext([
    block('let pendingCardSave =', '// --- Google Antigravity'),
    block('const saveMemorySettingsNow =', 'const saveConversationMutationNow ='),
    block('// Sync World Info and Regex to Current Character', 'watch(recentGenerationTimes,'),
    block('// Debounce function', '// --- Computed ---'),
    'this.sync = handleRemoteSyncEvent; this.pending = () => pendingLocalSettings'
].join('\n'), ctx);
const settle = async () => {
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(client.hasPendingWrites(), false);
};

ctx.settings.nested.a = 2;
ctx.settings.nested.a = 3;
await settle();
assert.deepEqual(writes.splice(0), [{
    url: '/api/v1/settings', match: '1', body: { settings: { contextSize: 999, nested: { a: 3 } } }
}]);
ctx.memorySettings.enabled = true;
ctx.worldInfoSettings.depth = 2;
ctx.user.name = 'B';
await settle();
assert.deepEqual(writes.splice(0), [{
    url: '/api/v1/settings', match: '2',
    body: { memorySettings: { enabled: true }, worldinfoSettings: { depth: 2 }, userPersona: { name: 'B' } }
}]);
for (const key of Object.keys(remote)) ctx.sync({ entity: 'collection', key });
await settle();
assert.deepEqual(Array.from(ctx.worldInfo.value, e => e.name), ['remote', 'local']);
assert.deepEqual(Array.from(ctx.regexScripts.value, e => e.name), ['regex', 'local regex']);
assert.equal(ctx.globalUiTemplates.value[0].scope, 'global');
assert.equal(ctx.activeTools.value[0].callName, 'test');
assert.equal(writes.length, 0, 'remote events must not echo back to the server');
ctx.worldInfo.value[0].name = 'updated';
await settle();
assert.deepEqual(writes.splice(0), [{
    url: '/api/v1/collections/global_worldinfo', match: '7',
    body: { data: [{ name: 'updated', scope: 'global' }] }
}]);
failNext = true;
ctx.console = { error: noop };
let warnings = 0;
ctx.showToast = () => warnings++;
ctx.settings.nested.a = 4;
await settle();
assert.equal(warnings, 1);
assert.equal(writes.length, 2);
assert.deepEqual(writes[0], writes[1], 'retry must keep the original revision');
assert.equal(ctx.pending(), false);
console.log('Passed: 512 messages, one settings PUT, batched changes, no sync echo, isolated collection save and retry');
