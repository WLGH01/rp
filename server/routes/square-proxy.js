// 万相广场（rphforum.zeabur.app）同源反向代理路由（零外部依赖）。
//
// 目的：
//   浏览器仅在安全上下文（HTTPS / localhost / 127.0.0.1）提供 crypto.randomUUID。
//   当用户通过局域网 HTTP（如 http://192.168.x.x:18080）访问 RP-HUB 时，
//   跨域嵌入的 https://rphforum.zeabur.app/ iframe 会因祖先非安全上下文而丢失 crypto.randomUUID，
//   导致广场内点击「导入」报错。
//   通过本路由将万相广场同源反代到 /api/v1/square-proxy/，并在 HTML 首部注入 crypto.randomUUID
//   polyfill 与路径重写脚本，用户即可在局域网 HTTP 环境下直接一键导入角色卡，无需新开窗口下载。
//
// 安全边界：
//   1. 上游地址严格写死为 https://rphforum.zeabur.app，不接受任何用户可控主机，杜绝 SSRF。
//   2. 仅校验 RP-HUB HttpOnly 会话 Cookie（不消费 Authorization 头），避免与万相广场自身 Bearer 令牌冲突。
//   3. 向上游转发 Cookie 前剥离 RP-HUB 会话 Cookie，绝不向外部站点泄露本地登录态。
//   4. 响应 Set-Cookie 重写为 Path=/api/v1/square-proxy 并移除 Secure/Domain/Partitioned（并将 SameSite=None 降级为 SameSite=Lax），避免被 HTTP 浏览器拒收或污染 RP-HUB 根路径。

import { Readable } from 'node:stream';
import { verifyJwt, sha256Hex } from '../security/crypto.js';
import { parseCookies, sendJson } from '../http-utils.js';

export const SQUARE_PROXY_PREFIX = '/v1/square-proxy';
const DEFAULT_PUBLIC_PREFIX = '/api/v1/square-proxy';
const UPSTREAM_ORIGIN = 'https://rphforum.zeabur.app';
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
// Nginx default.conf 中的正则静态资源规则（\.(?:js|css)$ 与图片/字体后缀）会抢先拦截未带 ^~ 的 /api/ 前缀；
// 将带静态后缀的路径编码到 /_asset?p=... 可确保即使旧版或自定义 nginx 配置也能稳定透传到 Node 服务端。
const STATIC_EXT_RE = /\.(?:js|css|jpg|jpeg|png|gif|svg|ico|webp|woff2?|ttf)(?:$|[?#])/i;

const toProxiedPath = (rawPath, publicPrefix) => {
    const str = String(rawPath || '');
    if (!str.startsWith('/') || str.startsWith('//')) return str;
    if (str === publicPrefix || str.startsWith(`${publicPrefix}/`)) return str;
    if (STATIC_EXT_RE.test(str)) {
        // 广场按内容版本长期缓存脚本，改变代理注入的模板时也要更新版本。
        const revision = isHubScript(str) ? '&shim=3' : '';
        return `${publicPrefix}/_asset?p=${encodeURIComponent(str)}${revision}`;
    }
    return `${publicPrefix}${str}`;
};

const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-encoding',
    'content-length',
    // 移除限制同源/HTTP 嵌入的安全响应头
    'content-security-policy',
    'content-security-policy-report-only',
    'x-frame-options',
    'cross-origin-opener-policy',
    'cross-origin-embedder-policy',
    'cross-origin-resource-policy',
    'strict-transport-security',
    'origin-agent-cluster',
    'alt-svc'
]);

const authenticateCookieOnly = (req, config, usersRepo) => {
    const cookies = parseCookies(req.headers.cookie || '');
    const token = String(cookies[config.cookieName] || '').trim();
    if (!token) return null;
    const claims = verifyJwt(token, config.secretKey);
    if (!claims?.sub || !claims?.sid) return null;

    const session = usersRepo.findActiveSession(claims.sid, sha256Hex(token));
    if (!session || session.user_id !== claims.sub) return null;

    const user = usersRepo.findUserById(claims.sub);
    if (!user || user.status !== 'active') return null;
    return { user, session, token };
};

