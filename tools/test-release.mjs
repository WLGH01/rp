// Keep the local release check and the pre-publish job identical.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const checks = [
    ['build-frontend', '--check'],
    ...[
        'frontend-modules', 'summary-upgrade', 'server-multitenant', 'device-sync',
        'character-switch', 'autosave', 'cardvault-sync', 'auto-backup',
        'backup-rotation', 'chat-memory', 'chat-model-slots', 'lorebook-cache', 'sync-state'
    ].map(name => ['test-' + name])
];
for (const [name, ...args] of checks) {
    console.log('\n--- ' + name + ' ---');
    const result = spawnSync(process.execPath, ['tools/' + name + '.mjs', ...args], {
        cwd: root, stdio: 'inherit'
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(name + ' failed (' + (result.signal || result.status) + ')');
}
console.log('Passed ' + checks.length + ' release checks.');
