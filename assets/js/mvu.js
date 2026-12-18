// Declarative subset for imported cards. Never run card template code in the host.
(function (root) {
    const initEntry = entry => /\[initvar\]/i.test(entry.comment || entry.name || '');
    const own = (obj, key) => obj != null && Object.hasOwn(obj, key);
    const clone = value => JSON.parse(JSON.stringify(value));
    const pathKeys = path => {
        const keys = Array.isArray(path) ? path.map(String) : path.startsWith('/')
            ? path.slice(1).split('/').map(k => k.replaceAll('~1', '/').replaceAll('~0', '~'))
            : path.replace(/\[(\d+)\]/g, '.$1').split('.');
        if (keys.some(k => !k || ['__proto__', 'prototype', 'constructor'].includes(k))) throw Error('无效变量路径');
        return keys;
    };
    function read(data, path) {
        return pathKeys(path).reduce((v, k) => own(v, k) ? v[k] : undefined, data);
    }
    function set(obj, path, value) {
        const keys = pathKeys(path);
        let target = obj;
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (!target || typeof target !== 'object') throw Error('无效变量类型');
            if (i === keys.length - 1) target[key] = value;
            else {
                if (!own(target, key)) target[key] = /^\d+$/.test(keys[i + 1]) ? [] : {};
                target = target[key];
            }
        }
        return obj;
    }
    function parse(text) {
        try { return JSON.parse(text); } catch {
            if (/(^|[\s,[{])[*&][^\s]+/m.test(text)) throw Error('不支持 YAML 锚点');
            return root.jsyaml.load(text, { schema: root.jsyaml.JSON_SCHEMA });
        }
    }
    function initial(entries, seed) {
        let state = seed || null;
        for (const entry of entries.filter(initEntry)) {
            try {
                const data = parse(entry.content.trim().replace(/^\x60{3}(?:json|ya?ml)?\s*|\x60{3}$/gi, ''));
                if (data && typeof data === 'object') state = { ...state, ...(data.stat_data || data) };
            } catch (error) { console.warn('MVU 初始变量解析失败', entry.comment, error.message); }
        }
        return state;
    }

    function apply(state, change) {
        const keys = pathKeys(change.path);
        if (keys[0] === 'stat_data') keys.shift();
        const key = keys.pop();
        if (!key) throw Error('缺少变量名');
        let parent = state;
        for (const k of keys) {
            if (!own(parent, k)) {
                if (change.op !== 'set') throw Error('变量路径不存在');
                parent[k] = {};
            }
            parent = parent[k];
        }
        if (!parent || typeof parent !== 'object') throw Error('无效变量类型');
        const array = Array.isArray(parent);
        const idx = key === '-' ? parent.length : Number(key);
        if (array && (key !== '-' && !/^(0|[1-9]\d*)$/.test(key) || idx > parent.length)) throw Error('无效数组位置');
        const exists = own(parent, key);
        const value = change.value;
        switch (change.op) {
            case 'remove':
                if (!exists) throw Error('删除目标不存在');
                if (array) parent.splice(idx, 1);
                else delete parent[key];
                break;
            case 'delta':
                if (!exists || !Number.isFinite(parent[key]) || !Number.isFinite(value)) throw Error('增量需要数字');
                parent[key] += value;
                break;
            case 'replace':
                // Some MVU cards use replace to initialize a new entry in a record.
                if (array && !exists) throw Error('替换目标不存在');
                // fall through
            case 'set':
            case 'add':
            case 'insert':
                if (!own(change, 'value')) throw Error('缺少更新值');
                if (array && ['add', 'insert'].includes(change.op)) parent.splice(idx, 0, value);
                else parent[array ? idx : key] = value;
                break;
            default: throw Error('未支持的操作 ' + change.op);
        }
    }
    function update(previous, text) {
        let state = previous;
        for (const [, block] of text.matchAll(/<UpdateVariable>([\s\S]*?)<\/UpdateVariable>/gi)) {
            try {
                const next = clone(state || {});
                const patch = block.match(/<JSONPatch>([\s\S]*?)<\/JSONPatch>/i)?.[1];
                if (patch) {
                    for (const change of JSON.parse(patch)) apply(next, change);
                } else {
                    for (const [, op, args] of block.matchAll(/_\.(set|add|delete)\((.*?)\)\s*;/g)) {
                        const [path, ...values] = parse('[' + args + ']');
                        apply(next, { op: { set: 'set', add: 'delta', delete: 'remove' }[op], path, value: values.at(-1) });
                    }
                }
                state = next;
            } catch (error) { console.warn('跳过无效 MVU 更新块', error.message); }
        }
        return state;
    }

    // Replaying the actual branch avoids double-applying deltas on reroll or reload.
    function timeline(entries, messages, seed, cache = new WeakMap()) {
        let state = initial(entries, seed);
        const start = state;
        const floors = messages.map(msg => {
            if (msg?.role === 'assistant' && /<\/UpdateVariable>/i.test(msg.content)) {
                const cached = cache.get(msg);
                if (cached && cached.before === state && cached.content === msg.content) {
                    state = cached.after;
                } else {
                    const after = update(state, msg.content);
                    cache.set(msg, { before: state, content: msg.content, after });
                    state = after;
                }
            }
            state = msg?.tavernVariables?.stat_data ?? state;
            return state;
        });
        return id => id === 'latest' || id == null ? state : floors.at(Number(id)) ?? start;
    }

    function render(text, state, display = false) {
        if (!state || typeof text !== 'string' || !/<%|<UpdateVariable>|<StatusPlaceHolderImpl|{{(?:format_message_variable|get_message_variable|getvar)::/i.test(text)) return text;
        const variables = { stat_data: state };
        const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
        const format = v => v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
        const lookup = path => read(variables, path.replace(/^variables\./, ''));
        const resolve = source => {
            const expr = source.trim();
            const json = expr.match(/^JSON\.stringify\(([^,]+)(?:,\s*null,\s*2)?\)$/);
            if (json) return JSON.stringify(resolve(json[1]), null, expr.includes(',') ? 2 : 0);
            const call = expr.match(/^(?:getvar|getMessageVar|getMessageVariable)\(\s*(['"])(.*?)\1\s*\)$/);
            if (call) return lookup(call[2]);
            const get = expr.match(/^_\.get\(\s*variables\s*,\s*(['"])(.*?)\1\s*\)$/);
            if (get) return lookup(get[2]);
            if (/^(?:variables\.)?stat_data(?:[.\[][^(){};]+)?$/.test(expr)) return lookup(expr);
            throw Error('unsupported');
        };
        // A small condition language covers common worldbook branches without eval.
        const condition = source => {
            const test = source.trim();
            const comparison = test.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(-?\d+(?:\.\d+)?|true|false|null|'[^']*'|"[^"]*")$/);
            if (!comparison) return test.startsWith('!') ? !resolve(test.slice(1)) : !!resolve(test);
            const [, left, op, literal] = comparison;
            const a = resolve(left);
            const b = literal.startsWith("'") ? literal.slice(1, -1) : JSON.parse(literal);
            switch (op) {
                case '===': return a === b;
                case '!==': return a !== b;
                case '==': return a == b;
                case '!=': return a != b;
                case '>': return a > b;
                case '<': return a < b;
                case '>=': return a >= b;
                case '<=': return a <= b;
            }
        };
        if (/<%\s*if\s*\(/.test(text)) {
            const stack = [];
            let active = true;
            let output = '';
            try {
                for (const part of text.split(/(<%[\s\S]*?%>)/)) {
                    const start = part.match(/^<%\s*if\s*\(([\s\S]+)\)\s*\{\s*%>$/);
                    if (start) {
                        stack.push(active);
                        active = active && condition(start[1]);
                    } else if (/^<%\s*}\s*else\s*{\s*%>$/.test(part) && stack.length) {
                        active = stack.at(-1) && !active;
                    } else if (/^<%\s*}\s*;?\s*%>$/.test(part) && stack.length) {
                        active = stack.pop();
                    } else if (/^<%[^=-]/.test(part)) {
                        throw Error('unsupported');
                    } else if (active) output += part;
                }
                if (!stack.length) text = output;
            } catch { /* Leave unsupported blocks intact. */ }
        }
        if (display) text = text.replace(/<UpdateVariable>[\s\S]*?(?:<\/UpdateVariable>|$)/gi, '');
        text = text.replace(/<%([=-])([\s\S]*?)%>|{{(?:format_message_variable|get_message_variable|getvar)::(stat_data[^{}]*)}}/gi,
            (tag, mode, expr, path) => {
                try {
                    const raw = path ? lookup(path.trim()) : resolve(expr);
                    const value = /^{{format_message_variable::/i.test(tag) && raw != null
                        ? JSON.stringify(raw, null, 2) : format(raw);
                    return display || mode === '=' ? escape(value) : value;
                } catch { return tag; }
            });
        if (display) text = text.replace(/<StatusPlaceHolderImpl\s*\/?>/gi, () =>
            '<details><summary>角色状态</summary><pre>' + escape(JSON.stringify(state, null, 2)) + '</pre></details>');
        return text;
    }
    root.RPHubMvu = { initial, initEntry, timeline, render, update, read, set };
})(window);
