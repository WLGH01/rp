export function createMemoryContext({
    computed, conversationBodyLength, memorySettings, classicMemories, chatHistory,
    getPostprocessedChatMessages, buildConversationTurnSnapshot, parseCot
}) {
    const isSecondaryClassicMemory = (memory) => memory?.secondaryCompressed === true;
    const getClassicMemoryTurnRange = (memory) => {
        const fallbackTurn = Math.max(1, Number(memory?.turn) || 1);
        const start = Math.max(1, Number(memory?.turnStart) || fallbackTurn);
        const end = Math.max(start, Number(memory?.turnEnd) || fallbackTurn);
        return { start, end };
    };
    const getClassicSecondaryMemoryMarker = (memory) => {
        const range = getClassicMemoryTurnRange(memory);
        return `总结记忆 第 ${range.start}-${range.end} 轮`;
    };

    const buildClassicMemoryLookup = () => {
        const byAssistantId = new Map();
        const byTurn = new Map();
        const secondaryByAssistantId = new Map();
        const secondaryRanges = [];
        classicMemories.value.filter(memory => memory.enabled !== false).forEach(memory => {
            if (isSecondaryClassicMemory(memory)) {
                (memory.sourceAssistantIds || []).forEach(id => secondaryByAssistantId.set(id, memory));
                secondaryRanges.push({
                    memory, ...getClassicMemoryTurnRange(memory),
                    turns: memory.sourceMemories?.length
                        ? new Set(memory.sourceMemories.map(source => Number(source.turn)))
                        : null
                });
                return;
            }
            (memory.sourceAssistantIds || []).forEach(id => byAssistantId.set(id, memory));
            if (memory.turn > 0 && !byTurn.has(memory.turn)) byTurn.set(memory.turn, memory);
        });
        return { byAssistantId, byTurn, secondaryByAssistantId, secondaryRanges };
    };

    const findClassicMemoryForTurn = (turnInfo, lookup) => {
        const sourceIds = (turnInfo.assistant?._sourceIndexes || [])
            .map(index => chatHistory.value[index]?.id)
            .filter(Boolean);
        return sourceIds.map(id => lookup.byAssistantId.get(id)).find(Boolean)
            || lookup.byTurn.get(turnInfo.turn);
    };

    const findSecondaryClassicMemoryForTurn = (turnInfo, lookup) => {
        const sourceIds = (turnInfo.assistant?._sourceIndexes || [])
            .map(index => chatHistory.value[index]?.id)
            .filter(Boolean);
        return sourceIds.map(id => lookup.secondaryByAssistantId.get(id)).find(Boolean)
            || lookup.secondaryRanges.find(range => range.turns
                ? range.turns.has(turnInfo.turn)
                : turnInfo.turn >= range.start && turnInfo.turn <= range.end)?.memory;
    };

    const summaryCompressedBodyLength = computed(() => {
        let predictedLength = conversationBodyLength.value;
        if (!memorySettings.enabled
            || classicMemories.value.length === 0) return predictedLength;

        const messages = getPostprocessedChatMessages(chatHistory.value, { includeSystem: false });
        const candidateCount = Math.max(0, messages.length - memorySettings.summaryKeepFloors);
        if (candidateCount === 0) return predictedLength;

        const lookup = buildClassicMemoryLookup();
        const snapshot = buildConversationTurnSnapshot(messages, { alreadyPostprocessed: true });
        const eligibleTurns = snapshot.turns.filter(turnInfo => turnInfo.messageIndexes[1] < candidateCount);
        const getRoleLength = (turnInfo, role) => {
            const sourceMessages = (turnInfo[role]?._sourceIndexes || [])
                .map(index => chatHistory.value[index])
                .filter(message => message?.role === role);
            const originalMessages = sourceMessages.length > 0 ? sourceMessages : [turnInfo[role]];
            return originalMessages.reduce(
                (total, message) => total + parseCot(message?.content || '').main.length,
                0
            );
        };
        const secondaryGroups = new Map();
        eligibleTurns.forEach(turnInfo => {
            const memory = findSecondaryClassicMemoryForTurn(turnInfo, lookup);
            if (!memory) return;
            if (!secondaryGroups.has(memory.id)) secondaryGroups.set(memory.id, { memory, turns: [] });
            secondaryGroups.get(memory.id).turns.push(turnInfo);
        });
        const secondaryTurnSet = new Set();
        secondaryGroups.forEach(({ memory, turns }) => {
            const originalLength = turns.reduce(
                (total, turnInfo) => total + getRoleLength(turnInfo, 'user') + getRoleLength(turnInfo, 'assistant'),
                0
            );
            predictedLength += getClassicSecondaryMemoryMarker(memory).length
                + parseCot(memory.summary || '').main.length
                - originalLength;
            turns.forEach(turnInfo => secondaryTurnSet.add(turnInfo.turn));
        });

        eligibleTurns.forEach(turnInfo => {
            if (secondaryTurnSet.has(turnInfo.turn)) return;
            const memory = findClassicMemoryForTurn(turnInfo, lookup);
            if (!memory?.summary) return;
            const originalLength = getRoleLength(turnInfo, 'assistant');
            predictedLength += parseCot(memory.summary).main.length - originalLength;
        });
        return Math.max(0, predictedLength);
    });
    const summaryCompressionRate = computed(() => {
        const floorCount = getPostprocessedChatMessages(chatHistory.value, { includeSystem: false }).length;
        if (floorCount <= memorySettings.summaryKeepFloors) return null;
        return conversationBodyLength.value > 0
            ? Math.max(0, Math.round((1 - summaryCompressedBodyLength.value / conversationBodyLength.value) * 100))
            : 0;
    });

    return {
        isSecondaryClassicMemory, getClassicMemoryTurnRange, getClassicSecondaryMemoryMarker,
        buildClassicMemoryLookup, findClassicMemoryForTurn, findSecondaryClassicMemoryForTurn,
        summaryCompressedBodyLength, summaryCompressionRate
    };
}
