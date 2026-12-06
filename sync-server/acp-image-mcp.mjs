#!/usr/bin/env node
// RP-Hub ACP 生图规范与 Tag 检索内置 Stdio MCP 服务（零外部依赖）。
// 仅在界面开启「自动生图」时由 AcpRuntimeBridge 通过 session/new mcpServers 挂载；
// 对外暴露：
//   1. get_image_gen_spec — 返回当前生图数量、后端模型硬规则与 Danbooru Tag 词典
//   2. lookup_image_tags  — 联动「生图 Tag 查询」工具开关，实时检索 Danbooru/Safebooru 或外接 MCP Tag 词库

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const DEFAULT_DANBOORU_ENDPOINT = 'https://danbooru.donmai.us/tags.json';
const DEFAULT_SAFEBOORU_ENDPOINT = 'https://safebooru.org/index.php';
const DANBOORU_CATEGORY_NAMES = {
    0: 'general',
    1: 'artist',
    3: 'copyright',
    4: 'character',
    5: 'meta'
};
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

export const readSpecFile = (specPath) => {
    const target = String(specPath || '').trim();
    if (!target) return { enabled: false };
    try {
        const raw = fs.readFileSync(target, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return { enabled: false };
        return parsed;
    } catch {
        return { enabled: false };
    }
};

export const buildImageMcpToolsList = (spec = {}) => {
    if (!spec || spec.enabled !== true) return [];
    const tools = [
        {
            name: 'get_image_gen_spec',
            description: 'Get the active RP-Hub automatic image generation specification: exact required image count per reply, image###...### placement & formatting rules, backend model constraints, and the Danbooru tag lexicon.',
            inputSchema: {
                type: 'object',
                properties: {
                    include_lexicon: {
                        type: 'boolean',
                        description: 'Whether to include the Danbooru tag lexicon reference (default: true).'
                    }
                },
                additionalProperties: false
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false
            }
        }
    ];
    if (spec.tagLookupEnabled === true) {
        tools.push({
            name: 'lookup_image_tags',
            description: 'Search real Danbooru/Safebooru tags (or configured MCP tag server) for specific visual concepts, poses, outfits, lighting, or characters. Use concise English or romaji keywords (e.g. "head pat", "twintails", "looking back").',
            inputSchema: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Visual concept or tag keywords to search (English or romaji works best).'
                    },
                    limit: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 20,
                        description: 'Maximum number of matching tags to return (1-20).'
                    }
                },
                required: ['query'],
                additionalProperties: false
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true
            }
        });
    }
    return tools;
};

export const formatImageSpecToolResult = (spec = {}, args = {}) => {
    if (!spec || spec.enabled !== true) {
        return {
            isError: true,
            content: [{
                type: 'text',
                text: 'Automatic image generation is currently DISABLED in RP-Hub UI. Do not insert image###...### tags in this reply.'
            }]
        };
    }
    const count = Math.min(8, Math.max(2, Math.round(Number(spec.count) || 2)));
    const includeLexicon = args?.include_lexicon !== false;
    const header = [
        '[RP-Hub Automatic Image Generation Spec]',
        `Required image count per reply: EXACTLY ${count} (never emit ${count - 1} or ${count + 1}; obey strict spacing/interleaving rules).`,
        `Image backend provider: ${String(spec.provider || 'novelai')} | Model/Preset: ${String(spec.model || 'default')}`,
        `Tag lookup MCP tool (lookup_image_tags): ${spec.tagLookupEnabled ? 'enabled (call with short English/romaji keywords when uncertain about an exact tag)' : 'disabled'}`,
        'Output format reminder: each illustration MUST be on its own standalone line as image###english tags### (not inside code blocks; never newline-split inside a tag block).'
    ].join('\n');

    const parts = [header];
    if (String(spec.rulesText || '').trim()) {
        parts.push(String(spec.rulesText).trim());
    }
    if (includeLexicon && String(spec.lexiconText || '').trim()) {
        parts.push(String(spec.lexiconText).trim());
    }
    return {
        content: [{
            type: 'text',
            text: parts.join('\n\n')
        }]
    };
};

const fetchWithTimeout = async (targetEndpoint, options = {}, timeoutMs = 15_000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(targetEndpoint, {
            ...options,
            signal: controller.signal
        });
    } finally {
        clearTimeout(timer);
    }
};

const parseMcpJsonRpcPayloads = (rawText = '') => {
    const text = String(rawText || '').trim();
    if (!text) return [];
    const results = [];
    const pushParsed = (candidate) => {
        if (!candidate) return;
        try {
            const parsed = JSON.parse(candidate);
            if (Array.isArray(parsed)) results.push(...parsed);
            else if (parsed && typeof parsed === 'object') results.push(parsed);
        } catch {
            // 忽略非 JSON 行
        }
    };
    if (text.startsWith('{') || text.startsWith('[')) {
        pushParsed(text);
        return results;
    }
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data:')) pushParsed(trimmed.slice(5).trim());
        else if (trimmed.startsWith('{') || trimmed.startsWith('[')) pushParsed(trimmed);
    }
    return results;
};

