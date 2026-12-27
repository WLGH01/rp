export default `
<div class="media-settings settings-collapse__content">
    <div class="studio-toggles">
        <!-- 总开关 -->
        <div>
            <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                <span class="flex flex-col">
                    <span class="text-sm font-bold text-rose-800">启用 TTS 语音</span>
                    <span class="text-xs text-gray-500 mt-1 leading-relaxed">在 AI 回复旁显示朗读按钮。</span>
                </span>
                <div class="relative inline-flex flex-none items-center">
                    <input type="checkbox" v-model="settings.ttsEnabled" class="settings-toggle-input sr-only">
                    <div class="settings-toggle settings-toggle--rose"></div>
                </div>
            </label>
        </div>

        <!-- 自动语音开关（与生图开关同构：同时控制世界书条目与两条正则） -->
        <div>
            <label class="flex items-center justify-between gap-3 text-left cursor-pointer group">
                <span class="flex flex-col">
                    <span class="text-sm font-bold text-rose-800">自动语音（台词语音框）</span>
                    <span class="text-xs text-gray-500 mt-1 leading-relaxed">
                        把新回复里的角色台词变成可点击的语音框。

                    </span>
                </span>
                <div class="relative inline-flex flex-none items-center">
                    <input type="checkbox" :checked="isAutoVoiceEnabled" @change="setAutoVoiceEnabled($event.target.checked)" class="settings-toggle-input sr-only">
                    <div class="settings-toggle settings-toggle--rose"></div>
                </div>
            </label>

        </div>
    </div>
    <div class="studio-body">
        <div class="studio-source" :class="{ 'phone-folded': !phoneFields.tts }">
            <button type="button" class="phone-service" :aria-expanded="phoneFields.tts"
                @click="phoneFields.tts = !phoneFields.tts">
                <span>语音服务</span>
                <strong>{{ ttsProviderOptions.find(item => item.value === settings.ttsProvider)?.label }}</strong>
                <span>{{ phoneFields.tts ? '收起' : '配置' }}</span>
            </button>
            <h4 class="studio-title"><i>01</i>语音服务</h4>
            <!-- TTS 方式 -->
            <div class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">TTS 方式</label>
                <custom-select v-model="settings.ttsProvider" :options="ttsProviderOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                        menu-class="text-sm">
                </custom-select>
            </div>
            <!-- MiniMax -->
            <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">API Host</label>
                <custom-select v-model="settings.ttsMinimaxHost" :options="ttsMinimaxHostOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                        menu-class="text-sm">
                </custom-select>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">Key 与 Host 必须属于同一站点，否则会报鉴权失败（status_code 1004）。</p>
            </div>
            <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">API Key</label>
                <input v-model="settings.ttsMinimaxKey" type="password" autocomplete="off"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm font-mono focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                    placeholder="MiniMax API Key">
            </div>
            <!-- NovelAI -->
            <div v-if="settings.ttsProvider === 'novel'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">API 地址</label>
                <input v-model="settings.ttsNovelBaseUrl" type="text"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm font-mono focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                    placeholder="https://api.novelai.net">
            </div>
            <div v-if="settings.ttsProvider === 'novel'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Access Token</label>
                <input v-model="settings.ttsNovelToken" type="password" autocomplete="off"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm font-mono focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                    placeholder="pst-...">
            </div>
            <!-- GPT-SoVITS-V2 -->
            <div v-if="isTtsHub" class="generation-setting-card md:col-span-2 space-y-2 text-sm">
                <label class="block font-bold">API 地址（三个模型共用）
                    <input v-model.trim="settings.ttsHubEndpoint" @blur="normalizeHubAddress" autocomplete="off" spellcheck="false" class="mt-2 w-full border rounded-lg p-2 font-normal" :placeholder="hubApiDefault">
                </label>
                <p class="text-xs text-gray-500">当前合成地址 <code class="break-all select-all">{{ hubSpeechUrl }}</code></p>
                <label class="block font-bold" for="tts-hub-key">API Key（选填）</label>
                <input id="tts-hub-key" type="password" autocomplete="off" v-model.trim="settings.ttsHubKey" class="w-full border rounded-lg p-2" placeholder="开启鉴权后，粘贴 TTSHub 的 API Key">
                <p class="text-xs text-gray-500">粘贴完整地址会自动提取根地址，清空后恢复本机默认地址。三个模型共用密钥。</p>
                <details class="text-xs text-gray-500 leading-relaxed">
                    <summary class="cursor-pointer">Docker 部署如何连接本机引擎？</summary>
                    <p>在浏览器所在电脑启动新版 TTSHub，选择引擎或开启自动切换。把下方地址添加到 TTSHub「设置 → 浏览器跨域访问」并保存。浏览器询问时允许访问本地网络。</p>
                    <code class="block break-all select-all">{{ hubPageOrigin }}</code>
                </details>
                <label class="block">朗读语言
                    <select v-model="settings.ttsHubLang" class="border rounded-lg p-2">
                        <option value="ZH">中文</option><option value="EN">英文</option><option value="JA">日语</option>
                        <option value="KO">韩语</option><option value="FR">法语</option><option value="DE">德语</option>
                        <option value="ES">西班牙语</option><option value="IT">意大利语</option><option value="RU">俄语</option><option value="PT">葡萄牙语</option>
                    </select>
                </label>
                <label v-if="settings.ttsProvider === 'mosstts'" class="block">MOSS 推理层数
                    <select v-model.number="settings.ttsHubDepth"><option v-for="n in [4,8,16,32]" :key="n" :value="n">{{ n }}</option></select>
                </label>
            </div>
            <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">服务地址</label>
                <input v-model="settings.ttsGsvEndpoint" type="text"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm font-mono focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                    placeholder="http://localhost:9880">
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">GPT-SoVITS 的 api.py 默认 9880；跨机访问需让服务端监听 0.0.0.0 并放行 CORS。</p>
            </div>
            <!-- 小米 MiMo-V2.5-TTS -->
            <div v-if="settings.ttsProvider === 'mimo'" class="generation-setting-card">
                <label class="block text-xs font-bold mb-2">API 地址</label>
                <input v-model="settings.ttsMimoBaseUrl" type="text"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm font-mono focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                    placeholder="https://api.xiaomimimo.com/v1">
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    默认使用小米开放平台。浏览器跨域受限时可填写代理地址。
                </p>
            </div>
            <div v-if="settings.ttsProvider === 'mimo'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">API Key</label>
                <input v-model="settings.ttsMimoKey" type="password" autocomplete="off"
                    class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm font-mono focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                    placeholder="MiMo API Key">
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <button type="button" @click="testTtsConnection" :disabled="ttsState.testing"
                        class="px-3 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm disabled:opacity-40">
                    {{ ttsState.testing ? '检测中...' : '检测连接' }}
                </button>
                <span v-if="ttsState.status" class="text-xs font-medium"
                        :class="ttsState.statusOk ? 'text-green-600' : 'text-red-500'">{{ ttsState.status }}</span>
            </div>
            <p v-if="isTtsHub" class="mt-2 text-xs text-gray-400 leading-relaxed">参考音频随设置保存和同步，合成时会发送到所填的 API。请使用可信服务。</p>
            <p v-else class="mt-2 text-xs text-gray-400 leading-relaxed">Key / token 随设置一起保存在本机，并会进入跨设备同步快照。</p>
            <div class="studio-guide" v-if="settings.ttsProvider === 'mimo'">
                <b>第一次用 MiMo</b>
                <ol>
                    <li :class="{ done: settings.ttsEnabled }">打开上方「启用 TTS 语音」。</li>
                    <li :class="{ done: (settings.ttsMimoKey || '').trim() }">填入小米开放平台的 API Key。</li>
                    <li>选一个音色，点「试听」。满意后回到聊天，点消息旁的朗读按钮。</li>
                </ol>
                <p>只想听全文？保持「自动语音」关闭即可。</p>
            </div>
        </div>
        <div class="studio-main">
            <h4 class="studio-title"><i>02</i>选择音色与试听</h4>
            <div v-if="isTtsHub" class="generation-setting-card space-y-3 text-sm">
                <label class="block text-xs font-bold text-gray-500">默认音色</label>
                <custom-select v-if="ttsVoiceOptions.length" v-model="settings.ttsHubRefAudio" :options="ttsVoiceOptions"
                    placeholder="请选择音色" button-class="rounded-lg px-3 py-2 text-sm" menu-class="text-sm"></custom-select>
                <p v-else class="text-gray-500">暂无音色，上传并保存参考音频后即可试听。三个模型共用已保存的音色。</p>
                <div class="flex flex-wrap items-center gap-2">
                    <button type="button" class="rounded-lg bg-rose-50 px-3 py-2 font-bold text-rose-600"
                        :disabled="hubDraft.busy" @click="$refs.hubAudioInput.click()">
                        上传参考音频
                    </button>
                    <input ref="hubAudioInput" type="file" hidden class="hidden" accept=".wav,.mp3" :disabled="hubDraft.busy" @change="pickHubFile">
                    <span class="text-xs text-gray-500 truncate">{{ hubDraft.file?.name || 'WAV / MP3，最大 5 MB' }}</span>
                </div>
                <div v-if="hubDraft.file || hubVoice" class="flex flex-wrap items-center gap-2">
                    <input v-model="hubDraft.name" maxlength="60" :disabled="hubDraft.busy" aria-label="音色名称" placeholder="音色名称" class="min-w-0 flex-1 border rounded-lg p-2">
                    <button type="button" class="rounded-lg px-3 py-2 bg-rose-600 text-white disabled:opacity-50" :disabled="hubDraft.busy || (!hubDraft.file && hubDraft.name === hubVoice?.name)" @click="saveHubVoice">{{ hubDraft.busy ? '保存中…' : hubDraft.file ? '保存音色' : '保存新名称' }}</button>
                    <button v-if="hubDraft.file" type="button" @click="resetHubDraft">取消</button>
                    <button v-else type="button" class="text-red-600" @click="removeHubVoice">删除</button>
                </div>
                <template v-if="settings.ttsProvider === 'qwentts' && settings.ttsHubRefAudio && !hubDraft.file">
                    <textarea v-if="hubVoice" v-model="hubVoice.text" class="w-full border rounded-lg p-2" placeholder="该音色的参考音频原文（选填）"></textarea>
                    <textarea v-else v-model="settings.ttsHubRefText" class="w-full border rounded-lg p-2" placeholder="参考音频原文（选填）"></textarea>
                </template>
            </div>
            <div class="media-grid">
                <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">模型</label>
                    <custom-select v-model="settings.ttsMinimaxModel" :options="ttsMinimaxModelOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                        2.8 系列支持笑声、叹气等语气词，其他型号会自动忽略这些标记。

                    </p>
                </div>
                <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">语言</label>
                    <custom-select v-model="settings.ttsMinimaxLang" :options="ttsMinimaxLangOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
            </div>
            <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card md:col-span-2 minimax-voices" :class="{ 'phone-folded': !phoneFields.voices }">
                <button type="button" class="phone-service" :aria-expanded="phoneFields.voices" @click="phoneFields.voices = !phoneFields.voices">
                    <strong>默认音色</strong><span>{{ phoneFields.voices ? '收起' : '管理音色' }}</span>
                </button>
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">音色（voice_id）</label>
                <div class="flex flex-wrap items-center gap-2">
                    <div class="flex-1 min-w-[12rem]">
                        <custom-select v-model="settings.ttsMinimaxVoiceId" :options="ttsVoiceOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <input v-model="ttsState.newMinimaxVoiceName" type="text" placeholder="备注名"
                        class="w-28 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                    <input v-model="ttsState.newMinimaxVoiceId" type="text" placeholder="voice_id"
                        class="w-48 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm font-mono focus:border-rose-400 focus:outline-none shadow-sm">
                    <button type="button" @click="addMinimaxVoice"
                            class="px-2.5 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm">添加</button>
                    <button type="button" @click="removeMinimaxVoice(settings.ttsMinimaxVoiceId)"
                            class="px-2.5 py-1.5 text-xs font-bold text-red-600 bg-white hover:bg-red-50 border border-red-200 rounded-lg active:scale-95 transition-all shadow-sm">删除</button>
                </div>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    从 MiniMax 控制台复制 voice_id 即可添加音色。
                </p>
            </div>
            <div v-if="settings.ttsProvider === 'novel'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">音色</label>
                <div class="flex flex-wrap items-center gap-2">
                    <div class="flex-1 min-w-[12rem]">
                        <custom-select v-model="settings.ttsNovelVoice" :options="ttsVoiceOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <input v-model="ttsState.newNovelVoice" type="text" placeholder="自定义音色名"
                        class="w-44 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                    <button type="button" @click="addNovelVoice"
                            class="px-2.5 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm">添加</button>
                    <button type="button" @click="removeNovelVoice(settings.ttsNovelVoice)"
                            class="px-2.5 py-1.5 text-xs font-bold text-red-600 bg-white hover:bg-red-50 border border-red-200 rounded-lg active:scale-95 transition-all shadow-sm">删除</button>
                </div>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    NovelAI 的音色本质是一个 seed：随便写一个新名字就等于一个全新的随机音色，多试几个即可。
                    与酒馆一致，13 个内置音色不可删除，只能删除自己加的。
                </p>
            </div>

            <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">参考音频（音色）</label>
                <div class="flex items-center gap-2">
                    <input v-model="settings.ttsGsvRefAudio" type="text" list="tts-gsv-speakers"
                        class="flex-1 min-w-0 bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                        placeholder="参考音频/xxx.wav 或直接填文件名">
                    <datalist id="tts-gsv-speakers">
                        <option v-for="speaker in ttsGsvSpeakerOptions" :key="speaker" :value="speaker"></option>
                    </datalist>
                    <button type="button" @click="refreshGsvSpeakers" :disabled="ttsState.testing"
                            class="px-2.5 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm disabled:opacity-40 whitespace-nowrap">拉取音色</button>
                </div>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">留纯文件名时按 <code class="px-1 rounded bg-gray-50">./参考音频/名字.wav</code> 处理；含 <code class="px-1 rounded bg-gray-50">/</code> 时按原样作为路径下发。</p>
            </div>
            <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card md:col-span-2">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">参考音频文本（prompt_text）</label>
                <textarea v-model="settings.ttsGsvPromptText" rows="2"
                        class="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                        placeholder="参考音频里说的那段话，需与音频内容一致"></textarea>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">新版 api.py 在无参考文本时会自动用 ASR 识别（返回 400 提示可留空重试）。</p>
            </div>
            <div v-if="settings.ttsProvider === 'mimo'" class="generation-setting-card md:col-span-2">
                <div class="studio-voices" role="group" aria-label="中文预置音色">
                    <button type="button" v-for="voice in mimoChineseVoices" :key="voice.name"
                            :aria-pressed="settings.ttsMimoVoice === voice.value" @click="settings.ttsMimoVoice = voice.value">
                        <svg viewBox="0 0 32 32" aria-hidden="true">
                            <path d="M6 14v4m5-9v14m5-18v22m5-16v10m5-7v4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
                        </svg>
                        <b>{{ voice.name }}</b><small>{{ voice.style }}</small>
                    </button>
                </div>
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">全部音色 · 含英文和自定义音色</label>
                <custom-select v-model="settings.ttsMimoVoice" :options="ttsVoiceOptions"
                        button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                        menu-class="text-sm">
                </custom-select>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    默认模型 <code class="media-model">{{ ttsMimoModel }}</code>
                    自动匹配，无需手动切换。
                </p>
            </div>
            <div class="studio-preview">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">试听文本</label>
                <textarea v-model="ttsState.previewText" rows="2"
                        class="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"></textarea>
                <div class="studio-transport">
                    <span v-if="!settings.ttsEnabled">请先启用 TTS 语音</span>
                    <span v-else-if="settings.ttsProvider === 'mimo' && !(settings.ttsMimoKey || '').trim()">请先填写 API Key</span>
                    <span v-else-if="isTtsHub && (hubDraft.file || !settings.ttsHubRefAudio)">请先保存并选择音色</span>
                    <span v-else>{{ ttsState.playing ? '正在播放' : '可修改上面的试听文本' }}</span>
                    <button type="button" @click="previewTts" :disabled="ttsState.busy || !settings.ttsEnabled || (isTtsHub && (!!hubDraft.file || !settings.ttsHubRefAudio)) || (settings.ttsProvider === 'mimo' && !(settings.ttsMimoKey || '').trim())"
                            class="px-4 py-2 text-sm font-bold text-white bg-rose-600 rounded-xl shadow-sm hover:bg-rose-700 active:scale-95 transition-all disabled:opacity-40 whitespace-nowrap">
                        {{ ttsState.playing ? '播放中' : ttsState.busy ? '合成中…' : '▶ 试听' }}
                    </button>
                    <button type="button" @click="stopTts" v-if="ttsState.playing"
                            class="px-4 py-2 text-sm font-bold text-gray-600 bg-white border border-gray-200 rounded-xl shadow-sm hover:bg-gray-50 active:scale-95 transition-all disabled:opacity-40 whitespace-nowrap">
                        停止
                    </button>
                </div>
            </div>
            <div class="studio-levels">
                <div class="level">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">播放音量（{{ Number(settings.ttsVolume).toFixed(2) }}）</label>
                    <input v-model.number="settings.ttsVolume" type="range" min="0" max="1" step="0.05" class="w-full accent-rose-500">
                </div>
                <div class="level">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">播放速度（{{ Number(settings.ttsRate).toFixed(2) }}x）</label>
                    <input v-model.number="settings.ttsRate" type="range" min="0.5" max="2" step="0.05" class="w-full accent-rose-500">
                </div>
            </div>
        </div>
    </div>
    <details class="studio-fold">
        <summary><strong>给角色配音</strong><span>让不同角色用不同的声音说话</span></summary>
        <div class="media-panel">
            <!-- 多角色音色绑定 -->
            <div class="generation-setting-card md:col-span-2">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">多角色音色绑定</label>
                <p class="mb-3 text-xs text-gray-400 leading-relaxed">
                    打开上方「自动语音」，填入角色名，选择音色后添加绑定。
                    未绑定的角色与旁白使用默认音色。
                </p>
                <div class="flex flex-wrap items-center gap-2">
                    <input v-model="ttsState.newVoiceBindingName" type="text" list="tts-mimo-characters" placeholder="角色名（需与卡内写法一致）"
                        class="w-52 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                    <div class="min-w-[12rem] flex-1">
                        <custom-select v-model="ttsState.newVoiceBindingVoice" :options="ttsVoiceBindingOptions"
                                button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                                menu-class="text-sm">
                        </custom-select>
                    </div>
                    <button type="button" @click="addTtsVoiceBinding"
                            class="px-2.5 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm">绑定</button>
                </div>
                <div v-if="activeVoiceBindings.length"
                        class="mt-3 space-y-1.5">
                    <div v-for="(binding, bindingIndex) in activeVoiceBindings" :key="'tts-binding-' + bindingIndex"
                            class="flex items-center justify-between gap-2 rounded-xl border border-gray-100 bg-gray-50/70 px-3 py-2">
                        <span class="min-w-0 truncate text-sm font-medium text-gray-700">{{ binding.name }}</span>
                        <span class="min-w-0 flex-1 truncate text-xs text-gray-500">→ {{ isTtsHub ? (ttsVoiceOptions.find(v => v.value === binding.voice)?.label || '音色已失效') : binding.voice }}</span>
                        <button type="button" @click="removeTtsVoiceBinding(binding.name)"
                                class="flex-none text-xs font-bold text-red-600 hover:text-red-700">解除</button>
                    </div>
                </div>
                <p v-else class="mt-3 text-xs text-gray-400">还没有绑定任何角色，全部走默认音色。</p>
            </div>
        </div>
    </details>
    <details class="studio-fold" v-if="settings.ttsProvider === 'mimo'">
        <summary><strong>自定义 MiMo 音色</strong><span>设计新声音、克隆音色或调整说话方式</span></summary>
        <div class="media-panel">
            <details class="media-fold">
                <summary>用文字设计新声音</summary>
                <!-- MiMo 音色设计 -->
                <div class="generation-setting-card">
                    <p class="mb-3 text-xs text-gray-400 leading-relaxed">
                        输入名称和声音特点，例如「年轻女声，音色清亮，语速轻快」。保存后会自动选为默认音色。

                    </p>
                    <div class="flex flex-wrap items-center gap-2">
                        <input v-model="ttsState.mimoDesignName" type="text" list="tts-mimo-characters" placeholder="音色名（通常填角色名）"
                            class="w-56 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                        <input v-model="ttsState.mimoDesignHint" type="text" placeholder="补充要求（可选）：想要沙哑、稚嫩、播音腔……"
                            class="flex-1 min-w-[14rem] bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                        <button type="button" @click="generateMimoVoiceDesign" :disabled="ttsState.mimoGenerating === 'design'"
                                class="px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-lg active:scale-95 transition-all shadow-sm disabled:opacity-40 whitespace-nowrap">
                            {{ ttsState.mimoGenerating === 'design' ? '生成中...' : 'AI 生成描述' }}
                        </button>
                        <button type="button" @click="addMimoVoiceDesign"
                                class="px-3 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm whitespace-nowrap">
                            保存音色
                        </button>
                    </div>
                    <textarea v-model="ttsState.mimoDesignDescription" rows="3"
                            class="mt-2 w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                            placeholder="音色描述：中年男性，节奏极快，情绪高亢，拍卖师风格。吐字连珠，带抑扬顿挫与紧迫感。"></textarea>
                    <div v-if="Array.isArray(settings.ttsMimoVoiceDesigns) && settings.ttsMimoVoiceDesigns.length" class="mt-3 space-y-1.5">
                        <div v-for="(design, designIndex) in settings.ttsMimoVoiceDesigns" :key="'mimo-design-' + designIndex"
                                class="rounded-xl border border-gray-100 bg-gray-50/70 px-3 py-2">
                            <div class="flex items-center justify-between gap-2">
                                <span class="min-w-0 truncate text-sm font-medium text-gray-700">{{ design.name }}</span>
                                <div class="flex flex-none items-center gap-3">
                                    <button type="button" @click="ttsState.mimoDesignName = design.name; ttsState.mimoDesignDescription = design.description"
                                            class="text-xs font-bold text-rose-600 hover:text-rose-700">编辑</button>
                                    <button type="button" @click="removeMimoVoiceDesign(design.name)"
                                            class="text-xs font-bold text-red-600 hover:text-red-700">删除</button>
                                </div>
                            </div>
                            <p class="mt-1 text-xs text-gray-500 leading-relaxed">{{ design.description }}</p>
                        </div>
                    </div>
                    <p v-else class="mt-3 text-xs text-gray-400">还没有设计音色。</p>
                </div>

            </details>
            <details class="media-fold">
                <summary>用录音克隆声音</summary>
                <!-- MiMo 音色克隆 -->
                <div class="generation-setting-card">
                    <p class="mb-3 text-xs text-gray-400 leading-relaxed">
                        上传有权使用的清晰人声，保存后自动选为默认音色。支持
                        <code class="px-1 rounded bg-gray-50">mp3</code> / <code class="px-1 rounded bg-gray-50">wav</code>，
                        Base64 后不超过 10 MB。样本会存进本机数据并随跨设备同步一起走，体积较大时请留意快照大小。
                    </p>
                    <div class="flex flex-wrap items-center gap-2">
                        <input v-model="ttsState.mimoCloneName" type="text" placeholder="音色名（例如：旁白样本）"
                            class="w-56 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                        <label class="px-3 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm cursor-pointer whitespace-nowrap">
                            {{ ttsState.mimoCloneBusy ? '读取中...' : (ttsState.mimoCloneFileName || '选择音频（mp3 / wav）') }}
                            <input type="file" accept=".mp3,.wav,audio/mpeg,audio/wav" class="hidden" @change="pickMimoCloneFile">
                        </label>
                        <button type="button" @click="addMimoVoiceClone"
                                class="px-3 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm whitespace-nowrap">
                            保存克隆音色
                        </button>
                    </div>
                    <div v-if="Array.isArray(settings.ttsMimoVoiceClones) && settings.ttsMimoVoiceClones.length" class="mt-3 space-y-1.5">
                        <div v-for="(clone, cloneIndex) in settings.ttsMimoVoiceClones" :key="'mimo-clone-' + cloneIndex"
                                class="flex items-center justify-between gap-2 rounded-xl border border-gray-100 bg-gray-50/70 px-3 py-2">
                            <span class="min-w-0 truncate text-sm font-medium text-gray-700">{{ clone.name }}</span>
                            <span class="min-w-0 flex-1 truncate text-xs text-gray-500">{{ clone.mime }}</span>
                            <button type="button" @click="removeMimoVoiceClone(clone.name)"
                                    class="flex-none text-xs font-bold text-red-600 hover:text-red-700">删除</button>
                        </div>
                    </div>
                    <p v-else class="mt-3 text-xs text-gray-400">还没有克隆音色。</p>
                </div>

            </details>
            <details class="media-fold">
                <summary>调整语气、情绪和语速</summary>
                <!-- MiMo 导演演绎 -->
                <div class="generation-setting-card">
                    <p class="mb-3 text-xs text-gray-400 leading-relaxed">
                        保留选中的音色，只改变说话方式。例如「低声耳语，放慢语速，句尾稍作停顿」。

                        角色名与角色卡一致时优先使用专属指导，其他角色使用通用指导。
                    </p>
                    <div class="flex flex-wrap items-center gap-2">
                        <input v-model="ttsState.mimoDirectionName" type="text" list="tts-mimo-characters" placeholder="角色名（与卡内写法一致）"
                            class="w-56 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                        <input v-model="ttsState.mimoDirectionHint" type="text" placeholder="补充要求（可选）：更冷、更喘、尾音带气声……"
                            class="flex-1 min-w-[14rem] bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-gray-700 text-sm focus:border-rose-400 focus:outline-none shadow-sm">
                        <button type="button" @click="generateMimoDirection" :disabled="ttsState.mimoGenerating === 'direction'"
                                class="px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-lg active:scale-95 transition-all shadow-sm disabled:opacity-40 whitespace-nowrap">
                            {{ ttsState.mimoGenerating === 'direction' ? '生成中...' : 'AI 生成导演演绎' }}
                        </button>
                        <button type="button" @click="addMimoDirection"
                                class="px-3 py-1.5 text-xs font-bold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg active:scale-95 transition-all shadow-sm whitespace-nowrap">
                            保存导演演绎
                        </button>
                    </div>
                    <textarea v-model="ttsState.mimoDirectionDraft" rows="4"
                            class="mt-2 w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                            placeholder="角色：……&#10;场景：……&#10;指导：语速极慢，句与句之间留出令人不安的空白……"></textarea>
                    <div v-if="Array.isArray(settings.ttsMimoDirections) && settings.ttsMimoDirections.length" class="mt-3 space-y-1.5">
                        <div v-for="(direction, directionIndex) in settings.ttsMimoDirections" :key="'mimo-direction-' + directionIndex"
                                class="rounded-xl border border-gray-100 bg-gray-50/70 px-3 py-2">
                            <div class="flex items-center justify-between gap-2">
                                <span class="min-w-0 truncate text-sm font-medium text-gray-700">{{ direction.name }}</span>
                                <div class="flex flex-none items-center gap-3">
                                    <button type="button" @click="ttsState.mimoDirectionName = direction.name; ttsState.mimoDirectionDraft = direction.direction"
                                            class="text-xs font-bold text-rose-600 hover:text-rose-700">编辑</button>
                                    <button type="button" @click="removeMimoDirection(direction.name)"
                                            class="text-xs font-bold text-red-600 hover:text-red-700">删除</button>
                                </div>
                            </div>
                            <p class="mt-1 whitespace-pre-wrap text-xs text-gray-500 leading-relaxed">{{ direction.direction }}</p>
                        </div>
                    </div>
                    <p v-else class="mt-3 text-xs text-gray-400">还没有角色专属的导演演绎。</p>
                    <label class="mt-4 block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">通用导演演绎（没有专属设定的角色与旁白使用）</label>
                    <textarea v-model="settings.ttsMimoDefaultDirection" rows="3"
                            class="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm"
                            placeholder="留空即可。若填写，会作为所有未单独设置角色的声线底稿。"></textarea>
                </div>

            </details>
            <details class="media-fold">
                <summary>MiMo 表演标记说明</summary>
                <!-- MiMo 表演标记用法 -->
                <div class="generation-setting-card bg-gradient-to-r from-rose-50/50 via-pink-50/40 to-fuchsia-50/40 border-rose-100">
                    <ul class="text-xs text-gray-600 leading-relaxed space-y-1">
                        <li><code class="px-1 rounded bg-white/70">[[voice:角色名|情绪]]『台词』[[/voice]]</code>：情绪是<span class="font-semibold">自然语言中文</span>，可以复合——「压抑的愤怒」「带着哽咽的笑意」「温柔但疲惫」。</li>
                        <li><code class="px-1 rounded bg-white/70">[[pause:0.5]]</code>：台词中间的停顿，秒数 0.1–10，会翻成 MiMo 的音频标签「（停顿0.5秒）」。</li>
                        <li><code class="px-1 rounded bg-white/70">[[sfx:叹气]]</code>：发声动作/语气词，翻成「（叹气）」。只写能发出声音的内容，不要写转身、坐下这类身体动作。</li>
                        <li>情绪写成「唱歌」就会启用唱歌模式（<code class="px-1 rounded bg-white/70">[[voice:冰糖|唱歌]]</code>），歌词要完整。</li>
                        <li>开启「显示语气词提示」后，正文会显示「（叹气）」。停顿和情绪标记始终隐藏。</li>
                    </ul>
                </div>
            </details>
        </div>
    </details>
    <datalist id="tts-mimo-characters">
        <option v-for="characterName in ttsMimoCharacterOptions" :key="'tts-mimo-char-' + characterName" :value="characterName"></option>
    </datalist>
    <details class="studio-fold">
        <summary><strong>朗读与输出</strong><span>朗读范围、分段和音频格式</span></summary>
        <div class="media-panel">
            <div class="media-grid">
                <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">文本语言</label>
                    <custom-select v-model="settings.ttsGsvTextLang" :options="ttsGsvLangOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
                <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">参考文本语言</label>
                    <custom-select v-model="settings.ttsGsvPromptLang" :options="ttsGsvLangOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
                <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">切分方式</label>
                    <custom-select v-model="settings.ttsGsvTextSplitMethod" :options="ttsGsvSplitOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
                <div v-if="settings.ttsProvider === 'gpt-sovits'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">媒体格式</label>
                    <custom-select v-model="settings.ttsGsvMediaType" :options="ttsGsvMediaTypeOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>

                <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">语速（{{ Number(settings.ttsMinimaxSpeed).toFixed(1) }}）</label>
                    <input v-model.number="settings.ttsMinimaxSpeed" type="range" min="0.5" max="2" step="0.1" class="w-full accent-rose-500">
                </div>
                <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">音量（{{ Number(settings.ttsMinimaxVol).toFixed(1) }}）</label>
                    <input v-model.number="settings.ttsMinimaxVol" type="range" min="0" max="10" step="0.1" class="w-full accent-rose-500">
                </div>
                <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">音调（{{ settings.ttsMinimaxPitch }}）</label>
                    <input v-model.number="settings.ttsMinimaxPitch" type="range" min="-12" max="12" step="1" class="w-full accent-rose-500">
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">-12 ~ 12，0 为原声。</p>
                </div>
                <div v-if="settings.ttsProvider === 'minimax'" class="generation-setting-card">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">音频格式</label>
                    <custom-select v-model="settings.ttsMinimaxFormat" :options="ttsMinimaxFormatOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                </div>
                <div v-if="settings.ttsProvider === 'mimo'" class="generation-setting-card md:col-span-2">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">输出格式</label>
                    <custom-select v-model="settings.ttsMimoFormat" :options="ttsMimoFormatOptions"
                            button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-rose-400 focus:ring-rose-100"
                            menu-class="text-sm">
                    </custom-select>
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">非流式调用用 WAV / MP3 即可；PCM16 仅在流式拼接时才有意义。</p>
                </div>
            </div>
            <!-- 朗读行为 -->
            <div class="generation-setting-card md:col-span-2">
                <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-3">朗读行为</label>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <label class="flex items-center justify-between gap-3 p-2.5 rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900">点朗读时自动播放</span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.ttsAutoPlay" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--rose"></div>
                        </div>
                    </label>
                    <label class="flex items-center justify-between gap-3 p-2.5 rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900">长句自动分段</span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.ttsSplitByParagraph" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--rose"></div>
                        </div>
                    </label>
                    <label class="flex items-center justify-between gap-3 p-2.5 rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900">过滤动作与括号</span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.ttsStripActions" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--rose"></div>
                        </div>
                    </label>
                    <label class="flex items-center justify-between gap-3 p-2.5 rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="flex flex-col">
                            <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900">显示语气词提示</span>
                            <span class="text-[11px] text-gray-400 mt-0.5">仅控制 [[sfx:轻笑]] 等表演提示的显示。语气词 [[tone:嗯]] 和拟声词 [[ono:砰]] 始终显示并朗读字音。</span>
                        </span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.ttsSfxVisible" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--rose"></div>
                        </div>
                    </label>
                    <label class="flex items-center justify-between gap-3 p-2.5 rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
                        <span class="text-sm font-medium text-gray-600 group-hover:text-gray-900">只念引号里的台词</span>
                        <div class="relative inline-flex flex-none items-center">
                            <input type="checkbox" v-model="settings.ttsReadDialogueOnly" class="settings-toggle-input sr-only">
                            <div class="settings-toggle settings-toggle--rose"></div>
                        </div>
                    </label>
                </div>
                <div class="mt-4">
                    <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">单次请求最大字符数</label>
                    <input v-model.number="settings.ttsMaxChars" type="number" min="60" max="5000" step="10"
                        class="w-full md:w-48 bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-rose-100 focus:border-rose-400 focus:outline-none transition-all shadow-sm">
                    <p class="mt-2 text-xs text-gray-400 leading-relaxed">超长正文会按句末标点切段，逐段合成后连续播放（NovelAI 官方单次上限约 1000 字）。</p>
                </div>
            </div>
        </div>
    </details>
</div>
`;
