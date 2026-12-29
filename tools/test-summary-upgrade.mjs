import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db/database.js';
import { createDataRepo } from '../server/db/data-repo.js';
import { createUsersRepo } from '../server/db/users-repo.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-summary-'));
const config = { dbPath: path.join(dir, 'test.db'), usersDir: dir, logsDir: dir, defaultStorageQuotaMb: 0 };
let db;
try {
    db = openDatabase(config);
    const users = createUsersRepo(db, config);
    const [a, b] = ['alice', 'bravo'].map(username => users.createUser({ username, passwordHash: 'demo' }).id);
    const before = createDataRepo(db, config);
    const card = { uuid: 'same', name: 'Alice', worldInfo: [{ content: 'x'.repeat(100000) }], first_mes: 'hello' };
    before.replaceCharacters(a, [card, { uuid: 'other', name: 'Other' }], 0);
    before.upsertCharacter(b, { ...card, name: 'Bravo' });
    const rev = before.revisionOf(a, 'cards');
    const expected = before.listCharacters(a, { summary: true });
    before.saveBranchesState(a, 'same', { activeBranchId: 'main' }, 0);
    before.saveBranchesState(a, 'same', { activeBranchId: 'alt' }, 1);
    // Reopen the same database without the new schema, retaining original cards.
    db.exec(`DROP TRIGGER summary_insert; DROP TRIGGER summary_update; DROP TABLE character_summaries;
             DELETE FROM sync_revisions WHERE kind = 'branches';`);
    db.close();
    db = openDatabase(config);
    const repo = createDataRepo(db, config);
    const missing = () => db.prepare('SELECT COUNT(*) AS n FROM character_summaries WHERE summary_json IS NULL').get().n;
    const list = uid => repo.listCharacters(uid, { summary: true });
    assert.equal(missing(), 3);
    assert.deepEqual(list(a), expected);
    assert.equal(missing(), 1);
    assert.equal(repo.revisionOf(a, 'cards'), rev);
    assert.equal(repo.getCharacterSession(a, 'same').branchRevision, 2);
    assert.throws(() => repo.saveBranchesState(a, 'same', {}, 1), { statusCode: 409 });
    assert.equal(list(b)[0].name, 'Bravo');
    assert.equal(missing(), 0);
    const rows = list(a).reverse();
    rows[1].rating = 8;
    repo.replaceCharacters(a, rows, rev);
    assert.equal(missing(), 0);
    assert.deepEqual(list(a).map(c => c.uuid), ['other', 'same']);
    assert.equal(list(a)[1].rating, 8);
    assert.deepEqual(repo.getCharacter(a, 'same').worldInfo, card.worldInfo);
    repo.upsertCharacter(a, { ...card, name: 'Renamed' });
    assert.equal(list(a)[1].name, 'Renamed');
    repo.deleteCharacter(a, 'same');
    assert.equal(list(a).length, 1);
    assert.equal(list(b)[0].name, 'Bravo');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    console.log('Passed: upgrade, lazy backfill, account isolation, sorting, edits, deletes and branch revisions');
} finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
}
