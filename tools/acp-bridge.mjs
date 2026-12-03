#!/usr/bin/env node
// RPHub 桌面端独立 Google Antigravity ACP 桥接服务（方案二：零依赖）。
//
// 适用场景：
//   RPHub 部署在 Unraid / NAS / Linux Docker 中，但你的 Windows / macOS / Linux 电脑上
//   已经安装并登录了官方 Google Antigravity CLI（agy）。在电脑上运行本脚本后，
//   在 Unraid RPHub 设置页切换到「方案二：电脑端局域网桥接」并填入本机局域网地址即可直接使用。
//
// 合规说明：
//   - 仅提供 RPHub 原生 /v1/acp/* 交互端点，不提供任何 OpenAI 兼容转发接口。
//   - 不提取、不存储 Google OAuth Token，完全由本机官方 agy Runtime 托管。
//   - 仅限单用户局域网个人交互使用；可通过 --token 或 ACP_BRIDGE_TOKEN 开启访问令牌校验。
//
// 用法：
//   node tools/acp-bridge.mjs [--port 8791] [--host 0.0.0.0] [--token <可选访问令牌>]

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AcpRuntimeBridge } from '../sync-server/acp-runtime.js';
import { ACP_CORS_HEADERS, ACP_PREFIX, createAcpHttpHandler } from '../sync-server/acp-http-handler.js';

const parseCliArgs = (argv) => {
    const out = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--port' || arg === '-p') out.port = Number(argv[++i]);
        else if (arg === '--host' || arg === '-H') out.host = String(argv[++i] || '');
        else if (arg === '--token' || arg === '-t') out.token = String(argv[++i] || '');
        else if (arg === '--binary' || arg === '-b') out.binary = String(argv[++i] || '');
        else if (arg === '--help' || arg === '-h') out.help = true;
    }
    return out;
};

const cli = parseCliArgs(process.argv.slice(2));
if (cli.help) {
    console.log([
        'RPHub 桌面端独立 Google Antigravity ACP 桥接服务（方案二）',
        '',
        '用法：node tools/acp-bridge.mjs [选项]',
        '  -p, --port <端口>      监听端口（默认 8791，或环境变量 ACP_BRIDGE_PORT）',
        '  -H, --host <地址>      监听网卡（默认 0.0.0.0 供局域网访问，或 ACP_BRIDGE_HOST）',
        '  -t, --token <令牌>     可选局域网访问令牌（或环境变量 ACP_BRIDGE_TOKEN）',
        '  -b, --binary <路径>    指定官方 agy 可执行文件路径（或环境变量 ACP_BINARY）'
    ].join('\n'));
    process.exit(0);
}

const PORT = Number(cli.port || process.env.ACP_BRIDGE_PORT || process.env.PORT) || 8791;
const HOST = String(cli.host || process.env.ACP_BRIDGE_HOST || process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
const BRIDGE_TOKEN = String(cli.token ?? process.env.ACP_BRIDGE_TOKEN ?? '').trim();
const DATA_DIR = process.env.DATA_DIR || path.join(os.tmpdir(), 'rphub-acp-bridge');

const log = (...args) => console.log(new Date().toISOString(), ...args);

const getLanAddresses = () => {
    const interfaces = os.networkInterfaces();
    const list = [];
    for (const entries of Object.values(interfaces)) {
        for (const item of entries || []) {
            if (!item || item.family !== 'IPv4' || item.internal) continue;
            list.push(item.address);
        }
    }
    return [...new Set(list)];
};

const acpBridge = new AcpRuntimeBridge({
    binary: cli.binary || undefined,
    dataDir: DATA_DIR,
    log
});

const handleAcp = createAcpHttpHandler({
    acpBridge,
    log,
    bridgeToken: BRIDGE_TOKEN,
    mode: 'remote-desktop'
});

const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...ACP_CORS_HEADERS, 'Access-Control-Max-Age': '86400' });
        return res.end();
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
        const body = JSON.stringify({
            ok: true,
            service: 'rphub-acp-bridge',
            mode: 'remote-desktop',
            tokenProtected: Boolean(BRIDGE_TOKEN)
        });
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
            'Cache-Control': 'no-store',
            ...ACP_CORS_HEADERS
        });
        return res.end(body);
    }

    if (url.pathname === ACP_PREFIX || url.pathname.startsWith(`${ACP_PREFIX}/`)) {
        handleAcp(req, res, url).catch(error => {
            log('[ACP Bridge] 请求异常:', error?.message || error);
            if (!res.headersSent) {
                const body = JSON.stringify({ ok: false, error: 'ACP 桥接服务内部错误' });
                res.writeHead(500, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Length': Buffer.byteLength(body),
                    ...ACP_CORS_HEADERS
                });
                res.end(body);
            } else if (!res.writableEnded) {
                res.end();
            }
        });
        return;
    }

    const notFound = JSON.stringify({ ok: false, error: '仅提供 RPHub 原生 /v1/acp/* 端点' });
    res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(notFound),
        ...ACP_CORS_HEADERS
    });
    res.end(notFound);
});

const shutdown = () => {
    log('[ACP Bridge] 正在关闭...');
    acpBridge.dispose().catch(() => {}).finally(() => {
        server.close(() => process.exit(0));
    });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, async () => {
    const lanIps = getLanAddresses();
    console.log('\n============================================================');
    console.log('RPHub 桌面端 Google Antigravity ACP 桥接服务已启动（方案二）');
    console.log('------------------------------------------------------------');
    console.log(`监听地址: ${HOST}:${PORT}`);
    console.log(`官方 CLI: ${acpBridge.binary}`);
    console.log(`访问令牌: ${BRIDGE_TOKEN ? '已启用（需在 RPHub 设置中填写相同令牌）' : '未启用（仅建议在家庭内网使用，可加 --token 开启）'}`);
    console.log('复制以下任意地址到 Unraid RP-Hub → 设置 → Google Antigravity ACP → 方案二：');
    if (lanIps.length) {
        lanIps.forEach(ip => console.log(`  → http://${ip}:${PORT}/v1/acp`));
    }
    console.log(`  → http://127.0.0.1:${PORT}/v1/acp  (本机调试)`);
    console.log('============================================================\n');

    const status = await acpBridge.getStatus({ includeQuota: false }).catch(() => null);
    if (status?.authenticated) {
        log(`[ACP Bridge] 本机官方 agy 已就绪：${status.runtime?.name || 'Antigravity ACP'} ${status.runtime?.version || ''} | 订阅：${status.tier?.name || '未知'} | 可用模型：${status.modelsCount} 个`);
    } else if (status?.status === 'unauthenticated') {
        log('[ACP Bridge] 检测到官方 agy 但尚未登录：请在网页点「登录 Google Antigravity」或在终端执行 agy acp --login');
    } else if (status?.status === 'binary_missing') {
        log('[ACP Bridge] 未检测到官方 agy CLI，请先安装 Google Antigravity CLI');
    }
});

export { server };
