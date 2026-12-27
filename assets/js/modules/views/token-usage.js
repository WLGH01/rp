const { ref, computed, watch, reactive, nextTick, onBeforeUnmount } = Vue;
const { PaginationControls, SettingsHelp, SettingsPageHeader } = window.RPHubComponents;

export default {
    components: { PaginationControls, SettingsHelp, SettingsPageHeader },
    props: {
        show: Boolean,
        historyLength: { type: Number, default: 0 },
        naiTimings: { type: Array, default: () => [] },
        filter: { type: String, default: 'all' },
        chatScope: { type: String, default: 'all' },
        hasCurrentChat: { type: Boolean, default: false },
        modelFilter: { type: String, default: 'all' },
        showModelFilter: Boolean,
        modelFilterLabel: { type: String, default: '全部模型' },
        modelFilterOptions: { type: Array, default: () => [] },
        modelBreakdown: { type: Array, default: () => [] },
        chatBreakdown: { type: Array, default: () => [] },
        trend: { type: Object, default: () => ({ granularity: 'day', buckets: [], peakBucket: null }) },
        timeFilter: { type: String, default: 'all' },
        showTimeFilter: Boolean,
        timeFilterLabel: { type: String, default: '' },
        timeFilterOptions: { type: Array, default: () => [] },
        stats: { type: Object, default: () => ({}) },
        filteredCount: { type: Number, default: 0 },
        records: { type: Array, default: () => [] },
        page: { type: Number, default: 1 },
        pageCount: { type: Number, default: 1 },
        helpTopic: { type: String, default: '' },
        consoleTab: { type: String, default: 'overview' },
        mode: { type: String, default: 'all' }, // 'all' | 'usage' | 'acp-console'
        defaultRolloverPrompt: { type: String, default: '' },
        acpState: { type: Object, default: () => ({}) },
        acpCacheFreshness: { type: Object, default: () => ({}) },
        latestAcpBody: { type: Object, default: null },
        acpSettings: { type: Object, default: () => ({}) },
        acpRolloverStats: { type: Object, default: () => ({}) },
        acpRolloverBusy: { type: Boolean, default: false },
        isAcpActive: { type: Boolean, default: false },
        formatAggregate: { type: Function, required: true },
        formatCount: { type: Function, required: true },
        formatTime: { type: Function, required: true },
        getCategory: { type: Function, required: true },
        getUncachedInput: { type: Function, required: true },
        getCacheHitRate: { type: Function, default: () => null },
        formatCacheHitRate: { type: Function, default: (v) => (Number.isFinite(v) ? `${v.toFixed(1)}%` : '—') },
        classifyProvider: { type: Function, default: () => 'openai' },
        formatQuotaReset: { type: Function, default: () => '' },
        formatShortClock: { type: Function, default: () => '' }
    },
    emits: [
        'menu', 'clear', 'update:filter', 'update:chat-scope', 'update:model-filter', 'update:show-model-filter',
        'update:time-filter', 'update:show-time-filter',
        'update:page', 'update:help-topic', 'update:console-tab',
        'refresh-acp-quota', 'refresh-acp-usage', 'refresh-acp-status', 'refresh-acp-sessions',
        'reconnect-acp', 'reset-acp-session', 'toggle-fresh-acp-chat', 'set-acp-session-policy', 'set-acp-trailing-dedup',
        'update:acp-body-enabled', 'update:acp-body-target', 'update:acp-trailing-interval', 'update:acp-compat-prefill', 'toggle-acp-keepalive-now',
        'update:acp-auto-rollover', 'update:acp-rollover-interval', 'update:acp-rollover-keep', 'update:acp-rollover-prompt',
        'run-acp-rollover', 'edit-acp-rollover', 'undo-acp-rollover',
        'inspect-acp-prompt', 'close-acp-prompt-inspector',
        'refresh-acp-prompt-layers', 'save-acp-prompt-layers', 'toggle-acp-tail-trigger',
        'refresh-acp-logs', 'clear-acp-logs', 'toggle-acp-debug', 'copy-acp-report',
        'update:acp-log-level', 'update:acp-log-category'
    ],
    setup(props, { emit }) {
        const consoleTabs = Object.freeze([
            { id: 'overview', label: '用量概览' },
            { id: 'details', label: '调用明细' },
            { id: 'images', label: '生图耗时' },
            { id: 'control', label: '控制中心' },
            { id: 'prompts', label: '提示词编排' },
            { id: 'logs', label: '诊断日志' }
        ]);
        const visibleTabs = computed(() => {
            if (props.mode === 'usage') return consoleTabs.slice(0, 3);
            if (props.mode === 'acp-console') return consoleTabs.slice(3);
            return consoleTabs;
        });
        const activeConsoleTab = computed(() => {
            const list = visibleTabs.value;
            return list.some(t => t.id === props.consoleTab) ? props.consoleTab : (list[0]?.id || 'overview');
        });
        const showUsageFilters = computed(() => ['overview', 'details'].includes(activeConsoleTab.value));
        const seconds = ms => ms == null ? '—' : (ms / 1000).toFixed(2) + ' 秒';
        const timingProvider = ref('');
        const timingRows = computed(() => props.naiTimings.filter(row =>
            !timingProvider.value || (row.provider || 'Nai2API') === timingProvider.value));
        const naiStats = computed(() => {
            const rows = timingRows.value.filter(row => row.ok);
            const average = key => seconds(rows.length ? rows.reduce((sum, row) => sum + row[key], 0) / rows.length : null);
            return { count: rows.length, generation: average('generationMs'), download: average('downloadMs') };
        });
        const rankingMode = ref('model'); // 'model' | 'chat'
        const rankingSort = ref('tokens'); // 'tokens' | 'speed' | 'calls'
        const expandedRecordId = ref('');
        const expandedLogId = ref('');
        // 5 秒原地二次点击确认器（零 window.confirm）
        const armedAction = ref('');
        let armedTimer = null;
        const armOrExecute = (actionKey, fn) => {
            if (armedAction.value === actionKey) {
                clearTimeout(armedTimer);
                armedAction.value = '';
                fn();
                return;
            }
            clearTimeout(armedTimer);
            armedAction.value = actionKey;
            armedTimer = setTimeout(() => {
                if (armedAction.value === actionKey) armedAction.value = '';
            }, 5000);
        };
        const sortBreakdownList = (list) => {
            const arr = Array.isArray(list) ? list.slice() : [];
            if (rankingSort.value === 'speed') {
                return arr.sort((a, b) => (b.stats?.avgTokensPerSec || 0) - (a.stats?.avgTokensPerSec || 0));
            }
            if (rankingSort.value === 'calls') {
                return arr.sort((a, b) => (b.stats?.requests || 0) - (a.stats?.requests || 0));
            }
            return arr.sort((a, b) => (b.stats?.totalTokens || 0) - (a.stats?.totalTokens || 0));
        };
        const sortedModelBreakdown = computed(() => sortBreakdownList(props.modelBreakdown));
        const sortedChatBreakdown = computed(() => sortBreakdownList(props.chatBreakdown));

        // 提示词检视器当前选中的回合索引
        const inspectorTurnIndex = ref(0);
        const inspectorTurns = computed(() => Array.isArray(props.acpState?.promptInspector?.data?.turns) ? props.acpState.promptInspector.data.turns : []);
        const activeInspectorTurn = computed(() => {
            const turns = inspectorTurns.value;
            if (!turns.length) return null;
            const idx = Math.max(0, Math.min(turns.length - 1, inspectorTurnIndex.value));
            return turns[idx];
        });
        watch(() => props.acpState?.promptInspector?.data, (data) => {
            const len = Array.isArray(data?.turns) ? data.turns.length : 0;
            inspectorTurnIndex.value = len > 0 ? len - 1 : 0;
        });
        const copyPlainText = async (text) => {
            try {
                await navigator.clipboard.writeText(String(text || ''));
            } catch (_) { }
        };

        // 三层提示词编排添加/编辑弹窗状态
        const promptEditor = reactive({
            open: false,
            section: 'agents', // 'agents' | 'systemPrompt' | 'tail'
            editId: '',
            name: '',
            content: ''
        });
        const clonePromptLayersConfig = () => {
            const src = props.acpState?.promptLayers?.config || {};
            return {
                version: 1,
                agents: Array.isArray(src.agents) ? src.agents.map(i => ({ ...i })) : [],
                systemPrompt: Array.isArray(src.systemPrompt) ? src.systemPrompt.map(i => ({ ...i })) : [],
                tail: {
                    mode: src.tail?.mode || 'off',
                    intervalTurns: Number(src.tail?.intervalTurns) || 5,
                    refs: Array.isArray(src.tail?.refs) ? src.tail.refs.map(r => ({ ...r })) : [],
                    ownItems: Array.isArray(src.tail?.ownItems) ? src.tail.ownItems.map(i => ({ ...i })) : []
                }
            };
        };
        const getSectionList = (cfg, section) => (section === 'tail' ? cfg.tail.ownItems : cfg[section]);
        const openPromptItemEditor = (section, item = null) => {
            promptEditor.section = section;
            promptEditor.editId = item?.id || '';
            promptEditor.name = item?.name || '';
            promptEditor.content = item?.content || '';
            promptEditor.open = true;
        };
        const savePromptItemEditor = () => {
            const name = String(promptEditor.name || '').trim();
            const content = String(promptEditor.content || '').trim();
            if (!name || !content) return;
            const cfg = clonePromptLayersConfig();
            const list = getSectionList(cfg, promptEditor.section);
            if (promptEditor.editId) {
                const target = list.find(i => i.id === promptEditor.editId);
                if (target) {
                    target.name = name;
                    target.content = content;
                }
            } else {
                list.push({ id: `pl_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 6)}`, name, content, enabled: true });
            }
            promptEditor.open = false;
            emit('save-acp-prompt-layers', cfg);
        };
        const togglePromptLayerItem = (section, id) => {
            const cfg = clonePromptLayersConfig();
            const item = getSectionList(cfg, section).find(i => i.id === id);
            if (!item) return;
            item.enabled = !item.enabled;
            emit('save-acp-prompt-layers', cfg);
        };
        const deletePromptLayerItem = (section, id) => {
            const cfg = clonePromptLayersConfig();
            const list = getSectionList(cfg, section);
            const idx = list.findIndex(i => i.id === id);
            if (idx >= 0) list.splice(idx, 1);
            if (section !== 'tail') {
                cfg.tail.refs = cfg.tail.refs.filter(r => !(r.source === section && r.itemId === id));
            }
            emit('save-acp-prompt-layers', cfg);
        };
        const movePromptLayerItem = (section, id, delta) => {
            const cfg = clonePromptLayersConfig();
            const list = getSectionList(cfg, section);
            const idx = list.findIndex(i => i.id === id);
            const next = idx + delta;
            if (idx < 0 || next < 0 || next >= list.length) return;
            const [item] = list.splice(idx, 1);
            list.splice(next, 0, item);
            emit('save-acp-prompt-layers', cfg);
        };
        const isPromptItemReferenced = (source, itemId) => {
            const refs = props.acpState?.promptLayers?.config?.tail?.refs || [];
            return refs.some(r => r.source === source && r.itemId === itemId);
        };
        const togglePromptItemRef = (source, itemId) => {
            const cfg = clonePromptLayersConfig();
            const idx = cfg.tail.refs.findIndex(r => r.source === source && r.itemId === itemId);
            if (idx >= 0) cfg.tail.refs.splice(idx, 1);
            else cfg.tail.refs.push({ source, itemId, style: 'anchor' });
            emit('save-acp-prompt-layers', cfg);
        };
        const toggleTailRefStyle = (source, itemId) => {
            const cfg = clonePromptLayersConfig();
            const refItem = cfg.tail.refs.find(r => r.source === source && r.itemId === itemId);
            if (!refItem) return;
            refItem.style = refItem.style === 'full' ? 'anchor' : 'full';
            emit('save-acp-prompt-layers', cfg);
        };
        const setTailTriggerMode = (mode) => {
            const cfg = clonePromptLayersConfig();
            cfg.tail.mode = mode;
            emit('save-acp-prompt-layers', cfg);
        };
        const setTailIntervalTurns = (val) => {
            const cfg = clonePromptLayersConfig();
            const n = Math.max(2, Math.min(50, Math.round(Number(val) || 5)));
            cfg.tail.intervalTurns = n;
            emit('save-acp-prompt-layers', cfg);
        };
        const resolveRefTitle = (refItem) => {
            const cfg = props.acpState?.promptLayers?.config || {};
            const list = refItem.source === 'systemPrompt' ? (cfg.systemPrompt || []) : (cfg.agents || []);
            const found = list.find(i => i.id === refItem.itemId);
            return found ? `${found.name}${found.enabled ? '' : '（已停用）'}` : '已删除条目';
        };
        const sessionPolicyOptions = Object.freeze([
            { value: 'sticky', label: '常规增量（推荐）', desc: '历史中的系统注记内容和顺序不变时，允许注入位置随对话移动。前置设定或已确认的历史内容改变时重建会话。' },
            { value: 'auto_clean', label: '严格校验', desc: '在常规增量基础上，额外校验历史中系统注记的位置。注记移动到其他楼层也会重建会话。' },
            { value: 'stateless', label: '每轮无状态（实验）', desc: '每轮新建会话并重发当前完整上下文，适合排查会话复用问题，输入用量可能增加。' }
        ]);
        const trailingDedupOptions = Object.freeze([
            { value: 'off', label: '关闭' },
            { value: 'balanced', label: '平衡（推荐）' },
            { value: 'full', label: '完全去重' }
        ]);
        const tailModeOptions = Object.freeze([
            { value: 'off', label: '关闭' },
            { value: 'every', label: '每轮' },
            { value: 'interval', label: '隔 N 轮' },
            { value: 'manual', label: '仅手动' }
        ]);
        const filterOptions = Object.freeze([
            { value: 'all', label: '全部', position: '' },
            { value: 'chat', label: '主对话', position: 'is-position-2' },
            { value: 'memory', label: '记忆系统', position: 'is-position-3' },
            { value: 'variables', label: '变量分析', position: 'is-position-4' }
        ]);
        const logLevelOptions = Object.freeze([
            { value: 'all', label: '全部' },
            { value: 'error', label: '错误' },
            { value: 'warn', label: '警告+' },
            { value: 'info', label: '信息' },
            { value: 'debug', label: 'Debug' }
        ]);
        const logCategoryOptions = Object.freeze([
            { value: 'all', label: '全部分类' },
            { value: 'turn', label: '对话轮次' },
            { value: 'diff', label: '增量/分片' },
            { value: 'session', label: '会话管理' },
            { value: 'quota', label: '额度查询' },
            { value: 'auth', label: '授权登录' },
            { value: 'guard', label: '安全护栏' },
            { value: 'error', label: '异常报错' },
            { value: 'system', label: '系统事件' }
        ]);
        // The meter splits the total into tokens sent fresh, tokens the cache served and tokens returned.
        const parts = computed(() => [
            { key: 'input', label: '输入', value: props.stats.inputTokens, reports: props.stats.inputTokensReports },
            { key: 'cache', label: '缓存', value: props.stats.cacheReadTokens, reports: props.stats.cacheReadTokensReports },
            { key: 'output', label: '输出', value: props.stats.outputTokens, reports: props.stats.outputTokensReports }
        ]);
        const total = computed(() => parts.value.reduce((sum, part) => sum + (part.value || 0), 0));
        const totalReports = computed(() => parts.value.reduce((sum, part) => sum + (part.reports || 0), 0));
        const trendMaxTokens = computed(() => {
            const buckets = Array.isArray(props.trend?.buckets) ? props.trend.buckets : [];
            let max = 0;
            for (const b of buckets) {
                if ((b?.totalTokens || 0) > max) max = b.totalTokens;
            }
            return max;
        });
        const showAcpConsoleCard = computed(() => (
            props.isAcpActive
            || Boolean(props.acpState?.authenticated)
            || Boolean(props.acpState?.lastSessionId)
            || (Array.isArray(props.acpState?.quota) && props.acpState.quota.length > 0)
            || (props.stats?.acpCalls || 0) > 0
        ));
        const contextUsagePercent = computed(() => {
            const ctx = props.acpState?.lastContextUsage;
            if (!ctx || !(Number(ctx.size) > 0)) return null;
            return Math.min(100, Math.max(0, Math.round((Number(ctx.used || 0) / Number(ctx.size)) * 1000) / 10));
        });
        const formatDuration = (value) => {
            if (!Number.isFinite(value)) return '';
            if (value < 1000) return `${Math.round(value)}ms`;
            return `${Number((value / 1000).toFixed(1))}s`;
        };
        const formatOutputSpeed = (record) => {
            if (Number.isFinite(record?.tokensPerSec) && record.tokensPerSec > 0) {
                return `${record.tokensPerSec.toFixed(1)} tok/s`;
            }
            if (record?.isStream !== true
                || !Number.isFinite(record?.durationMs) || record.durationMs <= 0
                || !Number.isFinite(record?.outputCharacters) || record.outputCharacters <= 0) return '';
            return `${Math.round(record.outputCharacters * 1000 / record.durationMs)} 字/s`;
        };
        const formatBytes = (bytes) => {
            if (!Number.isFinite(bytes) || bytes <= 0) return '—';
            if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
            if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
            return `${bytes} B`;
        };
        const formatRecreateReason = (reason) => {
            const map = {
                reuse: '前缀一致 · 增量复用',
                first_turn: '首轮对话 · 新建会话',
                reset: '手动重置 / 换新会话',
                stateless: '每轮无状态 · 新建会话',
                system_changed: '系统设定变更 · 重建会话',
                history_diverged: '历史编辑/重抽分叉 · 重建会话',
                image_config_changed: '生图配置变更 · 重建会话',
                session_expired: '会话过期 · 自动重建'
            };
            return map[String(reason || '')] || (reason || '—');
        };
        const getLocalDayKey = (ts) => {
            const d = new Date(Number(ts));
            if (Number.isNaN(d.getTime())) return '';
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        };
        const formatDayDividerLabel = (ts) => {
            const key = getLocalDayKey(ts);
            if (!key) return '';
            const now = new Date();
            const todayKey = getLocalDayKey(now.getTime());
            const yesterday = new Date(now);
            yesterday.setDate(now.getDate() - 1);
            const yesterdayKey = getLocalDayKey(yesterday.getTime());
            if (key === todayKey) return '今天';
            if (key === yesterdayKey) return '昨天';
            return key.slice(5);
        };
        const groupedRecords = computed(() => {
            const list = Array.isArray(props.records) ? props.records : [];
            const todayKey = getLocalDayKey(Date.now());
            let prevKey = '';
            return list.map((record, idx) => {
                const dayKey = getLocalDayKey(record?.timestamp);
                const showDivider = Boolean(dayKey && ((idx === 0 && dayKey !== todayKey) || (prevKey && dayKey !== prevKey)));
                if (dayKey) prevKey = dayKey;
                return {
                    record,
                    dayDivider: showDivider ? formatDayDividerLabel(record?.timestamp) : ''
                };
            });
        });
        const getCacheHitTier = (rate) => {
            if (!Number.isFinite(rate)) return 'none';
            if (rate >= 70) return 'high';
            if (rate >= 30) return 'mid';
            return 'low';
        };
        const getCategoryProviderLabel = (kind) => {
            if (kind === 'acp') return 'ACP';
            if (kind === 'deepseek') return 'DeepSeek';
            return 'OpenAPI';
        };
        const toggleModelBreakdownFilter = (item) => {
            const isSelected = props.modelFilter === item.key || (props.modelFilter === '__current__' && item.isCurrent);
            return isSelected ? 'all' : item.key;
        };
        const toggleExpandedRecord = (id) => {
            expandedRecordId.value = expandedRecordId.value === id ? '' : id;
        };
        const toggleExpandedLog = (id) => {
            expandedLogId.value = expandedLogId.value === id ? '' : id;
        };
        const formatClockFull = (ts) => {
            const d = new Date(Number(ts));
            if (Number.isNaN(d.getTime())) return '—';
            return d.toLocaleTimeString('zh-CN', { hour12: false });
        };
        const formatLogLevelLabel = (level) => {
            const map = { error: '错误', warn: '警告', info: '信息', debug: 'Debug' };
            return map[String(level || 'info')] || '信息';
        };
        const formatLogCategoryLabel = (cat) => {
            const found = logCategoryOptions.find(o => o.value === cat);
            return found ? found.label : (cat || '系统');
        };
        return {
            consoleTabs,
            naiStats, seconds, timingProvider, timingRows,
            visibleTabs,
            activeConsoleTab,
            showUsageFilters,
            rankingMode,
            rankingSort,
            sortedModelBreakdown,
            sortedChatBreakdown,
            expandedRecordId,
            expandedLogId,
            armedAction,
            armOrExecute,
            inspectorTurnIndex,
            inspectorTurns,
            activeInspectorTurn,
            copyPlainText,
            promptEditor,
            openPromptItemEditor,
            savePromptItemEditor,
            togglePromptLayerItem,
            deletePromptLayerItem,
            movePromptLayerItem,
            isPromptItemReferenced,
            togglePromptItemRef,
            toggleTailRefStyle,
            setTailTriggerMode,
            setTailIntervalTurns,
            resolveRefTitle,
            sessionPolicyOptions,
            trailingDedupOptions,
            tailModeOptions,
            filterOptions,
            logLevelOptions,
            logCategoryOptions,
            showAcpConsoleCard,
            contextUsagePercent,
            trendMaxTokens,
            groupedRecords,
            formatDuration,
            formatOutputSpeed,
            formatBytes,
            formatRecreateReason,
            getCacheHitTier,
            formatClockFull,
            formatLogLevelLabel,
            formatLogCategoryLabel,
            formatQuota: quota => `¥${(Math.trunc(quota / 500000 * 10000) / 10000).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`,
            getCategoryProviderLabel,
            formatApiCost: window.RPHubUtils.formatApiCost,
            recordCost: record => {
                const quote = window.RPHubUtils.estimateApiCost(record);
                return quote ? window.RPHubUtils.formatApiCost(quote) : '';
            },
            getProviderBadgeLabel: (record) => getCategoryProviderLabel(props.classifyProvider(record)),
            parts,
            toggleModelBreakdownFilter,
            toggleExpandedRecord,
            toggleExpandedLog,
            total,
            totalReports,
            typeLabels: Object.fromEntries(filterOptions.map(option => [option.value, option.label]))
        };
    },
    template: `
        <div v-if="show" class="usage-page" :class="mode === 'acp-console' ? 'space-y-4' : 'management-view'">
            <settings-page-header v-if="mode !== 'acp-console'" :title="mode === 'usage' ? '用量统计' : '用量与控制台'" @menu="$emit('menu')">
                <template #icon>
                    <svg class="w-6 h-6 md:w-7 md:h-7 mr-2 text-primary-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 19V9m5 10V5m5 14v-7m5 7V3M3 21h18"></path>
                    </svg>
                </template>
                <button v-if="historyLength > 0 && showUsageFilters" @click="$emit('clear')" class="settings-icon-button text-red-600"
                    title="清空记录" aria-label="清空 Token 用量记录">
                    <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
                    </svg>
                </button>
            </settings-page-header>

            <div v-if="showUsageFilters" class="usage-categories segmented-switch segmented-switch--compact segmented-switch--four">
                <div class="segmented-switch__indicator" :class="filterOptions.find(option => option.value === filter)?.position"></div>
                <button v-for="option in filterOptions" :key="option.value" type="button"
                    @click="$emit('update:filter', option.value)" class="segmented-switch__option"
                    :class="{ 'is-active': filter === option.value }">{{ option.label }}</button>
            </div>

            <div class="usage-toolbar">
                <div class="usage-console-tabs" role="tablist" :aria-label="mode === 'acp-console' ? 'ACP 控制台视图' : '用量统计视图'">
                    <button v-for="tab in visibleTabs" :key="tab.id" type="button" role="tab"
                        :aria-selected="activeConsoleTab === tab.id"
                        class="usage-console-tab"
                        :class="{ 'is-active': activeConsoleTab === tab.id }"
                        @click="$emit('update:console-tab', tab.id)">
                        <span>{{ tab.label }}</span>
                        <span v-if="tab.id === 'details' && filteredCount > 0" class="usage-console-tab__badge">{{ filteredCount }}</span>
                        <span v-if="tab.id === 'logs' && acpState.diagnosticErrorCount > 0" class="usage-console-tab__badge is-error">{{ acpState.diagnosticErrorCount }}</span>
                    </button>
                </div>
                <div v-if="showUsageFilters" class="usage-toolbar__filters">
                    <button v-if="hasCurrentChat" type="button"
                        @click="$emit('update:chat-scope', chatScope === 'current' ? 'all' : 'current')"
                        class="usage-range-button flex-none"
                        :class="{ 'is-filtered': chatScope === 'current' }"
                        :title="chatScope === 'current' ? '当前仅显示正在聊天的角色/分支，点击切换全部聊天' : '当前显示全部聊天，点击仅看当前聊天'">
                        {{ chatScope === 'current' ? '当前聊天' : '全部聊天' }}
                    </button>
                    <div class="token-usage-model-filter-container relative flex-none">
                        <button type="button"
                            @click="$emit('update:show-model-filter', !showModelFilter); $emit('update:show-time-filter', false)"
                            class="usage-range-button usage-model-button"
                            :class="{ 'is-filtered': modelFilter !== 'all' }"
                            :title="modelFilterLabel"
                            aria-label="按模型筛选 Token 记录" :aria-expanded="showModelFilter">
                            <svg fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">
                                <rect x="4" y="4" width="16" height="16" rx="3"></rect>
                                <path d="M9 9h6v6H9z"></path>
                            </svg>
                            <span class="usage-model-button__label">{{ modelFilterLabel }}</span>
                        </button>
                        <transition name="dropdown">
                            <div v-if="showModelFilter" class="usage-range-menu usage-model-menu" role="menu">
                                <button v-for="option in modelFilterOptions" :key="option.value" type="button" role="menuitemradio"
                                    :aria-checked="modelFilter === option.value" :class="{ 'is-active': modelFilter === option.value }"
                                    @click="$emit('update:model-filter', option.value); $emit('update:show-model-filter', false)">
                                    <span class="usage-range-menu__text">
                                        <span class="truncate">{{ option.label }}</span>
                                        <small v-if="option.sublabel" class="usage-range-menu__sub">{{ option.sublabel }}</small>
                                    </span>
                                    <span class="usage-range-menu__right">
                                        <span v-if="Number.isFinite(option.count)" class="usage-range-menu__count">{{ option.count }}</span>
                                        <svg v-if="modelFilter === option.value" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">
                                            <path d="M5 13l4 4L19 7"></path>
                                        </svg>
                                    </span>
                                </button>
                            </div>
                        </transition>
                    </div>
                    <div class="token-usage-time-filter-container relative flex-none">
                        <button type="button"
                            @click="$emit('update:show-time-filter', !showTimeFilter); $emit('update:show-model-filter', false)"
                            class="usage-range-button"
                            aria-label="筛选 Token 记录时间范围" :aria-expanded="showTimeFilter">
                            <svg fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" viewBox="0 0 24 24" aria-hidden="true">
                                <circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>
                            </svg>
                            {{ timeFilter === 'all' ? '全部时间' : timeFilterLabel }}
                        </button>
                        <transition name="dropdown">
                            <div v-if="showTimeFilter" class="usage-range-menu" role="menu">
                                <button v-for="option in timeFilterOptions" :key="option.value" type="button" role="menuitemradio"
                                    :aria-checked="timeFilter === option.value" :class="{ 'is-active': timeFilter === option.value }"
                                    @click="$emit('update:time-filter', option.value); $emit('update:show-time-filter', false)">
                                    {{ option.label }}
                                    <svg v-if="timeFilter === option.value" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">
                                        <path d="M5 13l4 4L19 7"></path>
                                    </svg>
                                </button>
                            </div>
                        </transition>
                    </div>
                </div>
            </div>

            <template v-if="activeConsoleTab === 'images'">
                <div class="list-heading">
                    <h3>生图耗时 · 本机最近 7 天</h3>
                    <select v-model="timingProvider" aria-label="筛选生图服务" class="rounded-lg border px-2 py-1 text-sm bg-transparent">
                        <option value="">全部服务</option>
                        <option>NovelAI</option><option>Langbai</option><option>Nai2API</option>
                    </select>
                </div>
                <section class="summary-card" aria-label="生图耗时">
                    <dl class="summary-facts">
                        <div><dt>成功下载</dt><dd>{{ naiStats.count }}<small>张</small></dd></div>
                        <div><dt>平均生成</dt><dd>{{ naiStats.generation }}</dd></div>
                        <div><dt>平均下载</dt><dd>{{ naiStats.download }}</dd></div>
                    </dl>
                    <p class="mt-3 text-xs leading-relaxed text-gray-500">生成含排队和重试。NovelAI 和 Langbai 按收到响应头分隔生成与下载。Nai2API 的生成含轮询，下载含等待原图响应。均值仅统计成功图片，不含归档。</p>
                </section>
                <div class="list-heading"><h3>最近记录</h3><span>所有服务共保留 200 条</span></div>
                <ol v-if="timingRows.length" class="list-card">
                    <li v-for="(row, index) in timingRows" :key="row.at + '-' + index" class="px-4 py-3 text-sm tabular-nums">
                        <div class="flex flex-wrap justify-between gap-1 text-xs text-gray-500">
                            <time>{{ row.provider || 'Nai2API' }} · {{ new Date(row.at).toLocaleString() }}</time>
                            <span>{{ row.ok ? (row.bytes / 1048576).toFixed(2) + ' MiB' : '下载未完成' }}</span>
                        </div>
                        <div class="flex flex-wrap gap-x-5 mt-1 font-semibold">
                            <span>生成 {{ seconds(row.generationMs) }}</span><span>下载 {{ seconds(row.downloadMs) }}</span>
                        </div>
                        <div v-if="row.ok && row.waitMs != null" class="mt-1 text-xs text-gray-500">
                            等待响应 {{ seconds(row.waitMs) }} · 接收原图 {{ seconds(row.downloadMs - row.waitMs) }}
                        </div>
                    </li>
                </ol>
                <p v-else class="text-center text-sm text-gray-500 py-6">使用 NovelAI、Langbai 或 Nai2API 生成新图后，耗时会显示在这里。</p>
            </template>
            <!-- ==================== Tab 1: 用量概览 ==================== -->
            <template v-if="activeConsoleTab === 'overview'">
                <section class="summary-card" aria-label="用量概览">
                    <dl class="summary-facts">
                        <div>
                            <dt>
                                总用量
                                <settings-help topic="totalTokens" :open-topic="helpTopic" label="查看总用量说明" icon-class=""
                                    @toggle="$emit('update:help-topic', $event)">
                                    汇总当前类型和时间筛选范围内，输入 Token（包括缓存读取）与输出 Token 的总和。
                                </settings-help>
                            </dt>
                            <dd>{{ formatAggregate(total, totalReports) }}<small>tokens</small></dd>
                        </div>
                        <div><dt>请求</dt><dd>{{ filteredCount }}<small>次</small></dd></div>
                        <div><dt>缓存命中率</dt><dd>{{ formatCacheHitRate(stats.cacheHitRate) }}</dd></div>
                    </dl>
                    <div v-if="stats.costs?.length" class="usage-kpi-row">
                        <div v-for="cost in stats.costs" :key="cost.provider" class="usage-kpi-chip flex-wrap">
                            <span class="usage-kpi-chip__label">{{ cost.provider }} 费用</span>
                            <strong class="usage-kpi-chip__val">{{ cost.priced ? formatApiCost(cost) : '—' }}</strong>
                            <span class="usage-kpi-chip__label">{{ cost.priced }} 次已计价<span v-if="cost.skipped"> · {{ cost.skipped }} 次未计价</span></span>
                        </div>
                        <details class="usage-cost-help"><summary>计价说明</summary><p>OpenRouter 优先采用接口返回的美元费用。其余按已收录的文本价估算（2026-12-19），历史记录按此价表重算。未报告缓存按未命中计，估算不含免费额度、工具及存储费。</p></details>
                    </div>
                    <div class="usage-kpi-row">
                        <div class="usage-kpi-chip">
                            <span class="usage-kpi-chip__label">平均首字</span>
                            <span class="usage-kpi-chip__val">{{ stats.avgTtftMs !== null && stats.avgTtftMs !== undefined ? formatDuration(stats.avgTtftMs) : '—' }}</span>
                        </div>
                        <div class="usage-kpi-chip">
                            <span class="usage-kpi-chip__label">平均速度</span>
                            <span class="usage-kpi-chip__val">{{ stats.avgTokensPerSec ? stats.avgTokensPerSec.toFixed(1) + ' tok/s' : '—' }}</span>
                        </div>
                        <div v-if="stats.reasoningTokensReports" class="usage-kpi-chip">
                            <span class="usage-kpi-chip__label">思考 Token</span>
                            <span class="usage-kpi-chip__val">{{ formatAggregate(stats.reasoningTokens || 0, stats.reasoningTokensReports || 0) }}</span>
                        </div>
                        <div v-if="acpSettings.acpEnabled !== false && stats.acpReuseRate != null" class="usage-kpi-chip">
                            <span class="usage-kpi-chip__label">ACP 复用率</span>
                            <span class="usage-kpi-chip__val">{{ stats.acpReuseRate !== null && stats.acpReuseRate !== undefined ? stats.acpReuseRate.toFixed(1) + '%' : '—' }}</span>
                        </div>
                    </div>
                    <div class="usage-meter" aria-hidden="true">
                        <span v-for="part in parts" :key="part.key" :class="'usage-tone--' + part.key" :style="{ flexGrow: part.value || 0 }"></span>
                    </div>
                    <ul class="usage-legend">
                        <li v-for="part in parts" :key="part.key">
                            <i class="usage-swatch" :class="'usage-tone--' + part.key"></i>{{ part.label }}<b>{{ formatAggregate(part.value, part.reports) }}</b>
                        </li>
                        <li v-if="(stats.cacheWriteTokens || 0) > 0">
                            <i class="usage-swatch usage-tone--write"></i>缓存写入<b>{{ formatAggregate(stats.cacheWriteTokens, stats.cacheWriteTokensReports) }}</b>
                        </li>
                    </ul>
                </section>

                <section v-if="acpSettings.acpEnabled !== false && (latestAcpBody || acpSettings.acpBodyEnabled)" class="usage-acp-card" aria-label="正文字数">
                    <div class="usage-acp-card__head">
                        <strong>当前聊天 · 上轮 ACP 正文字数</strong>
                        <span v-if="latestAcpBody">{{ formatCount(latestAcpBody.bodyHan) }} 汉字
                            <small v-if="latestAcpBody.bodyTarget">（目标 {{ latestAcpBody.bodyTarget }}）</small>
                        </span>
                        <span v-else>暂无记录</span>
                    </div>
                </section>

                <!-- ACP 状态、缓存保鲜估算与官方额度卡 -->
                <details v-if="acpSettings.acpEnabled !== false && showAcpConsoleCard" class="usage-acp-card">
                    <summary>ACP 缓存与额度 <span v-if="acpState.freshnessHint?.message || acpState.quotaError">⚠</span></summary>
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <span class="usage-provider-tag usage-provider-tag--acp">ACP</span>
                            <span v-if="acpState.tierName" class="usage-acp-pill">{{ acpState.tierName }}</span>
                            <span v-if="acpState.lastSessionId" class="usage-acp-pill" :class="acpState.lastSessionReused ? 'is-reused' : 'is-fresh'">
                                #{{ acpState.lastSessionId.slice(0, 8) }} · {{ acpState.lastSessionReused ? '增量复用' : '新会话' }}
                            </span>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button" @click="$emit('refresh-acp-usage')" title="刷新缓存保鲜与上下文统计">
                                刷新缓存状态
                            </button>
                            <span v-if="acpState.quotaCooldownNotice" class="usage-acp-pill">{{ acpState.quotaCooldownNotice }}</span>
                            <button type="button" class="usage-range-button" :disabled="acpState.quotaLoading || acpState.authBusy"
                                @click="$emit('refresh-acp-quota')" title="手动调用一次 agy usage 查询官方剩余额度">
                                {{ acpState.quotaLoading ? '查询中...' : (acpState.quota && acpState.quota.length ? '刷新额度' : '查询官方额度') }}
                            </button>
                        </div>
                    </div>

                    <div v-if="acpState.freshnessHint && acpState.freshnessHint.message" class="usage-acp-freshness-banner">
                        <span>⚠ {{ acpState.freshnessHint.message }}</span>
                    </div>

                    <div class="usage-acp-meters">
                        <!-- 缓存保鲜度（方案 C） -->
                        <div class="usage-acp-subcard">
                            <div class="usage-acp-subcard__row">
                                <span class="usage-acp-subcard__label">前缀缓存保鲜估算</span>
                                <span class="usage-acp-freshness-badge" :class="'is-' + (acpCacheFreshness.state || 'unknown')">
                                    {{ acpCacheFreshness.stateText || '待标定' }}
                                </span>
                            </div>
                            <div class="usage-acp-bar">
                                <span class="usage-acp-bar__fill" :class="'is-' + (acpCacheFreshness.state || 'unknown')"
                                    :style="{ width: (acpCacheFreshness.percent || 0) + '%' }"></span>
                            </div>
                            <div class="usage-acp-subcard__meta">
                                <span>标定来源：{{ acpCacheFreshness.sourceLabel || '未标定' }}</span>
                                <span v-if="acpCacheFreshness.estimatedTtlSec">参考保鲜期 {{ Math.round(acpCacheFreshness.estimatedTtlSec / 60) }} 分钟</span>
                            </div>
                        </div>

                        <!-- 上下文窗口占用 -->
                        <div class="usage-acp-subcard">
                            <div class="usage-acp-subcard__row">
                                <span class="usage-acp-subcard__label">ACP 上下文窗口占用</span>
                                <span class="font-mono text-xs font-semibold">
                                    <template v-if="acpState.lastContextUsage && acpState.lastContextUsage.size > 0">
                                        {{ formatCount(acpState.lastContextUsage.used) }} / {{ formatCount(acpState.lastContextUsage.size) }} ({{ contextUsagePercent }}%)
                                    </template>
                                    <template v-else>等待对话上报</template>
                                </span>
                            </div>
                            <div class="usage-acp-bar">
                                <span class="usage-acp-bar__fill"
                                    :class="(contextUsagePercent || 0) >= 80 ? 'is-expired' : ((contextUsagePercent || 0) >= 60 ? 'is-expiring' : 'is-safe')"
                                    :style="{ width: (contextUsagePercent || 0) + '%' }"></span>
                            </div>
                            <div class="usage-acp-subcard__meta">
                                <span>单轮输入超过 180 KB 自动四级语义分片防截断</span>
                                <span v-if="acpState.activeSessions > 0">活跃会话 {{ acpState.activeSessions }}</span>
                            </div>
                        </div>
                    </div>

                    <div v-if="acpState.quotaError" class="usage-acp-alert">{{ acpState.quotaError }}</div>
                    <div v-if="acpState.quota && acpState.quota.length" class="usage-acp-quota-grid">
                        <div v-for="group in acpState.quota" :key="'console-q-' + group.name" class="usage-acp-quota-pool">
                            <div class="usage-acp-quota-pool__name">{{ group.name }}</div>
                            <div v-for="bucket in group.buckets" :key="'console-qb-' + bucket.id" class="usage-acp-quota-row">
                                <div class="usage-acp-quota-row__head">
                                    <span>{{ bucket.window === 'weekly' ? '每周剩余' : (bucket.window === '5h' ? '5 小时剩余' : bucket.name) }}</span>
                                    <span class="font-mono font-semibold">
                                        {{ Number.isFinite(bucket.remainingFraction) ? Math.round(bucket.remainingFraction * 100) + '%' : '未知' }}
                                        <small v-if="formatQuotaReset(bucket.resetTime)">({{ formatQuotaReset(bucket.resetTime) }})</small>
                                    </span>
                                </div>
                                <div class="usage-acp-bar">
                                    <span class="usage-acp-bar__fill"
                                        :class="(Number(bucket.remainingFraction) || 0) <= 0.15 ? 'is-expired' : ((Number(bucket.remainingFraction) || 0) <= 0.4 ? 'is-expiring' : 'is-safe')"
                                        :style="{ width: Math.max(0, Math.min(100, Math.round((Number(bucket.remainingFraction) || 0) * 100))) + '%' }"></span>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div v-if="acpState.quotaUpdatedAt" class="usage-acp-quota-time">
                        额度快照更新于 {{ formatShortClock(acpState.quotaUpdatedAt) }} · 手动刷新。各时间窗口分别计算，不能相加。Token 用量不等于官方额度。
                    </div>
                </details>

                <!-- 用量趋势图 -->
                <section v-if="trend.buckets && trend.buckets.length > 0" class="usage-trend-card" aria-label="用量趋势">
                    <div class="usage-trend-card__head">
                        <h3>{{ trend.granularity === 'hour' ? '24 小时趋势' : '每日用量趋势' }}</h3>
                        <span v-if="trend.peakBucket" class="usage-trend-card__peak">
                            峰值 {{ trend.peakBucket.label }} · {{ formatAggregate(trend.peakBucket.totalTokens, 1) }} ({{ trend.peakBucket.calls }}次)
                        </span>
                    </div>
                    <div class="usage-trend-bars" role="img" aria-label="Token 用量趋势柱状图">
                        <div v-for="bucket in trend.buckets" :key="'tb-' + bucket.key" class="usage-trend-bar-col"
                            :title="bucket.label + ': ' + formatCount(bucket.totalTokens) + ' tokens (' + bucket.calls + ' 次)'">
                            <div class="usage-trend-bar-track">
                                <span class="usage-trend-bar-fill"
                                    :class="{ 'is-peak': trend.peakBucket && trend.peakBucket.key === bucket.key }"
                                    :style="{ height: (trendMaxTokens > 0 && bucket.totalTokens > 0 ? Math.max(4, Math.round((bucket.totalTokens / trendMaxTokens) * 100)) : 0) + '%' }"></span>
                            </div>
                            <span class="usage-trend-bar-label">{{ bucket.label }}</span>
                        </div>
                    </div>
                </section>

                <!-- 模型 / 对话排行切换 -->
                <template v-if="modelBreakdown.length > 0 || chatBreakdown.length > 0">
                    <div class="list-heading usage-ranking-heading">
                        <div class="flex items-center gap-2 flex-wrap">
                            <div class="usage-rank-switch">
                                <button type="button" aria-label="按模型统计" :aria-pressed="rankingMode === 'model'" :class="{ 'is-active': rankingMode === 'model' }" @click="rankingMode = 'model'">模型</button>
                                <button type="button" aria-label="按对话统计" :aria-pressed="rankingMode === 'chat'" :class="{ 'is-active': rankingMode === 'chat' }" @click="rankingMode = 'chat'">对话</button>
                            </div>
                            <div class="usage-rank-switch">
                                <button type="button" :class="{ 'is-active': rankingSort === 'tokens' }" @click="rankingSort = 'tokens'">Token</button>
                                <button type="button" :class="{ 'is-active': rankingSort === 'speed' }" @click="rankingSort = 'speed'">均速</button>
                                <button type="button" :class="{ 'is-active': rankingSort === 'calls' }" @click="rankingSort = 'calls'">次数</button>
                            </div>
                        </div>
                        <span v-if="rankingMode === 'model'">共 {{ sortedModelBreakdown.length }} 个模型 · 点击可筛选</span>
                        <span v-else>共 {{ sortedChatBreakdown.length }} 个对话</span>
                    </div>
                    <div v-if="rankingMode === 'model'" class="usage-model-grid">
                        <button v-for="item in sortedModelBreakdown" :key="item.key" type="button"
                            class="usage-model-card"
                            :class="{ 'is-active': modelFilter === item.key || (modelFilter === '__current__' && item.isCurrent) }"
                            @click="$emit('update:model-filter', toggleModelBreakdownFilter(item))">
                            <div class="usage-model-card__head">
                                <div class="usage-model-card__title-wrap">
                                    <span class="usage-model-card__name" :title="item.label">{{ item.label }}</span>
                                    <span v-if="item.isCurrent" class="usage-model-card__current">当前</span>
                                </div>
                                <span v-if="acpSettings.acpEnabled !== false || item.providerCategory !== 'acp'" class="usage-provider-tag" :class="'usage-provider-tag--' + item.providerCategory">{{ getCategoryProviderLabel(item.providerCategory) }}</span>
                            </div>
                            <div class="usage-model-card__metrics">
                                <span class="usage-model-card__total">{{ formatAggregate(item.stats.totalTokens, item.stats.requests) }}<small>tokens</small></span>
                                <span class="usage-model-card__meta">
                                    {{ item.stats.requests }}次 · 命中 {{ formatCacheHitRate(item.stats.cacheHitRate) }}
                                    <span v-for="cost in item.stats.costs" :key="cost.provider"> · {{ cost.provider }} {{ cost.priced ? formatApiCost(cost) : '未计价' }}</span>
                                    <template v-if="item.stats.avgTokensPerSec"> · {{ item.stats.avgTokensPerSec.toFixed(1) }} tok/s</template>
                                    <template v-if="item.stats.actualQuotaReports > 0"> · {{ formatQuota(item.stats.actualQuota) }}</template>
                                </span>
                            </div>
                            <div class="usage-model-card__bar" aria-hidden="true">
                                <span :style="{ width: (item.stats.totalTokens > 0 ? Math.max(3, Math.round(item.sharePercent)) : 0) + '%' }"></span>
                            </div>
                            <div class="usage-model-card__breakdown">
                                <span><i class="usage-swatch usage-tone--input"></i>入 {{ formatAggregate(item.stats.inputTokens, item.stats.inputTokensReports) }}</span>
                                <span><i class="usage-swatch usage-tone--cache"></i>缓 {{ formatAggregate(item.stats.cacheReadTokens, item.stats.cacheReadTokensReports) }}</span>
                                <span><i class="usage-swatch usage-tone--output"></i>出 {{ formatAggregate(item.stats.outputTokens, item.stats.outputTokensReports) }}</span>
                                <span class="usage-model-card__share">{{ item.sharePercent.toFixed(1) }}%</span>
                            </div>
                        </button>
                    </div>
                    <div v-else class="usage-model-grid">
                        <div v-for="item in sortedChatBreakdown" :key="item.key" class="usage-model-card">
                            <div class="usage-model-card__head">
                                <div class="usage-model-card__title-wrap">
                                    <span class="usage-model-card__name" :title="item.label">{{ item.label }}</span>
                                </div>
                                <span class="usage-model-card__share">{{ item.sharePercent.toFixed(1) }}%</span>
                            </div>
                            <div class="usage-model-card__metrics">
                                <span class="usage-model-card__total">{{ formatAggregate(item.stats.totalTokens, item.stats.requests) }}<small>tokens</small></span>
                                <span class="usage-model-card__meta">
                                    {{ item.stats.requests }}次 · 命中 {{ formatCacheHitRate(item.stats.cacheHitRate) }}
                                    <span v-for="cost in item.stats.costs" :key="cost.provider"> · {{ cost.provider }} {{ cost.priced ? formatApiCost(cost) : '未计价' }}</span>
                                    <template v-if="item.stats.avgTokensPerSec"> · {{ item.stats.avgTokensPerSec.toFixed(1) }} tok/s</template>
                                </span>
                            </div>
                            <div class="usage-model-card__bar" aria-hidden="true">
                                <span :style="{ width: (item.stats.totalTokens > 0 ? Math.max(3, Math.round(item.sharePercent)) : 0) + '%' }"></span>
                            </div>
                            <div class="usage-model-card__breakdown">
                                <span><i class="usage-swatch usage-tone--input"></i>入 {{ formatAggregate(item.stats.inputTokens, item.stats.inputTokensReports) }}</span>
                                <span><i class="usage-swatch usage-tone--cache"></i>缓 {{ formatAggregate(item.stats.cacheReadTokens, item.stats.cacheReadTokensReports) }}</span>
                                <span><i class="usage-swatch usage-tone--output"></i>出 {{ formatAggregate(item.stats.outputTokens, item.stats.outputTokensReports) }}</span>
                            </div>
                        </div>
                    </div>
                </template>
            </template>

            <!-- ==================== Tab 2: 调用明细 ==================== -->
            <template v-if="activeConsoleTab === 'details'">
                <div class="list-heading">
                    <h3>调用明细（点击单条可展开完整技术参数）</h3>
                    <span>共 {{ filteredCount }} 条</span>
                </div>
                <template v-if="records.length > 0">
                    <ol class="list-card usage-list">
                        <template v-for="item in groupedRecords" :key="item.record.id">
                            <li v-if="item.dayDivider" class="usage-day-divider">
                                <span>{{ item.dayDivider }}</span>
                            </li>
                            <li class="usage-row usage-row--interactive" @click="toggleExpandedRecord(item.record.id)">
                                <div class="usage-row__main">
                                    <div class="usage-row__title-line">
                                        <span class="usage-row__model" :title="item.record.model">{{ item.record.model || '未知模型' }}</span>
                                        <span v-if="item.record.chatLabel" class="usage-chat-badge" :title="item.record.chatLabel">{{ item.record.chatLabel }}</span>
                                    </div>
                                    <div class="usage-row__meta">
                                        <span class="usage-type" :class="'usage-type--' + getCategory(item.record.type)">{{ typeLabels[getCategory(item.record.type)] }}</span>
                                        <span v-if="acpSettings.acpEnabled !== false || classifyProvider(item.record) !== 'acp'" class="usage-provider-tag" :class="'usage-provider-tag--' + classifyProvider(item.record)">{{ getProviderBadgeLabel(item.record) }}</span>
                                        <span v-if="acpSettings.acpEnabled !== false && item.record.turnMode" class="usage-mode-pill"
                                            :class="item.record.turnMode === 'incremental' ? 'is-incremental' : 'is-full'"
                                            :title="formatRecreateReason(item.record.recreateReason)">
                                            {{ item.record.turnMode === 'incremental' ? '增量复用' : '新建会话' }}
                                        </span>
                                        <span v-if="acpSettings.acpEnabled !== false && item.record.chunkCount > 1" class="usage-mode-pill is-chunked">分片 ×{{ item.record.chunkCount }}</span>
                                        <time>{{ formatTime(item.record.timestamp) }}</time>
                                        <span v-if="getCacheHitRate(item.record) !== null"
                                            class="usage-hit-pill" :class="'is-' + getCacheHitTier(getCacheHitRate(item.record))">
                                            命中 {{ formatCacheHitRate(getCacheHitRate(item.record)) }}
                                        </span>
                                        <span v-if="Number.isFinite(item.record.ttftMs)">首字 {{ formatDuration(item.record.ttftMs) }}</span>
                                        <span v-if="formatDuration(item.record.durationMs)">耗时 {{ formatDuration(item.record.durationMs) }}</span>
                                        <span v-if="formatOutputSpeed(item.record)">{{ formatOutputSpeed(item.record) }}</span>
                                        <span v-if="recordCost(item.record)">费用 {{ recordCost(item.record) }}</span>
                                    </div>
                                </div>
                                <dl class="usage-row__stats">
                                    <div><dt><i class="usage-swatch usage-tone--input"></i>输入</dt><dd>{{ formatCount(getUncachedInput(item.record)) }}</dd></div>
                                    <div><dt><i class="usage-swatch usage-tone--cache"></i>缓存</dt><dd :class="{ 'is-empty': !(item.record.cacheReadTokens > 0) }">{{ item.record.cacheReadTokens > 0 ? formatCount(item.record.cacheReadTokens) : '—' }}</dd></div>
                                    <div><dt><i class="usage-swatch usage-tone--output"></i>输出</dt><dd>{{ formatCount(item.record.outputTokens) }}</dd></div>
                                    <div v-if="item.record.reasoningTokens > 0"><dt>思考</dt><dd>{{ formatCount(item.record.reasoningTokens) }}</dd></div>
                                    <div v-else-if="!recordCost(item.record) || Number.isFinite(item.record.actualQuota)" class="usage-row__stat-cost" :title="item.record.usageGroup ? '计费分组：' + item.record.usageGroup : ''">
                                        <dt><i class="usage-swatch usage-tone--cost"></i>消耗</dt>
                                        <dd :class="{ 'is-empty': !Number.isFinite(item.record.actualQuota) }">{{ Number.isFinite(item.record.actualQuota) ? formatQuota(item.record.actualQuota) : '—' }}</dd>
                                    </div>
                                    <div v-if="item.record.bodyHan != null" class="usage-row__body">
                                        <dt>正文字数</dt>
                                        <dd>
                                            <span>{{ formatCount(item.record.bodyHan) }} 汉字</span>
                                            <span v-if="item.record.bodyTarget" class="usage-row__target">目标 {{ formatCount(item.record.bodyTarget) }}</span>
                                        </dd>
                                    </div>
                                </dl>
                                <span v-if="Number.isFinite(item.record.actualQuota)" class="usage-row__cost"
                                    :title="'本次消耗' + (item.record.usageGroup ? '，计费分组：' + item.record.usageGroup : '')">{{ formatQuota(item.record.actualQuota) }}</span>

                                <!-- 展开的调用技术明细 -->
                                <div v-if="expandedRecordId === item.record.id" class="usage-row__drawer" @click.stop>
                                    <template v-if="acpSettings.acpEnabled !== false || classifyProvider(item.record) !== 'acp'">
                                    <div><span>会话模式</span><b>{{ formatRecreateReason(item.record.recreateReason) || (item.record.turnMode === 'incremental' ? '增量复用' : '全量发送') }}</b></div>
                                    <div v-if="item.record.shortSessionId"><span>短会话 ID</span><b class="font-mono">{{ item.record.shortSessionId }}</b></div>
                                    <div v-if="item.record.contextSize > 0"><span>上下文窗口</span><b>{{ formatCount(item.record.contextUsed || 0) }} / {{ formatCount(item.record.contextSize) }}</b></div>
                                    <div v-if="item.record.promptBytes > 0"><span>输入体积</span><b>{{ formatBytes(item.record.promptBytes) }} ({{ item.record.chunkCount || 1 }} 片)</b></div>
                                    </template>
                                    <div v-if="item.record.cacheWriteTokens > 0"><span>缓存写入</span><b>{{ formatCount(item.record.cacheWriteTokens) }}</b></div>
                                    <div v-if="item.record.reasoningTokens > 0"><span>思考 Token</span><b>{{ formatCount(item.record.reasoningTokens) }}</b></div>
                                    <div v-if="Number.isFinite(item.record.generationMs)"><span>生成耗时</span><b>{{ formatDuration(item.record.generationMs) }}</b></div>
                                    <div v-if="item.record.stopReason"><span>停止原因</span><b class="font-mono">{{ item.record.stopReason }}</b></div>
                                    <div v-if="acpSettings.acpEnabled !== false && classifyProvider(item.record) === 'acp'" class="usage-row__drawer-action">
                                        <button type="button" class="usage-range-button is-filtered"
                                            @click.stop="$emit('inspect-acp-prompt', item.record)">
                                            检视本轮提示词
                                        </button>
                                    </div>
                                </div>
                            </li>
                        </template>
                    </ol>
                    <pagination-controls class="mt-4" :current="page" :total="pageCount" label="Token 记录分页" @change="$emit('update:page', $event)"></pagination-controls>
                </template>
                <div v-else class="empty-state">
                    <svg fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M4 19V9m5 10V5m5 14v-7m5 7V3M3 21h18"></path>
                    </svg>
                    <p>{{ historyLength > 0 ? '当前筛选范围还没有记录' : '还没有 Token 用量记录' }}</p>
                    <small>{{ historyLength > 0 ? '可以切换其他分类或时间范围查看' : '完成一次 API 请求后会显示在这里' }}</small>
                </div>
            </template>

            <!-- ==================== Tab 3: 控制中心 ==================== -->
            <template v-if="activeConsoleTab === 'control'">
                <section class="usage-acp-card" aria-label="ACP 运行态与连接控制">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <span class="usage-provider-tag usage-provider-tag--acp">控制中心</span>
                            <strong>ACP 进程与连接状态</strong>
                            <span v-if="acpState.connectionEpoch > 0" class="usage-acp-pill">代际 #{{ acpState.connectionEpoch }}</span>
                            <span v-if="acpState.tierName" class="usage-acp-pill">{{ acpState.tierName }}</span>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button" :disabled="acpState.loading"
                                @click="$emit('refresh-acp-status'); $emit('refresh-acp-sessions')">
                                {{ acpState.loading ? '刷新中...' : '刷新状态' }}
                            </button>
                            <button type="button" class="usage-range-button" :class="{ 'text-red-600': armedAction === 'reconnect' }"
                                :disabled="acpState.reconnecting"
                                @click="armOrExecute('reconnect', () => $emit('reconnect-acp'))">
                                {{ acpState.reconnecting ? '重连中...' : (armedAction === 'reconnect' ? '确认重连？（5秒内再点）' : '重连 ACP 进程') }}
                            </button>
                        </div>
                    </div>
                    <div class="usage-control-grid">
                        <div class="usage-control-stat"><span>连接状态</span><b>{{ acpState.authenticated ? '已就绪' : (acpState.status || '未连接') }}</b></div>
                        <div class="usage-control-stat"><span>Runtime</span><b>{{ acpState.runtimeName || 'agy' }} {{ acpState.runtimeVersion || '' }}</b></div>
                        <div class="usage-control-stat"><span>持久化会话</span><b>{{ (acpState.sessions && acpState.sessions.length) || acpState.activeSessions || 0 }} 个</b></div>
                        <div class="usage-control-stat"><span>跨重启恢复</span><b>支持 session/resume + 模型还原</b></div>
                    </div>
                </section>

                <!-- 会话保鲜策略与预填兼容 -->
                <section class="usage-acp-card" aria-label="会话保鲜策略">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title"><strong>会话保鲜策略</strong></div>
                        <button type="button" class="usage-range-button" :class="{ 'is-filtered': acpRolloverStats.pendingFresh }"
                            :disabled="!hasCurrentChat || acpRolloverBusy || acpRolloverStats.generating"
                            @click="$emit('toggle-fresh-acp-chat')">
                            {{ acpRolloverStats.pendingFresh ? '已预约新开 · 点击取消' : '强制新开会话' }}
                        </button>
                    </div>
                    <p class="usage-control-desc">仅当前分支下次 ACP 对话生效。跳过一次自动总结，保留聊天和已有摘要，重新发送当前有效上下文。刷新页面会取消预约。</p>
                    <div class="usage-control-segment">
                        <button v-for="opt in sessionPolicyOptions" :key="opt.value" type="button"
                            class="usage-range-button"
                            :class="{
                                'is-filtered': (acpSettings.acpSessionPolicy || 'sticky') === opt.value,
                                'text-red-600': opt.value === 'stateless' && armedAction === 'policy_stateless'
                            }"
                            @click="opt.value === 'stateless' && (acpSettings.acpSessionPolicy || 'sticky') !== 'stateless'
                                ? armOrExecute('policy_stateless', () => $emit('set-acp-session-policy', 'stateless'))
                                : $emit('set-acp-session-policy', opt.value)">
                            {{ opt.value === 'stateless' && armedAction === 'policy_stateless' ? '再次点击确认开启每轮无状态' : opt.label }}
                        </button>
                    </div>
                    <p class="usage-control-desc">
                        {{ (sessionPolicyOptions.find(o => o.value === (acpSettings.acpSessionPolicy || 'sticky')) || sessionPolicyOptions[0]).desc }}
                    </p>
                    <label class="usage-debug-switch mt-2">
                        <input type="checkbox" :checked="Boolean(acpSettings.acpCompatAssistantPrefill)"
                            @change="$emit('update:acp-compat-prefill', $event.target.checked)">
                        <span>兼容末尾 assistant 预填（将用户消息后的匿名短助手文本作为预填提示，保留前后系统注记。匿名短回复也可能被识别为预填）</span>
                    </label>
                </section>

                <!-- 尾注段落级语义去重与立刻保活 -->
                <section class="usage-acp-card" aria-label="尾注去重与保活">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <strong>尾注语义去重与长对话保活</strong>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button"
                                :disabled="!hasCurrentChat || acpRolloverStats.generating"
                                :class="{ 'is-filtered': acpRolloverStats.pendingRefresh }"
                                @click="$emit('toggle-acp-keepalive-now')">
                                {{ acpRolloverStats.pendingRefresh ? '已预约刷新 · 点击取消' : '下轮刷新完整尾注' }}
                            </button>
                        </div>
                    </div>
                    <div class="usage-control-row">
                        <div class="usage-control-segment">
                            <button v-for="opt in trailingDedupOptions" :key="opt.value" type="button"
                                class="usage-range-button"
                                :class="{ 'is-filtered': (acpSettings.acpTrailingDedupMode || 'off') === opt.value }"
                                @click="$emit('set-acp-trailing-dedup', opt.value)">
                                {{ opt.label }}
                            </button>
                        </div>
                        <label v-if="(acpSettings.acpTrailingDedupMode || 'off') !== 'off'" class="usage-control-inline-input">
                            <span>定期刷新间隔</span>
                            <input type="number" min="0" max="50" :value="acpSettings.acpTrailingRefreshInterval || 0"
                                @change="$emit('update:acp-trailing-interval', Number($event.target.value))">
                            <span>轮（0=关闭）</span>
                        </label>
                    </div>
                    <p class="usage-control-desc">
                        只处理新增消息旁和末尾的系统注记，按空行分段比对。关闭时每轮全发，平衡保留短注记和关键格式，完全去重只发未见段落。刷新会在本分支下轮重发这些注记，不会重发全部预设或延长连接时间。
                    </p>
                </section>

                <section class="usage-acp-card" aria-label="正文字数控制">
                    <div class="usage-acp-card__head">
                        <label class="usage-debug-switch">
                            <input type="checkbox" :checked="acpSettings.acpBodyEnabled"
                                @change="$emit('update:acp-body-enabled', $event.target.checked)">
                            <strong>正文字数控制</strong>
                        </label>
                        <label class="usage-control-inline-input">
                            <span>每轮新增正文目标</span>
                            <input type="number" min="1" max="100000" step="1" style="width: 6rem" :value="acpSettings.acpBodyTarget"
                                @change="$emit('update:acp-body-target', Number($event.target.value)); $event.target.value = acpSettings.acpBodyTarget">
                            <span>汉字</span>
                        </label>
                    </div>
                    <p class="usage-control-desc">开启后，每轮在尾注去重后追加提醒，不截断回复。思维链、变量更新和生图标签完整保留，不计入字数。</p>
                </section>

                <!-- 长会话总结与归档 -->
                <section class="usage-acp-card" aria-label="长会话总结与归档">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <strong>长会话分代总结与归档</strong>
                            <span v-if="acpRolloverStats.archivedFloors > 0" class="usage-acp-pill is-reused">
                                已归档 {{ acpRolloverStats.archivedFloors }} 楼
                            </span>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button" :disabled="acpRolloverBusy || !hasCurrentChat || acpRolloverStats.generating || !acpRolloverStats.readyToArchive"
                                @click="$emit('run-acp-rollover')">
                                {{ acpRolloverBusy ? '总结中...' : '立即总结归档' }}
                            </button>
                            <button v-if="acpRolloverStats.hasSummary" type="button" class="usage-range-button"
                                @click="$emit('edit-acp-rollover')">
                                编辑摘要
                            </button>
                            <button v-if="acpRolloverStats.hasUndoSnapshot" type="button" class="usage-range-button"
                                :class="{ 'text-red-600': armedAction === 'undo_rollover' }"
                                :disabled="acpRolloverBusy"
                                @click="armOrExecute('undo_rollover', () => $emit('undo-acp-rollover'))">
                                {{ armedAction === 'undo_rollover' ? '确认撤销上次总结？' : '撤销上次总结' }}
                            </button>
                        </div>
                    </div>
                    <div class="usage-control-row">
                        <label class="usage-debug-switch">
                            <input type="checkbox" :checked="Boolean(acpSettings.acpAutoRolloverEnabled)"
                                @change="$emit('update:acp-auto-rollover', $event.target.checked)">
                            <span>开启自动长会话归档（楼层达 {{ acpSettings.acpRolloverFloorInterval || 30 }} 楼 或 上下文占用达 75% / 380K 时自动触发）</span>
                        </label>
                        <span v-if="hasCurrentChat" class="text-xs text-gray-500">
                            未归档 {{ acpRolloverStats.unarchivedVisibleFloors || 0 }} 条 · 待总结 {{ acpRolloverStats.readyToArchive || 0 }} 条
                        </span>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs pt-2">
                        <label v-if="acpSettings.acpAutoRolloverEnabled" class="flex items-center justify-between gap-2 rounded-lg bg-gray-50/80 border border-gray-200/80 px-3 py-1.5">
                            <span class="text-gray-600 font-medium">自动触发条数（含保留部分）</span>
                            <input type="number" min="4" max="500" step="1"
                                :value="acpSettings.acpRolloverFloorInterval || 30"
                                @change="$emit('update:acp-rollover-interval', Number($event.target.value))"
                                class="w-20 h-7 bg-white border border-gray-200 rounded-md px-2 text-center font-mono text-xs text-gray-800 focus:border-teal-500 focus:outline-none">
                        </label>
                        <label class="flex items-center justify-between gap-2 rounded-lg bg-gray-50/80 border border-gray-200/80 px-3 py-1.5">
                            <span class="text-gray-600 font-medium">归档时保留最近（条）</span>
                            <input type="number" min="0" max="20" step="1"
                                :value="acpSettings.acpRolloverKeepFloors ?? 4"
                                @change="$emit('update:acp-rollover-keep', Number($event.target.value))"
                                class="w-20 h-7 bg-white border border-gray-200 rounded-md px-2 text-center font-mono text-xs text-gray-800 focus:border-teal-500 focus:outline-none">
                        </label>
                    </div>
                    <details class="text-[11px] text-gray-500 pt-1">
                        <summary class="cursor-pointer font-medium select-none">自定义总结提示词</summary>
                        <textarea rows="4"
                            :value="acpSettings.acpRolloverSummaryPrompt || ''"
                            :placeholder="defaultRolloverPrompt"
                            @input="$emit('update:acp-rollover-prompt', $event.target.value)"
                            class="mt-2 w-full bg-gray-50/70 border border-gray-200 rounded-lg p-2.5 text-gray-700 text-xs leading-relaxed focus:bg-white focus:border-teal-500 focus:outline-none"></textarea>
                    </details>
                </section>

                <!-- 活跃 / 持久化会话管理 -->
                <section class="usage-acp-card" aria-label="活跃会话列表">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <strong>活跃 / 持久化 ACP 会话</strong>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button" @click="$emit('refresh-acp-sessions')">刷新列表</button>
                            <button v-if="acpState.sessions && acpState.sessions.length > 0" type="button"
                                class="usage-range-button text-red-600"
                                @click="armOrExecute('reset_all_sessions', () => $emit('reset-acp-session', ''))">
                                {{ armedAction === 'reset_all_sessions' ? '确认重置全部？' : '重置全部空闲会话' }}
                            </button>
                        </div>
                    </div>
                    <div v-if="acpState.sessions && acpState.sessions.length > 0" class="usage-sessions-list">
                        <div v-for="s in acpState.sessions" :key="s.conversationKey" class="usage-session-row">
                            <div class="usage-session-row__info">
                                <div class="usage-session-row__title">
                                    <span class="font-mono font-semibold">#{{ s.shortSessionId }}</span>
                                    <span>{{ s.chatLabel || s.conversationKey }}</span>
                                    <span class="usage-acp-pill" :class="s.loaded ? 'is-reused' : ''">{{ s.loaded ? '已加载' : '待恢复' }}</span>
                                    <span v-if="s.busy" class="usage-acp-pill is-fresh">生成中</span>
                                </div>
                                <div class="usage-session-row__meta">
                                    <span>模型：{{ s.modelId || 'default' }}</span>
                                    <span v-if="s.contextUsage && s.contextUsage.size > 0">
                                        上下文：{{ formatCount(s.contextUsage.used) }} / {{ formatCount(s.contextUsage.size) }}
                                    </span>
                                    <span v-if="s.lastTurnAt">活跃：{{ formatClockFull(s.lastTurnAt) }}</span>
                                </div>
                            </div>
                            <div class="usage-session-row__actions">
                                <button type="button" class="usage-range-button"
                                    @click="$emit('inspect-acp-prompt', { shortSessionId: s.shortSessionId, model: s.modelId })">
                                    检视提示词
                                </button>
                                <button type="button" class="usage-range-button text-red-600"
                                    @click="$emit('reset-acp-session', s.conversationKey)">
                                    重置
                                </button>
                            </div>
                        </div>
                    </div>
                    <div v-else class="usage-control-desc">当前没有已建立的 ACP 会话。发起一次 ACP 对话后会自动记录并支持跨重启恢复。</div>
                </section>
            </template>

            <!-- ==================== Tab 4: 三层提示词编排 ==================== -->
            <template v-if="activeConsoleTab === 'prompts'">
                <!-- Layer 0: AGENTS.md -->
                <section class="usage-acp-card" aria-label="Layer 0 AGENTS.md">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <span class="usage-provider-tag usage-provider-tag--acp">最高优先级</span>
                            <strong>AGENTS.md</strong>
                            <span class="usage-acp-pill font-mono">
                                {{ (acpState.promptLayers?.compiled?.agentsBytes || 0).toLocaleString('en-US') }} / {{ (acpState.promptLayers?.compiled?.agentsMaxBytes || 24000).toLocaleString('en-US') }} B
                            </span>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button" @click="openPromptItemEditor('agents')">+ 添加条目</button>
                        </div>
                    </div>
                    <p class="usage-control-desc">放最看重的核心铁律和绝对禁忌，实时写入隔离工作区 AGENTS.md，每轮最先加载（上限 24 KB，修改下轮生效但会重置缓存）。</p>
                    <div v-if="(acpState.promptLayers?.config?.agents || []).length > 0" class="usage-prompt-items">
                        <div v-for="(item, idx) in acpState.promptLayers.config.agents" :key="item.id" class="usage-prompt-item" :class="{ 'is-disabled': !item.enabled }">
                            <div class="usage-prompt-item__main">
                                <input type="checkbox" :checked="item.enabled" @change="togglePromptLayerItem('agents', item.id)">
                                <span class="usage-prompt-item__name">{{ item.name }}</span>
                                <span class="usage-prompt-item__preview">{{ item.content.slice(0, 60) }}</span>
                            </div>
                            <div class="usage-prompt-item__actions">
                                <button type="button" class="usage-range-button" :class="{ 'is-filtered': isPromptItemReferenced('agents', item.id) }"
                                    @click="togglePromptItemRef('agents', item.id)">
                                    {{ isPromptItemReferenced('agents', item.id) ? '✓ 已引用' : '↗ 引用' }}
                                </button>
                                <button type="button" class="usage-range-button" :disabled="idx === 0" @click="movePromptLayerItem('agents', item.id, -1)">↑</button>
                                <button type="button" class="usage-range-button" :disabled="idx === acpState.promptLayers.config.agents.length - 1" @click="movePromptLayerItem('agents', item.id, 1)">↓</button>
                                <button type="button" class="usage-range-button" @click="openPromptItemEditor('agents', item)">编辑</button>
                                <button type="button" class="usage-range-button text-red-600" @click="deletePromptLayerItem('agents', item.id)">删</button>
                            </div>
                        </div>
                    </div>
                    <div v-else class="usage-control-desc">暂无条目</div>
                </section>

                <!-- Layer 0: systemPrompt -->
                <section class="usage-acp-card" aria-label="Layer 0 systemPrompt">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <span class="usage-provider-tag usage-provider-tag--deepseek">系统层</span>
                            <strong>systemPrompt</strong>
                            <span class="usage-acp-pill font-mono">{{ (acpState.promptLayers?.compiled?.systemPromptBytes || 0).toLocaleString('en-US') }} B</span>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button v-if="acpState.promptLayers?.systemPromptNeedsSessionRefresh" type="button" class="usage-range-button is-filtered"
                                @click="$emit('reset-acp-session', '')">
                                ↻ 换新会话生效
                            </button>
                            <button type="button" class="usage-range-button" @click="openPromptItemEditor('systemPrompt')">+ 添加条目</button>
                        </div>
                    </div>
                    <p class="usage-control-desc">放较长的常驻写作总纲或文风规范，随新建会话注入（修改不破坏当前对话缓存，换新会话或开新聊天后生效）。</p>
                    <div v-if="(acpState.promptLayers?.config?.systemPrompt || []).length > 0" class="usage-prompt-items">
                        <div v-for="(item, idx) in acpState.promptLayers.config.systemPrompt" :key="item.id" class="usage-prompt-item" :class="{ 'is-disabled': !item.enabled }">
                            <div class="usage-prompt-item__main">
                                <input type="checkbox" :checked="item.enabled" @change="togglePromptLayerItem('systemPrompt', item.id)">
                                <span class="usage-prompt-item__name">{{ item.name }}</span>
                                <span class="usage-prompt-item__preview">{{ item.content.slice(0, 60) }}</span>
                            </div>
                            <div class="usage-prompt-item__actions">
                                <button type="button" class="usage-range-button" :class="{ 'is-filtered': isPromptItemReferenced('systemPrompt', item.id) }"
                                    @click="togglePromptItemRef('systemPrompt', item.id)">
                                    {{ isPromptItemReferenced('systemPrompt', item.id) ? '✓ 已引用' : '↗ 引用' }}
                                </button>
                                <button type="button" class="usage-range-button" :disabled="idx === 0" @click="movePromptLayerItem('systemPrompt', item.id, -1)">↑</button>
                                <button type="button" class="usage-range-button" :disabled="idx === acpState.promptLayers.config.systemPrompt.length - 1" @click="movePromptLayerItem('systemPrompt', item.id, 1)">↓</button>
                                <button type="button" class="usage-range-button" @click="openPromptItemEditor('systemPrompt', item)">编辑</button>
                                <button type="button" class="usage-range-button text-red-600" @click="deletePromptLayerItem('systemPrompt', item.id)">删</button>
                            </div>
                        </div>
                    </div>
                    <div v-else class="usage-control-desc">暂无条目</div>
                </section>

                <!-- Layer N: 尾部提醒 -->
                <section class="usage-acp-card" aria-label="Layer N 尾部提醒">
                    <div class="usage-acp-card__head">
                        <div class="usage-acp-card__title">
                            <span class="usage-provider-tag usage-provider-tag--openai">回复前敲黑板</span>
                            <strong>尾部提醒</strong>
                            <span class="usage-acp-pill font-mono">{{ (acpState.promptLayers?.compiled?.tailBytes || 0).toLocaleString('en-US') }} B</span>
                        </div>
                        <div class="usage-acp-card__actions">
                            <button type="button" class="usage-range-button"
                                :class="{ 'is-filtered': acpState.promptLayers?.pendingManualTrigger }"
                                @click="$emit('toggle-acp-tail-trigger')">
                                {{ acpState.promptLayers?.pendingManualTrigger ? '✓ 已预约下轮' : '⚡ 下轮触发' }}
                            </button>
                            <button type="button" class="usage-range-button" @click="openPromptItemEditor('tail')">+ 添加独立条目</button>
                        </div>
                    </div>
                    <p class="usage-control-desc">挂在对话最末尾，随时修改或开关都不会破坏前面长历史的缓存，最适合中途纠偏、防走神或重申格式。</p>
                    <div class="usage-control-row">
                        <div class="usage-control-segment">
                            <button v-for="m in tailModeOptions" :key="m.value" type="button"
                                class="usage-range-button"
                                :class="{ 'is-filtered': (acpState.promptLayers?.config?.tail?.mode || 'off') === m.value }"
                                @click="setTailTriggerMode(m.value)">
                                {{ m.label }}
                            </button>
                        </div>
                        <label v-if="acpState.promptLayers?.config?.tail?.mode === 'interval'" class="usage-control-inline-input">
                            <span>每隔</span>
                            <input type="number" min="2" max="50" :value="acpState.promptLayers?.config?.tail?.intervalTurns || 5"
                                @change="setTailIntervalTurns($event.target.value)">
                            <span>轮触发</span>
                        </label>
                    </div>
                    <div v-if="(acpState.promptLayers?.config?.tail?.refs || []).length > 0" class="usage-prompt-items mt-2">
                        <div v-for="r in acpState.promptLayers.config.tail.refs" :key="r.source + ':' + r.itemId" class="usage-prompt-item">
                            <div class="usage-prompt-item__main">
                                <span class="usage-acp-pill">{{ r.source === 'systemPrompt' ? 'systemPrompt' : 'AGENTS.md' }}</span>
                                <span class="usage-prompt-item__name">{{ resolveRefTitle(r) }}</span>
                            </div>
                            <div class="usage-prompt-item__actions">
                                <button type="button" class="usage-range-button" @click="toggleTailRefStyle(r.source, r.itemId)">
                                    {{ r.style === 'full' ? '全文引用' : '锚点引用' }}
                                </button>
                                <button type="button" class="usage-range-button text-red-600" @click="togglePromptItemRef(r.source, r.itemId)">移除</button>
                            </div>
                        </div>
                    </div>
                    <div v-if="(acpState.promptLayers?.config?.tail?.ownItems || []).length > 0" class="usage-prompt-items mt-2">
                        <div v-for="(item, idx) in acpState.promptLayers.config.tail.ownItems" :key="item.id" class="usage-prompt-item" :class="{ 'is-disabled': !item.enabled }">
                            <div class="usage-prompt-item__main">
                                <input type="checkbox" :checked="item.enabled" @change="togglePromptLayerItem('tail', item.id)">
                                <span class="usage-prompt-item__name">{{ item.name }}</span>
                                <span class="usage-prompt-item__preview">{{ item.content.slice(0, 60) }}</span>
                            </div>
                            <div class="usage-prompt-item__actions">
                                <button type="button" class="usage-range-button" :disabled="idx === 0" @click="movePromptLayerItem('tail', item.id, -1)">↑</button>
                                <button type="button" class="usage-range-button" :disabled="idx === acpState.promptLayers.config.tail.ownItems.length - 1" @click="movePromptLayerItem('tail', item.id, 1)">↓</button>
                                <button type="button" class="usage-range-button" @click="openPromptItemEditor('tail', item)">编辑</button>
                                <button type="button" class="usage-range-button text-red-600" @click="deletePromptLayerItem('tail', item.id)">删</button>
                            </div>
                        </div>
                    </div>
                </section>

                <!-- 条目添加 / 编辑弹窗 -->
                <div v-if="promptEditor.open" class="usage-inspector-backdrop" @click.self="promptEditor.open = false">
                    <div class="usage-inspector-modal" style="max-width: 560px;">
                        <div class="usage-inspector-modal__head">
                            <strong>{{ promptEditor.editId ? '编辑提示词条目' : '添加提示词条目' }}</strong>
                            <button type="button" class="usage-range-button" @click="promptEditor.open = false">关闭</button>
                        </div>
                        <div class="usage-inspector-modal__body">
                            <input type="text" v-model="promptEditor.name" placeholder="条目标题（必填）" class="usage-prompt-input">
                            <textarea v-model="promptEditor.content" rows="8" placeholder="提示词正文（必填）..." class="usage-prompt-textarea"></textarea>
                            <div class="flex justify-end gap-2 mt-2">
                                <button type="button" class="usage-range-button" @click="promptEditor.open = false">取消</button>
                                <button type="button" class="usage-range-button is-filtered" @click="savePromptItemEditor">保存</button>
                            </div>
                        </div>
                    </div>
                </div>
            </template>

            <!-- ==================== Tab 5: ACP 诊断日志 ==================== -->
            <template v-if="activeConsoleTab === 'logs'">
                <section class="usage-logs-toolbar">
                    <div class="usage-logs-levels">
                        <button v-for="lv in logLevelOptions" :key="lv.value" type="button"
                            class="usage-range-button"
                            :class="{ 'is-filtered': (acpState.diagnosticLevelFilter || 'all') === lv.value }"
                            @click="$emit('update:acp-log-level', lv.value)">
                            {{ lv.label }}
                        </button>
                        <select class="usage-range-button" :value="acpState.diagnosticCategoryFilter || 'all'"
                            aria-label="按日志分类筛选"
                            @change="$emit('update:acp-log-category', $event.target.value)">
                            <option v-for="cat in logCategoryOptions" :key="cat.value" :value="cat.value">{{ cat.label }}</option>
                        </select>
                    </div>
                    <div class="usage-logs-actions">
                        <label class="usage-debug-switch" title="开启后记录分片/增量 Diff 详细耗时（仅内存，重启自动关闭，不含对话正文与密钥）">
                            <input type="checkbox" :checked="Boolean(acpState.diagnosticDebug)"
                                @change="$emit('toggle-acp-debug', $event.target.checked)">
                            <span>Debug 详细日志</span>
                        </label>
                        <button type="button" class="usage-range-button" :disabled="acpState.diagnosticLoading" @click="$emit('refresh-acp-logs')">
                            {{ acpState.diagnosticLoading ? '刷新中...' : '刷新' }}
                        </button>
                        <button type="button" class="usage-range-button" @click="$emit('copy-acp-report')">复制报告</button>
                        <button type="button" class="usage-range-button text-red-600"
                            @click="armOrExecute('clear_logs', () => $emit('clear-acp-logs'))">
                            {{ armedAction === 'clear_logs' ? '确认清空？' : '清空' }}
                        </button>
                    </div>
                </section>

                <div class="usage-logs-notice">
                    诊断日志仅保存在服务进程内存中（最多保留 200 条），严格脱敏，绝不记录对话正文、提示词或任何 OAuth 凭据。
                </div>

                <div v-if="acpState.diagnosticLogs && acpState.diagnosticLogs.length > 0" class="usage-logs-list">
                    <div v-for="entry in acpState.diagnosticLogs" :key="entry.id"
                        class="usage-log-item" :class="'is-' + (entry.level || 'info')">
                        <div class="usage-log-item__head">
                            <div class="usage-log-item__badges">
                                <span class="usage-log-level" :class="'is-' + (entry.level || 'info')">{{ formatLogLevelLabel(entry.level) }}</span>
                                <span class="usage-log-cat">{{ formatLogCategoryLabel(entry.category) }}</span>
                                <span v-if="entry.errorCode" class="usage-log-code">{{ entry.errorCode }}</span>
                            </div>
                            <time class="usage-log-time">{{ formatClockFull(entry.ts) }}</time>
                        </div>
                        <div class="usage-log-item__summary">{{ entry.summary }}</div>
                        <div v-if="entry.meta" class="usage-log-item__meta">
                            <span v-for="(val, key) in entry.meta" :key="key">{{ key }}={{ val }}</span>
                        </div>
                        <div v-if="entry.errorExplanation" class="usage-log-item__explain">
                            <button type="button" class="usage-log-explain-toggle" @click="toggleExpandedLog(entry.id)">
                                {{ expandedLogId === entry.id ? '收起排查建议' : '查看错误含义与排查建议' }}
                            </button>
                            <p v-if="expandedLogId === entry.id" class="usage-log-explain-body">{{ entry.errorExplanation }}</p>
                        </div>
                    </div>
                </div>
                <div v-else class="empty-state">
                    <svg fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"></path>
                    </svg>
                    <p>暂无 ACP 诊断日志</p>
                    <small>发起 ACP 对话、刷新状态、触发护栏或报错后会自动记录在这里（纯内存脱敏，零轮询）</small>
                </div>
            </template>

            <!-- ==================== 提示词检视器弹窗（纯内存按需读取，绝不落盘） ==================== -->
            <div v-if="acpSettings.acpEnabled !== false && acpState.promptInspector && acpState.promptInspector.open" class="usage-inspector-backdrop"
                @click.self="$emit('close-acp-prompt-inspector')">
                <div class="usage-inspector-modal" role="dialog" aria-label="ACP 提示词检视器">
                    <div class="usage-inspector-modal__head">
                        <div>
                            <strong>ACP 提示词检视器</strong>
                            <span v-if="acpState.promptInspector.targetLabel" class="usage-acp-pill ml-2">{{ acpState.promptInspector.targetLabel }}</span>
                            <span v-if="acpState.promptInspector.data?.source" class="usage-acp-pill ml-1">
                                {{ acpState.promptInspector.data.source === 'memory' ? '内存实时' : (acpState.promptInspector.data.source === 'transcript' ? '磁盘只读回溯' : '无记录') }}
                            </span>
                        </div>
                        <button type="button" class="usage-range-button" @click="$emit('close-acp-prompt-inspector')">关闭</button>
                    </div>
                    <div class="usage-inspector-modal__body">
                        <div v-if="acpState.promptInspector.loading" class="usage-control-desc">正在读取本轮发送与回复分段...</div>
                        <div v-else-if="acpState.promptInspector.error" class="usage-acp-alert">{{ acpState.promptInspector.error }}</div>
                        <template v-else-if="activeInspectorTurn">
                            <div v-if="inspectorTurns.length > 1" class="usage-inspector-turns">
                                <button v-for="(t, idx) in inspectorTurns" :key="t.turnNumber + '-' + idx" type="button"
                                    class="usage-range-button" :class="{ 'is-filtered': inspectorTurnIndex === idx }"
                                    @click="inspectorTurnIndex = idx">
                                    第 {{ t.turnNumber }} 轮 ({{ t.mode === 'full' ? '全量' : '增量' }})
                                </button>
                            </div>
                            <div class="usage-inspector-summary">
                                <span>模式：<b>{{ activeInspectorTurn.mode === 'full' ? '全量发送' : '增量发送' }}</b></span>
                                <span v-if="activeInspectorTurn.rawTokens !== null">原始估算：<b>{{ formatCount(activeInspectorTurn.rawTokens) }}</b></span>
                                <span>实际发送估算：<b>{{ formatCount(activeInspectorTurn.sentTokens) }}</b></span>
                                <span v-if="activeInspectorTurn.savedTokens > 0" class="text-green-600">本轮节省：<b>{{ formatCount(activeInspectorTurn.savedTokens) }}</b></span>
                                <span v-if="activeInspectorTurn.cacheReadTokens !== null">官方缓存读：<b>{{ formatCount(activeInspectorTurn.cacheReadTokens) }}</b></span>
                            </div>
                            <div class="usage-inspector-section-title">↑ 本轮实际发送给 ACP 的分段</div>
                            <div v-for="seg in activeInspectorTurn.sentSegments" :key="seg.id" class="usage-inspector-seg">
                                <div class="usage-inspector-seg__head">
                                    <span class="usage-acp-pill">{{ seg.label }}</span>
                                    <span class="font-mono text-xs">~{{ formatCount(seg.tokens) }} tok</span>
                                    <button type="button" class="usage-range-button ml-auto" @click="copyPlainText(seg.content)">复制</button>
                                </div>
                                <pre class="usage-inspector-seg__body">{{ seg.content }}</pre>
                            </div>
                            <template v-if="activeInspectorTurn.thought || activeInspectorTurn.reply">
                                <div class="usage-inspector-section-title mt-3">↓ 模型回复</div>
                                <div v-if="activeInspectorTurn.thought" class="usage-inspector-seg">
                                    <div class="usage-inspector-seg__head">
                                        <span class="usage-acp-pill">思考过程</span>
                                        <span class="font-mono text-xs">~{{ formatCount(activeInspectorTurn.thought.tokens) }} tok</span>
                                        <button type="button" class="usage-range-button ml-auto" @click="copyPlainText(activeInspectorTurn.thought.content)">复制</button>
                                    </div>
                                    <pre class="usage-inspector-seg__body">{{ activeInspectorTurn.thought.content }}</pre>
                                </div>
                                <div v-if="activeInspectorTurn.reply" class="usage-inspector-seg">
                                    <div class="usage-inspector-seg__head">
                                        <span class="usage-acp-pill is-reused">回复正文</span>
                                        <span class="font-mono text-xs">~{{ formatCount(activeInspectorTurn.reply.tokens) }} tok</span>
                                        <button type="button" class="usage-range-button ml-auto" @click="copyPlainText(activeInspectorTurn.reply.content)">复制</button>
                                    </div>
                                    <pre class="usage-inspector-seg__body">{{ activeInspectorTurn.reply.content }}</pre>
                                </div>
                            </template>
                        </template>
                        <div v-else class="usage-control-desc">未找到该会话的提示词追踪记录（检视器仅在进程内存中保留最近 20 轮，重启后仅可回溯磁盘存在的 transcript）。</div>
                    </div>
                </div>
            </div>
        </div>`
};
