// RP-Hub Service Worker（安全轻量离线壳缓存）
// 原则：
//   1. 绝不拦截 /api/、/llm/、/sd/、/mimo/、/tts-hub/、/images/ 或非 GET 请求，确保 SSE / 流式输出 / 鉴权媒体零干扰。
//   2. 缓存命名绑定完整注册作用域 URL 的固定长度双哈希，彻底杜绝作用域前缀碰撞，绝不误删同源其他应用或其他作用域缓存。
//   3. 预缓存全部首屏关键启动依赖且严格校验全部成功，避免预缓存失败时误报离线就绪。

// BEGIN GENERATED ASSETS — node tools/build-frontend.mjs
const CACHE_VERSION = '346471ab47b84c2657a2';
const ASSET_REVISIONS = {
    "./assets/css/styles.css": "15973251a32b0255aa59",
    "./assets/css/theme.css": "aa4fa91abdace03b13e4",
    "./assets/css/utilities.css": "b9c386e2fdd7b20c2d23",
    "./assets/icons/icon-192.png": "f6cf608bd440dd923db7",
    "./assets/icons/icon.svg": "dcbb78a5d7a17e9f3e1a",
    "./assets/js/acp-provider.js": "c209876c115550c70067",
    "./assets/js/api-utils.js": "012a7f0794e9b427c726",
    "./assets/js/app.js": "5cd19b4925dee432f46b",
    "./assets/js/built-in-content.js": "4eb6ec89aaf0030baa58",
    "./assets/js/core-utils.js": "2ede5bd1711d143bc022",
    "./assets/js/data-services.js": "05cee1b6ad216c2f0fa8",
    "./assets/js/image-archive-queue.js": "008c80baf0a4be4bba14",
    "./assets/js/image-style-manager.js": "57647c669f0d9bb18361",
    "./assets/js/modules/acp-console-controller.js": "f2684a84f3bcf41c2c27",
    "./assets/js/modules/acp-rollover-controller.js": "11cc18da7ec40d6ce589",
    "./assets/js/modules/character-batch-import.js": "4bb8c3220b679d863598",
    "./assets/js/modules/character-sort.js": "b7e41a107ba5d4527285",
    "./assets/js/modules/character-taxonomy.js": "484545f07ae19ad64a0c",
    "./assets/js/modules/chat-completion.js": "dd705eb8d83df06cf3b4",
    "./assets/js/modules/chat-persistence.js": "40f480f97146a848a072",
    "./assets/js/modules/chat-window.js": "b8705a1f00ae8bf96f9d",
    "./assets/js/modules/feature-views.js": "f9bb259aec7deffc215d",
    "./assets/js/modules/index.js": "04ddf2420640e417b296",
    "./assets/js/modules/lorebook-engine.js": "48bc5197c6ebfb84b400",
    "./assets/js/modules/memory-context.js": "255cf7cbec0a310ea3aa",
    "./assets/js/modules/perf-helpers.js": "4c1b403a8d19a9526a14",
    "./assets/js/modules/pwa-register.js": "e07e7e0b91569474bbf2",
    "./assets/js/modules/regex-groups.js": "a6bd0a5c4229750356b4",
    "./assets/js/modules/server-auth-admin.js": "b9648571f2b9d9ef4cbf",
    "./assets/js/modules/tts-studio-controller.js": "91b3db94cfdc58344379",
    "./assets/js/modules/ui/custom-select.js": "af7ce3666eda38753402",
    "./assets/js/modules/views/acp-settings.js": "63278d12da5ecb75d8bf",
    "./assets/js/modules/views/admin-settings.js": "cc7c6bd32d804f040957",
    "./assets/js/modules/views/advanced-settings.js": "b4e050595136016c9998",
    "./assets/js/modules/views/api-settings.js": "33e2ac4500596c69216d",
    "./assets/js/modules/views/image-settings.js": "4a561998199876c607e0",
    "./assets/js/modules/views/token-usage.js": "f4ea32b8713442644328",
    "./assets/js/modules/views/tts-settings.js": "1b2e9b9e699376bf7527",
    "./assets/js/mvu.js": "b0409ab4278787cb524b",
    "./assets/js/nai-download.js": "6ae1fb6754815492d012",
    "./assets/js/remote-sync.js": "a31094af429f85b2db23",
    "./assets/js/runtime-services.js": "1a1b1cf6972bcd9fcccb",
    "./assets/js/server-client.js": "ac337d38d12b3448fd3a",
    "./assets/js/tavern-helper.js": "838a9747e803684d64ff",
    "./assets/js/theme.js": "56c20d53d428bf52d07d",
    "./assets/js/tts-services.js": "2fe8eaaf368b9c98a54a",
    "./assets/js/ui-components.js": "fed306725c50fcd1c545",
    "./assets/vendor/dompurify/purify.min.js": "ea4b09082ca4ba0ae71b",
    "./assets/vendor/fonts/lora.css": "afff94e118472040a9b8",
    "./assets/vendor/jquery/jquery.min.js": "fc9a93dd241f6b045cbf",
    "./assets/vendor/js-yaml/dist/js-yaml.min.js": "0de3dec92d20eab9e0b4",
    "./assets/vendor/marked/marked.min.js": "3e7e7d7feb3e5d58cb6c",
    "./assets/vendor/sortablejs/Sortable.min.js": "6d0a831fc19b4bae8517",
    "./assets/vendor/vue/vue.global.prod.js": "b72394052eef1eeda175",
    "./index.html": "c6e76ef7afeb0daa56e4",
    "./manifest.webmanifest": "b38102f5634092ad8412"
};
// END GENERATED ASSETS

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

