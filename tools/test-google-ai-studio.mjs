// Run with node tools/test-google-ai-studio.mjs. No Google account or network required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable, PassThrough } from 'node:stream';
import vm from 'node:vm';
import { createLlmProxyHandler } from '../server/routes/llm-proxy.js';

const calls = [];
const model = 'gemini-test';
const upstream = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    if (url.endsWith('/embeddings')) return Response.json({ data: [{ embedding: [1] }] });
    if (!JSON.parse(init.body).stream) return Response.json({ choices: [{ message: { content: 'OK' } }] });
    return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
};
const context = vm.createContext({
    window: {}, console, setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, TextDecoder, TextEncoder, fetch: upstream
});
for (const file of ['built-in-content', 'core-utils', 'api-utils']) {
    vm.runInContext(readFileSync(new URL(`../assets/js/${file}.js`, import.meta.url), 'utf8'), context);
}
const { RPHubConfig, RPHubApiUtils, RPHubApiClient, RPHubUtils } = context.window;
const { id, apiUrl } = RPHubConfig.apiProviderOptions.find(p => p.id === 'google-ai-studio');
assert.equal(apiUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
const { buildApiEndpoint } = RPHubApiUtils;
assert.equal(buildApiEndpoint('https://example.org', 'models'), 'https://example.org/v1/models');
assert.equal(buildApiEndpoint('https://example.org/v1/', 'models'), 'https://example.org/v1/models');
assert.equal(RPHubUtils.resolveRequestReasoningEffort(model, '', apiUrl), '');
assert.equal(RPHubUtils.resolveRequestReasoningEffort(model, 'low', apiUrl), 'low');
const apiKey = 'test-key';
const list = await RPHubApiClient.requestJson({ url: buildApiEndpoint(apiUrl + '/', 'models'), apiKey });
assert.equal(list.data[0].id, model);
const messages = [{ role: 'user', content: 'Hello' }];
const sampling = { frequencyPenalty: 0, presencePenalty: 0.5, topP: 0.9, maxTokens: 256 };
const assertGooglePayload = payload => {
    assert.equal('frequency_penalty' in payload, false, 'Google rejects frequency_penalty even when zero');
    assert.equal('presence_penalty' in payload, false);
    assert.equal(payload.top_p, sampling.topP);
    assert.equal(payload.max_tokens, sampling.maxTokens);
};
for (const stream of [false, true]) {
    const reply = await RPHubApiClient.requestChatCompletion({
        url: buildApiEndpoint(apiUrl, 'chat/completions'), apiKey, model, messages, stream, ...sampling
    });
    assert.equal(reply.content, 'OK');
    assertGooglePayload(JSON.parse(calls.at(-1).init.body));
}

const proxy = createLlmProxyHandler({
    config: {}, dataRepo: { getDecryptedSecrets: () => ({ apiProviderKeys: { [id]: apiKey } }) }
});
const originalFetch = globalThis.fetch;
try {
    globalThis.fetch = upstream;
    for (const path of ['models', 'chat/completions', 'embeddings']) {
        const payload = path === 'embeddings' ? { model, input: 'Hello' } : {
            model, messages, stream: true, frequency_penalty: 0.3, presence_penalty: 0, top_p: 0.9, max_tokens: 256
        };
        const req = Readable.from([Buffer.from(JSON.stringify({ apiUrl, providerId: id, payload }))]);
        req.method = 'POST';
        req.headers = {};
        const res = new PassThrough();
        res.writeHead = status => { res.statusCode = status; };
        await proxy(req, res, { pathname: '/v1/proxy/' + path }, { user: { id: 'test' } });
        assert.equal(res.statusCode, 200);
        assert.equal(calls.at(-1).url, apiUrl + '/' + path);
        if (path === 'chat/completions') assert.match(res.read().toString(), /\[DONE\]/);
        if (path === 'chat/completions') assertGooglePayload(JSON.parse(calls.at(-1).init.body));
    }
} finally {
    globalThis.fetch = originalFetch;
}
assert.deepEqual(calls.slice(0, 3).map(call => call.url),
    ['models', 'chat/completions', 'chat/completions'].map(path => apiUrl + '/' + path));
for (const { init } of calls) assert.equal(init.headers.Authorization, 'Bearer ' + apiKey);
await RPHubApiClient.requestChatCompletion({
    url: '/v1/proxy/chat/completions', useServerProxy: true, upstreamApiUrl: apiUrl + '/',
    model, messages, ...sampling
});
assertGooglePayload(JSON.parse(calls.at(-1).init.body).payload);
await RPHubApiClient.requestChatCompletion({
    url: buildApiEndpoint('https://example.org', 'chat/completions'), apiKey, model, messages, ...sampling
});
const other = JSON.parse(calls.at(-1).init.body);
assert.equal(other.frequency_penalty, 0);
assert.equal(other.presence_penalty, 0.5);
console.log('Google AI Studio direct and proxy tests passed');
