// MiMo-V2.5-TTS 音色工作室（音色设计 / 音色克隆 / 导演演绎）、TTSHub 音色与多角色音色绑定控制器（ES Module）。

const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取音频文件失败'));
    reader.readAsDataURL(file);
});

export const createTtsStudioController = ({
    Vue,
    tts,
    settings,
    ttsState,
    activeVoiceBindings,
    characters,
    user,
    BUILTIN_PROMPTS,
    acpProvider,
    buildApiEndpoint,
    requestChatCompletion,
    resolveProviderRequestTarget,
    isProviderTargetReady,
    resolveRequestReasoningEffort,
    generateUUID,
    showToast
}) => {
    const { reactive, computed, watch } = Vue;

    const describeCharacterForTts = (name) => {
        const target = String(name || '').trim();
        const card = (Array.isArray(characters.value) ? characters.value : [])
            .find(item => String(item?.name || '').trim() === target);
        if (!card) return `（角色库里没有叫「${target}」的角色卡，请只按这个名字与上面的补充要求推测一副合适的嗓子）`;
        return [
            card.description || card.char_persona || '',
            card.personality ? `性格：${card.personality}` : '',
            card.scenario ? `场景：${card.scenario}` : ''
        ].filter(Boolean).join('\n').slice(0, 4000);
    };

    const requestTtsAssistantText = async ({ system, prompt, temperature = 0.9 }) => {
        const target = resolveProviderRequestTarget(settings.model, settings.modelProviderId);
        if (!isProviderTargetReady(target)) {
            throw new Error('请先在「API 连接与服务」里配置可用的主模型');
        }
        if (target.kind === 'acp') {
            if (!settings.acpAllowAuxTasks) {
                throw new Error('合规保护已拦截：TTS 音色/导演辅助生成默认不走 Google Antigravity ACP。请在「设置 → Google Antigravity ACP」中开启「允许辅助任务使用 ACP」或切换为 API Key 主模型。');
            }
            const result = await acpProvider.requestChatCompletion({
                endpoint: target.url,
                bridgeToken: target.bridgeToken || '',
                model: settings.model,
                reasoningEffort: String(settings.reasoningEffort || '').trim(),
                conversationKey: 'aux::tts_assistant',
                resetSession: true,
                stream: false,
                messages: [
                    { role: 'system', content: system },
                    { role: 'user', content: prompt }
                ]
            });
            return String(result?.content || '').trim();
        }
        const reasoningEffort = resolveRequestReasoningEffort(settings.model, settings.reasoningEffort, target.url);
        const result = await requestChatCompletion({
            url: buildApiEndpoint(target.url, 'chat/completions'),
            apiKey: target.apiKey,
            model: settings.model,
            temperature,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: prompt }
            ]
        });
        return String(result?.content || '').trim();
    };

    const forgetMimoVoiceEverywhere = (value) => {
        const target = String(value || '').trim();
        settings.ttsVoiceBindings = (Array.isArray(settings.ttsVoiceBindings) ? settings.ttsVoiceBindings : [])
            .filter(item => String(item?.voice || '').trim() !== target);
        if (String(settings.ttsMimoVoice || '').trim() === target) {
            settings.ttsMimoVoice = tts.mimoVoiceValue('preset', tts.MIMO_BUILTIN_VOICES[0].name);
        }
    };

    // --- 音色设计 ---
    const addMimoVoiceDesign = () => {
        const name = String(ttsState.mimoDesignName || '').trim();
        const description = String(ttsState.mimoDesignDescription || '').trim();
        if (!name) {
            showToast('请先填写音色名（通常就是角色名）', 'warning');
            return;
        }
        if (!description) {
            showToast('音色设计必须有一段音色描述，可以点「AI 生成描述」', 'warning');
            return;
        }
        const list = Array.isArray(settings.ttsMimoVoiceDesigns) ? settings.ttsMimoVoiceDesigns : [];
        const others = list.filter(item => String(item?.name || '').trim() !== name);
        settings.ttsMimoVoiceDesigns = [...others, { name, description }];
        settings.ttsMimoVoice = tts.mimoVoiceValue('design', name);
        ttsState.mimoDesignName = '';
        ttsState.mimoDesignDescription = '';
        ttsState.mimoDesignHint = '';
        showToast(`已保存设计音色「${name}」并设为默认音色`, 'success');
    };

    const removeMimoVoiceDesign = (name) => {
        const target = String(name || '').trim();
        const list = Array.isArray(settings.ttsMimoVoiceDesigns) ? settings.ttsMimoVoiceDesigns : [];
        if (!list.some(item => String(item?.name || '').trim() === target)) {
            showToast('这条音色不在设计库里', 'warning');
            return;
        }
        settings.ttsMimoVoiceDesigns = list.filter(item => String(item?.name || '').trim() !== target);
        forgetMimoVoiceEverywhere(tts.mimoVoiceValue('design', target));
        showToast('已删除设计音色', 'success');
    };

    const generateMimoVoiceDesign = async () => {
        const name = String(ttsState.mimoDesignName || '').trim();
        if (!name) {
            showToast('请先填写要设计的角色名或音色名', 'warning');
            return;
        }
        ttsState.mimoGenerating = 'design';
        try {
            const prompt = BUILTIN_PROMPTS.buildMimoVoiceDesignPrompt({
                characterName: name,
                characterInfo: describeCharacterForTts(name),
                userName: String(user?.name || '').trim(),
                extra: String(ttsState.mimoDesignHint || '').trim()
            });
            const text = await requestTtsAssistantText({
                system: '你是资深配音导演，只输出可直接使用的音色描述正文，不要任何解释或引号。',
                prompt
            });
            if (!text) throw new Error('模型没有返回内容');
            ttsState.mimoDesignDescription = text.replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '');
            showToast('音色描述已生成，确认后点「保存音色」', 'success');
        } catch (error) {
            showToast(`AI 生成失败：${error?.message || error}`, 'error', 4000);
        } finally {
            ttsState.mimoGenerating = '';
        }
    };

    // --- TTSHub 本地参考音色 ---
    const hubDraft = reactive({ file: null, name: '', busy: false });
    const hubVoice = computed(() => settings.ttsHubVoices?.find(v => v.id === settings.ttsHubRefAudio));
    const resetHubDraft = () => {
        hubDraft.file = null;
        hubDraft.name = hubVoice.value?.name || '';
    };
    watch(hubVoice, resetHubDraft, { immediate: true });

    const pickHubFile = (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        if (!/\.(mp3|wav)$/i.test(file.name) || !file.size || file.size > 5 * 1024 * 1024) {
            return showToast('请选择不超过 5 MB 的非空 WAV 或 MP3 文件', 'warning');
        }
        hubDraft.file = file;
        hubDraft.name = file.name.replace(/\.[^.]+$/, '').slice(0, 60);
    };

    const saveHubVoice = async () => {
        const { file, busy } = hubDraft;
        const name = hubDraft.name.trim();
        const current = hubVoice.value;
        if (busy || (!file && !current)) return;
        if (!name) return showToast('请输入音色名称', 'warning');
        const list = settings.ttsHubVoices || [];
        if (list.some(v => v.name === name && (file || v.id !== current.id))) {
            return showToast('已有同名音色，请换一个名称', 'warning');
        }
        if (!file) {
            current.name = name;
            resetHubDraft();
            return showToast('音色已重命名', 'success');
        }
        hubDraft.busy = true;
        try {
            const data = await readFileAsBase64(file);
            if (file !== hubDraft.file) return;
            const id = 'sample:' + generateUUID();
            const ext = file.name.split('.').pop().toLowerCase();
            settings.ttsHubVoices = [...list, { id, name, ext, data, text: '' }];
            settings.ttsHubRefAudio = id;
            resetHubDraft();
            showToast('音色已保存并设为默认', 'success');
        } catch (error) {
            showToast('保存失败：' + error.message, 'error');
        } finally {
            hubDraft.busy = false;
        }
    };

    const removeHubVoice = () => {
        const voice = hubVoice.value;
        if (!voice || !window.confirm('删除音色「' + voice.name + '」并解除相关角色绑定？')) return;
        settings.ttsHubVoices = settings.ttsHubVoices.filter(v => v.id !== voice.id);
        settings.ttsHubVoiceBindings = (settings.ttsHubVoiceBindings || []).filter(v => v.voice !== voice.id);
        if (ttsState.newVoiceBindingVoice === voice.id) ttsState.newVoiceBindingVoice = '';
        settings.ttsHubRefAudio = tts.listVoices(settings)[0]?.value || '';
    };

    // --- MiMo 音色克隆 ---
    const pickMimoCloneFile = async (event) => {
        const input = event?.target;
        const file = input?.files?.[0];
        if (input) input.value = '';
        if (!file) return;
        if (!/\.(mp3|wav)$/i.test(file.name)) {
            showToast('音色克隆只支持 mp3 / wav 音频样本', 'warning');
            return;
        }
        if (file.size > tts.MIMO_VOICE_CLONE_MAX_BYTES) {
            showToast(`音频样本不能超过 ${Math.round(tts.MIMO_VOICE_CLONE_MAX_BYTES / 1024 / 1024)} MB（官方限制）`, 'warning');
            return;
        }
        ttsState.mimoCloneBusy = true;
        try {
            ttsState.mimoCloneData = await readFileAsBase64(file);
            ttsState.mimoCloneMime = /\.mp3$/i.test(file.name) ? 'audio/mpeg' : 'audio/wav';
            ttsState.mimoCloneFileName = file.name;
            if (!String(ttsState.mimoCloneName || '').trim()) {
                ttsState.mimoCloneName = file.name.replace(/\.(mp3|wav)$/i, '');
            }
            showToast('音频样本已就绪，点「保存克隆音色」', 'success');
        } catch (error) {
            showToast(`读取音频失败：${error?.message || error}`, 'error', 4000);
        } finally {
            ttsState.mimoCloneBusy = false;
        }
    };

    const addMimoVoiceClone = () => {
        const name = String(ttsState.mimoCloneName || '').trim();
        if (!name) {
            showToast('请先给这个克隆音色起个名字', 'warning');
            return;
        }
        if (!ttsState.mimoCloneData) {
            showToast('请先选择一段 mp3 / wav 音频样本', 'warning');
            return;
        }
        const list = Array.isArray(settings.ttsMimoVoiceClones) ? settings.ttsMimoVoiceClones : [];
        const others = list.filter(item => String(item?.name || '').trim() !== name);
        settings.ttsMimoVoiceClones = [...others, {
            name,
            mime: ttsState.mimoCloneMime || 'audio/wav',
            data: ttsState.mimoCloneData
        }];
        settings.ttsMimoVoice = tts.mimoVoiceValue('clone', name);
        ttsState.mimoCloneName = '';
        ttsState.mimoCloneData = '';
        ttsState.mimoCloneMime = '';
        ttsState.mimoCloneFileName = '';
        showToast(`已保存克隆音色「${name}」并设为默认音色`, 'success');
    };

    const removeMimoVoiceClone = (name) => {
        const target = String(name || '').trim();
        const list = Array.isArray(settings.ttsMimoVoiceClones) ? settings.ttsMimoVoiceClones : [];
        if (!list.some(item => String(item?.name || '').trim() === target)) {
            showToast('这条音色不在克隆库里', 'warning');
            return;
        }
        settings.ttsMimoVoiceClones = list.filter(item => String(item?.name || '').trim() !== target);
        forgetMimoVoiceEverywhere(tts.mimoVoiceValue('clone', target));
        showToast('已删除克隆音色', 'success');
    };

    // --- MiMo 导演演绎 ---
    const addMimoDirection = () => {
        const name = String(ttsState.mimoDirectionName || '').trim();
        const direction = String(ttsState.mimoDirectionDraft || '').trim();
        if (!name) {
            showToast('请先填写角色名（与卡片里的写法一致）', 'warning');
            return;
        }
        if (!direction) {
            showToast('导演演绎内容不能为空，可以点「AI 生成导演演绎」', 'warning');
            return;
        }
        const list = Array.isArray(settings.ttsMimoDirections) ? settings.ttsMimoDirections : [];
        const others = list.filter(item => String(item?.name || '').trim() !== name);
        settings.ttsMimoDirections = [...others, { name, direction }];
        ttsState.mimoDirectionName = '';
        ttsState.mimoDirectionDraft = '';
        ttsState.mimoDirectionHint = '';
        showToast(`已为「${name}」保存导演演绎`, 'success');
    };

    const removeMimoDirection = (name) => {
        const target = String(name || '').trim();
        const list = Array.isArray(settings.ttsMimoDirections) ? settings.ttsMimoDirections : [];
        if (!list.some(item => String(item?.name || '').trim() === target)) {
            showToast('没有这条导演演绎', 'warning');
            return;
        }
        settings.ttsMimoDirections = list.filter(item => String(item?.name || '').trim() !== target);
        showToast('已删除导演演绎', 'success');
    };

    const generateMimoDirection = async () => {
        const name = String(ttsState.mimoDirectionName || '').trim();
        if (!name) {
            showToast('请先填写要写导演演绎的角色名', 'warning');
            return;
        }
        ttsState.mimoGenerating = 'direction';
        try {
            const prompt = BUILTIN_PROMPTS.buildMimoDirectionPrompt({
                characterName: name,
                characterInfo: describeCharacterForTts(name),
                userName: String(user?.name || '').trim(),
                userPersona: String(user?.description || user?.preferences || '').trim(),
                extra: String(ttsState.mimoDirectionHint || '').trim()
            });
            const text = await requestTtsAssistantText({
                system: '你是资深配音导演，只输出「角色：/场景：/指导：」三段式脚本正文，不要任何解释。',
                prompt,
                temperature: 1
            });
            if (!text) throw new Error('模型没有返回内容');
            ttsState.mimoDirectionDraft = text;
            showToast('导演演绎已生成，确认后点「保存导演演绎」', 'success');
        } catch (error) {
            showToast(`AI 生成失败：${error?.message || error}`, 'error', 4000);
        } finally {
            ttsState.mimoGenerating = '';
        }
    };

    // --- 多角色音色绑定 ---
    const ttsVoiceBindingOptions = computed(() => {
        const list = tts.listVoices(settings);
        const fallback = tts.defaultVoiceFor(settings);
        const values = list.map(item => item.value);
        if (fallback && !values.includes(fallback)) {
            list.unshift({ value: fallback, label: `${fallback}（当前默认）` });
        }
        return list;
    });

    const addTtsVoiceBinding = () => {
        const name = String(ttsState.newVoiceBindingName || '').trim();
        const voice = String(ttsState.newVoiceBindingVoice || '').trim();
        if (!name) {
            showToast('请先填写角色名', 'warning');
            return;
        }
        if (!voice) {
            showToast('请先选择音色', 'warning');
            return;
        }
        const others = activeVoiceBindings.value.filter(item => String(item?.name || '').trim() !== name);
        activeVoiceBindings.value = [...others, { name, voice }];
        ttsState.newVoiceBindingName = '';
        showToast(`已把「${name}」绑定到该音色`, 'success');
    };

    const removeTtsVoiceBinding = (name) => {
        const target = String(name || '').trim();
        activeVoiceBindings.value = activeVoiceBindings.value.filter(item => String(item?.name || '').trim() !== target);
        showToast('已解除绑定', 'success');
    };

    return {
        describeCharacterForTts,
        requestTtsAssistantText,
        forgetMimoVoiceEverywhere,
        addMimoVoiceDesign,
        removeMimoVoiceDesign,
        generateMimoVoiceDesign,
        hubDraft,
        hubVoice,
        resetHubDraft,
        pickHubFile,
        saveHubVoice,
        removeHubVoice,
        pickMimoCloneFile,
        addMimoVoiceClone,
        removeMimoVoiceClone,
        addMimoDirection,
        removeMimoDirection,
        generateMimoDirection,
        ttsVoiceBindingOptions,
        addTtsVoiceBinding,
        removeTtsVoiceBinding
    };
};
