import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { rewriteSquareHtml, rewriteSquareHub } from '../routes/square-proxy.js';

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
    assert.ok(html.includes('/_asset?p=%2Fsquare-hub.js%3Fv%3D123&shim=2'));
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
