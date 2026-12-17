#!/usr/bin/env node
// 验证 RP-Hub 原生 CardVault 双向同步接口（X-API-Key 鉴权、list、import 幂等与头像落盘、delete）

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRphubServer } from '../server/index.js';

const TINY_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rphub-cv-sync-test-'));
const syncKey = 'rph_sync_test_key_1234567890';
const app = createRphubServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpRoot,
    secretKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    cardvaultSyncApiKey: syncKey,
    log: () => {}
});

await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
const { port } = app.server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const call = async (pathname, { method = 'GET', headers = {}, body } = {}) => {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json();
    return { status: res.status, data };
};

try {
    // 1. 先注册一个管理员账号
    const reg = await call('/v1/auth/register', {
        method: 'POST',
        body: { username: 'cv_admin', password: 'password123', displayName: 'CV Admin' }
    });
    assert.equal(reg.status, 200);
    const adminToken = reg.data.token;

    // 2. 无 Key / 错误 Key 返回 401
    const unauth = await call('/sync/list');
    assert.equal(unauth.status, 401);
    const wrong = await call('/api/sync/list', { headers: { 'X-API-Key': 'wrong-key' } });
    assert.equal(wrong.status, 401);

    // 3. 初始列表为空
    const empty = await call('/sync/list', { headers: { 'X-API-Key': syncKey } });
    assert.equal(empty.status, 200);
    assert.equal(empty.data.cards.length, 0);

    // 4. 从 CardVault 导入角色卡（含 PNG 头像、世界书、正则、备用开场白）
    const cardVaultId = '11111111-2222-3333-4444-555555555555';
    const imp = await call('/sync/import', {
        method: 'POST',
        headers: { 'X-API-Key': syncKey },
        body: {
            card_id: cardVaultId,
            name: 'Aria',
            filename: 'Aria.png',
            tags: ['Fantasy', 'Mage'],
            png_base64: TINY_PNG_BASE64,
            card_data: {
                spec: 'chara_card_v2',
                data: {
                    name: 'Aria',
                    description: 'Silver-haired archmage.',
                    personality: 'Curious and kind',
                    first_mes: 'Welcome to the astral spire!',
                    alternate_greetings: ['Good evening, traveler.'],
                    creator: 'Tester',
                    tags: ['Fantasy', 'Mage'],
                    character_book: {
                        entries: [{ keys: ['spire'], content: 'Ancient floating tower.' }]
                    },
                    extensions: {
                        regex_scripts: [
                            { id: 'r1', scriptName: 'HideThought', findRegex: '/<thought>.*?<\\/thought>/g', replaceString: '' }
                        ]
                    }
                }
            }
        }
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.data.ok, true);
    const remoteId = imp.data.remote_id;
    assert.ok(remoteId);

    // 4b. 验证第一次导入后角色卡（含世界书、正则、备用开场白、PNG 头像）完整写入及头像元数据/接口
    const listAfterFirst = await call('/sync/list', { headers: { 'X-API-Key': syncKey } });
    assert.equal(listAfterFirst.status, 200);
    assert.equal(listAfterFirst.data.cards.length, 1);
    assert.equal(listAfterFirst.data.cards[0].has_avatar, true);
    assert.ok(listAfterFirst.data.cards[0].avatar_url.startsWith('/api/sync/avatar/'));
    assert.equal(listAfterFirst.data.cards[0].card_data.data.character_book.entries.length, 1);
    assert.equal(listAfterFirst.data.cards[0].card_data.data.extensions.regex_scripts.length, 1);
    assert.deepEqual(listAfterFirst.data.cards[0].card_data.data.alternate_greetings, ['Good evening, traveler.']);

    const avatarUnauth = await fetch(`${baseUrl}${listAfterFirst.data.cards[0].avatar_url}`);
    assert.equal(avatarUnauth.status, 401);
    const avatarOk = await fetch(`${baseUrl}${listAfterFirst.data.cards[0].avatar_url}`, {
        headers: { 'X-API-Key': syncKey }
    });
    assert.equal(avatarOk.status, 200);
    const avatarBytes = Buffer.from(await avatarOk.arrayBuffer());
    assert.deepEqual(avatarBytes, Buffer.from(TINY_PNG_BASE64, 'base64'));
    const avatarMissing = await call('/api/sync/avatar/non-existent-uuid', {
        headers: { 'X-API-Key': syncKey }
    });
    assert.equal(avatarMissing.status, 404);

    // 5. 同 card_id 再次导入应幂等更新而非重复创建；不同 card_id 但同名也应去重复用
    const imp2 = await call('/api/sync/import', {
        method: 'POST',
        headers: { 'X-API-Key': syncKey },
        body: {
            card_id: cardVaultId,
            name: 'Aria Updated',
            tags: ['Fantasy', 'Archmage'],
            card_data: { spec: 'chara_card_v2', data: { name: 'Aria Updated', description: 'Updated bio' } }
        }
    });
    assert.equal(imp2.status, 200);
    assert.equal(imp2.data.remote_id, remoteId);

    const impByName = await call('/api/sync/import', {
        method: 'POST',
        headers: { 'X-API-Key': syncKey },
        body: {
            card_id: '99999999-8888-7777-6666-555555555555',
            name: '  aria updated ',
            tags: ['Fantasy', 'Deduped'],
            card_data: { spec: 'chara_card_v2', data: { name: 'Aria Updated', description: 'Deduped bio' } }
        }
    });
    assert.equal(impByName.status, 200);
    assert.equal(impByName.data.remote_id, remoteId);

    // 6. 验证 /sync/list 与用户角色列表均可见且头像已落盘为 /api/v1/files/...
    const listRes = await call('/api/sync/list', { headers: { 'X-API-Key': syncKey } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.cards.length, 1);
    assert.equal(listRes.data.cards[0].name, 'aria updated');
    assert.deepEqual(listRes.data.cards[0].tags, ['Fantasy', 'Deduped']);

    const userChars = await call('/v1/characters', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(userChars.status, 200);
    assert.equal(userChars.data.characters.length, 1);
    assert.ok(String(userChars.data.characters[0].avatar).startsWith('/api/v1/files/'));

    // 6b. 管理员后台可读取、自定义保存并随机重置同步密钥且无需重启立即生效
    const adminInfo = await call('/v1/admin/users', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(adminInfo.status, 200);
    assert.equal(adminInfo.data.system.cardvaultSyncApiKey, syncKey);

    const customKey = 'rph_sync_custom_secret_2026';
    const saveCustom = await call('/v1/admin/system', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { cardvaultSyncApiKey: customKey }
    });
    assert.equal(saveCustom.status, 200);
    assert.equal(saveCustom.data.system.cardvaultSyncApiKey, customKey);
    assert.equal((await call('/sync/list', { headers: { 'X-API-Key': syncKey } })).status, 401);
    assert.equal((await call('/sync/list', { headers: { 'X-API-Key': customKey } })).status, 200);

    const rotated = await call('/v1/admin/system', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { rotateCardvaultSyncKey: true }
    });
    assert.equal(rotated.status, 200);
    const activeKey = rotated.data.system.cardvaultSyncApiKey;
    assert.ok(activeKey.startsWith('rph_sync_') && activeKey !== customKey);
    assert.equal((await call('/sync/list', { headers: { 'X-API-Key': customKey } })).status, 401);
    assert.equal((await call('/sync/list', { headers: { 'X-API-Key': activeKey } })).status, 200);

    // 7. 删除接口校验
    const delRes = await call('/sync/delete', {
        method: 'POST',
        headers: { 'X-API-Key': activeKey },
        body: { remote_ids: [remoteId], card_ids: ['99999999-8888-7777-6666-555555555555'] }
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.deleted_count, 1);

    const afterDel = await call('/sync/list', { headers: { 'X-API-Key': activeKey } });
    assert.equal(afterDel.data.cards.length, 0);

    // A batch emits one event, excluding edits to existing cards.
    assert.equal((await call('/sync/events')).status, 401);
    const stream = await fetch(baseUrl + '/api/sync/events', {
        headers: { 'X-API-Key': activeKey }, signal: AbortSignal.timeout(5000)
    });
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
        const auth = { Authorization: 'Bearer ' + adminToken };
        const state = await call('/v1/characters', { headers: auth });
        const created = await call('/v1/characters', {
            method: 'POST', headers: { ...auth, 'If-Match': String(state.data.revision) },
            body: { uuid: 'one', name: 'First' }
        });
        assert.equal(created.status, 201);
        const batch = await call('/v1/characters', {
            method: 'PUT', headers: { ...auth, 'If-Match': String(created.data.revision) },
            body: { characters: [{ uuid: 'one', name: 'Edited' }, { uuid: 'two', name: 'Second' }] }
        });
        assert.equal(batch.status, 200);
        let events = '';
        while (events.split('\n\n').length < 4) {
            const { value, done } = await reader.read();
            assert.ok(!done);
            events += value;
        }
        assert.deepEqual(events.trim().split('\n\n'), [
            ': ready', 'data: {"added":["one"]}', 'data: {"added":["two"]}'
        ]);
        const delta = await call('/api/sync/list?id=two', { headers: { 'X-API-Key': activeKey } });
        assert.equal(delta.data.partial, true);
        assert.deepEqual(delta.data.cards.map(c => c.remote_id), ['two']);
        const inventory = await call('/sync/list?inventory=1', { headers: { 'X-API-Key': activeKey } });
        assert.equal(inventory.data.inventory, true);
        assert.deepEqual(inventory.data.cards.sort((a,b) => a.remote_id.localeCompare(b.remote_id)), [
            { remote_id: 'one', name: 'Edited' }, { remote_id: 'two', name: 'Second' }
        ]);
        const removed = await call('/v1/characters/two', {
            method: 'DELETE', headers: { ...auth, 'If-Match': String(batch.data.revision) }
        });
        assert.equal(removed.status, 200);
        let notice = '';
        while (!notice.includes('\n\n')) {
            const { value, done } = await reader.read();
            assert.ok(!done);
            notice += value;
        }
        assert.equal(notice.trim(), 'data: {"removed":["two"]}');
    } finally {
        await reader.cancel();
    }

    console.log('RP-Hub CardVault sync integration test PASSED!');
} finally {
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
}