const stripRphubCookie = (cookieHeader, cookieName) => {
    if (!cookieHeader) return '';
    const kept = [];
    for (const part of String(cookieHeader).split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eqIdx = trimmed.indexOf('=');
        const key = eqIdx > 0 ? trimmed.slice(0, eqIdx).trim() : trimmed;
        if (key === cookieName) continue;
        kept.push(trimmed);
    }
    return kept.join('; ');
};

export const rewriteSetCookie = (rawCookie, publicPrefix) => {
    const parts = String(rawCookie || '').split(';').map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) return '';
    const [pair, ...attrs] = parts;
    const nextAttrs = [];
    let hasPath = false;
    for (const attr of attrs) {
        const lower = attr.toLowerCase();
        if (lower === 'secure') continue;
        if (lower === 'partitioned') continue;
        if (lower.startsWith('domain=')) continue;
        if (lower.startsWith('samesite=')) {
            const val = lower.slice('samesite='.length).trim();
            nextAttrs.push(val === 'none' ? 'SameSite=Lax' : attr);
            continue;
        }
        if (lower.startsWith('path=')) {
            hasPath = true;
            nextAttrs.push(`Path=${publicPrefix}`);
            continue;
        }
        nextAttrs.push(attr);
    }
    if (!hasPath) nextAttrs.push(`Path=${publicPrefix}`);
    return [pair, ...nextAttrs].join('; ');
};

const rewriteLocationHeader = (location, publicPrefix) => {
    const value = String(location || '').trim();
    if (!value) return value;
    if (value.startsWith(UPSTREAM_ORIGIN)) {
        const rest = value.slice(UPSTREAM_ORIGIN.length) || '/';
        return `${publicPrefix}${rest.startsWith('/') ? rest : `/${rest}`}`;
    }
    if (value.startsWith('/') && !value.startsWith('//') && !value.startsWith(`${publicPrefix}/`) && value !== publicPrefix) {
        return `${publicPrefix}${value}`;
    }
    return value;
};

// 嵌入模式的下载按钮原本只容纳一个图标。仅在显示再次下载提示时扩宽，窄屏允许分两行。
const repeatDownloadStyle = `<style>
#app .rd-bottom .wx-download.rd-quiet:has(> .rphub-redownload) {
  width: auto; min-width: 100px; padding-inline: 8px; border-radius: 16px;
}
#app .rd-bottom .rphub-redownload {
  display: flex; flex-wrap: wrap; justify-content: center; align-items: baseline;
  font-size: 14px; font-weight: 600; line-height: 1.3; white-space: nowrap;
}
#app .rd-bottom .rphub-redownload small { font-size: 12px; font-weight: 400; }
@media (max-width: 420px) {
  #app .rd-bottom:has(.rphub-redownload) { gap: 4px; padding-inline: 10px; }
  #app .rd-bottom:has(.rphub-redownload) .wx-import { padding-inline: 8px; font-size: 13px; }
}
</style>`;

