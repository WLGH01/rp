// node tools/test-image-archive.mjs — 本地模拟上传和计时器，不请求任何生图服务。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { createServerAuthAdminController } from '../assets/js/modules/server-auth-admin.js';

const source = file => readFileSync(new URL('../assets/js/' + file, import.meta.url), 'utf8');
const app = source('app.js');
function between(start, end) {
    const i = app.indexOf(start);
    const j = app.indexOf(end, i);
    assert.ok(i >= 0 && j > i, start);
    return app.slice(i, j);
}

let now = 100, timer;
const context = vm.createContext({
    window: { location: { href: 'http://localhost/' } }, URL, URLSearchParams, console,
    TextDecoder, TextEncoder, atob, btoa, generateUUID: randomUUID,
    ref: value => ({ value }), Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { timer = { fn, delay }; return timer; },
    clearTimeout(id) { if (id === timer) timer = null; }
});
const tick = async delay => {
    assert.equal(timer?.delay, delay);
    const { fn } = timer;
    timer = null;
    now += delay;
    await fn();
};
for (const file of ['built-in-content.js', 'core-utils.js', 'image-archive-queue.js']) {
    vm.runInContext(source(file), context);
}
const stores = new Map();
const open = async owner => {
    if (!stores.has(owner)) stores.set(owner, new Map());
    const rows = stores.get(owner);
    return {
        list: () => [...rows.values()].map(row => structuredClone(row.job)),
        read: job => rows.get(job.key)?.data,
        put(job, data) { rows.set(job.key, { job: structuredClone(job), data }); },
        finish(job, remove) {
            if (rows.get(job.key)?.job.id !== job.id) return;
            if (remove) rows.delete(job.key);
            else rows.get(job.key).job = structuredClone(job);
        },
        close() {}
    };
};
const create = context.window.RPHubImageArchiveQueue.create;
context.window.RPHubImageArchiveQueue.create = options => create({ ...options, open });
const imageUtils = context.window.RPHubImageUtils;
const settings = { imageProvider: 'stable-diffusion', sdModel: 'sd-A', imageGenKey: 'test', imageModel: 'nai-B' };
const serverAuth = { user: { id: 'A' }, enabled: true };
const currentCharacter = { value: { name: 'Alice' } };
const png = 'data:image/png;base64,AAAA';
const uploads = [], warnings = [], index = new Map();
let response = { ok: true, url: '/api/v1/files/example' }, failIndex = false, revision = 0;
Object.assign(context, {
    settings, imageUtils, serverAuth, currentCharacter, imageCacheEntryCount: { value: 0 },
    serverClient: {
        lookupImageCache() {},
        async reserveImageVersion(owner) {
            assert.equal(owner, serverAuth.user.id);
            return { imageVersion: ++revision };
        },
        async upsertImageCacheEntry(key, entry, owner) {
            assert.equal(owner, serverAuth.user.id);
            if (failIndex) throw new Error('network error');
            index.set(key, entry);
            return { ok: true, count: index.size };
        },
        async archiveImage(row) { uploads.push(row); return response; }
    },
    isNaiProvider: { get value() { return settings.imageProvider === 'novelai'; } },
    isNaiOfficialProvider: { value: false }, isComfyProvider: { value: false }, isLangbaiProvider: { value: false },
    isSdProvider: { value: true }, showToast: message => warnings.push(message),
    renderGeneratedImageJob() {}, generateWithSd: async () => ({ imageUrl: png, width: 640, height: 960 })
});
const api = vm.runInContext([
    between('const generatedImageTasks =', 'const liveImageTagKeys ='),
    between('const resolveGeneratedImageUrl =', 'const renderGeneratedImageJob ='),
    between('let imageArchiveQueue =', 'const legacyImageUpgradesQueued ='),
    between('const pendingImageTasksByTag =', 'const ensureGeneratedImageProgressUi ='),
    `({ startImageArchiveQueue, startGeneratedImageTask, generatedImageTasks, pendingImageTasksByTag, lookupServerImageCacheEntry,
        completedImageJobsByTag, setLocalImageCacheEntry, trimImageIndex, imageArchiveStatus,
        get queue() { return imageArchiveQueue; } })`
].join('\n'), context);
const restart = async () => { api.startImageArchiveQueue(); await api.queue.ready; };
const settle = async task => {
    const result = await task.promise;
    await new Promise(r => setImmediate(r));
    assert.equal(result.status, 'done', result.error);
    assert.equal(task.cards.size, 0);
    assert.equal(api.generatedImageTasks.size, 0);
    assert.equal(api.pendingImageTasksByTag.size, 0);
};
const start = (tag, fresh = false) => api.startGeneratedImageTask('http://localhost/image?tag=' + tag, fresh);
await restart();
let finishSd;
context.generateWithSd = () => new Promise(resolve => { finishSd = resolve; });
const first = start('first');
const initialFingerprint = first.snapshot.fingerprint;
assert.equal(start('first'), first);
first.cards.add({});
await new Promise(resolve => setImmediate(resolve));
currentCharacter.value.name = 'Bob';
settings.imageProvider = 'novelai';
finishSd({ imageUrl: png, width: 640, height: 960 });
context.generateWithSd = async () => ({ imageUrl: png, width: 640, height: 960 });
await settle(first);
assert.equal((await api.queue.lookup('first')).imageUrl, png);
await tick(0);
assert.equal(uploads[0].character, 'Alice');
assert.equal(uploads[0].model, 'sd-A');
assert.equal(uploads[0].size, '640x960');
assert.equal(uploads[0].prompt, 'first');
assert.equal(index.get('first').imageFingerprint, initialFingerprint);
assert.equal(index.get('first').imageUrl, undefined);
assert.equal(index.get('first').imageVersion, 1);
settings.imageProvider = 'stable-diffusion';
for (let i = 1; i <= 500; i++) {
    await settle(start('test-' + i, i % 2 === 0));
    await tick(0);
}
assert.equal(stores.get('A').size, 0);
const cache = api.completedImageJobsByTag;
assert.equal(cache.size, 501);
assert.ok([...cache.values()].every(e => e.resolvedUrl && !e.imageUrl));
for (let i = 0; i < 20001; i++) api.setLocalImageCacheEntry(String(i), index.get('first'));
assert.equal(cache.size, 20000);
assert.ok(!cache.has('0'));
settings.imageCacheMaxEntries = 500;
api.trimImageIndex(cache);
assert.equal(cache.size, 500);
context.generateWithSd = async () => { throw new Error('mock failure'); };
assert.equal((await start('failure').promise).status, 'failed');
assert.equal(api.generatedImageTasks.size + api.pendingImageTasksByTag.size, 0);
console.log('✓ 500 次生图、失败清理、参数快照、热缓存上限');

