// 角色卡评分标准化与排序辅助模块（兼容浏览器 ES Module 与 Node 测试）。

export const CHARACTER_SORT_MODES = Object.freeze(['rating', 'created_desc', 'created_asc']);

export const normalizeCharacterSortMode = (mode) => (
    CHARACTER_SORT_MODES.includes(mode) ? mode : 'rating'
);

export const normalizeCharacterRating = (value) => {
    const rating = Number(value || 0);
    if (!Number.isFinite(rating) || rating <= 0) return 0;
    return Math.min(5, Math.round(rating * 10) / 10);
};

export const getCharacterFavoriteTime = (char) => {
    const time = Number(char?.favoriteAt || 0);
    return Number.isFinite(time) && time > 0 ? time : 0;
};

export const getCharacterCreatedTime = (char) => {
    const time = Number(char?.createdAt || 0);
    return Number.isFinite(time) && time > 0 ? time : 0;
};

export const compareCharacters = (aChar, bChar, sortMode = 'rating') => {
    const mode = normalizeCharacterSortMode(sortMode);
    const ratingDiff = normalizeCharacterRating(bChar?.rating) - normalizeCharacterRating(aChar?.rating);
    const favoriteDiff = getCharacterFavoriteTime(bChar) - getCharacterFavoriteTime(aChar);
    const createdDiffDesc = getCharacterCreatedTime(bChar) - getCharacterCreatedTime(aChar);

    if (mode === 'created_desc') {
        if (createdDiffDesc !== 0) return createdDiffDesc;
        if (ratingDiff !== 0) return ratingDiff;
        if (favoriteDiff !== 0) return favoriteDiff;
    } else if (mode === 'created_asc') {
        if (createdDiffDesc !== 0) return -createdDiffDesc;
        if (ratingDiff !== 0) return ratingDiff;
        if (favoriteDiff !== 0) return favoriteDiff;
    } else {
        if (ratingDiff !== 0) return ratingDiff;
        if (favoriteDiff !== 0) return favoriteDiff;
        if (createdDiffDesc !== 0) return createdDiffDesc;
    }

    return String(bChar?.uuid || '').localeCompare(String(aChar?.uuid || ''));
};