const buildBootstrapScript = (publicPrefix) => {
    const prefixJson = JSON.stringify(publicPrefix);
    const upstreamJson = JSON.stringify(UPSTREAM_ORIGIN);
    return `<script data-rphub-square-shim="1">
(function(){
  var PREFIX = ${prefixJson};
  var UPSTREAM = ${upstreamJson};
  if (window.parent && window.parent !== window) {
    // 在主题脚本和样式下载前先继承宿主配色，不改广场独立打开时的偏好。
    var applyHubTheme = function(theme) {
      if (theme !== 'dark' && theme !== 'light') return;
      document.documentElement.dataset.appTheme = theme;
      document.documentElement.style.colorScheme = theme;
    };
    try { applyHubTheme(window.parent.document.documentElement.dataset.appTheme); } catch (_) {}
    window.addEventListener('message', function(event) {
      if (event.source === window.parent && event.origin === window.location.origin &&
          event.data && event.data.type === 'RPHUB_THEME') applyHubTheme(event.data.theme);
    });
    // defer 脚本已执行，不必等所有封面的 load 事件。
    document.addEventListener('DOMContentLoaded', function() {
      window.parent.postMessage({ type: 'RPHUB_SQUARE_DOM_READY' }, window.location.origin);
    }, { once: true });
  }
  if (typeof window.crypto !== 'undefined' && typeof window.crypto.randomUUID !== 'function') {
    var uuidPolyfill = function randomUUID() {
      var bytes = new Uint8Array(16);
      if (typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(bytes);
      } else {
        for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
      }
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = '';
      for (var j = 0; j < 16; j++) hex += bytes[j].toString(16).padStart(2, '0');
      return hex.slice(0,8) + '-' + hex.slice(8,12) + '-' + hex.slice(12,16) + '-' + hex.slice(16,20) + '-' + hex.slice(20);
    };
    try {
      Object.defineProperty(window.crypto, 'randomUUID', { value: uuidPolyfill, configurable: true, writable: true });
    } catch (_) {
      try { window.crypto.randomUUID = uuidPolyfill; } catch (_2) {}
    }
    if (typeof window.crypto.randomUUID !== 'function' && typeof window.Crypto !== 'undefined' && window.Crypto.prototype) {
      try {
        Object.defineProperty(window.Crypto.prototype, 'randomUUID', { value: uuidPolyfill, configurable: true, writable: true });
      } catch (_) {}
    }
  }
  var STATIC_EXT_RE = /\\.(?:js|css|jpg|jpeg|png|gif|svg|ico|webp|woff2?|ttf)(?:$|[?#])/i;
  var toProxyPath = function(pathWithQuery) {
    if (STATIC_EXT_RE.test(pathWithQuery)) {
      return PREFIX + '/_asset?p=' + encodeURIComponent(pathWithQuery);
    }
    return PREFIX + pathWithQuery;
  };
  var rewriteUrl = function(raw) {
    if (typeof raw !== 'string') return raw;
    // 新版广场通过 new URL(path, location.origin) 构造接口地址。
    // 先还原站内路径，再检查代理前缀，避免重复代理。
    if (raw.startsWith(window.location.origin + '//')) return raw;
    if (raw.startsWith(window.location.origin + '/')) raw = raw.slice(window.location.origin.length);
    if (raw.startsWith(PREFIX + '/') || raw === PREFIX) return raw;
    if (raw.startsWith('/') && !raw.startsWith('//')) return toProxyPath(raw);
    if (raw.startsWith(UPSTREAM + '/')) return toProxyPath(raw.slice(UPSTREAM.length));
    if (raw === UPSTREAM) return PREFIX + '/';
    return raw;
  };
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      var nextInput = input;
      var nextInit = init;
      if (typeof input === 'string') {
        nextInput = rewriteUrl(input);
      } else if (input instanceof URL) {
        var rewrittenHref = rewriteUrl(input.href);
        if (rewrittenHref !== input.href) nextInput = rewrittenHref;
      } else if (input && typeof input === 'object' && typeof input.url === 'string') {
        var rewrittenReqUrl = rewriteUrl(input.url);
        if (rewrittenReqUrl !== input.url) {
          nextInput = new Request(rewrittenReqUrl, input);
        }
      }
      var targetStr = typeof nextInput === 'string' ? nextInput : (nextInput && nextInput.url ? nextInput.url : '');
      var isProxyReq = targetStr.startsWith(PREFIX + '/') || targetStr === PREFIX || targetStr.startsWith(window.location.origin + PREFIX + '/');
      if (isProxyReq && nextInit && nextInit.credentials === 'omit') {
        nextInit = Object.assign({}, nextInit, { credentials: 'same-origin' });
      }
      return origFetch(nextInput, nextInit);
    };
  }
  if (typeof window.XMLHttpRequest !== 'undefined' && window.XMLHttpRequest.prototype) {
    var origOpen = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function(method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string' || url instanceof URL) args[1] = rewriteUrl(String(url));
      return origOpen.apply(this, args);
    };
  }
  // Vue 通过 DOM 属性动态设置封面和头像，绕过 fetch。
  if (typeof HTMLImageElement !== 'undefined') {
    var proto = HTMLImageElement.prototype;
    var srcDesc = Object.getOwnPropertyDescriptor(proto, 'src');
    if (srcDesc && srcDesc.set && srcDesc.configurable) {
      Object.defineProperty(proto, 'src', Object.assign({}, srcDesc, {
        set: function(value) { return srcDesc.set.call(this, rewriteUrl(value)); }
      }));
    }
  }
  if (window.history) {
    ['pushState', 'replaceState'].forEach(function(fnName) {
      var orig = window.history[fnName];
      if (typeof orig !== 'function') return;
      window.history[fnName] = function(state, unused, url) {
        if (typeof url === 'string') {
          url = rewriteUrl(url);
        } else if (url instanceof URL) {
          var nextHref = rewriteUrl(url.pathname + url.search + url.hash);
          url = nextHref;
        }
        return orig.call(this, state, unused, url);
      };
    });
  }
  if (typeof HTMLAnchorElement !== 'undefined' && HTMLAnchorElement.prototype) {
    var hrefDesc = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href');
    if (hrefDesc && typeof hrefDesc.set === 'function' && hrefDesc.configurable) {
      Object.defineProperty(HTMLAnchorElement.prototype, 'href', {
        configurable: true,
        enumerable: hrefDesc.enumerable,
        get: hrefDesc.get,
        set: function(val) {
          var nextVal = val;
          if (typeof val === 'string') {
            nextVal = rewriteUrl(val);
          } else if (val instanceof URL) {
            nextVal = rewriteUrl(val.href);
          }
          return hrefDesc.set.call(this, nextVal);
        }
      });
    }
    var origAnchorClick = HTMLAnchorElement.prototype.click;
    if (typeof origAnchorClick === 'function') {
      HTMLAnchorElement.prototype.click = function() {
        var rawHref = this.getAttribute && this.getAttribute('href');
        if (typeof rawHref === 'string') {
          var rewrittenHref = rewriteUrl(rawHref);
          if (rewrittenHref !== rawHref) {
            this.setAttribute('href', rewrittenHref);
          }
        }
        return origAnchorClick.apply(this, arguments);
      };
    }
  }
  if (typeof window.open === 'function') {
    var origWindowOpen = window.open;
    window.open = function(url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string') {
        args[0] = rewriteUrl(url);
      } else if (url instanceof URL) {
        args[0] = rewriteUrl(url.href);
      }
      return origWindowOpen.apply(this, args);
    };
  }
})();
</script>`;
};