context.generateWithSd = async () => ({ imageUrl: png });
api.setLocalImageCacheEntry('clock', { status: 'done', generatedAt: now + 60000, imageVersion: 1, resolvedUrl: '/old' });
await settle(start('clock', true));
await tick(0);
assert.equal(cache.get('clock').resolvedUrl, response.url);
assert.ok(index.get('clock').imageVersion > 1);
console.log('✓ 客户端时钟慢一分钟仍按服务端版本归档新图');
response = { ok: false, status: 413, error: '超出配额' };
await settle(start('quota'));
await tick(0);
assert.equal(api.imageArchiveStatus.value.failed, 1);
assert.ok(!timer);
serverAuth.user.id = 'B';
await restart();
assert.equal(await api.queue.lookup('quota'), null);
serverAuth.user.id = 'A';
await restart();
assert.equal((await api.queue.lookup('quota')).imageUrl, png);
assert.ok(!timer);
response = { ok: true, url: '/api/v1/files/retried' };
api.queue.retry();
failIndex = true;
await tick(0);
assert.equal(stores.get('A').size, 1);
await tick(10000);
await tick(30000);
await tick(120000);
assert.equal(api.imageArchiveStatus.value.failed, 1);
assert.ok(!timer);
failIndex = false;
api.queue.retry();
await tick(0);
assert.equal(stores.get('A').size, 0);
assert.equal(index.get('quota').resolvedUrl, response.url);
assert.ok(warnings.some(message => message.includes('超出配额')));
console.log('✓ 配额暂停、账号隔离、本地恢复、索引写入失败与分段重试');

const batches = [];
context.serverClient.lookupImageCache = async (keys, owner) => {
    assert.equal(owner, serverAuth.user.id);
    batches.push(keys.length);
    return { entries: Object.fromEntries(keys.map(key => [key, { status: 'done', resolvedUrl: '/img/' + key }])) };
};
const lookups = Array.from({ length: 401 }, (_, i) => api.lookupServerImageCacheEntry('history-' + i));
await tick(16);
assert.deepEqual(batches, [200, 200, 1]);
assert.equal((await Promise.all(lookups))[400].resolvedUrl, '/img/history-400');
console.log('✓ 401 条历史记录分批加载');

