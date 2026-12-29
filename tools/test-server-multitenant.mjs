#!/usr/bin/env node
// RP-Hub 多租户 C/S 服务端全量集成与安全回归测试（零外部依赖）。
//
// 覆盖：
//   1. 首次超级管理员初始化、关闭公开注册防滥用、邀请码一次性注册
//   2. AES-256-GCM 静态加密第三方 API Key（数据库无明文、前端仅返回脱敏状态）+ 服务端加密密钥 SSE 流式代理
//   3. 严格多租户数据隔离与防越权（IDOR：角色卡/聊天/记忆/头像与生图文件/管理后台）
//   4. Google Antigravity ACP 按 user_id 隔离目录与进程、权限门控、禁用账号立即踢下线并销毁 ACP 进程
//   5. 并发乐观锁（If-Match 409）与 SSE 多端实时同步广播
//   6. 旧版 state.json 无损迁移（自动剥离头像、加密密钥、拆分消息）
//   7. CORS_ORIGINS 白名单与 X-Forwarded-Proto 反代信任头
//
// 用法：node tools/test-server-multitenant.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRphubServer } from '../server/index.js';
import { openDatabase } from '../server/db/database.js';
import { createDataRepo } from '../server/db/data-repo.js';
import { createUsersRepo } from '../server/db/users-repo.js';

let passed = 0;
let failed = 0;
const checkAsync = async (label, fn) => {
    try {
        await fn();
        passed += 1;
        console.log(`  ✓ ${label}`);
    } catch (error) {
        failed += 1;
        console.error(`  ✗ ${label}\n      ${error?.message || error}`);
    }
};

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-server-test-'));
const app = createRphubServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpRoot,
    secretKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    corsOrigins: 'https://rp.allowed.test',
    trustProxy: true,
    allowRegistration: false,
    defaultStorageQuotaMb: 0,
    log: () => {}
});

await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
const port = app.server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const api = async (pathname, { method = 'GET', body, token = '', headers = {} } = {}) => {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { status: res.status, headers: res.headers, data };
};

// Mock 上游 SSE OpenAI 兼容服务端，用于验证服务端加密密钥流式透传
let lastUpstreamAuth = '';
const mockUpstream = http.createServer((req, res) => {
    lastUpstreamAuth = req.headers.authorization || '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"，服务端流式透传成功"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
});
await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = mockUpstream.address().port;

