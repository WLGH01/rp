// node tools/test-chat-model-slots.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = file => readFileSync(new URL('../assets/js/' + file, import.meta.url), 'utf8');
const app = source('app.js');
function between(start, end) {
    const from = app.indexOf(start);
    const to = app.indexOf(end, from);
    assert.ok(from >= 0 && to > from, start);
    return app.slice(from, to);
}
const settings = { qualityModel: 'legacy', apiProviderId: 'provider-a' };
const currentModelMode = { value: 'quality' };
const context = vm.createContext({
    settings, currentModelMode, window: {}, Vue: {},
    computed: fn => ({ get value() { return fn(); } }),
    getApiProviderById: id => ({ id, name: id })
});
const slots = vm.runInContext([
    between('const CHAT_MODEL_SLOT_MODES =', 'const CHAT_SLOT_TARGET_MODES ='),
    between('const chatModelSlots = computed', 'const reconcileModelProviderBindings ='),
    between('const selectQuickModels =', 'const selectModel ='),
    '({ chatModelSlots, selectQuickModels, normalizeChatModelSlots })'
].join('\n'), context);
slots.normalizeChatModelSlots();
assert.equal(settings.chatModelSlots.length, 5);
assert.equal(settings.chatModelSlots[0].model, 'legacy');
vm.runInContext(source('ui-components.js'), context);
const modal = context.window.RPHubComponents.ModelSelectorModal;
const editor = {
    ...modal.data(), ...modal.methods, target: 'quickModels', baseSlotCount: 5,
    slotModels: slots.chatModelSlots.value, currentSlotMode: 'quality',
    $nextTick() {}, $emit(event, data) {
        assert.equal(event, 'select-slots');
        slots.selectQuickModels(data);
    }
};
modal.watch.show.call(editor, true);
editor.chooseModel({ id: 'shared', providerId: 'provider-a' });
for (let i = 0; i < 10; i++) editor.addSlot();
assert.equal(editor.activeSlot, 14);
editor.chooseModel({ id: 'shared', providerId: 'provider-b' });
assert.equal(settings.qualityModel, 'shared');
assert.equal(settings.chatModelSlots[14].providerId, 'provider-b');
assert.equal(settings.modelProviderId, 'provider-a');
settings.modelProviderId = 'provider-b';
settings.chatModelSlots = JSON.parse(JSON.stringify(settings.chatModelSlots));
slots.normalizeChatModelSlots();
assert.equal(currentModelMode.value, 'slot15');
assert.equal(settings.modelProviderId, 'provider-b');
editor.clearSlot();
assert.equal(settings.chatModelSlots.length, 15);
assert.equal(settings.modelProviderId, 'provider-a');
editor.clearSlot();
assert.equal(settings.chatModelSlots.length, 14);
assert.equal(editor.activeSlot, 13);
assert.equal(settings.chatModelSlots[0].providerId, 'provider-a');
console.log('Chat slot migration, expansion, provider routing and removal passed');
