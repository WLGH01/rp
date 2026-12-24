// RP-Hub Service Worker（安全轻量离线壳缓存）
// 原则：
//   1. 绝不拦截 /api/、/llm/、/sd/、/mimo/、/tts-hub/、/images/ 或非 GET 请求，确保 SSE / 流式输出 / 鉴权媒体零干扰。
//   2. 缓存命名绑定完整注册作用域 URL 的固定长度双哈希，彻底杜绝作用域前缀碰撞，绝不误删同源其他应用或其他作用域缓存。
//   3. 预缓存全部首屏关键启动依赖且严格校验全部成功，避免预缓存失败时误报离线就绪。

const CACHE_VERSION = 'v2';

const resolveNormalizedScopeUrl = () => {
    try {
        const rawScope = self.registration?.scope || new URL('./', self.location?.href || 'http://localhost/').href;
        const u = new URL(rawScope);
        return `${u.origin}${u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`}`;
    } catch {
        return 'http://localhost/';
    }
};

// 对完整作用域 URL 计算双 32-bit FNV-1a 哈希（16 位固定长度 hex），无截断碰撞、无前缀碰撞。
const computeScopeHash = (input) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const str = String(input || '');
    for (let i = 0; i < str.length; i += 1) {
        const c = str.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= (c + i) & 0xffff;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
};

const NORMALIZED_SCOPE_URL = resolveNormalizedScopeUrl();
const IS_ROOT_SCOPE = (() => {
    try { return new URL(NORMALIZED_SCOPE_URL).pathname === '/'; } catch { return true; }
})();
const SCOPE_HASH = computeScopeHash(NORMALIZED_SCOPE_URL);
const SCOPE_PREFIX = `rphub-s-${SCOPE_HASH}-`;
const SHELL_CACHE = `${SCOPE_PREFIX}shell-${CACHE_VERSION}`;
const VENDOR_CACHE = `${SCOPE_PREFIX}vendor-${CACHE_VERSION}`;
const ACTIVE_CACHES = new Set([SHELL_CACHE, VENDOR_CACHE]);
const LEGACY_ROOT_CACHES = new Set(['rphub-shell-v1', 'rphub-vendor-v1', 'rphub-root-shell-v2', 'rphub-root-vendor-v2']);

const CORE_SHELL_URLS = [
    './',
    './index.html',
    './manifest.webmanifest',
    './assets/icons/icon.svg',
    './assets/icons/icon-192.png',
    './assets/css/styles.css',
    './assets/css/theme.css',
    './assets/vendor/fonts/lora.css',
    './assets/vendor/tailwind/tailwind-play.js',
    './assets/vendor/vue/vue.global.prod.js',
    './assets/vendor/marked/marked.min.js',
    './assets/vendor/dompurify/purify.min.js',
    './assets/vendor/sortablejs/Sortable.min.js',
    './assets/vendor/jquery/jquery.min.js',
    './assets/vendor/js-yaml/dist/js-yaml.min.js',
    './assets/js/theme.js',
    './assets/js/tailwind-theme.js',
    './assets/js/server-client.js',
    './assets/js/modules/index.js',
    './assets/js/modules/perf-helpers.js',
    './assets/js/modules/regex-groups.js',
    './assets/js/modules/character-sort.js',
    './assets/js/modules/character-taxonomy.js',
    './assets/js/modules/lorebook-engine.js',
    './assets/js/modules/pwa-register.js',
    './assets/js/modules/server-auth-admin.js',
    './assets/js/modules/acp-console-controller.js',
    './assets/js/modules/acp-rollover-controller.js',
    './assets/js/modules/character-batch-import.js',
    './assets/js/modules/tts-studio-controller.js',
    './assets/js/modules/ui/custom-select.js',
    './assets/js/built-in-content.js',
    './assets/js/core-utils.js',
    './assets/js/nai-download.js',
    './assets/js/image-archive-queue.js',
    './assets/js/api-utils.js',
    './assets/js/acp-provider.js',
    './assets/js/remote-sync.js',
    './assets/js/data-services.js',
    './assets/js/mvu.js',
    './assets/js/tavern-helper.js',
    './assets/js/runtime-services.js',
    './assets/js/tts-services.js',
    './assets/js/ui-components.js',
    './assets/js/image-style-manager.js',
    './assets/js/app.js'
];

const BYPASS_PREFIXES = ['/api/', '/llm/', '/sd/', '/mimo/', '/tts-hub/', '/images/'];

const isVendorUrl = (pathname) => pathname.includes('/assets/vendor/') || pathname.includes('/assets/icons/');

const shouldDeleteOldCache = (key) => {
    if (ACTIVE_CACHES.has(key)) return false;
    if (key.startsWith(SCOPE_PREFIX)) return true;
    // 仅在根作用域精确清理历史旧版固定名缓存，避免误删同源子路径（如 /root-admin/）缓存。
    if (IS_ROOT_SCOPE && LEGACY_ROOT_CACHES.has(key)) return true;
    return false;
};

const verifyOfflineShellCached = async () => {
    const [shellCache, vendorCache] = await Promise.all([
        caches.open(SHELL_CACHE),
        caches.open(VENDOR_CACHE)
    ]);
    for (const relUrl of CORE_SHELL_URLS) {
        const targetCache = isVendorUrl(relUrl) ? vendorCache : shellCache;
        const absUrl = new URL(relUrl, NORMALIZED_SCOPE_URL).href;
        const hit = (await targetCache.match(absUrl)) || (await targetCache.match(relUrl));
        if (!hit) return false;
    }
    return true;
};

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const [shellCache, vendorCache] = await Promise.all([
            caches.open(SHELL_CACHE),
            caches.open(VENDOR_CACHE)
        ]);
        const failures = [];
        await Promise.all(
            CORE_SHELL_URLS.map(async (relUrl) => {
                const absUrl = new URL(relUrl, NORMALIZED_SCOPE_URL).href;
                try {
                    const response = await fetch(absUrl, { cache: 'reload' });
                    if (!response || !response.ok) {
                        failures.push(`${relUrl} (${response ? response.status : 'no-response'})`);
                        return;
                    }
                    const targetCache = isVendorUrl(relUrl) ? vendorCache : shellCache;
                    await targetCache.put(absUrl, response);
                } catch (err) {
                    failures.push(`${relUrl} (${err?.message || 'fetch-error'})`);
                }
            })
        );
        // 关键启动依赖有任何一项预缓存失败时中止安装，避免激活残缺离线壳并误报就绪。
        if (failures.length > 0) {
            throw new Error(`PWA precache incomplete (${failures.length}): ${failures.slice(0, 5).join(', ')}`);
        }
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys.filter(shouldDeleteOldCache).map((key) => caches.delete(key))
        );
        await self.clients.claim();
    })());
});

self.addEventListener('message', (event) => {
    const type = event?.data?.type;
    if (type === 'SKIP_WAITING') {
        self.skipWaiting();
        return;
    }
    if (type === 'CHECK_OFFLINE_READY') {
        const port = event.ports?.[0];
        if (!port) return;
        event.waitUntil((async () => {
            try {
                const ready = await verifyOfflineShellCached();
                port.postMessage({ ready });
            } catch {
                port.postMessage({ ready: false });
            }
        })());
    }
});

const shouldBypass = (url, request) => {
    if (request.method !== 'GET') return true;
    if (url.origin !== self.location.origin) return true;
    if (request.headers.get('accept')?.includes('text/event-stream')) return true;
    const p = url.pathname;
    if (p === '/api' || BYPASS_PREFIXES.some((prefix) => p.startsWith(prefix))) return true;
    return false;
};

self.addEventListener('fetch', (event) => {
    const { request } = event;
    let url;
    try {
        url = new URL(request.url);
    } catch {
        return;
    }
    if (shouldBypass(url, request)) return;

    // 不可变第三方离线依赖：Cache-First
    if (isVendorUrl(url.pathname)) {
        event.respondWith((async () => {
            const cache = await caches.open(VENDOR_CACHE);
            const cached = await cache.match(request);
            if (cached) return cached;
            const response = await fetch(request);
            if (response && response.ok && response.type === 'basic') {
                cache.put(request, response.clone()).catch(() => {});
            }
            return response;
        })());
        return;
    }

    // 页面导航与业务静态资源：Network-First，断网回退本地缓存
    const isNavigation = request.mode === 'navigate';
    const isStaticAsset = /\.(?:html|js|mjs|css|webmanifest|svg|png|jpg|jpeg|webp|ico)$/i.test(url.pathname) || url.pathname.endsWith('/');
    if (!isNavigation && !isStaticAsset) return;

    event.respondWith((async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
            const response = await fetch(request);
            if (response && response.ok && response.type === 'basic') {
                cache.put(request, response.clone()).catch(() => {});
            }
            return response;
        } catch {
            const cached = await cache.match(request);
            if (cached) return cached;
            if (isNavigation) {
                const fallback = (await cache.match(new URL('./index.html', NORMALIZED_SCOPE_URL).href))
                    || (await cache.match(NORMALIZED_SCOPE_URL));
                if (fallback) return fallback;
            }
            return new Response('当前处于离线状态且未缓存该资源，请检查网络连接。', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
        }
    })());
});
