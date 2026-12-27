export default `
<div class="rounded-2xl border-2 border-indigo-200 bg-indigo-50/30 p-4 space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
            <div class="text-sm font-bold text-indigo-900">超级管理员后台（多租户账号与安全）</div>
            <div class="text-[11px] text-gray-500">每个账号数据完全隔离。<span v-if="settings.acpEnabled">内置 ACP 严格按账号独立授权，严禁多号共享同一 Google 订阅。</span></div>
        </div>
        <button type="button" @click="adminToggleRegistration"
            class="px-3 py-1.5 rounded-xl text-xs font-bold border transition-all"
            :class="adminState.allowRegistration ? 'bg-amber-50 border-amber-300 text-amber-800' : 'bg-white border-gray-200 text-gray-700'">
            公开注册：{{ adminState.allowRegistration ? '已开启（点击关闭）' : '已关闭（防刷注册）' }}
        </button>
    </div>

    <!-- CardVault 仓库同步密钥 -->
    <div class="rounded-xl bg-white border border-indigo-100 p-3 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
                <div class="text-xs font-bold text-gray-800">CardVault 角色卡仓库同步密钥</div>
                <div class="text-[11px] text-gray-500">在 CardVault「双端同步中心 → RP-Hub 服务端」填入本站地址与该密钥；修改或重置后立即生效，无需重启容器。</div>
            </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <input v-model="adminState.cardvaultSyncKeyDraft"
                :type="adminState.showCardvaultSyncKey ? 'text' : 'password'"
                placeholder="rph_sync_..."
                class="flex-1 min-w-[200px] h-9 rounded-lg border border-gray-200 px-3 text-xs font-mono focus:border-indigo-500 focus:outline-none">
            <button type="button" @click="adminState.showCardvaultSyncKey = !adminState.showCardvaultSyncKey"
                class="h-9 px-3 rounded-lg border border-gray-200 text-xs text-gray-700 hover:bg-gray-50">
                {{ adminState.showCardvaultSyncKey ? '隐藏' : '显示' }}
            </button>
            <button type="button" @click="adminCopyCardvaultSyncKey"
                class="h-9 px-3 rounded-lg border border-indigo-200 text-xs font-semibold text-indigo-700 hover:bg-indigo-50">
                复制密钥
            </button>
            <button type="button" @click="adminSaveCardvaultSyncKey"
                :disabled="adminState.savingCardvaultSyncKey || !adminState.cardvaultSyncKeyDraft || adminState.cardvaultSyncKeyDraft.trim() === adminState.cardvaultSyncKey"
                class="h-9 px-3.5 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white">
                保存密钥
            </button>
            <button type="button" @click="adminRotateCardvaultSyncKey"
                :disabled="adminState.savingCardvaultSyncKey"
                class="h-9 px-3 rounded-lg border border-amber-200 text-xs font-semibold text-amber-700 hover:bg-amber-50 disabled:opacity-50">
                随机重置
            </button>
        </div>
    </div>

    <!-- 邀请码 -->
    <div class="rounded-xl bg-white border border-indigo-100 p-3 space-y-2">
        <div class="flex flex-wrap items-center gap-2">
            <input v-model="adminState.newInviteNote" type="text" placeholder="邀请码备注（如：朋友昵称）"
                class="flex-1 min-w-[160px] h-9 rounded-lg border border-gray-200 px-3 text-xs focus:border-indigo-500 focus:outline-none">
            <button type="button" @click="adminGenerateInvite"
                class="h-9 px-3.5 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white">
                生成一次性邀请码（72h）
            </button>
        </div>
        <div v-if="adminState.invites.length" class="space-y-1 max-h-36 overflow-y-auto">
            <div v-for="inv in adminState.invites" :key="inv.code"
                class="flex items-center justify-between gap-2 text-xs py-1 border-b border-gray-50 last:border-0">
                <div class="font-mono text-gray-700">
                    <span>{{ inv.code }}</span>
                    <span v-if="inv.note" class="ml-2 font-sans text-gray-400">{{ inv.note }}</span>
                    <span v-if="inv.usedAt" class="ml-2 font-sans text-emerald-600">已由 {{ inv.usedByUsername }} 使用</span>
                </div>
                <button v-if="!inv.usedAt" type="button" @click="adminRevokeInvite(inv.code)"
                    class="text-[11px] text-red-500 hover:underline">
                    撤销
                </button>
            </div>
        </div>
    </div>

    <!-- 手动创建账号 -->
    <div class="rounded-xl bg-white border border-indigo-100 p-3 space-y-2">
        <div class="text-xs font-bold text-gray-700">手动创建新账号</div>
        <label class="flex flex-wrap items-center gap-2 text-xs text-gray-600">
            媒体配额（MB）
            <input v-model.number="adminState.newUser.storageQuotaMb" type="number" min="0" step="1" inputmode="numeric"
                :placeholder="'默认 ' + (adminState.defaultStorageQuotaMb || '无限制')"
                class="w-32 h-9 rounded-lg border border-gray-200 px-2 bg-white">
            留空使用默认值，0 表示无限制
        </label>
        <div class="grid grid-cols-1 md:grid-cols-4 gap-2">
            <input v-model="adminState.newUser.username" type="text" placeholder="用户名（3-32位）"
                class="h-9 rounded-lg border border-gray-200 px-3 text-xs focus:border-indigo-500 focus:outline-none">
            <input v-model="adminState.newUser.displayName" type="text" placeholder="昵称（可选）"
                class="h-9 rounded-lg border border-gray-200 px-3 text-xs focus:border-indigo-500 focus:outline-none">
            <input v-model="adminState.newUser.password" type="password" placeholder="初始密码（至少6位）"
                class="h-9 rounded-lg border border-gray-200 px-3 text-xs focus:border-indigo-500 focus:outline-none">
            <button type="button" @click="adminCreateUserAccount"
                class="h-9 px-3 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white">
                创建账号
            </button>
        </div>
    </div>

    <!-- 用户列表 -->
    <div class="rounded-xl bg-white border border-indigo-100 p-3 space-y-2">
        <div class="text-xs font-bold text-gray-700">账号列表（共 {{ adminState.users.length }} 个）</div>
        <p class="text-xs text-gray-500">媒体配额包含头像、生图和参考图原图。填 0 表示无限制。调低配额会限制新增文件，已有文件保留。</p>
        <div class="space-y-2">
            <div v-for="u in adminState.users" :key="u.id"
                class="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-gray-100 last:border-0 text-xs">
                <div class="min-w-0">
                    <span class="font-bold text-gray-800">{{ u.displayName || u.username }}</span>
                    <span class="ml-1 font-mono text-gray-400">@{{ u.username }}</span>
                    <span class="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold"
                        :class="u.status === 'active' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-600'">
                        {{ u.status === 'active' ? '正常' : '已禁用' }}
                    </span>
                    <span v-if="u.role === 'admin'" class="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700">管理员</span>
                    <span v-if="settings.acpEnabled && u.acpEnabled" class="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700">内置ACP</span>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                    <button v-if="settings.acpEnabled" type="button" @click="adminPatchUser(u, { acpEnabled: !u.acpEnabled })"
                        class="px-2 py-1 rounded-lg border text-[11px] hover:bg-gray-50"
                        :class="u.acpEnabled ? 'border-teal-200 text-teal-700' : 'border-gray-200 text-gray-500'">
                        {{ u.acpEnabled ? '关闭内置ACP' : '开启内置ACP' }}
                    </button>
                    <button type="button" @click="adminPatchUser(u, { status: u.status === 'active' ? 'disabled' : 'active' })"
                        class="px-2 py-1 rounded-lg border text-[11px]"
                        :class="u.status === 'active' ? 'border-amber-200 text-amber-700 hover:bg-amber-50' : 'border-emerald-200 text-emerald-700 hover:bg-emerald-50'">
                        {{ u.status === 'active' ? '禁用' : '启用' }}
                    </button>
                    <button type="button" @click="adminResetUserPassword(u)"
                        class="px-2 py-1 rounded-lg border border-gray-200 text-[11px] text-gray-600 hover:bg-gray-50">
                        重置密码
                    </button>
                </div>
                <div class="w-full flex flex-wrap items-center gap-2 text-gray-600">
                    <span class="mr-auto">{{ mediaUsageLabel(u) }}</span>
                    <label class="flex items-center gap-1">配额（MB）
                        <input v-model.number="u.quotaDraft" type="number" min="0" step="1" inputmode="numeric"
                            :aria-label="u.username + ' 媒体配额（MB）'" class="w-24 h-9 rounded-lg border border-gray-200 px-2 bg-white">
                    </label>
                    <button type="button" @click="adminPatchUser(u, { storageQuotaMb: u.quotaDraft })"
                        :disabled="adminState.loading || u.quotaDraft === u.storageQuotaMb || u.quotaDraft === ''"
                        class="h-9 rounded-lg px-3 bg-teal-600 text-white disabled:opacity-40">保存配额</button>
                </div>
            </div>
        </div>
    </div>
</div>
`;
