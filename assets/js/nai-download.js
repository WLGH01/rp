// 仅处理 Nai2API 网关原图。缓存与归档索引仍使用原始地址。
window.RPHubNaiDownloads = (() => {
    const active = new Map();
    // 网关任务地址可能很快失效。按缓存条目保留最近的原图供卡片重建，不把 base64 写入同步数据。
    const recent = new Map();
    let recentBytes = 0;
    function remember(entry, data) {
        if (!entry || recent.has(entry) || data.length > 32 * 1024 * 1024) return;
        recent.set(entry, data);
        recentBytes += data.length;
        while (recentBytes > 32 * 1024 * 1024) {
            const oldest = recent.keys().next().value;
            recentBytes -= recent.get(oldest).length;
            recent.delete(oldest);
        }
    }
    const week = 7 * 86400000;
    const prune = rows => rows.filter(row => row?.at > Date.now() - week).slice(0, 200);

    function useHistory(account) {
        const rows = Vue.ref([]);
        const key = () => 'rphub_nai_timings:' + account();
        function refresh(entry) {
            let list = rows.value;
            try {
                const saved = JSON.parse(localStorage.getItem(key()) || '[]');
                if (Array.isArray(saved)) list = saved;
            } catch { /* 禁用本地存储时只在内存中统计 */ }
            const next = prune(entry ? [entry, ...list] : list);
            rows.value = next;
            if (entry || next.length !== list.length) {
                try { localStorage.setItem(key(), JSON.stringify(next)); } catch {}
            }
        }
        Vue.watch(account, () => { rows.value = []; refresh(); }, { immediate: true });
        const timer = setInterval(() => refresh(), 3600000);
        const sync = event => { if (event.key === key()) refresh(); };
        window.addEventListener('storage', sync);
        Vue.onBeforeUnmount(() => {
            clearInterval(timer);
            window.removeEventListener('storage', sync);
        });
        return { rows, record: refresh };
    }

    // 预览只使用已收到的字节。限制解码频率，避免每个网络分块都重绘大图。
    async function receive(response, preview) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        if (!response.body) return response.blob();
        const reader = response.body.getReader();
        const type = response.headers.get('content-type')?.split(';')[0] || 'image/png';
        let blob = new Blob([], { type });
        let last = performance.now();
        let pending = [], bytes = 0;
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            pending.push(value);
            bytes += value.byteLength;
            if (bytes >= 32768 && performance.now() - last >= 450) {
                blob = new Blob([blob, ...pending], { type });
                pending = [];
                bytes = 0;
                last = performance.now();
                preview(blob);
            }
        }
        return new Blob([blob, ...pending], { type });
    }

    function show(image, url, options) {
        let transfer = active.get(url);
        if (!transfer && !options) return false;
        if (!transfer) {
            transfer = { images: new Set(), src: '' };
            active.set(url, transfer);
            run(url, transfer, options).finally(() => active.delete(url));
        }
        if (!image) return true; // 任务先开始下载，卡片可随后接入。
        transfer.images.add(image);
        if (transfer.src) image.src = transfer.src;
        return true;
    }

    async function run(url, transfer, { generationMs, record, archive, entry, onFailure }) {
        const start = performance.now();
        let headers, previewUrl, pendingUrl;
        function clearPreview() {
            if (pendingUrl) URL.revokeObjectURL(pendingUrl);
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            pendingUrl = previewUrl = null;
        }
        function display(src) {
            transfer.src = src;
            for (const img of transfer.images) {
                if (img.isConnected && img.dataset.src === url) img.src = src;
                else transfer.images.delete(img);
            }
        }
        function preview(blob) {
            if (pendingUrl) return;
            const src = pendingUrl = URL.createObjectURL(blob);
            // 部分浏览器不接受截断的图片，先在离屏图片上验证。
            const probe = new Image();
            probe.onload = () => {
                if (pendingUrl !== src) return;
                pendingUrl = null;
                if (previewUrl) URL.revokeObjectURL(previewUrl);
                previewUrl = src;
                display(src);
            };
            probe.onerror = () => {
                if (pendingUrl === src) pendingUrl = null;
                URL.revokeObjectURL(src);
            };
            probe.src = src;
        }
        function log(bytes, ok, end = performance.now()) {
            record({ at: Date.now(), generationMs: Math.round(generationMs),
                downloadMs: Math.round(end - start), waitMs: headers == null ? null : Math.round(headers - start),
                bytes, ok });
        }
        let data;
        try {
            const response = await fetch(url);
            headers = performance.now();
            const blob = await receive(response, preview);
            if (!blob.size) throw new Error('空图片');
            const end = performance.now();
            data = await window.RPHubCardUtils.blobToDataUrl(blob);
            log(blob.size, true, end);
        } catch {
            log(0, false);
            onFailure?.();
            // 跨域策略只允许 img 直显时，保留原来的显示能力。
            if (headers == null) display(url);
            else for (const img of transfer.images) {
                if (img.dataset.src === url) img.onerror?.();
            }
            return;
        } finally {
            clearPreview();
        }
        remember(entry, data);
        display(data);
        await archive(data);
    }
    return { useHistory, show, recentImage: entry => recent.get(entry) };
})();
