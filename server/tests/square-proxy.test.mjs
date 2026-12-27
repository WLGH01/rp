import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createSquareProxyHandler, rewriteSquareHtml, rewriteSquareHub } from '../routes/square-proxy.js';
import { signJwt } from '../security/crypto.js';

const origin = 'http://192.168.1.20:18080';
const prefix = '/api/v1/square-proxy';

function createFrame() {
    const window = { location: { origin }, fetch: (url, init) => ({ url, init }) };
    const html = rewriteSquareHtml('<head></head>');
    const shim = html.match(/<script data-rphub-square-shim="1">([\s\S]*?)<\/script>/)[1];
    vm.runInNewContext(shim, { window, URL });
    return window;
}

test('新版广场的 URL 对象、账号查询和登录请求保留参数与认证信息', () => {
    const frame = createFrame();
    const cards = new URL('/api/cards?offset=0&limit=10', origin);
    assert.equal(frame.fetch(cards).url, prefix + cards.pathname + cards.search);
    const init = { headers: { Authorization: 'Bearer test' } };
    const account = frame.fetch(origin + '/api/user/me', init);
    assert.equal(account.url, prefix + '/api/user/me');
    assert.equal(account.init.headers.Authorization, 'Bearer test');
    const login = frame.fetch('/api/user/login', { method: 'POST', body: '{}', credentials: 'omit' });
    assert.equal(login.url, prefix + '/api/user/login');
    assert.equal(login.init.method, 'POST');
    assert.equal(login.init.body, '{}');
    assert.equal(login.init.credentials, 'same-origin');
});

test('已代理路径不重复添加前缀，外站地址不变', () => {
    const frame = createFrame();
    const path = prefix + '/api/cards';
    assert.equal(frame.fetch(origin + path).url, path);
    for (const url of ['https://example.org/api/cards', '//example.org/img.png', origin + '//example.org']) {
        assert.equal(frame.fetch(url).url, url);
    }
});

test('登录弹窗和账号变更监听使用同一代理地址', () => {
    const html = rewriteSquareHtml('<script src="/square-hub.js?v=123"></script>');
    assert.ok(html.includes('/_asset?p=%2Fsquare-hub.js%3Fv%3D123&shim=3'));
    const script = rewriteSquareHub(`
        const src = new URL("/studio.html?open=" + name + "&dialog=" + id, origin).href;
        trackForm(src);
        src;
    `);
    let tracked;
    const src = vm.runInNewContext(script, {
        URL, origin, name: 'login', id: 'abc', trackForm: value => { tracked = value; }
    });
    assert.equal(src, origin + prefix + '/studio.html?open=login&dialog=abc');
    assert.equal(tracked, src);
});

