// SQLite 每日自动热备份与轮转服务（零外部依赖，基于 SQLite 原生 VACUUM INTO）。
// - 每天自动生成一份自包含一致快照：<DATA_DIR>/backups/rphub-daily-YYYY-MM-DD.db
// - 默认保留最近 3 份（可通过 AUTO_BACKUP_KEEP 配置），自动清理更早的每日备份
// - 绝不触碰手动备份目录、旧版 state-*.json 等非每日自动备份文件

import fs from 'node:fs';
import path from 'node:path';

const DAILY_BACKUP_RE = /^rphub-daily-(\d{4}-\d{2}-\d{2})\.db$/;

export const formatLocalDate = (date = new Date()) => {
    const d = date instanceof Date ? date : new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
};

const escapeSqlString = (value) => String(value || '').replace(/'/g, "''");

export const createAutoBackupService = ({ db, config, usersRepo, log = console.log } = {}) => {
    const enabled = config?.autoBackupEnabled !== false;
    const keepCount = Math.max(1, Math.min(30, Math.round(Number(config?.autoBackupKeep) || 3)));
    const backupsDir = config?.backupsDir || path.join(config.dataDir, 'backups');
    const checkIntervalMs = Math.max(10_000, Number(config?.autoBackupCheckIntervalMs) || 60 * 60 * 1000);
    const startupDelayMs = Math.max(0, Number(config?.autoBackupStartupDelayMs ?? 15_000));

    let startupTimer = null;
    let periodicTimer = null;
    let running = false;

    const listBackups = () => {
        try {
            if (!fs.existsSync(backupsDir)) return [];
            return fs.readdirSync(backupsDir)
                .filter(name => DAILY_BACKUP_RE.test(name))
                .sort((a, b) => b.localeCompare(a))
                .map(name => {
                    const fullPath = path.join(backupsDir, name);
                    let size = 0;
                    let mtimeMs = 0;
                    try {
                        const st = fs.statSync(fullPath);
                        size = st.size;
                        mtimeMs = st.mtimeMs;
                    } catch { }
                    return { name, path: fullPath, size, mtimeMs };
                });
        } catch {
            return [];
        }
    };

    const pruneOldBackups = () => {
        const files = listBackups();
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
            const src = path.join(config.dataDir, '.secret.key');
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

    const runBackupNow = ({ date = new Date(), force = false } = {}) => {
        if (running) return { ok: false, skipped: true, reason: 'already_running' };
        running = true;
        try {
            if (!force && usersRepo && typeof usersRepo.countUsers === 'function' && usersRepo.countUsers() <= 0) {
                return { ok: true, skipped: true, reason: 'no_users' };
            }

            fs.mkdirSync(backupsDir, { recursive: true });
            const dateTag = typeof date === 'string' ? date : formatLocalDate(date);
            const fileName = `rphub-daily-${dateTag}.db`;
            const targetPath = path.join(backupsDir, fileName);

            if (!force && fs.existsSync(targetPath)) {
                const removed = pruneOldBackups();
                return { ok: true, skipped: true, reason: 'already_exists', fileName, path: targetPath, removed };
            }

            const tmpPath = path.join(backupsDir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
            try {
                if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
                db.exec(`VACUUM INTO '${escapeSqlString(tmpPath)}'`);
                if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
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
        } catch (err) {
            log('[auto-backup] 自动备份失败:', err?.message || err);
            return { ok: false, error: err?.message || String(err) };
        } finally {
            running = false;
        }
    };

    const start = () => {
        if (!enabled) return;
        const safeTick = () => {
            try { runBackupNow(); } catch (err) {
                log('[auto-backup] 定时检查异常:', err?.message || err);
            }
        };
        if (startupDelayMs > 0) {
            startupTimer = setTimeout(safeTick, startupDelayMs);
            startupTimer.unref?.();
        } else {
            safeTick();
        }
        periodicTimer = setInterval(safeTick, checkIntervalMs);
        periodicTimer.unref?.();
    };

    const stop = () => {
        if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
        if (periodicTimer) {
            clearInterval(periodicTimer);
            periodicTimer = null;
        }
    };

    return { start, stop, runBackupNow, listBackups, keepCount, backupsDir };
};
