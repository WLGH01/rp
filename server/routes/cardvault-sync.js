// CardVault <-> RP-Hub 服务端双向同步路由（通过 X-API-Key 恒定时间鉴权）。
// 暴露端点（兼容 Nginx 去前缀与直连两种路径）：
//   GET  /sync/events | /api/sync/events (SSE)
//   GET  /sync/list   | /api/sync/list
//   POST /sync/import | /api/sync/import
//   POST /sync/delete | /api/sync/delete

import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildCorsHeaders } from '../config.js';
import { readJsonBody, sendJson } from '../http-utils.js';

const SYNC_LIST_PATHS = new Set(['/sync/list', '/api/sync/list']);
const SYNC_IMPORT_PATHS = new Set(['/sync/import', '/api/sync/import']);
const SYNC_DELETE_PATHS = new Set(['/sync/delete', '/api/sync/delete']);

const timingSafeEqualString = (a, b) => {
    const left = Buffer.from(String(a || ''), 'utf8');
    const right = Buffer.from(String(b || ''), 'utf8');
    if (left.length === 0 || left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
};

const normalizePosition = (raw) => {
    const valid = ['system_top', 'global_note', 'before_char', 'after_char', 'at_depth', 'user_top', 'assistant_top'];
    const aliases = {
        before_character: 'before_char',
        after_character: 'after_char',
        character_top: 'before_char',
        character_bottom: 'after_char',
        an_top: 'global_note',
        author_note: 'global_note',
        an_bottom: 'global_note'
    };
    if (typeof raw === 'string') {
        const key = raw.toLowerCase().replace(/ /g, '_');
        const mapped = aliases[key] || key;
        if (valid.includes(mapped)) return mapped;
    } else if (typeof raw === 'number') {
        return ({ 0: 'before_char', 1: 'after_char', 2: 'global_note', 3: 'global_note', 4: 'at_depth' })[raw] || 'at_depth';
    }
    return 'before_char';
};

const normalizeWorldInfoEntry = (entry = {}) => {
    const merged = { ...entry };
    if (entry.extensions && typeof entry.extensions === 'object') {
        for (const [k, v] of Object.entries(entry.extensions)) {
            if (v !== undefined && v !== null) merged[k] = v;
        }
    }
    let keys = merged.keys ?? merged.key ?? [];
    if (typeof keys === 'string') {
        keys = keys.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    } else if (!Array.isArray(keys)) {
        keys = [];
    }
    return {
        comment: String(merged.comment || merged.name || ''),
        content: String(merged.content || ''),
        enabled: merged.enabled !== false && !merged.disabled && !merged.disable,
        scope: 'character',
        keys: keys.map(String),
        useRegex: Boolean(merged.use_regex ?? merged.useRegex ?? false),
        constant: Boolean(merged.constant ?? false),
        position: normalizePosition(merged.position),
        order: Number(merged.insertion_order ?? merged.order ?? 100) || 100,
        depth: Number(merged.depth ?? 4) || 4,
        scanDepth: merged.scan_depth ?? merged.scanDepth ?? null,
        probability: Number(merged.probability ?? 100) || 100,
        useProbability: merged.useProbability !== false && merged.use_probability !== false
    };
};

const normalizeRegexScript = (script = {}) => {
    let regex = String(script.regex || script.findRegex || script.find_regex || '');
    let flags = String(script.flags || script.regexFlags || 'g');
    if (regex.startsWith('/') && regex.lastIndexOf('/') > 0) {
        const lastSlash = regex.lastIndexOf('/');
        const possibleFlags = regex.slice(lastSlash + 1);
        if (/^[gimsuy]*$/.test(possibleFlags)) {
            flags = possibleFlags || 'g';
            regex = regex.slice(1, lastSlash);
        }
    }
    const placement = Array.isArray(script.placement)
        ? script.placement.map(Number).filter(v => Number.isFinite(v))
        : [1, 2];
    const enabled = script.disabled !== undefined ? !script.disabled : script.enabled !== false;
    return {
        id: String(script.id || crypto.randomUUID()),
        name: String(script.name || script.scriptName || script.script_name || 'Regex Script'),
        regex,
        flags: flags || 'g',
        replacement: String(script.replacement ?? script.replaceString ?? script.replace_string ?? ''),
        placement: placement.length ? placement : [2],
        markdownOnly: Boolean(script.markdownOnly),
        promptOnly: Boolean(script.markdownOnly ? false : script.promptOnly),
        runOnEdit: Boolean(script.runOnEdit),
        minDepth: script.minDepth ?? null,
        maxDepth: script.maxDepth ?? null,
        scope: 'character',
        enabled
    };
};

const toCardVaultItem = (char = {}) => {
    const worldEntries = Array.isArray(char.worldInfo)
        ? char.worldInfo.map(e => ({
            comment: e.comment || '',
            content: e.content || '',
            enabled: e.enabled !== false,
            keys: Array.isArray(e.keys) ? e.keys : [],
            use_regex: Boolean(e.useRegex),
            constant: Boolean(e.constant),
            position: e.position || 'before_char',
            insertion_order: Number(e.order ?? 100) || 100,
        }))
        : [];
    const regexScripts = Array.isArray(char.regexScripts)
        ? char.regexScripts.map(r => ({
            id: String(r.id || ''),
            scriptName: r.name || r.scriptName || '',
            findRegex: r.regex ? `/${r.regex}/${r.flags || 'g'}` : (r.findRegex || ''),
            replaceString: r.replacement ?? r.replaceString ?? '',
            placement: Array.isArray(r.placement) ? r.placement : [2],
            disabled: r.disabled !== undefined ? Boolean(r.disabled) : r.enabled === false,
            markdownOnly: Boolean(r.markdownOnly),
            promptOnly: Boolean(r.promptOnly),
            runOnEdit: Boolean(r.runOnEdit),
        }))
        : [];
    const tags = Array.isArray(char.tags) ? char.tags.map(String).filter(Boolean) : [];
    const altGreetings = Array.isArray(char.alternate_greetings)
        ? char.alternate_greetings.map(String).filter(s => s.trim().length > 0)
        : [];
    const rawAvatar = String(char.avatar || '').trim();
    const uuid = String(char.uuid || '');
    const hasAvatar = Boolean(rawAvatar);

    return {
        remote_id: uuid,
        card_id: char.cardvaultCardId ? String(char.cardvaultCardId) : undefined,
        name: String(char.name || '未命名角色'),
        has_avatar: hasAvatar,
        avatar_url: hasAvatar && uuid ? `/api/sync/avatar/${encodeURIComponent(uuid)}` : '',
        tags,
        card_data: {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: String(char.name || '未命名角色'),
                description: String(char.description || ''),
                personality: String(char.personality || ''),
                scenario: String(char.scenario || ''),
                first_mes: String(char.first_mes || ''),
                mes_example: String(char.mes_example || ''),
                creator: String(char.creator || ''),
                character_version: String(char.characterVersion || ''),
                creator_notes: String(char.creator_notes || ''),
                alternate_greetings: altGreetings,
                tags,
                extensions: {
                    regex_scripts: regexScripts
                },
                ...(worldEntries.length ? { character_book: { entries: worldEntries } } : {})
            }
        }
    };
};

