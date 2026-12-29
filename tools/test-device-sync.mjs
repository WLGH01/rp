import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { createRphubServer } from '../server/index.js';
import { createDevServer } from './serve.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-device-'));
const app = createRphubServer({ dataDir: tmp, autoBackupEnabled: false, log() {} });
const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
};
const proxy = createDevServer(await listen(app.server));
const base = 'http://127.0.0.1:' + await listen(proxy);
try {
    const reg = await fetch(base + '/api/v1/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'device_test', password: 'test-pass-123' })
    });
    assert.equal(reg.status, 200);
    const { token, user } = await reg.json();
    const scripts = await Promise.all(['server-client', 'remote-sync'].map(async name => {
        const response = await fetch(base + '/assets/js/' + name + '.js');
        assert.equal(response.status, 200);
        return response.text();
    }));
    const device = () => {
        const listeners = {};
        const requests = [];
        const memoryRequests = [];
        const sessionBytes = [];
        const window = {};
        const context = vm.createContext({
            window, setTimeout, clearTimeout, URLSearchParams, AbortController,
            EventSource: class {
                addEventListener(key, fn) { listeners[key] = fn; }
                close() {}
            },
            async fetch(url, opts) {
                if (url.includes('/scoped/chat/') && opts.body) {
                    requests.push({ method: opts.method, bytes: Buffer.byteLength(opts.body) });
                }
                if (url.includes('/scoped/classic_memories/') && opts.body) {
                    memoryRequests.push({ method: opts.method, bytes: Buffer.byteLength(opts.body) });
                }
                opts.headers.Authorization = 'Bearer ' + token;
                const response = await fetch(base + url, opts);
                if (url.includes('chatRevision=')) sessionBytes.push((await response.clone().arrayBuffer()).byteLength);
                return response;
            }
        });
        scripts.forEach(src => vm.runInContext(src, context));
        const client = window.RPHubServer;
        return { client, requests, memoryRequests, sessionBytes, adapter: client.createServerStorageAdapter(undefined, {
            owner: user.id, onImageCacheCount: count => { window.imageCount = count; }
        }), listeners, window };
    };
    const a = device(), b = device();
    assert.notEqual(a.client.clientId, b.client.clientId);
    await Promise.all([a, b].map(d => d.adapter.getStoredValue('settings')));
    const usageKey = 'token_usage_history';
    const writeUsage = (method, payload) => fetch(base + '/api/v1/usage', {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    assert.equal((await writeUsage('PATCH', { expectedUserId: 'wrong', generation: 0, data: [] })).status, 409);
    assert.equal((await writeUsage('PUT', { data: [{ timestamp: 1, model: 'legacy' }] })).status, 200);
    assert.equal((await writeUsage('PUT', { data: [] })).status, 400);
    const usageRows = Array.from({ length: 1000 }, (_, i) => ({ id: 'r' + i, timestamp: i + 1, inputTokens: i }));
    await a.adapter.setStoredValue(usageKey, usageRows);
    assert.equal((await b.adapter.getStoredValue(usageKey)).length, 1000);
    const entry = { id: 'new', timestamp: 1001, model: 'test' };
    await Promise.all([
        a.adapter.setStoredValue(usageKey, [entry]),
        b.adapter.setStoredValue(usageKey, [{ id: 'other', timestamp: 1002 }])
    ]);
    await a.adapter.setStoredValue(usageKey, [{ ...entry, usageLogKey: 'log', actualQuota: 42 }]);
    await b.adapter.setStoredValue(usageKey, [entry]);
    assert.equal((await writeUsage('PUT', { data: [entry] })).status, 200);
    const usageLatest = await a.adapter.getStoredValue(usageKey);
    assert.equal(usageLatest.length, 1000);
    assert.equal(usageLatest[0].id, 'other');
    assert.equal(usageLatest[1].actualQuota, 42);
    assert.equal(usageLatest.at(-1).id, 'r2');
    await a.adapter.setStoredValue(usageKey, [], { usageClear: true });
    await assert.rejects(b.adapter.setStoredValue(usageKey, [entry]), { status: 409 });
    assert.equal((await writeUsage('PUT', { data: [entry] })).status, 409);
    assert.equal((await a.adapter.getStoredValue(usageKey)).length, 0);
    await a.adapter.setStoredValue(usageKey, [entry]);
    assert.equal((await b.adapter.getStoredValue(usageKey)).length, 1);
    const v1 = await a.client.reserveImageVersion(user.id);
    const v2 = await b.client.reserveImageVersion(user.id);
    const saveImage = (d, version, url) => d.client.upsertImageCacheEntry('shared', {
        status: 'done', imageVersion: version, resolvedUrl: url
    }, user.id);
    await saveImage(b, v2.imageVersion, '/new');
    assert.equal((await saveImage(a, v1.imageVersion, '/old')).superseded, true);
    await b.adapter.setStoredValue('settings', { imageCacheMaxEntries: 150 });
    assert.equal(b.window.imageCount, 1);
    await assert.rejects(a.adapter.setStoredValue('settings', { imageCacheMaxEntries: 100 }), { status: 409 });
    assert.equal((await a.client.lookupImageCache(['shared'], user.id)).entries.shared.resolvedUrl, '/new');
    const ack = await a.adapter.setStoredValue('characters', [{ uuid: 'a', name: 'Alice', description: 'full' }]);
    assert.equal(ack.count, 1);
    assert.ok(ack.revision && !('characters' in ack));
    const old = await a.adapter.getStoredValue('characters');
    assert.equal(old[0]._summary, true);
    const list = await b.adapter.getStoredValue('characters');
    list.push({ uuid: 'b', name: 'Bob' });
    await b.adapter.setStoredValue('characters', list);
    old[0].rating = 7;
    await assert.rejects(a.adapter.setStoredValue('characters', old), { status: 409 });
    assert.equal((await a.adapter.getStoredValue('characters')).length, 2);
    const scope = 'b::branch::demo';
    const save = (d, text) => d.adapter.setScopedStoredValue('chat', scope, text.map(content => ({ role: 'user', content })));
    await a.adapter.setScopedStoredValue('branches', 'b', { activeBranchId: 'demo' });
    await save(a, ['one', 'two', 'three']);
    const snapshot = await a.client.fetchCharacterSession('b');
    assert.equal(snapshot.scopeId, scope);
    assert.equal(snapshot.chat.length, 3);
    assert.equal(await a.client.fetchCharacterSession('b'), snapshot);
    a.client.invalidateCharacterSession(scope);
    assert.notEqual(await a.client.fetchCharacterSession('b'), snapshot);
    await a.adapter.setScopedStoredValue('chat', 'a', [{ role: 'user', content: 'x'.repeat(1024 * 1024) }]);
    const large = await a.client.fetchCharacterSession('a');
    assert.equal(large.chat[0].content.length, 1024 * 1024);
    assert.ok(await a.client.fetchCharacterSession('a') !== large, '大聊天不应留在切卡缓存');
    const page = await b.adapter.getChatMessagesPage(scope, { limit: 1, beforeSeq: 2 });
    assert.equal(page.data.length, 1);
    assert.equal(page.data[0].content, 'two');
    await b.adapter.getScopedStoredValue('chat', scope, { adopt: true });
    await b.adapter.getScopedStoredValue('branches', 'b', { adopt: true });
    const guarded = { guardChat: true };
    await b.adapter.setScopedStoredValue('classic_memories', scope, [], guarded);
    await b.adapter.setScopedStoredValue('branches', 'b', { activeBranchId: 'demo' }, guarded);
    await save(a, ['one', 'two', 'three', 'four']);
    await assert.rejects(b.adapter.setScopedStoredValue('classic_memories', scope, [], guarded), { status: 409 });
    await assert.rejects(b.adapter.setScopedStoredValue('branches', 'b', { activeBranchId: 'demo' }, guarded), { status: 409 });
    await b.adapter.getScopedStoredValue('chat', scope); // export should not rebase a stale edit
    await assert.rejects(save(b, ['outdated']), { status: 409 });
    assert.equal((await a.adapter.getScopedStoredValue('chat', scope)).length, 4);
    await b.client.deleteCharacter('b');
    await assert.rejects(save(a, ['late']), { status: 409 });
    assert.equal((await b.adapter.getScopedStoredValue('chat', scope)).length, 0);

    // Both tabs have the same chat revision. Neither an export nor a rejected
    // write may advance the version used by the stale tab.
    const left = device(), right = device();
    const adopt = async d => {
        const s = await d.client.fetchCharacterSession('conflict', { force: true });
        d.client.acceptChat(s.scopeId, s.revision, s);
        return s;
    };
    const put = (d, kind, data) => d.adapter.setScopedStoredValue(kind, 'conflict', data, guarded);
    await adopt(left);
    await adopt(right);
    for (const [kind, value, stale] of [
        ['classic_memories', [{ summary: 'new' }], [{ summary: 'stale' }]],
        ['branches', { activeBranchId: 'main', name: 'new' }, { activeBranchId: 'main', name: 'stale' }]
    ]) {
        await put(left, kind, value);
        await right.adapter.getScopedStoredValue(kind, 'conflict');
        await assert.rejects(put(right, kind, stale), { status: 409 });
        await assert.rejects(right.adapter.deleteScopedStoredValue(kind, 'conflict'), { status: 409 });
        const current = await left.adapter.getScopedStoredValue(kind, 'conflict');
        assert.equal(kind === 'branches' ? current.name : current[0].summary, 'new');
        await adopt(right);
        await left.adapter.deleteScopedStoredValue(kind, 'conflict');
        await put(left, kind, value);
        await assert.rejects(put(right, kind, stale), { status: 409 });
        await adopt(right);
        await Promise.all([put(right, kind, stale), put(right, kind, value)]);
    }

    // A stale memory version must not leave a half-deleted branch without chat.
    const child = 'atomic::branch::child';
    const remaining = { activeBranchId: 'main', branches: [{ id: 'main' }] };
    await left.adapter.setScopedStoredValue('branches', 'atomic', {
        activeBranchId: 'main', branches: [{ id: 'main' }, { id: 'child' }]
    });
    await left.adapter.setScopedStoredValue('chat', child, [{ role: 'user', content: 'keep' }]);
    await right.adapter.getScopedStoredValue('branches', 'atomic', { adopt: true });
    await right.adapter.getScopedStoredValue('classic_memories', child, { adopt: true });
    await left.adapter.setScopedStoredValue('classic_memories', child, [{ summary: 'keep' }]);
    const remove = () => right.adapter.setScopedStoredValue('branches', 'atomic', remaining, { removeBranchId: 'child' });
    await assert.rejects(remove(), { status: 409 });
    assert.equal((await left.adapter.getScopedStoredValue('chat', child))[0].content, 'keep');
    assert.equal((await left.adapter.getScopedStoredValue('branches', 'atomic')).branches.length, 2);
    assert.equal((await right.adapter.getScopedStoredValue('classic_memories', child, { adopt: true }))[0].summary, 'keep');
    await remove();
    for (const kind of ['chat', 'classic_memories']) assert.equal((await left.adapter.getScopedStoredValue(kind, child)).length, 0);
    assert.equal((await left.adapter.getScopedStoredValue('branches', 'atomic')).branches.length, 1);

    // A long branch is displayed tail-first. Changes between pages must never
    // produce a mixed history or leave a partial session in the client cache.
    const paged = device();
    const longChat = Array.from({ length: 1024 }, (_, i) => ({
        id: 'row-' + i, content: '历史'.repeat(450), role: 'assistant', vars: { turn: i }
    }));
    const pagedScope = 'pages::branch::alternate';
    await left.adapter.setScopedStoredValue('branches', 'pages', { activeBranchId: 'alternate' });
    await left.adapter.setScopedStoredValue('chat', pagedScope, longChat);
    const previewPages = [];
    const loaded = await paged.client.fetchCharacterSession('pages', {
        forDisplay: true, onPage: p => previewPages.push(p)
    });
    const tail = previewPages[0];
    assert.equal(tail.start, 964);
    assert.equal(tail.messages.length, 60);
    assert.deepEqual(structuredClone(tail.messages), longChat.slice(-60));
    assert.deepEqual(structuredClone(loaded.chat), longChat);
    console.log('Chat JSON bytes (full, first page)', ...[loaded.chat, tail.messages].map(x => Buffer.byteLength(JSON.stringify(x))));
    await assert.rejects(paged.client.fetchCharacterSession('pages', {
        forDisplay: true, force: true, onPage: () => {
            app.dataRepo.saveMemories(user.id, pagedScope, [{ summary: 'new' }], 0);
        }
    }), /分页期间已变化/);
    assert.equal((await paged.client.fetchCharacterSession('pages', { forDisplay: true })).memories[0].summary, 'new');

    // One edited memory must produce one SQL write and a small HTTP request.
    const mem = device(), memScope = 'memory-test';
    const memoryList = Array.from({ length: 1000 }, (_, i) => ({
        id: 'memory-' + i, summary: 'source-'.repeat(150), turn: i + 1, enabled: true,
        embeddingQ: 'abc', embeddingScale: 0.75, sourceMemories: [{ id: i }]
    }));
    const saveMemory = () => mem.adapter.setScopedStoredValue('classic_memories', memScope, memoryList, guarded);
    await saveMemory();
    const memSession = await mem.client.fetchCharacterSession(memScope);
    mem.client.acceptChat(memScope, memSession.revision, memSession);
    const unchanged = () => app.db.prepare('SELECT id, updated_at FROM memories WHERE user_id=? AND character_uuid=? AND turn=2').get(user.id, memScope);
    const original = unchanged();
    memoryList[750].sourceMemories[0].id = 'edited';
    const edited = await saveMemory();
    assert.equal(edited.written, 1);
    assert.deepEqual(unchanged(), original);
    assert.equal(mem.memoryRequests[1].method, 'PATCH');
    assert.ok(mem.memoryRequests[1].bytes < 2000);
    console.log('Memory JSON bytes (full, one edit)', mem.memoryRequests.map(x => x.bytes));
    memoryList.splice(10, 0, { id: 'extra', turn: 11, summary: 'same turn', enabled: false });
    await saveMemory();
    memoryList.splice(333, 3);
    memoryList[5].enabled = false;
    await saveMemory();
    const checkMemory = async () => assert.deepEqual(structuredClone(await mem.adapter.getScopedStoredValue('classic_memories', memScope)), memoryList);
    await checkMemory();
    const rev = app.dataRepo.revisionOf(user.id, 'classic_memories', memScope);
    const delta = { changes: [{ start: 2, remove: 1, items: [] }], baseLength: memoryList.length };
    const applyDelta = body => app.dataRepo.saveMemories(user.id, memScope, body, rev, { incremental: true });
    assert.throws(() => applyDelta({ ...delta, baseLength: 5 }), { statusCode: 409 });
    assert.throws(() => applyDelta({ ...delta, changes: [...delta.changes, ...delta.changes] }), { statusCode: 400 });
    assert.throws(() => applyDelta({ ...delta, expectedChatRevision: 42 }), { statusCode: 409 });
    assert.equal(app.dataRepo.revisionOf(user.id, 'classic_memories', memScope), rev);
    await checkMemory();

    // Drive the real client through the development proxy, including edits that
    // share a save with an insertion or a deletion in the middle of a branch.
    const writer = device(), reader = device(), viewer = device();
    const branch = 'a::branch::long';
    const history = Array.from({ length: 512 }, (_, i) => ({
        id: 'msg-' + i, role: 'user', content: 'x'.repeat(2048), vars: { count: i }
    }));
    const persist = () => writer.adapter.setScopedStoredValue('chat', branch, history);
    const read = async () => structuredClone(await reader.adapter.getScopedStoredValue('chat', branch));
    const initial = await persist();
    await writer.adapter.setScopedStoredValue('branches', 'a', { activeBranchId: 'long' });
    const largeSummary = '记忆'.repeat(25000);
    await writer.adapter.setScopedStoredValue('classic_memories', branch, [{ summary: largeSummary, turn: 1 }]);
    const remoteRead = async () => {
        const session = await viewer.client.fetchCharacterSession('a', { force: true, forDisplay: true, incremental: true });
        assert.equal(session.scopeId, branch);
        assert.deepEqual(structuredClone(session.chat), history);
        assert.equal(session.memories[0].summary, largeSummary);
        viewer.client.acceptChat(branch, session.revision, session);
        if (session.chat[0]) session.chat[0].vars.count = -99; // must not mutate the checkpoint
    };
    await remoteRead();
    await remoteRead();
    const stale = await reader.adapter.getScopedStoredValue('chat', branch, { adopt: true });
    history[42].skipReveal = true;
    history[42].shouldAnimate = false;
    await persist();
    assert.equal(writer.requests.length, 1, 'unchanged chat must not send a request');
    delete history[42].skipReveal;
    delete history[42].shouldAnimate;
    history.push({ id: 'end', role: 'assistant', content: 'y'.repeat(2048) });
    const appended = await persist();
    await remoteRead();
    assert.equal(appended.revision, initial.revision + 1);
    stale[1].content = 'stale edit';
    await assert.rejects(reader.adapter.setScopedStoredValue('chat', branch, stale), { status: 409 });
    assert.deepEqual(reader.requests.map(r => r.method), ['PATCH'], 'never retry a conflict as PUT');

    history[2].vars.count = -1;
    history.splice(22, 0, { id: 'middle', role: 'assistant', content: '插入' });
    history[502].content = '改写';
    await persist();
    assert.deepEqual(await read(), history);
    await remoteRead();
    history.splice(7, 4);
    const deleted = await persist();
    assert.deepEqual(await read(), history);
    await remoteRead();
    assert.equal(viewer.sessionBytes.length, 4);
    assert.ok(viewer.sessionBytes.every(size => size < 5000));
    console.log('Session JSON bytes (unchanged, append, mixed, delete)', viewer.sessionBytes);
    assert.ok(writer.requests.slice(1).every(r => r.method === 'PATCH' && r.bytes < 5000));
    assert.ok(writer.requests.at(-1).bytes < 256);
    console.log('Chat JSON bytes (initial, append, mixed, delete)', writer.requests.map(r => r.bytes));

    const patch = changes => fetch(base + '/api/v1/scoped/chat/' + encodeURIComponent(branch), {
        method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
            'If-Match': String(deleted.revision) }, body: JSON.stringify({ baseLength: history.length, changes })
    });
    assert.equal((await patch([{ start: 1, remove: 2, items: [] }, { start: 2, remove: 1, items: [history[0]] }])).status, 400);
    assert.equal((await patch([{ start: history.length, remove: 1, items: [] }])).status, 400);
    assert.deepEqual(await read(), history);
    history.length = 0;
    assert.equal((await persist()).count, 0);
    assert.deepEqual(await read(), []);
    history.push({ id: 'new', role: 'user', content: 'after reset', vars: { count: 1 } });
    await persist();
    await remoteRead(); // two missed revisions require a full snapshot
    const refresh = () => viewer.client.fetchCharacterSession('a', { incremental: true, reuseDisplayed: true });
    const same = await refresh();
    assert.ok(same.keepChat && same.keepMemories && !same.chat && !same.memories);
    viewer.client.acceptChat(branch, same.revision, same);
    await writer.adapter.deleteScopedStoredValue('classic_memories', branch);
    const cleared = await refresh();
    assert.ok(cleared.keepChat && !cleared.keepMemories);
    assert.equal(cleared.memories.length, 0);
    await writer.adapter.setScopedStoredValue('branches', 'a', { activeBranchId: 'main' });
    const main = await viewer.client.fetchCharacterSession('a', { incremental: true });
    assert.equal(main.scopeId, 'a');
    assert.equal(main.chat[0].content.length, 1024 * 1024);
    assert.equal((await writer.adapter.getScopedStoredValue('chat', 'a'))[0].content.length, 1024 * 1024);

    const key = 'global_worldinfo';
    await Promise.all([a, b].map(d => d.adapter.getStoredValue(key)));
    const edit = (d, text) => d.adapter.setStoredValue(key, [{ text }]);
    await Promise.all([edit(a, 'first'), edit(a, 'second'), edit(a, 'second')]);
    const latest = await b.client.readCollection(key);
    assert.equal(latest.revision, 2);
    assert.equal(latest.data[0].text, 'second');
    // Fetching an update without applying it must not authorize overwriting it.
    await assert.rejects(edit(b, 'stale'), { status: 409 });
    await assert.rejects(b.adapter.deleteStoredValue(key), { status: 409 });
    const refreshed = Promise.withResolvers();
    const sync = b.window.createRemoteSync({
        client: b.client, activeId: () => null, busy: () => false, version: () => 0,
        warn: refreshed.reject, apply: ({ collections }) => {
            for (const [name, value] of collections) b.client.acceptCollection(name, value);
            refreshed.resolve(collections);
        }
    });
    sync({ entity: 'collection', key });
    sync({ entity: 'collection', key });
    sync({ entity: 'collection', key: 'global_regex' });
    const deadline = setTimeout(() => refreshed.reject(new Error('collection timeout')), 3000);
    const changes = await refreshed.promise.finally(() => clearTimeout(deadline));
    assert.equal(changes.length, 2);
    assert.equal((await edit(b, 'merged')).revision, 3);
    await assert.rejects(edit(a, 'late'), { status: 409 });

    // Compare the actual PUT payloads for editing one card in the same large library.
    const library = await a.adapter.getStoredValue('characters');
    while (library.length < 1000) {
        const id = String(library.length);
        library.push({ uuid: 'card-' + id, name: 'Character ' + id, description: 'x'.repeat(300) });
    }
    await a.adapter.setStoredValue('characters', library);
    library[0].rating = 5;
    const small = await a.adapter.setStoredValue('characters', library);
    assert.equal(small.count, 1);
    const legacy = await fetch(base + '/api/v1/characters?mode=summary', {
        method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
            'If-Match': String(small.revision) },
        body: JSON.stringify({ characters: [{ ...library[0], rating: 6 }], order: library.map(c => c.uuid) })
    });
    assert.equal(legacy.status, 200);
    const full = await legacy.json();
    assert.equal(full.characters.length, 1000);
    const bytes = value => Buffer.byteLength(JSON.stringify(value));
    assert.ok(bytes(small) < 128);
    console.log('1000 cards, one edit, JSON bytes: legacy', bytes(full), 'minimal', bytes(small));

    let busy = true, epoch = 0, attempts = 0;
    const applied = Promise.withResolvers();
    const handle = a.window.createRemoteSync({
        busy: () => busy, version: () => epoch, warn: applied.reject,
        refresh: async (batch, valid) => {
            if (++attempts === 1) epoch++; // local write raced first fetch
            if (!valid()) return false;
            applied.resolve(batch);
            return true;
        }
    });
    a.client.connectEvents(handle);
    a.listeners.ready();
    a.listeners.sync({ data: JSON.stringify({ entity: 'chat', scopeId: 'a' }) });
    a.listeners.ready();
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(attempts, 0);
    busy = false;
    const timeout = setTimeout(() => applied.reject(new Error('sync timeout')), 3000);
    const keys = await applied.promise.finally(() => clearTimeout(timeout));
    assert.equal(attempts, 2);
    for (const key of ['chat', 'settings', 'characters', 'branches']) assert.ok(keys.has(key));
    for (const name of ['global_worldinfo', 'global_regex', 'global_ui_templates', 'active_tools']) {
        assert.ok(keys.has('collection:' + name));
    }
    console.log('Passed: two clients, dev proxy, branch paging, stale writes, delete, reconnect and deferred refresh');
} finally {
    await new Promise(resolve => proxy.close(resolve));
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
}
