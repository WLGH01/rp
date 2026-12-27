export default `
<div class="api-settings settings-collapse__content">
    <div>
        <h4 class="api-heading">
            <span>服务状态</span>
            <button @click="checkAllStatuses"
                class="text-teal-600 hover:text-teal-700 hover:underline cursor-pointer transition-colors text-xs normal-case font-medium flex items-center">
                <svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                        d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15">
                    </path>
                </svg>
                立即检测
            </button>
        </h4>
        <div class="api-status-grid">
            <div v-for="service in [{ name: '聊天 API', status: apiStatus, latency: apiLatency }, { name: '生图服务', status: imageGenStatus, latency: imageGenLatency, image: true }]"
                :key="service.name" class="model-setting-row">
                <span class="api-status-dot" :data-status="service.status"></span>
                <div class="min-w-0">
                    <strong>{{ service.name }}</strong>
                    <div class="text-xs text-gray-500">
                        {{ { connected: '已连接', checking: '检测中…', error: '连接失败' }[service.status] || '未检测' }}
                        <span v-if="service.status === 'connected'"> · {{ service.latency }} ms</span>
                    </div>
                </div>
                <span v-if="service.image && isLangbaiProvider" class="api-quota">{{ langbaiWalletLabel }}</span>
                <span v-if="service.image && !isLangbaiProvider && (quotaLoading || quotaError || quotaValue != null)" class="api-quota">{{ quotaLoading ? '查询中' : (quotaError ? '额度查询失败' : quotaValue + ' 次') }}</span>
            </div>
        </div>
    </div>

    <!-- Main API Inputs -->
    <div class="api-fields">
        <div class="group">
            <div class="mb-2 ml-1 flex items-center justify-between gap-3">
                <label class="text-xs font-bold text-gray-500 uppercase tracking-wider">API 提供商</label>
            </div>
            <div class="relative mb-2 api-provider-selector-container">
                <button type="button" @click="showApiProviderSelector = !showApiProviderSelector"
                    class="w-full h-12 bg-gray-50/60 border-2 border-gray-100 rounded-xl px-3 py-0 flex items-center justify-between text-left hover:bg-white hover:border-teal-300 hover:shadow-sm transition-all active:scale-[0.99]">
                    <span class="flex items-center min-w-0">
                        <span
                            class="w-7 h-7 rounded-lg bg-white border border-gray-100 shadow-sm flex items-center justify-center mr-2 shrink-0 overflow-hidden">
                            <img v-if="selectedApiProvider.icon" :src="selectedApiProvider.icon"
                                :alt="selectedApiProvider.name"
                                class="w-5 h-5 object-contain"
                                @error="$event.target.style.visibility = 'hidden'">
                            <svg v-else class="w-4 h-4 text-gray-400" fill="none"
                                stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round"
                                    stroke-width="2"
                                    d="M12 2a10 10 0 100 20 10 10 0 000-20zM2 12h20M12 2c2.5 2.7 4 6.2 4 10s-1.5 7.3-4 10c-2.5-2.7-4-6.2-4-10s1.5-7.3 4-10z">
                                </path>
                            </svg>
                        </span>
                        <span class="block min-w-0 text-sm font-bold text-gray-700 truncate">{{
                            selectedApiProvider.name }}</span>
                    </span>
                    <svg class="w-4 h-4 text-gray-400 ml-2 shrink-0" fill="none"
                        stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                            d="M19 9l-7 7-7-7"></path>
                    </svg>
                </button>
                <div v-if="showApiProviderSelector"
                    class="relative mt-2 w-full max-h-72 overscroll-contain overflow-y-auto bg-white border border-gray-200 rounded-xl shadow-sm p-2">
                    <button v-for="provider in allApiProviders" :key="provider.id"
                        type="button" @click="selectApiProvider(provider)"
                        :class="['w-full px-3 py-2.5 rounded-lg flex items-center text-left transition-all', selectedApiProvider.id === provider.id ? 'bg-teal-50 text-teal-700' : 'hover:bg-gray-50 text-gray-700']">
                        <span
                            class="w-8 h-8 rounded-lg bg-white border border-gray-100 shadow-sm flex items-center justify-center mr-3 shrink-0 overflow-hidden">
                            <img v-if="provider.icon" :src="provider.icon" :alt="provider.name"
                                class="w-5 h-5 object-contain"
                                @error="$event.target.style.visibility = 'hidden'">
                            <svg v-else class="w-5 h-5 text-gray-500" fill="none"
                                stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round"
                                    stroke-width="2"
                                    d="M12 2a10 10 0 100 20 10 10 0 000-20zM2 12h20M12 2c2.5 2.7 4 6.2 4 10s-1.5 7.3-4 10c-2.5-2.7-4-6.2-4-10s1.5-7.3 4-10z">
                                </path>
                            </svg>
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="block text-sm font-bold truncate">{{ provider.name
                                }}</span>
                            <span class="block text-xs text-gray-400 font-mono truncate">{{
                                provider.kind === 'acp' ? '原生 Antigravity ACP（官方授权，无需 API Key）' : (provider.apiUrl || (provider.builtin ? '未填写' : '手动输入 API 地址')) }}</span>
                        </span>
                        <span v-if="provider.kind === 'acp'"
                            class="ml-2 shrink-0 rounded-full border border-teal-200 bg-teal-50 px-2 py-0.5 text-[10px] font-bold text-teal-700">ACP 原生</span>
                        <span v-else-if="!provider.builtin"
                            class="ml-2 shrink-0 rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[10px] font-bold text-gray-400">自定义</span>
                        <svg v-if="selectedApiProvider.id === provider.id"
                            class="w-4 h-4 ml-2 text-teal-600 shrink-0" fill="none"
                            stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round"
                                stroke-width="2" d="M5 13l4 4L19 7"></path>
                        </svg>
                    </button>
                    <button type="button" @click="addCustomApiProvider"
                        class="w-full mt-2 px-3 py-2.5 border-t-2 border-dashed border-gray-100 rounded-lg flex items-center text-left text-teal-700 hover:bg-teal-50 transition-all">
                        <span class="w-8 h-8 rounded-lg bg-white border border-teal-100 shadow-sm flex items-center justify-center mr-3 shrink-0 text-teal-600">
                            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"></path>
                            </svg>
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="block text-sm font-bold truncate">新增自定义 API 地址</span>
                            <span class="block text-xs text-gray-400 truncate">可以自己起名；模型列表会标出它属于哪条地址</span>
                        </span>
                    </button>
                </div>
            </div>
            <div v-if="isCustomApiProvider" class="api-custom-fields">
                <div class="relative md:w-56">
                    <div class="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-teal-500 transition-colors pointer-events-none">
                        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 7h10M7 11h6m-8 9h12a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v13a2 2 0 002 2z"></path>
                        </svg>
                    </div>
                    <input :value="selectedCustomApiProvider ? selectedCustomApiProvider.name : ''"
                        @input="renameCustomApiProvider(settings.apiProviderId, $event.target.value)"
                        type="text" maxlength="40"
                        class="w-full h-12 bg-gray-50/60 border-2 border-gray-100 rounded-xl pl-11 pr-3 py-0 text-gray-800 font-medium focus:bg-white focus:border-teal-500 focus:ring-4 focus:ring-teal-100 focus:outline-none transition-all placeholder-gray-400 text-sm"
                        placeholder="地址名称（可改）"
                        title="给这条地址起个名字，模型列表与槽位里都会显示它">
                </div>
                <div class="relative flex-1">
                    <div
                        class="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-teal-500 transition-colors pointer-events-none">
                        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                d="M3.055 11H5a2 2 0 012 2v1a2 2 0 002 2 2 2 0 012 2v2.945M8 3.935V5.5A2.5 2.5 0 0010.5 8h.5a2 2 0 012 2 2 2 0 104 0 2 2 0 012-2h1.064M15 20.488V18a2 2 0 012-2h3.064M21 12a9 9 0 11-18 0 9 9 0 0118 0z">
                            </path>
                        </svg>
                    </div>
                    <input v-model="settings.apiUrl" type="text"
                        class="w-full h-12 bg-gray-50/60 border-2 border-gray-100 rounded-xl pl-11 pr-4 py-0 text-gray-800 font-medium focus:bg-white focus:border-teal-500 focus:ring-4 focus:ring-teal-100 focus:outline-none transition-all placeholder-gray-400 font-mono text-sm"
                        placeholder="https://your-api.example/v1">
                </div>
                <button type="button" @click="removeCustomApiProvider(settings.apiProviderId)"
                    class="h-12 px-4 shrink-0 rounded-xl border-2 border-gray-100 bg-white text-gray-400 hover:text-red-500 hover:border-red-200 hover:bg-red-50 transition-all"
                    title="删除这条自定义地址">
                    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
                    </svg>
                </button>
            </div>
        </div>
        <acp-settings v-if="isAcpApiProvider"></acp-settings>
        <div v-else class="group">
            <div class="flex flex-wrap items-center justify-between gap-2 mb-2 ml-1">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider">API Key</label>
                <div v-if="currentProviderMaskedKey" class="flex items-center gap-2">
                    <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                        服务端已加密保存：{{ currentProviderMaskedKey }}
                    </span>
                    <button type="button" @click="clearCurrentProviderSecret"
                        class="text-[11px] text-red-500 hover:text-red-600 hover:underline">
                        清除密钥
                    </button>
                </div>
            </div>
            <div class="relative">
                <div
                    class="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-teal-500 transition-colors pointer-events-none">
                    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                            d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z">
                        </path>
                    </svg>
                </div>
                <input v-model="settings.apiKey" type="password"
                    class="w-full h-12 bg-gray-50/60 border-2 border-gray-100 rounded-xl pl-11 pr-4 py-0 text-gray-800 font-medium focus:bg-white focus:border-teal-500 focus:ring-4 focus:ring-teal-100 focus:outline-none transition-all placeholder-gray-400 font-mono text-sm"
                    :placeholder="currentProviderMaskedKey ? '留空保持服务端已加密密钥不变，输入新 Key 可覆盖' : (settings.apiProviderId === 'google-ai-studio' ? 'Gemini API Key' : 'sk-...')">
            </div>
            <a v-if="settings.apiProviderId === 'google-ai-studio'" href="https://aistudio.google.com/apikey"
                target="_blank" rel="noopener noreferrer" class="inline-block mt-2 text-xs text-teal-600 hover:underline">
                前往 Google AI Studio 获取 Gemini API Key ↗
            </a>
        </div>

        <section class="api-models">
            <h4 class="api-heading">
                <span>模型配置</span>
                <button type="button" @click="fetchModels(true)" class="flex items-center gap-1">
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/>
                    </svg>
                    刷新可用模型列表
                </button>
            </h4>
            <div class="api-model-grid">
                <button type="button" @click="openModelSelector('quickModels')">
                    <span class="flex items-center gap-2">聊天槽位 <small>{{ configuredChatModelSlotCount }} / {{ chatModelSlots.length }}</small></span>
                    <strong>{{ settings.model || '配置聊天槽位' }}</strong>
                    <span>{{ getApiProviderLabel(settings.modelProviderId) || '每个槽位可单独绑定提供商' }}</span>
                </button>
                <button type="button" @click="openModelSelector('visionModel')">
                    <span>识图模型</span>
                    <strong>{{ settings.visionModel || '选择识图模型' }}</strong>
                    <span>{{ getApiProviderLabel(settings.visionModelProviderId) || '选择支持图片输入的模型' }}</span>
                </button>
            </div>
        </section>



    </div>
</div>
`;
