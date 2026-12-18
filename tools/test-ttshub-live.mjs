// node tools/test-ttshub-live.mjs D:/ref.wav output-dir indextts qwentts mosstts
import { once } from 'node:events';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createDevServer } from './serve.mjs';

globalThis.window = {};
await import('../assets/js/tts-services.js');
const tts = window.RPHubTts;
const [ref, out, ...providers] = process.argv.slice(2);
if (!ref || !out || !providers.length || !providers.every(tts.isHub)) throw Error('需要参考音频路径、输出目录和 TTSHub 引擎名');
await mkdir(out, { recursive: true });
const server = createDevServer();
await once(server.listen(0, '127.0.0.1'), 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const request = fetch;
globalThis.fetch = (url, init) => request(url, { ...init, headers: { origin, ...init?.headers } });
try {
    for (const provider of providers) {
        const settings = { ...tts.DEFAULTS, ttsProvider: provider, ttsHubRefAudio: ref, ttsHubEndpoint: origin + '/tts-hub' };
        try {
            console.log(provider, await tts.testConnection(settings));
            const emotion = provider === 'indextts' ? '|happy' : '';
            const [part] = tts.buildSpeechParts('[[voice:小雨' + emotion + ']]『[[tone:诶]]，你听，[[ono:咚咚]]，有人敲门啦！』[[/voice]]', settings);
            console.log(part.text, part.emotion);
            if (!part.text.includes('诶') || !part.text.includes('咚咚') || part.text.includes('[[')) throw Error('语音标记转换失败');
            const start = Date.now();
            const blob = await tts.synthesize(part.text, settings, part);
            const wav = Buffer.from(await blob.arrayBuffer());
            if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw Error('无效 WAV');
            let peak = 0, duration = 0;
            for (let i = 12; i + 8 <= wav.length;) {
                const size = wav.readUInt32LE(i + 4);
                if (wav.toString('ascii', i, i + 4) === 'data') {
                    duration = size / wav.readUInt32LE(28);
                    for (let j = i + 8; j < i + 8 + size; j += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(j)));
                    break;
                }
                i += 8 + size + (size % 2);
            }
            if (!peak || !duration) throw Error('空白音频');
            await writeFile(join(out, provider + '.wav'), wav);
            console.log({ ms: Date.now() - start, duration, peak, rate: wav.readUInt32LE(24), bits: wav.readUInt16LE(34) });
        } catch (error) {
            process.exitCode = 1;
            console.error(provider, error.message);
        }
    }
} finally {
    server.close();
}
