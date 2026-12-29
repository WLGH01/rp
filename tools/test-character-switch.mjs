import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createChatPersistence } from '../assets/js/modules/chat-persistence.js';

const script = name => readFile(new URL('../assets/js/' + name + '.js', import.meta.url), 'utf8');
const [app, client] = await Promise.all(['app', 'server-client'].map(script));
const extract = name => {
    const start = app.indexOf('const ' + name + ' = ');
    const end = app.indexOf('\n        };', start);
    assert.ok(start >= 0 && end > start, name);
    return app.slice(start, end + 11);
};
const session = id => ({
    scopeId: id, revision: 7, chat: [{ content: id }], memories: [{ text: id }],
    branches: { branches: [{ id: 'main' }], activeBranchId: 'main' }
});
const ref = value => ({ value });
const noop = () => {};
const identity = x => x;
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup() {
    const calls = [];
    const c = vm.createContext({
        window: {}, setTimeout, clearTimeout, AbortController, URLSearchParams, console: { error: noop },
        serverAuth: { enabled: true, sseStatus: 'connected', syncConflict: false },
        async fetch(url, options) {
            const id = url.split('/').at(-1).split('?')[0];
            calls.push({ url, ...options });
            if (options.method === 'GET') return Response.json(await c.read(id));
            if (url.includes('/scoped/chat/')) return c.write(id);
            return Response.json({ revision: 8 });
        },
        read: session, write: () => Response.json({ revision: 8 }), clearPreview: noop,
        characters: ref(['a', 'b', 'c'].map(uuid => ({ uuid }))),
        currentCharacterIndex: ref(0), switchingCharacterIndex: ref(-1),
        _characterSwitchEpoch: 0, _characterSwitchSavePromise: Promise.resolve(),
        isConversationBusy: ref(false), storyBranchSwitching: ref(false),
        retryingClassicMemoryId: ref(null), storyBranches: ref(session('a').branches.branches),
        chatHistory: ref(session('a').chat), classicMemories: ref(session('a').memories),
        _classicMemoriesLoaded: true, isDatabaseClosingError: () => false,
        activeStoryBranchId: ref('main'), selectedStoryBranchId: ref('main'), STORY_BRANCH_MAIN_ID: 'main',
        globalUiTemplates: ref([]), memorySettings: {}, _initComplete: true,
        recentGenerationTimes: ref([]), isAutoImageGenEnabled: ref(false), tavernHelperRuntime: null,
        cloneForStorage: structuredClone, unwrapForStorage: identity, getMainDb: () => true,
        isRetryableChatStorageError: () => false, getStoryBranchScopeId: (id, branch) =>
            branch === 'main' ? id : id + '::branch::' + branch,
        normalizeStoryBranches: (_, data) => data.branches,
        prepareLoadedChatHistoryForDisplay: identity, prepareClassicMemoriesForRuntime: identity,
        numberClassicMemories: identity
    });
    for (const name of [
        'showToast', 'touchLoadedCharacterLru', 'evictInactiveFullCharacters', 'clearPendingChatImages',
        'clearPendingCardInteraction', 'abortUiTemplateUpdate', 'abortClassicBatchExtraction',
        'abortConversationBackgroundWork', 'updateCurrentStoryBranchSummary', 'saveGlobalUiTemplateRuntimeForCharacter',
        'resetChatRenderWindow', 'loadGlobalUiTemplateRuntimeForCharacter', 'applyCharacterScopedResources',
        'clearStoryBranchTransientContext', 'finishApplyingCharacterScopedData', 'enforceSpecialRules',
        'enforceVoiceRules', 'notifyChatSaveFailure'
    ]) c[name] = noop;
    c.currentCharacter = { get value() { return c.characters.value[c.currentCharacterIndex.value]; } };
    c.getCurrentStoryBranchScopeId = () => c.getStoryBranchScopeId(c.currentCharacter.value.uuid, c.activeStoryBranchId.value);
    vm.runInContext(client, c);
    const api = c.serverClient = c.window.RPHubServer;
    const storage = api.createServerStorageAdapter(() => { c.serverAuth.syncConflict = true; });
    api.acceptBundle({ memorySettings: {}, revision: 1 });
    api.acceptCards({ characters: c.characters.value, revision: 1 });
    c.setScopedStoredValue = storage.setScopedStoredValue;
    c.setStoredValue = storage.setStoredValue;
    c.chatPersistence = createChatPersistence(c);
    c.saveChatHistoryNow = c.chatPersistence.saveChatHistoryNow;
    c.flushPendingChatHistorySave = c.chatPersistence.flushPendingChatHistorySave;
    const functions = ['restoreChatMessages', 'saveClassicMemoriesNow',
        'saveMemorySettingsNow', 'saveCharactersNow', 'saveStoryBranchesForCharacter', 'acceptDisplayedSession',
        'saveCurrentStoryBranchState', 'selectCharacter'];
    c.initial = session('a');
    vm.runInContext(functions.map(extract).join('\n') + '\nacceptDisplayedSession(initial); this.save = saveChatHistoryNow; this.choose = i => selectCharacter(i, false, {silent:true})', c);
    return { c, calls, api, storage };
}

