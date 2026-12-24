// 角色库标签与分组管理辅助模块（兼容浏览器 ES Module 与 Node 测试）。

export const UNCATEGORIZED_KEY = '__uncategorized__';
export const MAX_CHARACTER_TAGS = 20;
export const MAX_TAG_LENGTH = 24;
export const MAX_CATEGORY_LENGTH = 24;

export const isCharacterFavorited = (char) => {
    if (!char || typeof char !== 'object') return false;
    const favTime = Number(char.favoriteAt);
    if (Number.isFinite(favTime) && favTime > 0) return true;
    if (char.favoriteAt === 0 || char.favoriteAt === null) return false;
    return Boolean(char.isFavorite === true || char.favorite === true);
};

export const normalizeCharacterCategory = (raw) => {
    const clean = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!clean || clean === UNCATEGORIZED_KEY) return '';
    return clean.slice(0, MAX_CATEGORY_LENGTH);
};

const normalizeTagListInternal = (raw, maxCount = Infinity) => {
    const list = Array.isArray(raw)
        ? raw
        : (typeof raw === 'string' ? raw.split(/[,，\n#]/) : []);
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const tag = String(item ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_TAG_LENGTH);
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
        if (out.length >= maxCount) break;
    }
    return out;
};

export const normalizeCharacterTags = (raw) => normalizeTagListInternal(raw, MAX_CHARACTER_TAGS);

// 筛选条件允许超过单卡上限（20 个），避免多标签筛选被静默截断。
export const normalizeTagFilterList = (raw) => normalizeTagListInternal(raw, Infinity);

export const collectCharacterTaxonomy = (characters = []) => {
    const list = Array.isArray(characters) ? characters : [];
    const categoryCounts = new Map();
    const tagCounts = new Map();
    const tagDisplay = new Map();
    let uncategorizedCount = 0;
    let favoriteCount = 0;

    for (const char of list) {
        if (!char || typeof char !== 'object') continue;
        if (isCharacterFavorited(char)) {
            favoriteCount += 1;
        }
        const category = normalizeCharacterCategory(char.category);
        if (category) {
            categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
        } else {
            uncategorizedCount += 1;
        }
        const tags = normalizeCharacterTags(char.tags);
        for (const tag of tags) {
            const key = tag.toLowerCase();
            if (!tagDisplay.has(key)) tagDisplay.set(key, tag);
            tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
        }
    }

    const categories = [...categoryCounts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN'));

    const tags = [...tagCounts.entries()]
        .map(([key, count]) => ({ name: tagDisplay.get(key), key, count }))
        .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN'));

    return {
        totalCount: list.length,
        favoriteCount,
        uncategorizedCount,
        categories,
        tags
    };
};

export const filterCharactersByTaxonomy = (items = [], {
    query = '',
    category = '',
    tags = [],
    tagMatchMode = 'all',
    favoritesOnly = false
} = {}) => {
    const q = String(query || '').trim().toLowerCase();
    const selectedCategory = String(category || '').trim();
    const selectedTags = normalizeTagFilterList(tags).map(t => t.toLowerCase());
    const mode = tagMatchMode === 'any' ? 'any' : 'all';

    return (Array.isArray(items) ? items : []).filter((item) => {
        const char = item?.char || item;
        if (!char || typeof char !== 'object') return false;

        if (favoritesOnly && !isCharacterFavorited(char)) {
            return false;
        }

        const charCategory = normalizeCharacterCategory(char.category);
        if (selectedCategory === UNCATEGORIZED_KEY) {
            if (charCategory) return false;
        } else if (selectedCategory) {
            if (charCategory !== selectedCategory) return false;
        }

        const charTags = normalizeCharacterTags(char.tags);
        if (selectedTags.length > 0) {
            const charTagSet = new Set(charTags.map(t => t.toLowerCase()));
            const matched = mode === 'any'
                ? selectedTags.some(t => charTagSet.has(t))
                : selectedTags.every(t => charTagSet.has(t));
            if (!matched) return false;
        }

        if (q) {
            const nameHit = String(char.name || '').toLowerCase().includes(q);
            const descHit = String(char.description || char.descriptionPreview || '').toLowerCase().includes(q);
            const catHit = charCategory.toLowerCase().includes(q);
            const tagHit = charTags.some(t => t.toLowerCase().includes(q));
            if (!nameHit && !descHit && !catHit && !tagHit) return false;
        }

        return true;
    });
};

// 显式写入空字符串 / 空数组表示清空，确保服务端 _summary 摘要合并时能明确删除旧值。
export const applyBatchTaxonomyPatch = (card = {}, {
    setCategory = false,
    category = '',
    addTags = [],
    removeTags = []
} = {}) => {
    const next = { ...(card || {}) };
    if (setCategory) {
        next.category = normalizeCharacterCategory(category);
    }

    const toAdd = normalizeCharacterTags(addTags);
    const toRemove = new Set(normalizeTagFilterList(removeTags).map(t => t.toLowerCase()));
    if (toAdd.length > 0 || toRemove.size > 0) {
        const current = normalizeCharacterTags(next.tags).filter(t => !toRemove.has(t.toLowerCase()));
        next.tags = normalizeCharacterTags([...current, ...toAdd]);
    }

    return next;
};
