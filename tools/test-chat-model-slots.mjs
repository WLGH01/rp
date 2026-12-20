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
const settings = { qualityModel: 'legacy', apiProviderId: 'provider-a', acpEnabled: true };
const currentModelMode = { value: 'quality' };
const context = vm.createContext({
    settings, currentModelMode, window: {}, Vue: {},
    computed: fn => ({ get value() { return fn(); } }),
    getApiProviderById: id => !settings.acpEnabled && id === 'antigravity-acp' ? null : { id, name: id }
});
vm.runInContext(source('acp-provider.js'), context);
context.acpProvider = context.window.RPHubAcpProvider;
const slots = vm.runInContext([
    between('const isKnownProviderId =', 'const getApiProviderByUrl ='),
    between('const getPresetSetBoundModels =', 'const syncLegacyBoundModelMirror ='),
    between('const applyBoundModelFromPresetSet =', 'const removeActivePresetBoundModel ='),
    between('const resolveProviderRequestTarget =', 'const isProviderTargetReady ='),
    between('const CHAT_MODEL_SLOT_MODES =', 'const CHAT_SLOT_TARGET_MODES ='),
    between('const chatModelSlots = computed', 'const reconcileModelProviderBindings ='),
    between('const selectQuickModels =', 'const selectModel ='),
    '({ chatModelSlots, visibleChatModelSlots, selectQuickModels, normalizeChatModelSlots, applyBoundModelFromPresetSet, resolveProviderRequestTarget })'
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

const acp = { providerId: context.acpProvider.ACP_PROVIDER_ID, model: 'disabled-model' };
settings.chatModelSlots[1] = acp;
settings.acpEnabled = false;
slots.normalizeChatModelSlots();
assert.equal(slots.visibleChatModelSlots.value[1].model, '');
assert.equal(slots.resolveProviderRequestTarget(acp.model, acp.providerId).kind, 'disabled');
assert.equal(slots.applyBoundModelFromPresetSet({ boundModels: [acp] }), '');
assert.equal(slots.applyBoundModelFromPresetSet({ boundModel: acp.model }), '');
assert.equal(settings.modelProviderId, 'provider-a');
slots.selectQuickModels(slots.visibleChatModelSlots.value);
assert.equal(settings.chatModelSlots[1].providerId, acp.providerId);
settings.acpEnabled = true;
assert.equal(slots.visibleChatModelSlots.value[1].model, acp.model);
assert.equal(slots.applyBoundModelFromPresetSet({ boundModels: [acp] }), acp.model);
assert.equal(settings.modelProviderId, acp.providerId);
console.log('ACP disabled preset selection, request blocking and slot restoration passed');

settings.chatModelSlots = [settings.chatModelSlots[0], {}, {}, {}, {}, acp];
settings.acpEnabled = false;
slots.normalizeChatModelSlots();
editor.slotModels = slots.visibleChatModelSlots.value;
editor.currentSlotMode = currentModelMode.value;
modal.watch.show.call(editor, true);
assert.equal(editor.draftSlotModels[5].disabled, true);
assert.equal(editor.activeSlot, 0);
editor.addSlot();
assert.equal(settings.chatModelSlots.length, 7);
editor.clearSlot();
editor.focusSlot(5);
editor.clearSlot();
editor.chooseModel({ id: 'other', providerId: 'provider-a' });
slots.selectQuickModels(editor.draftSlotModels.slice(0, 5));
assert.equal(settings.chatModelSlots.length, 6);
assert.equal(settings.modelProviderId, acp.providerId);
assert.equal(settings.model, acp.model);
settings.acpEnabled = true;
assert.equal(slots.visibleChatModelSlots.value[5].model, acp.model);
console.log('Disabled active model and final extra slot survive editing');