const queryExternalTagMcp = async ({ mcpEndpoint, mcpTool, query, limit }) => {
    let parsedUrl;
    try {
        parsedUrl = new URL(mcpEndpoint);
    } catch {
        throw new Error(`Invalid external MCP URL: ${mcpEndpoint}`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`Unsupported MCP protocol: ${parsedUrl.protocol}`);
    }
    const headersBase = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'User-Agent': 'RP-Hub-ACP-Image-MCP/1.0'
    };
    const postRpc = async (payload, sessionId = '') => {
        const headers = sessionId ? { ...headersBase, 'Mcp-Session-Id': sessionId } : headersBase;
        const response = await fetchWithTimeout(parsedUrl.href, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload)
        });
        const raw = await response.text();
        return { response, raw, sessionId: response.headers.get('mcp-session-id') || sessionId };
    };

    let sessionId = '';
    try {
        const initRes = await postRpc({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'rphub-acp-image-mcp', version: '1.0.0' }
            }
        });
        if (initRes.response.ok) {
            sessionId = initRes.sessionId || '';
            await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId).catch(() => {});
        }
    } catch {
        // 部分极简 MCP 服务无须握手，继续尝试直调
    }

    const toolName = String(mcpTool || '').trim() || 'search_tags';
    const callPayload = {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: toolName, arguments: { query, limit } }
    };
    let callRes = await postRpc(callPayload, sessionId);
    if (!callRes.response.ok && sessionId && [400, 404, 410].includes(callRes.response.status)) {
        callRes = await postRpc(callPayload, '');
    }
    if (!callRes.response.ok) {
        throw new Error(`MCP endpoint HTTP ${callRes.response.status}`);
    }
    const message = parseMcpJsonRpcPayloads(callRes.raw)
        .find(item => item && (item.result !== undefined || item.error !== undefined));
    if (!message) throw new Error('MCP endpoint returned no JSON-RPC result');
    if (message.error) throw new Error(message.error.message || JSON.stringify(message.error));

    const texts = (Array.isArray(message.result?.content) ? message.result.content : [])
        .map(item => String(item?.text ?? '').trim())
        .filter(Boolean);
    const text = texts.length
        ? texts.join('\n')
        : typeof message.result === 'string'
            ? message.result
            : JSON.stringify(message.result ?? null);
    return { source: 'mcp', text };
};

