// RP-Hub PWA 安装引导与 Service Worker 注册模块（兼容浏览器 ES Module 与 Node 测试）。

let deferredInstallPrompt = null;
let swRegistration = null;
let swOfflineReady = false;
let initialized = false;
const listeners = new Set();

const isStandaloneDisplay = () => {
    if (typeof window === 'undefined') return false;
    return Boolean(
        window.matchMedia?.('(display-mode: standalone)')?.matches
        || window.navigator?.standalone === true
    );
};

export const getPwaState = () => ({
    supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    standalone: isStandaloneDisplay(),
    canInstall: Boolean(deferredInstallPrompt) && !isStandaloneDisplay(),
    registered: Boolean(swRegistration),
    offlineReady: Boolean(swOfflineReady)
});

const notifyListeners = () => {
    const state = getPwaState();
    for (const fn of listeners) {
        try { fn(state); } catch { }
    }
};

export const subscribePwaState = (listener) => {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    try { listener(getPwaState()); } catch { }
    return () => listeners.delete(listener);
};

export const promptPwaInstall = async () => {
    if (!deferredInstallPrompt) return { outcome: 'unavailable' };
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    notifyListeners();
    try {
        await promptEvent.prompt();
        const choice = await promptEvent.userChoice;
        notifyListeners();
        return { outcome: choice?.outcome || 'dismissed' };
    } catch (error) {
        return { outcome: 'error', error: error?.message || String(error) };
    }
};

const queryWorkerOfflineReady = (worker) => new Promise((resolve) => {
    if (!worker || typeof MessageChannel === 'undefined') {
        resolve(false);
        return;
    }
    let settled = false;
    const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Boolean(value));
    };
    const timer = setTimeout(() => finish(false), 3000);
    try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => finish(Boolean(event?.data?.ready));
        worker.postMessage({ type: 'CHECK_OFFLINE_READY' }, [channel.port2]);
    } catch {
        finish(false);
    }
});

const refreshOfflineReadyStatus = async (reg) => {
    const worker = reg?.active || navigator.serviceWorker?.controller;
    if (!worker) {
        swOfflineReady = false;
        notifyListeners();
        return;
    }
    const ready = await queryWorkerOfflineReady(worker);
    swOfflineReady = ready;
    notifyListeners();
};

export const initPwa = ({ swUrl = './sw.js', scope = './' } = {}) => {
    if (initialized || typeof window === 'undefined') return getPwaState();
    initialized = true;

    window.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        deferredInstallPrompt = event;
        notifyListeners();
    });

    window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        notifyListeners();
    });

    const isSecureOrigin = window.isSecureContext
        || /^(localhost|127\.0\.0\.1)$/i.test(window.location?.hostname || '');
    if ('serviceWorker' in navigator && isSecureOrigin && window.location?.protocol !== 'file:') {
        const register = () => {
            navigator.serviceWorker.register(swUrl, { scope, updateViaCache: 'none' }).then((reg) => {
                swRegistration = reg;
                notifyListeners();
                if (reg.active) refreshOfflineReadyStatus(reg);
                const watchWorker = (worker) => {
                    if (!worker) return;
                    worker.addEventListener('statechange', () => {
                        if (worker.state === 'activated') {
                            refreshOfflineReadyStatus(reg);
                        } else if (worker.state === 'redundant') {
                            swOfflineReady = false;
                            notifyListeners();
                        }
                    });
                };
                watchWorker(reg.installing || reg.waiting);
                reg.addEventListener?.('updatefound', () => watchWorker(reg.installing));
                navigator.serviceWorker.ready?.then((readyReg) => {
                    if (readyReg?.active) refreshOfflineReadyStatus(readyReg);
                }).catch(() => {});
            }).catch((err) => {
                swOfflineReady = false;
                notifyListeners();
                if (typeof console !== 'undefined' && console.warn) {
                    console.warn('[PWA] Service Worker registration skipped:', err?.message || err);
                }
            });
        };
        if (document.readyState === 'complete') register();
        else window.addEventListener('load', register, { once: true });
    }

    return getPwaState();
};
