// C/S 服务端多租户认证、设备会话与超级管理员后台控制器模块（ES Module）。

export const copyTextSafely = async (text) => {
    if (!text) return false;
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { }
    try {
        if (typeof document === 'undefined') return false;
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch {
        return false;
    }
};

export const formatMediaUsageLabel = (account) => {
    const quota = account?.storageQuotaMb;
    const limit = quota ? quota + ' MB' : '无限制';
    if (account?.storageUsedBytes == null) return '媒体配额 ' + limit;
    const mb = account.storageUsedBytes / 1048576;
    const used = mb > 0 && mb < 0.01 ? '< 0.01' : mb.toFixed(2);
    const remaining = quota ? Math.max(0, quota - mb).toFixed(2) + ' MB' : '无限制';
    return '媒体已用 ' + used + ' MB · 剩余 ' + remaining + (quota ? ' · 配额 ' + limit : '');
};

export const createServerAuthAdminController = ({
    Vue,
    serverClient,
    settings,
    selectedApiProvider,
    providerModelCache,
    enableServerStorage,
    showToast,
    isBootstrapped,
    activateServerSessionAndLoad,
    onSessionExpired,
    onAccountMismatch
}) => {
    const { reactive, computed } = Vue;

    const savedLoginUsername = (() => {
        try { return localStorage.getItem('rphub_saved_username') || ''; } catch { return ''; }
    })();

    const serverAuth = reactive({
        enabled: false,
        checked: false,
        showAuthGate: false,
        showPassword: false,
        mode: 'login', // 'login' | 'register'
        needsFirstAdmin: false,
        allowRegistration: false,
        user: null,
        currentSessionId: '',
        sessions: [],
        syncConflict: false,
        sseStatus: 'disconnected', // 'connected' | 'reconnecting' | 'disconnected'
        busy: false,
        error: '',
        form: { username: savedLoginUsername, displayName: '', password: '', confirmPassword: '', inviteCode: '', rememberMe: true },
        passwordForm: { currentPassword: '', newPassword: '', confirmPassword: '' },
        secretStatus: { top: {}, apiProviderKeys: {} }
    });

    const adminState = reactive({
        loading: false,
        users: [],
        invites: [],
        allowRegistration: false,
        activeAcpUsers: 0,
        cardvaultSyncKey: '',
        cardvaultSyncKeyDraft: '',
        showCardvaultSyncKey: false,
        savingCardvaultSyncKey: false,
        defaultStorageQuotaMb: 0,
        newUser: { username: '', displayName: '', password: '', role: 'user', acpEnabled: false, storageQuotaMb: '' },
        newInviteNote: ''
    });

    const syncSecretStatusFromServer = () => {
        const st = serverClient?.getSecretStatus?.();
        if (st) serverAuth.secretStatus = JSON.parse(JSON.stringify(st));
    };

    const currentProviderMaskedKey = computed(() => {
        if (!serverAuth.enabled) return '';
        const pid = String(settings.apiProviderId || selectedApiProvider.value?.id || '').trim();
        const entry = serverAuth.secretStatus?.apiProviderKeys?.[pid];
        return entry?.configured ? entry.masked : '';
    });

    const clearCurrentProviderSecret = async () => {
        const pid = String(settings.apiProviderId || selectedApiProvider.value?.id || '').trim();
        if (!pid || !serverAuth.enabled) return;
        try {
            await serverClient.clearSettingsSecret(`apiProviderKeys.${pid}`);
            syncSecretStatusFromServer();
            settings.apiKey = '';
            if (settings.apiProviderKeys) settings.apiProviderKeys[pid] = '';
            delete providerModelCache[pid];
            showToast('已清除该提供商的服务端加密密钥', 'success');
        } catch (error) {
            showToast(error?.message || '清除密钥失败', 'error');
        }
    };

    const refreshAdminPanel = async () => {
        if (serverAuth.user?.role !== 'admin') return;
        const owner = serverAuth.user.id;
        adminState.loading = true;
        try {
            const res = await serverClient.adminListUsers();
            if (serverAuth.user?.id !== owner || serverAuth.user.role !== 'admin') return;
            adminState.users = (res.users || []).map(u => ({ ...u, quotaDraft: u.storageQuotaMb }));
            adminState.defaultStorageQuotaMb = res.system?.defaultStorageQuotaMb ?? 0;
            adminState.invites = Array.isArray(res.invites) ? res.invites : [];
            adminState.allowRegistration = Boolean(res.system?.allowRegistration);
            adminState.activeAcpUsers = Number(res.system?.activeAcpUsers) || 0;
            adminState.cardvaultSyncKey = String(res.system?.cardvaultSyncApiKey || '');
            adminState.cardvaultSyncKeyDraft = adminState.cardvaultSyncKey;
        } catch (error) {
            showToast(error?.message || '加载管理员列表失败', 'error');
        } finally {
            adminState.loading = false;
        }
    };

    const refreshServerAccountInfo = async ({ includeAdmin = false } = {}) => {
        if (!serverAuth.enabled || !serverAuth.user) return;
        const owner = serverAuth.user.id;
        try {
            const me = await serverClient.fetchMe();
            if (serverAuth.user?.id !== owner) return;
            if (me.user?.id !== owner) {
                onAccountMismatch?.();
                return;
            }
            serverAuth.user = me.user;
            serverAuth.currentSessionId = me.currentSessionId || '';
            serverAuth.sessions = Array.isArray(me.sessions) ? me.sessions : [];
            serverAuth.allowRegistration = Boolean(me.system?.allowRegistration);
            if (includeAdmin && me.user.role === 'admin') await refreshAdminPanel();
        } catch (error) {
            if (error?.status === 401 && serverAuth.user?.id === owner) {
                serverAuth.user = null;
                serverAuth.showAuthGate = true;
                onSessionExpired?.();
            }
        }
    };

    const submitServerAuth = async () => {
        if (serverAuth.busy) return;
        const { username, displayName, password, confirmPassword, inviteCode, rememberMe } = serverAuth.form;
        if (!String(username || '').trim() || !String(password || '')) {
            serverAuth.error = '请填写用户名和密码';
            return;
        }
        const isRegister = serverAuth.mode === 'register' || serverAuth.needsFirstAdmin;
        if (isRegister && password !== confirmPassword) {
            serverAuth.error = '两次输入的密码不一致';
            return;
        }
        serverAuth.busy = true;
        serverAuth.error = '';
        try {
            const res = isRegister
                ? await serverClient.register({ username, displayName, password, inviteCode, rememberMe: Boolean(rememberMe) })
                : await serverClient.login({ username, password, rememberMe: Boolean(rememberMe) });
            try {
                if (rememberMe) localStorage.setItem('rphub_saved_username', String(username).trim());
                else localStorage.removeItem('rphub_saved_username');
            } catch { }
            // 过期后重新登录需要重新挂载整个工作区，不能复用已启动的旧账号。
            if (isBootstrapped?.()) {
                window.location.reload();
                return;
            }
            serverAuth.user = res.user;
            serverAuth.needsFirstAdmin = false;
            serverAuth.showAuthGate = false;
            serverAuth.showPassword = false;
            serverAuth.form.password = '';
            serverAuth.form.confirmPassword = '';
            serverAuth.form.inviteCode = '';
            await activateServerSessionAndLoad();
            showToast(isRegister ? `欢迎，${res.user.displayName || res.user.username}！` : `已登录：${res.user.displayName || res.user.username}`, 'success');
        } catch (error) {
            serverAuth.error = error?.message || '认证失败';
        } finally {
            serverAuth.busy = false;
        }
    };

    const logoutServerAccount = async () => {
        try { await serverClient.logout(); } catch { }
        serverClient.disconnectEvents();
        enableServerStorage(null);
        window.location.reload();
    };

    const submitChangePassword = async () => {
        const { currentPassword, newPassword, confirmPassword } = serverAuth.passwordForm;
        if (!currentPassword || !newPassword) {
            showToast('请填写当前密码和新密码', 'warning');
            return;
        }
        if (newPassword !== confirmPassword) {
            showToast('两次输入的新密码不一致', 'warning');
            return;
        }
        try {
            await serverClient.changePassword({ currentPassword, newPassword });
            serverAuth.passwordForm.currentPassword = '';
            serverAuth.passwordForm.newPassword = '';
            serverAuth.passwordForm.confirmPassword = '';
            showToast('密码已修改，其它设备已自动下线', 'success');
            await refreshServerAccountInfo();
        } catch (error) {
            showToast(error?.message || '修改密码失败', 'error');
        }
    };

    const revokeServerSession = async (sid) => {
        try {
            await serverClient.revokeSession(sid);
            showToast('已将该设备下线', 'success');
            await refreshServerAccountInfo();
        } catch (error) {
            showToast(error?.message || '操作失败', 'error');
        }
    };

    const adminToggleRegistration = async () => {
        try {
            const res = await serverClient.adminUpdateSystem({ allowRegistration: !adminState.allowRegistration });
            adminState.allowRegistration = Boolean(res.system?.allowRegistration);
            serverAuth.allowRegistration = adminState.allowRegistration;
            showToast(adminState.allowRegistration ? '已开启公开注册' : '已关闭公开注册', 'success');
        } catch (error) {
            showToast(error?.message || '更新注册开关失败', 'error');
        }
    };

    const adminCopyCardvaultSyncKey = async () => {
        const key = String(adminState.cardvaultSyncKey || '').trim();
        if (!key) {
            showToast('尚未生成同步密钥', 'warning');
            return;
        }
        const ok = await copyTextSafely(key);
        showToast(ok ? '已复制 CardVault 同步密钥' : '当前环境不支持自动复制，请显示后手动复制', ok ? 'success' : 'warning');
    };

    const adminSaveCardvaultSyncKey = async () => {
        const trimmed = String(adminState.cardvaultSyncKeyDraft || '').trim();
        if (trimmed.length < 12 || trimmed.length > 256) {
            showToast('同步密钥长度需为 12-256 位', 'warning');
            return;
        }
        adminState.savingCardvaultSyncKey = true;
        try {
            const res = await serverClient.adminUpdateSystem({ cardvaultSyncApiKey: trimmed });
            adminState.cardvaultSyncKey = String(res.system?.cardvaultSyncApiKey || trimmed);
            adminState.cardvaultSyncKeyDraft = adminState.cardvaultSyncKey;
            showToast('已保存 CardVault 同步密钥并立即生效', 'success');
        } catch (error) {
            showToast(error?.message || '保存同步密钥失败', 'error');
        } finally {
            adminState.savingCardvaultSyncKey = false;
        }
    };

    const adminRotateCardvaultSyncKey = async () => {
        if (!window.confirm('重置后旧密钥会立即失效，需要在 CardVault 中更新为新密钥，确定继续？')) {
            return;
        }
        adminState.savingCardvaultSyncKey = true;
        try {
            const res = await serverClient.adminUpdateSystem({ rotateCardvaultSyncKey: true });
            adminState.cardvaultSyncKey = String(res.system?.cardvaultSyncApiKey || '');
            adminState.cardvaultSyncKeyDraft = adminState.cardvaultSyncKey;
            const copied = await copyTextSafely(adminState.cardvaultSyncKey);
            showToast(copied ? '已重置同步密钥并复制到剪贴板' : '已重置同步密钥并立即生效', 'success');
        } catch (error) {
            showToast(error?.message || '重置同步密钥失败', 'error');
        } finally {
            adminState.savingCardvaultSyncKey = false;
        }
    };

    const adminCreateUserAccount = async () => {
        const u = adminState.newUser;
        if (!u.username.trim() || !u.password) {
            showToast('请填写新账号的用户名和初始密码', 'warning');
            return;
        }
        try {
            await serverClient.adminCreateUser({ ...u, storageQuotaMb: u.storageQuotaMb === '' ? undefined : u.storageQuotaMb });
            adminState.newUser.storageQuotaMb = '';
            adminState.newUser.username = '';
            adminState.newUser.displayName = '';
            adminState.newUser.password = '';
            showToast('账号创建成功', 'success');
            await refreshAdminPanel();
        } catch (error) {
            showToast(error?.message || '创建账号失败', 'error');
        }
    };

    const adminPatchUser = async (targetUser, patch) => {
        try {
            await serverClient.adminUpdateUser(targetUser.id, patch);
            showToast('账号状态已更新', 'success');
            if (targetUser.id === serverAuth.user?.id) await refreshServerAccountInfo({ includeAdmin: true });
            else await refreshAdminPanel();
        } catch (error) {
            showToast(error?.message || '更新账号失败', 'error');
        }
    };

    const adminResetUserPassword = async (targetUser) => {
        const nextPwd = window.prompt(`为账号「${targetUser.username}」设置新密码（至少 6 位）：`);
        if (!nextPwd) return;
        try {
            await serverClient.adminResetPassword(targetUser.id, nextPwd);
            showToast(`已重置 ${targetUser.username} 的密码并强制下线`, 'success');
        } catch (error) {
            showToast(error?.message || '重置密码失败', 'error');
        }
    };

    const adminGenerateInvite = async () => {
        try {
            const res = await serverClient.adminCreateInvite({ note: adminState.newInviteNote, expiresInHours: 72 });
            adminState.newInviteNote = '';
            if (res?.invite?.code) {
                await copyTextSafely(res.invite.code);
                showToast(`邀请码已生成并复制：${res.invite.code}`, 'success');
            }
            await refreshAdminPanel();
        } catch (error) {
            showToast(error?.message || '生成邀请码失败', 'error');
        }
    };

    const adminRevokeInvite = async (code) => {
        try {
            await serverClient.adminDeleteInvite(code);
            await refreshAdminPanel();
        } catch (error) {
            showToast(error?.message || '删除邀请码失败', 'error');
        }
    };

    return {
        serverAuth,
        adminState,
        syncSecretStatusFromServer,
        currentProviderMaskedKey,
        clearCurrentProviderSecret,
        mediaUsageLabel: formatMediaUsageLabel,
        refreshAdminPanel,
        refreshServerAccountInfo,
        submitServerAuth,
        logoutServerAccount,
        submitChangePassword,
        revokeServerSession,
        adminToggleRegistration,
        copyTextSafely,
        adminCopyCardvaultSyncKey,
        adminSaveCardvaultSyncKey,
        adminRotateCardvaultSyncKey,
        adminCreateUserAccount,
        adminPatchUser,
        adminResetUserPassword,
        adminGenerateInvite,
        adminRevokeInvite
    };
};
