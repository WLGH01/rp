import '../../image-style-manager.js';

export default `
<div class="media-settings settings-collapse__content">
    <div class="studio-preset">
        <label class="text-xs font-bold text-teal-800 uppercase tracking-wider flex items-center gap-1.5">
            <svg class="w-4 h-4 text-teal-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
            生图预设配置
        </label>
        <div class="flex-1 min-w-0">
            <custom-select :model-value="activeImageEndpointId" @update:model-value="selectImageEndpoint" :options="savedImageEndpointOptions"
                    button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100 bg-white shadow-sm"
                    menu-class="text-sm">
            </custom-select>
        </div>
        <div class="flex items-center gap-2">
            <button type="button" @click="saveCurrentImageEndpoint"
                    class="px-2.5 py-1 text-xs font-bold text-teal-700 bg-white hover:bg-teal-50 border border-teal-200 rounded-lg active:scale-95 transition-all flex items-center gap-1 shadow-sm"
                    title="将当前接口、方式、鉴权与出图参数保存为快捷预设">
                <svg class="w-3.5 h-3.5 text-teal-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4"></path></svg>
                <span>保存<span class="desktop-word">当前配置</span></span>
            </button>
            <button v-if="activeImageEndpointId" type="button" @click="deleteActiveImageEndpoint"
                    class="px-2.5 py-1 text-xs font-bold text-rose-600 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all flex items-center gap-1 shadow-sm"
                    title="删除当前选中的预设配置">
                <svg class="w-3.5 h-3.5 text-rose-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>
                <span>删除<span class="desktop-word">此预设</span></span>
            </button>
        </div>
    </div>
    <div class="studio-body">
        <div class="studio-source" :class="{ 'phone-folded': !phoneFields.image }">
            <button type="button" class="phone-service" :aria-expanded="phoneFields.image"
                @click="phoneFields.image = !phoneFields.image">
                <span>生图服务</span>
                <strong>{{ imageProviderOptions.find(item => item.value === settings.imageProvider)?.label }}</strong>
                <span>{{ phoneFields.image ? '收起' : '配置' }}</span>
            </button>
            <h4 class="studio-title"><i>01</i>生图服务</h4>
            <!-- Image Provider -->
            <div class="generation-setting-card">
                <label
                        class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">生图方式</label>
                <custom-select v-model="settings.imageProvider" :options="imageProviderOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                        menu-class="text-sm">
                </custom-select>
            </div>
            <!-- Image API Base URL -->
            <div v-if="isLangbaiProvider" class="generation-setting-card">
                <label for="langbai-token" class="block text-xs font-bold text-gray-500 mb-2">LangbaiAPI 密钥</label>
                <input id="langbai-token" v-model.trim="settings.langbaiToken" type="password" autocomplete="off"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm"
                    placeholder="lb_nai_ 开头的密钥">
                <p class="mt-2 text-xs text-gray-500">使用 NovelAI 原生接口，按 Langbai 站内点数计费。
                    <a :href="langbaiBaseUrl + '/docs'" target="_blank" rel="noopener noreferrer" class="text-teal-600 underline">接口文档</a>
                </p>
                <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 pt-3">
                    <span class="text-xs text-gray-600">钱包余额
                        <strong aria-live="polite" :class="langbaiWallet.error ? 'text-rose-600' : 'text-teal-700'">{{ langbaiWalletLabel }}</strong>
                    </span>
                    <button type="button" @click="queryLangbai()" :disabled="langbaiWallet.loading"
                        class="rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-bold text-teal-700 disabled:opacity-50">查询余额</button>
                </div>
            </div>
            <div v-else class="generation-setting-card">
                <label
                        class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">生图接口地址</label>
                <input v-model="settings.imageGenBaseUrl" type="text"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm"
                    :placeholder="isComfyProvider ? 'http://127.0.0.1:8188' : (isSdProvider ? 'http://127.0.0.1:7860' : (isNaiOfficialProvider ? '留空 = https://image.novelai.net' : 'https://你的生图服务地址'))">
                <p v-if="!isNaiOfficialProvider && !settings.imageGenBaseUrl" class="mt-2 text-xs text-gray-500">填入服务地址后才能自动生图。</p>
                <p v-if="isComfyProvider" class="mt-2 text-xs text-amber-600 leading-relaxed">
                    向 ComfyUI 提交工作流时，浏览器直连需要跨域许可：给 ComfyUI 加 <code class="px-1 rounded bg-amber-50">--enable-cors-header</code> 启动参数，或在本站 nginx 里做一层反代后填本站地址。
                </p>
            </div>

            <!-- Image Key -->
            <div v-if="!isComfyProvider && !isLangbaiProvider"
                    class="generation-setting-card">
                <label
                        class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                    {{ isSdProvider ? 'API 鉴权（可选）' : (isComfyProvider ? '鉴权（可选，暂不支持）' : (isNaiOfficialProvider ? '通用密钥（备用）' : '自动生图密钥')) }}</label>
                <input v-model="settings.imageGenKey" type="password"
                    :disabled="isComfyProvider"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm disabled:bg-gray-50 disabled:text-gray-400"
                    :placeholder="isSdProvider ? 'user:password（服务端启用 --api-auth 时填）' : (isComfyProvider ? 'ComfyUI 默认无需鉴权' : (isNaiOfficialProvider ? 'pst 开头的 token（novelai.net 账户设置里获取）' : '你的生图服务密钥'))">
            </div>
            <div v-if="isNaiOfficialProvider && !isLangbaiProvider" class="media-panel">
                <!-- 官方密钥与地址：与「Nai2API (RP HUB 网关)」的密钥彻底分离，
                两套方式各自保存，互不覆盖。 -->
                <div class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">官方 Access Token（独立保存）</label>
                    <input v-model="settings.naiOfficialToken" type="password"
                        class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm"
                        placeholder="pst 开头的 token（novelai.net → 账户设置 → Persistent Token）">
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        留空时使用通用密钥。

                    </p>
                </div>
                <details class="studio-fold">
                    <summary><strong>账户额度</strong><span>查询订阅和充能</span></summary>
                    <div class="media-panel">
                        <div class="generation-setting-card">
                            <div class="flex items-center justify-between gap-2 mb-2">
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">账户额度</label>
                                <button type="button" @click="fetchNaiOfficialAccount(true)"
                                        :disabled="naiOfficialAccount.loading"
                                        class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-md active:scale-95 transition-all shrink-0 disabled:opacity-60">
                                    {{ naiOfficialAccount.loading ? '查询中…' : '查询' }}
                                </button>
                            </div>
                            <p v-if="naiOfficialAccount.error" class="text-xs text-rose-600 leading-relaxed">
                                {{ naiOfficialAccount.error }}
                            </p>
                            <p v-else-if="naiOfficialAccount.loaded" class="text-xs text-gray-600 leading-relaxed">
                                <span class="font-bold text-teal-700">{{ naiOfficialAccount.data?.tierLabel }}</span>
                                <span v-if="naiOfficialAccount.data?.trialImagesLeft !== null"> · 试用剩余 <span class="font-bold">{{ naiOfficialAccount.data?.trialImagesLeft }}</span> 张</span>
                                <span v-if="naiOfficialAccount.data?.trainingStepsLeft > 0"> · 训练步数 {{ naiOfficialAccount.data?.trainingStepsLeft }}</span>
                                <span v-if="naiOfficialAccount.data?.active === false" class="text-amber-600"> · 订阅未生效</span>
                            </p>
                            <p v-else class="text-xs text-gray-400 leading-relaxed">
                                点「查询」获取订阅等级与剩余额度。
                            </p>

                            <!-- V5 充能条（Opus 生成额度）：官方 /user/subscription 的 usage 字段。
                            只在「Opus 且订阅生效」时才有数据；其余账号整块不显示，不摆空条。 -->
                            <div v-if="naiOfficialUsage" class="mt-3 pt-3 border-t border-gray-100">
                                <div class="flex items-center justify-between gap-3 mb-2">
                                    <span class="text-xs font-bold text-gray-500 uppercase tracking-wider">V5 充能（Opus 生成额度）</span>
                                    <span class="text-xs font-bold tabular-nums whitespace-nowrap"
                                            :class="naiOfficialUsageLow ? 'text-amber-600' : 'text-teal-700'">
                                        {{ naiOfficialUsagePercentLabel }}<span v-if="naiOfficialUsageImagesLeft !== null" class="font-normal text-gray-400"> · 约 {{ naiOfficialUsageImagesLeft }} 张</span>
                                    </span>
                                </div>
                                <div class="h-3 rounded-full bg-gray-200 overflow-hidden">
                                    <div class="h-full rounded-full transition-all duration-300"
                                            :class="naiOfficialUsageLow ? 'bg-amber-400' : 'bg-primary-500'"
                                            :style="{ width: Math.min(100, Math.max(0, naiOfficialUsageBarPercent)) + '%' }"></div>
                                </div>
                                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                                    <span v-if="naiOfficialUsage.isNegative" class="text-amber-600 font-bold">已用尽：继续出图会消耗 Anlas，回充后自动恢复免费。</span>
                                    <span v-else-if="naiOfficialUsageRefillRate > 0">回充速度约 <span class="font-bold text-gray-500">{{ naiOfficialUsageRefillRate }}% / 天</span>（约 {{ naiOfficialUsageRefillImages }} 张 / 天）。</span>
                                    <span v-else>回充已暂停（已满 100%）。</span>
                                    <!-- 「会不会被消耗」只在没满/没尽时才值得说一句，否则是废话。 -->
                                    <span v-if="!naiOfficialUsage.isNegative && naiOfficialUsageApplies"> 当前选的正是 V5，这条充能会被消耗。</span>
                                    <span v-else-if="!naiOfficialUsage.isNegative"> 这条充能只被 V5 消耗；当前模型（V4.5 及更早）仍是「≤ {{ naiOfficialFreeSteps }} 步且 ≤ 1.00MP 免费」。</span>
                                </p>
                                <!-- 充能跟当前参数的关系：用尽 + 选了 V5 才是真会花钱的那种情况。 -->
                                <p v-if="naiOfficialUsageHint" class="mt-2 text-xs text-amber-600 leading-relaxed">{{ naiOfficialUsageHint }}</p>
                            </div>

                            <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                                说明：NovelAI <span class="font-bold">官方公开 API 不返回 Anlas 余额</span>（官方接口文档与官方库中都没有该字段），
                                因此这里展示官方可查询到的项：订阅等级、免费试用剩余张数、模块训练步数，
                                以及 Opus 账号的 <span class="font-bold">V5 充能（Opus 生成额度）</span>。
                                Anlas 请到 novelai.net 账户页查看。
                            </p>
                        </div>
                    </div>
                </details>
            </div>
            <!-- Image Model (NovelAI RP Hub gateway only) -->
            <div v-if="isNaiProvider" class="generation-setting-card">
                <label
                        class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">生图版本</label>
                <custom-select v-model="settings.imageModel" :options="imageModelOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                        menu-class="text-sm">
                </custom-select>
            </div>

            <!-- NovelAI 官方 API 专用 -->
            <div v-if="isNaiOfficialProvider" class="generation-setting-card">
                <label
                        class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{{ isLangbaiProvider ? 'LangbaiAPI 模型' : '官方模型' }}</label>
                <custom-select v-model="nativeNaiModel" :options="naiOfficialModelOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                        menu-class="text-sm">
                </custom-select>
                <div v-if="isLangbaiProvider" class="mt-3 text-xs leading-relaxed">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <span class="text-gray-600" aria-live="polite">
                            {{ langbaiQuote.points === null ? '小图参考价' : '当前报价' }}
                            <strong class="text-teal-700">{{ langbaiPrice }} 点/张</strong>
                            · {{ settings.imageGenCount }} 张约 {{ langbaiPrice * settings.imageGenCount }} 点
                        </span>
                        <button type="button" @click="queryLangbai(true)" :disabled="langbaiQuote.loading"
                            class="rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 font-bold text-teal-700 disabled:opacity-50">
                            {{ langbaiQuote.loading ? '询价中…' : '实时询价' }}
                        </button>
                    </div>
                    <p v-if="langbaiQuote.error" class="mt-1 text-rose-600">{{ langbaiQuote.error }}</p>
                    <p class="mt-1 text-gray-500">下拉列表为小图参考价。询价不扣点，最终以 Langbai 结算为准。</p>
                </div>
                <p v-if="isNaiMedium" class="mt-2 text-xs text-teal-700 leading-relaxed">
                    固定 14 步和 Euler Ancestral 采样器。不支持自定义负面词、切换 UC 预设或调整 CFG Rescale。切换模型后会恢复原设置。
                </p>
                <p v-else class="mt-2 text-xs text-gray-400 leading-relaxed">
                    不同模型的采样和质量选项可在高级参数中调整。
                </p>
            </div>

            <!-- SD Model (SD only) -->
            <div v-if="isSdProvider" class="generation-setting-card">
                <div class="flex items-center justify-between gap-2 mb-2">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">SD 底模</label>
                    <button type="button" @click="refreshSdCapabilities(true)"
                            class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-md active:scale-95 transition-all shrink-0 flex items-center gap-1">
                        <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
                        拉取
                    </button>
                </div>
                <custom-select v-model="settings.sdModel" :options="sdModelOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                        menu-class="text-sm">
                </custom-select>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    {{ sdCapabilities.loaded ? ('已加载 ' + sdCapabilities.models.length + ' 个可用底模') : (sdCapabilities.error || '点击右上角「拉取」获取本地已安装模型') }}
                </p>
            </div>
        </div>
        <div class="studio-main">
            <h4 class="studio-title"><i>02</i>画面设置</h4>
            <!-- Image Style -->
            <div
                    class="generation-setting-card md:col-span-2">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <label
                            class="block text-xs font-bold text-gray-500 uppercase tracking-wider">生图风格 · {{ styleModelLabel }}</label>
                    <div class="flex items-center gap-2">
                        <button type="button" @click="openStyleManager" class="rounded-lg bg-teal-600 text-white text-xs font-bold px-3 py-2 hover:bg-teal-700">批量管理</button>
                        <button v-if="isCustomImageStyle" type="button" @click="saveImageStylePreset"
                                class="px-2.5 py-1 text-xs font-bold text-teal-700 bg-white hover:bg-teal-50 border border-teal-200 rounded-lg active:scale-95 transition-all flex items-center gap-1 shadow-sm"
                                title="为当前模型保存画师串和负面提示词">
                            <svg class="w-3.5 h-3.5 text-teal-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4"></path></svg>
                            保存预设
                        </button>
                        <button v-if="activeImageStylePreset" type="button" @click="deleteImageStylePreset"
                                class="px-2.5 py-1 text-xs font-bold text-rose-600 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all flex items-center gap-1 shadow-sm"
                                title="删除当前选中的自定义风格预设（内置风格不可删除）">
                            <svg class="w-3.5 h-3.5 text-rose-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>
                            删除预设
                        </button>
                    </div>
                </div>
                <label v-if="isComfyProvider" class="flex items-center gap-2 text-xs text-gray-500 mb-2">风格所属模型
                    <select v-model="settings.comfyStyleModel" class="rounded-lg border border-gray-200 px-2 py-1 bg-white">
                        <option value="">自动识别底模</option>
                        <option v-for="arch in sdUiPresetFallbackOptions" :key="arch.value" :value="arch.value">{{ arch.label }}</option>
                    </select>
                </label>
                <custom-select :model-value="settings.imageStyle" @update:model-value="selectImageStyle" :options="availableImageStyleOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                        menu-class="text-sm">
                </custom-select>
                <image-style-manager v-if="styleManager" :draft="styleManager" @close="styleManager = null" @save="saveStyleManager"></image-style-manager>
                <div v-if="activeStylePreviews.length" class="style-preview-grid mt-3 min-w-0">
                    <style-gallery :images="activeStylePreviews"></style-gallery>
                </div>
                <textarea v-if="isCustomImageStyle"
                        v-model="settings.customImageArtists" rows="3"
                        class="mt-3 w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm resize-y custom-scrollbar"
                        placeholder="输入自定义画师串"></textarea>
                <p v-if="isCustomImageStyle" class="mt-2 text-xs text-gray-500 leading-relaxed">
                    保存时会把画师串和当前负面词一起存入 {{ styleModelLabel }}，例如「可爱风格(自定义)」。同组同名会覆盖，只有自己保存的预设能删除。
                    <span v-if="activeImageStylePreset && !activeImageStylePreset.model">旧预设未分组，保存后会在当前模型下创建副本。</span>
                </p>
                <template v-if="!isNaiMedium">
                    <label class="block mt-3 text-xs font-bold text-gray-500">负面提示词{{ isNaiOfficialProvider ? '（附加到 UC 预设）' : '' }}
                        <textarea v-model="styleNegative" rows="3"
                            class="mt-2 w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm font-normal focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none resize-y"
                            placeholder="留空使用当前模型的默认负面提示词"></textarea>
                    </label>
                    <details class="mt-2 text-xs text-gray-500">
                        <summary class="cursor-pointer text-teal-700">编辑 {{ styleModelLabel }} 的默认负面提示词</summary>
                        <textarea v-model="modelNegative" rows="4" aria-label="默认负面提示词"
                            class="mt-2 w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm resize-y"
                            :placeholder="builtinNegative || '留空沿用工作流中的负面提示词'"></textarea>
                        <button type="button" class="mr-2 text-teal-700 underline" @click="modelNegative = null">恢复默认</button>
                        修改默认值不会改写已保存的风格。清空上方负面提示词即可使用新默认值。
                    </details>
                </template>
            </div>
            <!-- Image Size：官方方式用「分辨率」档位（带免费/扣费标记与 64 对齐），
            这里再摆一个语义比例会与之冲突，故官方方式下隐藏。 -->
            <fieldset v-if="!isNaiOfficialProvider">
                <legend class="studio-label mb-2">生图比例</legend>
                <custom-select v-model="settings.imageSize" :options="imageSizeOptions"></custom-select>
            </fieldset>
            <div v-if="isSdProvider">
                <!-- SD 分辨率：可切到自定义宽高，按比例出图 -->
                <div class="generation-setting-card">
                    <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                            自定义分辨率（宽 × 高）
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.sdCustomSizeEnabled" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                    <div v-if="settings.sdCustomSizeEnabled" class="mt-3 space-y-3">
                        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">比例预设</label>
                                <custom-select v-model="sdSizePresetModel" :options="sdSizePresetOptions"
                                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                        menu-class="text-sm">
                                </custom-select>
                            </div>
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">宽度（像素）</label>
                                <input v-model.number="settings.sdCustomWidth" type="number"
                                    :min="sdSizeLimits.min" :max="sdSizeLimits.max" :step="sdSizeLimits.step"
                                    @input="markSdSizeCustom"
                                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                            </div>
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">高度（像素）</label>
                                <input v-model.number="settings.sdCustomHeight" type="number"
                                    :min="sdSizeLimits.min" :max="sdSizeLimits.max" :step="sdSizeLimits.step"
                                    @input="markSdSizeCustom"
                                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                            </div>
                        </div>
                        <p class="text-xs text-gray-500 leading-relaxed">
                            实际出图：<span class="font-bold text-teal-700">{{ sdEffectiveSizeLabel }}</span>
                            <span v-if="sdSizeOverBudget" class="text-amber-600"> · 像素量偏大，8G 显存容易 OOM</span>
                        </p>
                        <p class="text-xs text-gray-400 leading-relaxed">
                            宽高会自动对齐到 8 的倍数（sdapi 要求），范围 {{ sdSizeLimits.min }}–{{ sdSizeLimits.max }}。已生成过的图片仍按生成时的尺寸回显，需要新尺寸请点图片右上角 ↻ 重新生成。
                        </p>
                    </div>
                </div>
            </div>
            <div v-if="isNaiOfficialProvider" class="media-panel">
                <div class="flex items-center justify-between gap-3">
                    <h5 class="text-xs font-bold text-gray-500 uppercase tracking-wider">{{ isLangbaiProvider ? 'LangbaiAPI 参数' : 'NovelAI 官方参数' }}</h5>
                    <span v-if="isLangbaiProvider" class="text-xs text-teal-700">按站内点数计费</span>
                    <span v-else-if="naiOfficialIsFree" class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 border border-teal-200 rounded-md">
                        Opus 免费额度内
                    </span>
                    <span v-else class="px-2 py-0.5 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-md">
                        会消耗 Anlas
                    </span>
                </div>
                <!-- 分辨率档位：默认档位都在 1MP 免费线内 -->
                <div class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">分辨率</label>
                    <custom-select v-model="nativeResolution" :options="naiOfficialResolutionOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                            menu-class="text-sm">
                    </custom-select>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        实际出图：<span class="font-bold text-teal-700">{{ naiOfficialSizeLabel }}</span>。
                        <span v-if="isLangbaiProvider">小图总像素上限为 1,048,576，超出时按比例缩小并对齐到 64 像素。</span>
                        <span v-else>标「扣 Anlas」的档位超过 1MP 免费线，非 Opus 或超线都会按 Anlas 计费。</span>
                    </p>
                </div>

                <!-- 自定义分辨率 -->
                <div class="generation-setting-card">
                    <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                            自定义分辨率（宽 × 高）
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="nativeCustomSizeEnabled" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                    <div v-if="nativeCustomSizeEnabled" class="mt-3 space-y-3">
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">宽度（像素）</label>
                                <input v-model.number="nativeCustomWidth" @change="isLangbaiProvider && normalizeLangbaiSettings()" type="number"
                                    :min="naiOfficialSizeLimits.min" :max="naiOfficialSizeLimits.max" :step="naiOfficialSizeLimits.step"
                                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                            </div>
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">高度（像素）</label>
                                <input v-model.number="nativeCustomHeight" @change="isLangbaiProvider && normalizeLangbaiSettings()" type="number"
                                    :min="naiOfficialSizeLimits.min" :max="naiOfficialSizeLimits.max" :step="naiOfficialSizeLimits.step"
                                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                            </div>
                        </div>
                        <p class="text-xs text-gray-500 leading-relaxed">
                            实际出图：<span class="font-bold text-teal-700">{{ naiOfficialSizeLabel }}</span>
                        </p>
                        <p v-if="!isLangbaiProvider && naiOfficialFreeHint" class="text-xs text-amber-600 leading-relaxed">{{ naiOfficialFreeHint }}</p>
                        <p class="text-xs text-gray-400 leading-relaxed">
                            宽高自动对齐到 64 的倍数，范围 {{ naiOfficialSizeLimits.min }}–{{ naiOfficialSizeLimits.max }}。
                        </p>
                    </div>
                </div>
            </div>
            <!-- Image Count -->
            <div
                    class="generation-setting-card">
                <label
                        class="studio-label">期望生图数量 <span>每次回复 · {{ settings.imageGenCount }} 张</span></label>
                <div class="studio-count" role="radiogroup" aria-label="期望生图数量">
                    <label v-for="count in imageGenCountOptions" :key="count.value">
                        <input type="radio" v-model="settings.imageGenCount" :value="count.value" class="sr-only">
                        <span>{{ count.value }}</span>
                    </label>
                </div>
                <p class="mt-2 text-xs text-gray-500 leading-relaxed">
                    设置每一次 AI 回复要插入几张插图，可选 1–8 张，不随「生图预设配置」的切换而改变。世界书按所选张数提示 AI，实际张数取决于回复中的生图标签。失败可点 ↻ 重出。
                </p>
            </div>
        </div>
    </div>
    <div v-if="isComfyProvider" class="studio-workflow">
        <!-- 工作流库：保存多份 JSON，按名字切换 -->
        <div class="generation-setting-card">
            <div class="flex items-center justify-between gap-2 mb-2">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">工作流库</label>
                <span class="text-xs text-gray-400">{{ comfyLibrary.length }} / 50</span>
            </div>
            <div class="flex items-center gap-2">
                <div class="flex-1 min-w-0">
                    <custom-select v-model="comfyLibrarySelection" :options="comfyLibraryOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100 bg-white shadow-sm w-full"
                            menu-class="text-sm">
                    </custom-select>
                </div>
                <button type="button" @click="saveComfyWorkflowToLibrary"
                        class="px-2.5 py-1 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg active:scale-95 transition-all shrink-0">
                    {{ comfyLibrarySelection ? '更新' : '保存到库' }}
                </button>
                <button v-if="comfyLibrarySelection" type="button" @click="deleteComfyWorkflowFromLibrary"
                        class="px-2.5 py-1 text-xs font-bold text-rose-600 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shrink-0">
                    删除
                </button>
            </div>
            <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                可保存多份 API 工作流随时切换（文生图/图生图/视频各存一份）。选择后会把该工作流的 JSON 与参数绑定一并载入；手动改过 JSON 即脱离库，此时「保存到库」会新建而不是覆盖。
            </p>
        </div>
    </div>
    <details class="studio-fold">
        <summary><strong>提示词与世界书</strong><span>画面细节、标签和附加提示词</span></summary>
        <div class="media-panel">
            <div class="media-grid">
                <!-- Image Worldbook Version -->
                <div class="generation-setting-card">
                    <div class="flex items-center justify-between gap-2 mb-2">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">生图世界书版本</label>
                        <span class="text-[11px] font-medium text-teal-700 bg-teal-50 border border-teal-100 px-2 py-0.5 rounded-full">
                            当前匹配：{{ activeImageWorldbookRuleLabel }}
                        </span>
                    </div>
                    <custom-select v-model="settings.imageWorldbookVersion" :options="imageWorldbookVersionOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                            menu-class="text-sm">
                    </custom-select>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        三版均按模型设置每张图的标签上限，不设下限。<span class="font-bold text-teal-700">修改版 Plus</span>还会逐张核对人物、姿势、物品归属和场景。切换后对新生成的提示词生效。
                    </p>
                    <p class="mt-2 text-xs text-teal-700">
                        正向上限 {{ imageTagBudget.limit }} 个 tag，画师串和固定前缀已用 {{ imageTagBudget.used }} 个，画面剩余 <strong>{{ imageTagBudget.remaining }}</strong> 个。
                        <template v-if="isComfyProvider && !imageTagBudget.negative">负面沿用工作流，未计数。</template>
                        <template v-else-if="isNaiMedium">Medium 仅使用正向提示词。</template>
                        <template v-else>负面 {{ imageTagBudget.negative }} 个，单独计算。</template>
                        按逗号分隔计数，实际 token 长度由模型决定。
                        <strong v-if="!imageTagBudget.remaining" class="block text-amber-700">正向预算已用完，请精简画师串或固定前缀，恢复自动插图。</strong>
                    </p>
                </div>

                <!-- Image Tag Lexicon Worldbook Toggle -->
                <div class="generation-setting-card md:col-span-2">
                    <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                        <span class="text-sm font-medium text-gray-700 group-hover:text-gray-900 transition-colors">
                            生图 Tag 词典世界书（《生图Tag词典》）
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.imageTagLexiconEnabled" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        开启后，启用「自动生图」时会同步注入《生图Tag词典》世界书（并随当前模型自动切换 NovelAI / SDXL / Anima 词典）；关闭后不再注入该词典世界书，可节省上下文 Token 或改用自定义词典。
                    </p>
                </div>

                <!-- 附加正面提示词：四条生图链路共用（第 82 条） -->
                <div class="generation-setting-card md:col-span-2">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">附加正面提示词（可选 · 四种生图方式共用）</label>
                    <textarea v-model="settings.sdPromptPrefix" rows="2"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm resize-y custom-scrollbar"
                            placeholder="追加在画师串之后、角色标签之前（如：year 2025, realistic, 4k）"></textarea>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        画师串和附加前缀计入每张图的正向上限。<template v-if="isSdProvider">已配置的 LoRA 标签也计入。</template><template v-if="isComfyProvider">ComfyUI 额外正向词也计入。</template>
                    </p>
                </div>
            </div>
        </div>
    </details>
    <details class="studio-fold">
        <summary><strong>高级参数</strong><span>{{ isComfyProvider ? '工作流、节点绑定和参数覆盖' : (isSdProvider ? 'Forge、采样和 LoRA' : '采样步数和引导强度') }}</span></summary>
        <div class="media-panel">
            <div v-if="isNaiProvider" class="media-grid">
                <!-- Nai2API (RP HUB 网关) 出图参数：这些值是直接写进生图 URL 的，
                以前硬编码在正则里（steps=40 + 一条旧负面词），界面上看不到也改不了。 -->
                <div v-if="isNaiProvider" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">迭代步数</label>
                    <input v-model.number="settings.naiGatewaySteps" type="number" min="1" max="50"
                        class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        网关默认 28；超过 28 步会进入更高扣费档位。
                    </p>
                </div>
                <div v-if="isNaiProvider" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">提示词引导强度</label>
                    <input v-model.number="settings.naiGatewayScale" type="number" min="1" max="20" step="0.5"
                        class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                </div>
                <div v-if="isNaiProvider" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">引导重缩放（CFG Rescale）</label>
                    <input v-model.number="settings.naiGatewayCfg" type="number" min="0" max="1" step="0.05"
                        class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                </div>
                <div v-if="isNaiProvider" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">采样器</label>
                    <custom-select v-model="settings.naiGatewaySampler" :options="naiGatewaySamplerOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
                <div v-if="isNaiProvider" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">噪声计划</label>
                    <custom-select v-model="settings.naiGatewayNoiseSchedule" :options="naiGatewayNoiseScheduleOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
            </div>
            <!-- Stable Diffusion 专用参数 -->
            <div v-if="isSdProvider" class="media-panel">
                <div class="flex items-center justify-between gap-3">
                    <h5 class="text-xs font-bold text-gray-500 uppercase tracking-wider">Stable Diffusion 参数</h5>
                    <span class="text-xs text-gray-400" v-if="settings.sdCustomSizeEnabled">使用自定义分辨率</span>
                    <span class="text-xs text-gray-400" v-else>沿用常用设置中的生图比例</span>
                </div>
                <div class="media-grid">
                    <!-- Forge UI Preset（架构档位）：SDXL ↔ Anima 就是在这里切。
                    只在服务端确实是 Forge 时显示（A1111 没有这套机制）。 -->
                    <div v-if="isSdProvider && (sdCapabilities.isForge || sdCapabilities.uiPresets.length)" class="generation-setting-card md:col-span-2">
                        <div class="flex items-center justify-between gap-2 mb-2">
                            <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">UI Preset（架构档位）</label>
                            <button type="button" @click="refreshSdCapabilities(true)"
                                    class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-md active:scale-95 transition-all shrink-0 flex items-center gap-1">
                                <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
                                拉取
                            </button>
                        </div>
                        <div class="flex flex-wrap items-end gap-2">
                            <div class="flex-1 min-w-[200px]">
                                <custom-select v-model="sdUiPresetModel" :options="sdUiPresetOptions"
                                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                        menu-class="text-sm">
                                </custom-select>
                            </div>
                            <button type="button" @click="applySdPresetFromServer"
                                    :disabled="!settings.sdUiPreset"
                                    class="px-2.5 py-1.5 text-xs font-bold text-teal-700 bg-white hover:bg-teal-50 border border-teal-200 rounded-lg active:scale-95 transition-all shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                                    title="把 Forge 为这个档位保存的底模与 VAE/Text Encoder 一键填进来">
                                套用服务端配置
                            </button>
                        </div>
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            Forge 的架构档位。切到 <span class="font-bold text-teal-700">Anima</span> / Qwen-Image 这类架构时，
                            <span class="font-bold">光换底模跑不起来</span>——它们还需要挂 VAE 与 Text Encoder（下面两项）。
                            最省事的做法：选好档位后点<span class="font-bold text-teal-700">「套用服务端配置」</span>，
                            直接沿用你在 Forge 界面里为该档位存好的那一套。
                        </p>
                        <p class="mt-1 text-xs text-gray-400 leading-relaxed">
                            选「不切换」则完全不干预服务端的当前档位。
                            <span v-if="!sdCapabilities.uiPresets.length" class="text-amber-600">尚未拉到服务端档位清单，当前显示的是内置兜底清单，请点「拉取」。</span>
                        </p>
                    </div>

                    <!-- SD VAE (SD only)：默认不使用，需要外挂 VAE 的模型再选 -->
                    <div v-if="isSdProvider" class="generation-setting-card">
                        <div class="flex items-center justify-between gap-2 mb-2">
                            <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">VAE（可选）</label>
                            <button type="button" @click="refreshSdCapabilities(true)"
                                    class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-md active:scale-95 transition-all shrink-0 flex items-center gap-1">
                                <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
                                拉取
                            </button>
                        </div>
                        <custom-select v-model="settings.sdVae" :options="sdVaeOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            默认「不使用」，即不向服务端下发 VAE，模型自带的 VAE 照常生效。需要外挂 VAE 的底模（如部分 SD1.5/SDXL 模型）再在这里选一个，仅对本次生成生效并随预设一起保存。
                            <span v-if="sdCapabilities.loaded && !sdCapabilities.vaes.length" class="text-amber-600">服务端未返回任何 VAE，请确认 Forge 的 models/VAE 目录。</span>
                        </p>
                    </div>

                    <!-- Forge Text Encoder（多选）：Anima / Qwen-Image 这类架构必需。
                    以前这个列表被代码主动剔除（当成 VAE 的噪声），界面上根本选不到。 -->
                    <div v-if="isSdProvider && (sdCapabilities.isForge || sdCapabilities.textEncoders.length)" class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Text Encoder（多选 · Forge）</label>
                        <div v-if="!sdTextEncoderOptions.length" class="text-xs text-gray-400 leading-relaxed">
                            服务端未返回任何 Text Encoder（Forge 的 models/text_encoder 目录为空）。
                        </div>
                        <div v-else class="flex flex-wrap gap-2">
                            <button v-for="option in sdTextEncoderOptions" :key="option.value"
                                    type="button"
                                    @click="toggleSdTextEncoder(option.value)"
                                    :title="option.value"
                                    :class="['px-2.5 py-1 text-xs rounded-lg border transition-all active:scale-95',
                                    isSdTextEncoderSelected(option.value)
                                    ? 'bg-teal-600 border-teal-600 text-white font-bold shadow-sm'
                                    : 'bg-white border-gray-200 text-gray-600 hover:border-teal-300 hover:text-teal-700']">
                                {{ option.label }}
                            </button>
                        </div>
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            Anima / Qwen-Image 这类架构<span class="font-bold text-teal-700">必须</span>挂上 Text Encoder（如
                            <code class="px-1 rounded bg-gray-50">qwen_3_06b_base.safetensors</code>），否则加载会直接失败。
                            可多选。选了 Text Encoder 后，VAE 会与它一起按「附加模块」整份下发（Forge 的 sd_vae 装不下 Text Encoder）。
                        </p>
                    </div>

                    <!-- Forge Shift / Distilled CFG Scale：同一个滑杆，语义随架构变。
                    该架构在 Forge 里不显示这个滑杆时（sd / qwen）整块隐藏。 -->
                    <div v-if="isSdProvider && sdPresetExtraInfo" class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                            {{ sdPresetExtraInfo.label }}
                        </label>
                        <input v-model="settings.sdPresetExtra" type="number"
                            :min="sdPresetExtraInfo.min" :max="sdPresetExtraInfo.max" :step="sdPresetExtraInfo.step"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            留空 = 不干预（沿用服务端设置）。切换档位时会自动带成该架构的 Forge 默认值
                            （当前 <span class="font-bold text-teal-700">{{ sdPresetExtraInfo.default }}</span>），之后可自由改。
                            在 Forge 里它与「{{ sdPresetExtraInfo.label }}」是同一个滑杆，下发的是
                            <code class="px-1 rounded bg-gray-50">distilled_cfg_scale</code>。
                        </p>
                    </div>
                </div>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">采样步数</label>
                        <input v-model.number="settings.sdSteps" type="number" min="1" max="150"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">CFG Scale</label>
                        <input v-model.number="settings.sdCfgScale" type="number" min="1" max="30" step="0.5"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">采样器</label>
                        <custom-select v-model="settings.sdSampler" :options="sdSamplerOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">调度器</label>
                        <custom-select v-model="settings.sdScheduler" :options="sdSchedulerOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>

                    <div class="generation-setting-card md:col-span-2">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">LoRA（名称:权重，逗号分隔）</label>
                        <input v-model="settings.sdLoras" type="text"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm"
                            placeholder="niji_and_midj_mix217:0.8, Wallpaper_Quality:0.5">
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            会自动转成 &lt;lora:名称:权重&gt; 追加到提示词。LoRA 文件需已放在 Forge 的 models/Lora 目录。
                        </p>
                    </div>


                    <label class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group md:col-span-2">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                            保持宽高比（写入后恢复服务端设置）
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.sdKeepAspectRatio" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                </div>
            </div>
            <!-- NovelAI 官方 API 专用参数 -->
            <div v-if="isNaiOfficialProvider" class="media-panel">
                <div class="flex items-center justify-between gap-3">
                    <h5 class="text-xs font-bold text-gray-500 uppercase tracking-wider">{{ isLangbaiProvider ? 'LangbaiAPI 参数' : 'NovelAI 官方参数' }}</h5>
                    <span v-if="isLangbaiProvider" class="text-xs text-teal-700">按站内点数计费</span>
                    <span v-else-if="naiOfficialIsFree" class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 border border-teal-200 rounded-md">
                        Opus 免费额度内
                    </span>
                    <span v-else class="px-2 py-0.5 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-md">
                        会消耗 Anlas
                    </span>
                </div>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                            采样步数<span v-if="isLangbaiProvider && !isNaiMedium" class="text-teal-600">（小图最多 {{ langbaiMaxSteps }} 步）</span><span v-if="!isLangbaiProvider" class="text-teal-600">（≤ {{ naiOfficialFreeSteps }} 免费）</span>
                        </label>
                        <input v-if="isNaiMedium" value="14" disabled class="w-full rounded-lg px-3 py-1.5 text-sm">
                        <input v-else-if="isLangbaiProvider" v-model.number="settings.langbaiSteps" type="number" min="1" :max="langbaiMaxSteps"
                            @change="normalizeLangbaiSettings" class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm">
                        <input v-else v-model.number="settings.naiOfficialSteps" type="number" min="1" max="50"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Prompt Guidance（CFG）</label>
                        <input v-model.number="settings.naiOfficialScale" type="number" min="0" max="30" step="0.5"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">采样器</label>
                        <input v-if="isNaiMedium" value="Euler Ancestral" disabled class="w-full rounded-lg px-3 py-1.5 text-sm">
                        <custom-select v-else v-model="settings.naiOfficialSampler" :options="naiOfficialSamplerOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">噪声计划</label>
                        <custom-select v-model="settings.naiOfficialNoiseSchedule" :options="naiOfficialNoiseScheduleOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div v-if="!isNaiMedium" class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">负面提示词预设（UC）</label>
                        <custom-select v-model="settings.naiOfficialUcPreset" :options="naiOfficialUcPresetOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div v-if="!isNaiMedium" class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">CFG Rescale</label>
                        <input v-model.number="settings.naiOfficialCfgRescale" type="number" min="0" max="1" step="0.05"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>


                    <div class="generation-setting-card md:col-span-2">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">种子（留空 = 每次随机）</label>
                        <input v-model="settings.naiOfficialSeed" type="text"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm"
                            placeholder="例如 1234567890">
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            官方语义：不填或填 0 表示由服务端随机；填固定值可复现同一张图。
                        </p>
                    </div>

                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">失败重试次数</label>
                        <input v-model.number="settings.naiOfficialRetryMax" type="number" min="0" max="5"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">重试间隔（秒）</label>
                        <input v-model="settings.naiOfficialRetryDelays" type="text"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm"
                            placeholder="3,5">
                    </div>
                    <p class="text-xs text-gray-400 leading-relaxed md:col-span-2">
                        只重试「等一会儿就好」的错误：408 / 429 / 5xx、超时、断网；401 / 402 / 400 不重试。
                        间隔按次数取用（默认 <span class="font-bold">3,5</span>），次数多于间隔时沿用最后一个，默认重试 2 次。
                    </p>
                    <p v-if="!isNaiMedium" class="text-xs text-gray-400 leading-relaxed md:col-span-2">
                        下面三项（UC 预设 / 质量标签 / 多样性增强）<span class="font-bold">默认都关</span>：
                        网关没有这三个参数，官方侧开着会让两边配置看起来一样、出图却不一样。需要官方网页端那种观感再自行打开。
                    </p>

                    <label class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                            自动追加质量词（Quality Tags）
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.naiOfficialQualityToggle" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                    <label class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                            多样性增强（skip_cfg_above_sigma）
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.naiOfficialVarietyBoost" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                </div>

                <p v-if="!isLangbaiProvider" class="text-xs text-gray-400 leading-relaxed">
                    Opus 免费额度规则（官方）：<span class="font-bold">步数 ≤ {{ naiOfficialFreeSteps }} 且像素 ≤ 1.00MP</span> 时不消耗 Anlas；
                    更高分辨率或更多步数会按 Anlas 计费。调低分辨率比调低步数更省额度。
                </p>
            </div>

            <!-- ComfyUI 专用参数 -->
            <div v-if="isComfyProvider" class="media-panel">
                <div class="flex items-center justify-between gap-3">
                    <h5 class="text-xs font-bold text-gray-500 uppercase tracking-wider">ComfyUI 工作流</h5>
                    <button type="button" @click="refreshComfyCapabilities(true)"
                            class="px-2 py-0.5 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-md active:scale-95 transition-all shrink-0 flex items-center gap-1">
                        <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
                        拉取节点信息
                    </button>
                </div>

                <!-- 工作流 JSON -->
                <div class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">工作流 JSON（API 格式）</label>
                    <textarea v-model="settings.comfyWorkflow" rows="6"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-xs font-mono focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm resize-y custom-scrollbar"
                            placeholder='在 ComfyUI 里用「工作流 → 导出（API）」保存，然后把这个 JSON 整个粘到这里'></textarea>
                    <div class="mt-2 flex items-center gap-3 flex-wrap">
                        <button type="button" @click="importComfyWorkflowFile"
                                class="px-2.5 py-1 text-xs font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg active:scale-95 transition-all">
                            导入 .json 文件
                        </button>
                        <input ref="comfyWorkflowFileInput" type="file" accept=".json,application/json" multiple class="hidden" @change="handleComfyWorkflowFile">
                        <button type="button" @click="settings.comfyWorkflow = ''; settings.comfyActiveWorkflowId = ''"
                                class="px-2.5 py-1 text-xs font-bold text-gray-600 bg-white hover:bg-gray-50 border border-gray-200 rounded-lg active:scale-95 transition-all">
                            清空
                        </button>
                        <span v-if="comfyWorkflowState.ok" class="text-xs text-teal-700 font-bold">
                            已解析 {{ comfyWorkflowState.nodes.length }} 个节点
                        </span>
                        <span v-else-if="settings.comfyWorkflow" class="text-xs text-rose-600">
                            {{ comfyWorkflowState.error }}
                        </span>
                    </div>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        必须是 API 格式（节点 id → 节点对象），不是 ComfyUI 画布的界面图格式。支持一次选多个文件，会分别存进工作流库。工作流的节点结构由你自己控制，插件只按下面的绑定改写其中几个输入。
                    </p>
                </div>

                <!-- 参数绑定 -->
                <div class="generation-setting-card">
                    <label class="flex items-center justify-between gap-3 text-left cursor-pointer group mb-3">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                            自动识别参数节点
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.comfyAutoDetect" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--teal"></div>
                        </div>
                    </label>
                    <div v-if="!comfyWorkflowState.ok" class="text-xs text-gray-400">
                        粘贴工作流后，这里会列出每个参数对应的节点与输入名。
                    </div>
                    <div v-else class="space-y-2">
                        <div v-for="role in comfyRoles" :key="role.value" class="grid grid-cols-3 gap-2 items-center">
                            <span class="text-xs text-gray-600 font-medium">{{ role.label }}</span>
                            <input :value="comfyBindingInputValue(role.value, 'nodeId')"
                                @input="setComfyBinding(role.value, 'nodeId', $event.target.value)"
                                type="text" placeholder="节点 id"
                                class="bg-white border border-gray-200 rounded-md px-2 py-1 text-xs text-gray-700 focus:border-teal-400 focus:outline-none">
                            <input :value="comfyBindingInputValue(role.value, 'input')"
                                @input="setComfyBinding(role.value, 'input', $event.target.value)"
                                type="text" placeholder="输入名"
                                class="bg-white border border-gray-200 rounded-md px-2 py-1 text-xs text-gray-700 focus:border-teal-400 focus:outline-none">
                        </div>
                        <p class="text-xs text-gray-400 leading-relaxed pt-1">
                            节点 id 与输入名见 ComfyUI 的 API 导出 JSON。留空表示「不控制该项」。
                            自动识别开启时，填写的项会覆盖自动结果。
                        </p>
                    </div>
                </div>

                <!-- 参数覆盖 -->
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div class="generation-setting-card md:col-span-2">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">额外正向提示词（可选）</label>
                        <textarea v-model="settings.comfyPrompt" rows="2"
                                class="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm resize-y custom-scrollbar"
                                placeholder="追加在风格预设之后、AI 输出的画面标签之前"></textarea>
                    </div>

                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">采样步数（留空不覆盖）</label>
                        <input v-model="settings.comfySteps" type="number" min="1" max="150"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">CFG（留空不覆盖）</label>
                        <input v-model="settings.comfyCfg" type="number" min="0" max="30" step="0.5"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">采样器</label>
                        <custom-select v-model="settings.comfySampler" :options="comfySamplerOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">调度器</label>
                        <custom-select v-model="settings.comfyScheduler" :options="comfySchedulerOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">底模</label>
                        <custom-select v-model="settings.comfyCheckpoint" :options="comfyModelOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">VAE</label>
                        <custom-select v-model="settings.comfyVae" :options="comfyVaeOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-teal-400 focus:ring-teal-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>

                    <div class="generation-setting-card md:col-span-2">
                        <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                            <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                                每次随机种子
                            </span>
                            <div class="relative inline-flex flex-none items-center">
                                <input type="checkbox" v-model="settings.comfyRandomizeSeed" class="settings-toggle-input sr-only">
                                <div class="settings-toggle settings-toggle--teal"></div>
                            </div>
                        </label>
                        <input v-if="!settings.comfyRandomizeSeed" v-model="settings.comfySeed" type="number" min="0"
                            class="mt-3 w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm"
                            placeholder="固定种子">
                    </div>

                    <div class="generation-setting-card md:col-span-2">
                        <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                            <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                                用「生图比例」覆盖工作流尺寸
                            </span>
                            <div class="relative inline-flex flex-none items-center">
                                <input type="checkbox" v-model="settings.comfyOverrideSize" class="settings-toggle-input sr-only">
                                <div class="settings-toggle settings-toggle--teal"></div>
                            </div>
                        </label>
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            默认关闭：很多 ComfyUI 工作流（视频、放大、换脸）自带尺寸，乱改会跑坏。开启后按「常用」中的生图比例写入宽高。
                        </p>
                        <div v-if="settings.comfyOverrideSize" class="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">宽度（留空用比例值）</label>
                                <input v-model="settings.comfyWidth" type="number" :min="sdSizeLimits.min" :max="sdSizeLimits.max" :step="sdSizeLimits.step"
                                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                            </div>
                            <div>
                                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">高度（留空用比例值）</label>
                                <input v-model="settings.comfyHeight" type="number" :min="sdSizeLimits.min" :max="sdSizeLimits.max" :step="sdSizeLimits.step"
                                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                            </div>
                        </div>
                    </div>

                    <div class="generation-setting-card">
                        <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">生成超时（秒）</label>
                        <input v-model.number="settings.comfyTimeout" type="number" min="30" max="7200"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">视频/大模型工作流请调大。</p>
                    </div>
                    <div class="generation-setting-card">
                        <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                            <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">
                                显示「取消生成」按钮
                            </span>
                            <div class="relative inline-flex flex-none items-center">
                                <input type="checkbox" v-model="settings.comfyAllowCancel" class="settings-toggle-input sr-only">
                                <div class="settings-toggle settings-toggle--teal"></div>
                            </div>
                        </label>
                        <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                            生成中在图片上出现取消按钮，点击后调用 ComfyUI 的 /interrupt 中断本次执行。
                        </p>
                    </div>
                </div>
            </div>
        </div>
    </details>
</div>
`;