{
    const { c, calls, api, storage } = setup();
    await storage.setStoredValue('global_ui_templates', []);
    calls.length = 0;
    assert.equal(await c.choose(1), true);
    assert.notEqual(c.chatHistory.value, (await api.fetchCharacterSession('b')).chat);
    assert.equal(await c.choose(2), true);
    assert.equal(await c.choose(1), true);
    assert.equal(calls.filter(r => r.method === 'GET').length, 2);
    assert.ok(!calls.some(r => r.url.includes('/scoped/')), 'unchanged sessions must not be rewritten');
    assert.equal(c.chatHistory.value[0].content, 'b');
    await new Promise(resolve => setTimeout(resolve, 120));
    const puts = calls.filter(r => r.method === 'PUT');
    assert.equal(puts.length, 1);
    assert.deepEqual(JSON.parse(puts[0].body), { lastActiveCharUuid: 'b' });
}
{
    const { c, calls } = setup();
    c.read = id => id === 'b' ? {
        ...session('b::branch::demo'), activeBranchId: 'demo',
        branches: { activeBranchId: 'demo', branches: [{ id: 'main' }, { id: 'demo' }] }
    } : session(id);
    assert.equal(await c.choose(1), true);
    c.chatHistory.value[0].content = 'edited';
    c.classicMemories.value[0].text = 'memory';
    assert.equal(await c.choose(2), true);
    const writes = calls.filter(r => r.url.includes('/scoped/'));
    assert.deepEqual(writes.map(r => decodeURIComponent(r.url)), [
        '/api/v1/scoped/chat/b::branch::demo', '/api/v1/scoped/classic_memories/b::branch::demo',
        '/api/v1/scoped/branches/b'
    ]);
    assert.equal(JSON.parse(writes[1].body).data[0].text, 'memory');
    assert.equal(JSON.parse(writes[1].body).expectedChatRevision, 8);
    assert.equal(JSON.parse(writes[2].body).expectedChatRevision, 8);
    assert.equal(c.chatHistory.value[0].content, 'c');
}
{
    const { c } = setup();
    await c.choose(1);
    await c.choose(2);
    c.serverAuth.sseStatus = 'reconnecting';
    c.read = id => ({ ...session(id), chat: [{ content: 'after disconnect' }] });
    assert.equal(await c.choose(1), true);
    assert.equal(c.chatHistory.value[0].content, 'after disconnect');
}
{
    const { c, calls, api } = setup();
    const gate = Promise.withResolvers();
    c.chatHistory.value[0].content = 'x';
    c.write = () => gate.promise;
    const switching = c.choose(1);
    await tick();
    assert.equal(c.currentCharacter.value.uuid, 'a');
    assert.ok(calls[0].url.endsWith('/character-session/b?limit=60'));
    const put = calls.find(r => r.url.endsWith('/scoped/chat/a'));
    assert.equal(put.headers['If-Match'], '7');
    assert.equal(put.method, 'PATCH');
    assert.deepEqual(JSON.parse(put.body), { baseLength: 1, changes: [{ start: 0, remove: 1, items: [{ content: 'x' }] }] });
    api.invalidateCharacterSession('b::branch::demo');
    c.read = id => ({ ...session(id), chat: [{ content: 'remote' }] });
    gate.resolve(Response.json({ revision: 8 }));
    assert.equal(await switching, true);
    assert.equal(c.chatHistory.value[0].content, 'remote');
    assert.equal(c.classicMemories.value[0].text, 'b');
}
{
    const { c, calls } = setup();
    const gate = Promise.withResolvers();
    c.write = () => gate.promise;
    c.chatHistory.value[0].meta = { nested: [1] };
    const first = c.save();
    await tick();
    c.chatHistory.value[0].meta.nested[0] = 2;
    const second = c.save();
    c.chatHistory.value[0].meta.nested[0] = 3;
    c.write = () => Response.json({ revision: 9 });
    gate.resolve(Response.json({ revision: 8 }));
    assert.ok(await first && await second);
    assert.deepEqual(calls.map(r => r.headers['If-Match']), ['7', '8']);
    assert.deepEqual(calls.map(r => JSON.parse(r.body).changes[0].items[0].meta.nested[0]), [1, 2]);
}
{
    const { c, calls } = setup();
    c.write = () => calls.length === 1 ? Response.json({}, { status: 405 }) : Response.json({ revision: 8 });
    c.chatHistory.value[0].content = 'legacy server';
    assert.ok(await c.save());
    assert.deepEqual(calls.map(r => r.method), ['PATCH', 'PUT']);
    assert.deepEqual(calls.map(r => r.headers['If-Match']), ['7', '7']);
    assert.equal(JSON.parse(calls[1].body).data[0].content, 'legacy server');
}
for (const failure of ['conflict', 'network', 'mismatch', 'edit', 'incomplete']) {
    const { c } = setup();
    c.chatHistory.value[0].content = 'local';
    if (failure === 'conflict') c.write = () => Response.json({ currentRevision: 8 }, { status: 409 });
    if (failure === 'network') c.write = () => { throw Error('offline'); };
    if (failure === 'mismatch') c.read = () => session('b::branch::other');
    if (failure === 'incomplete') c.read = () => ({ ...session('b'), chat: null });
    if (failure === 'edit') c.write = () => {
        c.chatHistory.value[0].content = 'new edit';
        return Response.json({ revision: 8 });
    };
    assert.ok(!await c.choose(1), failure);
    assert.equal(c.currentCharacter.value.uuid, 'a');
    assert.equal(c.chatHistory.value[0].content, failure === 'edit' ? 'new edit' : 'local');
    assert.equal(c.serverAuth.syncConflict, failure === 'conflict');
}
{
    const { c } = setup();
    const slow = Promise.withResolvers();
    c.characters.value[1]._summary = true;
    c.ensureCharacterDetailLoaded = () => slow.promise;
    const first = c.choose(1);
    assert.equal(await c.choose(2), true);
    slow.resolve({ uuid: 'b' });
    assert.ok(!await first);
    assert.equal(c.currentCharacter.value.uuid, 'c');
    assert.equal(c.chatHistory.value[0].content, 'c');
    assert.equal(c.switchingCharacterIndex.value, -1);
}
console.log('Passed: switch caching, overlapping read/save, invalidation, failed writes, scope checks, edits and rapid clicks');
