// node tools/test-nai-download.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let now = 0, requests = 0, archives = 0, tick;
const storage = new Map();
const window = {
    addEventListener() {}, removeEventListener() {},
    RPHubCardUtils: {
        async blobToDataUrl(blob) {
            now += 500; // 转码时间不能计入下载
            return 'data:image/png;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
        }
    }
};
const context = {
    window, Blob, URL, performance: { now: () => now },
    Vue: { ref: value => ({ value }), watch: (_, fn) => fn(), onBeforeUnmount() {} },
    setInterval: fn => { tick = fn; },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    Image: class { set src(value) { this.onload(); } },
    fetch: async () => { requests++; now += 120; return response; }
};
vm.runInNewContext(readFileSync(new URL('../assets/js/nai-download.js', import.meta.url), 'utf8'), context);
const { show, useHistory } = window.RPHubNaiDownloads;
const { rows, record } = useHistory(() => 'test');
const url = 'https://example.invalid/content?token=private';
const image = () => ({ isConnected: true, dataset: { src: url } });
const first = image(), second = image(), replaced = image();
const wait = () => new Promise(resolve => setImmediate(resolve));
const stream = new TransformStream();
const writer = stream.writable.getWriter();
let response = new Response(stream.readable);
const options = { entry: {}, generationMs: 2300, record, archive(data) { archives++; assert.equal(first.src, data); } };
assert.equal(show(first, url, null), false);
// 切换模型时原卡片已经销毁，任务仍应下载一次，重建的卡片直接接入。
show(null, url, options);
assert.equal(show(first, url, null), true);
show(second, url, options);
show(replaced, url, null);
replaced.dataset.src = 'new';
await wait();
now += 500;
await writer.write(new Uint8Array(32768));
await wait();
assert.match(first.src, /^blob:/);
assert.equal(replaced.src, undefined);
now += 300;
await writer.write(Uint8Array.of(1, 2, 3));
await writer.close();
await wait();
assert.equal(requests, 1);
assert.equal(archives, 1);
assert.equal(first.src, second.src);
assert.equal(window.RPHubNaiDownloads.recentImage(options.entry), first.src);
assert.equal(window.RPHubNaiDownloads.recentImage({}), undefined);
assert.equal(Buffer.from(first.src.split(',')[1], 'base64').length, 32771);
assert.equal(rows.value.length, 1);
assert.equal(rows.value[0].generationMs, 2300);
assert.equal(rows.value[0].waitMs, 120);
assert.equal(rows.value[0].downloadMs, 920);
assert.equal(rows.value[0].ok, true);
assert.ok(!JSON.stringify(rows.value).includes('private'));
response = new Response(null, { status: 500 });
let failed = false;
show({ ...image(), onerror: () => { failed = true; } }, url, options);
await wait();
assert.ok(failed);
assert.equal(archives, 1);
assert.equal(rows.value[0].ok, false);
for (let i = 0; i < 205; i++) record({ at: Date.now() });
assert.equal(rows.value.length, 200);
const key = [...storage.keys()][0];
storage.set(key, JSON.stringify([{ at: 1 }, { at: Date.now() }]));
tick();
assert.equal(rows.value.length, 1);
assert.equal(JSON.parse(storage.get(key)).length, 1);
console.log('Nai2API 共享下载、预览、计时、失败处理和定期清理测试通过');

for (const provider of ['NovelAI', 'Langbai']) {
    record({ at: Date.now(), provider, generationMs: 1250, downloadMs: 150, bytes: 123, ok: true });
}
const reloaded = useHistory(() => 'test').rows.value;
assert.equal(reloaded[0].provider, 'Langbai');
assert.equal(reloaded[1].provider, 'NovelAI');
assert.equal(reloaded[1].downloadMs, 150);
assert.equal(reloaded[0].generationMs, 1250);
