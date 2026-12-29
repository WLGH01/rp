import { createChatPersistence } from './chat-persistence.js';
import { createChatWindow } from './chat-window.js';
import { createChatCompletion } from './chat-completion.js';
import { createMemoryContext } from './memory-context.js';
// RP-Hub ES Modules 统一入口与全局变量兼容桥接层。
// 保证既有经典脚本（app.js / ui-components.js）与现代 ES Module 无缝共存、零循环依赖。
import * as perfHelpers from './perf-helpers.js';
import * as featureViews from './feature-views.js';
import * as regexGroups from './regex-groups.js';
import * as characterSort from './character-sort.js';
import * as characterTaxonomy from './character-taxonomy.js';
import * as lorebook from './lorebook-engine.js';
import * as pwa from './pwa-register.js';
import * as serverAuthAdmin from './server-auth-admin.js';
import * as acpConsole from './acp-console-controller.js';
import * as acpRollover from './acp-rollover-controller.js';
import * as characterBatchImport from './character-batch-import.js';
import * as ttsStudio from './tts-studio-controller.js';
import { createCustomSelectComponent } from './ui/custom-select.js';

export {
    perfHelpers,
    regexGroups,
    characterSort,
    characterTaxonomy,
    lorebook,
    pwa,
    serverAuthAdmin,
    acpConsole,
    acpRollover,
    characterBatchImport,
    ttsStudio,
    createCustomSelectComponent
};

if (typeof window !== 'undefined') {
    window.RPHubModules = Object.freeze({
        featureViews,
        createChatPersistence, createChatCompletion, createMemoryContext, createChatWindow,
        perf: Object.freeze({ ...perfHelpers }),
        regexGroups: Object.freeze({ ...regexGroups }),
        characterSort: Object.freeze({ ...characterSort }),
        characterTaxonomy: Object.freeze({ ...characterTaxonomy }),
        lorebook: Object.freeze({ ...lorebook }),
        pwa: Object.freeze({ ...pwa }),
        serverAuthAdmin: Object.freeze({ ...serverAuthAdmin }),
        acpConsole: Object.freeze({ ...acpConsole }),
        acpRollover: Object.freeze({ ...acpRollover }),
        characterBatchImport: Object.freeze({ ...characterBatchImport }),
        ttsStudio: Object.freeze({ ...ttsStudio }),
        createCustomSelectComponent
    });
    if (!window.RPHubCustomSelect && window.Vue) {
        window.RPHubCustomSelect = createCustomSelectComponent(window.Vue);
    }
    pwa.initPwa();
}
