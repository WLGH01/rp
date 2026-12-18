import http from 'node:http';
import { pathToFileURL } from 'node:url';

// TTSHub 仅监听本机且没有浏览器 CORS 支持。只向指定前端开放四个固定接口。
export function handleTtsHub(req, res, origin, port = Number(process.env.TTSHUB_PORT) || 9880) {
    const health = req.url === '/tts-hub/health';
    const method = health ? 'GET' : 'POST';
    if (!health && !/^\/tts-hub\/(indextts|qwen|moss)\/tts$/.test(req.url)) {
        return res.writeHead(404).end();
    }
    if (!origin || (req.headers.origin && req.headers.origin !== origin)
        || (!req.headers.origin && !health)) return res.writeHead(403).end();
    res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
        return res.writeHead(204, { 'Access-Control-Allow-Methods': method,
            'Access-Control-Allow-Headers': 'Content-Type' }).end();
    }
    const contentType = req.headers['content-type'] || '';
    if (req.method !== method || (!health && contentType !== 'application/json'
        && !/^multipart\/form-data;\s*boundary=.+$/i.test(contentType))) {
        return res.writeHead(400).end();
    }
    const headers = { 'Content-Type': health ? 'application/json' : contentType };
    if (process.env.TTSHUB_KEY) headers.Authorization = 'Bearer ' + process.env.TTSHUB_KEY;
    const proxy = http.request({ host: '127.0.0.1', port, method, headers,
        path: req.url.slice('/tts-hub'.length) }, upstream => {
        res.writeHead(upstream.statusCode, { 'Content-Type': upstream.headers['content-type'] || 'audio/wav' });
        upstream.on('error', () => res.destroy());
        upstream.pipe(res);
    });
    proxy.on('error', () => {
        if (!res.headersSent) res.writeHead(502).end('请启动 TTSHub，检查网关端口');
        else res.destroy();
    });
    res.on('close', () => proxy.destroy());
    req.pipe(proxy);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const origin = new URL(process.argv[2] || 'http://localhost:18080').origin;
    if (origin === 'null') throw new Error('请指定 RP-HUB 网页地址');
    http.createServer((req, res) => handleTtsHub(req, res, origin))
        .listen(9881, '127.0.0.1', () => console.log('TTSHub 本地转发已启动，允许来源', origin));
}
