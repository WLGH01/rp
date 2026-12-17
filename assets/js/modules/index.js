// RP-Hub ES Modules 统一入口与全局变量兼容桥接层。
// 保证既有经典脚本（app.js / ui-components.js）与现代 ES Module 无缝共存、零循环依赖。
import * as perfHelpers from './perf-helpers.js';
import * as regexGroups from './regex-groups.js';
import * as characterSort from './character-sort.js';
import { createCustomSelectComponent } from './ui/custom-select.js';

export { perfHelpers, regexGroups, characterSort, createCustomSelectComponent };

if (typeof window !== 'undefined') {
    window.RPHubModules = Object.freeze({
        perf: Object.freeze({ ...perfHelpers }),
        regexGroups: Object.freeze({ ...regexGroups }),
        characterSort: Object.freeze({ ...characterSort }),
        createCustomSelectComponent
    });
    if (!window.RPHubCustomSelect && window.Vue) {
        window.RPHubCustomSelect = createCustomSelectComponent(window.Vue);
    }
}
