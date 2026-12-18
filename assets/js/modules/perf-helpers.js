// RP-Hub 通用性能原语（纯 ES Module，零外部依赖，可直接在浏览器与 Node 测试中导入）。

/**
 * 固定容量的轻量 LRU 缓存（基于 Map 插入顺序，O(1) 读写）。
 */
export const createLruCache = (maxSize = 400) => {
    const cap = Math.max(16, Number(maxSize) || 400);
    const map = new Map();
    return {
        get(key) {
            if (!map.has(key)) return undefined;
            const value = map.get(key);
            map.delete(key);
            map.set(key, value);
            return value;
        },
        set(key, value) {
            if (map.has(key)) map.delete(key);
            map.set(key, value);
            while (map.size > cap) {
                map.delete(map.keys().next().value);
            }
            return value;
        },
        has(key) {
            return map.has(key);
        },
        clear() {
            map.clear();
        },
        get size() {
            return map.size;
        }
    };
};

/**
 * 将高频触发（如 scroll / resize / 流式刷屏）合并到每帧至多执行一次的 rAF 调度器。
 */
export const createRafCoalescer = (callback) => {
    let rafId = null;
    const cancel = () => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
        }
        rafId = null;
    };
    const flush = () => {
        cancel();
        callback();
    };
    const schedule = () => {
        if (rafId !== null) return;
        if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(() => {
                rafId = null;
                callback();
            });
        } else {
            callback();
        }
    };
    return { schedule, flush, cancel };
};

export const debounce = (fn, delay = 150) => {
    let timer = null;
    const debounced = (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            fn(...args);
        }, delay);
    };
    debounced.cancel = () => {
        clearTimeout(timer);
        timer = null;
    };
    return debounced;
};

export const throttle = (fn, interval = 100) => {
    let lastAt = 0;
    let timer = null;
    return (...args) => {
        const now = Date.now();
        const remaining = interval - (now - lastAt);
        if (remaining <= 0) {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            lastAt = now;
            fn(...args);
        } else if (!timer) {
            timer = setTimeout(() => {
                lastAt = Date.now();
                timer = null;
                fn(...args);
            }, remaining);
        }
    };
};

/**
 * 剥离聊天正文中的大体积 HTML/CSS/SVG/脚本状态栏、生图 tag 与语音标记，
 * 供记忆总结与轻量文本处理使用，避免无关标签占用上万 token。
 */
export const stripHeavyMarkupForMemory = (text) => String(text || '')
    .replace(/<(ui_template_updates|thinking|think|thought|antthinking|cot|analysis|style|script|svg|iframe|details|options|disclaimer|guifan|ri_tucao|yue_tucao|outline_record)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/```(?:html|xml|svg|css|javascript|js)\b[\s\S]*?```/gi, '')
    .replace(/```\s*(?:<!doctype\s+html|<html\b|<div\b|<style\b|<script\b)[\s\S]*?```/gi, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/image###[\s\S]*?###/gi, '')
    .replace(/\[\[(?:tone|ono):\s*([^\[\]"'<>|\r\n]{1,24}?)\s*\]\]/gi, '$1')
    .replace(/\[\[\/?(?:voice|pause|emo|sfx|tone|ono)\b[^\]]*\]\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
