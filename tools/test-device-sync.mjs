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
        const window = {};
        const context = vm.createContext({
            window, setTimeout, clearTimeout, URLSearchParams, AbortController,
            EventSource: class {
                addEventListener(key, fn) { listeners[key] = fn; }
                close() {}
            },
            fetch(url, opts) {
                opts.headers.Authorization = 'Bearer ' + token;
                return fetch(base + url, opts);
            }
        });
        scripts.forEach(src => vm.runInContext(src, context));
        const client = window.RPHubServer;
        return { client, adapter: client.createServerStorageAdapter(undefined, {
            owner: user.id, onImageCacheCount: count => { window.imageCount = count; }
        }), listeners, window };
    };
    const a = device(), b = device();
    assert.notEqual(a.client.clientId, b.client.clientId);
    await Promise.all([a, b].map(d => d.adapter.getStoredValue('settings')));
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
    await a.adapter.setStoredValue('characters', [{ uuid: 'a', name: 'Alice', description: 'full' }]);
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
    console.log('Passed: two clients, dev proxy, branch paging, stale writes, delete, reconnect and deferred refresh');
} finally {
    await new Promise(resolve => proxy.close(resolve));
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
}
