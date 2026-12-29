// SQLite 每日自动热备份与轮转服务（零外部依赖，基于 SQLite 原生 VACUUM INTO）。
// - 每天自动生成一份自包含一致快照：<DATA_DIR>/backups/rphub-daily-YYYY-MM-DD.db
// - 默认保留最近 3 份（可通过 AUTO_BACKUP_KEEP 配置），自动清理更早的每日备份
// - 绝不触碰手动备份目录、旧版 state-*.json 等非每日自动备份文件

import { Worker } from 'node:worker_threads';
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

export const listDailyBackups = backupsDir => {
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

export const createAutoBackupService = ({ config, usersRepo, log = console.log } = {}) => {
    const enabled = config?.autoBackupEnabled !== false;
    const keepCount = Math.max(1, Math.min(30, Math.round(Number(config?.autoBackupKeep) || 3)));
    const backupsDir = config?.backupsDir || path.join(config.dataDir, 'backups');
    const checkIntervalMs = Math.max(10_000, Number(config?.autoBackupCheckIntervalMs) || 60 * 60 * 1000);
    const startupDelayMs = Math.max(0, Number(config?.autoBackupStartupDelayMs ?? 15_000));

    let startupTimer = null;
    let periodicTimer = null;
    let running;
    const listBackups = () => listDailyBackups(backupsDir);

    const runBackupNow = async ({ date = new Date(), force = false } = {}) => {
        if (running) return { ok: false, skipped: true, reason: 'already_running' };
        try {
            if (!force && usersRepo?.countUsers() <= 0) {
                return { ok: true, skipped: true, reason: 'no_users' };
            }
            const dateTag = typeof date === 'string' ? date : formatLocalDate(date);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateTag)) throw new Error('无效的备份日期');
            running = new Promise((resolve, reject) => {
                const worker = new Worker(new URL('./auto-backup-worker.js', import.meta.url), {
                    workerData: { dbPath: config.dbPath, dataDir: config.dataDir, backupsDir, keepCount, dateTag, force },
                    execArgv: []
                });
                let result;
                worker.on('message', message => {
                    if (message.log) log(...message.log);
                    else result = message.result;
                });
                worker.once('error', reject);
                worker.once('exit', code => {
                    if (code === 0 && result) resolve(result);
                    else reject(new Error('备份线程异常退出 (' + code + ')'));
                });
            });
            return await running;
        } catch (err) {
            log('[auto-backup] 自动备份失败:', err?.message || err);
            return { ok: false, error: err?.message || String(err) };
        } finally {
            running = null;
        }
    };

    const start = () => {
        if (!enabled) return;
        const safeTick = () => { void runBackupNow(); };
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
        return running?.catch(() => {});
    };

    return { start, stop, runBackupNow, listBackups, keepCount, backupsDir };
};