const lookup = context.serverClient.lookupImageCache;
batches.length = 0;
context.serverClient.lookupImageCache = async (keys, owner) => {
    if (keys[0] === 'chunk-200') {
        batches.push(keys.length);
        throw new Error('simulated batch failure');
    }
    return lookup(keys, owner);
};
const mixed = Promise.all(Array.from({ length: 401 }, (_, i) => api.lookupServerImageCacheEntry('chunk-' + i)));
await tick(16);
assert.deepEqual(batches, [200, 200, 1]);
assert.equal((await mixed).filter(Boolean).length, 201);
assert.equal((await mixed)[200], undefined);
context.serverClient.lookupImageCache = lookup;
const recovered = api.lookupServerImageCacheEntry('chunk-200');
await tick(16);
assert.equal((await recovered).resolvedUrl, '/img/chunk-200');
console.log('✓ 中间批次失败不影响首尾，失败项可以立即重查');

context.serverClient.lookupImageCache = async () => ({ entries: {} });
const misses = Promise.all(['missing', 'peer'].map(api.lookupServerImageCacheEntry));
await tick(16);
assert.deepEqual(await misses, [null, null]);
assert.equal(await api.lookupServerImageCacheEntry('missing'), null);
context.serverClient.lookupImageCache = lookup;
const card = {
    isConnected: true, dataset: { imageJobState: 'uncached', imageRequest: '/image?tag=Peer' },
    classList: { remove() {} }, querySelector() { return null; }
};
let rendered;
context.chatContainer = { value: { querySelectorAll: () => [card] } };
context.loadGeneratedImageCard = (node, url, opts) => { rendered = opts.serverHit.resolvedUrl; };
const refresh = vm.runInContext(between('const refreshRemoteImageIndex =', 'watch(chatContainer,') + 'refreshRemoteImageIndex', context);
const peer = refresh({ key: 'peer' });
await tick(16);
await peer;
assert.equal(rendered, '/img/peer');
now += 15001;
const later = api.lookupServerImageCacheEntry('missing');
await tick(16);
assert.equal((await later).resolvedUrl, '/img/missing');
console.log('✓ 其他设备归档后恢复占位图，漏掉通知时未命中记录也会过期');

card.dataset.imageJobState = 'done';
api.setLocalImageCacheEntry('peer', { status: 'done', resolvedUrl: '/stale', generatedAt: 10 });
api.setLocalImageCacheEntry('downloading', { status: 'done', resolvedUrl: '/temporary' }, true);
const stale = api.lookupServerImageCacheEntry('race');
let finishOld;
context.serverClient.lookupImageCache = () => new Promise(resolve => { finishOld = resolve; });
const oldRequest = tick(16);
const reconnect = refresh({ entity: 'reconnect' });
assert.equal(cache.has('missing'), false);
assert.equal(cache.get('downloading').resolvedUrl, '/temporary');
assert.equal(cache.has('peer'), false);
finishOld({ entries: { race: { status: 'done', resolvedUrl: '/stale' } } });
await oldRequest;
context.serverClient.lookupImageCache = lookup;
await tick(16);
await reconnect;
assert.equal((await stale).resolvedUrl, '/img/race');
assert.equal(rendered, '/img/peer');
assert.equal(cache.get('peer').resolvedUrl, '/img/peer');
assert.equal(cache.has('missing'), false);
console.log('✓ 重连仅刷新可见图片，旧响应不能回写，未归档原图不会丢失');

settings.imageCacheMaxEntries = 100;
const visible = Array.from({ length: 150 }, (_, i) => ({
    ...card, dataset: { imageRequest: '/image?tag=visible-' + i, imageJobState: 'done' }
}));
context.chatContainer.value.querySelectorAll = () => visible;
context.loadGeneratedImageCard = (node, url, opts) => { node.src = opts.serverHit.resolvedUrl; };
const syncVisible = refresh({ entity: 'reconnect' });
await tick(16);
await syncVisible;
assert.equal(cache.size, 100);
assert.ok(visible.every((node, i) => node.src === '/img/visible-' + i));
console.log('✓ 热缓存 100 条时，重连返回的 150 张图片全部回显');