test('再次下载提示跟随详情和列表的获取状态，保留原下载、导入与确认操作', () => {
    const action = `@click="transfer('download',$event.currentTarget)" :disabled="!!transferMode"`;
    const embedded = `<button ${action} class="wx-download rd-quiet" title="下载 PNG" aria-label="下载 PNG"><ico n="Download"/></button>`;
    const standalone = `<button v-else ${action} class="wx-download rd-get"><ico n="Download"/>下载角色卡</button>`;
    const other = `<button class="wx-import rd-get">导入 RP-Hub</button><button @click="confirmTransfer">确认</button>`;
    const result = rewriteSquareHub(embedded + standalone + other);
    assert.equal(result.split(action).length - 1, 2);
    assert.ok(result.endsWith(other));
    assert.equal(result.split('class="rphub-redownload"').length - 1, 2);
    assert.match(result, /:aria-label="[^"]+再次下载（不消耗次数）[^"]+下载 PNG/);
    assert.match(result, /<template v-else><ico n="Download"\/>下载角色卡<\/template>/);
    assert.equal(rewriteSquareHub(result), result);
    const show = new vm.Script(result.match(/v-if="([^"]+)" class="rphub-redownload"/)[1]);
    const state = { user: { id: 1 }, admin: null, card: {}, data: null };
    const visible = () => Boolean(show.runInNewContext(state));
    assert.equal(visible(), false);
    state.data = { already_downloaded: true };
    assert.equal(visible(), true);
    state.data = null;
    state.card.already_downloaded = true;
    assert.equal(visible(), true);
    state.card.sample = true;
    assert.equal(visible(), false);
    state.card.sample = false;
    state.user = null;
    assert.equal(visible(), false);
});

test('旧版内联按钮仍显示再次下载提示，新版脚本使用更新的浏览器缓存地址', () => {
    const html = rewriteSquareHtml(`<script src="/plaza-2.js?v=ee90cc75883792b0"></script>
        {{rphubImportOrigin !== null ? '下载' : downloadButtonLabel}}`);
    assert.ok(html.includes('plaza-2.js%3Fv%3Dee90cc75883792b0&shim=3'));
    assert.ok(html.includes("selectedCard?.already_downloaded ? '再次下载（不消耗次数）'"));
});

const asset = '/plaza-1.js?v=f857e7dda6462ca0';
const css = '/plaza-1.css?v=568f6237c4564426';
const homepage = () => new Response(`<head>
    <script defer src="${asset}"></script><link rel="stylesheet" href="${css}">
    <link rel="preload" href="/api/cards/123/thumbnail">
    <script src="//other.example/theme.js?v=12345678"></script>
</head>`, { headers: { 'content-type': 'text/html' } });
const makePublic = (body, type = 'application/javascript', headers = {}) => new Response(body, {
    headers: { 'content-type': type, 'cache-control': 'public, max-age=3600, immutable', ...headers }
});
function proxyWith(fetchUpstream) {
    const config = { secretKey: 'proxy-test', cookieName: 'test_session', corsOrigins: [] };
    const usersRepo = {
        findActiveSession: () => ({ user_id: 'test' }),
        findUserById: () => ({ status: 'active' })
    };
    const handler = createSquareProxyHandler({ config, usersRepo, fetchUpstream });
    const token = signJwt({ sub: 'test', sid: 'session' }, config.secretKey);
    return async (path, headers = {}, method = 'GET') => {
        const req = { method, headers: { cookie: 'test_session=' + token + '; forum=user', ...headers } };
        const res = {
            writeHead(status, headers) { this.status = status; this.headers = headers; },
            end(body) { this.body = body?.toString(); }
        };
        await handler(req, res, new URL('/v1/square-proxy' + path, origin));
        return res;
    };
}

test('预热需要登录，匿名拉取公开资源且不重复预热或复用首页', async () => {
    const calls = [];
    const ready = Promise.withResolvers();
    const request = proxyWith(async (url, options) => {
        calls.push(url);
        if (options.headers) {
            assert.equal(options.headers.cookie, 'forum=user');
            return homepage();
        }
        if (url.endsWith('/')) return homepage();
        if (url.endsWith(css)) {
            ready.resolve();
            return makePublic('', 'text/css');
        }
        return makePublic('public script');
    });
    const warm = headers => request('/_warmup', headers, 'POST');
    assert.equal((await warm({ cookie: '' })).status, 401);
    assert.equal(calls.length, 0);
    assert.equal((await warm()).status, 204);
    await ready.promise;
    await warm();
    assert.equal((await request(asset)).body, 'public script');
    await request('/');
    assert.deepEqual(calls, ['/', asset, css, '/'].map(path => 'https://rphforum.zeabur.app' + path));
});

test('首页并行预取版本化静态文件，合并在途请求，缓存命中仍需登录', async () => {
    const calls = [];
    const pending = Promise.withResolvers();
    const request = proxyWith(async (url, options) => {
        const path = url.slice('https://rphforum.zeabur.app'.length);
        calls.push(path);
        if (path === '/') {
            assert.equal(options.headers.cookie, 'forum=user');
            return homepage();
        }
        assert.equal(options.headers, undefined);
        if (path === css) return makePublic('body{background:url(/icon.svg)}', 'text/css');
        assert.equal(path, asset);
        await pending.promise;
        return makePublic('dialog.src = "/studio.html?form=1";');
    });
    const html = await request('/');
    assert.match(html.body, /plaza-1\.js%3Fv%3Df857e7dda6462ca0&shim=3/);
    assert.deepEqual(calls, ['/', asset, css]);
    const scriptPath = '/_asset?p=' + encodeURIComponent(asset) + '&shim=3';
    const script = request(scriptPath);
    pending.resolve();
    const response = await script;
    assert.equal(response.body, `dialog.src = "${prefix}/studio.html?form=1";`);
    assert.match(response.headers['cache-control'], /immutable/);
    assert.equal((await request(scriptPath)).body, response.body);
    assert.equal((await request(scriptPath, { cookie: '' })).status, 401);
    assert.ok((await request('/_asset?p=' + encodeURIComponent(css))).body.includes(prefix + '/_asset?p=%2Ficon.svg'));
    await request('/');
    assert.deepEqual(calls, ['/', asset, css, '/']);
});

test('私有响应、带 Cookie 的响应和预取失败均回退到正常代理，不污染共享缓存', async () => {
    for (const reply of [
        () => makePublic('private', undefined, { 'cache-control': 'private, max-age=60' }),
        () => makePublic('cookie', undefined, { 'set-cookie': 'personal=1' }),
        () => makePublic('vary', undefined, { vary: 'Cookie' }),
        () => makePublic('stale', undefined, { age: '3600' }),
        () => { throw new Error('offline'); }
    ]) {
        let requests = 0;
        const request = proxyWith(async (url, options) => {
            if (url.endsWith('/')) return homepage();
            if (url.endsWith(css)) return makePublic('', 'text/css');
            if (!options.headers) return reply();
            requests++;
            return makePublic('normal ' + requests);
        });
        await request('/');
        assert.equal((await request(asset)).body, 'normal 1');
        assert.equal((await request(asset)).body, 'normal 2');
    }
});
