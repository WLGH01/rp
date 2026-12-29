import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRphubServer } from '../server/index.js';
import { createAutoBackupService } from '../server/services/auto-backup.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rphub-autobackup-test-'));

try {
    const app = createRphubServer({
        dataDir: tmpDir,
        port: 0,
        autoBackupEnabled: true,
        autoBackupKeep: 3,
        autoBackupStartupDelayMs: 60_000,
        log: () => {}
    });

    // 1. 无用户时自动跳过，避免备份空库
    const emptyRes = await app.autoBackup.runBackupNow({ date: '2026-12-01' });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.skipped, true);
    assert.equal(emptyRes.reason, 'no_users');
    assert.equal(app.autoBackup.listBackups().length, 0);

    // 创建一个管理员账号并写入设置
    const admin = app.usersRepo.createUser({
        username: 'admin',
        displayName: 'Admin',
        passwordHash: 'scrypt:00112233445566778899aabbccddeeff:00',
        role: 'admin'
    });
    app.dataRepo.saveSettingsBundle(admin.id, {
        settings: {
            apiProviderId: 'custom',
            apiUrl: 'https://example.test/v1',
            apiKey: 'sk-test-secret-123456'
        }
    });

    // 在 backups 目录放一个无关的手动文件与目录，验证轮转绝不会误删
    const backupsDir = app.config.backupsDir;
    fs.mkdirSync(path.join(backupsDir, 'manual-recovery'), { recursive: true });
    fs.writeFileSync(path.join(backupsDir, 'state-2026-11-30.json'), '{}');

    // 2. 生成第 1 天备份并校验可读与内容一致
    const first = app.autoBackup.runBackupNow({ date: '2026-12-01' });
    const overlap = await app.autoBackup.runBackupNow({ date: '2026-12-01' });
    assert.equal(overlap.reason, 'already_running');
    const tick = await Promise.race([first.then(() => 'backup'), new Promise(resolve => setImmediate(() => resolve('tick')))]);
    assert.equal(tick, 'tick');
    const d1 = await first;
    assert.equal(d1.ok, true);
    assert.equal(d1.skipped, false);
    assert.equal(d1.fileName, 'rphub-daily-2026-12-01.db');
    assert.equal(fs.existsSync(d1.path), true);
    assert.equal(fs.existsSync(path.join(backupsDir, '.secret.key.bak')), true);

    const verifyDb = new DatabaseSync(d1.path, { readOnly: true });
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM users').get().c, 1);
    const savedRow = verifyDb.prepare('SELECT settings_json FROM user_settings WHERE user_id = ?').get(admin.id);
    assert.equal(JSON.parse(savedRow.settings_json).apiUrl, 'https://example.test/v1');
    verifyDb.close();

    // 3. 同一天重复触发应幂等跳过
    const d1Again = await app.autoBackup.runBackupNow({ date: '2026-12-01' });
    assert.equal(d1Again.ok, true);
    assert.equal(d1Again.skipped, true);
    assert.equal(d1Again.reason, 'already_exists');

    // 强制重建失败时，保留同日的有效备份，释放任务锁并清理临时文件。
    const original = fs.readFileSync(d1.path);
    const broken = createAutoBackupService({
        config: { ...app.config, dbPath: path.join(tmpDir, 'missing.db') },
        log() {}
    });
    const failed = await broken.runBackupNow({ date: '2026-12-01', force: true });
    assert.equal(failed.ok, false);
    assert.ok(failed.error);
    assert.deepEqual(fs.readFileSync(d1.path), original);
    assert.ok(!fs.readdirSync(backupsDir).some(name => name.endsWith('.tmp')));
    assert.equal((await broken.runBackupNow({ date: '2026-12-01' })).reason, 'already_exists');

    // 4. 连续 5 天备份，验证严格只保留最新 3 份，且不删手动备份
    await app.autoBackup.runBackupNow({ date: '2026-12-02' });
    await app.autoBackup.runBackupNow({ date: '2026-12-03' });
    const d4 = await app.autoBackup.runBackupNow({ date: '2026-12-04' });
    assert.deepEqual(d4.removed, ['rphub-daily-2026-12-01.db']);
    const d5 = await app.autoBackup.runBackupNow({ date: '2026-12-05' });
    assert.deepEqual(d5.removed, ['rphub-daily-2026-12-02.db']);

    const remaining = app.autoBackup.listBackups().map(b => b.name);
    assert.deepEqual(remaining, [
        'rphub-daily-2026-12-05.db',
        'rphub-daily-2026-12-04.db',
        'rphub-daily-2026-12-03.db'
    ]);
    assert.equal(fs.existsSync(path.join(backupsDir, 'state-2026-11-30.json')), true);
    assert.equal(fs.existsSync(path.join(backupsDir, 'manual-recovery')), true);

    const final = app.autoBackup.runBackupNow({ date: '2026-12-05', force: true });
    await app.close();
    assert.ok(fs.existsSync(d5.path));
    assert.equal((await final).ok, true);
    assert.ok(!fs.readdirSync(backupsDir).some(name => name.endsWith('.tmp')));
    console.log('PASS: test-auto-backup.mjs');
} finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { }
}
