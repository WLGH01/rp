// SQLite WAL 数据库初始化与自动迁移（基于 Node 22 原生 node:sqlite，零外部依赖）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 8000;
PRAGMA cache_size = -16000;
PRAGMA temp_store = MEMORY;
PRAGMA journal_size_limit = 67108864;
PRAGMA mmap_size = 0;

CREATE TABLE IF NOT EXISTS system_config (
    key         TEXT PRIMARY KEY,
    value_json  TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id               TEXT PRIMARY KEY,
    username         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name     TEXT NOT NULL DEFAULT '',
    password_hash    TEXT NOT NULL,
    role             TEXT NOT NULL DEFAULT 'user',
    status           TEXT NOT NULL DEFAULT 'active',
    acp_enabled      INTEGER NOT NULL DEFAULT 0,
    storage_quota_mb INTEGER NOT NULL DEFAULT 0,
    daily_msg_limit  INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    last_login_at    INTEGER
);

CREATE TABLE IF NOT EXISTS invite_codes (
    code        TEXT PRIMARY KEY,
    created_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    used_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
    note        TEXT NOT NULL DEFAULT '',
    expires_at  INTEGER,
    used_at     INTEGER,
    created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_sessions (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   TEXT NOT NULL UNIQUE,
    device_label TEXT NOT NULL DEFAULT '',
    ip_address   TEXT NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    revoked_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id                 TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    settings_json           TEXT NOT NULL DEFAULT '{}',
    secrets_encrypted       TEXT NOT NULL DEFAULT '',
    memory_settings_json    TEXT NOT NULL DEFAULT '{}',
    worldinfo_settings_json TEXT NOT NULL DEFAULT '{}',
    user_persona_json       TEXT NOT NULL DEFAULT '{}',
    user_profiles_json      TEXT NOT NULL DEFAULT '[]',
    active_profile_id       TEXT NOT NULL DEFAULT '',
    last_active_char_uuid   TEXT NOT NULL DEFAULT '',
    revision                INTEGER NOT NULL DEFAULT 1,
    updated_at              INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS characters (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    uuid        TEXT NOT NULL,
    name        TEXT NOT NULL,
    avatar_file TEXT NOT NULL DEFAULT '',
    card_json   TEXT NOT NULL,
    is_favorite INTEGER NOT NULL DEFAULT 0,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    UNIQUE(user_id, uuid)
);
CREATE INDEX IF NOT EXISTS idx_characters_user_sort ON characters(user_id, sort_order);

CREATE TABLE IF NOT EXISTS story_branches (
    id             TEXT PRIMARY KEY,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    character_uuid TEXT NOT NULL,
    branch_id      TEXT NOT NULL,
    parent_id      TEXT NOT NULL DEFAULT '',
    name           TEXT NOT NULL DEFAULT '主线',
    meta_json      TEXT NOT NULL DEFAULT '{}',
    is_active      INTEGER NOT NULL DEFAULT 0,
    revision       INTEGER NOT NULL DEFAULT 1,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    UNIQUE(user_id, character_uuid, branch_id)
);
CREATE INDEX IF NOT EXISTS idx_branches_user_char ON story_branches(user_id, character_uuid);

CREATE TABLE IF NOT EXISTS chat_messages (
    id             TEXT PRIMARY KEY,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    character_uuid TEXT NOT NULL,
    branch_id      TEXT NOT NULL,
    seq            INTEGER NOT NULL,
    role           TEXT NOT NULL,
    name           TEXT NOT NULL DEFAULT '',
    content        TEXT NOT NULL DEFAULT '',
    reasoning      TEXT NOT NULL DEFAULT '',
    meta_json      TEXT NOT NULL DEFAULT '{}',
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_scope ON chat_messages(user_id, character_uuid, branch_id, seq);

CREATE TABLE IF NOT EXISTS memories (
    id             TEXT PRIMARY KEY,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    character_uuid TEXT NOT NULL,
    branch_id      TEXT NOT NULL,
    turn           INTEGER NOT NULL DEFAULT 0,
    summary        TEXT NOT NULL,
    enabled        INTEGER NOT NULL DEFAULT 1,
    embedding_json TEXT NOT NULL DEFAULT '',
    meta_json      TEXT NOT NULL DEFAULT '{}',
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(user_id, character_uuid, branch_id, turn);

CREATE TABLE IF NOT EXISTS user_collections (
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    collection_key TEXT NOT NULL,
    data_json      TEXT NOT NULL DEFAULT '[]',
    revision       INTEGER NOT NULL DEFAULT 1,
    updated_at     INTEGER NOT NULL,
    PRIMARY KEY (user_id, collection_key)
);

CREATE TABLE IF NOT EXISTS media_files (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    sha256     TEXT NOT NULL,
    rel_path   TEXT NOT NULL,
    mime       TEXT NOT NULL,
    bytes      INTEGER NOT NULL,
    meta_json  TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, kind, sha256)
);
CREATE INDEX IF NOT EXISTS idx_media_user_kind ON media_files(user_id, kind, created_at);

CREATE TABLE IF NOT EXISTS image_cache_entries (
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tag_key      TEXT NOT NULL,
    entry_json   TEXT NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, tag_key)
);
CREATE INDEX IF NOT EXISTS idx_imgcache_user_lru ON image_cache_entries(user_id, last_used_at);

CREATE TABLE IF NOT EXISTS token_usage_logs (
    id                TEXT PRIMARY KEY,
    user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type              TEXT NOT NULL,
    model             TEXT NOT NULL,
    provider_id       TEXT NOT NULL DEFAULT '',
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens     INTEGER NOT NULL DEFAULT 0,
    duration_ms       INTEGER NOT NULL DEFAULT 0,
    meta_json         TEXT NOT NULL DEFAULT '{}',
    created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_user_time ON token_usage_logs(user_id, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
    id             TEXT PRIMARY KEY,
    actor_user_id  TEXT NOT NULL,
    target_user_id TEXT NOT NULL DEFAULT '',
    action         TEXT NOT NULL,
    detail_json    TEXT NOT NULL DEFAULT '{}',
    ip_address     TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_actor_time ON audit_logs(actor_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user_active ON user_sessions(user_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON user_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_invites_creator ON invite_codes(created_by, created_at);
CREATE INDEX IF NOT EXISTS idx_media_user_bytes ON media_files(user_id, bytes);
CREATE INDEX IF NOT EXISTS idx_messages_scope_updated ON chat_messages(user_id, character_uuid, branch_id, updated_at);
`;

export const openDatabase = (config) => {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
    fs.mkdirSync(config.usersDir, { recursive: true });
    fs.mkdirSync(config.logsDir, { recursive: true });

    const db = new DatabaseSync(config.dbPath);
    db.exec(SCHEMA_SQL);
    // Equal-turn memories used to rely on insertion order. Preserve that
    // order for old rows and give newly inserted siblings an explicit rank.
    if (!db.prepare('PRAGMA table_info(memories)').all().some(c => c.name === 'turn_order')) {
        db.exec('ALTER TABLE memories ADD COLUMN turn_order INTEGER NOT NULL DEFAULT 0');
    }
    // 旧版账号已把 1024 写入数据库。只在首次升级且默认不限额时转换，之后尊重管理员设置。
    runTransaction(db, () => {
        const migration = db.prepare(`
            INSERT OR IGNORE INTO system_config (key, value_json, updated_at)
            VALUES ('storage_quota_zero_unlimited_v1', 'true', ?)
        `).run(Date.now());
        if (migration.changes && config.defaultStorageQuotaMb === 0) {
            db.exec('UPDATE users SET storage_quota_mb = 0 WHERE storage_quota_mb = 1024');
        }
    });
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_revisions'").get()) {
        runTransaction(db, () => db.exec(`
        CREATE TABLE IF NOT EXISTS sync_revisions (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL, scope TEXT NOT NULL, revision INTEGER NOT NULL,
            PRIMARY KEY(user_id, kind, scope)
        );
        INSERT OR IGNORE INTO sync_revisions SELECT DISTINCT user_id, 'cards', '', 1 FROM characters;
        INSERT OR IGNORE INTO sync_revisions
            SELECT DISTINCT user_id, 'chat', CASE WHEN branch_id = 'main' THEN character_uuid
                ELSE character_uuid || '::branch::' || branch_id END, 1 FROM chat_messages;
        `));
    }
    // Seed keys only. Each account builds its legacy summaries on first read.
    // Triggers also invalidate rows written by older versions of the server.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='character_summaries'").get()) {
        runTransaction(db, () => db.exec(`
            CREATE TABLE character_summaries (
                user_id TEXT NOT NULL, uuid TEXT NOT NULL,
                sort_order INTEGER NOT NULL, created_at INTEGER NOT NULL,
                summary_json TEXT,
                PRIMARY KEY(user_id, uuid),
                FOREIGN KEY(user_id, uuid) REFERENCES characters(user_id, uuid) ON DELETE CASCADE
            );
            CREATE INDEX idx_summary_order ON character_summaries(user_id, sort_order, created_at);
            CREATE INDEX idx_summary_missing ON character_summaries(user_id, uuid) WHERE summary_json IS NULL;
            INSERT INTO character_summaries SELECT user_id, uuid, sort_order, created_at, NULL FROM characters;
            CREATE TRIGGER summary_insert AFTER INSERT ON characters BEGIN
                INSERT INTO character_summaries VALUES (NEW.user_id, NEW.uuid, NEW.sort_order, NEW.created_at, NULL);
            END;
            CREATE TRIGGER summary_update AFTER UPDATE ON characters BEGIN
                UPDATE character_summaries SET sort_order = NEW.sort_order, created_at = NEW.created_at, summary_json = NULL
                    WHERE user_id = NEW.user_id AND uuid = NEW.uuid;
            END;
        `));
    }
    // Keep the revision even after a branch list is deleted and re-created.
    db.exec(`INSERT OR IGNORE INTO sync_revisions
        SELECT user_id, 'branches', character_uuid, revision FROM story_branches WHERE branch_id = '__state__'`);
    // Include CardVault writes and explicit deletes in the same version as browser writes.
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        const row = op === 'DELETE' ? 'OLD' : 'NEW';
        db.exec(`CREATE TRIGGER IF NOT EXISTS cards_revision_${op} AFTER ${op} ON characters
            WHEN EXISTS (SELECT 1 FROM users WHERE id = ${row}.user_id)
            BEGIN
                INSERT INTO sync_revisions VALUES (${row}.user_id, 'cards', '', 1)
                ON CONFLICT(user_id, kind, scope) DO UPDATE SET revision = revision + 1;
            END;`);
    }
    // Legacy rows used a random SQL primary key on every save. Keep these rows and
    // index the stable client id within the account for idempotent updates.
    if (!db.prepare('PRAGMA table_info(token_usage_logs)').all().some(c => c.name === 'record_id')) {
        runTransaction(db, () => db.exec(`
            INSERT OR IGNORE INTO sync_revisions
                SELECT DISTINCT user_id, 'classic_memories',
                    CASE WHEN branch_id = 'main' THEN character_uuid ELSE character_uuid || '::branch::' || branch_id END, 1
                FROM memories;
            ALTER TABLE token_usage_logs ADD COLUMN record_id TEXT;
            CREATE UNIQUE INDEX idx_usage_record ON token_usage_logs(user_id, record_id);
            UPDATE OR IGNORE token_usage_logs SET record_id = json_extract(meta_json, '$.id')
                WHERE json_valid(meta_json) AND json_type(meta_json, '$.id') = 'text'
                    AND length(json_extract(meta_json, '$.id')) > 0;
            UPDATE token_usage_logs SET record_id = 'legacy:' || lower(hex(randomblob(16))) WHERE record_id IS NULL;
        `));
    }
    try { db.exec('PRAGMA optimize;'); } catch { }
    return db;
};

export const runTransaction = (db, fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch { }
        throw error;
    }
};
