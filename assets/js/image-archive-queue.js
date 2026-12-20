// 按账号独立保存待归档原图。启动只读元数据，上传和回显时才读取单张原图。
window.RPHubImageArchiveQueue = (() => {
    const delays = [10000, 30000, 120000];
    // 单次上传和索引请求分别最多 60 秒和 15 秒。页面异常关闭后允许另一页接手。
    const leaseMs = 90000;
    // 只有两条都是旧版记录或离线记录时才用客户端时间比较。
    const compareVersions = (left, right) => {
        const a = Number(left?.imageVersion) || 0, b = Number(right?.imageVersion) || 0;
        return a || b ? a - b : (Number(left?.generatedAt) || 0) - (Number(right?.generatedAt) || 0);
    };
    const isNewer = (current, incoming) => compareVersions(current?.entry, incoming.entry) > 0;

    function openStore(owner) {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('rphub-image-archive-' + owner, 1);
            request.onerror = () => reject(request.error);
            request.onupgradeneeded = () => {
                request.result.createObjectStore('jobs', { keyPath: 'key' });
                request.result.createObjectStore('images');
            };
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => db.close();
                function transaction(mode, work) {
                    return new Promise((done, fail) => {
                        const tx = db.transaction(['jobs', 'images'], mode);
                        tx.onabort = () => fail(tx.error || new Error('本地存储事务中断'));
                        const result = work(tx.objectStore('jobs'), tx.objectStore('images'));
                        tx.oncomplete = () => done(result?.result);
                    });
                }
                resolve({
                    list: () => transaction('readonly', jobs => jobs.getAll()),
                    read: async job => {
                        const row = await transaction('readonly', (_, images) => images.get(job.key));
                        // 另一页可能完成了上传，或已用新的原图替换相同提示词。
                        return row?.id === job.id ? row.data : null;
                    },
                    put: (job, data) => transaction('readwrite', (jobs, images) => {
                        // 不同标签页只共享数据库。比较版本和写入两张表必须在同一事务里完成。
                        const get = jobs.get(job.key);
                        get.onsuccess = () => {
                            if (isNewer(get.result, job)) return;
                            jobs.put(job);
                            images.put({ id: job.id, data }, job.key);
                        };
                        return get;
                    }),
                    // 认领与检查在同一个读写事务中完成，局域网 HTTP 也无需 Web Locks。
                    claim: (job, manual) => transaction('readwrite', jobs => {
                        const result = {};
                        const get = jobs.get(job.key);
                        get.onsuccess = () => {
                            const row = get.result;
                            if (row?.id !== job.id) return;
                            const now = Date.now();
                            if (row.leaseUntil > now) {
                                result.result = { due: Math.min(row.leaseUntil, now + 5000) };
                            } else if (!manual && (row.error || row.due > now)) {
                                result.result = { due: row.due, error: row.error, attempt: row.attempt };
                            } else {
                                row.leaseUntil = now + leaseMs;
                                jobs.put(row);
                                result.result = { leaseUntil: row.leaseUntil, attempt: manual ? 0 : row.attempt };
                            }
                        };
                        return result;
                    }),
                    // 其他标签页或重绘可能已经替换了同一 tag 的原图。
                    finish: (job, remove, leaseUntil) => transaction('readwrite', (jobs, images) => {
                        const get = jobs.get(job.key);
                        get.onsuccess = () => {
                            if (get.result?.id !== job.id || get.result.leaseUntil !== leaseUntil) return;
                            if (remove) {
                                jobs.delete(job.key);
                                images.delete(job.key);
                            } else jobs.put({ ...job, leaseUntil: 0 });
                        };
                    }),
                    close: () => db.close()
                });
            };
        });
    }

    function create({ owner, isCurrent, upload, commit, changed, warn, open = openStore }) {
        const jobs = new Map();
        const volatile = new Map();
        const saving = new WeakSet();
        const manualRetries = new WeakSet();
        let store, timer, running = false, closed = false;
        const active = () => !closed && isCurrent(owner);
        function notify() {
            if (!active()) return;
            const errors = [...jobs.values()].filter(job => job.error);
            changed({ total: jobs.size, failed: errors.length, error: errors[0]?.error || '', volatile: volatile.size });
        }
        const ready = (async () => {
            try {
                store = await open(owner);
                if (closed) return store.close();
                for (const job of await store.list()) jobs.set(job.key, job);
                notify();
                schedule();
            } catch {
                if (active()) warn('无法读取本机待归档图片，请检查浏览器存储权限');
            }
        })();
        function schedule() {
            clearTimeout(timer);
            if (!active() || running) return;
            let next;
            for (const job of jobs.values()) {
                if (!saving.has(job) && !job.error && (!next || job.due < next.due)) next = job;
            }
            if (next) timer = setTimeout(() => processJob(next), Math.max(0, next.due - Date.now()));
        }
        async function dataOf(job) {
            const data = volatile.get(job.id) || await store?.read(job);
            if (!data && jobs.get(job.key) === job) {
                jobs.delete(job.key);
                notify();
            }
            return data;
        }
        async function processJob(job) {
            const current = () => active() && jobs.get(job.key) === job;
            if (!current()) return;
            running = true;
            let leaseUntil;
            try {
                if (!volatile.has(job.id) && store?.claim) {
                    const claim = await store.claim(job, manualRetries.has(job));
                    if (!current()) return;
                    if (!claim) {
                        jobs.delete(job.key);
                        return;
                    }
                    if (!claim.leaseUntil) {
                        Object.assign(job, claim);
                        return;
                    }
                    leaseUntil = claim.leaseUntil;
                    job.attempt = claim.attempt;
                    manualRetries.delete(job);
                }
                const data = await dataOf(job);
                if (!current()) return;
                const result = await upload(job, data);
                if (!current()) return;
                if (!result?.ok || !(result.url || result.apiUrl)) {
                    throw Object.assign(new Error(result?.error || '服务器未返回归档地址'), { status: result?.status });
                }
                // 图片与历史索引都保存成功后才允许清理本地数据。
                await commit(job, result);
                if (!current()) return;
                if (!volatile.has(job.id)) await store?.finish(job, true, leaseUntil);
                if (current()) {
                    jobs.delete(job.key);
                    volatile.delete(job.id);
                }
            } catch (err) {
                if (!current()) return;
                const permanent = err.status >= 400 && err.status < 500 && ![408, 429].includes(err.status);
                if (permanent || job.attempt >= delays.length) {
                    job.error = String(err.message || '归档失败').slice(0, 180);
                    warn('图片归档暂停，' + job.error + '。可在历史图缓存中重试');
                } else job.due = Date.now() + delays[job.attempt++];
                try { await store?.finish(job, false, leaseUntil); } catch { /* 原图仍保留，下次启动重试 */ }
            } finally {
                running = false;
                notify();
                schedule();
            }
        }
        async function enqueue(job, data) {
            await ready;
            if (!active()) return;
            const old = jobs.get(job.key);
            if (isNewer(old, job)) return;
            if (old) volatile.delete(old.id);
            Object.assign(job, { due: Date.now(), attempt: 0, error: '' });
            jobs.set(job.key, job);
            saving.add(job);
            volatile.set(job.id, data);
            notify();
            try {
                if (!store) throw new Error('IndexedDB 不可用');
                const previous = await store.put(job, data);
                volatile.delete(job.id);
                if (jobs.get(job.key) === job && isNewer(previous, job)) {
                    jobs.set(job.key, previous);
                }
            } catch {
                if (active()) warn('本机存储不足或不可用，待上传原图仅在本页保留，请勿刷新');
            } finally {
                saving.delete(job);
            }
            notify();
            schedule();
        }
        async function lookup(key) {
            await ready;
            const job = jobs.get(key);
            if (!job || !active()) return null;
            try {
                const imageUrl = await dataOf(job);
                if (imageUrl && active() && jobs.get(key) === job) return { ...job.entry, imageUrl };
            } catch { warn('读取待归档原图失败，请检查浏览器存储'); }
            return null;
        }
        function retry() {
            for (const job of jobs.values()) {
                if (job.error) {
                    manualRetries.add(job);
                    Object.assign(job, { due: Date.now(), attempt: 0, error: '' });
                }
            }
            notify();
            schedule();
        }
        function close() {
            closed = true;
            clearTimeout(timer);
            store?.close();
            jobs.clear();
            volatile.clear();
        }
        return { ready, enqueue, lookup, retry, close, has: key => jobs.has(key) };
    }
    return { create, compareVersions };
})();