// 直接走实际卡片加载和点击处理逻辑，验证查询失败与明确缺图的区别。
const ui = vm.runInContext(`(() => {
    ${between('const renderUncachedImageCard =', 'const hydrateGeneratedImages =')}
    ${between('const handleGeneratedImageReroll =', 'const updateImageGenRegexState =')}
    return { loadGeneratedImageCard, handleGeneratedImageReroll };
})()`, context);
let generated = 0;
Object.assign(context, {
    liveImageTagKeys: new Set(['live']), attemptedImageTagKeys: new Set(),
    markGeneratedImageOutdated() {}, applyGeneratedImageCardAspect() {}, ensureGeneratedImageProgressUi() {},
    document: { createElement: () => ({}) }, performance,
    generateWithSd: async () => { generated++; return { imageUrl: png }; }
});
let overlay;
const liveCard = {
    isConnected: true, dataset: { imageRequest: '/image?tag=live' },
    classList: { add() {}, remove() {} },
    querySelector: name => name === '.generated-image-uncached' ? overlay : null,
    appendChild(node) { overlay = node; node.remove = () => { overlay = null; }; }
};
const loadAndTick = async promise => {
    await new Promise(resolve => setImmediate(resolve));
    await tick(16);
    return promise;
};
context.serverClient.lookupImageCache = async () => { throw new Error('simulated timeout'); };
const failed = await loadAndTick(ui.loadGeneratedImageCard(liveCard));
assert.equal(failed.status, 'lookup-failed');
assert.match(overlay.innerHTML, /重新查询/);
assert.equal(generated, 0);
context.serverClient.lookupImageCache = async () => ({ entries: {} });
await loadAndTick(ui.handleGeneratedImageReroll({
    target: { closest: () => ({ closest: () => liveCard }) }, preventDefault() {}, stopPropagation() {}
}));
assert.match(overlay.innerHTML, /生成这张图/);
assert.equal(generated, 0);
assert.equal(context.attemptedImageTagKeys.size, 0);
const rebuilt = { ...liveCard, dataset: { imageRequest: liveCard.dataset.imageRequest } };
assert.equal((await ui.loadGeneratedImageCard(rebuilt)).status, 'uncached');
assert.equal(generated, 0);
assert.equal((await ui.loadGeneratedImageCard(rebuilt, rebuilt.dataset.imageRequest, { fresh: true })).status, 'done');
assert.equal(generated, 1);
await new Promise(resolve => setImmediate(resolve));
await tick(0);
context.serverClient.lookupImageCache = lookup;
console.log('✓ 查询超时、手动重查和重绘不消耗额度，明确点击生成仅发起一次请求');

context.serverClient.upsertImageCacheEntry = async () => ({
    ok: true, superseded: true, entry: { status: 'done', generatedAt: now + 100, resolvedUrl: '/new.png' }
});
await settle(start('old'));
await tick(0);
assert.equal(cache.get('old').resolvedUrl, '/new.png');
assert.equal(await api.queue.lookup('old'), null);
console.log('✓ 延迟重试采用服务端已有的新版并清理旧队列');

let reloads = 0;
const prevWindow = globalThis.window;
globalThis.window = { location: { reload: () => { reloads++; } } };
try {
    let bootstrapped = true;
    const authController = createServerAuthAdminController({
        Vue: { reactive: x => x, computed: fn => ({ get value() { return fn(); } }) },
        serverClient: {
            fetchMe: async () => { throw Object.assign(new Error('expired'), { status: 401 }); },
            disconnectEvents: () => {},
            login: async () => ({ user: { id: 'B' } }),
            register: async () => ({ user: { id: 'B' } }),
            getSecretStatus: () => null
        },
        settings: { apiProviderId: '', apiKey: '', apiProviderKeys: {} },
        selectedApiProvider: { value: { id: '' } },
        providerModelCache: {},
        enableServerStorage: () => {},
        showToast: () => {},
        isBootstrapped: () => bootstrapped,
        activateServerSessionAndLoad: async () => {},
        onAccountMismatch: () => { reloads++; },
        onSessionExpired: () => {
            vm.runInContext('imageArchiveQueue?.close(); imageArchiveQueue = null; completedImageJobsByTag.clear(); missingServerImageTagKeys.clear();', context);
        }
    });
    authController.serverAuth.enabled = true;
    authController.serverAuth.user = { id: 'A' };
    await authController.refreshServerAccountInfo();
    assert.equal(authController.serverAuth.showAuthGate, true);
    assert.equal(api.queue, null);
    assert.equal(cache.size, 0);
    authController.serverAuth.form = { username: 'B', password: 'example', rememberMe: false };
    await authController.submitServerAuth();
    assert.equal(reloads, 1);
    assert.equal(authController.serverAuth.user, null);
    console.log('✓ 登录失效关闭旧队列并清空热缓存，切换账号重新加载工作区');
} finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
}

