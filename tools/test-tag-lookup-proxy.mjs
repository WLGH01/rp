// 生图 Tag 查询代理回归测试（sync-server 的 /v1/tag-lookup）
//
// 覆盖用户报过的 bug：活动工具「生图 Tag 查询（MCP）」用主模型调用时一直失败，
// 时间线报 `TypeError: Failed to fetch`。根因是浏览器直连 danbooru.donmai.us
// 或自建 MCP 端点被 CORS 拦（与主模型无关）。修复是「直连失败 → 同源 /api 代理」，
// 代理还需要：
//   1. 跑通 MCP 的 initialize 握手（规范 Streamable HTTP 服务不收裸 tools/call）；
//   2. Danbooru 被 Cloudflare 403 时回落到 safebooru.org；
//   3. 拒绝非法入参（空 query / 非 http(s) 端点 / 超大请求体）。
//
// 上游全部用本地假服务模拟（环境变量覆盖 URL），不联网。
// 用法：node tools/test-tag-lookup-proxy.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
let checks = 0;
const ok = (label) => { checks += 1; console.log(`  ✓ ${label}`); };
const fail = (label, detail = '') => { checks += 1; failures += 1; console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`); };
const assertEqual = (label, actual, expected) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) ok(label); else fail(label, `期望: ${e}\n      实际: ${a}`);
};
const assertTrue = (label, value, detail = '') => (value ? ok(label) : fail(label, detail));
const section = (title) => console.log(`\n${title}`);

const listen = (server) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

// --- 假上游：Danbooru / Safebooru / MCP ---
const cors = { 'Access-Control-Allow-Origin': '*' };
const readBody = (req) => new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

const upstream = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const send = (status, body, headers = {}) => {
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...headers });
        res.end(text);
    };

    if (url.pathname === '/danbooru.json') {
        const pattern = url.searchParams.get('search[name_matches]') || '';
        // 查询 fail → 模拟 Cloudflare 403（触发 safebooru 回落）。
        if (pattern.includes('fail')) return send(403, 'Just a moment...');
        return send(200, [
            { name: 'headpat', category: 0, post_count: 100 },
            { name: 'head_pat', category: 0, post_count: 20 }
        ]);
    }

    if (url.pathname === '/safebooru.php') {
        return send(200, `<?xml version="1.0" encoding="UTF-8"?><tags type="array">`
            + `<tag type="0" count="10" name="headpat" ambiguous="false" id="1"/>`
            + `<tag type="0" count="5" name="double_headpat" ambiguous="false" id="2"/>`
            + `</tags>`, { 'Content-Type': 'text/xml; charset=utf-8' });
    }

    if (url.pathname === '/mcp-session') {
        const body = JSON.parse(await readBody(req) || '{}');
        if (body.method === 'initialize') {
            return send(200, {
                jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } }
            }, { 'Mcp-Session-Id': 'mock-session' });
        }
        if (body.method === 'notifications/initialized') return send(200, {});
        if (body.method === 'tools/call') {
            // 没有握手拿到的 session 就拒绝，模拟规范 MCP 服务。
            if (req.headers['mcp-session-id'] !== 'mock-session') return send(400, { error: 'missing session' });
            return send(200, {
                jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'headpat (general, 100)' }] }
            });
        }
        return send(400, { error: 'unknown method' });
    }

    if (url.pathname === '/mcp-direct') {
        const body = JSON.parse(await readBody(req) || '{}');
        if (body.method === 'initialize') return send(400, { error: 'initialize unsupported' });
        if (body.method === 'tools/call') {
            return send(200, {
                jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'twintails (general, 42)' }] }
            });
        }
        return send(400, { error: 'unknown method' });
    }

    return send(404, { error: 'not found' });
});

const upstreamPort = await listen(upstream);
const upstreamBase = `http://127.0.0.1:${upstreamPort}`;

// --- 启动 sync-server ---
const dataDir = await mkdtemp(path.join(tmpdir(), 'rp-hub-tag-proxy-'));
const probe = http.createServer();
const syncPort = await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
        const port = probe.address().port;
        probe.close(() => resolve(port));
    });
});
const base = `http://127.0.0.1:${syncPort}`;
const proc = spawn(process.execPath, [path.join(root, 'sync-server', 'server.js')], {
    env: {
        ...process.env,
        PORT: String(syncPort),
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        TAG_LOOKUP_DANBOORU_URL: `${upstreamBase}/danbooru.json`,
        TAG_LOOKUP_FALLBACK_URL: `${upstreamBase}/safebooru.php`,
        TAG_LOOKUP_TIMEOUT_MS: '4000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
});
let serverLog = '';
proc.stdout.on('data', d => { serverLog += d.toString(); });
proc.stderr.on('data', d => { serverLog += d.toString(); });

const waitForHealth = async () => {
    for (let i = 0; i < 100; i += 1) {
        try {
            const response = await fetch(`${base}/v1/health`);
            if (response.ok) return;
        } catch { /* 还没起来 */ }
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`同步服务没能在 10s 内启动：\n${serverLog}`);
};

const postTagLookup = async (payload) => {
    const response = await fetch(`${base}/v1/tag-lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 保留原文 */ }
    return { status: response.status, headers: response.headers, body, text };
};

try {
    await waitForHealth();

    section('1. 正常直连 Danbooru（代理层）');
    {
        const { status, headers, body } = await postTagLookup({ query: 'headpat', limit: 8 });
        assertEqual('HTTP 200', status, 200);
        assertEqual('source = danbooru', body?.source, 'danbooru');
        assertEqual('返回 2 条', body?.items?.length, 2);
        assertEqual('tag 下划线转空格', body?.items?.[1]?.tag, 'head pat');
        assertEqual('category 映射', body?.items?.[0]?.category, 'general');
        assertEqual('post_count 为数字', body?.items?.[0]?.post_count, 100);
        assertEqual('同源 CORS 允许', headers.get('access-control-allow-origin'), '*');
    }

    section('2. Danbooru 被 Cloudflare 403 → 回落 safebooru');
    {
        const { status, body } = await postTagLookup({ query: 'fail', limit: 8 });
        assertEqual('HTTP 200', status, 200);
        assertEqual('source = safebooru', body?.source, 'safebooru');
        assertEqual('XML 解析出 2 条', body?.items?.length, 2);
        assertEqual('XML tag 命名', body?.items?.[1]?.tag, 'double headpat');
        assertEqual('XML count 映射', body?.items?.[0]?.post_count, 10);
    }

    section('3. 规范 MCP（要求 initialize + session）');
    {
        const { status, body } = await postTagLookup({ query: 'headpat', limit: 8, mcpUrl: `${upstreamBase}/mcp-session`, mcpTool: 'search_tags' });
        assertEqual('HTTP 200', status, 200);
        assertEqual('source = mcp', body?.source, 'mcp');
        assertTrue('回到工具文本', String(body?.items?.[0]?.content || '').includes('headpat'), JSON.stringify(body));
        assertEqual('sourceType = mcp', body?.items?.[0]?.sourceType, 'mcp');
    }

    section('4. 不实现握手的极简 MCP → 直连 tools/call');
    {
        const { status, body } = await postTagLookup({ query: 'twintails', limit: 8, mcpUrl: `${upstreamBase}/mcp-direct`, mcpTool: 'search_tags' });
        assertEqual('HTTP 200', status, 200);
        assertEqual('source = mcp', body?.source, 'mcp');
        assertTrue('文本含 twintails', String(body?.items?.[0]?.content || '').includes('twintails'), JSON.stringify(body));
    }

    section('5. 入参校验');
    {
        const empty = await postTagLookup({ query: '   ' });
        assertEqual('空 query → 400', empty.status, 400);
        const badUrl = await postTagLookup({ query: 'a', mcpUrl: 'file:///etc/passwd' });
        assertEqual('非 http(s) MCP → 400', badUrl.status, 400);
        assertTrue('错误信息可读', String(badUrl.body?.error || '').includes('http'), badUrl.text);
        const huge = await fetch(`${base}/v1/tag-lookup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: 'a'.repeat(20000) })
        });
        assertEqual('超大请求体 → 413', huge.status, 413);
    }

    section('6. MCP 上游不可用时的报错');
    {
        const { status, body } = await postTagLookup({ query: 'x', mcpUrl: 'http://127.0.0.1:1/mcp', mcpTool: 'search_tags' });
        assertEqual('HTTP 502', status, 502);
        assertTrue('错误信息带 MCP 端点失败原因', /MCP|fetch|abort|ECONN/i.test(String(body?.error || '')), body?.error);
    }
} catch (error) {
    failures += 1;
    console.error('\n测试执行失败:', error?.stack || error);
} finally {
    proc.kill('SIGTERM');
    upstream.close();
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${failures === 0 ? '✓' : '✗'} ${checks - failures}/${checks} 通过`);
process.exit(failures === 0 ? 0 : 1);
