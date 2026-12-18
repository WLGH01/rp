import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const scope = { console, setTimeout, clearTimeout };
scope.window = scope;
vm.createContext(scope);
for (const file of ['vendor/js-yaml/dist/js-yaml.min.js', 'js/mvu.js', 'js/tavern-helper.js']) {
    vm.runInContext(fs.readFileSync(new URL('../assets/' + file, import.meta.url), 'utf8'), scope);
}
const mvu = scope.RPHubMvu;
const entries = [{ comment: '[InitVar] 初始状态', enabled: false, content: '人物:\n  生命: 8\n背包: []' }];
const messages = [
    { role: 'assistant', content: "<UpdateVariable>_.set('人物.生命', 8, 9);</UpdateVariable>" },
    { role: 'user', content: "<UpdateVariable>_.add('人物.生命', 100);</UpdateVariable>" },
    { role: 'assistant', content: '<UpdateVariable><JSONPatch>[{"op":"delta","path":"/人物/生命","value":3},{"op":"add","path":"/背包/-","value":"药"}]</JSONPatch></UpdateVariable>' }
];
const timeline = () => mvu.timeline(entries, messages);
assert.equal(timeline()(0).人物.生命, 9);
assert.equal(timeline()(1).人物.生命, 9);
const current = timeline()();
assert.equal(current.人物.生命, 12);
assert.equal(current.背包[0], '药');
assert.equal(mvu.render("<% if (getvar('stat_data.人物.生命') > 10) { %><%= variables.stat_data.人物.生命 %><% } else { %>低<% } %>", current), '12');
assert.equal(mvu.render('{{get_message_variable::stat_data.背包[0]}}', current), '药');
assert.equal(mvu.render("<%= _.get(variables, 'stat_data.人物.生命') %>", current), '12');
const formatted = mvu.render('{{format_message_variable::stat_data}}', current);
assert.equal(JSON.parse(formatted).人物.生命, 12);
const created = mvu.update({ actors: {} }, '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/actors/new","value":{"hp":6}}]</JSONPatch></UpdateVariable>');
assert.equal(created.actors.new.hp, 6);
const copy = mvu.set({}, 'stat_data.bag.coin', 15);
assert.equal(mvu.read(copy, 'stat_data.bag.coin'), 15);
assert.throws(() => mvu.set({}, '__proto__.bad', 1));
assert.equal(mvu.render('<%= alert(1) %>', current), '<%= alert(1) %>');
assert.match(mvu.render('<StatusPlaceHolderImpl/>', current, true), /角色状态/);
assert.equal(mvu.render('<%= stat_data.name %>', { name: '<b>' }, true), '&lt;b&gt;');
assert.equal(mvu.render('正文' + messages[2].content, current, true), '正文');
assert.throws(() => mvu.read({}, '__proto__.bad'));
assert.equal(mvu.timeline([], [])(), null);
const runtime = scope.RPHubTavernHelper.createRuntime({
    getSettings: () => ({}), getChatHistory: () => messages,
    getMvuState: id => timeline()(id)
});
const api = runtime.api;
assert.equal(api.getVariables({ type: 'message', message_id: -2 }).stat_data.人物.生命, 9);
await api.waitGlobalInitialized('Mvu');
assert.equal(api.Mvu.getMvuData().stat_data.人物.生命, 12);
api.Mvu.replaceMvuData({ stat_data: { 人物: { 生命: 20 } } });
assert.equal(api.Mvu.getMvuData().stat_data.人物.生命, 20);
messages.pop();
assert.equal(api.Mvu.getMvuData().stat_data.人物.生命, 9);
let selected = -1;
const selector = scope.RPHubTavernHelper.createRuntime({
    getSettings: () => ({}), getChatHistory: () => messages,
    getGreetingSwipes: () => ['start', 'next'],
    switchGreeting: (_, id) => { selected = id; }
}).api;
const [first] = selector.getChatMessages(0, { include_swipe: true });
await selector.setChatMessage(first.swipes[1], 0, { swipe_id: 1, refresh: 'display_and_render_current' });
assert.equal(selected, 1);
let updated = 0;
const listener = api.eventOn(api.Mvu.events.VARIABLE_UPDATE_ENDED, () => updated++);
await api.errorCatched(async () => runtime.emit(api.Mvu.events.VARIABLE_UPDATE_ENDED))();
listener.stop();
runtime.emit(api.Mvu.events.VARIABLE_UPDATE_ENDED);
assert.equal(updated, 1);
console.log('MVU import, floor replay, EJS, macros and TavernHelper checks passed.');