const rewriteSrcset = (srcsetValue, publicPrefix) => String(srcsetValue || '')
    .split(',')
    .map((entry) => {
        const trimmed = entry.trim();
        if (!trimmed) return entry;
        const spaceIdx = trimmed.search(/\s/);
        const urlPart = spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed;
        const descPart = spaceIdx >= 0 ? trimmed.slice(spaceIdx) : '';
        if (urlPart.startsWith('/') && !urlPart.startsWith('//') && !urlPart.startsWith(`${publicPrefix}/`)) {
            return `${toProxiedPath(urlPart, publicPrefix)}${descPart}`;
        }
        return trimmed;
    })
    .join(', ');

export const rewriteSquareHtml = (html, publicPrefix = DEFAULT_PUBLIC_PREFIX) => {
    let out = String(html || '');

    // 1. 注入 crypto.randomUUID polyfill 与 fetch/XHR/history 路径重写脚本
    const shim = buildBootstrapScript(publicPrefix) + repeatDownloadStyle;
    if (/<head\b[^>]*>/i.test(out)) {
        out = out.replace(/<head\b[^>]*>/i, (match) => `${match}\n${shim}`);
    } else {
        out = `${shim}\n${out}`;
    }

    // 2. 重写内联脚本中的同源 API_BASE 与路由解析前缀
    out = out.replace(
        /const\s+API_BASE\s*=\s*(['"])\1\s*;/,
        `const API_BASE = ${JSON.stringify(publicPrefix)};`
    );
    out = out.replace(
        /const\s+parseRoute\s*=\s*\(path\)\s*=>\s*\{/,
        `const parseRoute = (path) => { path = String(path || '').replace(new RegExp('^' + ${JSON.stringify(publicPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))} + '(?=/|$)'), '') || '/';`
    );

    // 2.1 RP-HUB 嵌入模式下已下载过的卡片保留「再次下载（不消耗次数）」提示
    out = out.replace(
        /rphubImportOrigin\s*!==\s*null\s*\?\s*(['"])下载\1\s*:\s*downloadButtonLabel/g,
        "rphubImportOrigin !== null ? (selectedCard?.already_downloaded ? '再次下载（不消耗次数）' : '下载') : downloadButtonLabel"
    );

    // 3. 重写静态 HTML 属性中的根相对路径（跳过协议相对路径 // 与已带前缀路径）
    out = out.replace(
        /(\b(?:src|href|action)=)(["'])(\/[^"']*)\2/gi,
        (full, attr, quote, val) => {
            if (val.startsWith('//') || val === publicPrefix || val.startsWith(`${publicPrefix}/`)) return full;
            return `${attr}${quote}${toProxiedPath(val, publicPrefix)}${quote}`;
        }
    );

    out = out.replace(/(\bsrcset=)(["'])([^"']*)\2/gi, (full, attr, quote, val) => (
        `${attr}${quote}${rewriteSrcset(val, publicPrefix)}${quote}`
    ));

    return out;
};

export const rewriteSquareCss = (css, publicPrefix = DEFAULT_PUBLIC_PREFIX) => {
    return String(css || '').replace(
        /(url\(\s*)(["']?)(\/[^"'\)\s]+)(\2\s*\))/gi,
        (full, open, quote, val, close) => {
            if (val.startsWith('//') || val === publicPrefix || val.startsWith(`${publicPrefix}/`)) return full;
            return `${open}${quote}${toProxiedPath(val, publicPrefix)}${close}`;
        }
    );
};

// 新版详情页的按钮在外部 Vue 模板中。沿用广场的详情/列表标记，让首次获取后的回执也能即时更新文字。
const downloaded = '(user || admin) && !card.sample && (data?.already_downloaded || card.already_downloaded)';
const rewriteDownloadButton = (_, opening, content) => {
    const button = opening.replace(/\b(title|aria-label)="下载 PNG"/g,
        `:$1="${downloaded} ? '再次下载（不消耗次数）' : '下载 PNG'"`);
    return `${button}<span v-if="${downloaded}" class="rphub-redownload"><span>再次下载</span><small>（不消耗次数）</small></span><template v-else>${content}</template></button>`;
};

// 新版广场把 square-hub.js 拆进了 plaza-*.js，登录弹窗和 storage 事件须使用同一个地址。
const isHubScript = path => /^\/(?:square-hub|plaza-\d+)\.js(?:[?#]|$)/.test(path);
export const rewriteSquareHub = (script, publicPrefix = DEFAULT_PUBLIC_PREFIX) =>
    script.replace(/(["'])\/studio\.html(?=[?#"'])/g, (_, quote) => quote + publicPrefix + '/studio.html')
        .replace(/(<button\b[^>]*\bclass="wx-download rd-(?:quiet|get)"[^>]*>)(\s*<ico n="Download"\s*\/>\s*(?:下载角色卡)?\s*)<\/button>/g, rewriteDownloadButton);

// 只预取首页实际引用、带内容版本号的公开脚本和样式。HTML、接口和封面始终走原鉴权链路。
const SHELL_ASSET = /^\/(?:theme\.js|events\/page-motion\.js|plaza-\d+\.(?:css|js))\?v=[a-f\d]{8,64}$/i;
const readSmallAsset = async (response, limit) => {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > limit) return null;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
};
const createSquareAssets = (request) => {
    const entries = new Map();
    let nextWarmup = 0;
    const load = async (path, entry) => {
        const response = await request(UPSTREAM_ORIGIN + path, {
            redirect: 'manual', signal: AbortSignal.timeout(8000)
        });
        const headers = response.headers;
        const policy = headers.get('cache-control') || '';
        const maxAge = Number(policy.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1]) || 0;
        const age = Number(headers.get('age') || 0);
        const mime = headers.get('content-type') || '';
        if (response.status !== 200 || !/(?:^|,)\s*public\s*(?:,|$)/i.test(policy)
            || /private|no-store|no-cache/i.test(policy) || !(maxAge > age)
            || headers.has('set-cookie') || !/^(?:accept-encoding)?$/i.test(headers.get('vary') || '')
            || !(path.includes('.css?') ? /^text\/css\b/i : /^(?:application|text)\/javascript\b/i).test(mime)) {
            await response.body?.cancel();
            return null;
        }
        const body = await readSmallAsset(response, 1024 * 1024);
        if (!body) return null;
        entry.expires = Date.now() + Math.min(86400, maxAge - age) * 1000;
        return { body, headers, age, savedAt: Date.now() };
    };
    return {
        async prepare() {
            if (Date.now() < nextWarmup) return;
            nextWarmup = Date.now() + 30000;
            // 仅从匿名首页读取资源版本。私有 HTML 不缓存，也不返回给浏览器。
            const response = await request(UPSTREAM_ORIGIN + '/', {
                redirect: 'manual', signal: AbortSignal.timeout(4000)
            });
            if (response.status !== 200 || !/^text\/html\b/i.test(response.headers.get('content-type'))) {
                await response.body?.cancel();
                return;
            }
            const html = await readSmallAsset(response, 256 * 1024);
            if (html) this.warm(html.toString());
        },
        warm(html) {
            nextWarmup = Date.now() + 300000;
            let count = 0;
            for (const [, path] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
                if (!SHELL_ASSET.test(path)) continue;
                if (++count > 6) break;
                const previous = entries.get(path);
                if (previous && previous.expires > Date.now()) continue;
                entries.delete(path);
                if (entries.size >= 8) entries.delete(entries.keys().next().value);
                const entry = { expires: Infinity };
                entries.set(path, entry);
                entry.pending = load(path, entry).catch(() => null).then(asset => {
                    if (!asset && entries.get(path) === entry) entries.delete(path);
                    return asset;
                });
            }
        },
        async read(path) {
            const entry = entries.get(path);
            if (!entry || entry.expires <= Date.now()) return null;
            const asset = await entry.pending;
            if (!asset) return null;
            const response = new Response(asset.body, { headers: asset.headers });
            response.headers.set('age', String(asset.age + Math.floor((Date.now() - asset.savedAt) / 1000)));
            return response;
        }
    };
};

const readRequestBuffer = (req, limitBytes = MAX_REQUEST_BODY_BYTES) => new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
        total += chunk.length;
        if (total > limitBytes) {
            reject(Object.assign(new Error('请求体超过大小限制'), { statusCode: 413 }));
            req.resume();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
});

export const createSquareProxyHandler = ({ config, usersRepo, fetchUpstream = fetch }) => {
    const assets = createSquareAssets(fetchUpstream);
    return (req, res, url) => handleSquareProxy(req, res, url, config, usersRepo, fetchUpstream, assets);
};

const handleSquareProxy = async (req, res, url, config, usersRepo, fetchUpstream, assets) => {
    if (url.pathname !== SQUARE_PROXY_PREFIX && !url.pathname.startsWith(`${SQUARE_PROXY_PREFIX}/`)) {
        return false;
    }

    if (!ALLOWED_METHODS.has(req.method || '')) {
        sendJson(req, res, config, 405, { ok: false, error: '不支持的请求方法' });
        return true;
    }

    const auth = authenticateCookieOnly(req, config, usersRepo);
    if (!auth) {
        sendJson(req, res, config, 401, { ok: false, error: '未登录或登录已过期，请先登录 RP-HUB' });
        return true;
    }

    if (url.pathname === `${SQUARE_PROXY_PREFIX}/_warmup` && req.method === 'POST') {
        assets.prepare().catch(() => {});
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return true;
    }

    const publicPrefix = String(config.squareProxyPublicPrefix || DEFAULT_PUBLIC_PREFIX).replace(/\/+$/, '');
    if (url.pathname === SQUARE_PROXY_PREFIX) {
        res.writeHead(302, { Location: `${publicPrefix}/${url.search || ''}` });
        res.end();
        return true;
    }

    let upstreamPathAndQuery = `${url.pathname.slice(SQUARE_PROXY_PREFIX.length) || '/'}${url.search || ''}`;
    if (url.pathname === `${SQUARE_PROXY_PREFIX}/_asset`) {
        const rawTarget = String(url.searchParams.get('p') || '').trim();
        if (!rawTarget.startsWith('/') || rawTarget.startsWith('//')) {
            sendJson(req, res, config, 400, { ok: false, error: '无效的资源路径' });
            return true;
        }
        upstreamPathAndQuery = rawTarget;
    }
    const upstreamUrl = `${UPSTREAM_ORIGIN}${upstreamPathAndQuery}`;

    const isSquareHub = isHubScript(upstreamPathAndQuery);
    const forwardHeaders = {};
    const passthroughNames = [
        'accept',
        'accept-language',
        'authorization',
        'content-type',
        'range',
        'if-none-match',
        'if-modified-since',
        'user-agent',
        'x-requested-with'
    ];
    for (const name of passthroughNames) {
        if (isSquareHub && ['if-none-match', 'if-modified-since', 'range'].includes(name)) continue;
        const val = req.headers[name];
        if (typeof val === 'string' && val.trim()) {
            forwardHeaders[name] = val;
        }
    }
    const sanitizedCookie = stripRphubCookie(req.headers.cookie, config.cookieName);
    if (sanitizedCookie) {
        forwardHeaders.cookie = sanitizedCookie;
    }
    if (req.headers.origin) {
        forwardHeaders.origin = UPSTREAM_ORIGIN;
    }
    if (typeof req.headers.referer === 'string' && req.headers.referer.includes(publicPrefix)) {
        const idx = req.headers.referer.indexOf(publicPrefix);
        forwardHeaders.referer = `${UPSTREAM_ORIGIN}${req.headers.referer.slice(idx + publicPrefix.length) || '/'}`;
    }

    const fetchOptions = {
        method: req.method,
        headers: forwardHeaders,
        redirect: 'manual'
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        const bodyBuf = await readRequestBuffer(req);
        if (bodyBuf.length > 0) {
            fetchOptions.body = bodyBuf;
        }
    }

    let upstreamRes;
    try {
        if (req.method === 'GET' && !forwardHeaders.authorization && !forwardHeaders.range
            && !forwardHeaders['if-none-match'] && !forwardHeaders['if-modified-since']) {
            upstreamRes = await assets.read(upstreamPathAndQuery);
        }
        upstreamRes ??= await fetchUpstream(upstreamUrl, fetchOptions);
    } catch (error) {
        sendJson(req, res, config, 502, {
            ok: false,
            error: `无法连接万相广场上游服务：${error?.message || '网络错误'}`
        });
        return true;
    }

    const outHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'set-cookie') continue;
        if (lower === 'location') {
            outHeaders.location = rewriteLocationHeader(value, publicPrefix);
            continue;
        }
        outHeaders[key] = value;
    }

    const setCookies = typeof upstreamRes.headers.getSetCookie === 'function'
        ? upstreamRes.headers.getSetCookie()
        : [];
    if (setCookies.length > 0) {
        outHeaders['set-cookie'] = setCookies
            .map((item) => rewriteSetCookie(item, publicPrefix))
            .filter(Boolean);
    }

    const contentType = String(upstreamRes.headers.get('content-type') || '').toLowerCase();
    if (req.method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304) {
        res.writeHead(upstreamRes.status, outHeaders);
        res.end();
        return true;
    }

    if (isSquareHub && contentType.includes('javascript')) {
        const rewritten = rewriteSquareHub(await upstreamRes.text(), publicPrefix);
        delete outHeaders.etag;
        delete outHeaders['last-modified'];
        if (!SHELL_ASSET.test(upstreamPathAndQuery)) outHeaders['cache-control'] = 'no-store';
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(rewritten);
        return true;
    }

    if (contentType.includes('text/html')) {
        const rawHtml = await upstreamRes.text();
        if (req.method === 'GET' && upstreamRes.status === 200 && upstreamPathAndQuery === '/') {
            assets.warm(rawHtml);
        }
        const rewritten = rewriteSquareHtml(rawHtml, publicPrefix);
        const buf = Buffer.from(rewritten, 'utf8');
        outHeaders['content-length'] = String(buf.byteLength);
        outHeaders['cache-control'] = 'no-store, no-cache, must-revalidate';
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(buf);
        return true;
    }

    if (contentType.includes('text/css')) {
        const rawCss = await upstreamRes.text();
        const rewritten = rewriteSquareCss(rawCss, publicPrefix);
        const buf = Buffer.from(rewritten, 'utf8');
        outHeaders['content-length'] = String(buf.byteLength);
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(buf);
        return true;
    }

    res.writeHead(upstreamRes.status, outHeaders);
    if (!upstreamRes.body) {
        res.end();
        return true;
    }
    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
    return true;
};
