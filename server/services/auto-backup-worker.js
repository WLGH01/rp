// Keep SQLite work, filesystem checks and rotation off the HTTP event loop.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { listDailyBackups } from './auto-backup.js';

const { dbPath, dataDir, backupsDir, keepCount, dateTag, force } = workerData;
const log = (...args) => parentPort.postMessage({ log: args });

const pruneOldBackups = () => {
    const files = listDailyBackups(backupsDir);
    const removed = [];
    for (const entry of files.slice(keepCount)) {
        try {
            fs.unlinkSync(entry.path);
            removed.push(entry.name);
        } catch (err) {
            log('[auto-backup] 清理旧备份失败:', entry.name, err?.message || err);
        }
    }
    return removed;
};

const syncSecretKeyBackup = () => {
    try {
        const src = path.join(dataDir, '.secret.key');
        if (!fs.existsSync(src)) return;
        const dst = path.join(backupsDir, '.secret.key.bak');
        const srcBuf = fs.readFileSync(src);
        if (fs.existsSync(dst)) {
            const dstBuf = fs.readFileSync(dst);
            if (dstBuf.equals(srcBuf)) return;
        }
        fs.writeFileSync(dst, srcBuf, { mode: 0o600 });
        try { fs.chmodSync(dst, 0o600); } catch { }
    } catch { }
};

const runBackup = () => {
    fs.mkdirSync(backupsDir, { recursive: true });
    const fileName = `rphub-daily-${dateTag}.db`;
    const targetPath = path.join(backupsDir, fileName);

    if (!force && fs.existsSync(targetPath)) {
        const removed = pruneOldBackups();
        return { ok: true, skipped: true, reason: 'already_exists', fileName, path: targetPath, removed };
    }

    const tmpPath = path.join(backupsDir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
    try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            db.exec('PRAGMA busy_timeout = 8000');
            db.prepare('VACUUM INTO ?').run(tmpPath);
        } finally {
            db.close();
        }
        // Replace only after the complete snapshot is closed.
        fs.renameSync(tmpPath, targetPath);
    } catch (err) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { }
        throw err;
    }

    syncSecretKeyBackup();
    const removed = pruneOldBackups();
    const sizeMb = (fs.statSync(targetPath).size / (1024 * 1024)).toFixed(2);
    log(`[auto-backup] 已生成每日备份 ${fileName} (${sizeMb} MB)，保留最近 ${keepCount} 份${removed.length ? `，已清理旧备份: ${removed.join(', ')}` : ''}`);
    return { ok: true, skipped: false, fileName, path: targetPath, removed };
};

parentPort.postMessage({ result: runBackup() });
