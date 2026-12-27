// Register small wrappers at startup. Expanded sections stay mounted until
// the user leaves settings so collapsing a panel preserves its local drafts.
const workspaceKey = Symbol('settings');
export const provideSettings = workspace => Vue.provide(workspaceKey, workspace);

const asyncView = loader => Vue.defineAsyncComponent({
    loader,
    delay: 160,
    loadingComponent: { template: '<div class="p-4 text-gray-500" role="status">正在加载…</div>' },
    errorComponent: { template: '<div class="p-4 text-red-600" role="alert">面板加载失败，请检查连接后重新打开。</div>' }
});

const settingsView = (load, components) => asyncView(async () => ({
    template: (await load()).default,
    components: { CustomSelect: window.RPHubCustomSelect, ...components?.() },
    setup: () => Vue.inject(workspaceKey)
}));

const settingsPanel = (load, components) => {
    const Panel = settingsView(load, components);
    return {
        props: { open: Boolean },
        setup(props) {
            let visited = false;
            return () => {
                if (props.open) visited = true;
                return visited ? Vue.h(Panel) : null;
            };
        }
    };
};

export const createFeatureViews = () => ({
    ApiSettings: settingsPanel(() => import('./views/api-settings.js'), () => ({
        AcpSettings: settingsView(() => import('./views/acp-settings.js'))
    })),
    ImageSettings: settingsPanel(() => import('./views/image-settings.js'), () => ({
        ImageStyleManager: window.RPHubImageStyleManager,
        StyleGallery: window.RPHubStyleGallery
    })),
    TtsSettings: settingsPanel(() => import('./views/tts-settings.js')),
    AdvancedSettings: settingsPanel(() => import('./views/advanced-settings.js'), () => ({
        AdminSettings: settingsView(() => import('./views/admin-settings.js'))
    })),
    TokenUsageView: asyncView(() => import('./views/token-usage.js'))
});
