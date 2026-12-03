// RP-Hub 正则脚本分组模块（TTS 语音 / 换图生图 / 角色卡 / 预设 / 其他）。
// 纯 ES Module，无 DOM/Vue 依赖，可独立单测。

export const REGEX_GROUPS = Object.freeze([
    Object.freeze({ id: 'tts', label: 'TTS 语音', badgeClass: 'bg-rose-50 text-rose-700 border-rose-200' }),
    Object.freeze({ id: 'image', label: '换图 / 生图', badgeClass: 'bg-cyan-50 text-cyan-700 border-cyan-200' }),
    Object.freeze({ id: 'character', label: '角色卡', badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200' }),
    Object.freeze({ id: 'preset', label: '预设', badgeClass: 'bg-amber-50 text-amber-700 border-amber-200' }),
    Object.freeze({ id: 'other', label: '其他', badgeClass: 'bg-gray-100 text-gray-600 border-gray-200' })
]);

const VALID_GROUP_IDS = new Set(REGEX_GROUPS.map(g => g.id));

export const getRegexScriptGroupId = (script) => {
    if (!script || typeof script !== 'object') return 'other';
    const explicit = String(script.category || '').trim().toLowerCase();
    if (VALID_GROUP_IDS.has(explicit)) return explicit;
    const name = String(script.name || '');
    const pattern = String(script.regex || '');
    if (/(?:自动语音|语音|\btts\b|voice)/i.test(name) || /\[\[voice:/i.test(pattern)) return 'tts';
    if (/(?:画图|生图|换图|\bnai\b|\bsd\b|comfy)/i.test(name) || /image###/i.test(pattern)) return 'image';
    if (script.source === 'preset' || /(?:预设|eclipse|酒馆)/i.test(name)) return 'preset';
    if (script.scope && script.scope !== 'global') return 'character';
    return 'other';
};

export const getRegexGroupMeta = (groupId) => (
    REGEX_GROUPS.find(g => g.id === groupId) || REGEX_GROUPS[REGEX_GROUPS.length - 1]
);

export const groupRegexScripts = (scripts = [], activeFilter = 'all') => {
    const list = Array.isArray(scripts) ? scripts : [];
    const buckets = new Map(REGEX_GROUPS.map(g => [g.id, { ...g, items: [] }]));
    list.forEach((script, index) => {
        const gid = getRegexScriptGroupId(script);
        buckets.get(gid).items.push({ script, index });
    });
    return REGEX_GROUPS
        .map(g => buckets.get(g.id))
        .filter(sec => sec.items.length > 0 && (activeFilter === 'all' || activeFilter === sec.id));
};

export const countRegexGroups = (scripts = []) => {
    const list = Array.isArray(scripts) ? scripts : [];
    const counts = { all: list.length, tts: 0, image: 0, character: 0, preset: 0, other: 0 };
    list.forEach((script) => {
        counts[getRegexScriptGroupId(script)] += 1;
    });
    return counts;
};