const assetKeys = new Map(Object.entries(ASSET_REVISIONS).map(([file, revision]) => {
    const url = new URL(file, NORMALIZED_SCOPE_URL).href;
    return [url, url + '?__rphub=' + revision];
}));
const indexUrl = new URL('./index.html', NORMALIZED_SCOPE_URL).href;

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
    for (const [url, key] of assetKeys) {
        const targetCache = isVendorUrl(url) ? vendorCache : shellCache;
        if (!await targetCache.match(key)) return false;
    }
    return true;
};

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const [shellCache, vendorCache] = await Promise.all([
            caches.open(SHELL_CACHE),
            caches.open(VENDOR_CACHE)
        ]);
        const previous = await Promise.all((await caches.keys())
            .filter(name => name.startsWith(SCOPE_PREFIX) && !ACTIVE_CACHES.has(name))
            .map(name => caches.open(name)));
        const failures = [];
        await Promise.all(
            [...assetKeys].map(async ([absUrl, key]) => {
                try {
                    const targetCache = isVendorUrl(absUrl) ? vendorCache : shellCache;
                    if (await targetCache.match(key)) return;
                    // Only copy an exact revision. Keep the active version intact until activation.
                    for (const cache of previous) {
                        const cached = await cache.match(key);
                        if (cached) return await targetCache.put(key, cached);
                    }
                    const response = await fetch(absUrl, { cache: 'no-cache', priority: 'low' });
                    if (!response || !response.ok) {
                        failures.push(`${absUrl} (${response ? response.status : 'no-response'})`);
                        return;
                    }
                    await targetCache.put(key, response);
                } catch (err) {
                    failures.push(`${absUrl} (${err?.message || 'fetch-error'})`);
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
    // Revision keys are private to the installer. Never overwrite one via runtime caching.
    if (url.searchParams.has('__rphub')) return;

    const key = assetKeys.get(url.href === NORMALIZED_SCOPE_URL ? indexUrl : url.href);
    if (key) {
        event.respondWith((async () => {
            const cache = await caches.open(isVendorUrl(url.pathname) ? VENDOR_CACHE : SHELL_CACHE);
            return (await cache.match(key)) || fetch(request);
        })());
        return;
    }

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
                const fallback = await cache.match(assetKeys.get(indexUrl));
                if (fallback) return fallback;
            }
            return new Response('当前处于离线状态且未缓存该资源，请检查网络连接。', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
        }
    })());
});