let state;
const queue = create({
    owner: 'A', isCurrent: () => true, changed: next => { state = next; }, warn: () => {},
    open: async () => { throw new Error('disabled'); },
    upload: async () => ({ ok: true, url: '/saved' }), commit: async () => {}
});
await queue.enqueue({ id: 'temp', key: 'no-storage', entry: { status: 'done' } }, png);
assert.equal(state.volatile, 1);
assert.equal((await queue.lookup('no-storage')).imageUrl, png);
await tick(0);
assert.equal(state.total, 0);
console.log('✓ 浏览器禁止存储时提示并保留本页上传能力');

// 两个独立队列共享同一对对象仓库。模拟 IDB 请求时序，实际执行 openStore 内的读写和版本判断。
const tables = { jobs: new Map(), images: new Map() };
function transaction(names, mode) {
    assert.deepEqual([...names], ['jobs', 'images']);
    const tx = {
        objectStore(name) {
            const rows = tables[name];
            return {
                getAll: () => ({ result: structuredClone([...rows.values()]) }),
                get(key) {
                    const req = { result: structuredClone(rows.get(key)) };
                    queueMicrotask(() => req.onsuccess?.());
                    return req;
                },
                put(row, key) {
                    assert.equal(mode, 'readwrite');
                    rows.set(key ?? row.key, structuredClone(row));
                },
                delete(key) { rows.delete(key); }
            };
        }
    };
    setImmediate(() => tx.oncomplete());
    return tx;
}
context.indexedDB = {
    open() {
        const req = { result: { transaction, close() {} } };
        setImmediate(() => req.onsuccess());
        return req;
    }
};
const newTab = (upload = async () => ({ ok: true, url: '/saved' })) => create({
    owner: 'shared', isCurrent: () => true, changed() {}, warn: assert.fail,
    upload, commit() {}
});
const tab1 = newTab(), tab2 = newTab();
await Promise.all([tab1.ready, tab2.ready]);
const version = generatedAt => ({ key: 'shared-tag', id: String(generatedAt), entry: { status: 'done', generatedAt } });
await tab2.enqueue(version(200), 'new');
await tab1.enqueue(version(100), 'old');
assert.equal(tables.jobs.get('shared-tag').entry.generatedAt, 200);
assert.equal(tables.images.get('shared-tag').data, 'new');
assert.equal((await tab2.lookup('shared-tag')).imageUrl, 'new');
assert.equal((await tab1.lookup('shared-tag')).imageUrl, 'new');
tab1.close();
tab2.close();
const reopened = newTab();
assert.equal((await reopened.lookup('shared-tag')).imageUrl, 'new');
await reopened.enqueue(version(300), 'latest');
assert.equal((await reopened.lookup('shared-tag')).imageUrl, 'latest');
await tick(0);
assert.equal(tables.jobs.size + tables.images.size, 0);
reopened.close();
console.log('✓ 多标签页旧任务晚到不能覆盖新原图，刷新后仍可恢复并更新');

let releaseUpload, transferCount = 0;
const sender = newTab(async () => {
    transferCount++;
    return new Promise(resolve => { releaseUpload = resolve; });
});
await sender.enqueue({ ...version(99999), entry: { generatedAt: 99999, imageVersion: 4 } }, 'old');
await sender.enqueue({ ...version(1), entry: { generatedAt: 1, imageVersion: 5 } }, 'new');
const sending = tick(0);
while (!releaseUpload) await new Promise(resolve => setImmediate(resolve));
const standby = newTab(async (_, data) => {
    assert.equal(data, 'new');
    transferCount++;
    return { ok: true, url: '/saved' };
});
await standby.ready;
await tick(0);
assert.equal(transferCount, 1);
sender.close();
releaseUpload({ ok: false });
await sending;
now += 90000;
await tick(5000);
assert.equal(transferCount, 2);
assert.equal(tables.jobs.size + tables.images.size, 0);
standby.close();
console.log('✓ 多页面只上传一次，原页面关闭后超时接手，版本优先于设备时间');