export const createCardvaultSyncHandler = ({ config, dataRepo, usersRepo, eventBus }) => {
    const resolveTargetUser = () => {
        const users = usersRepo.listUsers();
        const activeUsers = users.filter(u => u.status === 'active');
        if (!activeUsers.length) return null;
        if (config.cardvaultSyncUser) {
            const matched = activeUsers.find(
                u => u.username === config.cardvaultSyncUser || u.id === config.cardvaultSyncUser
            );
            if (matched) return matched;
        }
        return activeUsers.find(u => u.role === 'admin') || activeUsers[0];
    };

    const getActiveSyncKey = () => String(
        usersRepo?.getSystemOption?.('cardvault_sync_api_key', '') || config.cardvaultSyncApiKey || ''
    ).trim();

    return async (req, res, url) => {
        const p = url.pathname;
        const isEvents = req.method === 'GET' && (p === '/sync/events' || p === '/api/sync/events');
        const isList = req.method === 'GET' && SYNC_LIST_PATHS.has(p);
        const isImport = req.method === 'POST' && SYNC_IMPORT_PATHS.has(p);
        const isDelete = req.method === 'POST' && SYNC_DELETE_PATHS.has(p);
        const avatarMatch = req.method === 'GET' ? /^\/(?:api\/)?sync\/avatar\/([^/?#]+)$/.exec(p) : null;

        if (!isEvents && !isList && !isImport && !isDelete && !avatarMatch) {
            return false;
        }

        const expectedKey = getActiveSyncKey();
        const providedKey = String(req.headers['x-api-key'] || '').trim();
        if (!expectedKey || !timingSafeEqualString(providedKey, expectedKey)) {
            return sendJson(req, res, config, 401, { ok: false, error: 'Invalid X-API-Key' });
        }

        const user = resolveTargetUser();
        if (!user) {
            return sendJson(req, res, config, 503, {
                ok: false,
                error: 'RP-Hub 尚未初始化任何活跃用户账号，请先在 RP-Hub 完成首次注册'
            });
        }

        if (isEvents) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store',
                'X-Accel-Buffering': 'no'
            });
            eventBus.subscribe(user.id, {
                res,
                onInventoryChange(change) {
                    if (!timingSafeEqualString(providedKey, getActiveSyncKey())
                        || resolveTargetUser()?.id !== user.id) return res.end();
                    res.write('data: ' + JSON.stringify(change) + '\n\n');
                }
            });
            res.write(': ready\n\n');
            return true;
        }

        if (avatarMatch) {
            const charUuid = decodeURIComponent(avatarMatch[1]);
            const char = dataRepo.getCharacter(user.id, charUuid);
            const rawAvatar = String(char?.avatar || '').trim();
            if (!char || !rawAvatar) {
                return sendJson(req, res, config, 404, { ok: false, error: 'Avatar not found' });
            }

            const fileMatch = /^(?:\/api)?\/v1\/files\/([^/?#]+)/.exec(rawAvatar);
            if (fileMatch) {
                const file = dataRepo.getMediaFileForUser(user.id, decodeURIComponent(fileMatch[1]));
                if (!file || !fs.existsSync(file.absPath)) {
                    return sendJson(req, res, config, 404, { ok: false, error: 'Avatar file missing' });
                }
                const stat = fs.statSync(file.absPath);
                res.writeHead(200, {
                    'Content-Type': file.mime || 'image/png',
                    'Content-Length': stat.size,
                    'Cache-Control': 'private, max-age=300',
                    'X-Content-Type-Options': 'nosniff',
                    ...buildCorsHeaders(req, config)
                });
                const stream = fs.createReadStream(file.absPath);
                stream.on('error', () => {
                    if (!res.writableEnded) res.destroy();
                });
                stream.pipe(res);
                return true;
            }

            const dataUrlMatch = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(rawAvatar);
            if (dataUrlMatch) {
                const buf = Buffer.from(dataUrlMatch[2].replace(/\s+/g, ''), 'base64');
                if (!buf.length) {
                    return sendJson(req, res, config, 404, { ok: false, error: 'Empty avatar data' });
                }
                res.writeHead(200, {
                    'Content-Type': dataUrlMatch[1].toLowerCase(),
                    'Content-Length': buf.length,
                    'Cache-Control': 'private, max-age=300',
                    'X-Content-Type-Options': 'nosniff',
                    ...buildCorsHeaders(req, config)
                });
                res.end(buf);
                return true;
            }

            return sendJson(req, res, config, 404, { ok: false, error: 'Unsupported avatar format' });
        }

        if (isList) {
            if (url.searchParams.get('inventory') === '1') {
                return sendJson(req, res, config, 200, {
                    ok: true, inventory: true, cards: dataRepo.characterInventory(user.id)
                });
            }
            const ids = [...new Set(url.searchParams.getAll('id'))];
            if (ids.length > 100) return sendJson(req, res, config, 400, { ok: false });
            const chars = ids.length
                ? ids.map(id => dataRepo.getCharacter(user.id, id)).filter(Boolean)
                : dataRepo.listCharacters(user.id);
            return sendJson(req, res, config, 200, {
                ok: true,
                partial: ids.length > 0,
                cards: chars.map(toCardVaultItem)
            });
        }

        if (isImport) {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            const rawCardData = body?.card_data && typeof body.card_data === 'object' ? body.card_data : {};
            const inner = rawCardData.data && typeof rawCardData.data === 'object' ? rawCardData.data : rawCardData;
            const incomingCardId = String(body?.card_id || '').trim();
            const incomingName = String(body?.name || inner.name || '').trim();

            const existingList = dataRepo.listCharacters(user.id);
            let matched = existingList.find(
                c => (incomingCardId && (c.cardvaultCardId === incomingCardId || c.uuid === incomingCardId))
            );
            if (!matched && incomingName) {
                const targetNameLower = incomingName.toLowerCase();
                matched = existingList.find(
                    c => String(c.name || '').trim().toLowerCase() === targetNameLower
                );
            }

            const worldRaw = inner.character_book || rawCardData.character_book || null;
            let worldList = [];
            if (Array.isArray(worldRaw?.entries)) worldList = worldRaw.entries;
            else if (worldRaw?.entries && typeof worldRaw.entries === 'object') worldList = Object.values(worldRaw.entries);
            else if (Array.isArray(worldRaw)) worldList = worldRaw;

            const regexRaw = inner.extensions?.regex_scripts || rawCardData.extensions?.regex_scripts || [];
            const altGreetings = Array.isArray(inner.alternate_greetings)
                ? inner.alternate_greetings.map(String).filter(s => s.trim().length > 0)
                : [];
            const tags = Array.isArray(body?.tags)
                ? body.tags.map(String).filter(Boolean)
                : Array.isArray(inner.tags)
                    ? inner.tags.map(String).filter(Boolean)
                    : [];

            const pngBase64 = typeof body?.png_base64 === 'string' ? body.png_base64.trim() : '';
            const nextAvatar = pngBase64
                ? (pngBase64.startsWith('data:') ? pngBase64 : `data:image/png;base64,${pngBase64}`)
                : (matched?.avatar || '');

            const uuid = matched?.uuid || crypto.randomUUID();
            const nextCard = {
                ...(matched || {}),
                uuid,
                ...(incomingCardId ? { cardvaultCardId: incomingCardId } : {}),
                name: (String(body?.name || inner.name || matched?.name || '未命名角色').trim() || '未命名角色').slice(0, 120),
                description: String(inner.description ?? matched?.description ?? ''),
                personality: String(inner.personality ?? matched?.personality ?? ''),
                scenario: String(inner.scenario ?? matched?.scenario ?? ''),
                first_mes: String(inner.first_mes ?? matched?.first_mes ?? ''),
                mes_example: String(inner.mes_example ?? matched?.mes_example ?? ''),
                alternate_greetings: altGreetings,
                creator: String(inner.creator ?? matched?.creator ?? ''),
                characterVersion: String(inner.character_version ?? matched?.characterVersion ?? ''),
                creator_notes: String(inner.creator_notes ?? matched?.creator_notes ?? ''),
                tags,
                avatar: nextAvatar,
                worldInfo: worldList.map(normalizeWorldInfoEntry),
                regexScripts: Array.isArray(regexRaw) ? regexRaw.map(normalizeRegexScript) : [],
                createdAt: matched?.createdAt || Date.now()
            };

            const saved = dataRepo.upsertCharacter(user.id, nextCard);
            eventBus?.publish(user.id, { entity: 'characters', uuid: saved.uuid });
            return sendJson(req, res, config, 200, {
                ok: true,
                remote_id: saved.uuid,
                name: saved.name
            });
        }

        if (isDelete) {
            const body = await readJsonBody(req, config.maxJsonBodyBytes);
            const remoteSet = new Set((Array.isArray(body?.remote_ids) ? body.remote_ids : []).map(String));
            const cardSet = new Set((Array.isArray(body?.card_ids) ? body.card_ids : []).map(String));
            const existingList = dataRepo.listCharacters(user.id);

            let deletedCount = 0;
            for (const c of existingList) {
                const uuid = String(c.uuid || '');
                const cvId = String(c.cardvaultCardId || '');
                if (remoteSet.has(uuid) || cardSet.has(uuid) || (cvId && cardSet.has(cvId))) {
                    if (dataRepo.deleteCharacter(user.id, uuid)) {
                        deletedCount += 1;
                        eventBus?.publish(user.id, { entity: 'characters', deletedUuid: uuid });
                    }
                }
            }

            return sendJson(req, res, config, 200, {
                ok: true,
                deleted_count: deletedCount
            });
        }

        return false;
    };
};
