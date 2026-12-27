import assert from 'node:assert/strict';
import { resolveWorldInfoEntries as resolve } from '../assets/js/modules/lorebook-engine.js';

const entries = [
    { keys: ['雨'], content: '海', probability: 63, order: 4 },
    { keys: ['海'], content: '船', sticky: 3, cooldown: 2, delayUntilRecursion: true, order: 2 },
    { keys: ['风'], content: '桥', sticky: 2, cooldown: 3, delay: 2, order: 3 },
    { keys: ['船'], content: '靠岸', order: 1 }
];
const settings = { scanDepth: 1, recursive: true, tokenBudget: 4 };
const history = [];
const check = (scope = 'A') => {
    const fresh = structuredClone(entries);
    const cached = resolve(fresh, history, settings, { cacheScope: scope });
    const replay = resolve(fresh, history, settings);
    assert.deepEqual(cached, replay);
    for (const e of cached.entries) assert.ok(fresh.includes(e) && cached.triggerMap.has(e));
};
for (let i = 0; i < 60; i++) {
    history.push({ content: ['雨', '风', '-', '雨', '-', '-'][i % 6] });
    check();
    if (i % 5 === 0) {
        check('A::branch::other');
        check();
    }
}
history.at(-2).content = '风';
check();
history.splice(12, 2);
check();
history.push({ content: '风' }, { content: '-' });
check();
entries[2].sticky = 4;
check();
entries[0].content = '船';
settings.tokenBudget = 1;
check();
settings.recursive = false;
check();
const custom = () => {
    let count = 0;
    return { random: () => (++count % 3) / 3, count: () => count };
};
const a = custom(), b = custom();
assert.deepEqual(resolve(entries, history, settings, { cacheScope: 'A', random: a.random }),
    resolve(entries, history, settings, { random: b.random }));
assert.ok(a.count() > 0 && a.count() === b.count());

// Count key evaluations to verify actual cache reuse, independently of machine speed.
let scans = 0;
const book = Array.from({ length: 200 }, (_, i) => ({
    get keys() { scans++; return ['keyword-' + i]; },
    content: 'entry-' + i, sticky: i === 0 ? 3 : 0
}));
const messages = Array.from({ length: 1000 }, (_, i) => ({ content: 'message ' + i }));
const measure = (scope) => {
    scans = 0;
    const start = performance.now();
    const result = resolve(book, messages, { scanDepth: 2 }, { cacheScope: scope });
    return { scans, ms: (performance.now() - start).toFixed(2), result };
};
measure('large');
messages.push({ content: 'keyword-0' });
const warm = measure('large');
const cold = measure();
assert.deepEqual(warm.result, cold.result);
assert.ok(warm.scans < cold.scans / 100);
console.log('200 entries, 1000 + 1 messages, full replay', cold.ms, 'ms, cached append', warm.ms, 'ms');
messages[1].content = 'message X';
assert.ok(measure('large').scans >= cold.scans, 'same-length edit must invalidate');
console.log('Passed: sticky, cooldown, recursive hits, probability, budget, fresh entry identity, edits and rollback');
