// 原图只在保存时落盘。设置里只存缩略图和编号，沿用当前账号的媒体权限。
const storeStyleOriginal = async file => {
    const storage = window.RPHubStorage;
    if (storage.isServerStorageEnabled()) {
        const data = await window.RPHubCardUtils.blobToDataUrl(file);
        const result = await window.RPHubServer.archiveImage({ data, source: 'style-reference' });
        if (!result.ok || !result.id) throw new Error(result.error || '未收到原图编号');
        return 'server:' + result.id;
    }
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    await storage.setStoredValue('style_original_' + id, file, { clone: false });
    return 'local:' + id;
};

// 设置卡片和管理弹窗共用大图查看器。
window.RPHubStyleGallery = {
    props: { images: Array, compact: Boolean, index: Number },
    setup(props) {
        const viewer = Vue.ref(null);
        const current = Vue.ref(0);
        const opened = Vue.ref(false);
        const full = Vue.ref('');
        const status = Vue.ref('');
        const active = Vue.computed(() => opened.value ? props.images[current.value] : null);
        Vue.watch(active, async (image, _, cleanup) => {
            full.value = '';
            status.value = '';
            if (!image) return;
            if (!image.file && !image.original) {
                status.value = '旧参考图仅有缩略图，重新上传可查看原图';
                return;
            }
            const controller = new AbortController();
            let url;
            cleanup(() => {
                controller.abort();
                if (url) URL.revokeObjectURL(url);
            });
            status.value = '正在加载原图…';
            try {
                let blob = image.file;
                if (!blob) {
                    const [source, id] = image.original.split(':');
                    if (source === 'server' && window.RPHubStorage.isServerStorageEnabled()) {
                        const response = await fetch(window.RPHubServer.apiBase + '/v1/files/' + id, {
                            credentials: 'same-origin', signal: controller.signal
                        });
                        if (!response.ok) throw new Error();
                        blob = await response.blob();
                    } else if (source === 'local' && !window.RPHubStorage.isServerStorageEnabled()) {
                        blob = await window.RPHubStorage.getStoredValue('style_original_' + id);
                    }
                }
                if (controller.signal.aborted) return;
                if (!(blob instanceof Blob)) throw new Error();
                url = URL.createObjectURL(blob);
                const img = new Image();
                img.src = url;
                await img.decode();
                if (controller.signal.aborted) return;
                full.value = url;
                status.value = '';
            } catch {
                if (!controller.signal.aborted) status.value = '原图加载失败，当前显示缩略图';
            }
        });
        const show = index => {
            current.value = index;
            opened.value = true;
            viewer.value.showModal();
        };
        const step = delta => {
            const count = props.images.length;
            current.value = (current.value + delta + count) % count;
        };
        let start;
        const touchStart = event => { start = event.touches[0]; };
        const touchEnd = event => {
            const end = event.changedTouches[0];
            if (!start) return;
            const dx = end.clientX - start.clientX;
            if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(end.clientY - start.clientY)) step(dx > 0 ? -1 : 1);
            start = null;
        };
        return { viewer, current, show, step, touchStart, touchEnd, opened, active, full, status };
    },
    template: `
      <div class="style-gallery" :class="{ compact, single: index != null }">
        <button v-for="(image, i) in compact || index != null ? [images[index || 0]] : images.slice(0, 4)" :key="i"
          type="button" class="relative" @click="show(index ?? i)" aria-label="放大参考图">
          <img :src="image.preview" alt="风格参考图" draggable="false">
          <span v-if="!compact && i === 3 && images.length > 4" class="absolute bottom-1 right-1 bg-black/60 text-white rounded px-2 text-xs">+{{ images.length - 4 }}</span>
        </button>
      </div>
      <teleport to="body">
        <dialog ref="viewer" class="style-viewer" aria-label="参考图大图" @click.self="viewer.close()" @close="opened = false"
          @keydown.left.prevent="step(-1)" @keydown.right.prevent="step(1)" @touchstart="touchStart" @touchend="touchEnd">
          <img v-if="active" :src="full || active.preview" alt="参考图大图" draggable="false" @click="viewer.close()">
          <p v-if="status" role="status" class="text-xs py-2">{{ status }}</p>
          <div class="flex items-center justify-center gap-3">
            <button type="button" v-if="images.length > 1" @click="step(-1)">上一张</button>
            <span>{{ current + 1 }} / {{ images.length }}</span>
            <button type="button" v-if="images.length > 1" @click="step(1)">下一张</button>
            <button type="button" @click="viewer.close()">关闭</button>
          </div>
        </dialog>
      </teleport>`
};

