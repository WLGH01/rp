export default `
<div class="rounded-2xl border border-teal-100 bg-teal-50/40 p-4 space-y-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-bold text-gray-800">Google Antigravity ACP Runtime</span>
                <span v-if="acpState.authenticated"
                    class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-700 border border-emerald-200">
                    已授权
                </span>
                <span v-else-if="acpState.status === 'unauthenticated'"
                    class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-700 border border-amber-200">
                    未登录
                </span>
                <span v-else-if="acpState.status === 'bridge_unauthorized'"
                    class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-700 border border-red-200">
                    桥接令牌未通过
                </span>
                <span v-else-if="acpState.status === 'binary_missing'"
                    class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-700 border border-red-200">
                    未检测到 agy CLI
                </span>
                <span v-else
                    class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-gray-100 text-gray-600 border border-gray-200">
                    {{ acpState.loading ? '检测中...' : '待检测' }}
                </span>
                <span v-if="acpState.tierName"
                    class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-white text-teal-700 border border-teal-200">
                    {{ acpState.tierName }}
                </span>
                <span v-if="acpState.runtimeName" class="text-[11px] font-mono text-gray-400">
                    {{ acpState.runtimeName }} {{ acpState.runtimeVersion }}
                </span>
            </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <button type="button" @click="refreshAcpStatus({ includeQuota: false, refresh: true })"
                :disabled="acpState.loading || acpState.authBusy"
                class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-gray-200 text-gray-700 hover:border-teal-300 hover:text-teal-700 transition-all disabled:opacity-50"
                title="仅检测连接与模型列表">
                {{ acpState.loading ? '检测中...' : '刷新状态' }}
            </button>
            <button type="button" @click="openUsageConsoleTab('control')"
                class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-teal-200 text-teal-700 hover:bg-teal-50 transition-all"
                title="前往「工具 → ACP 控制台」管理会话、尾注去重、长会话总结、提示词编排与诊断日志">
                ACP 控制台 →
            </button>
        </div>
    </div>

    <!-- 连接方式选择 -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
        <button type="button" @click="setAcpConnectionMode('local')"
            :class="['p-2.5 rounded-xl border-2 text-left transition-all', settings.acpConnectionMode !== 'remote' ? 'bg-white border-teal-500 shadow-sm' : 'bg-white/60 border-gray-200 hover:border-teal-200']">
            <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-bold text-gray-800">本机 / 容器内置</span>
                <span v-if="settings.acpConnectionMode !== 'remote'" class="text-[10px] font-bold text-teal-600">当前</span>
            </div>
            <p class="text-[11px] text-gray-400 mt-0.5">使用当前服务内置 agy</p>
        </button>
        <button type="button" @click="setAcpConnectionMode('remote')"
            :class="['p-2.5 rounded-xl border-2 text-left transition-all', settings.acpConnectionMode === 'remote' ? 'bg-white border-teal-500 shadow-sm' : 'bg-white/60 border-gray-200 hover:border-teal-200']">
            <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-bold text-gray-800">电脑端局域网桥接</span>
                <span v-if="settings.acpConnectionMode === 'remote'" class="text-[10px] font-bold text-teal-600">当前</span>
            </div>
            <p class="text-[11px] text-gray-400 mt-0.5">连接电脑端已登录的 agy</p>
        </button>
    </div>

    <!-- 桥接配置 -->
    <div v-if="settings.acpConnectionMode === 'remote'" class="rounded-xl bg-white/90 border border-teal-100 p-3 space-y-2.5">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div>
                <label class="block text-[11px] font-bold text-gray-600 mb-1">桥接地址</label>
                <input v-model="settings.acpRemoteUrl" type="text"
                    class="w-full h-9 bg-gray-50/70 border border-gray-200 rounded-lg px-3 text-gray-800 font-mono text-xs focus:bg-white focus:border-teal-500 focus:outline-none placeholder-gray-400"
                    placeholder="http://192.168.1.50:8791/v1/acp">
            </div>
            <div>
                <label class="block text-[11px] font-bold text-gray-600 mb-1">访问令牌（可选）</label>
                <input v-model="settings.acpRemoteToken" type="password"
                    class="w-full h-9 bg-gray-50/70 border border-gray-200 rounded-lg px-3 text-gray-800 font-mono text-xs focus:bg-white focus:border-teal-500 focus:outline-none placeholder-gray-400"
                    placeholder="留空表示无需令牌">
            </div>
        </div>
        <p class="text-[11px] text-gray-400">
            电脑运行 <code class="font-mono text-teal-700">node tools/acp-bridge.mjs</code> 后填入局域网地址并点击「刷新状态」。
        </p>
        <div v-if="acpMixedContentWarning" class="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] text-amber-800">
            HTTPS 页面无法直连 HTTP 局域网地址，请改用 HTTP 访问或反代为相对路径（如 <code class="font-mono">/acp-desktop/v1/acp</code>）。
        </div>
    </div>

    <!-- 本机路径 -->
    <div v-else>
        <label class="block text-[11px] font-bold text-gray-500 mb-1">本地路径</label>
        <input v-model="settings.acpEndpoint" type="text"
            class="w-full h-9 bg-white border border-gray-200 rounded-lg px-3 text-gray-700 font-mono text-xs focus:border-teal-500 focus:outline-none placeholder-gray-400"
            placeholder="/api/v1/acp">
    </div>

    <div v-if="acpState.error" class="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
        {{ acpState.error }}
    </div>

    <label class="flex items-center justify-between gap-3 rounded-xl bg-white/85 border border-teal-100 px-3 py-2.5 cursor-pointer select-none"
        title="关闭时记忆总结、Tag 查询、UI 模板提取、TTS 助手等辅助任务不走 ACP，可降低风控风险">
        <div class="flex items-center gap-2 min-w-0">
            <span class="text-xs font-semibold text-gray-700">允许辅助任务使用 ACP</span>
            <span class="text-[11px] text-gray-400">建议关闭</span>
        </div>
        <div class="relative inline-flex flex-none items-center">
            <input v-model="settings.acpAllowAuxTasks" type="checkbox" class="settings-toggle-input sr-only">
            <div class="settings-toggle settings-toggle--teal"></div>
        </div>
    </label>

    <p class="text-[11px] text-gray-500 leading-relaxed">
        会话保鲜策略、尾注语义去重、长会话归档、三层提示词编排、官方额度与诊断日志已统一整合至
        <button type="button" @click="openUsageConsoleTab('control')" class="font-semibold text-teal-700 hover:underline">工具 → ACP 控制台</button>。
    </p>

    <div class="flex flex-col sm:flex-row sm:flex-wrap gap-2 sm:items-center min-w-0">
        <form @submit.prevent="saveAcpProxy($event.currentTarget)" class="w-full space-y-2">
            <label class="flex items-center justify-between gap-2 text-xs font-semibold text-gray-700">
                启用 agy 代理 · {{ acpState.proxyProtocol ? acpState.proxyProtocol.toUpperCase() + (acpState.proxyEnabled ? ' 已开启' : ' 已关闭') : '未配置' }}
                <span class="relative">
                    <input type="checkbox" role="switch" aria-label="启用 agy 代理" class="settings-toggle-input sr-only" :checked="acpState.proxyEnabled"
                        :disabled="!acpState.proxyProtocol || acpState.proxyBusy || acpState.authBusy || !!acpState.pendingLoginSessionId"
                        @change="$event.target.checked = acpState.proxyEnabled; saveAcpProxy($event.target.form, 'toggle')">
                    <span class="settings-toggle settings-toggle--teal block"></span>
                </span>
            </label>
            <p class="text-[11px] text-gray-500">首次保存即开启。开启时代理失败将阻止请求，关闭后保留地址和密码。浏览器授权页使用浏览器网络。</p>
            <label class="block text-xs font-semibold text-gray-700">代理地址
                <input class="mt-1 w-full rounded-xl border border-gray-200 px-3 py-2 text-xs" name="proxy" type="password" autocomplete="new-password" placeholder="http://主机:端口 或 socks5://用户:密码@主机:端口">
            </label>
            <button type="submit" :disabled="acpState.proxyBusy || acpState.authBusy" class="text-xs font-bold text-teal-700">保存代理</button>
            <button type="button" @click="saveAcpProxy($event.target.form, 'clear')" :disabled="acpState.proxyBusy || acpState.authBusy" class="ml-3 text-xs text-gray-600">清除配置</button>
        </form>
        <p class="w-full text-xs text-amber-700">每次登录前都会清除当前用户的 agy 凭据、会话和用量记录，取消登录也无法恢复。普通聊天和代理设置保留。</p>
        <select v-model="acpState.selectedAuthMethod"
            class="h-10 w-full sm:w-auto max-w-full min-w-0 truncate rounded-xl border border-gray-200 bg-white px-3 text-xs font-medium text-gray-700 focus:border-teal-500 focus:outline-none">
            <option v-if="!acpState.authMethods.length" value="oauth-personal">使用 Google 个人账号登录</option>
            <option v-for="method in acpState.authMethods" :key="method.id" :value="method.id">
                {{ getAcpAuthMethodLabel(method) }}
            </option>
        </select>
        <button type="button" @click="startAcpLogin({ forceCodeFlow: false })"
            :disabled="acpState.authBusy || acpState.status === 'binary_missing'"
            class="h-10 w-full sm:w-auto max-w-full px-4 rounded-xl text-xs font-bold bg-teal-600 hover:bg-teal-700 text-white shadow-sm transition-all active:scale-95 disabled:opacity-50">
            {{ acpState.authBusy ? '授权中...' : (acpState.authenticated ? '清理并重新登录' : '登录 Google Antigravity') }}
        </button>
        <button v-if="!acpState.authenticated" type="button" @click="startAcpLogin({ forceCodeFlow: true })"
            :disabled="acpState.authBusy || acpState.status === 'binary_missing'"
            class="h-10 w-full sm:w-auto max-w-full px-3 rounded-xl text-xs font-semibold bg-white border border-teal-200 text-teal-700 hover:bg-teal-50 transition-all disabled:opacity-50"
            title="适用于 Unraid / Docker / SSH 等没有本地桌面浏览器的环境">
            授权码方式登录（Docker / 无浏览器）
        </button>
        <button v-if="acpState.authenticated" type="button" @click="logoutAcp"
            :disabled="acpState.authBusy"
            class="h-10 w-full sm:w-auto max-w-full px-4 rounded-xl text-xs font-semibold bg-white border border-red-200 text-red-600 hover:bg-red-50 transition-all disabled:opacity-50">
            退出登录
        </button>
    </div>

    <!-- 无界面 / Docker 官方授权码两步引导（自动在无浏览器环境触发） -->
    <div v-if="acpState.pendingAuthUrl" class="rounded-xl bg-white border-2 border-teal-300 p-4 space-y-3 shadow-sm">
        <div class="flex items-start justify-between gap-2">
            <div>
                <div class="text-xs font-bold text-teal-800">Google 官方授权码登录（适用于 Unraid / Docker 无浏览器环境）</div>
                <p class="text-[11px] text-gray-500 mt-1">{{ acpState.pendingAuthMessage }}</p>
            </div>
            <button type="button" @click="cancelAcpLogin"
                class="text-xs text-gray-400 hover:text-gray-600 px-2 py-1">
                取消
            </button>
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <a :href="acpState.pendingAuthUrl" target="_blank" rel="noopener noreferrer"
                class="inline-flex items-center h-9 px-3.5 rounded-lg text-xs font-bold bg-teal-600 hover:bg-teal-700 text-white shadow-sm transition-all">
                1. 打开 Google 官方授权页
            </a>
            <button type="button" @click="copyAcpAuthUrl"
                class="inline-flex items-center h-9 px-3 rounded-lg text-xs font-semibold bg-gray-50 hover:bg-gray-100 border border-gray-200 text-gray-700 transition-all">
                复制授权链接
            </button>
        </div>
        <div class="space-y-1.5">
            <label class="block text-[11px] font-bold text-gray-600">2. 粘贴授权完成后页面显示的授权码（或完整回调 URL）：</label>
            <div class="flex flex-col sm:flex-row gap-2">
                <input v-model="acpState.pendingAuthInput" type="text"
                    @keydown.enter.prevent="completeAcpLogin"
                    class="flex-1 h-10 bg-gray-50 border border-gray-200 rounded-xl px-3 text-gray-800 font-mono text-xs focus:bg-white focus:border-teal-500 focus:outline-none placeholder-gray-400"
                    placeholder="粘贴 Google 官方授权码或回调 URL">
                <button type="button" @click="completeAcpLogin"
                    :disabled="acpState.authBusy || !acpState.pendingAuthInput.trim()"
                    class="h-10 px-4 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm transition-all disabled:opacity-50 shrink-0">
                    {{ acpState.authBusy ? '验证中...' : '提交完成授权' }}
                </button>
            </div>
        </div>
    </div>
</div>
`;