try {
    console.log('\n[1] 认证、首账号超级管理员与防公网刷注册');

    let adminToken = '';
    let adminUser = null;
    let userBToken = '';
    let userB = null;
    let inviteCode = '';

    await checkAsync('未登录访问受保护接口返回 401', async () => {
        for (const p of ['/v1/settings', '/v1/characters', '/v1/acp/status', '/v1/events']) {
            const res = await api(p);
            assert.equal(res.status, 401, `${p} 必须拦截未登录请求`);
        }
    });

    await checkAsync('首个注册账号自动成为超级管理员并开启内置 ACP，且在 X-Forwarded-Proto: https 下签发 Secure Cookie', async () => {
        const boot = await api('/v1/auth/bootstrap');
        assert.equal(boot.data.needsFirstAdmin, true);

        const reg = await api('/v1/auth/register', {
            method: 'POST',
            headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9' },
            body: { username: 'alice_admin', password: 'password123', displayName: 'Alice' }
        });
        assert.equal(reg.status, 200);
        assert.equal(reg.data.user.role, 'admin');
        assert.equal(reg.data.user.acpEnabled, true);
        assert.ok(String(reg.headers.get('set-cookie') || '').includes('HttpOnly'));
        assert.ok(String(reg.headers.get('set-cookie') || '').includes('Secure'));
        adminToken = reg.data.token;
        adminUser = reg.data.user;
    });

    await checkAsync('首账号初始化后默认关闭公开注册（拦截恶意自助注册），管理员生成一次性邀请码后允许注册', async () => {
        const blocked = await api('/v1/auth/register', {
            method: 'POST',
            body: { username: 'bob_user', password: 'password123' }
        });
        assert.equal(blocked.status, 403);

        const inv = await api('/v1/admin/invites', {
            method: 'POST',
            token: adminToken,
            body: { note: 'Bob 测试账号', expiresInHours: 24 }
        });
        assert.equal(inv.status, 201);
        inviteCode = inv.data.invite.code;

        const regB = await api('/v1/auth/register', {
            method: 'POST',
            body: { username: 'bob_user', password: 'password456', inviteCode }
        });
        assert.equal(regB.status, 200);
        assert.equal(regB.data.user.role, 'user');
        assert.equal(regB.data.user.acpEnabled, false);
        userBToken = regB.data.token;
        userB = regB.data.user;

        // 邀请码只能使用一次
        const reuse = await api('/v1/auth/register', {
            method: 'POST',
            body: { username: 'charlie', password: 'password789', inviteCode }
        });
        assert.equal(reuse.status, 400);
    });

    console.log('\n[2] 敏感凭据 AES-256-GCM 静态加密、脱敏下发与流式代理透传');

    await checkAsync('API Key 静态加密落盘、接口仅返回脱敏掩码、且服务端代理可流式透传上游', async () => {
        const secretKeyVal = 'sk-super-secret-alice-9999';
        const save = await api('/v1/settings', {
            method: 'PUT',
            token: adminToken,
            body: {
                settings: {
                    apiProviderId: 'deepseek',
                    apiKey: secretKeyVal,
                    apiProviderKeys: { deepseek: secretKeyVal }
                }
            }
        });
        assert.equal(save.status, 200);
        assert.equal(save.data.secretStatus.apiProviderKeys.deepseek.configured, true);
        assert.equal(save.data.secretStatus.apiProviderKeys.deepseek.masked, 'sk-••••9999');

        // 直接核查数据库行：严禁明文出现
        const rawRow = app.db.prepare('SELECT settings_json, secrets_encrypted FROM user_settings WHERE user_id = ?').get(adminUser.id);
        assert.ok(!rawRow.settings_json.includes(secretKeyVal), 'settings_json 不得包含明文 API Key');
        assert.ok(rawRow.secrets_encrypted.startsWith('v1:'), 'secrets_encrypted 必须为 AES-256-GCM 密文');
        assert.ok(!rawRow.secrets_encrypted.includes(secretKeyVal), '密文中不得出现明文');

        // GET /v1/settings 绝不下发明文 LLM Key
        const getRes = await api('/v1/settings', { token: adminToken });
        assert.ok(!JSON.stringify(getRes.data).includes(secretKeyVal), '接口返回严禁泄露明文 Key');
        assert.equal(getRes.data.secretStatus.apiProviderKeys.deepseek.masked, 'sk-••••9999');

        // 浏览器直连类密钥（生图 / TTS / 端点密钥）静态加密落盘，拉取设置时自动回填不丢失
        const saveClientKeys = await api('/v1/settings', {
            method: 'PUT',
            token: adminToken,
            body: {
                settings: {
                    apiProviderId: 'deepseek',
                    imageGenKey: 'img-secret-1111',
                    naiOfficialToken: 'pst-nai-2222',
                    ttsMimoKey: 'mimo-key-3333',
                    ttsNovelToken: 'novel-tts-4444',
                    savedImageEndpoints: [{ id: 'ep-1', name: 'NAI', url: 'https://example.com', key: 'ep-key-5555' }]
                }
            }
        });
        assert.equal(saveClientKeys.status, 200);
        const rawAfter = app.db.prepare('SELECT settings_json, secrets_encrypted FROM user_settings WHERE user_id = ?').get(adminUser.id);
        assert.ok(!rawAfter.settings_json.includes('img-secret-1111'), 'settings_json 不得存明文生图密钥');
        assert.ok(!rawAfter.settings_json.includes('mimo-key-3333'), 'settings_json 不得存明文 TTS 密钥');
        const reloaded = await api('/v1/settings', { token: adminToken });
        assert.equal(reloaded.data.settings.imageGenKey, 'img-secret-1111');
        assert.equal(reloaded.data.settings.naiOfficialToken, 'pst-nai-2222');
        assert.equal(reloaded.data.settings.ttsMimoKey, 'mimo-key-3333');
        assert.equal(reloaded.data.settings.ttsNovelToken, 'novel-tts-4444');
        assert.equal(reloaded.data.settings.savedImageEndpoints[0].key, 'ep-key-5555');
        assert.ok(!JSON.stringify(reloaded.data).includes(secretKeyVal), 'LLM API Key 仍严禁下发明文');

        // 服务端加密密钥代理流式透传
        const streamRes = await fetch(`${baseUrl}/v1/proxy/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({
                apiUrl: `http://127.0.0.1:${upstreamPort}/v1`,
                providerId: 'deepseek',
                payload: { model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'hi' }] }
            })
        });
        assert.equal(streamRes.status, 200);
        assert.equal(streamRes.headers.get('x-accel-buffering'), 'no');
        const bodyText = await streamRes.text();
        assert.equal(lastUpstreamAuth, `Bearer ${secretKeyVal}`);
        assert.ok(bodyText.includes('服务端流式透传成功'));
    });

    console.log('\n[3] 严格多租户隔离与防越权（IDOR）');

    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let aliceAvatarUrl = '';
    let aliceImageId = '';

    await checkAsync('用户 A 的角色卡、头像文件、对话记录与生图对用户 B 完全不可见且无法越权访问/删除', async () => {
        const putChar = await api('/v1/characters', {
            method: 'PUT',
            token: adminToken,
            body: {
                characters: [{
                    uuid: 'char-alice-secret',
                    name: '艾莉丝机密角色',
                    avatar: `data:image/png;base64,${tinyPngB64}`,
                    description: '只属于 Alice',
                    rating: 9.4
                }]
            }
        });
        assert.equal(putChar.status, 200);
        aliceAvatarUrl = putChar.data.characters[0].avatar;
        assert.ok(aliceAvatarUrl.startsWith('/api/v1/files/'), 'base64 头像应自动剥离为鉴权文件地址');
        assert.equal(putChar.data.characters[0].rating, 9.4);

        // 摘要模式读取与清除评分
        const summaryRes = await api('/v1/characters?mode=summary', { token: adminToken });
        assert.equal(summaryRes.status, 200);
        assert.equal(summaryRes.data.characters[0].rating, 9.4);

        const clearRatingRes = await api('/v1/characters?mode=summary', {
            headers: { 'If-Match': String(summaryRes.data.revision) },
            method: 'PUT',
            token: adminToken,
            body: {
                characters: [{
                    ...summaryRes.data.characters[0],
                    rating: 0
                }]
            }
        });
        assert.equal(clearRatingRes.status, 200);
        assert.equal(clearRatingRes.data.characters[0].rating, undefined);

        const fullAfterClear = await api('/v1/characters/char-alice-secret', { token: adminToken });
        assert.equal(fullAfterClear.status, 200);
        assert.equal(fullAfterClear.data.character.rating, undefined);
        assert.equal(fullAfterClear.data.character.description, '只属于 Alice');

        await api('/v1/scoped/chat/char-alice-secret', {
            method: 'PUT',
            token: adminToken,
            body: { data: [{ id: 'm1', role: 'user', content: 'Alice 的私密对话' }] }
        });

        const imgRes = await api('/v1/files/images', {
            method: 'POST',
            token: adminToken,
            body: { data: `data:image/png;base64,${tinyPngB64}`, character: '艾莉丝' }
        });
        assert.equal(imgRes.status, 200);
        aliceImageId = imgRes.data.id;

        // 用户 A 可读自己的文件
        const ownFile = await fetch(`${baseUrl}/v1/files/${aliceImageId}`, {
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        assert.equal(ownFile.status, 200);

        // 用户 B 越权探测全部失败或为空
        const bChars = await api('/v1/characters', { token: userBToken });
        assert.equal(bChars.data.characters.length, 0);
        const summary = async token => (await api('/v1/characters?mode=summary', { token })).data.characters;
        assert.equal((await summary(adminToken))[0].rating, undefined);
        assert.deepEqual(await summary(userBToken), []);
        assert.equal((await summary(adminToken))[0].uuid, 'char-alice-secret');

        const bChat = await api('/v1/scoped/chat/char-alice-secret', { token: userBToken });
        assert.equal(bChat.data.data.length, 0);

        const bFile = await fetch(`${baseUrl}/v1/files/${aliceImageId}`, {
            headers: { Authorization: `Bearer ${userBToken}` }
        });
        assert.equal(bFile.status, 404, '跨账号读取媒体文件必须被拦截');

        const bDel = await api('/v1/characters/char-alice-secret', { method: 'DELETE', token: userBToken });
        assert.equal(bDel.data.deleted, false);

        const bAdmin = await api('/v1/admin/users', { token: userBToken });
        assert.equal(bAdmin.status, 403);

        // 确认用户 A 数据完好无损
        const aChars = await api('/v1/characters', { token: adminToken });
        assert.equal(aChars.data.characters.length, 1);
    });

    await checkAsync('延迟归档遇到切换账号时拒绝写入图片与索引', async () => {
        const body = { expectedUserId: adminUser.id, data: 'data:image/png;base64,AAAA',
            key: 'delayed', entry: { status: 'done', resolvedUrl: '/example.png' } };
        assert.equal((await api('/v1/files/images', { method: 'POST', token: userBToken, body })).status, 409);
        assert.equal((await api('/v1/image-cache/entry', { method: 'PUT', token: userBToken, body })).status, 409);
        assert.equal((await api('/v1/image-cache/lookup', { method: 'POST', token: userBToken,
            body: { keys: [body.key], expectedUserId: adminUser.id } })).status, 409);
    });

    const updateLimit = (token, expectedUserId, imageCacheMaxEntries, rev) => api('/v1/settings', {
        method: 'PUT', token, headers: { 'If-Match': String(rev) },
        body: { expectedUserId, settings: { imageCacheMaxEntries } }
    });
    await checkAsync('旧标签页和未指定账号的客户端不能裁剪当前账号的历史图', async () => {
        for (let i = 0; i < 105; i++) {
            app.dataRepo.upsertImageCacheEntry(userB.id, 'history-' + i, { status: 'done', resolvedUrl: '/test.png' });
        }
        const prune = expectedUserId => api('/v1/image-cache/prune', {
            method: 'POST', token: userBToken, body: { maxEntries: 100, expectedUserId }
        });
        assert.equal((await prune(adminUser.id)).status, 409);
        assert.equal((await prune()).status, 409);
        assert.equal(app.dataRepo.getImageCacheStats(userB.id).count, 105);
        const rev = app.dataRepo.getSettingsBundle(userB.id).revision;
        assert.equal((await updateLimit(userBToken, adminUser.id, 100, rev)).status, 409);
        assert.equal((await updateLimit(userBToken, undefined, 100, rev)).status, 409);
        assert.equal((await prune(userB.id)).data.dropped, 0);
        const saved = await updateLimit(userBToken, userB.id, 100, rev);
        assert.equal(saved.status, 200);
        assert.equal(saved.data.imageCacheCount, 100);
        assert.equal(app.dataRepo.getImageCacheStats(userB.id).count, 100);
        const raised = await updateLimit(userBToken, userB.id, 20000, saved.data.revision);
        assert.equal(raised.status, 200);
        for (let i = 105; i < 155; i++) {
            app.dataRepo.upsertImageCacheEntry(userB.id, 'history-' + i, { status: 'done', resolvedUrl: '/test.png' });
        }
        assert.equal((await updateLimit(userBToken, userB.id, 100, saved.data.revision)).status, 409);
        const stale = await api('/v1/image-cache/entry', {
            method: 'PUT', token: userBToken, body: { key: 'late', expectedUserId: userB.id, maxEntries: 100,
                entry: { status: 'done', resolvedUrl: '/late.png' } }
        });
        assert.equal(stale.data.count, 151);
        assert.equal(stale.data.dropped, 0);
        assert.equal((await prune(userB.id)).data.count, 151);
    });

    await checkAsync('缓存满额保留刚到达的延迟归档，过期重试不能覆盖新版', async () => {
        const revision = app.dataRepo.getSettingsBundle(adminUser.id).revision;
        assert.equal((await updateLimit(adminToken, adminUser.id, 100, revision)).status, 200);
        for (let i = 0; i < 100; i++) {
            app.dataRepo.upsertImageCacheEntry(adminUser.id, 'seed-' + i, {
                status: 'done', resolvedUrl: '/seed.png', generatedAt: 100
            });
        }
        const write = (generatedAt, resolvedUrl, imageVersion) => api('/v1/image-cache/entry', {
            method: 'PUT', token: adminToken, body: {
                key: 'delayed', maxEntries: 20000, expectedUserId: adminUser.id,
                entry: { status: 'done', generatedAt, imageVersion, lastUsedAt: 1, resolvedUrl }
            }
        });
        const saved = await write(20, '/new.png');
        assert.equal(saved.data.count, 100);
        assert.equal(saved.data.dropped, 1);
        const retry = await write(10, '/old.png');
        assert.equal(retry.data.superseded, true);
        assert.equal(retry.data.entry.resolvedUrl, '/new.png');
        const stored = app.dataRepo.lookupImageCacheEntries(adminUser.id, ['delayed']).delayed;
        assert.equal(stored.resolvedUrl, '/new.png');
        assert.ok(stored.lastUsedAt > 100);
        const reserve = expectedUserId => api('/v1/image-cache/version', {
            method: 'POST', token: adminToken, body: { expectedUserId }
        });
        assert.equal((await reserve(userB.id)).status, 409);
        const first = (await reserve(adminUser.id)).data.imageVersion;
        const next = (await reserve(adminUser.id)).data.imageVersion;
        assert.ok(first > 0 && next > first);
        assert.equal((await write(60001, '/fast.png', first)).status, 200);
        assert.equal((await write(1, '/slow.png', next)).status, 200);
        assert.equal((await write(60001, '/fast.png', first)).data.superseded, true);
        assert.equal((await write(120001, '/legacy.png')).data.superseded, true);
        assert.equal(app.dataRepo.lookupImageCacheEntries(adminUser.id, ['delayed']).delayed.resolvedUrl, '/slow.png');
    });

    await checkAsync('媒体配额支持无限制、管理员调整、用量统计及超额保护', async () => {
        const patch = (storageQuotaMb, token = adminToken) => api('/v1/admin/users/' + adminUser.id, {
            method: 'PATCH', token, body: { storageQuotaMb }
        });
        const me = await api('/v1/auth/me', { token: adminToken });
        assert.equal(me.data.user.storageQuotaMb, 0);
        assert.ok(me.data.user.storageUsedBytes > 0);
        const accounts = await api('/v1/admin/users', { token: adminToken });
        assert.equal(accounts.data.users.find(u => u.id === adminUser.id).storageUsedBytes, me.data.user.storageUsedBytes);
        assert.equal((await patch(0, userBToken)).status, 403);
        assert.equal((await patch(-1)).status, 400);
        assert.equal((await patch(1)).data.user.storageQuotaMb, 1);
        const stats = await api('/v1/files/stats', { token: adminToken });
        assert.equal(stats.data.remainingBytes, 1048576 - me.data.user.storageUsedBytes);
        const upload = () => api('/v1/files/images', {
            method: 'POST', token: adminToken, body: { data: 'data:image/png;base64,' + Buffer.alloc(1048576).toString('base64') }
        });
        assert.equal((await upload()).status, 413);
        assert.equal((await patch(0)).data.user.storageQuotaMb, 0);
        assert.equal((await upload()).status, 200);
        assert.equal((await api('/v1/files/stats', { token: adminToken })).data.remainingBytes, null);
    });

    await checkAsync('旧用量记录升级保留重复和缺失 ID，清空和费用回填按账号隔离', async () => {
        const config = { ...app.config, dbPath: path.join(tmpRoot, 'usage.db') };
        let db = openDatabase(config);
        try {
            const users = createUsersRepo(db, config);
            const a = users.createUser({ username: 'first', passwordHash: 'test' }).id;
            const b = users.createUser({ username: 'second', passwordHash: 'test' }).id;
            db.exec('DROP INDEX idx_usage_record; ALTER TABLE token_usage_logs DROP COLUMN record_id');
            const insert = db.prepare(`INSERT INTO token_usage_logs (id,user_id,type,model,meta_json,created_at)
                VALUES (?,?,'chat','model',?,1)`);
            const row = { id: 'same', timestamp: 1, model: 'model' };
            insert.run('1', a, JSON.stringify(row));
            insert.run('2', a, JSON.stringify(row));
            insert.run('3', a, '{}');
            insert.run('4', b, JSON.stringify(row));
            db.close();
            db = openDatabase(config);
            const repo = createDataRepo(db, config);
            const migrated = repo.getTokenUsageHistory(a);
            assert.equal(new Set(migrated.map(r => r.id)).size, 3);
            repo.saveTokenUsageHistory(b, [{ ...row, usageLogKey: 'log', actualQuota: 20, model: 'stale' }]);
            assert.ok(repo.getTokenUsageHistory(a).every(r => !r.actualQuota));
            repo.saveTokenUsageHistory(a, [], { clear: true });
            assert.equal(repo.usageVersion(a), 1);
            assert.equal(repo.usageVersion(b), 0);
            assert.equal(repo.getTokenUsageHistory(b)[0].actualQuota, 20);
            assert.equal(repo.getTokenUsageHistory(b)[0].model, 'model');
        } finally {
            db.close();
        }
    });

    await checkAsync('旧 1024 MB 配额只迁移一次，保留其他额度与后续手动设置', async () => {
        const config = { ...app.config, dbPath: path.join(tmpRoot, 'quota.db'), defaultStorageQuotaMb: 1024 };
        let db = openDatabase(config);
        try {
            const repo = createUsersRepo(db, config);
            const legacy = repo.createUser({ username: 'legacy', passwordHash: 'test' });
            const custom = repo.createUser({ username: 'custom', passwordHash: 'test', storageQuotaMb: 80 });
            assert.equal(repo.createUser({ username: 'unlimited', passwordHash: 'test', storageQuotaMb: 0 }).storageQuotaMb, 0);
            db.exec("DELETE FROM system_config WHERE key = 'storage_quota_zero_unlimited_v1'");
            db.close();
            config.defaultStorageQuotaMb = 0;
            db = openDatabase(config);
            const upgraded = createUsersRepo(db, config);
            assert.equal(upgraded.getAccountInfo(legacy.id).storageQuotaMb, 0);
            assert.equal(upgraded.getAccountInfo(custom.id).storageQuotaMb, 80);
            upgraded.updateUserByAdmin(legacy.id, { storageQuotaMb: 1024 });
            db.close();
            db = openDatabase(config);
            assert.equal(createUsersRepo(db, config).getAccountInfo(legacy.id).storageQuotaMb, 1024);
        } finally {
            db.close();
        }
    });

    console.log('\n[4] Google Antigravity ACP 按 user_id 严格隔离与管理员权限管控');

    await checkAsync('未获授权的普通用户调用内置 ACP 返回 403；获授权后独立分配专属 HOME 目录；禁用账号立刻吊销会话', async () => {
        const denied = await api('/v1/acp/status', { token: userBToken });
        assert.equal(denied.status, 403);

        // 管理员为 Bob 开启内置 ACP
        const grant = await api(`/v1/admin/users/${userB.id}`, {
            method: 'PATCH',
            token: adminToken,
            body: { acpEnabled: true }
        });
        assert.equal(grant.status, 200);
        assert.equal(grant.data.user.acpEnabled, true);

        const poolA = app.acpPool.getOrCreateForUser(adminUser.id);
        const poolB = app.acpPool.getOrCreateForUser(userB.id);
        assert.notEqual(poolA.bridge.homeDir, poolB.bridge.homeDir, '不同用户严禁共享同一个 ACP HOME 目录');
        assert.ok(poolA.bridge.homeDir.includes(adminUser.id));
        assert.ok(poolB.bridge.homeDir.includes(userB.id));

        // 管理员禁用 Bob -> 立即吊销会话并清理 Bob 的 ACP 实例
        const disable = await api(`/v1/admin/users/${userB.id}`, {
            method: 'PATCH',
            token: adminToken,
            body: { status: 'disabled' }
        });
        assert.equal(disable.status, 200);
        const afterDisable = await api('/v1/auth/me', { token: userBToken });
        assert.equal(afterDisable.status, 401);
        assert.equal(app.acpPool.size(), 1);
    });

    console.log('\n[5] 乐观锁并发控制、SSE 多端实时同步、CORS 白名单与旧版 state.json 迁移');

    await checkAsync('乐观锁 If-Match 冲突返回 409 且 SSE 实时广播给同账号另一设备', async () => {
        const cur = await api('/v1/settings', { token: adminToken });
        const rev = cur.data.revision;

        // 模拟手机端建立 SSE 监听
        const sseController = new AbortController();
        const sseRes = await fetch(`${baseUrl}/v1/events?clientId=phone-1`, {
            headers: { Authorization: `Bearer ${adminToken}` },
            signal: sseController.signal
        });
        assert.equal(sseRes.status, 200);
        assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
        const reader = sseRes.body.getReader();
        const dec = new TextDecoder();
        let sseBuf = '';
        const readChunk = async () => {
            const { value } = await reader.read();
            if (value) sseBuf += dec.decode(value, { stream: true });
        };
        await readChunk(); // ready event

        // 电脑端写入设置
        const okWrite = await api('/v1/settings', {
            method: 'PUT',
            token: adminToken,
            headers: { 'X-RPHub-Client-Id': 'desktop-1', 'If-Match': String(rev) },
            body: { settings: { temperature: 0.85 } }
        });
        assert.equal(okWrite.status, 200);
        assert.equal(okWrite.data.revision, rev + 1);

        await readChunk();
        assert.ok(sseBuf.includes('event: sync') && sseBuf.includes('"entity":"settings"'));
        sseController.abort();

        // 拿旧 revision 再次写入 -> 409 Conflict
        const stale = await api('/v1/settings', {
            method: 'PUT',
            token: adminToken,
            headers: { 'If-Match': String(rev) },
            body: { settings: { temperature: 1.5 } }
        });
        assert.equal(stale.status, 409);
        assert.equal(stale.data.currentRevision, rev + 1);
    });

    await checkAsync('切换未配置密钥的提供商（openrouter/siliconflow）不会自动污染/复用其他提供商的 API Key', async () => {
        const switchRes = await api('/v1/settings', {
            method: 'PUT',
            token: adminToken,
            body: {
                settings: {
                    apiProviderId: 'openrouter',
                    apiKey: '',
                    apiProviderKeys: { openrouter: '', siliconflow: '' }
                }
            }
        });
        assert.equal(switchRes.status, 200);
        assert.equal(switchRes.data.secretStatus?.apiProviderKeys?.openrouter?.configured ?? false, false);
        assert.equal(switchRes.data.secretStatus?.apiProviderKeys?.siliconflow?.configured ?? false, false);

        const proxyModels = await api('/v1/proxy/models', {
            method: 'POST',
            token: adminToken,
            body: { apiUrl: 'https://openrouter.ai/api/v1', providerId: 'openrouter' }
        });
        assert.equal(proxyModels.status, 400);
    });

    await checkAsync('聊天消息增量差异写入与服务端分页查询（limit/beforeSeq）', async () => {
        const msgs = [
            { id: 'p1', role: 'user', content: '第1条' },
            { id: 'p2', role: 'assistant', content: '第2条' },
            { id: 'p3', role: 'user', content: '第3条' },
            { id: 'p4', role: 'assistant', content: '第4条' },
            { id: 'p5', role: 'user', content: '第5条' }
        ];
        const save1 = await api('/v1/scoped/chat/page-char-1', { method: 'PUT', token: adminToken, body: { data: msgs } });
        assert.equal(save1.status, 200);
        assert.equal(save1.data.count, 5);

        // 仅修改最后一条并新增第 6 条（验证增量 upsert）
        const msgs2 = [...msgs.slice(0, 4), { id: 'p5', role: 'user', content: '第5条-已编辑' }, { id: 'p6', role: 'assistant', content: '第6条' }];
        const save2 = await api('/v1/scoped/chat/page-char-1', { method: 'PUT', token: adminToken, headers: { 'If-Match': String(save1.data.revision) }, body: { data: msgs2 } });
        assert.equal(save2.status, 200);
        assert.equal(save2.data.count, 6);

        for (const method of ['PUT', 'DELETE']) {
            const stale = await api('/v1/scoped/chat/page-char-1', {
                method, token: adminToken, headers: { 'If-Match': String(save1.data.revision) },
                body: method === 'PUT' ? { data: [] } : undefined
            });
            assert.equal(stale.status, 409);
            assert.equal(stale.data.currentRevision, save2.data.revision);
        }
        const bad = await api('/v1/scoped/chat/page-char-1', {
            method: 'PUT', token: adminToken, headers: { 'If-Match': String(save2.data.revision) }, body: { data: {} }
        });
        assert.equal(bad.status, 400);
        const session = await api('/v1/character-session/page-char-1', { token: adminToken });
        assert.equal(session.data.revision, save2.data.revision);

        // 分页拉取最新 2 条
        const page1 = await api('/v1/scoped/chat/page-char-1?limit=2', { token: adminToken });
        assert.equal(page1.status, 200);
        assert.equal(page1.data.total, 6);
        assert.equal(page1.data.hasMore, true);
        assert.equal(page1.data.oldestSeq, 4);
        assert.deepEqual(page1.data.data.map(m => m.content), ['第5条-已编辑', '第6条']);

        // 向上翻页拉取 beforeSeq=4 的 2 条
        const page2 = await api('/v1/scoped/chat/page-char-1?limit=2&beforeSeq=4', { token: adminToken });
        assert.equal(page2.status, 200);
        assert.equal(page2.data.hasMore, true);
        assert.equal(page2.data.oldestSeq, 2);
        assert.deepEqual(page2.data.data.map(m => m.content), ['第3条', '第4条']);

        // 截断删除后 3 条，验证尾部 DELETE
        const save3 = await api('/v1/scoped/chat/page-char-1', { method: 'PUT', token: adminToken, headers: { 'If-Match': String(save2.data.revision) }, body: { data: msgs.slice(0, 3) } });
        assert.equal(save3.status, 200);
        assert.equal(save3.data.count, 3);
        const full = await api('/v1/scoped/chat/page-char-1', { token: adminToken });
        assert.equal(full.data.data.length, 3);
    });

    await checkAsync('旧设备、空列表和格式错误的保存不能删除角色或聊天', async () => {
        const get = async () => (await api('/v1/characters?mode=summary', { token: adminToken })).data;
        const put = (revision, characters) => api('/v1/characters', {
            token: adminToken, method: 'PUT', headers: { 'If-Match': String(revision) }, body: { characters }
        });
        const old = await get();
        const added = await put(old.revision, [{ uuid: 'device-b', name: 'B' }]);
        assert.equal(added.status, 200);
        const rev = added.data.revision;
        assert.equal((await api('/v1/scoped/chat/device-b', {
            method: 'PUT', token: adminToken, body: { data: [{ content: 'keep' }] }
        })).status, 200);
        assert.equal((await put(old.revision, old.characters)).status, 409);
        for (const bad of [{}, null, [null], [{}], [{uuid:'a'}, {uuid:'a'}]]) {
            assert.equal((await put(rev, bad)).status, 400);
        }
        assert.equal((await put(rev, [])).status, 200);
        assert.equal((await get()).characters.length, old.characters.length + 1);
        const chat = async () => (await api('/v1/scoped/chat/device-b', { token: adminToken })).data.data;
        assert.equal((await chat())[0].content, 'keep');
        assert.equal((await api('/v1/characters/device-b', {
            method: 'DELETE', token: adminToken, headers: { 'If-Match': String(rev) }
        })).status, 200);
        assert.equal((await chat()).length, 0);
    });

    await checkAsync('CORS_ORIGINS 白名单严格放行授权源、拒绝未知源', async () => {
        const okCors = await api('/v1/health', { headers: { Origin: 'https://rp.allowed.test' } });
        assert.equal(okCors.headers.get('access-control-allow-origin'), 'https://rp.allowed.test');

        const badCors = await api('/v1/health', { headers: { Origin: 'https://evil.example.com' } });
        assert.equal(badCors.headers.get('access-control-allow-origin'), null);
    });
} finally {
    mockUpstream.close();
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
}

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
