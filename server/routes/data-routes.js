// 核心业务 CRUD、媒体文件隔离访问、Tag 代理与旧版数据迁移路由（全部强制绑定 req.user.id）。
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { buildCorsHeaders, getClientIp } from '../config.js';
import { readJsonBody, sendJson, sendSerializedJson } from '../http-utils.js';

const DANBOORU_TAGS_ENDPOINT = process.env.TAG_LOOKUP_DANBOORU_URL || 'https://danbooru.donmai.us/tags.json';
const SAFEBOORU_TAGS_ENDPOINT = process.env.TAG_LOOKUP_FALLBACK_URL || 'https://safebooru.org/index.php';
const DANBOORU_CATEGORY_NAMES = { 0: 'general', 1: 'artist', 3: 'copyright', 4: 'character', 5: 'meta' };

const fetchTagLookup = async (body) => {
    const query = String(body?.query || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!query) throw Object.assign(new Error('缺少 query'), { statusCode: 400 });
    const limit = Math.max(1, Math.min(20, Number(body?.limit) || 8));

    const fetchWithTimeout = async (targetUrl, headers) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
            return await fetch(targetUrl, { headers, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    };

    try {
        const u = new URL(DANBOORU_TAGS_ENDPOINT);
        u.searchParams.set('search[name_matches]', `*${query.replace(/\s+/g, '_')}*`);
        u.searchParams.set('search[order]', 'count');
        u.searchParams.set('limit', String(limit));
        const res = await fetchWithTimeout(u.href, { Accept: 'application/json', 'User-Agent': 'RP-Hub/2.0' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = JSON.parse(await res.text());
        return {
            source: 'danbooru',
            items: (Array.isArray(data) ? data : []).filter(i => i?.name).slice(0, limit).map((item, idx) => ({
                index: idx + 1,
                tag: String(item.name).replace(/_/g, ' '),
                category: DANBOORU_CATEGORY_NAMES[item.category] || String(item.category ?? ''),
                post_count: Number(item.post_count) || 0,
                sourceType: 'tag'
            }))
        };
    } catch {
        const u = new URL(SAFEBOORU_TAGS_ENDPOINT);
        u.searchParams.set('page', 'dapi');
        u.searchParams.set('s', 'tag');
        u.searchParams.set('q', 'index');
        u.searchParams.set('limit', String(limit));
        u.searchParams.set('name_pattern', `%${query.replace(/\s+/g, '_')}%`);
        const res = await fetchWithTimeout(u.href, { Accept: 'text/xml, application/xml', 'User-Agent': 'RP-Hub/2.0' });
        if (!res.ok) throw new Error(`Safebooru HTTP ${res.status}`);
        const xml = await res.text();
        const items = [];
        for (const match of xml.matchAll(/<tag\b([^>]*?)\/?>/g)) {
            const attrs = match[1] || '';
            const name = /\bname="([^"]*)"/.exec(attrs)?.[1] || '';
            if (!name) continue;
            items.push({
                index: items.length + 1,
                tag: name.replace(/_/g, ' '),
                category: DANBOORU_CATEGORY_NAMES[/\btype="(\d+)"/.exec(attrs)?.[1] || ''] || '',
                post_count: Number(/\bcount="(\d+)"/.exec(attrs)?.[1]) || 0,
                sourceType: 'tag'
            });
            if (items.length >= limit) break;
        }
        return { source: 'safebooru', items };
    }
};

export const createDataRoutesHandler = ({ config, dataRepo, usersRepo, eventBus }) => {
    // Cache only response bytes, never cookies or request-dependent CORS headers.
    // Keep at most eight 1 MiB entries per server, one revision per account.
    const summaries = new Map();
    const summaryResponse = (uid, revision) => {
        const cached = summaries.get(uid);
        summaries.delete(uid);
        if (cached?.revision === revision) {
            summaries.set(uid, cached);
            return cached.bytes;
        }
        const bytes = Buffer.from(JSON.stringify({
            ok: true, revision, characters: dataRepo.listCharacters(uid, { summary: true })
        }));
        if (bytes.length <= 1024 * 1024) {
            summaries.set(uid, { revision, bytes });
            if (summaries.size > 8) summaries.delete(summaries.keys().next().value);
        }
        return bytes;
    };
    const clientIdOf = (req) => String(req.headers['x-rphub-client-id'] || '').trim().slice(0, 80);

    const streamChat = (req, res, uid, scope, metadata, field) => {
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...buildCorsHeaders(req, config)
        });
        async function* encode() {
            yield JSON.stringify(metadata).slice(0, -1) + ',"' + field + '":[';
            for (const chunk of dataRepo.chatJsonChunks(uid, scope, metadata.revision)) {
                yield chunk;
                await yieldToIO();
            }
            yield ']}';
        }
        return pipeline(encode(), res);
    };

    return async (req, res, url, auth) => {
        const uid = auth.user.id;
        const clientId = clientIdOf(req);
        const p = url.pathname;

        // --- 1. 设置与脱敏凭据状态 ---
        if (p === '/v1/settings') {
            if (req.method === 'GET') {
                return sendJson(req, res, config, 200, { ok: true, ...dataRepo.getSettingsBundle(uid) });
            }
            if (req.method === 'PUT') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                if (body?.expectedUserId && body.expectedUserId !== uid) {
                    return sendJson(req, res, config, 409, { error: '登录账号已切换，请刷新后再保存设置' });
                }
                const expectedRev = req.headers['if-match'] ?? body?.expectedRevision ?? null;
                const saved = dataRepo.saveSettingsBundle(uid, body || {}, { expectedRevision: expectedRev });
                eventBus.publish(uid, { entity: 'settings', revision: saved.revision, imageCacheCount: saved.imageCacheCount },
                    { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, ...saved });
            }
        }

        // --- 2. 角色卡 ---
        if (p === '/v1/characters') {
            if (req.method === 'GET') {
                const revision = dataRepo.revisionOf(uid, 'cards');
                if (url.searchParams.get('mode') === 'summary') {
                    return sendSerializedJson(req, res, config, 200, summaryResponse(uid, revision));
                }
                return sendJson(req, res, config, 200, { ok: true, revision, characters: dataRepo.listCharacters(uid) });
            }
            if (req.method === 'PUT') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                const addedIds = [];
                const saved = dataRepo.replaceCharacters(uid, body?.characters ?? body, req.headers['if-match'], body?.order, addedIds);
                eventBus.publish(uid, { entity: 'characters', count: saved.count }, { excludeClientId: clientId, addedIds });
                if (url.searchParams.get('return') === 'minimal') {
                    return sendJson(req, res, config, 200, { ok: true, ...saved });
                }
                const returnSummary = url.searchParams.get('mode') === 'summary';
                return sendJson(req, res, config, 200, { ok: true, ...saved, characters: dataRepo.listCharacters(uid, { summary: returnSummary }) });
            }
            if (req.method === 'POST') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                dataRepo.checkRevision(uid, 'cards', '', req.headers['if-match']);
                const addedIds = [];
                const card = dataRepo.upsertCharacter(uid, body?.character ?? body, addedIds);
                eventBus.publish(uid, { entity: 'characters', uuid: card.uuid }, { excludeClientId: clientId, addedIds });
                return sendJson(req, res, config, 201, { ok: true, revision: dataRepo.revisionOf(uid, 'cards'), character: card });
            }
        }
        const charItemMatch = /^\/v1\/characters\/([^/]+)$/.exec(p);
        if (charItemMatch) {
            const uuid = decodeURIComponent(charItemMatch[1]);
            if (req.method === 'GET') {
                const character = dataRepo.getCharacter(uid, uuid);
                if (!character) return sendJson(req, res, config, 404, { ok: false, error: '角色卡不存在' });
                return sendJson(req, res, config, 200, { ok: true, character });
            }
            if (req.method === 'DELETE') {
                dataRepo.checkRevision(uid, 'cards', '', req.headers['if-match']);
                const deleted = dataRepo.deleteCharacter(uid, uuid);
                eventBus.publish(uid, { entity: 'characters', deletedUuid: uuid }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, revision: dataRepo.revisionOf(uid, 'cards'), deleted });
            }
        }

        // --- 3. 作用域数据（chat / classic_memories / branches）---
        const charSessionMatch = /^\/v1\/character-session\/([^/]+)$/.exec(p);
        if (charSessionMatch && req.method === 'GET') {
            const charUuid = decodeURIComponent(charSessionMatch[1]);
            const params = url.searchParams;
            const known = params.has('chatRevision') && params.has('chatLength') ? {
                scope: params.get('chatScope'), version: Number(params.get('chatRevision')), length: Number(params.get('chatLength')),
                memoryRevision: params.has('memoryRevision') ? Number(params.get('memoryRevision')) : null
            } : null;
            const session = dataRepo.getCharacterSession(uid, charUuid, known, { deferChat: true });
            if (!known && params.has('limit')) {
                const { messages, ...chatPage } = dataRepo.getChatMessagesPage(uid, session.scopeId, {
                    limit: Number(params.get('limit'))
                });
                return sendJson(req, res, config, 200, { ok: true, ...session, chat: messages, chatPage });
            }
            if (!session.chatDelta && !session.chat) {
                return streamChat(req, res, uid, session.scopeId, { ok: true, ...session }, 'chat');
            }
            return sendJson(req, res, config, 200, { ok: true, ...session });
        }
        if (req.method === 'GET' && p === '/v1/scoped-keys') {
            return sendJson(req, res, config, 200, { ok: true, keys: dataRepo.listScopedKeys(uid) });
        }
        const scopedMatch = /^\/v1\/scoped\/(chat|classic_memories|branches)\/(.+)$/.exec(p);
        if (scopedMatch) {
            const name = scopedMatch[1];
            const scopeId = decodeURIComponent(scopedMatch[2]).replace(/::branch::main$/, '');
            if (!scopeId || scopeId.split('::branch::').length > 2 || (name === 'branches' && scopeId.includes('::branch::')))
                return sendJson(req, res, config, 400, { ok: false, error: '无效的分支标识' });
            if (req.method === 'GET') {
                if (url.searchParams.get('mode') === 'revision') {
                    return sendJson(req, res, config, 200, { ok: true, revision: dataRepo.revisionOf(uid, name, scopeId) });
                }
                if (name === 'chat') {
                    const limitParam = url.searchParams.get('limit');
                    const beforeSeqParam = url.searchParams.get('beforeSeq');
                    if (limitParam !== null || beforeSeqParam !== null) {
                        const page = dataRepo.getChatMessagesPage(uid, scopeId, {
                            limit: limitParam ? Number(limitParam) : 60,
                            beforeSeq: beforeSeqParam !== null ? Number(beforeSeqParam) : null
                        });
                        return sendJson(req, res, config, 200, {
                            ok: true,
                            revision: dataRepo.revisionOf(uid, 'chat', scopeId), data: page.messages,
                            branchRevision: dataRepo.revisionOf(uid, 'branches', scopeId.split('::branch::')[0]),
                            memoryRevision: dataRepo.revisionOf(uid, 'classic_memories', scopeId),
                            total: page.total,
                            oldestSeq: page.oldestSeq,
                            hasMore: page.hasMore
                        });
                    }
                    return streamChat(req, res, uid, scopeId, { ok: true, revision: dataRepo.revisionOf(uid, 'chat', scopeId) }, 'data');
                }
                const data = name === 'classic_memories' ? dataRepo.getMemories(uid, scopeId)
                    : dataRepo.getBranchesState(uid, scopeId)?.data ?? null;
                return sendJson(req, res, config, 200, { ok: true, data, revision: dataRepo.revisionOf(uid, name, scopeId) });
            }
            if (req.method === 'PATCH' && name === 'branches') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                if (!body?.removal) return sendJson(req, res, config, 400, { error: '缺少待删除的分支' });
                const saved = dataRepo.saveBranchesState(uid, scopeId, body.data, req.headers['if-match'], body.removal);
                eventBus.publish(uid, { entity: name, scopeId }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, ...saved });
            }
            if (req.method === 'PATCH' && (name === 'chat' || name === 'classic_memories')) {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                if (body?.expectedUserId && body.expectedUserId !== uid) {
                    return sendJson(req, res, config, 409, { error: '登录账号已切换，请刷新后再保存' });
                }
                const save = name === 'chat' ? dataRepo.saveChatMessages : dataRepo.saveMemories;
                const saved = save(uid, scopeId, body, req.headers['if-match'], { incremental: true });
                if (saved.changed) eventBus.publish(uid, { entity: name, scopeId }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, ...saved });
            }
            if (req.method === 'PUT') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                // Switching can skip an unchanged chat PUT. Check its revision
                // alongside dependent writes without resending the full history.
                if (name !== 'chat' && body?.expectedChatRevision != null) {
                    const branch = name === 'branches' && body.data?.activeBranchId;
                    const chatScope = branch && branch !== 'main' ? scopeId + '::branch::' + branch : scopeId;
                    dataRepo.checkRevision(uid, 'chat', chatScope, body.expectedChatRevision);
                }
                let resMeta;
                if (name === 'chat') resMeta = dataRepo.saveChatMessages(uid, scopeId, body?.data ?? body, req.headers['if-match']);
                else if (name === 'classic_memories') resMeta = dataRepo.saveMemories(uid, scopeId, body?.data ?? body, req.headers['if-match']);
                else resMeta = dataRepo.saveBranchesState(uid, scopeId, body?.data ?? body, req.headers['if-match']);
                if (resMeta.changed !== false) eventBus.publish(uid, { entity: name, scopeId }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, ...resMeta });
            }
            if (req.method === 'DELETE') {
                const revision = dataRepo.deleteScopeData(uid, name, scopeId, req.headers['if-match']);
                eventBus.publish(uid, { entity: name, scopeId, deleted: true }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, revision });
            }
        }

        // --- 4. 集合类资产（世界书 / 正则 / UI 模板 / 活动工具 / 工坊）---
        const colMatch = /^\/v1\/collections\/([a-z_]+)$/.exec(p);
        if (colMatch) {
            const key = colMatch[1];
            if (req.method === 'GET') {
                return sendJson(req, res, config, 200, { ok: true, ...dataRepo.getCollection(uid, key) });
            }
            if (req.method === 'PUT') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                if (body?.expectedUserId && body.expectedUserId !== uid) {
                    return sendJson(req, res, config, 409, { error: '登录账号已切换，请刷新后再保存集合' });
                }
                const expectedRev = req.headers['if-match'] ?? body?.expectedRevision ?? null;
                const saved = dataRepo.saveCollection(uid, key, body?.data, { expectedRevision: expectedRev });
                eventBus.publish(uid, { entity: 'collection', key, revision: saved.revision }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, ...saved });
            }
        }

        // --- 5. 生图缓存 & Token 用量 ---
        if (p === '/v1/image-cache/stats' && req.method === 'GET') {
            return sendJson(req, res, config, 200, { ok: true, ...dataRepo.getImageCacheStats(uid) });
        }
        if (p === '/v1/image-cache/lookup' && req.method === 'POST') {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            if (body?.expectedUserId && body.expectedUserId !== uid) {
                return sendJson(req, res, config, 409, { error: '登录账号已切换，请返回原账号重试' });
            }
            const entries = dataRepo.lookupImageCacheEntries(uid, body?.keys);
            return sendJson(req, res, config, 200, { ok: true, entries });
        }
        if (p === '/v1/image-cache/version' && req.method === 'POST') {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            if (body?.expectedUserId !== uid) {
                return sendJson(req, res, config, 409, { error: '登录账号已切换，请刷新页面后再生图' });
            }
            return sendJson(req, res, config, 200, { ok: true, imageVersion: dataRepo.reserveImageVersion(uid) });
        }
        if (p === '/v1/image-cache/entry' && req.method === 'PUT') {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            if (body?.expectedUserId && body.expectedUserId !== uid) {
                return sendJson(req, res, config, 409, { error: '登录账号已切换，请返回原账号重试' });
            }
            const saved = dataRepo.upsertImageCacheEntry(uid, body?.key, body?.entry);
            if (!saved.skipped && !saved.superseded) {
                eventBus.publish(uid, { entity: 'image_cache', key: body.key, generatedAt: body.entry.generatedAt, imageVersion: body.entry.imageVersion },
                    { excludeClientId: clientId });
            }
            return sendJson(req, res, config, 200, { ok: true, ...saved });
        }
        if (p === '/v1/image-cache/prune' && req.method === 'POST') {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            // 裁剪会删除历史索引，旧页面未声明账号时也不能执行。
            if (body?.expectedUserId !== uid) {
                return sendJson(req, res, config, 409, { error: '无法确认当前账号，请刷新页面后重试' });
            }
            const saved = dataRepo.pruneImageCache(uid);
            return sendJson(req, res, config, 200, { ok: true, ...saved });
        }
        if (p === '/v1/image-cache') {
            if (req.method === 'GET') return sendJson(req, res, config, 200, { ok: true, data: dataRepo.getImageCache(uid) });
            if (req.method === 'PUT') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                const saved = dataRepo.saveImageCache(uid, body?.data ?? body);
                eventBus.publish(uid, { entity: 'image_cache' }, { excludeClientId: clientId });
                return sendJson(req, res, config, 200, { ok: true, ...saved });
            }
        }

        if (p === '/v1/usage') {
            if (req.method === 'GET') return sendJson(req, res, config, 200, { ok: true, data: dataRepo.getTokenUsageHistory(uid), generation: dataRepo.usageVersion(uid), owner: uid });
            if (req.method === 'PATCH' || req.method === 'PUT') {
                const body = await readJsonBody(req, config.maxJsonBodyBytes);
                const legacy = req.method === 'PUT';
                if (!legacy && body?.expectedUserId !== uid) {
                    return sendJson(req, res, config, 409, { error: '登录账号已切换，请刷新后重试' });
                }
                if (legacy ? !(body?.data ?? body)?.length : !Number.isSafeInteger(body?.generation)) {
                    return sendJson(req, res, config, 400, { error: '请刷新客户端后再操作用量记录' });
                }
                const saved = dataRepo.saveTokenUsageHistory(uid, body?.data ?? body, {
                    legacy, generation: legacy ? 0 : body.generation, clear: !legacy && body.clear === true
                });
                return sendJson(req, res, config, 200, { ok: true, ...saved });
            }
        }

        // --- 6. 媒体文件归档与按 user_id 强鉴权读取 ---
        if ((p === '/v1/files/images' || p === '/v1/images') && req.method === 'POST') {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            if (body?.expectedUserId && body.expectedUserId !== uid) {
                return sendJson(req, res, config, 409, { error: '登录账号已切换，请返回原账号重试' });
            }
            const saved = dataRepo.storeMediaFromDataUrl(uid, {
                kind: body?.kind === 'avatar' ? 'avatar' : 'generated_image',
                data: body?.data,
                meta: {
                    character: String(body?.character || '').slice(0, 200),
                    prompt: String(body?.prompt || '').slice(0, 2000),
                    model: String(body?.model || '').slice(0, 100),
                    size: String(body?.size || '').slice(0, 50)
                }
            });
            return sendJson(req, res, config, 200, { ok: true, ...saved, apiUrl: saved.url });
        }
        if ((p === '/v1/files/stats' || p === '/v1/images') && req.method === 'GET') {
            return sendJson(req, res, config, 200, { ok: true, ...dataRepo.getMediaStats(uid) });
        }
        const fileMatch = /^\/v1\/files\/([^/]+)$/.exec(p);
        if (fileMatch && req.method === 'GET') {
            const fileId = decodeURIComponent(fileMatch[1]);
            const file = dataRepo.getMediaFileForUser(uid, fileId);
            if (!file || !fs.existsSync(file.absPath)) {
                return sendJson(req, res, config, 404, { ok: false, error: '文件不存在或无权访问' });
            }
            const stat = fs.statSync(file.absPath);
            res.writeHead(200, {
                'Content-Type': file.mime || 'application/octet-stream',
                'Content-Length': stat.size,
                'Cache-Control': 'private, max-age=604800, immutable',
                'X-Content-Type-Options': 'nosniff',
                'Content-Security-Policy': "default-src 'none'; sandbox",
                ...buildCorsHeaders(req, config)
            });
            const stream = fs.createReadStream(file.absPath);
            stream.on('error', () => {
                if (!res.writableEnded) res.destroy();
            });
            stream.pipe(res);
            return true;
        }

        // --- 7. Tag 查询代理（需登录）---
        if (p === '/v1/tag-lookup' && req.method === 'POST') {
            const body = await readJsonBody(req, 32 * 1024);
            const result = await fetchTagLookup(body);
            return sendJson(req, res, config, 200, { ok: true, ...result });
        }

        return false;
    };
};
