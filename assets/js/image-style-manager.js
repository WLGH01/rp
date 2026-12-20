// 编辑期间只操作副本，保存时合并当前模型可见的风格。
window.RPHubImageStyleManager = {
    props: { draft: { type: Object, required: true } },
    emits: ['close', 'save'],
    setup({ draft }, { emit }) {
        const { ref, computed, onMounted, nextTick, watch } = Vue;
        const utils = window.RPHubCardUtils;
        const dialog = ref(null);
        const query = ref('');
        const error = ref('');
        const batch = ref('');
        const pending = ref(0);
        const custom = preset => ({ ...preset, key: utils.imageStylePresetValue(preset.id) });
        const visible = preset => !preset.model || preset.model === draft.model;
        const hidden = draft.presets.filter(p => !visible(p));
        const rows = ref([
            ...draft.defaults.map(base => ({
                ...base, ...draft.overrides[base.id], base, key: base.id
            })),
            ...draft.presets.filter(visible).map(custom)
        ]);
        // 只在修改搜索词时匹配，避免重命名到一半编辑框消失。
        const matches = ref(null);
        watch(query, value => {
            const term = value.trim().toLowerCase();
            matches.value = term ? new Set(rows.value.filter(row => row.name.toLowerCase().includes(term))
                .map(row => row.key)) : null;
        }, { flush: 'sync' });
        const filtered = computed(() => matches.value ? rows.value.filter(row => matches.value.has(row.key)) : rows.value);
        const selected = computed(() => filtered.value.filter(row => row.checked));
        const all = computed(() => filtered.value.length && selected.value.length === filtered.value.length);
        const removable = computed(() => selected.value.filter(row => !row.base));
        const focus = async row => {
            if (!row) return;
            query.value = '';
            row.open = true;
            await nextTick();
            const card = dialog.value.querySelectorAll('article')[rows.value.indexOf(row)];
            card?.scrollIntoView({ block: 'nearest' });
        };
        onMounted(() => {
            dialog.value.showModal();
            focus(rows.value.find(row => row.key === draft.active));
        });
        const add = () => {
            if (hidden.length + rows.value.length - draft.defaults.length >= utils.imageStylePresetLimit) {
                error.value = '最多保存 ' + utils.imageStylePresetLimit + ' 个自定义风格';
                return;
            }
            rows.value.unshift(custom({ id: 'style-' + Date.now().toString(36), model: draft.model, name: '', artists: '' }));
            focus(rows.value[0]);
        };
        const reset = row => Object.assign(row, row.base, { negative: '', preview: '' });
        const remove = () => {
            const targets = new Set(removable.value);
            if (!window.confirm('删除选中的 ' + targets.size + ' 个自定义风格？保存后生效。')) return;
            rows.value = rows.value.filter(row => !targets.has(row));
        };
        const replaceNegative = () => {
            if (!window.confirm((batch.value.trim() ? '替换' : '清空') + '选中 ' + selected.value.length + ' 项的负面提示词？')) return;
            selected.value.forEach(row => { row.negative = batch.value.trim(); });
        };
        const upload = async (row, input) => {
            const file = input.files[0];
            input.value = '';
            if (!file) return;
            pending.value++;
            error.value = '';
            try {
                if (file.size > 20 * 1024 * 1024 || !/^image\/(jpeg|png|webp)$/i.test(file.type)) throw new Error();
                const preview = await window.RPHubUtils.shrinkAvatarBlob(file, { maxWidth: 512, maxHeight: 512, quality: 0.82 });
                if (!utils.isStylePreview(preview)) throw new Error();
                const img = new Image();
                img.src = preview;
                await img.decode();
                row.preview = preview;
            } catch {
                error.value = '无法读取参考图，请选择 20 MB 以内的 JPG、PNG 或 WebP 图片';
            } finally {
                pending.value--;
            }
        };
        const save = apply => {
            const overrides = { ...draft.overrides };
            const presets = [...hidden];
            const names = new Set();
            for (const row of rows.value) {
                const { base, id, model, preview } = row;
                const name = row.name.trim();
                const artists = row.artists.trim();
                const negative = (row.negative || '').trim();
                const key = JSON.stringify([base ? 'builtin' : model || '', name]);
                if (!name || !artists || names.has(key)) {
                    error.value = !name ? '请填写风格名称' : !artists ? '请填写画师串' : '同组名称重复，请修改「' + name + '」';
                    focus(row);
                    return;
                }
                names.add(key);
                const changes = {};
                if (!base || name !== base.name) changes.name = name;
                if (!base || artists !== base.artists.trim()) changes.artists = artists;
                if (negative) changes.negative = negative;
                if (utils.isStylePreview(preview)) changes.preview = preview;
                if (!base) presets.push({ id, model, ...changes });
                else if (Object.keys(changes).length) overrides[id] = changes;
                else delete overrides[id];
            }
            emit('save', { presets: utils.normalizeImageStylePresets(presets), overrides, apply });
        };
        return { dialog, query, error, batch, pending, filtered, selected, all, removable,
            add, reset, remove, replaceNegative, upload, save };
    },
    template: `
    <teleport to="body">
      <dialog ref="dialog" aria-label="批量管理生图风格" @cancel.prevent="$emit('close')"
        class="style-manager bg-gray-50 text-gray-800 rounded-2xl shadow-2xl text-sm">
        <header class="p-3 sm:p-4 bg-white border-b border-gray-200">
          <div class="flex items-center justify-between gap-2">
            <h2 class="font-bold text-lg">生图风格 <span class="text-xs text-teal-700">{{ draft.label }}</span></h2>
            <button type="button" class="text-teal-700 font-bold shrink-0" @click="add">＋ 新建风格</button>
          </div>
          <p class="text-xs text-gray-500 mb-2">内置风格跨模型共享。参考图仅供预览，不参与生成。</p>
          <div class="flex items-center gap-3">
            <input type="search" v-model="query" class="min-w-0 flex-1" placeholder="搜索风格名称" aria-label="搜索风格名称">
            <label class="flex items-center gap-2"><input type="checkbox" :checked="!!all" @change="filtered.forEach(row => row.checked = $event.target.checked)">全选 {{ selected.length }}/{{ filtered.length }}</label>
          </div>
          <div v-if="selected.length" class="mt-2 flex flex-wrap items-center gap-2 text-xs">
            <input v-model="batch" class="min-w-0 flex-1" placeholder="负面词，留空清除" aria-label="批量负面提示词">
            <button class="text-teal-700 font-bold" @click="replaceNegative">批量替换</button>
            <button v-if="removable.length" class="text-rose-600" @click="remove">删除自定义 ({{ removable.length }})</button>
          </div>
        </header>
        <div class="overflow-y-auto overscroll-contain min-h-0 p-3 sm:p-4 space-y-3 custom-scrollbar">
          <p v-if="!filtered.length" class="text-center py-6 text-gray-500">没有匹配的风格</p>
          <article v-for="row in filtered" :key="row.key" class="bg-white border rounded-xl p-3"
            :class="row.checked ? 'border-teal-500' : 'border-gray-200'">
            <div class="flex items-center gap-3">
              <input type="checkbox" v-model="row.checked" :aria-label="'选择 ' + row.name">
              <button class="flex flex-1 min-w-0 items-center gap-3 text-left" @click="row.open = !row.open" :aria-expanded="!!row.open">
                <img v-if="row.preview" :src="row.preview" class="rounded-lg w-12 h-14 object-cover" alt="参考图">
                <span v-else class="rounded-lg w-12 h-14 bg-gray-100 text-gray-500 text-xs flex items-center justify-center shrink-0">无图</span>
                <span class="flex-1 min-w-0">
                  <span class="block truncate font-bold">{{ row.name || '新建风格' }}</span>
                  <span class="text-xs text-gray-500">{{ row.base ? '内置' : row.model ? '自定义' : '未分组' }}</span>
                  <span v-if="row.key === draft.active" class="text-xs text-teal-700 ml-2">使用中</span>
                </span>
                <span class="text-teal-700">{{ row.open ? '收起' : '编辑' }}</span>
              </button>
            </div>
            <div v-if="row.open" class="mt-3 grid sm:grid-cols-[144px_minmax(0,1fr)] gap-3">
              <div class="text-center">
                <img v-if="row.preview" :src="row.preview" alt="风格参考图" class="w-full max-h-56 object-contain mb-2 rounded-lg">
                <label class="relative inline-flex items-center justify-center p-2 border border-dashed border-teal-500 rounded-lg text-teal-700 overflow-hidden">
                  {{ row.preview ? '更换参考图' : '＋ 添加参考图' }}
                  <input type="file" class="absolute inset-0 opacity-0 w-full cursor-pointer" accept="image/jpeg,image/png,image/webp" :disabled="!!pending" @change="upload(row, $event.target)">
                </label>
                <button v-if="row.preview" :disabled="!!pending" class="ml-2 text-rose-600 text-xs" @click="row.preview = ''">移除图片</button>
              </div>
              <div class="space-y-2 min-w-0">
                <label class="block">名称<input v-model="row.name" type="text" class="w-full block"></label>
                <label class="block">画师串<textarea rows="4" class="w-full block" v-model="row.artists"></textarea></label>
                <label class="block">负面提示词<textarea rows="2" class="w-full block" v-model="row.negative" placeholder="留空沿用模型默认值"></textarea></label>
                <div class="flex items-center justify-between">
                  <button v-if="row.base" :disabled="!!pending" class="text-gray-500" @click="reset(row)">恢复默认</button>
                  <button class="ml-auto text-teal-700 font-bold" :disabled="!!pending" @click="save(row.key)">保存全部并使用此风格</button>
                </div>
              </div>
            </div>
          </article>
        </div>
        <footer class="p-3 bg-white border-t border-gray-200">
          <p v-if="error" role="alert" class="text-rose-600 mb-2">{{ error }}</p>
          <div class="flex justify-end gap-4">
            <button class="px-3" @click="$emit('close')">取消</button>
            <button class="bg-teal-600 text-white rounded-lg px-5 font-bold" :disabled="!!pending" @click="save()">{{ pending ? '处理图片中…' : '保存全部' }}</button>
          </div>
        </footer>
      </dialog>
    </teleport>`
};