export const lookupImageTags = async ({ spec = {}, query = '', limit } = {}) => {
    const cleanQuery = String(query || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!cleanQuery) {
        return {
            isError: true,
            content: [{ type: 'text', text: 'Missing query parameter.' }]
        };
    }
    const effectiveLimit = Math.max(1, Math.min(20, Math.round(Number(limit ?? spec.tagLookupLimit) || 8)));
    const mcpEndpoint = String(spec.mcpUrl || '').trim();
    if (mcpEndpoint) {
        try {
            const res = await queryExternalTagMcp({
                mcpEndpoint,
                mcpTool: spec.mcpTool,
                query: cleanQuery,
                limit: effectiveLimit
            });
            return {
                content: [{
                    type: 'text',
                    text: `[source: mcp | query: ${cleanQuery}]\n${res.text || '(no results)'}`
                }]
            };
        } catch (error) {
            return {
                isError: true,
                content: [{
                    type: 'text',
                    text: `External tag MCP lookup failed (${error?.message || error}).`
                }]
            };
        }
    }

    const danbooruEndpoint = process.env.TAG_LOOKUP_DANBOORU_URL || DEFAULT_DANBOORU_ENDPOINT;
    const safebooruEndpoint = process.env.TAG_LOOKUP_FALLBACK_URL || DEFAULT_SAFEBOORU_ENDPOINT;

    let source = 'danbooru';
    let items = [];
    try {
        const u = new URL(danbooruEndpoint);
        u.searchParams.set('search[name_matches]', `*${cleanQuery.replace(/\s+/g, '_')}*`);
        u.searchParams.set('search[order]', 'count');
        u.searchParams.set('limit', String(effectiveLimit));
        const res = await fetchWithTimeout(u.href, {
            headers: { Accept: 'application/json', 'User-Agent': 'RP-Hub/2.0' }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = JSON.parse(await res.text());
        items = (Array.isArray(data) ? data : [])
            .filter(item => item?.name)
            .slice(0, effectiveLimit)
            .map((item, idx) => ({
                index: idx + 1,
                tag: String(item.name).replace(/_/g, ' '),
                category: DANBOORU_CATEGORY_NAMES[item.category] || String(item.category ?? ''),
                post_count: Number(item.post_count) || 0
            }));
    } catch {
        source = 'safebooru';
        const u = new URL(safebooruEndpoint);
        u.searchParams.set('page', 'dapi');
        u.searchParams.set('s', 'tag');
        u.searchParams.set('q', 'index');
        u.searchParams.set('limit', String(effectiveLimit));
        u.searchParams.set('name_pattern', `%${cleanQuery.replace(/\s+/g, '_')}%`);
        const res = await fetchWithTimeout(u.href, {
            headers: { Accept: 'text/xml, application/xml', 'User-Agent': 'RP-Hub/2.0' }
        });
        if (!res.ok) {
            return {
                isError: true,
                content: [{
                    type: 'text',
                    text: `Tag lookup failed on both Danbooru and Safebooru (HTTP ${res.status}).`
                }]
            };
        }
        const xml = await res.text();
        for (const match of xml.matchAll(/<tag\b([^>]*?)\/?>/g)) {
            const attrs = match[1] || '';
            const name = /\bname="([^"]*)"/.exec(attrs)?.[1] || '';
            if (!name) continue;
            items.push({
                index: items.length + 1,
                tag: name.replace(/_/g, ' '),
                category: DANBOORU_CATEGORY_NAMES[/\btype="(\d+)"/.exec(attrs)?.[1] || ''] || '',
                post_count: Number(/\bcount="(\d+)"/.exec(attrs)?.[1]) || 0
            });
            if (items.length >= effectiveLimit) break;
        }
    }

    if (!items.length) {
        const cjkHint = CJK_RE.test(cleanQuery)
            ? ' Tip: Danbooru tags are English/romaji; retry with a short English/romaji keyword (e.g. "head pat", "looking back", "blush").'
            : '';
        return {
            content: [{
                type: 'text',
                text: `[source: ${source} | query: ${cleanQuery}] No matching tags found.${cjkHint}`
            }]
        };
    }

    const lines = items.map(item => (
        `${item.index}. ${item.tag}${item.category ? ` [${item.category}]` : ''} (posts: ${item.post_count})`
    ));
    return {
        content: [{
            type: 'text',
            text: `[source: ${source} | query: ${cleanQuery}]\n${lines.join('\n')}`
        }]
    };
};

export const buildImageMcpResourcesList = (spec = {}) => {
    if (!spec || spec.enabled !== true) return [];
    return [
        {
            uri: 'rphub://image-gen-spec',
            name: 'RP-Hub Automatic Image Generation Spec',
            description: 'Active RP-Hub automatic image generation rules, exact required image count per reply, formatting & placement rules, backend model constraints, and Danbooru tag lexicon.',
            mimeType: 'text/plain'
        }
    ];
};

export const buildImageMcpResourceTemplatesList = (spec = {}) => {
    if (!spec || spec.enabled !== true || spec.tagLookupEnabled !== true) return [];
    return [
        {
            uriTemplate: 'rphub://lookup-tags?q={query}&limit={limit}',
            name: 'RP-Hub Danbooru/Safebooru Tag Lookup',
            description: 'Search verified Danbooru/Safebooru tags (or configured external MCP tag server) for visual concepts, poses, outfits, lighting, or characters.',
            mimeType: 'text/plain'
        }
    ];
};

export const readImageMcpResource = async (spec = {}, rawUri = '') => {
    const uri = String(rawUri || '').trim();
    if (!uri) {
        return { error: { code: -32602, message: 'Missing resource uri' } };
    }
    let parsed;
    try {
        parsed = new URL(uri);
    } catch {
        return { error: { code: -32602, message: `Invalid resource uri: ${uri}` } };
    }
    if (parsed.protocol !== 'rphub:') {
        return { error: { code: -32602, message: `Unsupported resource uri: ${uri}` } };
    }
    const resourceName = String(parsed.hostname || parsed.pathname.replace(/^\/+/, '')).trim().toLowerCase();
    if (resourceName === 'image-gen-spec') {
        const includeLexiconParam = String(parsed.searchParams.get('include_lexicon') || '').trim().toLowerCase();
        const includeLexicon = !['0', 'false', 'no', 'off'].includes(includeLexiconParam);
        const res = formatImageSpecToolResult(spec, { include_lexicon: includeLexicon });
        const text = (res.content || []).map(c => c?.text || '').filter(Boolean).join('\n\n');
        return {
            result: {
                contents: [{ uri, mimeType: 'text/plain', text }]
            }
        };
    }
    if (resourceName === 'lookup-tags') {
        if (!spec || spec.enabled !== true || spec.tagLookupEnabled !== true) {
            return {
                result: {
                    contents: [{
                        uri,
                        mimeType: 'text/plain',
                        text: 'lookup_image_tags is disabled because automatic image generation or tag lookup is turned off in RP-Hub UI.'
                    }]
                }
            };
        }
        const query = parsed.searchParams.get('q') || parsed.searchParams.get('query') || '';
        const limitRaw = parsed.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const res = await lookupImageTags({ spec, query, limit });
        const text = (res.content || []).map(c => c?.text || '').filter(Boolean).join('\n\n');
        return {
            result: {
                contents: [{ uri, mimeType: 'text/plain', text }]
            }
        };
    }
    return { error: { code: -32602, message: `Unknown resource uri: ${uri}` } };
};

