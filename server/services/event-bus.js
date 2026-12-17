// 按 user_id 严格隔离的多端实时变更事件总线（SSE）。
// 同一账号的手机、电脑、平板在线时，任一端写入数据都会立即广播轻量变更通知给其它端，
// 无需手动点击同步或整页刷新；严禁跨 user_id 泄露事件。

export const createUserEventBus = () => {
    // userId -> Set<{ res, clientId, heartbeat }>
    const channels = new Map();

    const subscribe = (userId, { res, clientId = '', onInventoryChange = null }) => {
        const key = String(userId || '');
        if (!key) return () => {};
        let subscribers = channels.get(key);
        if (!subscribers) {
            subscribers = new Set();
            channels.set(key, subscribers);
        }
        const entry = {
            res, onInventoryChange,
            clientId: String(clientId || ''),
            heartbeat: setInterval(() => {
                if (res.writableEnded || res.destroyed) return;
                try { res.write(': keepalive\n\n'); } catch { }
            }, 25_000)
        };
        subscribers.add(entry);

        const cleanup = () => {
            clearInterval(entry.heartbeat);
            subscribers.delete(entry);
            if (subscribers.size === 0) channels.delete(key);
        };
        res.on('close', cleanup);
        return cleanup;
    };

    const publish = (userId, event, { excludeClientId = '', addedIds = [] } = {}) => {
        const subscribers = channels.get(String(userId || ''));
        if (!subscribers || subscribers.size === 0) return;
        const payload = `event: sync\ndata: ${JSON.stringify({ ...event, ts: Date.now() })}\n\n`;
        for (const entry of subscribers) {
            if (excludeClientId && entry.clientId && entry.clientId === excludeClientId) continue;
            if (entry.res.writableEnded || entry.res.destroyed) continue;
            if (entry.onInventoryChange) {
                // Never expose chat/settings events or full character payloads.
                const removed = event.entity === 'characters' && event.deletedUuid;
                if (addedIds.length || removed) {
                    const change = removed ? { removed: [removed] } : { added: addedIds };
                    try { entry.onInventoryChange(change); } catch { entry.res.destroy(); }
                }
                continue;
            }
            try { entry.res.write(payload); } catch { }
        }
    };

    const disconnectUser = (userId) => {
        const subscribers = channels.get(String(userId || ''));
        if (!subscribers) return;
        for (const entry of [...subscribers]) {
            clearInterval(entry.heartbeat);
            try { entry.res.end(); } catch { }
        }
        channels.delete(String(userId || ''));
    };

    const dispose = () => {
        for (const userId of [...channels.keys()]) disconnectUser(userId);
    };

    return { subscribe, publish, disconnectUser, dispose };
};
