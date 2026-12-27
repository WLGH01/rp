// Coalesce SSE bursts. Never apply a read that raced a local write or a switch.
(function () {
    window.applyRemoteSettings = (bundle, { settings, memorySettings, worldInfoSettings, user }) => {
        for (const [target, source] of [[settings, bundle.settings], [memorySettings, bundle.memorySettings],
            [worldInfoSettings, bundle.worldinfoSettings], [user, bundle.userPersona]]) {
            for (const [key, value] of Object.entries(source || {})) {
                if (Object.hasOwn(target, key) && JSON.stringify(target[key]) !== JSON.stringify(value)) target[key] = value;
            }
        }
    };

    const liveCollections = ['global_worldinfo', 'global_regex', 'global_ui_templates', 'active_tools'];
    const readRemote = ({ client, activeId, apply }) => async (batch, valid) => {
        if (batch.has('full_reload')) { window.location.reload(); return true; }
        const id = activeId();
        const reloadSession = id && ['branches', 'chat', 'classic_memories'].some(k => batch.has(k));
        const keys = liveCollections.filter(key => batch.has('collection:' + key));
        const [cards, detail, bundle, session, collections] = await Promise.all([
            batch.has('characters') && client.readCards(),
            batch.has('characters') && id && client.fetchCharacterDetail(id).catch(err => {
                if (err.status !== 404) throw err;
                return null;
            }),
            batch.has('settings') && client.readBundle(),
            reloadSession && client.fetchCharacterSession(id, { force: true, forDisplay: true, incremental: true, reuseDisplayed: true }),
            Promise.all(keys.map(async key => [key, await client.readCollection(key)]))
        ]);
        if (!valid()) return false;
        await apply({ id, cards, detail, bundle, session, collections });
        return true;
    };

    window.createRemoteSync = options => {
        const { busy, version, warn, stopped = () => false, refresh = readRemote(options) } = options;
        const pending = new Set();
        let timer, running = false, delay = 100;
        const schedule = () => {
            if (!stopped() && !timer && !running && pending.size) timer = setTimeout(drain, delay);
        };
        const drain = async () => {
            timer = null;
            if (stopped()) return;
            if (busy()) { delay = 350; schedule(); return; }
            running = true;
            const batch = new Set(pending);
            pending.clear();
            const before = version();
            const valid = () => !stopped() && !busy() && before === version() && !pending.size;
            try {
                if (!await refresh(batch, valid)) batch.forEach(key => pending.add(key));
                delay = 100;
            } catch (error) {
                batch.forEach(key => pending.add(key));
                if (delay < 1000) warn(error);
                delay = Math.min(15000, Math.max(delay * 2, 1000));
            } finally {
                running = false;
                schedule();
            }
        };
        return evt => {
            if (stopped()) return;
            const key = evt?.entity;
            if (evt?.scopeId && options.activeId && evt.scopeId.split('::branch::')[0] !== options.activeId()) return;
            if (key === 'reconnect') {
                ['characters', 'settings', 'branches'].forEach(k => pending.add(k));
                liveCollections.forEach(k => pending.add('collection:' + k));
            } else if (key === 'collection' && liveCollections.includes(evt.key)) {
                pending.add('collection:' + evt.key);
            } else if (['full_reload', 'characters', 'settings', 'branches', 'chat', 'classic_memories'].includes(key)) pending.add(key);
            schedule();
        };
    };
})();
