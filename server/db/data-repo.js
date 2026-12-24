// 多租户核心业务数据访问层（严格按 user_id 隔离，杜绝 IDOR 越权）。
// 覆盖：用户设置（敏感凭据 AES-256-GCM 静态加密）、角色卡与头像文件剥离、
// 剧情分支/聊天消息/记忆总结、世界书/正则/模板/活动工具、生图归档与缓存、Token 用量与旧数据迁移。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runTransaction } from './database.js';
import {
    applyClearSecrets,
    buildMaskedSecretSummary,
    decryptJson,
    encryptJson,
    hydrateClientDirectSecrets,
    splitSettingsAndSecrets
} from '../security/crypto.js';

const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;
const EXT_BY_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'image/svg+xml': 'svg'
};

const safeJsonParse = (raw, fallback) => {
    try { return JSON.parse(raw); } catch { return fallback; }
};

export const ALLOWED_COLLECTIONS = new Set([
    'worldinfo',
    'global_worldinfo',
    'regex',
    'global_regex',
    'global_ui_templates',
    'active_tools',
    'chargen',
    'local_prefs'
]);

export const createDataRepo = (db, config) => {
    const userDir = (userId) => path.join(config.usersDir, String(userId));

    // 预处理语句缓存：同一 SQLite 连接上复用 compiled Statement，避免每次请求重复解析 SQL。
    const stmtCache = new Map();
    const prep = (sql) => {
        let stmt = stmtCache.get(sql);
        if (!stmt) {
            stmt = db.prepare(sql);
            stmtCache.set(sql, stmt);
        }
        return stmt;
    };

    const getUserMediaUsageBytes = (userId) => {
        const row = prep('SELECT COALESCE(SUM(bytes), 0) AS total FROM media_files WHERE user_id = ?').get(String(userId));
        return Number(row?.total) || 0;
    };

    const getUserQuotaBytes = (userId) => {
        const row = prep('SELECT storage_quota_mb FROM users WHERE id = ?').get(String(userId));
        const mb = Number(row?.storage_quota_mb ?? config.defaultStorageQuotaMb);
        return mb * 1024 * 1024;
    };

    /**
     * 将 base64 / data URL 落盘到 `<DATA_DIR>/users/<userId>/<kind>/`，并按内容 SHA-256 去重。
     * 返回 `{ id, url, sha256, mime, bytes, deduplicated }`。
     */
    const storeMediaFromDataUrl = (userId, { kind = 'generated_image', data, meta = {}, maxBytes = 32 * 1024 * 1024 }) => {
        const uid = String(userId || '');
        const raw = String(data || '').trim();
        let mime = 'image/png';
        let b64 = raw;
        const match = DATA_URL_RE.exec(raw);
        if (match) {
            mime = match[1].toLowerCase();
            b64 = match[2].replace(/\s+/g, '');
        } else {
            b64 = raw.replace(/\s+/g, '');
        }
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length) throw Object.assign(new Error('图片数据为空'), { statusCode: 400 });
        if (buf.length > maxBytes) throw Object.assign(new Error('单张图片超过体积上限'), { statusCode: 413 });

        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        const existing = db.prepare('SELECT * FROM media_files WHERE user_id = ? AND kind = ? AND sha256 = ?')
            .get(uid, kind, sha256);
        if (existing) {
            return {
                id: existing.id,
                url: `/api/v1/files/${existing.id}`,
                sha256: existing.sha256,
                mime: existing.mime,
                bytes: Number(existing.bytes),
                deduplicated: true
            };
        }

        const quotaBytes = getUserQuotaBytes(uid);
        if (quotaBytes > 0 && getUserMediaUsageBytes(uid) + buf.length > quotaBytes) {
            throw Object.assign(new Error(`超出账号存储配额（${Math.round(quotaBytes / 1048576)}MB）`), { statusCode: 413 });
        }

        const ext = EXT_BY_MIME[mime] || 'png';
        const subFolder = kind === 'avatar' ? 'avatars' : path.join('images', new Date().toISOString().slice(0, 10));
        const absDir = path.join(userDir(uid), subFolder);
        fs.mkdirSync(absDir, { recursive: true });
        const fileName = `${sha256.slice(0, 20)}.${ext}`;
        const absPath = path.join(absDir, fileName);
        if (!fs.existsSync(absPath)) fs.writeFileSync(absPath, buf);

        const relPath = path.relative(config.dataDir, absPath).replaceAll('\\', '/');
        const id = crypto.randomUUID();
        const now = Date.now();
        try {
            db.prepare(`
                INSERT INTO media_files (id, user_id, kind, sha256, rel_path, mime, bytes, meta_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, uid, kind, sha256, relPath, mime, buf.length, JSON.stringify(meta || {}), now);
        } catch (err) {
            // 并发上传同一图片命中 UNIQUE(user_id, kind, sha256) 时，回查已有记录优雅去重
            const dup = db.prepare('SELECT * FROM media_files WHERE user_id = ? AND kind = ? AND sha256 = ?')
                .get(uid, kind, sha256);
            if (dup) {
                return {
                    id: dup.id,
                    url: `/api/v1/files/${dup.id}`,
                    sha256: dup.sha256,
                    mime: dup.mime,
                    bytes: Number(dup.bytes),
                    deduplicated: true
                };
            }
            throw err;
        }

        return {
            id,
            url: `/api/v1/files/${id}`,
            sha256,
            mime,
            bytes: buf.length,
            deduplicated: false
        };
    };

    const getMediaFileForUser = (userId, fileId) => {
        const row = db.prepare('SELECT * FROM media_files WHERE id = ? AND user_id = ?')
            .get(String(fileId || ''), String(userId || ''));
        if (!row) return null;
        const absPath = path.resolve(config.dataDir, row.rel_path);
        const safeRoot = path.resolve(userDir(userId));
        if (!absPath.startsWith(safeRoot + path.sep) && absPath !== safeRoot) return null;
        return { ...row, absPath };
    };

    const getMediaStats = (userId) => {
        const row = db.prepare(`
            SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes, MAX(created_at) AS latest
            FROM media_files WHERE user_id = ? AND kind = 'generated_image'
        `).get(String(userId));
        const totalBytes = getUserMediaUsageBytes(userId);
        const quotaBytes = getUserQuotaBytes(userId);
        return {
            count: Number(row?.count) || 0,
            bytes: Number(row?.bytes) || 0,
            totalBytes,
            quotaBytes,
            remainingBytes: quotaBytes > 0 ? Math.max(0, quotaBytes - totalBytes) : null,
            latest: row?.latest ? new Date(Number(row.latest)).toISOString() : null
        };
    };

    // --- 1. 设置与加密凭据 ---
    const ensureSettingsRow = (userId) => {
        const uid = String(userId);
        let row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(uid);
        if (!row) {
            const now = Date.now();
            db.prepare("INSERT OR IGNORE INTO user_settings (user_id, settings_json, secrets_encrypted, updated_at) VALUES (?, '{}', '', ?)").run(uid, now);
            row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(uid);
        }
        return row;
    };

    const getDecryptedSecrets = (userId) => {
        const row = ensureSettingsRow(userId);
        return decryptJson(row.secrets_encrypted, config.secretKey);
    };

    const getSettingsBundle = (userId) => {
        const row = ensureSettingsRow(userId);
        const secrets = decryptJson(row.secrets_encrypted, config.secretKey);
        return {
            settings: hydrateClientDirectSecrets(safeJsonParse(row.settings_json, {}), secrets),
            secretStatus: buildMaskedSecretSummary(secrets),
            memorySettings: safeJsonParse(row.memory_settings_json, {}),
            worldinfoSettings: safeJsonParse(row.worldinfo_settings_json, {}),
            userPersona: safeJsonParse(row.user_persona_json, {}),
            userProfiles: safeJsonParse(row.user_profiles_json, []),
            activeProfileId: row.active_profile_id || '',
            lastActiveCharUuid: row.last_active_char_uuid || '',
            revision: Number(row.revision) || 1,
            updatedAt: Number(row.updated_at) || 0
        };
    };

    const imageLimit = value => Math.max(100, Math.min(200000, Math.round(Number(value) || 20000)));
    const storedImageLimit = uid => imageLimit(prep(
        "SELECT json_extract(settings_json, '$.imageCacheMaxEntries') AS cap FROM user_settings WHERE user_id = ?"
    ).get(uid)?.cap);

    const saveSettingsBundle = (userId, payload = {}, { expectedRevision = null } = {}) => {
        const uid = String(userId);
        return runTransaction(db, () => {
            const row = ensureSettingsRow(uid);
            const currentRev = Number(row.revision) || 1;
            if (expectedRevision !== null && Number.isFinite(Number(expectedRevision)) && Number(expectedRevision) !== currentRev) {
                throw Object.assign(new Error('设置已被另一台设备更新，请刷新后重试'), {
                    statusCode: 409,
                    currentRevision: currentRev
                });
            }

            const existingSecrets = decryptJson(row.secrets_encrypted, config.secretKey);
            let nextSettingsJson = row.settings_json;
            let nextSecrets = existingSecrets;
            let changedLimit;

            if (payload.settings !== undefined) {
                const { publicSettings, secrets } = splitSettingsAndSecrets(payload.settings, existingSecrets);
                // 老客户端和只写部分设置的工具不能隐式重置保留上限。
                const previousLimit = storedImageLimit(uid);
                if (publicSettings.imageCacheMaxEntries === undefined) {
                    if (previousLimit !== 20000) publicSettings.imageCacheMaxEntries = previousLimit;
                } else {
                    publicSettings.imageCacheMaxEntries = imageLimit(publicSettings.imageCacheMaxEntries);
                    if (previousLimit !== publicSettings.imageCacheMaxEntries) {
                        if (payload.expectedUserId !== uid || Number(expectedRevision) !== currentRev) {
                            throw Object.assign(new Error('请刷新账号设置后再修改历史图上限'), { statusCode: 409, currentRevision: currentRev });
                        }
                        changedLimit = publicSettings.imageCacheMaxEntries;
                    }
                }
                nextSettingsJson = JSON.stringify(publicSettings);
                nextSecrets = secrets;
            }
            if (Array.isArray(payload.clearSecrets) && payload.clearSecrets.length) {
                nextSecrets = applyClearSecrets(nextSecrets, payload.clearSecrets);
            }

            const nextEncrypted = encryptJson(nextSecrets, config.secretKey);
            const nextMemory = payload.memorySettings !== undefined ? JSON.stringify(payload.memorySettings || {}) : row.memory_settings_json;
            const nextWi = payload.worldinfoSettings !== undefined ? JSON.stringify(payload.worldinfoSettings || {}) : row.worldinfo_settings_json;
            const nextPersona = payload.userPersona !== undefined ? JSON.stringify(payload.userPersona || {}) : row.user_persona_json;
            const nextProfiles = payload.userProfiles !== undefined ? JSON.stringify(Array.isArray(payload.userProfiles) ? payload.userProfiles : []) : row.user_profiles_json;
            const nextActiveProfile = payload.activeProfileId !== undefined ? String(payload.activeProfileId || '') : row.active_profile_id;
            const nextLastChar = payload.lastActiveCharUuid !== undefined ? String(payload.lastActiveCharUuid || '') : row.last_active_char_uuid;
            const nextRev = currentRev + 1;
            const now = Date.now();

            db.prepare(`
                UPDATE user_settings
                SET settings_json = ?, secrets_encrypted = ?, memory_settings_json = ?,
                    worldinfo_settings_json = ?, user_persona_json = ?, user_profiles_json = ?,
                    active_profile_id = ?, last_active_char_uuid = ?, revision = ?, updated_at = ?
                WHERE user_id = ?
            `).run(nextSettingsJson, nextEncrypted, nextMemory, nextWi, nextPersona, nextProfiles, nextActiveProfile, nextLastChar, nextRev, now, uid);

            // 调整上限与保存设置一起提交，失败时两者同时回滚。
            const cache = changedLimit ? trimImageCache(uid, changedLimit) : undefined;
            return {
                imageCacheCount: cache?.count,
                revision: nextRev,
                updatedAt: now,
                secretStatus: buildMaskedSecretSummary(nextSecrets)
            };
        });
    };

    // --- 2. 角色卡（自动剥离 base64 头像到用户目录）---
    const extractAvatarForCard = (userId, card) => {
        if (!card || typeof card !== 'object') return { card: {}, avatarFile: '' };
        const copy = JSON.parse(JSON.stringify(card));
        const rawAvatar = String(copy.avatar || '');
        if (DATA_URL_RE.test(rawAvatar)) {
            try {
                const stored = storeMediaFromDataUrl(userId, {
                    kind: 'avatar',
                    data: rawAvatar,
                    meta: { character: String(copy.name || '').slice(0, 120) },
                    maxBytes: 12 * 1024 * 1024
                });
                copy.avatar = stored.url;
                return { card: copy, avatarFile: stored.id };
            } catch {
                // 配额满或异常时降级保留
            }
        }
        return { card: copy, avatarFile: String(copy.avatar || '') };
    };

    const normalizeCardRating = (value) => {
        const rating = Number(value);
        if (!Number.isFinite(rating) || rating <= 0) return 0;
        return Math.min(10, Math.round(rating * 10) / 10);
    };

    const normalizeCardTags = (raw) => {
        const list = Array.isArray(raw)
            ? raw
            : (typeof raw === 'string' ? raw.split(/[,，\n#]/) : []);
        const seen = new Set();
        const out = [];
        for (const item of list) {
            const tag = String(item ?? '').trim().replace(/\s+/g, ' ').slice(0, 24);
            if (!tag) continue;
            const key = tag.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(tag);
            if (out.length >= 20) break;
        }
        return out;
    };

    const normalizeCardCategory = (raw) => {
        const clean = String(raw ?? '').trim().replace(/\s+/g, ' ');
        if (!clean || clean === '__uncategorized__') return '';
        return clean.slice(0, 24);
    };

    const buildCardFingerprint = (src = {}, row = {}) => [
        String(src.name || row.name || '').trim().toLowerCase(),
        String(src.first_mes || '').trim().slice(0, 160)
    ].join('\u0000');

    const normalizeCardMetaFields = (candidate) => {
        delete candidate._summary;
        delete candidate.descriptionPreview;
        delete candidate.worldInfoCount;
        delete candidate.regexCount;
        delete candidate.uiTemplateCount;
        delete candidate.fingerprint;
        if (candidate.rating !== undefined) {
            const normalizedRating = normalizeCardRating(candidate.rating);
            if (normalizedRating > 0) candidate.rating = normalizedRating;
            else delete candidate.rating;
        }
        if (candidate.tags !== undefined) {
            const normalizedTags = normalizeCardTags(candidate.tags);
            if (normalizedTags.length) candidate.tags = normalizedTags;
            else delete candidate.tags;
        }
        if (candidate.category !== undefined) {
            const normalizedCategory = normalizeCardCategory(candidate.category);
            if (normalizedCategory) candidate.category = normalizedCategory;
            else delete candidate.category;
        }
        if (candidate.favoriteAt !== undefined) {
            const favTime = Number(candidate.favoriteAt);
            if (Number.isFinite(favTime) && favTime > 0) {
                candidate.favoriteAt = favTime;
            } else {
                delete candidate.favoriteAt;
                delete candidate.isFavorite;
                delete candidate.favorite;
            }
        }
        return candidate;
    };

    const buildCharacterSummary = (card = {}, row = {}) => {
        const src = card && typeof card === 'object' ? card : {};
        const worldInfoCount = Array.isArray(src.worldInfo)
            ? src.worldInfo.length
            : (Number(src.worldInfoCount) || 0);
        const regexCount = Array.isArray(src.regexScripts)
            ? src.regexScripts.length
            : (Number(src.regexCount) || 0);
        const uiTemplateCount = Array.isArray(src.uiTemplates)
            ? src.uiTemplates.length
            : (Number(src.uiTemplateCount) || 0);
        const summary = {
            uuid: row.uuid || src.uuid,
            name: src.name || row.name || '未命名角色',
            avatar: src.avatar || '',
            createdAt: src.createdAt || row.updated_at || Date.now(),
            worldInfoCount,
            regexCount,
            uiTemplateCount,
            fingerprint: buildCardFingerprint(src, row),
            _summary: true
        };
        if (src.isFavorite !== undefined) summary.isFavorite = src.isFavorite;
        if (src.favorite !== undefined) summary.favorite = src.favorite;
        if (src.favoriteAt !== undefined) summary.favoriteAt = src.favoriteAt;
        const rating = normalizeCardRating(src.rating);
        if (rating > 0) summary.rating = rating;
        const normalizedTags = normalizeCardTags(src.tags);
        if (normalizedTags.length) summary.tags = normalizedTags;
        if (src.creator) summary.creator = src.creator;
        if (src.characterVersion) summary.characterVersion = src.characterVersion;
        const normalizedCategory = normalizeCardCategory(src.category);
        if (normalizedCategory) summary.category = normalizedCategory;
        if (src.pinned !== undefined) summary.pinned = src.pinned;
        if (Array.isArray(src.recentGenerationTimes) && src.recentGenerationTimes.length) {
            summary.recentGenerationTimes = src.recentGenerationTimes;
        }
        const previewSource = src.descriptionPreview || src.description || '';
        if (previewSource) summary.descriptionPreview = String(previewSource).slice(0, 200);
        return summary;
    };

    const mergeSummaryIntoExistingCard = (existingCard = {}, summaryCard = {}) => {
        const base = existingCard && typeof existingCard === 'object' ? { ...existingCard } : {};
        const patchKeys = [
            'name', 'avatar', 'isFavorite', 'favorite', 'favoriteAt',
            'createdAt', 'creator', 'characterVersion',
            'pinned', 'recentGenerationTimes'
        ];
        for (const key of patchKeys) {
            if (summaryCard[key] !== undefined) base[key] = summaryCard[key];
        }
        if (summaryCard.tags !== undefined) {
            const nextTags = normalizeCardTags(summaryCard.tags);
            if (nextTags.length) base.tags = nextTags;
            else delete base.tags;
        }
        if (summaryCard.category !== undefined) {
            const nextCategory = normalizeCardCategory(summaryCard.category);
            if (nextCategory) base.category = nextCategory;
            else delete base.category;
        }
        if (summaryCard.rating !== undefined) {
            const nextRating = normalizeCardRating(summaryCard.rating);
            if (nextRating > 0) {
                base.rating = nextRating;
            } else {
                delete base.rating;
            }
        }
        return normalizeCardMetaFields(base);
    };

    const characterInventory = userId => prep(
        'SELECT uuid AS remote_id, name FROM characters WHERE user_id = ?'
    ).all(String(userId));

    const listCharacters = (userId, { summary = false } = {}) => Array.from(prep(`
        SELECT uuid, name, avatar_file, card_json, is_favorite, sort_order, updated_at
        FROM characters WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC
    `).iterate(String(userId)), row => {
        const card = safeJsonParse(row.card_json, {});
        if (summary) return buildCharacterSummary(card, row);
        return { ...card, uuid: row.uuid, name: card.name || row.name };
    });

    const getCharacter = (userId, charUuid) => {
        const uid = String(userId);
        const uuid = String(charUuid || '').trim();
        if (!uuid) return null;
        const row = db.prepare(`
            SELECT uuid, name, avatar_file, card_json, is_favorite, sort_order, updated_at
            FROM characters WHERE user_id = ? AND uuid = ?
        `).get(uid, uuid);
        if (!row) return null;
        const card = safeJsonParse(row.card_json, {});
        return { ...card, uuid: row.uuid, name: card.name || row.name };
    };

    const revisionOf = (uid, kind, scope = '') => prep(
        'SELECT revision FROM sync_revisions WHERE user_id=? AND kind=? AND scope=?'
    ).get(String(uid), kind, scope)?.revision ?? 0;
    const checkRevision = (uid, kind, scope, expected) => {
        const currentRevision = revisionOf(uid, kind, scope);
        if (String(expected ?? 0) !== String(currentRevision)) {
            throw Object.assign(new Error('数据已在其他设备更新，请保留本地修改并刷新后重试'), { statusCode: 409, currentRevision });
        }
    };
    const bumpChat = (uid, scope) => prep(`
        INSERT INTO sync_revisions VALUES (?, 'chat', ?, 1)
        ON CONFLICT(user_id, kind, scope) DO UPDATE SET revision = revision + 1
        RETURNING revision
    `).get(uid, scope).revision;
    const invalid = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
    const isRecord = item => item && typeof item === 'object' && !Array.isArray(item);
    const replaceCharacters = (userId, list, expected, order, addedIds) => {
        const uid = String(userId);
        if (!Array.isArray(list) || list.some(c => !isRecord(c) || typeof c.uuid !== 'string' || !c.uuid.trim() || c.uuid !== c.uuid.trim())
            || new Set(list.map(c => c.uuid)).size !== list.length) invalid('角色列表需要有效且唯一的 uuid');
        const positions = new Map(Array.isArray(order) ? order.map((id, i) => [id, i]) : []);
        const now = Date.now();
        return runTransaction(db, () => {
            checkRevision(uid, 'cards', '', expected);
            list.forEach((rawCard, index) => {
                const uuid = rawCard.uuid;
                const idx = positions.get(uuid) ?? index;
                const existing = db.prepare('SELECT id, card_json FROM characters WHERE user_id = ? AND uuid = ?').get(uid, uuid);
                const candidate = normalizeCardMetaFields((rawCard._summary && existing)
                    ? mergeSummaryIntoExistingCard(safeJsonParse(existing.card_json, {}), rawCard)
                    : { ...rawCard });
                const { card, avatarFile } = extractAvatarForCard(uid, { ...candidate, uuid });
                const name = String(card.name || '未命名角色').slice(0, 120);
                const isFav = (Number(card.favoriteAt) > 0 || card.isFavorite || card.favorite) ? 1 : 0;
                if (existing) {
                    db.prepare(`
                        UPDATE characters SET name = ?, avatar_file = ?, card_json = ?, is_favorite = ?, sort_order = ?, updated_at = ?
                        WHERE id = ? AND user_id = ?
                    `).run(name, avatarFile, JSON.stringify(card), isFav, idx, now, existing.id, uid);
                } else {
                    addedIds?.push(uuid);
                    db.prepare(`
                        INSERT INTO characters (id, user_id, uuid, name, avatar_file, card_json, is_favorite, sort_order, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(crypto.randomUUID(), uid, uuid, name, avatarFile, JSON.stringify(card), isFav, idx, now, now);
                }
            });

            // Missing cards are never deletions. Only DELETE removes a card and its history.
            return { count: list.length, updatedAt: now, revision: revisionOf(uid, 'cards') };
        });
    };

    const upsertCharacter = (userId, rawCard, addedIds) => {
        const uid = String(userId);
        if (!isRecord(rawCard) || (!rawCard.uuid && !rawCard.name)) invalid('角色卡格式错误');
        const uuid = String(rawCard.uuid || crypto.randomUUID()).trim();
        if (!uuid) invalid('角色标识不能为空');
        const existing = db.prepare('SELECT id, sort_order, card_json FROM characters WHERE user_id = ? AND uuid = ?').get(uid, uuid);
        const candidate = normalizeCardMetaFields((rawCard?._summary && existing)
            ? mergeSummaryIntoExistingCard(safeJsonParse(existing.card_json, {}), rawCard)
            : { ...(rawCard || {}) });
        const { card, avatarFile } = extractAvatarForCard(uid, { ...candidate, uuid });
        const name = String(card.name || '未命名角色').slice(0, 120);
        const isFav = (Number(card.favoriteAt) > 0 || card.isFavorite || card.favorite) ? 1 : 0;
        const now = Date.now();
        if (existing) {
            db.prepare(`
                UPDATE characters SET name = ?, avatar_file = ?, card_json = ?, is_favorite = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `).run(name, avatarFile, JSON.stringify(card), isFav, now, existing.id, uid);
        } else {
            addedIds?.push(uuid);
            const maxSort = Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM characters WHERE user_id = ?').get(uid)?.m);
            db.prepare(`
                INSERT INTO characters (id, user_id, uuid, name, avatar_file, card_json, is_favorite, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(crypto.randomUUID(), uid, uuid, name, avatarFile, JSON.stringify(card), isFav, maxSort + 1, now, now);
        }
        return card;
    };

    const deleteCharacter = (userId, charUuid) => {
        const uid = String(userId);
        const uuid = String(charUuid || '');
        return runTransaction(db, () => {
            const res = db.prepare('DELETE FROM characters WHERE user_id = ? AND uuid = ?').run(uid, uuid);
            if (!res.changes) return false;
            db.prepare(`UPDATE sync_revisions SET revision = revision + 1 WHERE user_id=? AND kind='chat'
                AND (scope=? OR instr(scope, ? || '::branch::')=1)`).run(uid, uuid, uuid);
            db.prepare('DELETE FROM story_branches WHERE user_id = ? AND character_uuid = ?').run(uid, uuid);
            db.prepare('DELETE FROM chat_messages WHERE user_id = ? AND character_uuid = ?').run(uid, uuid);
            db.prepare('DELETE FROM memories WHERE user_id = ? AND character_uuid = ?').run(uid, uuid);
            return Number(res.changes) > 0;
        });
    };

    // --- 3. 剧情分支 / 聊天消息 / 记忆 ---
    const getBranchesState = (userId, characterUuid) => {
        const row = db.prepare(`
            SELECT meta_json, revision, updated_at FROM story_branches
            WHERE user_id = ? AND character_uuid = ? AND branch_id = '__state__'
        `).get(String(userId), String(characterUuid));
        if (!row) return null;
        return { data: safeJsonParse(row.meta_json, null), revision: Number(row.revision) || 1, updatedAt: Number(row.updated_at) || 0 };
    };

    const saveBranchesState = (userId, characterUuid, stateData) => {
        const uid = String(userId);
        const cid = String(characterUuid);
        const now = Date.now();
        const existing = db.prepare(`
            SELECT id, revision FROM story_branches
            WHERE user_id = ? AND character_uuid = ? AND branch_id = '__state__'
        `).get(uid, cid);
        if (existing) {
            const nextRev = (Number(existing.revision) || 1) + 1;
            db.prepare('UPDATE story_branches SET meta_json = ?, revision = ?, updated_at = ? WHERE id = ? AND user_id = ?')
                .run(JSON.stringify(stateData ?? null), nextRev, now, existing.id, uid);
            return { revision: nextRev, updatedAt: now };
        }
        db.prepare(`
            INSERT INTO story_branches (id, user_id, character_uuid, branch_id, parent_id, name, meta_json, is_active, revision, created_at, updated_at)
            VALUES (?, ?, ?, '__state__', '', 'state', ?, 1, 1, ?, ?)
        `).run(crypto.randomUUID(), uid, cid, JSON.stringify(stateData ?? null), now, now);
        return { revision: 1, updatedAt: now };
    };

    const mapChatRow = (row) => {
        const meta = safeJsonParse(row.meta_json, {});
        return {
            ...meta,
            id: meta.id || row.id,
            role: row.role,
            name: row.name || undefined,
            content: row.content,
            ...(row.reasoning ? { reasoning: row.reasoning } : {})
        };
    };

    const getChatMessages = (userId, scopeId) => {
        const [charUuid, branchId = 'main'] = String(scopeId || '').split('::branch::');
        const rows = prep(`
            SELECT id, role, name, content, reasoning, meta_json, created_at
            FROM chat_messages
            WHERE user_id = ? AND character_uuid = ? AND branch_id = ?
            ORDER BY seq ASC
        `).iterate(String(userId), charUuid, branchId);
        return Array.from(rows, mapChatRow);
    };

    const getChatMessagesPage = (userId, scopeId, { limit = 60, beforeSeq = null } = {}) => {
        const uid = String(userId);
        const [charUuid, branchId = 'main'] = String(scopeId || '').split('::branch::');
        const cap = Math.max(1, Math.min(500, Number(limit) || 60));
        const total = Number(prep(`
            SELECT COUNT(*) AS cnt FROM chat_messages
            WHERE user_id = ? AND character_uuid = ? AND branch_id = ?
        `).get(uid, charUuid, branchId)?.cnt) || 0;

        const hasCursor = beforeSeq !== null && beforeSeq !== undefined && Number.isFinite(Number(beforeSeq));
        const rowsDesc = hasCursor
            ? prep(`
                SELECT id, seq, role, name, content, reasoning, meta_json, created_at
                FROM chat_messages
                WHERE user_id = ? AND character_uuid = ? AND branch_id = ? AND seq < ?
                ORDER BY seq DESC
                LIMIT ?
            `).all(uid, charUuid, branchId, Number(beforeSeq), cap)
            : prep(`
                SELECT id, seq, role, name, content, reasoning, meta_json, created_at
                FROM chat_messages
                WHERE user_id = ? AND character_uuid = ? AND branch_id = ?
                ORDER BY seq DESC
                LIMIT ?
            `).all(uid, charUuid, branchId, cap);

        rowsDesc.reverse();
        const oldestSeq = rowsDesc.length ? Number(rowsDesc[0].seq) : 0;
        return {
            messages: rowsDesc.map(mapChatRow),
            total,
            oldestSeq,
            hasMore: rowsDesc.length > 0 && oldestSeq > 0
        };
    };

    // 增量差异写入聊天消息：仅 UPDATE 变化行、INSERT 新增行、DELETE 截断尾部，避免每次保存全表 DELETE + 重插。
    const saveChatMessages = (userId, scopeId, messages, expected) => {
        if (!Array.isArray(messages) || messages.some(m => !isRecord(m) || !('content' in m || 'role' in m))) invalid('聊天记录格式错误');
        const uid = String(userId);
        const [charUuid, branchId = 'main'] = String(scopeId || '').split('::branch::');
        const list = messages;
        const now = Date.now();

        return runTransaction(db, () => {
            checkRevision(uid, 'chat', scopeId, expected);
            // 利用 idx_messages_scope 逐条比对，避免把整份旧聊天和元数据再复制到 JS 堆。
            const compareStmt = prep(`
                SELECT id, (role = ? AND name = ? AND content = ? AND reasoning = ? AND meta_json = ?) AS unchanged
                FROM chat_messages
                WHERE user_id = ? AND character_uuid = ? AND branch_id = ? AND seq = ?
            `);

            const insertStmt = prep(`
                INSERT INTO chat_messages (id, user_id, character_uuid, branch_id, seq, role, name, content, reasoning, meta_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const updateStmt = prep(`
                UPDATE chat_messages
                SET role = ?, name = ?, content = ?, reasoning = ?, meta_json = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `);

            let changed = false;
            let validCount = 0;
            for (let i = 0; i < list.length; i += 1) {
                const msg = list[i];
                const seq = validCount++;
                const { role, name, content, reasoning, ...rest } = msg;
                const roleStr = String(role || 'user');
                const nameStr = String(name || '');
                const contentStr = typeof content === 'string' ? content : JSON.stringify(content ?? '');
                const reasoningStr = String(reasoning || '');
                const metaStr = JSON.stringify(rest);

                const prev = compareStmt.get(roleStr, nameStr, contentStr, reasoningStr, metaStr, uid, charUuid, branchId, seq);
                if (prev) {
                    if (!prev.unchanged) {
                        changed = true;
                        updateStmt.run(roleStr, nameStr, contentStr, reasoningStr, metaStr, now, prev.id, uid);
                    }
                } else {
                    changed = true;
                    const rowId = `${uid.slice(0, 8)}:${crypto.randomUUID()}`;
                    insertStmt.run(rowId, uid, charUuid, branchId, seq, roleStr, nameStr, contentStr, reasoningStr, metaStr, now, now);
                }
            }

            const removed = prep(`
                DELETE FROM chat_messages
                WHERE user_id = ? AND character_uuid = ? AND branch_id = ? AND seq >= ?
            `).run(uid, charUuid, branchId, validCount);
            if (removed.changes > 0) changed = true;
            return { count: validCount, updatedAt: now, changed, revision: changed ? bumpChat(uid, scopeId) : revisionOf(uid, 'chat', scopeId) };
        });
    };

    const deleteScopeData = (userId, name, scopeId) => {
        const uid = String(userId);
        const [charUuid, branchId = 'main'] = String(scopeId || '').split('::branch::');
        if (name === 'chat') {
            return runTransaction(db, () => {
                db.prepare('DELETE FROM chat_messages WHERE user_id = ? AND character_uuid = ? AND branch_id = ?').run(uid, charUuid, branchId);
                return bumpChat(uid, scopeId);
            });
        } else if (name === 'classic_memories') {
            db.prepare('DELETE FROM memories WHERE user_id = ? AND character_uuid = ? AND branch_id = ?').run(uid, charUuid, branchId);
        } else if (name === 'branches') {
            db.prepare('DELETE FROM story_branches WHERE user_id = ? AND character_uuid = ?').run(uid, charUuid);
        }
    };

    const getMemories = (userId, scopeId) => {
        const [charUuid, branchId = 'main'] = String(scopeId || '').split('::branch::');
        return Array.from(prep(`
            SELECT id, turn, summary, enabled, embedding_json, meta_json
            FROM memories
            WHERE user_id = ? AND character_uuid = ? AND branch_id = ?
            ORDER BY turn ASC, created_at ASC
        `).iterate(String(userId), charUuid, branchId), row => {
            const meta = safeJsonParse(row.meta_json, {});
            const emb = row.embedding_json ? safeJsonParse(row.embedding_json, null) : null;
            return {
                ...meta,
                ...(emb && typeof emb === 'object' ? emb : {}),
                id: meta.id || row.id,
                turn: Number(row.turn) || 0,
                summary: row.summary,
                enabled: Boolean(row.enabled)
            };
        });
    };

    const saveMemories = (userId, scopeId, list = []) => {
        const uid = String(userId);
        const [charUuid, branchId = 'main'] = String(scopeId || '').split('::branch::');
        if (!Array.isArray(list) || list.some(m => !isRecord(m))) invalid('记忆列表格式错误');
        const items = list;
        const now = Date.now();
        return runTransaction(db, () => {
            db.prepare('DELETE FROM memories WHERE user_id = ? AND character_uuid = ? AND branch_id = ?').run(uid, charUuid, branchId);
            const stmt = db.prepare(`
                INSERT INTO memories (id, user_id, character_uuid, branch_id, turn, summary, enabled, embedding_json, meta_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            items.forEach((item) => {
                if (!item || typeof item !== 'object') return;
                const { turn, summary, enabled, embeddingQ, embeddingScale, embeddingDims, embeddingEncoding, embeddingModel, embeddingApiUrl, ...rest } = item;
                const emb = embeddingQ ? { embeddingQ, embeddingScale, embeddingDims, embeddingEncoding, embeddingModel, embeddingApiUrl } : null;
                stmt.run(
                    `${uid.slice(0, 8)}:${crypto.randomUUID()}`,
                    uid,
                    charUuid,
                    branchId,
                    Number(turn) || 0,
                    String(summary || ''),
                    enabled === false ? 0 : 1,
                    emb ? JSON.stringify(emb) : '',
                    JSON.stringify(rest),
                    now,
                    now
                );
            });
            return { count: items.length, updatedAt: now };
        });
    };

    // --- 4. 集合类资产（世界书/正则/UI模板/活动工具/工坊）---
    const getCollection = (userId, key) => {
        if (!ALLOWED_COLLECTIONS.has(key)) throw Object.assign(new Error(`未知集合：${key}`), { statusCode: 400 });
        const row = db.prepare('SELECT data_json, revision, updated_at FROM user_collections WHERE user_id = ? AND collection_key = ?')
            .get(String(userId), key);
        if (!row) return { data: null, revision: 0, updatedAt: 0 };
        return { data: safeJsonParse(row.data_json, null), revision: Number(row.revision) || 1, updatedAt: Number(row.updated_at) || 0 };
    };

    const saveCollection = (userId, key, data, { expectedRevision = null } = {}) => {
        if (!ALLOWED_COLLECTIONS.has(key)) throw Object.assign(new Error(`未知集合：${key}`), { statusCode: 400 });
        const uid = String(userId);
        const now = Date.now();
        return runTransaction(db, () => {
            const existing = db.prepare('SELECT revision FROM user_collections WHERE user_id = ? AND collection_key = ?').get(uid, key);
            const currentRev = Number(existing?.revision) || 0;
            if (expectedRevision !== null && Number.isFinite(Number(expectedRevision)) && Number(expectedRevision) !== currentRev) {
                throw Object.assign(new Error('数据已被另一台设备更新'), { statusCode: 409, currentRevision: currentRev });
            }
            const nextRev = currentRev + 1;
            db.prepare(`
                INSERT INTO user_collections (user_id, collection_key, data_json, revision, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(user_id, collection_key) DO UPDATE SET data_json = excluded.data_json, revision = excluded.revision, updated_at = excluded.updated_at
            `).run(uid, key, JSON.stringify(data ?? null), nextRev, now);
            return { revision: nextRev, updatedAt: now };
        });
    };

    // --- 5. 生图缓存 ---
    const getImageCache = (userId, limit = 3000) => {
        const cap = Math.max(100, Math.min(25000, Number(limit) || 3000));
        const rows = prep('SELECT tag_key, entry_json FROM image_cache_entries WHERE user_id = ? ORDER BY last_used_at DESC LIMIT ?')
            .iterate(String(userId), cap);
        const out = {};
        for (const row of rows) out[row.tag_key] = safeJsonParse(row.entry_json, null);
        return out;
    };

    const getImageCacheStats = (userId) => {
        const row = db.prepare('SELECT COUNT(*) AS cnt FROM image_cache_entries WHERE user_id = ?')
            .get(String(userId));
        return { count: Number(row?.cnt || 0) };
    };

    const lookupImageCacheEntries = (userId, keys = []) => {
        const uid = String(userId);
        const uniqueKeys = [...new Set(
            (Array.isArray(keys) ? keys : [])
                .map(k => String(k || '').trim())
                .filter(Boolean)
        )].slice(0, 200);
        if (!uniqueKeys.length) return {};
        const placeholders = uniqueKeys.map(() => '?').join(', ');
        const rows = db.prepare(
            `SELECT tag_key, entry_json, last_used_at FROM image_cache_entries WHERE user_id = ? AND tag_key IN (${placeholders})`
        ).iterate(uid, ...uniqueKeys);
        const out = {};
        const now = Date.now();
        const staleKeys = [];
        for (const row of rows) {
            const parsed = safeJsonParse(row.entry_json, null);
            if (!parsed || typeof parsed !== 'object') continue;
            out[row.tag_key] = parsed;
            if (!row.last_used_at || now - Number(row.last_used_at) > 3600_000) {
                staleKeys.push(row.tag_key);
            }
        }
        // 超过 1 小时未刷新过使用时间的命中条目在服务端顺手更新 LRU 时间戳，免去前端再回写
        if (staleKeys.length) {
            runTransaction(db, () => {
                const touchStmt = prep('UPDATE image_cache_entries SET last_used_at = ? WHERE user_id = ? AND tag_key = ?');
                for (const k of staleKeys) touchStmt.run(now, uid, k);
            });
        }
        return out;
    };

    const trimImageCache = (uid, cap, keepKey = '') => {
        const { count } = getImageCacheStats(uid);
        if (count <= cap) return { count, dropped: 0 };
        const res = prep(`
            DELETE FROM image_cache_entries WHERE rowid IN (
                SELECT rowid FROM image_cache_entries WHERE user_id = ? AND tag_key <> ?
                ORDER BY last_used_at ASC LIMIT ?
            )
        `).run(uid, keepKey, count - cap);
        const dropped = Number(res.changes || 0);
        return { count: count - dropped, dropped };
    };
    const pruneImageCache = uid => runTransaction(db, () => trimImageCache(uid, storedImageLimit(uid)));

    // 每个账号只占一行。按开始请求的顺序编号，延迟归档沿用原编号。
    const reserveImageVersion = uid => prep(`
        INSERT INTO sync_revisions (user_id, kind, scope, revision) VALUES (?, 'image', '', 1)
        ON CONFLICT(user_id, kind, scope) DO UPDATE SET revision = revision + 1
        RETURNING revision
    `).get(uid).revision;

    const upsertImageCacheEntry = (userId, tagKey, val) => {
        const uid = String(userId);
        const keyStr = String(tagKey || '').trim();
        if (!keyStr || !val || typeof val !== 'object') {
            return { ...getImageCacheStats(uid), updatedAt: Date.now(), skipped: true };
        }
        if (typeof val.imageUrl === 'string' && val.imageUrl.startsWith('data:') && val.imageUrl.length > 200_000) {
            return { ...getImageCacheStats(uid), updatedAt: Date.now(), skipped: true };
        }
        const now = Date.now();
        return runTransaction(db, () => {
            // 延迟重试可能比其他设备的重绘更晚到达。版本检查和写入共用一个事务。
            const row = prep('SELECT entry_json FROM image_cache_entries WHERE user_id = ? AND tag_key = ?')
                .get(uid, keyStr);
            const current = safeJsonParse(row?.entry_json, null);
            const version = Number(val.imageVersion) || 0;
            const currentVersion = Number(current?.imageVersion) || 0;
            if (!Number.isSafeInteger(version) || version < 0 || (version && version > revisionOf(uid, 'image'))) {
                throw Object.assign(new Error('无效的图片版本'), { statusCode: 400 });
            }
            if (currentVersion > version || (!version && !currentVersion && Number(current?.generatedAt) > (Number(val.generatedAt) || 0))) {
                return { ...getImageCacheStats(uid), superseded: true, entry: current };
            }
            // 生成时间只表示版本。LRU 使用服务器接收时间，避免旧任务刚上传就被裁掉。
            prep(`
                INSERT INTO image_cache_entries (user_id, tag_key, entry_json, last_used_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, tag_key) DO UPDATE SET
                    entry_json = excluded.entry_json,
                    last_used_at = excluded.last_used_at
            `).run(uid, keyStr, JSON.stringify({ ...val, lastUsedAt: now }), now);
            return { ...trimImageCache(uid, storedImageLimit(uid), keyStr), updatedAt: now };
        });
    };

    // 合并读取单个角色的分支、当前分支聊天记录与记忆（将切卡网络往返从 3~4 次压缩为 1 次）
    const getCharacterSession = (userId, characterUuid) => {
        const uid = String(userId);
        const cid = String(characterUuid || '').trim();
        if (!cid) return { branches: null, activeBranchId: 'main', scopeId: '', chat: [], memories: [] };
        const branchesState = getBranchesState(uid, cid);
        const rawData = branchesState?.data && typeof branchesState.data === 'object' ? branchesState.data : null;
        const activeBranchId = String(rawData?.activeBranchId || 'main').trim() || 'main';
        const scopeId = activeBranchId === 'main' ? cid : `${cid}::branch::${activeBranchId}`;
        const chat = getChatMessages(uid, scopeId);
        const memories = getMemories(uid, scopeId);
        return {
            branches: rawData,
            activeBranchId,
            scopeId,
            revision: revisionOf(uid, 'chat', scopeId),
            chat,
            memories
        };
    };

    const saveImageCache = (userId, entriesObj = {}) => {
        const uid = String(userId);
        const entries = entriesObj && typeof entriesObj === 'object' ? Object.entries(entriesObj) : [];
        const now = Date.now();
        return runTransaction(db, () => {
            const upsertStmt = prep(`
                INSERT INTO image_cache_entries (user_id, tag_key, entry_json, last_used_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, tag_key) DO UPDATE SET
                    entry_json = excluded.entry_json,
                    last_used_at = excluded.last_used_at
                WHERE image_cache_entries.entry_json != excluded.entry_json
                   OR image_cache_entries.last_used_at != excluded.last_used_at
            `);
            const incomingKeys = new Set();
            for (const [tagKey, val] of entries) {
                if (!val || typeof val !== 'object') continue;
                // 过滤未归档的超大 base64，只留短地址或小缓存项
                if (typeof val.imageUrl === 'string' && val.imageUrl.startsWith('data:') && val.imageUrl.length > 200_000) continue;
                const keyStr = String(tagKey);
                incomingKeys.add(keyStr);
                upsertStmt.run(uid, keyStr, JSON.stringify(val), Number(val.lastUsedAt || val.updatedAt || now));
            }
            // 仅在存在已淘汰旧键时做精准删除，避免全表清空重写
            const existingRows = prep('SELECT tag_key FROM image_cache_entries WHERE user_id = ?').all(uid);
            if (existingRows.length > incomingKeys.size) {
                const delStmt = prep('DELETE FROM image_cache_entries WHERE user_id = ? AND tag_key = ?');
                for (const row of existingRows) {
                    if (!incomingKeys.has(row.tag_key)) delStmt.run(uid, row.tag_key);
                }
            }
            return { count: incomingKeys.size, updatedAt: now };
        });
    };

    // --- 6. Token 用量 ---
    const getTokenUsageHistory = (userId, limit = 500) => db.prepare(`
        SELECT meta_json FROM token_usage_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?
    `).all(String(userId), Math.max(1, Math.min(2000, Number(limit) || 500))).map(r => safeJsonParse(r.meta_json, {}));

    const saveTokenUsageHistory = (userId, records = []) => {
        const uid = String(userId);
        // 统一按时间戳降序保留最新 1000 条（兼容前端 unshift 倒序数组与正序数组）
        const list = (Array.isArray(records) ? records : [])
            .filter(rec => rec && typeof rec === 'object')
            .sort((a, b) => (Number(b.timestamp || 0) || 0) - (Number(a.timestamp || 0) || 0))
            .slice(0, 1000);
        const now = Date.now();
        return runTransaction(db, () => {
            db.prepare('DELETE FROM token_usage_logs WHERE user_id = ?').run(uid);
            const stmt = db.prepare(`
                INSERT INTO token_usage_logs (id, user_id, type, model, provider_id, prompt_tokens, completion_tokens, cached_tokens, duration_ms, meta_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            list.forEach(rec => {
                stmt.run(
                    crypto.randomUUID(),
                    uid,
                    String(rec.type || 'chat'),
                    String(rec.model || ''),
                    String(rec.providerId || ''),
                    Number(rec.inputTokens ?? rec.promptTokens ?? rec.prompt_tokens ?? 0) || 0,
                    Number(rec.outputTokens ?? rec.completionTokens ?? rec.completion_tokens ?? 0) || 0,
                    Number(rec.cacheReadTokens ?? rec.cachedTokens ?? rec.cached_tokens ?? 0) || 0,
                    Number(rec.durationMs || 0) || 0,
                    JSON.stringify(rec),
                    Number(rec.timestamp || now) || now
                );
            });
            return { count: list.length };
        });
    };

    const listScopedKeys = (userId) => {
        const uid = String(userId);
        const chatScopes = db.prepare('SELECT DISTINCT character_uuid, branch_id FROM chat_messages WHERE user_id = ?').all(uid)
            .map(r => r.branch_id === 'main' ? `chat_${r.character_uuid}` : `chat_${r.character_uuid}::branch::${r.branch_id}`);
        const memScopes = db.prepare('SELECT DISTINCT character_uuid, branch_id FROM memories WHERE user_id = ?').all(uid)
            .map(r => r.branch_id === 'main' ? `classic_memories_${r.character_uuid}` : `classic_memories_${r.character_uuid}::branch::${r.branch_id}`);
        const branchScopes = db.prepare("SELECT DISTINCT character_uuid FROM story_branches WHERE user_id = ? AND branch_id = '__state__'").all(uid)
            .map(r => `branches_${r.character_uuid}`);
        return [...chatScopes, ...memScopes, ...branchScopes];
    };

    return {
        storeMediaFromDataUrl,
        getMediaFileForUser,
        getMediaStats,
        getDecryptedSecrets,
        getSettingsBundle,
        saveSettingsBundle,
        characterInventory, listCharacters,
        getCharacter,
        revisionOf, checkRevision, replaceCharacters,
        upsertCharacter,
        deleteCharacter,
        getBranchesState,
        saveBranchesState,
        getChatMessages,
        getChatMessagesPage,
        saveChatMessages,
        deleteScopeData,
        getMemories,
        saveMemories,
        getCollection,
        saveCollection,
        getImageCache,
        getImageCacheStats,
        lookupImageCacheEntries,
        reserveImageVersion,
        upsertImageCacheEntry,
        pruneImageCache,
        getCharacterSession,
        saveImageCache,
        getTokenUsageHistory,
        saveTokenUsageHistory,
        listScopedKeys
    };
};
