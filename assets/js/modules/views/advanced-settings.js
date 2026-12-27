export default `
<div class="p-6 space-y-6 settings-collapse__content">
    <!-- Settings Toggles Grid -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label
            class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
            <span
                class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">使用封面背景</span>
            <div class="relative inline-flex flex-none items-center">
                <input type="checkbox" v-model="settings.useCharacterBackground"
                    class="settings-toggle-input sr-only">
                <div class="settings-toggle settings-toggle--indigo"></div>
            </div>
        </label>
        <label
            class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
            <span
                class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">沉浸模式</span>
            <div class="relative inline-flex flex-none items-center">
                <input type="checkbox" v-model="settings.immersiveMode" class="settings-toggle-input sr-only">
                <div class="settings-toggle settings-toggle--indigo"></div>
            </div>
        </label>
        <label
            class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
            <span
                class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">显示最新用量</span>
            <div class="relative inline-flex flex-none items-center">
                <input type="checkbox" v-model="settings.showLatestUsageBar" class="settings-toggle-input sr-only">
                <div class="settings-toggle settings-toggle--indigo"></div>
            </div>
        </label>
        <label
            class="flex items-center justify-between gap-3 p-3 text-left rounded-xl border-2 border-transparent hover:border-gray-100 hover:bg-gray-50 transition-all cursor-pointer group">
            <span
                class="text-sm font-medium text-gray-600 group-hover:text-gray-900 transition-colors">文风过滤</span>
            <div class="relative inline-flex flex-none items-center">
                <input type="checkbox" v-model="settings.styleFilterEnabled" class="settings-toggle-input sr-only">
                <div class="settings-toggle settings-toggle--indigo"></div>
            </div>
        </label>
    </div>

    <!-- Render Layer Limit Setting -->
    <div class="pt-6 border-t border-gray-100 mt-6">
        <h4 class="settings-section-heading">
            <svg class="w-4 h-4 mr-2 text-gray-400" fill="none" stroke="currentColor"
                viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                    d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4">
                </path>
            </svg>
            高级参数
        </h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <!-- Font Size Setting -->
            <div
                class="bg-gray-50/60 p-4 rounded-xl border border-gray-100 hover:bg-white hover:border-gray-200 hover:shadow-sm transition-all duration-200">
                <label
                    class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">对话字体大小</label>
                <custom-select v-model="settings.fontSize" :options="fontSizeOptions"
                    button-class="rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:border-indigo-400 focus:ring-indigo-100"
                    menu-class="text-sm">
                </custom-select>
            </div>
        </div>
    </div>

    <!-- Storage Management -->
    <div class="pt-6 border-t border-gray-100 mt-6">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
            <div>
                <h4 class="settings-section-heading !mb-0">
                    <svg class="w-4 h-4 mr-2 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                            d="M4 7c0 1.1 3.58 2 8 2s8-.9 8-2m-16 0c0-1.1 3.58-2 8-2s8 .9 8 2m-16 0v5c0 1.1 3.58 2 8 2s8-.9 8-2V7m-16 5v5c0 1.1 3.58 2 8 2s8-.9 8-2v-5">
                        </path>
                    </svg>
                    空间管理
                </h4>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <button type="button" @click="refreshStorageStats"
                    :disabled="storageStats.loading || storageStats.cleaning"
                    class="px-4 py-2.5 text-sm font-bold text-gray-600 bg-white border border-gray-200 rounded-xl shadow-sm hover:bg-gray-50 hover:shadow-md active:scale-95 transition-all disabled:opacity-40 disabled:shadow-none">
                    {{ storageStats.loading ? '统计中...' : (storageStats.hasMeasured ? '重新统计' : '统计') }}
                </button>
                <button type="button" @click="shrinkAvatars"
                    :disabled="storageStats.loading || storageStats.cleaning || avatarShrink.running"
                    class="px-4 py-2.5 text-sm font-bold text-primary-700 bg-white border border-primary-200 rounded-xl shadow-sm hover:bg-primary-50 hover:shadow-md active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none"
                    title="把角色卡头像压缩到适合展示的尺寸。头像原图（原始 PNG 立绘）是同步快照与内存占用的最大来源。">
                    {{ avatarShrink.running ? '压缩中...' : '压缩头像体积' }}
                </button>
                <button type="button" @click="cleanupUnusedStorage"
                    :disabled="storageStats.loading || storageStats.cleaning || storageStats.orphanedItems === 0"
                    class="px-4 py-2.5 text-sm font-bold text-red-600 bg-white border border-gray-200 rounded-xl shadow-sm hover:bg-red-50 hover:border-red-100 hover:shadow-md active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none">
                    {{ storageStats.cleaning ? '清理中...' : '清理无用残留（' + formatStorageSize(storageStats.orphanedBytes) + '）' }}
                </button>
            </div>
        </div>

        <div v-if="avatarShrink.done"
            class="rounded-xl border border-primary-100 bg-primary-50 px-4 py-3 text-sm text-primary-700 mb-4">
            上次头像压缩：处理 {{ avatarShrink.changed }} 张，
            {{ formatStorageSize(avatarShrink.beforeBytes) }} →
            {{ formatStorageSize(avatarShrink.afterBytes) }}（节省
            {{ formatStorageSize(Math.max(0, avatarShrink.beforeBytes - avatarShrink.afterBytes)) }}）
        </div>
        <div v-if="storageStats.error"
            class="rounded-xl border border-red-100 bg-red-50 px-4 py-3 text-sm text-red-600">
            {{ storageStats.error }}
        </div>
        <div v-else class="space-y-6">
            <div>
                <div class="flex items-center justify-between gap-3 mb-3 text-sm">
                    <span class="font-bold text-gray-600">网页存储空间</span>
                    <span class="font-semibold text-gray-500 whitespace-nowrap">
                        <span class="text-gray-700">{{ formatStorageSize(storageStats.usage) }}</span>
                        <span class="mx-1 text-gray-300">/</span>
                        <span>{{ storageStats.quota ? formatStorageSize(storageStats.quota) : '未知' }}</span>
                    </span>
                </div>
                <div class="h-3 rounded-full bg-gray-200 overflow-hidden">
                    <div class="h-full rounded-full bg-primary-500 transition-all duration-300"
                        :style="{ width: Math.min(100, Math.max(storageStats.usage ? 1 : 0, storageStats.quota ? storageStats.usage / storageStats.quota * 100 : 0)) + '%' }"></div>
                </div>
            </div>

            <div v-if="storageStats.categories.length"
                class="border-y border-gray-100 divide-y divide-gray-100">
                <div v-for="category in storageStats.categories" :key="category.key"
                    class="flex items-center justify-between gap-4 py-3.5 text-sm">
                    <div class="flex items-center min-w-0 text-gray-600">
                        <span class="w-1 h-5 rounded-full mr-3 flex-shrink-0"
                            :style="{ backgroundColor: category.color }"></span>
                        <span class="truncate">{{ category.label }}</span>
                    </div>
                    <span class="font-semibold text-gray-600 tabular-nums whitespace-nowrap">
                        {{ formatStorageSize(category.bytes) }}
                    </span>
                </div>
            </div>
        </div>
    </div>

    <!-- 桌面 / 手机应用安装（PWA） -->
    <div class="pt-6 border-t border-gray-100 mt-6">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
                <h4 class="settings-section-heading !mb-0">
                    <svg class="w-4 h-4 mr-2 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                            d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z">
                        </path>
                    </svg>
                    应用安装与离线壳（PWA）
                </h4>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    支持将 RP-Hub 添加到手机主屏幕或电脑桌面，以全屏独立应用运行，并由 Service Worker 缓存本地静态资源加快复访加载。
                </p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
                <span v-if="pwaState.standalone" class="px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold">
                    已以独立应用运行
                </span>
                <button v-else-if="pwaState.canInstall" type="button" @click="installPwaApp"
                    class="px-4 py-2 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-xs font-bold shadow-sm transition-all active:scale-95">
                    安装为应用
                </button>
                <span v-else class="px-3 py-1.5 rounded-xl bg-gray-100 text-gray-500 border border-gray-200 text-xs font-medium">
                    {{ pwaState.offlineReady ? '离线壳已就绪 · 可从浏览器菜单添加到主屏幕' : (pwaState.registered ? '正在准备离线缓存...' : '在 HTTPS 或 localhost 下可安装') }}
                </span>
            </div>
        </div>
    </div>

    <!-- 历史图缓存：条数上限（第 79 条） -->
    <div class="pt-6 border-t border-gray-100 mt-6">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-4">
            <div>
                <h4 class="settings-section-heading !mb-0">
                    <svg class="w-4 h-4 mr-2 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                            d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z">
                        </path>
                    </svg>
                    历史图缓存
                </h4>
                <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                    每张生成过的图在服务端 SQLite 中保留一条轻量索引（提示词 → 已归档图片短地址），打开页面时按需查询、无需全量同步进浏览器内存。
                    它是历史图<span class="font-bold text-gray-600">唯一的凭证</span>：
                    记录被淘汰之后，那张图就只能重新生成 —— 既花额度，画面也会变（种子不同）。
                    所以上限给得很宽，默认 2 万条。
                </p>
            </div>
            <div class="flex items-center gap-3 flex-shrink-0">
                <span class="text-xs text-gray-400 whitespace-nowrap">当前已存</span>
                <span class="text-sm font-bold text-gray-600 tabular-nums">{{ imageCacheEntryCount }}</span>
                <span class="text-xs text-gray-400">条</span>
            </div>
        </div>
        <div class="generation-setting-card">
            <label class="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">保留条数上限</label>
            <input v-model.lazy.number="settings.imageCacheMaxEntries" type="number" min="100" max="200000" step="100"
                class="w-full bg-white border border-gray-200 rounded-lg px-3 py-1.5 text-gray-700 text-sm focus:ring-2 focus:ring-teal-100 focus:border-teal-400 focus:outline-none transition-all shadow-sm">
            <p class="mt-2 text-xs text-gray-400 leading-relaxed">
                默认 20000 条，可设置 100 ~ 200000 条。服务端模式下，浏览器热缓存也使用这个上限，只按需加载图片索引。调小后优先淘汰最久未使用的记录，
                被淘汰的历史图将不再自动显示，只留一个「生成这张图」的框由你手动补。
            </p>
        </div>
    </div>

    <div v-if="serverAuth.enabled && serverAuth.user" class="generation-setting-card mt-3">
        <div class="flex items-center justify-between gap-3">
            <span class="text-sm font-bold text-gray-700">本机待归档 {{ imageArchiveStatus.total }} 张 · 已暂停 {{ imageArchiveStatus.failed }} 张</span>
            <button v-if="imageArchiveStatus.failed" type="button" @click="retryImageArchives"
                class="text-sm font-bold text-teal-700 hover:underline">重试上传</button>
        </div>
        <p v-if="imageArchiveStatus.error" class="mt-1 text-xs text-amber-700">{{ imageArchiveStatus.error }}</p>
        <p v-if="imageArchiveStatus.volatile" class="mt-1 text-xs text-red-600">有 {{ imageArchiveStatus.volatile }} 张图片尚未保存到本机，请勿刷新或关闭页面。</p>
        <p v-else-if="imageArchiveStatus.total" class="mt-1 text-xs text-gray-500">原图暂存在此浏览器中，上传成功后自动清理。重试不会重新生图。</p>
    </div>

    <!-- 服务端账号、多端实时同步、旧数据迁移与管理员后台 (Replaces Legacy Cross-Device Sync) -->
    <div v-if="serverAuth.enabled && serverAuth.user" class="pt-6 border-t border-gray-100 mt-6 space-y-6">
        <div class="flex flex-wrap items-start justify-between gap-4">
            <div>
                <h4 class="settings-section-heading !mb-0">
                    <svg class="w-4 h-4 mr-2 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5.121 17.804A13.937 13.937 0 0112 16c2.5 0 4.847.655 6.879 1.804M15 10a3 3 0 11-6 0 3 3 0 016 0zm6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                    </svg>
                    服务端账号与多端实时数据
                </h4>
                <p class="mt-2 text-xs text-gray-500 leading-relaxed">
                    已切换为 C/S 服务端架构：角色卡、聊天、记忆、设置与图片均按账号实时存盘并加密保护，手机与电脑登录同一账号即自动保持一致，无需手动全量同步。
                </p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <button type="button" @click="refreshServerAccountInfo({ includeAdmin: true })"
                    class="px-3 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-200 rounded-xl hover:bg-gray-50">
                    刷新账号状态
                </button>
                <button type="button" @click="logoutServerAccount"
                    class="px-3 py-2 text-xs font-semibold text-red-600 bg-white border border-red-200 rounded-xl hover:bg-red-50">
                    退出登录
                </button>
            </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div class="rounded-xl bg-gray-50 border border-gray-100 p-3">
                <div class="text-gray-400 font-bold mb-1">当前账号</div>
                <div class="font-bold text-gray-800 flex items-center gap-2">
                    <span>{{ serverAuth.user.displayName || serverAuth.user.username }}</span>
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold"
                        :class="serverAuth.user.role === 'admin' ? 'bg-indigo-100 text-indigo-700' : 'bg-gray-200 text-gray-700'">
                        {{ serverAuth.user.role === 'admin' ? '超级管理员' : '普通用户' }}
                    </span>
                </div>
                <div class="text-gray-400 font-mono mt-0.5">@{{ serverAuth.user.username }}</div>
            </div>
            <div class="rounded-xl bg-gray-50 border border-gray-100 p-3">
                <div class="text-gray-400 font-bold mb-1">多端实时推送（SSE）</div>
                <div class="font-bold" :class="!serverAuth.syncConflict && serverAuth.sseStatus === 'connected' ? 'text-emerald-600' : 'text-amber-600'">
                    {{ serverAuth.syncConflict ? '版本冲突，已暂停' : serverAuth.sseStatus === 'connected' ? '已连接（实时同步中）' : '重连中...' }}
                </div>
                <div class="text-gray-400 mt-0.5">在线会话：{{ serverAuth.sessions.length }} 台设备</div>
            </div>
            <div class="rounded-xl bg-gray-50 border border-gray-100 p-3">
                <div class="text-gray-400 font-bold mb-1">权限与存储配额</div>
                <div v-if="settings.acpEnabled" class="font-bold text-gray-800">
                    内置 ACP：{{ serverAuth.user.acpEnabled ? '已启用（独立隔离）' : '未启用' }}
                </div>
                <div class="text-gray-500 mt-0.5">{{ mediaUsageLabel(serverAuth.user) }}</div>
            </div>
        </div>

        <!-- 修改密码 -->
        <div class="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
            <div class="text-xs font-bold text-gray-700">修改登录密码</div>
            <div class="grid grid-cols-1 md:grid-cols-3 gap-2">
                <input v-model="serverAuth.passwordForm.currentPassword" type="password" placeholder="当前密码"
                    class="h-10 rounded-xl border border-gray-200 bg-gray-50 px-3 text-xs focus:bg-white focus:border-indigo-500 focus:outline-none">
                <input v-model="serverAuth.passwordForm.newPassword" type="password" placeholder="新密码（至少 6 位）"
                    class="h-10 rounded-xl border border-gray-200 bg-gray-50 px-3 text-xs focus:bg-white focus:border-indigo-500 focus:outline-none">
                <input v-model="serverAuth.passwordForm.confirmPassword" type="password" placeholder="确认新密码"
                    class="h-10 rounded-xl border border-gray-200 bg-gray-50 px-3 text-xs focus:bg-white focus:border-indigo-500 focus:outline-none">
            </div>
            <button type="button" @click="submitChangePassword"
                class="px-4 py-2 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white">
                保存新密码
            </button>
        </div>

        <!-- 活跃设备会话 -->
        <div v-if="serverAuth.sessions.length" class="rounded-xl border border-gray-200 bg-white p-4 space-y-2">
            <div class="text-xs font-bold text-gray-700">已登录设备</div>
            <div v-for="sess in serverAuth.sessions" :key="sess.id"
                class="flex items-center justify-between gap-2 py-1.5 border-b border-gray-100 last:border-0 text-xs">
                <div class="min-w-0">
                    <div class="font-medium text-gray-700 truncate">
                        {{ sess.deviceLabel || '浏览器设备' }}
                        <span v-if="sess.id === serverAuth.currentSessionId" class="ml-1 text-[10px] font-bold text-emerald-600">（当前设备）</span>
                    </div>
                    <div class="text-[11px] text-gray-400 font-mono">IP: {{ sess.ipAddress || '未知' }} · 登录于 {{ new Date(sess.createdAt).toLocaleString() }}</div>
                </div>
                <button v-if="sess.id !== serverAuth.currentSessionId" type="button" @click="revokeServerSession(sess.id)"
                    class="px-2.5 py-1 rounded-lg text-[11px] text-red-600 border border-red-200 hover:bg-red-50 shrink-0">
                    踢下线
                </button>
            </div>
        </div>

        <!-- 超级管理员后台 -->
        <admin-settings v-if="serverAuth.user.role === 'admin'" :key="serverAuth.user.id"
            @vue:mounted="refreshAdminPanel()"></admin-settings>
    </div>
</div>
`;
