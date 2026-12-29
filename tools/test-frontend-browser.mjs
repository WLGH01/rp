// Standalone smoke test using an isolated profile and the real production Vue build.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { rewriteSquareHtml } from '../server/routes/square-proxy.js';

const root = path.resolve(import.meta.dirname, '..');
const mobile = process.argv.includes('--mobile');
const browser = process.env.CHROME_PATH || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(file => fs.existsSync(file));
assert.ok(browser, 'Set CHROME_PATH to run this test');

function smoke() {
    const errors = [];
    const report = data => fetch('/report', { method: 'POST', body: JSON.stringify({ errors, ...data }) });
    const record = (...args) => errors.push(args.map(arg => arg?.stack || String(arg)).join(' ').slice(0, 700));
    window.addEventListener('error', event => record(event.error || event.message));
    window.addEventListener('unhandledrejection', event => record(event.reason));
    console.error = record;
    window.addEventListener('load', async () => {
        const waitFor = async (predicate, description) => {
            for (let i = 0; i < 150; i++) {
                if (predicate()) return;
                await new Promise(resolve => setTimeout(resolve, 30));
            }
            throw new Error('Timed out waiting for ' + description);
        };
        const loaded = () => performance.getEntriesByType('resource').map(r => new URL(r.name).pathname)
            .filter(name => /\/views\/|image-style-manager|tailwind-play/.test(name));
        try {
            await waitFor(() => window.testApp && !document.querySelector('.entry-transition'), 'startup');
            const app = window.testApp;
            const initial = loaded();
            if (!sessionStorage.offline) {
                await waitFor(() => navigator.serviceWorker.controller, 'service worker');
                if (initial.length || errors.length) throw new Error('Unexpected startup resources or errors');
                const previous = app.chatHistory;
                await window.testPreview('Demo', {
                    total: 1024, start: 964,
                    messages: Array.from({ length: 60 }, (_, i) => ({ role: 'assistant', content: 'preview ' + i + ' <b>raw</b>' }))
                });
                const preview = document.querySelector('[aria-label="聊天记录预览"]');
                if (preview?.querySelectorAll('article').length !== 20 || preview.querySelector('b') ||
                    !preview.textContent.includes('preview 59') || app.chatHistory !== previous) throw Error('Invalid chat preview');
                app.previewList.scrollTop = 0;
                await app.revealPreview();
                if (preview.querySelectorAll('article').length !== 40) throw Error('Missing older messages');
                preview.querySelector('button').click();
                await Vue.nextTick();
                if (app.chatPreview || app.chatHistory !== previous) throw Error('Preview cancellation changed the chat');
                const storage = window.RPHubStorage;
                const addUsage = record => storage.setStoredValue('token_usage_history', [record], { usagePatch: true });
                await Promise.all([addUsage({ id: 'a' }), addUsage({ id: 'b' })]);
                await addUsage({ id: 'b', usageLogKey: 'b-log', actualQuota: 4 });
                if ((await storage.getStoredValue('token_usage_history')).length !== 2) throw new Error('Missing usage record');
                await storage.setStoredValue('token_usage_history', [], { usageClear: true });
                await addUsage({ id: 'a', usageLogKey: 'a-log', actualQuota: 2 });
                if ((await storage.getStoredValue('token_usage_history')).length) throw new Error('Late update restored usage');
                // Use one origin and one real IndexedDB across account changes.
                const openBooks = async id => {
                    app.serverAuth.enabled = true;
                    app.serverAuth.user = { id, role: 'user' };
                    await Vue.nextTick();
                    app.currentView = 'novel';
                    const editor = () => document.querySelector('iframe[src*="novel/index.html"]')?.contentWindow.testNovel;
                    await waitFor(() => editor()?.books.length, 'novel editor ' + id);
                    return editor();
                };
                const first = await openBooks('first');
                first.novel.title = 'Private book';
                first.apiProviders = [{ id: 'test', apiKey: 'synthetic' }];
                if (!await first.saveData()) throw new Error('Failed book save');
                app.serverAuth.user = null;
                await Vue.nextTick();
                if (app.currentView === 'novel') throw new Error('Stale editor after logout');
                const second = await openBooks('second');
                if (second.novel.title === 'Private book') throw new Error('Cross-account library');
                second.novel.title = 'Another book';
                await second.saveData();
                const reopened = await openBooks('first');
                if (reopened.novel.title !== 'Private book') throw new Error('Lost first library');
                const db = await new Promise(resolve => { indexedDB.open('RPHubDB').onsuccess = e => resolve(e.target.result); });
                const saved = await new Promise(resolve => {
                    db.transaction('store').objectStore('store').get('rp_hub_novel_library:' + window.getRPHubNovelScope())
                        .onsuccess = e => resolve(e.target.result);
                });
                db.close();
                if (JSON.stringify(saved).includes('synthetic')) throw new Error('Persisted provider key');
                await fetch('/offline', { method: 'POST' });
                sessionStorage.offline = 'true';
                location.reload();
                return;
            }
            for (const selector of ['[title="上下文查看器"]', '[title^="剧情分支"]', '[aria-label="额度与用量"]', '.island-send']) {
                const box = document.querySelector('.island-toolbar ' + selector)?.getBoundingClientRect();
                if (!box?.width || box.left < 0 || box.right > innerWidth) throw new Error('Missing toolbar shortcut ' + selector);
            }
            app.currentView = 'tools';
            await Vue.nextTick();
            for (const selector of ['.studio-helper', '.studio-acp', '#active-tools-list']) {
                if (!document.querySelector(selector)?.offsetWidth) throw new Error('Missing tools section ' + selector);
            }
            app.currentView = 'settings';
            await Vue.nextTick();
            const beforeOpen = loaded();
            for (const name of ['api', 'image', 'tts', 'advanced']) {
                const selector = '#settings-section-' + name + ' .settings-collapse__content';
                if (!app.settingsSectionOpen[name]) app.toggleSettingsSection(name);
                await waitFor(() => document.querySelector(selector), name);
                const panel = document.querySelector(selector);
                if (!panel.querySelector('button,input,select')) throw new Error('Empty panel ' + name);
                app.toggleSettingsSection(name);
                await Vue.nextTick();
                app.toggleSettingsSection(name);
                await Vue.nextTick();
                if (document.querySelector(selector) !== panel) throw new Error('Remounted ' + name);
            }
            if (loaded().some(file => /\/(admin|acp)-settings/.test(file))) throw new Error('Premature admin or ACP load');
            // A disabled ACP binding used to look like an unclickable empty slot at the end of the rail.
            const originalSlots = app.settings.chatModelSlots;
            const originalConfirm = window.confirm;
            app.settings.acpEnabled = false;
            app.settings.chatModelSlots = [
                ...Array.from({ length: 10 }, () => ({ model: '', providerId: '' })),
                { model: 'retained', providerId: 'antigravity-acp' }
            ];
            app.openModelSelector('quickModels');
            const rail = () => document.querySelectorAll('.slot-rail button');
            const action = () => document.querySelector('.slot-editor > :last-child button');
            await waitFor(() => rail().length === 11, 'chat slot editor');
            rail()[10].click();
            await Vue.nextTick();
            if (!rail()[10].textContent.includes('已停用') || action()?.textContent.trim() !== '移除槽位') throw Error('Cannot select disabled slot');
            window.confirm = () => false;
            action().click();
            await Vue.nextTick();
            if (rail().length !== 11 || app.settings.chatModelSlots[10]?.model !== 'retained') throw Error('Cancelled removal lost binding');
            rail()[9].click();
            await Vue.nextTick();
            action().click();
            await Vue.nextTick();
            if (rail().length !== 10 || app.settings.chatModelSlots[9]?.model !== 'retained') throw Error('Cannot remove middle slot');
            window.confirm = () => true;
            action().click();
            await Vue.nextTick();
            if (rail().length !== 9 || app.settings.chatModelSlots.length !== 9) throw Error('Cannot remove final ACP slot');
            window.confirm = originalConfirm;
            document.querySelector('[aria-label="关闭模型选择"]').click();
            app.settings.chatModelSlots = originalSlots;
            app.settings.acpEnabled = true;
            await Vue.nextTick();
            app.settings.apiProviderId = 'antigravity-acp';
            await waitFor(() => document.querySelector('#settings-section-api').textContent.includes('Google Antigravity ACP Runtime'), 'ACP');
            // Synthetic admin in this isolated profile only. Suppress account requests.
            let adminRequests = 0;
            app.refreshAdminPanel = () => { adminRequests++; };
            app.serverAuth.user = { role: 'admin', id: 'test' };
            app.serverAuth.enabled = true;
            await waitFor(() => document.querySelector('#settings-section-advanced').textContent.includes('超级管理员后台'), 'admin');
            app.toggleSettingsSection('advanced');
            await Vue.nextTick();
            app.toggleSettingsSection('advanced');
            await Vue.nextTick();
            if (adminRequests !== 1) throw new Error('Expected one admin load, got ' + adminRequests);
            app.serverAuth.enabled = false;
            app.serverAuth.user = null;
            app.currentView = 'usage';
            await waitFor(() => document.querySelector('.usage-console-tabs'), 'usage');
            const sample = {
                id: 'chat', type: 'chat', timestamp: Date.now(), model: 'gemini-4-hydrogen-high',
                chatLabel: '测试聊天 · 三层舞台沙盒', inputTokens: 59004, cacheReadTokens: 38343,
                outputTokens: 10770, reasoningTokens: 6176, bodyHan: 1558, bodyTarget: 1500
            };
            app.tokenUsageHistory = [sample, { ...sample, id: 'other', bodyHan: null, reasoningTokens: 0, actualQuota: 25000 }];
            app.acpConsoleTab = 'details';
            await waitFor(() => document.querySelectorAll('.usage-row').length === 2, 'usage details');
            const row = document.querySelector('.usage-row');
            const figures = [...row.querySelectorAll('dd')];
            if (figures.length !== 5 || figures.some(el => el.scrollWidth > el.clientWidth)) {
                throw new Error('Missing or clipped usage figures');
            }
            const lines = new Set(figures.map(el => el.offsetTop));
            if (lines.size !== (innerWidth < 768 ? 2 : 1)) throw new Error('Misaligned usage figures');
            row.click();
            await Vue.nextTick();
            if (!row.querySelector('.usage-row__drawer')?.offsetWidth) throw new Error('Missing usage drawer');

            // The real plaza asks for a theme before the deferred bundle mounts the page.
            app.squareUrl = '/api/v1/square-proxy/';
            window.RPHubTheme.set('dark');
            app.currentView = 'square';
            const square = () => document.querySelector('#square-embedded-host iframe')?.contentWindow;
            await waitFor(() => square()?.themeReady && square()?.importReady, 'square handshake');
            if (!app.isSquareLoading) throw new Error('Exposed a blank square before rendering');
            if (square().initialTheme !== 'dark') throw new Error('Missing first-paint theme');
            await fetch('/render-square', { method: 'POST' });
            await waitFor(() => !app.isSquareLoading, 'square DOM ready');
            if (!square().rendered || square().document.readyState !== 'interactive') throw new Error('Waited for covers');
            const frame = square();
            const followsTheme = theme => frame.themeReady === theme && frame.document.documentElement.dataset.appTheme === theme
                && frame.document.documentElement.style.colorScheme === theme;
            window.RPHubTheme.set('light');
            await waitFor(() => followsTheme('light'), 'square theme while covers are loading');
            await fetch('/finish-cover', { method: 'POST' });
            await waitFor(() => square().document.readyState === 'complete', 'square load');
            app.currentView = 'usage';
            await Vue.nextTick();
            window.RPHubTheme.set('dark');
            await waitFor(() => followsTheme('dark'), 'background square theme');
            app.currentView = 'square';
            await Vue.nextTick();
            if (square() !== frame || app.isSquareLoading) throw new Error('Reloaded the square when returning');
            await report({ initial, beforeOpen, loaded: loaded(), width: innerWidth });
        } catch (err) {
            record(err);
            await report({ loaded: loaded() });
        }
    });
}