export const handleMcpJsonRpcRequest = async (msg, { getSpec }) => {
    if (!msg || typeof msg !== 'object') return null;
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = String(msg.method || '');

    if (!method) return null;

    if (method === 'server/discover') {
        return hasId
            ? { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }
            : null;
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null;
    }

    if (method === 'ping') {
        return hasId ? { jsonrpc: '2.0', id: msg.id, result: {} } : null;
    }

    if (method === 'initialize') {
        return hasId
            ? {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    protocolVersion: String(msg.params?.protocolVersion || '2024-11-05'),
                    capabilities: {
                        tools: { listChanged: true },
                        resources: { listChanged: true }
                    },
                    serverInfo: {
                        name: 'rphub-image',
                        version: '1.0.0'
                    }
                }
            }
            : null;
    }

    if (method === 'tools/list') {
        const spec = getSpec();
        return hasId
            ? {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    tools: buildImageMcpToolsList(spec)
                }
            }
            : null;
    }

    if (method === 'resources/list') {
        const spec = getSpec();
        return hasId
            ? {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    resources: buildImageMcpResourcesList(spec)
                }
            }
            : null;
    }

    if (method === 'resources/templates/list') {
        const spec = getSpec();
        return hasId
            ? {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    resourceTemplates: buildImageMcpResourceTemplatesList(spec)
                }
            }
            : null;
    }

    if (method === 'resources/read') {
        const spec = getSpec();
        const uri = String(msg.params?.uri || '').trim();
        const out = await readImageMcpResource(spec, uri);
        if (out.error) {
            return hasId ? { jsonrpc: '2.0', id: msg.id, error: out.error } : null;
        }
        return hasId ? { jsonrpc: '2.0', id: msg.id, result: out.result } : null;
    }

    if (method === 'tools/call') {
        const spec = getSpec();
        const toolName = String(msg.params?.name || '').trim();
        const args = msg.params?.arguments && typeof msg.params.arguments === 'object'
            ? msg.params.arguments
            : {};
        let result;
        if (toolName === 'get_image_gen_spec') {
            result = formatImageSpecToolResult(spec, args);
        } else if (toolName === 'lookup_image_tags') {
            if (!spec || spec.enabled !== true || spec.tagLookupEnabled !== true) {
                result = {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: 'lookup_image_tags is disabled because automatic image generation or tag lookup is turned off in RP-Hub UI.'
                    }]
                };
            } else {
                result = await lookupImageTags({
                    spec,
                    query: args.query,
                    limit: args.limit
                });
            }
        } else {
            return hasId
                ? {
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32602, message: `Unknown tool: ${toolName}` }
                }
                : null;
        }
        return hasId ? { jsonrpc: '2.0', id: msg.id, result } : null;
    }

    return hasId
        ? { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } }
        : null;
};

const parseSpecArg = (argv = process.argv.slice(2)) => {
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--spec' && argv[i + 1]) return path.resolve(argv[i + 1]);
        if (argv[i].startsWith('--spec=')) return path.resolve(argv[i].slice('--spec='.length));
    }
    return String(process.env.RPHUB_ACP_IMAGE_SPEC || '').trim();
};

const startStdioServer = () => {
    const specPath = parseSpecArg();
    const write = (payload) => {
        if (!payload) return;
        process.stdout.write(`${JSON.stringify(payload)}\n`);
    };
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        } catch {
            return;
        }
        Promise.resolve(handleMcpJsonRpcRequest(msg, {
            getSpec: () => readSpecFile(specPath)
        }))
            .then((reply) => {
                if (reply) write(reply);
            })
            .catch((error) => {
                if (msg?.id !== undefined && msg?.id !== null) {
                    write({
                        jsonrpc: '2.0',
                        id: msg.id,
                        error: { code: -32603, message: String(error?.message || error) }
                    });
                }
            });
    });
};

const isMainModule = Boolean(process.argv[1])
    && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
    startStdioServer();
}
