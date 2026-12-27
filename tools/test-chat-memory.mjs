// 对比 node tools/test-chat-memory.mjs 和 node --optimize-for-size tools/test-chat-memory.mjs。
// 使用临时文件数据库，含中文内容和 ASCII 元数据，每轮约 47 MiB。RSS 受平台和 GC 时机影响。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { openDatabase } from '../server/db/database.js';
import { createUsersRepo } from '../server/db/users-repo.js';
import { createDataRepo } from '../server/db/data-repo.js';
import { readJsonBody } from '../server/http-utils.js';

const request = chunks => Readable.from(chunks, { objectMode: false });
const bytes = Buffer.from('{"text":"中文🌏"}');
const split = Array.from(bytes, byte => Buffer.from([byte]));
assert.deepEqual(await readJsonBody(request(split), bytes.length), { text: '中文🌏' });
await assert.rejects(readJsonBody(request(split), bytes.length - 1), { statusCode: 413 });
await assert.rejects(readJsonBody(request([Buffer.from('{')])), { statusCode: 400 });

function* messages() {
    yield Buffer.from('[');
    for (let i = 0; i < 1024; i++) {
        const row = { role: 'assistant', content: '中文'.repeat(4000), note: 'x'.repeat(24000) };
        yield Buffer.from((i ? ',' : '') + JSON.stringify(row));
    }
    yield Buffer.from(']');
}

const dir = fs.mkdtempSync(path.resolve('.rp-chat-test-'));
const config = { dbPath: path.join(dir, 'test.db'), usersDir: dir, logsDir: dir, defaultStorageQuotaMb: 0 };
let db;
try {
    db = openDatabase(config);
    const user = createUsersRepo(db, config).createUser({ username: 'test', passwordHash: 'demo' });
    const repo = createDataRepo(db, config);
    for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const data = await readJsonBody(request(messages()), 64 * 1024 * 1024);
        const result = repo.saveChatMessages(user.id, 'test', data, i ? 1 : 0);
        assert.equal(result.changed, i === 0);
        assert.equal(result.revision, 1);
        assert.equal(result.count, 1024);
        console.log('round', i + 1, Math.round(performance.now() - start), 'ms, peak RSS',
            Math.round(process.resourceUsage().maxRSS / 1024), 'MiB');
    }
    const deferred = repo.getCharacterSession(user.id, 'test', null, { deferChat: true });
    assert.equal(deferred.chat, undefined);
    let bytesSent = 0, largest = 0, chunks = 0;
    for (const part of repo.chatJsonChunks(user.id, 'test', 1)) {
        const size = Buffer.byteLength(part);
        bytesSent += size;
        largest = Math.max(largest, size);
        chunks++;
    }
    assert.ok(chunks > 100 && largest < 256 * 1024);
    console.log('Full chat bytes', bytesSent, 'largest chunk', largest, 'chunks', chunks);
    const slowReader = repo.chatJsonChunks(user.id, 'test', 1);
    assert.ok(slowReader.next().value.length);
    const edited = [{ role: 'assistant', content: '更新', note: '保留' }];
    const patch = { baseLength: 1024, changes: [{ start: 512, remove: 1, items: edited }] };
    const start = performance.now();
    const update = repo.saveChatMessages(user.id, 'test', patch, 1, { incremental: true });
    console.log('patch one row', (performance.now() - start).toFixed(2), 'ms,', Buffer.byteLength(JSON.stringify(patch)), 'bytes');
    assert.equal(update.revision, 2);
    assert.throws(() => slowReader.next(), /聊天在读取时已更新/);
    assert.equal(update.count, 1024);
    const delta = repo.getCharacterSession(user.id, 'test', { scope: 'test', version: 1, length: 1024 });
    assert.equal(delta.chat, undefined);
    assert.equal(delta.chatDelta.changes[0].items[0].note, '保留');
    assert.equal(repo.saveChatMessages(user.id, 'test', patch, 2, { incremental: true }).changed, false);
    assert.throws(() => repo.saveChatMessages(user.id, 'test', { ...patch, baseLength: 999 }, 2,
        { incremental: true }), { statusCode: 409 });
    assert.equal(repo.saveChatMessages(user.id, 'test', edited, 2).revision, 3);
    const rows = repo.getChatMessages(user.id, 'test');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, '更新');
    assert.equal(rows[0].note, '保留');
} finally {
    db?.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(config.dbPath + suffix, { force: true });
    fs.rmdirSync(dir);
}