const result = Promise.withResolvers();
const renderSquare = Promise.withResolvers();
const finishCover = Promise.withResolvers();
let offline = false;
const mime = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = http.createServer(async (req, res) => {
    if (req.url === '/report' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        res.end('ok');
        result.resolve(JSON.parse(body));
        return;
    }
    if (req.url === '/offline' && req.method === 'POST') {
        offline = true;
        return res.end('ok');
    }
    if (req.url === '/api/v1/square-proxy/') {
        return res.writeHead(200, { 'Content-Type': 'text/html' }).end(rewriteSquareHtml(`<head><script>
            window.initialTheme = document.documentElement.dataset.appTheme;
            addEventListener('message', ({ data }) => {
                if (data.type === 'RPHUB_THEME') window.themeReady = data.theme;
                if (data.type === 'RPHUB_IMPORT_READY') window.importReady = true;
            });
            parent.postMessage({ type: 'RPH_FORUM_THEME_REQUEST' }, location.origin);
            parent.postMessage({ type: 'RPH_FORUM_READY' }, location.origin);
        </script><script defer src="/render"></script></head><body><img src="/cover"></body>`));
    }
    if (req.url === '/render-square') { renderSquare.resolve(); return res.end(); }
    if (req.url === '/finish-cover') { finishCover.resolve(); return res.end(); }
    if (req.url === '/api/v1/square-proxy/render') {
        await renderSquare.promise;
        return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('window.rendered = true;');
    }
    if (req.url === '/api/v1/square-proxy/cover') { await finishCover.promise; return res.end(); }
    if (offline) return res.writeHead(503).end();
    if (req.url === '/api/v1/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"mode":"local"}');
    const name = req.url === '/' ? '/index.html' : new URL(req.url, 'http://localhost').pathname;
    if (!['/index.html', '/novel/index.html', '/manifest.webmanifest', '/sw.js'].includes(name) && !name.startsWith('/assets/')) return res.writeHead(404).end();
    const file = path.resolve(root, '.' + name);
    if (!file.startsWith(root + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end();
    let body = fs.readFileSync(file);
    if (name === '/index.html') body = body.toString().replace('<head>', () => '<head><script>(' + smoke.toString() + ')()</script>');
    if (name === '/novel/index.html') body = body.toString().replace('        createApp({', '        window.testNovel = createApp({');
    if (name === '/assets/js/app.js') body = body.toString()
        .replace("app.mount('#app');", "window.testApp = app.mount('#app');")
        .replace('const cancelChatPreview =', 'window.testPreview = showPreview; const cancelChatPreview =');
    res.writeHead(200, { 'Content-Type': (mime[path.extname(name)] || 'application/octet-stream') + '; charset=utf-8' }).end(body);
});
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rphub-browser-'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const child = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--user-data-dir=' + profile, mobile ? '--window-size=480,850' : '--window-size=1280,960',
    'http://127.0.0.1:' + server.address().port], { windowsHide: true, stdio: 'ignore' });
child.on('error', result.reject);
const closed = new Promise(resolve => child.on('close', code => {
    result.reject(new Error('Browser exited ' + code));
    resolve();
}));
const timeout = setTimeout(() => result.reject(new Error('Browser timed out')), 30000);
try {
    const report = await result.promise;
    assert.deepEqual(report.errors, []);
    assert.ok(offline);
    assert.deepEqual(report.initial, []);
    assert.equal(report.width < 768, mobile);
    if (mobile) assert.deepEqual(report.beforeOpen, []);
    else assert.ok(report.beforeOpen.every(name => name.endsWith('/api-settings.js')));
    assert.equal(report.loaded.length, 8, JSON.stringify(report.loaded));
    console.log('Passed novel isolation, local usage, offline startup, settings, collapse/reopen, ACP, admin, usage layout and square loading', report.loaded);
} finally {
    clearTimeout(timeout);
    child.kill();
    server.close();
    await closed;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
