import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createDevServer } from './serve.mjs';

globalThis.window = {};
await import('../assets/js/tts-services.js');
const tts = window.RPHubTts;
const requests = [];
const auth = [];
const hub = http.createServer(async (req, res) => {
    auth.push(req.headers.authorization);
    if (req.url === '/health') return res.end(JSON.stringify({ active: 'index', status: '运行中' }));
    const payload = new Response(req, { headers: { 'content-type': req.headers['content-type'] } });
    requests.push([req.url, req.headers['content-type'].startsWith('multipart/')
        ? Object.fromEntries(await payload.formData()) : await payload.json()]);
    res.writeHead(200, { 'Content-Type': 'audio/wav' }).end('RIFF');
});
const app = createDevServer();
try {
    for (const server of [hub, app]) await once(server.listen(0, '127.0.0.1'), 'listening');
    process.env.TTSHUB_PORT = hub.address().port;
    delete process.env.TTSHUB_KEY;
    const origin = 'http://127.0.0.1:' + app.address().port;
    const nativeFetch = fetch;
    globalThis.fetch = (url, init) => nativeFetch(url, { ...init, headers: { origin, ...init?.headers } });
    const settings = { ...tts.DEFAULTS, ttsHubEndpoint: origin + '/tts-hub/',
        ttsHubRefAudio: 'D:/中文.wav', ttsHubRefText: '你好', ttsHubDepth: 16,
        ttsSplitByParagraph: false, ttsHubVoiceBindings: [{ name: '小雨', voice: 'D:/2.wav' }] };
    assert.deepEqual(tts.PROVIDERS.slice(-4).map(v => v.value), ['mimo', 'indextts', 'qwentts', 'mosstts']);
    assert.equal(tts.hubBase(''), 'http://127.0.0.1:9880');
    assert.equal(tts.hubBase('192.168.1.10:9880'), 'http://192.168.1.10:9880');
    const custom = 'https://tts.example.com:9882/prefix';
    const base = tts.hubBase(custom + '/indextts/tts');
    assert.equal(base, custom);
    for (const [provider, engine] of [['qwentts', 'qwen'], ['mosstts', 'moss'], ['indextts', 'indextts']]) {
        assert.equal(base + tts.hubSpeechPath(provider), custom + '/' + engine + '/tts');
    }
    const direct = { ...settings, ttsHubEndpoint: 'http://127.0.0.1:' + hub.address().port,
        ttsProvider: 'indextts', ttsHubKey: ' test-only ' };
    await tts.testConnection(direct);
    await tts.synthesize('测试', direct);
    assert.deepEqual(auth, ['Bearer test-only', 'Bearer test-only']);
    direct.ttsHubKey = '';
    await tts.testConnection(direct);
    assert.equal(auth.at(-1), undefined);
    for (const suffix of ['/indextts/tts', '/qwen/tts/', '/moss/tts', '/health']) {
        const pasted = { ...settings, ttsProvider: 'indextts', ttsHubEndpoint: settings.ttsHubEndpoint + suffix.slice(1) };
        assert.match(await tts.testConnection(pasted), /运行中/);
        await tts.synthesize('测试', pasted);
        assert.equal(requests.at(-1)[0], '/indextts/tts');
    }
    for (const [provider, route] of [['indextts', 'indextts'], ['qwentts', 'qwen'], ['mosstts', 'moss']]) {
        settings.ttsProvider = provider;
        const status = await tts.testConnection(settings);
        assert.match(status, /运行中/);
        if (provider === 'indextts') assert.doesNotMatch(status, /请启动/);
        const audio = await tts.synthesize('你好', settings);
        assert.equal(await audio.text(), 'RIFF');
        const [url, body] = requests.at(-1);
        assert.equal(url, '/' + route + '/tts');
        assert.equal(body.text, '你好');
        assert.equal(body.spk_audio_prompt, settings.ttsHubRefAudio);
        assert.equal(body.ref_text, route === 'qwen' ? '你好' : undefined);
        assert.equal(body.n_vq_for_inference, route === 'moss' ? 16 : undefined);
        await tts.synthesize('测试', settings, { voice: tts.resolveVoiceForName(settings, '小雨') });
        assert.equal(requests.at(-1)[1].spk_audio_prompt, 'D:/2.wav');
        assert.equal(requests.at(-1)[1].ref_text, undefined);
        const [part] = tts.buildSpeechParts('[[voice:小雨|低落]]『[[tone:唉]]，[[ono:咚咚]]。』[[/voice]]', settings);
        assert.equal(part.text, '『唉，咚咚。』');
        await tts.synthesize(part.text, settings, part);
        assert.deepEqual(requests.at(-1)[1].emo_vector, route === 'indextts' ? [0,0,0,0,0,0.65,0,0] : undefined);
        const text = '字'.repeat(299) + '𠮷' + '词'.repeat(305);
        const chunks = tts.speechChunks(text, settings);
        assert.equal(chunks.join(''), text);
        if (route !== 'indextts') assert.ok(chunks.every(s => s.length <= 300 && s.isWellFormed()));
        const saved = JSON.parse(JSON.stringify({ ...settings, ttsHubLang: 'JA',
            ttsHubRefAudio: 'sample:1', ttsHubVoices: [
                { id: 'sample:1', name: '旁白', data: 'UklGRg==', ext: 'wav' },
                { id: 'sample:2', name: '角色', data: 'SUQz/wA=', ext: 'mp3', text: '原文' }
            ], ttsHubVoiceBindings: [{ name: '小雨', voice: 'sample:2' }] }));
        saved.ttsHubVoices[1].name = '新名称';
        assert.deepEqual(tts.listVoices(saved).map(v => v.label), ['旁白', '新名称']);
        await tts.synthesize('试听', saved);
        assert.equal(await requests.at(-1)[1].spk_audio_prompt.text(), 'RIFF');
        await tts.synthesize('测试', saved, { voice: tts.resolveVoiceForName(saved, '小雨'), emotion: 'happy' });
        const [path, form] = requests.at(-1);
        assert.equal(path, '/' + route + '/tts');
        assert.equal(form.spk_audio_prompt.name, 'reference.mp3');
        assert.equal(Buffer.from(await form.spk_audio_prompt.arrayBuffer()).toString('base64'), 'SUQz/wA=');
        assert.equal(form.lang, 'JA');
        assert.equal(form.ref_text, route === 'qwen' ? '原文' : undefined);
        assert.equal(form.n_vq_for_inference, route === 'moss' ? '16' : undefined);
        assert.equal(form.emo_vector, route === 'indextts' ? '[0.65,0,0,0,0,0,0,0]' : undefined);
    }
    assert.equal((await fetch(settings.ttsHubEndpoint + 'qwen/tts', {
        method: 'POST', headers: { origin: 'https://example.org' }
    })).status, 403);
    console.log('TTSHub 三个引擎、角色绑定、长文本分段和来源检查通过');
} finally {
    app.close();
    hub.close();
}