// 编辑期间只操作副本，保存时合并当前模型可见的风格。
window.RPHubImageStyleManager = {
    components: { StyleGallery: window.RPHubStyleGallery },
    props: { draft: { type: Object, required: true } },
    emits: ['close', 'save'],
    setup({ draft }, { emit }) {
        const { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } = Vue;
        const utils = window.RPHubCardUtils;
        const dialog = ref(null);
        const query = ref('');
        const error = ref('');
        const batch = ref('');
        const pending = ref(0);
        const saving = ref(false);
        const list = ref(null);
        const dropKey = ref('');
        const custom = preset => ({ ...preset, key: utils.imageStylePresetValue(preset.id),
            images: utils.styleImages(preset), current: 0 });
        const visible = preset => !preset.model || preset.model === draft.model;
        const hidden = draft.presets.filter(p => !visible(p));
        const rows = ref([
            ...draft.defaults.map(base => ({
                ...base, ...draft.overrides[base.id], base, key: base.id,
                images: utils.styleImages(draft.overrides[base.id]), current: 0
            })),
            ...draft.presets.filter(visible).map(custom)
        ]);
        const order = draft.order || rows.value.map(row => row.key);
        rows.value.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
        const originalKeys = new Set(rows.value.map(row => row.key));
        const move = (from, to) => {
            if (from === to || to < 0 || to >= rows.value.length || query.value) return;
            const [item] = rows.value.splice(from, 1);
            rows.value.splice(to, 0, item);
        };
        let sortable;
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
            sortable = new Sortable(list.value, {
                handle: '.style-grip', draggable: 'article', animation: 150, forceFallback: true,
                onEnd({ item, oldIndex, newIndex }) {
                    if (oldIndex === newIndex) return;
                    // 先还原 DOM，再由 Vue 按 key 重排。
                    item.remove();
                    list.value.insertBefore(item, list.value.children[oldIndex] || null);
                    move(oldIndex, newIndex);
                }
            });
            focus(rows.value.find(row => row.key === draft.active));
        });
        onBeforeUnmount(() => sortable?.destroy());
        const add = () => {
            if (hidden.length + rows.value.length - draft.defaults.length >= utils.imageStylePresetLimit) {
                error.value = '最多保存 ' + utils.imageStylePresetLimit + ' 个自定义风格';
                return;
            }
            rows.value.unshift(custom({ id: 'style-' + Date.now().toString(36), model: draft.model, name: '', artists: '' }));
            focus(rows.value[0]);
        };
        const reset = row => Object.assign(row, row.base, { negative: '', images: [], current: 0 });
        const remove = () => {
            const targets = new Set(removable.value);
            if (!window.confirm('删除选中的 ' + targets.size + ' 个自定义风格？保存后生效。')) return;
            rows.value = rows.value.filter(row => !targets.has(row));
        };
        const replaceNegative = () => {
            if (!window.confirm((batch.value.trim() ? '替换' : '清空') + '选中 ' + selected.value.length + ' 项的负面提示词？')) return;
            selected.value.forEach(row => { row.negative = batch.value.trim(); });
        };
        const setCover = row => {
            row.images.unshift(...row.images.splice(row.current, 1));
            row.current = 0;
        };
        const removeImage = row => {
            row.images.splice(row.current, 1);
            row.current = Math.max(0, Math.min(row.current, row.images.length - 1));
        };
        const upload = async (row, files, input) => {
            dropKey.value = '';
            if (saving.value) return;
            const batch = Array.from(files);
            if (input) input.value = '';
            if (!batch.length) return;
            row.open = true;
            pending.value++;
            error.value = '';
            let failed = 0;
            for (const file of batch) {
                try {
                    if (file.size > 20 * 1024 * 1024 || !/^image\/(jpeg|png|webp)$/i.test(file.type)) throw new Error();
                    const preview = await window.RPHubUtils.shrinkAvatarBlob(file, { maxWidth: 512, maxHeight: 512, quality: 0.82 });
                    if (!utils.isStylePreview(preview)) throw new Error();
                    const img = new Image();
                    img.src = preview;
                    await img.decode();
                    row.images.push({ preview, file });
                    row.current = row.images.length - 1;
                } catch {
                    failed++;
                }
            }
            if (failed) error.value = failed + ' 张图片无法读取，请选择每张 20 MB 以内的 JPG、PNG 或 WebP 图片';
            pending.value--;
        };
        const save = async apply => {
            if (pending.value || saving.value) return;
            error.value = '';
            const records = [];
            const overrides = { ...draft.overrides };
            const presets = [...hidden];
            const names = new Set();
            for (const row of rows.value) {
                const { base, model } = row;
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
                records.push({ row, changes });
            }
            saving.value = true;
            try {
                for (const { row, changes } of records) {
                    for (const image of row.images) {
                        if (!image.file) continue;
                        image.original = await storeStyleOriginal(image.file);
                        delete image.file;
                    }
                    utils.copyStylePreviews(changes, {
                        previews: row.images.map(image => image.preview),
                        originalIds: row.images.map(image => image.original)
                    });
                }
            } catch (reason) {
                error.value = '原图保存失败，请重试。' + (reason?.message || '');
                return;
            } finally {
                saving.value = false;
            }
            for (const { row: { base, id, model }, changes } of records) {
                if (!base) presets.push({ id, model, ...changes });
                else if (Object.keys(changes).length) overrides[id] = changes;
                else delete overrides[id];
            }
            // V5 隐藏的内置风格保留原位置，切回 V4.5 时仍能找到。
            const keys = rows.value.map(row => row.key);
            order.forEach((key, index) => {
                if (!originalKeys.has(key)) keys.splice(index, 0, key);
            });
            emit('save', { presets: utils.normalizeImageStylePresets(presets), overrides, order: keys, apply });
        };
        return { dialog, query, error, batch, pending, saving, filtered, selected, all, removable,
            list, dropKey, move, add, reset, remove, replaceNegative, upload, setCover, removeImage, save };
    },
    template: `
    <teleport to="body">
      <dialog ref="dialog" aria-label="批量管理生图风格" @cancel.prevent="!saving && $emit('close')" @dragover.prevent @drop.prevent="dropKey = ''"
        class="style-manager bg-gray-50 text-gray-800 rounded-2xl shadow-2xl text-sm">
        <header :inert="saving" class="p-3 sm:p-4 bg-white border-b border-gray-200">
          <div class="flex items-center justify-between gap-2">
            <h2 class="font-bold text-lg">生图风格 <span class="text-xs text-teal-700">{{ draft.label }}</span></h2>
            <button type="button" class="text-teal-700 font-bold shrink-0" @click="add">＋ 新建风格</button>
          </div>
          <p class="text-xs text-gray-500 mb-2">拖动 ⠿ 排序，或将图片拖入风格卡片。内置风格跨模型共享，参考图仅供预览。</p>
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
        <div ref="list" :inert="saving" class="overflow-y-auto overscroll-contain min-h-0 p-3 sm:p-4 space-y-3 custom-scrollbar">
          <p v-if="!filtered.length" class="text-center py-6 text-gray-500">没有匹配的风格</p>
          <article v-for="(row, pos) in filtered" :key="row.key" class="bg-white border rounded-xl p-3"
            @dragover.prevent="dropKey = row.key" @dragleave="!$event.currentTarget.contains($event.relatedTarget) && (dropKey = '')"
            @drop.prevent.stop="upload(row, $event.dataTransfer.files)"
            :class="dropKey === row.key ? 'ring-2 ring-teal-500' : row.checked ? 'border-teal-500' : 'border-gray-200'">
            <div class="flex items-center gap-2">
              <span v-if="!query" class="style-grip cursor-grab touch-none select-none text-xl text-gray-500 py-2 px-1" title="拖动排序">⠿</span>
              <input type="checkbox" v-model="row.checked" :aria-label="'选择 ' + row.name">
              <style-gallery v-if="row.images.length && !row.open" compact :images="row.images"></style-gallery>
              <button class="flex flex-1 min-w-0 items-center gap-2 text-left" @click="row.open = !row.open" :aria-expanded="!!row.open">
                <span v-if="!row.images.length && !row.open" class="rounded-lg w-12 h-14 bg-gray-100 text-gray-500 text-xs flex items-center justify-center shrink-0">无图</span>
                <span class="flex-1 min-w-0">
                  <span class="block truncate font-bold">{{ row.name || '新建风格' }}</span>
                  <span class="text-xs text-gray-500">{{ row.base ? '内置' : row.model ? '自定义' : '未分组' }}</span>
                  <span v-if="row.key === draft.active" class="text-xs text-teal-700 ml-2">使用中</span>
                </span>
                <span class="text-teal-700">{{ row.open ? '收起' : '编辑' }}</span>
              </button>
            </div>
            <div v-if="row.open" class="mt-3 grid sm:grid-cols-[144px_minmax(0,1fr)] gap-3">
              <div class="text-center min-w-0">
                <div v-if="!query" class="flex justify-center gap-3 text-xs text-teal-700">
                  <button :disabled="!pos" class="disabled:opacity-40" @click="move(pos, pos - 1)">↑ 上移</button>
                  <button :disabled="pos === filtered.length - 1" class="disabled:opacity-40" @click="move(pos, pos + 1)">↓ 下移</button>
                </div>
                <template v-if="row.images.length">
                  <style-gallery :images="row.images" :index="row.current"></style-gallery>
                  <div class="flex gap-1 overflow-x-auto py-2">
                    <button v-for="(image, i) in row.images" :key="i" class="shrink-0 border-2 rounded-md overflow-hidden"
                      :class="i === row.current ? 'border-teal-500' : 'border-transparent'" @click="row.current = i" :aria-label="'参考图 ' + (i + 1)">
                      <img :src="image.preview" class="w-10 h-12 object-contain" draggable="false" alt="">
                    </button>
                  </div>
                  <div class="flex justify-center gap-3 text-xs">
                    <button class="text-teal-700" :disabled="!row.current" @click="setCover(row)">{{ row.current ? '设为封面' : '当前封面' }}</button>
                    <button class="text-rose-600" @click="removeImage(row)">移除此图</button>
                  </div>
                </template>
                <label class="relative inline-flex items-center justify-center p-2 border border-dashed border-teal-500 rounded-lg text-teal-700 overflow-hidden">
                  ＋ 添加参考图
                  <input type="file" multiple class="absolute inset-0 opacity-0 w-full cursor-pointer" accept="image/jpeg,image/png,image/webp" :disabled="!!pending" @change="upload(row, $event.target.files, $event.target)">
                </label>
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
            <button class="px-3" :disabled="saving" @click="$emit('close')">取消</button>
            <button class="bg-teal-600 text-white rounded-lg px-5 font-bold" :disabled="!!pending || saving" @click="save()">{{ saving ? '保存原图中…' : pending ? '处理图片中…' : '保存全部' }}</button>
          </div>
        </footer>
      </dialog>
    </teleport>`
};
