// RP-Hub message rendering and application composables.

// --- Message renderer ---
(function () {
    const MAX_CACHE_SIZE = 2000;

    const createMessageRenderer = ({
        processRegex, replaceUserPlaceholder, createExecutableHtmlIframe, marked, DOMPurify,
        getMemoryCitationLabel = () => '', getMemoryCitationVersion = () => ''
    }) => {
        const renderedCache = new Map();
        const frameDetectionCache = new Map();
        // 同一次 Vue 渲染里，布局检测先于正文输出。只暂存这一条，避免重复执行整套角色正则。
        let preparedDisplay = null;

        const cacheValue = (cache, key, value) => {
            cache.set(key, value);
            if (cache.size > MAX_CACHE_SIZE) cache.delete(cache.keys().next().value);
            return value;
        };

        const clearCaches = () => {
            renderedCache.clear();
            frameDetectionCache.clear();
            preparedDisplay = null;
        };

        const applyDisplayRegex = (text, role, skipRegex, depth = 0) => {
            const replaced = replaceUserPlaceholder(text);
            return skipRegex ? replaced : processRegex(replaced, { isDisplay: true, role, depth });
        };

        // 提取代码围栏之外的完整 HTML 文档块（<!doctype html>...</html> 或 <html>...</html>）。
        // 每个独立文档块各自进独立 iframe，避免一条消息里同时有思维链美化 + 正文 + 选项/角色卡美化时互相吞并。
        const extractHtmlDocumentBlocks = (source) => {
            const text = String(source || '');
            const frames = [];
            const segments = text.split(/(```[\s\S]*?(?:```|$))/g);
            const fullHtmlPattern = /(?:<!doctype\s+html[^>]*>\s*(?:<html\b[^>]*>)?|<html\b[^>]*>)[\s\S]*?(?:<\/html\s*>|$)/gi;
            const rebuilt = segments.map((seg, idx) => {
                if (idx % 2 === 1) return seg; // 代码围栏内部不在此拆，交由 replaceHtmlCodeBlocks 处理
                return seg.replace(fullHtmlPattern, (match) => {
                    const frameIdx = frames.length;
                    frames.push(match);
                    return `\n\n<div data-rphub-html-frame="${frameIdx}"></div>\n\n`;
                });
            }).join('');
            return { text: rebuilt, frames };
        };

        // 对直接注入主页面的内联 <style> 做作用域防护，防止预设/卡片里的 body / html / :root / * 规则
        // 污染主页面背景、对话框气泡透明度或全局字体。
        const scopeInlineStyleCss = (css) => {
            const raw = String(css || '');
            if (!raw.trim()) return raw;
            const scopeSelectorList = (selectorText) => selectorText.split(',').map((part) => {
                const s = part.trim();
                if (!s) return s;
                if (/^(?:from|to|\d+%)$/i.test(s)) return s;
                if (/^(?:html|body|:root)(?=$|[\s>+~.:[#])/i.test(s)) {
                    return s.replace(/^(?:html|body|:root)\b/i, '.markdown-body');
                }
                if (/^\*(?=$|[\s>+~.:[#])/.test(s)) {
                    return `.markdown-body ${s}`;
                }
                return s;
            }).join(', ');

            let out = '';
            let i = 0;
            const len = raw.length;
            while (i < len) {
                // 跳过注释
                if (raw[i] === '/' && raw[i + 1] === '*') {
                    const end = raw.indexOf('*/', i + 2);
                    if (end === -1) { out += raw.slice(i); break; }
                    out += raw.slice(i, end + 2);
                    i = end + 2;
                    continue;
                }
                // 跳过 @keyframes / @font-face 等非选择器规则块
                if (raw[i] === '@') {
                    const atMatch = raw.slice(i).match(/^@([a-z-]+)[^{;]*([;{])/i);
                    if (atMatch) {
                        const atName = atMatch[1].toLowerCase();
                        const headerEnd = i + atMatch[0].length;
                        if (atMatch[2] === ';') {
                            out += raw.slice(i, headerEnd);
                            i = headerEnd;
                            continue;
                        }
                        // 找到匹配的闭合 }
                        let depth = 1;
                        let j = headerEnd;
                        while (j < len && depth > 0) {
                            if (raw[j] === '{') depth += 1;
                            else if (raw[j] === '}') depth -= 1;
                            j += 1;
                        }
                        const inner = raw.slice(headerEnd, j - 1);
                        if (atName === 'media' || atName === 'supports' || atName === 'layer') {
                            out += raw.slice(i, headerEnd) + scopeInlineStyleCss(inner) + '}';
                        } else {
                            out += raw.slice(i, j);
                        }
                        i = j;
                        continue;
                    }
                }
                const brace = raw.indexOf('{', i);
                if (brace === -1) { out += raw.slice(i); break; }
                const selectorPart = raw.slice(i, brace);
                let depth = 1;
                let j = brace + 1;
                while (j < len && depth > 0) {
                    if (raw[j] === '{') depth += 1;
                    else if (raw[j] === '}') depth -= 1;
                    j += 1;
                }
                const blockBody = raw.slice(brace, j);
                const leadingWs = selectorPart.match(/^\s*/)?.[0] || '';
                const trimmedSel = selectorPart.trim();
                out += leadingWs + (trimmedSel ? scopeSelectorList(trimmedSel) : '') + blockBody;
                i = j;
            }
            return out;
        };

        const contentUsesHtmlFrame = (text, role = 'assistant', skipRegex = false, depth = 0) => {
            if (!text) return false;
            const cacheKey = `${role}_${skipRegex}_${depth}_${text}`;
            if (frameDetectionCache.has(cacheKey)) return frameDetectionCache.get(cacheKey);

            const display = applyDisplayRegex(text, role, skipRegex, depth);
            if (role === 'assistant' && !skipRegex && !text.includes('[M')) {
                const entry = { text, depth, display };
                preparedDisplay = entry;
                Promise.resolve().then(() => {
                    if (preparedDisplay === entry) preparedDisplay = null;
                });
            }
            const trimmed = display.trim();
            let usesFrame = false;
            const codeFencePattern = /```([^\n`]*)\n?([\s\S]*?)```/g;
            let codeMatch;
            while ((codeMatch = codeFencePattern.exec(trimmed)) !== null) {
                const language = codeMatch[1] || '';
                const content = codeMatch[2] || '';
                if (/\b(html|xml)\b/i.test(language)
                    || /^\s*<(!doctype|html|head|body|div|span|style|script|table|img)/i.test(content)) {
                    usesFrame = true;
                    break;
                }
            }
            if (!usesFrame) {
                const withoutFences = trimmed.replace(/```[\s\S]*?(?:```|$)/g, '');
                usesFrame = /(<!doctype html>|<html\b[^>]*>|^\s*<(style|script)\b|<script\b[^>]*>[\s\S]*?<\/script>)/i.test(withoutFences);
            }
            return cacheValue(frameDetectionCache, cacheKey, usesFrame);
        };

        const cleanConfig = {
            ADD_TAGS: ['details', 'summary', 'iframe', 'svg', 'path', 'g', 'circle', 'rect', 'defs', 'linearGradient', 'stop', 'style', 'div', 'span', 'script', 'button', 'input', 'select', 'option', 'optgroup', 'label', 'textarea', 'form', 'fieldset', 'legend', 'center', 'figure', 'figcaption', 'a', 'ul', 'li', 'section', 'article', 'header', 'footer'],
            // data-tts-* 是语音框的点击数据，被 DOMPurify 剥掉的话点朗读就拿不到台词与音色。
            ADD_ATTR: ['style', 'open', 'srcdoc', 'sandbox', 'frameborder', 'allow', 'allowfullscreen', 'allowtransparency', 'class', 'id', 'viewBox', 'fill', 'stroke', 'stroke-width', 'd', 'stroke-linecap', 'stroke-linejoin', 'x1', 'y1', 'x2', 'y2', 'offset', 'stop-color', 'stop-opacity', 'width', 'height', 'onclick', 'onchange', 'oninput', 'onsubmit', 'type', 'value', 'checked', 'selected', 'disabled', 'multiple', 'name', 'for', 'placeholder', 'rows', 'cols', 'href', 'target', 'rel', 'aria-label', 'aria-expanded', 'aria-hidden', 'data-slash', 'data-tts-name', 'data-tts-emotion', 'data-tts-text', 'data-rphub-html-frame', 'data-rphub-inline-style', 'data-rphub-inline-script', 'data-ry-opt-hydrated', 'data-ry-opt-picked', 'role', 'tabindex', 'title'],
            FORBID_ATTR: ['onmouseover', 'onload'],
            FORCE_BODY: true
        };

        const sanitizeMarkdown = (text) => DOMPurify.sanitize(marked.parse(text), cleanConfig);
        const markdownOnlyRenderer = new marked.Renderer();
        markdownOnlyRenderer.html = token => String(typeof token === 'string' ? token : token.text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const createIframe = (html) => createExecutableHtmlIframe(html, 'border-t border-gray-200 shadow-sm');

        const replaceHtmlCodeBlocks = (documentNode) => {
            let modified = false;
            documentNode.querySelectorAll('pre code').forEach(block => {
                const rawHtml = block.textContent;
                const hasHtmlLanguage = block.classList.contains('language-html') || block.classList.contains('language-xml');
                const looksLikeHtml = /^\s*<(!doctype|html|head|body|div|span|style|script|table|img)/i.test(rawHtml);
                if (!hasHtmlLanguage && !looksLikeHtml) return;
                const pre = block.parentElement;
                if (!pre?.parentNode) return;
                pre.parentNode.replaceChild(createIframe(rawHtml), pre);
                modified = true;
            });
            return modified;
        };

        const replaceEscapedHtmlParagraphs = (documentNode) => {
            let modified = false;
            documentNode.querySelectorAll('p').forEach(paragraph => {
                if (!/^\s*</.test(paragraph.innerHTML)) return;
                const rawHtml = paragraph.textContent;
                if (!/^\s*<(!doctype|html|head|body|div|span|style|script|table|img)/i.test(rawHtml)) return;
                if (!paragraph.parentNode) return;
                paragraph.parentNode.replaceChild(createIframe(rawHtml), paragraph);
                modified = true;
            });
            return modified;
        };

        const replaceScriptedPanels = (documentNode) => {
            let modified = false;
            const visited = new Set();
            const isScriptOnlyContainer = (node) => {
                if (!node || node.nodeType !== 1) return false;
                if (node.tagName === 'SCRIPT') return true;
                if (node.tagName !== 'P') return false;
                const clone = node.cloneNode(true);
                clone.querySelectorAll('script, style, br').forEach(el => el.remove());
                return !clone.textContent.trim() && !clone.querySelector('img, button, input, select, textarea, a');
            };
            const PANEL_CONTAINER_TAGS = new Set(['DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'FORM', 'TABLE', 'DETAILS', 'CENTER', 'FIGURE']);
            documentNode.querySelectorAll('script').forEach(script => {
                if (!script.parentNode) return;
                // 找到挂在 body 下的最外层容器（如 div/details/section/article），整块升级为可执行 iframe。
                let target = script;
                while (target.parentNode && target.parentNode !== documentNode.body) {
                    target = target.parentNode;
                }
                if (!target || target === documentNode.body || visited.has(target) || !target.parentNode) return;
                visited.add(target);
                const bundled = [target];
                // 如果 <script> 独立写在面板容器之外（常见写法：<style>...</style><div class="card">...</div><script>...</script>），
                // 向前收集紧邻的样式与 UI 容器一并打包，避免脚本脱离界面运行在空 iframe 中。
                let cursor = target.previousElementSibling;
                if (isScriptOnlyContainer(target)) {
                    let attachedVisualPanel = false;
                    while (cursor && !visited.has(cursor)) {
                        if (cursor.tagName === 'STYLE') {
                            visited.add(cursor);
                            bundled.unshift(cursor);
                            cursor = cursor.previousElementSibling;
                            continue;
                        }
                        if (!attachedVisualPanel && PANEL_CONTAINER_TAGS.has(cursor.tagName)) {
                            visited.add(cursor);
                            bundled.unshift(cursor);
                            attachedVisualPanel = true;
                            cursor = cursor.previousElementSibling;
                            continue;
                        }
                        break;
                    }
                } else if (cursor && cursor.tagName === 'STYLE' && !visited.has(cursor)) {
                    visited.add(cursor);
                    bundled.unshift(cursor);
                }
                const htmlPayload = bundled.map(el => el.outerHTML).join('');
                const anchor = bundled[0];
                const container = documentNode.createElement('div');
                container.className = 'html-card-container';
                container.style.margin = '0';
                container.style.paddingBottom = '0';
                container.appendChild(createIframe(htmlPayload));
                anchor.parentNode.replaceChild(container, anchor);
                for (let k = 1; k < bundled.length; k += 1) bundled[k].remove();
                modified = true;
            });
            return modified;
        };

        // 正文里的记忆引用 [M12]：编号变成可点的小角标，并给它前面那句话加下划线。
        // 往回找到句末标点、上一处引用或段落开头为止；跨格式的长句只会划到能可靠切开的位置。
        const MEMORY_CITATION_PATTERN = /((?:\[M\d{1,6}\])+)/;
        // 引号里的句末标点后面紧跟“她说”之类的叙述时不算断句，整句一起划线。
        const SENTENCE_END_PATTERN = /[。！？!?…]+(?![。！？!?…])(?:[”’」』"']+(?=$|[\s“‘「『"'])|(?![”’」』"']))\s*|\n+/g;
        const TRAILING_PUNCTUATION_PATTERN = /[\s。！？!?…，,；;：:”’」』）)"']+$/;
        const underlineCitedSentence = (cite) => {
            const nodes = [];
            let following = '';
            for (let node = cite.previousSibling; node; node = node.previousSibling) {
                if (node.nodeType === 1 && node.matches('.memory-cite, .memory-cite-text, br, img, iframe')) break;
                const text = node.textContent;
                // 句子自己的句末标点紧挨着引用，不能当成上一句的结尾；带上后面已划进来的文字一起判断，
                // 正则给引语单独加了样式时，问号和标签外的引号、叙述仍连成一句。
                const body = nodes.length ? text : text.replace(TRAILING_PUNCTUATION_PATTERN, '');
                let boundary = -1;
                for (const match of (body + following).matchAll(SENTENCE_END_PATTERN)) {
                    if (match.index < body.length) boundary = Math.min(match.index + match[0].length, body.length);
                }
                if (boundary < 0) {
                    nodes.unshift(node);
                    following = text + following;
                    continue;
                }
                if (node.nodeType === 3 && boundary < text.length) nodes.unshift(node.splitText(boundary));
                else if (node.nodeType === 1 && !nodes.length) nodes.unshift(node);
                break;
            }
            if (!nodes.some(node => node.textContent.trim())) return;
            const span = cite.ownerDocument.createElement('span');
            span.className = 'memory-cite-text';
            span.dataset.memoryNos = cite.dataset.memoryNos;
            nodes[0].before(span);
            span.append(...nodes);
        };
        const decorateMemoryCitations = (documentNode) => {
            const textNodes = [];
            const walker = documentNode.createTreeWalker(documentNode.body, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
                const node = walker.currentNode;
                if (MEMORY_CITATION_PATTERN.test(node.nodeValue) && !node.parentElement?.closest('pre, code, a, button, script, style, textarea')) textNodes.push(node);
            }
            textNodes.forEach(node => {
                const fragment = documentNode.createDocumentFragment();
                node.nodeValue.split(MEMORY_CITATION_PATTERN).forEach((part, index) => {
                    if (index % 2 === 0) {
                        if (part) fragment.append(part);
                        return;
                    }
                    const numbers = part.match(/\d+/g);
                    const cite = documentNode.createElement('button');
                    cite.type = 'button';
                    cite.className = 'memory-cite';
                    cite.dataset.memoryNos = numbers.join(',');
                    // 角标显示记忆对应的轮次：单轮如 3，合并总结如 1-5；找不到的记忆显示问号。
                    const labels = numbers.map(no => getMemoryCitationLabel(Number(no)) || '?');
                    cite.setAttribute('aria-label', `查看判断依据：第 ${labels.join('、')} 轮`);
                    cite.textContent = labels.join(',');
                    fragment.append(cite);
                });
                node.replaceWith(fragment);
            });
            documentNode.querySelectorAll('.memory-cite').forEach(underlineCitedSentence);
            return textNodes.length > 0;
        };
        // 以 HTML 开头的回复不经过 Markdown，正文文字直接挂在最外层；消息容器会把最外层的每个子元素排成单独一块，
        // 所以把带引用的那段行内内容包进段落，角标才会跟在句末。
        const BLOCK_TAG_PATTERN = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DETAILS|DIV|DL|FIELDSET|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|IFRAME|LI|MAIN|NAV|OL|P|PRE|SCRIPT|SECTION|STYLE|TABLE|UL)$/;
        const wrapLooseCitationText = (documentNode) => {
            const body = documentNode.body;
            const isInline = node => node && (node.nodeType === 3 || (node.nodeType === 1 && !BLOCK_TAG_PATTERN.test(node.tagName)));
            [...body.childNodes].forEach(node => {
                if (node.parentNode !== body || node.nodeType !== 3 || !MEMORY_CITATION_PATTERN.test(node.nodeValue)) return;
                let start = node;
                let end = node;
                while (isInline(start.previousSibling)) start = start.previousSibling;
                while (isInline(end.nextSibling)) end = end.nextSibling;
                const paragraph = documentNode.createElement('p');
                start.before(paragraph);
                for (let current = start, next; current; current = next) {
                    next = current === end ? null : current.nextSibling;
                    paragraph.append(current);
                }
            });
        };
        // 复用单一 DOMParser 实例，避免每条消息渲染时重复构造。
        const sharedDomParser = typeof DOMParser !== 'undefined' ? new DOMParser() : null;

        // 正则替换成 HTML、或本身以 HTML 开头的回复走单独的渲染分支，也要补上记忆引用。
        const decorateHtml = (html, role) => {
            if (role !== 'assistant' || !sharedDomParser || !/\[M\d/.test(html)) return html;
            const documentNode = sharedDomParser.parseFromString(html, 'text/html');
            wrapLooseCitationText(documentNode);
            return decorateMemoryCitations(documentNode) ? documentNode.body.innerHTML : html;
        };
        // 美化正则可能会改写方括号（例如把 [状态] 变成标签），先把引用换成正则碰不到的占位符，替换完再还原。
        const protectCitations = text => text.replace(/\[M(\d{1,6})\]/g, '\uE000M$1\uE001');
        const restoreCitations = text => text.replace(/\uE000M(\d{1,6})\uE001/g, '[M$1]');

        const renderMarkdown = (text, role = 'assistant', skipRegex = false, allowHtml = true, depth = 0, skipCache = false) => {
            if (!text) return '';
            // 记忆的轮次会随删改楼层变化，带引用的回复按当前对照表缓存，轮次变了角标跟着更新。
            const citationVersion = role === 'assistant' && text.includes('[M') ? getMemoryCitationVersion() : '';
            const cacheKey = skipCache ? '' : `${role}_${skipRegex}_${allowHtml}_${depth}_${citationVersion}_${text}`;
            const storeRendered = (value) => (skipCache ? value : cacheValue(renderedCache, cacheKey, value));
            if (!skipCache && renderedCache.has(cacheKey)) return renderedCache.get(cacheKey);

            const reuse = skipCache && role === 'assistant' && !skipRegex
                && preparedDisplay?.text === text && preparedDisplay.depth === depth;
            let processed = role === 'assistant'
                ? restoreCitations(reuse ? preparedDisplay.display : applyDisplayRegex(protectCitations(text), role, skipRegex, depth))
                : applyDisplayRegex(text, role, skipRegex, depth);
            if (reuse) preparedDisplay = null;
            if (!allowHtml) {
                const html = DOMPurify.sanitize(marked.parse(processed, { renderer: markdownOnlyRenderer }));
                return storeRendered(decorateHtml(html, role));
            }

            // 1. 先按独立完整 HTML 文档块拆分，各自封装为独立 iframe，互不吞并，也不受代码块存在影响。
            const { text: withoutFullHtml, frames: extractedFrames } = extractHtmlDocumentBlocks(processed);
            const buildFrameContainerHtml = (htmlContent) => {
                const container = document.createElement('div');
                container.className = 'html-card-container';
                container.style.margin = '0';
                container.style.paddingBottom = '0';
                container.style.marginBottom = '-1px';
                container.appendChild(createIframe(htmlContent));
                return container.outerHTML;
            };

            // 若整条消息仅由单个完整 HTML 文档组成，直接走快速通道。
            if (extractedFrames.length === 1 && /^\s*<div data-rphub-html-frame="0"><\/div>\s*$/.test(withoutFullHtml)) {
                return storeRendered(buildFrameContainerHtml(extractedFrames[0]));
            }

            // 兼容开场白/美化卡常用的独立 HTML+CSS+JS 片段（未包 <html> 外壳，如 <style>...</style><div>...</div><script>...</script>）：
            // 直接整体进可执行 iframe，防止 marked 把带空行/缩进的 HTML 拆成 <pre><code> 或将 <script> 与界面拆散。
            const standaloneHtmlFragmentCheck = withoutFullHtml
                .replace(/^(?:\s|<!--[\s\S]*?-->)+/, '')
                .replace(/(?:\s|<!--[\s\S]*?-->)+$/, '');
            const isStandaloneHtmlFragment = !extractedFrames.length
                && !withoutFullHtml.includes('```')
                && /^<(style|script|div|section|article|aside|header|footer|main|nav|form|table|details|center|figure)\b/i.test(standaloneHtmlFragmentCheck)
                && /<\/(style|script|div|section|article|aside|header|footer|main|nav|form|table|details|center|figure)>\s*$/i.test(standaloneHtmlFragmentCheck);
            if (isStandaloneHtmlFragment && /<script\b/i.test(standaloneHtmlFragmentCheck)) {
                return storeRendered(buildFrameContainerHtml(withoutFullHtml));
            }

            // 2. 保护代码围栏外的内联 <style> 与 <script>，防止 marked.parse 破坏 CSS/JS（如空行变 <p>、* 变 <em>）。
            const inlineStyles = [];
            const inlineScripts = [];
            const protectInlineAssets = (source) => source.split(/(```[\s\S]*?(?:```|$))/g).map((seg, idx) => {
                if (idx % 2 === 1) return seg;
                return seg
                    .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (m, css) => {
                        const i = inlineStyles.length;
                        inlineStyles.push(css);
                        return `<span data-rphub-inline-style="${i}"></span>`;
                    })
                    .replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (m) => {
                        const i = inlineScripts.length;
                        inlineScripts.push(m);
                        return `<span data-rphub-inline-script="${i}"></span>`;
                    });
            }).join('');

            const protectedText = protectInlineAssets(withoutFullHtml);
            const trimmedProtected = protectedText.trim();
            const bareProtectedCheck = trimmedProtected
                .replace(/^(?:\s|<!--[\s\S]*?-->|<span data-rphub-inline-(?:style|script)="\d+"><\/span>)+/gi, '')
                .replace(/(?:\s|<!--[\s\S]*?-->|<span data-rphub-inline-(?:style|script)="\d+"><\/span>)+$/gi, '');
            // 仅当整段消息本身是纯块级 HTML 片段（不含明显 Markdown 正文且不含提取出的 iframe 占位符）时跳过 marked。
            const isPureHtmlBlock = !extractedFrames.length
                && !trimmedProtected.includes('```')
                && /^\s*<(div|table|section|article|aside|header|footer|details|form|main|center|figure)\b/i.test(bareProtectedCheck)
                && /<\/(div|table|section|article|aside|header|footer|details|form|main|center|figure)>\s*$/i.test(bareProtectedCheck);

            let html = isPureHtmlBlock
                ? DOMPurify.sanitize(protectedText, cleanConfig)
                : sanitizeMarkdown(protectedText);

            // 3. 还原被保护的内联 <style>（经过作用域隔离，防污染主页面）与 <script>，以及提取出的完整 HTML iframe。
            if (inlineStyles.length) {
                html = html.replace(/<span data-rphub-inline-style="(\d+)"><\/span>/g, (_, idx) => {
                    const scoped = scopeInlineStyleCss(inlineStyles[Number(idx)] || '');
                    return `<style>${scoped}</style>`;
                });
            }
            if (inlineScripts.length) {
                html = html.replace(/<span data-rphub-inline-script="(\d+)"><\/span>/g, (_, idx) => (
                    inlineScripts[Number(idx)] || ''
                ));
            }
            if (extractedFrames.length) {
                html = html.replace(/(?:<p>\s*)?<div data-rphub-html-frame="(\d+)"><\/div>(?:\s*<\/p>)?/g, (_, idx) => (
                    buildFrameContainerHtml(extractedFrames[Number(idx)] || '')
                ));
            }

            // 快速路径：绝大多数纯文本/对话消息不含代码块、转义 HTML、脚本面板或记忆角标，直接跳过 DOMParser。
            const needsDomPostProcess = sharedDomParser && (
                html.includes('<pre')
                || html.includes('<script')
                || html.includes('&lt;')
                || (role === 'assistant' && html.includes('[M'))
            );
            if (!needsDomPostProcess) {
                return storeRendered(html);
            }
            try {
                const documentNode = sharedDomParser.parseFromString(html, 'text/html');
                const codeBlocksChanged = html.includes('<pre') && replaceHtmlCodeBlocks(documentNode);
                const paragraphsChanged = html.includes('&lt;') && replaceEscapedHtmlParagraphs(documentNode);
                const panelsChanged = html.includes('<script') && replaceScriptedPanels(documentNode);
                const citationsChanged = role === 'assistant' && html.includes('[M') && decorateMemoryCitations(documentNode);
                const modified = codeBlocksChanged || paragraphsChanged || panelsChanged || citationsChanged;
                if (modified) return storeRendered(documentNode.body.innerHTML);
            } catch (error) {
                console.error('Error rendering HTML preview:', error);
            }
            return storeRendered(html);
        };

        return { clearCaches, contentUsesHtmlFrame, decorateMemoryCitations, renderMarkdown };
    };

    window.RPHubMessageRenderer = Object.freeze({ createMessageRenderer });
})();

// --- Application composables ---
(function () {
    const { computed, reactive, ref, watch } = Vue;

    const useTokenUsage = ({
        pageSize = 10,
        serverStorage = () => false,
        storageOwner = () => null,
        cloneForStorage,
        confirm,
        ensureStorage,
        generateUUID,
        getApiKey,
        getApiUrl,
        getCurrentModel,
        getCurrentProviderId,
        getCurrentStoryScopeId,
        normalizeApiUsage,
        saveStoredValue,
        toast
    }) => {
        const tokenUsageHistory = ref([]);
        const tokenUsagePage = ref(1);
        const tokenUsageFilter = ref('all');
        const tokenUsageChatScope = ref('all'); // 'all' | 'current'
        const tokenUsageModelFilter = ref('all'); // 'all' | '__current__' | '__unknown__' | <model>
        const showTokenUsageModelFilter = ref(false);
        const tokenUsageTimeFilter = ref('all');
        const showTokenUsageTimeFilter = ref(false);
        const tokenUsageTimeFilterOptions = Object.freeze([
            { value: 'all', label: '全部' },
            { value: '24h', label: '24小时' },
            { value: '7d', label: '7天' },
            { value: '30d', label: '30天' }
        ]);
        const tokenUsageTimeRanges = Object.freeze({
            '24h': 24 * 60 * 60 * 1000,
            '7d': 7 * 24 * 60 * 60 * 1000,
            '30d': 30 * 24 * 60 * 60 * 1000
        });
        const tokenUsageTimeFilterLabel = computed(() => (
            tokenUsageTimeFilterOptions.find(option => option.value === tokenUsageTimeFilter.value)?.label || '全部'
        ));
        const getTokenUsageCategory = (type) => {
            if (['summary', 'embedding'].includes(type)) return 'memory';
            if (type === 'ui_template') return 'variables';
            return 'chat';
        };
        const baseFilteredTokenUsageHistory = computed(() => {
            const timeRange = tokenUsageTimeRanges[tokenUsageTimeFilter.value];
            const cutoff = timeRange ? Date.now() - timeRange : 0;
            const activeScopeId = tokenUsageChatScope.value === 'current'
                ? String(getCurrentStoryScopeId?.() || '')
                : '';
            return tokenUsageHistory.value.filter(record => {
                if (tokenUsageChatScope.value === 'current') {
                    if (!activeScopeId || String(record?.storyScopeId || '') !== activeScopeId) return false;
                }
                const matchesType = tokenUsageFilter.value === 'all'
                    || getTokenUsageCategory(record.type) === tokenUsageFilter.value;
                if (!matchesType || !timeRange) return matchesType;
                const timestamp = Number(record.timestamp);
                return Number.isFinite(timestamp) && timestamp >= cutoff;
            });
        });
        const { classifyUsageProvider, computeCacheHitRate, formatCacheHitRate, matchesUsageModel } = window.RPHubUtils || {};
        const safeMatchesUsageModel = (record, targetModel, targetProviderId = '') => {
            if (typeof matchesUsageModel === 'function') return matchesUsageModel(record, targetModel, targetProviderId);
            const model = String(targetModel || '').trim();
            if (!model) return false;
            if (String(record?.model || '').trim() !== model) return false;
            const targetPid = String(targetProviderId || '').trim();
            const recordPid = String(record?.providerId || '').trim();
            if (targetPid && recordPid && targetPid !== recordPid) return false;
            return true;
        };
        const getUsageModelKey = (record) => {
            const model = String(record?.model || '').trim();
            return model || '__unknown__';
        };
        const matchesTokenUsageModelFilter = (record, filterValue) => {
            if (!filterValue || filterValue === 'all') return true;
            if (filterValue === '__current__') {
                const activeModel = String(getCurrentModel?.() || '').trim();
                const activePid = String(getCurrentProviderId?.() || '').trim();
                return safeMatchesUsageModel(record, activeModel, activePid);
            }
            return getUsageModelKey(record) === filterValue;
        };
        const filteredTokenUsageHistory = computed(() => {
            const filterValue = tokenUsageModelFilter.value;
            if (!filterValue || filterValue === 'all') return baseFilteredTokenUsageHistory.value;
            return baseFilteredTokenUsageHistory.value.filter(record => matchesTokenUsageModelFilter(record, filterValue));
        });
        const safeClassifyUsageProvider = (record) => {
            if (typeof classifyUsageProvider === 'function') return classifyUsageProvider(record);
            const kind = String(record?.providerKind || '').trim().toLowerCase();
            const pid = String(record?.providerId || '').trim().toLowerCase();
            const url = String(record?.apiUrl || '').trim().toLowerCase();
            if (kind === 'acp' || pid === 'antigravity-acp' || /\/acp(?:\/|$|\?)/.test(url)) return 'acp';
            if (kind === 'deepseek' || pid === 'deepseek' || url.includes('api.deepseek.com')) return 'deepseek';
            return 'openai';
        };
        const safeComputeCacheHitRate = (inputTokens, cacheReadTokens) => {
            if (typeof computeCacheHitRate === 'function') return computeCacheHitRate(inputTokens, cacheReadTokens);
            if (!Number.isFinite(inputTokens) || inputTokens <= 0 || !Number.isFinite(cacheReadTokens)) return null;
            return Math.min(1, Math.max(0, cacheReadTokens / inputTokens)) * 100;
        };
        const safeFormatCacheHitRate = (rate) => (
            typeof formatCacheHitRate === 'function' ? formatCacheHitRate(rate) : (Number.isFinite(rate) ? `${rate.toFixed(1)}%` : '—')
        );
        const getUncachedInputTokens = (record) => {
            if (!Number.isFinite(record?.inputTokens)) return null;
            const cached = Number.isFinite(record.cacheReadTokens) ? record.cacheReadTokens : 0;
            return Math.max(0, record.inputTokens - cached);
        };
        const getRecordCacheHitRate = (record) => {
            if (!record) return null;
            const uncached = getUncachedInputTokens(record);
            const cacheRead = Number.isFinite(record.cacheReadTokens) ? record.cacheReadTokens : null;
            if (uncached === null || cacheRead === null) return null;
            return safeComputeCacheHitRate(uncached + cacheRead, cacheRead);
        };
        const summarizeUsageRecords = (records) => {
            const list = Array.isArray(records) ? records : [];
            const costs = new Map();
            const stats = list.reduce((acc, record) => {
                acc.requests++;
                const quote = window.RPHubUtils?.estimateApiCost?.(record);
                if (quote) {
                    const { provider, currency, amount } = quote;
                    if (!costs.has(provider)) costs.set(provider, { provider, currency, amount: 0, priced: 0, skipped: 0 });
                    const cost = costs.get(provider);
                    if (amount === null) cost.skipped++;
                    else {
                        cost.amount += amount;
                        cost.priced++;
                    }
                }
                const uncached = getUncachedInputTokens(record);
                if (uncached !== null) {
                    acc.inputTokens += uncached;
                    acc.inputTokensReports++;
                }
                if (Number.isFinite(record?.inputTokens)) {
                    acc.promptTokens += record.inputTokens;
                }
                ['outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'].forEach(key => {
                    if (!Number.isFinite(record?.[key])) return;
                    acc[key] += record[key];
                    acc[`${key}Reports`]++;
                });
                if (Number.isFinite(record?.actualQuota)) {
                    acc.actualQuota += record.actualQuota;
                    acc.actualQuotaReports++;
                }
                if (uncached !== null && Number.isFinite(record?.cacheReadTokens)) {
                    acc.cacheEligiblePromptTokens += uncached + record.cacheReadTokens;
                    acc.cacheEligibleReadTokens += record.cacheReadTokens;
                }
                if (Number.isFinite(record?.ttftMs) && record.ttftMs >= 0) {
                    acc.ttftSum += record.ttftMs;
                    acc.ttftReports++;
                }
                const speedVal = Number(record?.tokensPerSec);
                if (Number.isFinite(speedVal) && speedVal > 0) {
                    acc.speedSum += speedVal;
                    acc.speedReports++;
                }
                if (safeClassifyUsageProvider(record) === 'acp') {
                    acc.acpCalls++;
                    if (record?.turnMode === 'incremental') acc.acpReusedCalls++;
                }
                return acc;
            }, {
                requests: 0,
                inputTokens: 0,
                inputTokensReports: 0,
                promptTokens: 0,
                outputTokens: 0,
                outputTokensReports: 0,
                cacheReadTokens: 0,
                cacheReadTokensReports: 0,
                cacheWriteTokens: 0,
                cacheWriteTokensReports: 0,
                reasoningTokens: 0,
                reasoningTokensReports: 0,
                actualQuota: 0,
                actualQuotaReports: 0,
                cacheEligiblePromptTokens: 0,
                cacheEligibleReadTokens: 0,
                ttftSum: 0,
                ttftReports: 0,
                speedSum: 0,
                speedReports: 0,
                acpCalls: 0,
                acpReusedCalls: 0
            });
            stats.costs = Array.from(costs.values());
            stats.totalTokens = stats.inputTokens + stats.cacheReadTokens + stats.outputTokens;
            // 若存在显式上报缓存字段的请求，按可统计缓存的总输入计算命中率；否则若总输入 > 0 且存在缓存，按总输入计算
            stats.cacheHitRate = stats.cacheEligiblePromptTokens > 0
                ? safeComputeCacheHitRate(stats.cacheEligiblePromptTokens, stats.cacheEligibleReadTokens)
                : (stats.inputTokens + stats.cacheReadTokens > 0 && stats.cacheReadTokensReports > 0
                    ? safeComputeCacheHitRate(stats.inputTokens + stats.cacheReadTokens, stats.cacheReadTokens)
                    : null);
            stats.avgTtftMs = stats.ttftReports > 0 ? Math.round(stats.ttftSum / stats.ttftReports) : null;
            stats.avgTokensPerSec = stats.speedReports > 0 ? Math.round((stats.speedSum / stats.speedReports) * 10) / 10 : null;
            stats.acpReuseRate = stats.acpCalls > 0 ? Math.round((stats.acpReusedCalls / stats.acpCalls) * 1000) / 10 : null;
            return stats;
        };
        const tokenUsageStats = computed(() => summarizeUsageRecords(filteredTokenUsageHistory.value));
        const tokenUsageTrend = computed(() => {
            const list = filteredTokenUsageHistory.value;
            const range = tokenUsageTimeFilter.value || 'all';
            const granularity = range === '24h' ? 'hour' : 'day';
            const pad2 = (n) => String(n).padStart(2, '0');
            const toDayKey = (ms) => {
                const d = new Date(ms);
                return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
            };
            const toDayLabel = (ms) => {
                const d = new Date(ms);
                return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
            };
            const toHourKey = (ms) => {
                const d = new Date(ms);
                return `${toDayKey(ms)} ${pad2(d.getHours())}`;
            };
            const toHourLabel = (ms) => `${pad2(new Date(ms).getHours())}时`;

            const bucketsMap = new Map();
            const now = Date.now();
            if (granularity === 'hour') {
                for (let i = 23; i >= 0; i -= 1) {
                    const t = now - i * 3600_000;
                    const key = toHourKey(t);
                    bucketsMap.set(key, { key, label: toHourLabel(t), totalTokens: 0, calls: 0 });
                }
            } else if (range === '7d' || range === '30d') {
                const days = range === '7d' ? 7 : 30;
                const today = new Date(now);
                today.setHours(0, 0, 0, 0);
                for (let i = days - 1; i >= 0; i -= 1) {
                    const t = today.getTime() - i * 86_400_000;
                    const key = toDayKey(t);
                    bucketsMap.set(key, { key, label: toDayLabel(t), totalTokens: 0, calls: 0 });
                }
            }

            list.forEach(record => {
                const ts = Number(record?.timestamp);
                if (!Number.isFinite(ts) || ts <= 0) return;
                const key = granularity === 'hour' ? toHourKey(ts) : toDayKey(ts);
                let bucket = bucketsMap.get(key);
                if (!bucket) {
                    if (range === 'all') {
                        bucket = { key, label: toDayLabel(ts), totalTokens: 0, calls: 0 };
                        bucketsMap.set(key, bucket);
                    } else {
                        return;
                    }
                }
                const uncached = getUncachedInputTokens(record) || 0;
                const cached = Number.isFinite(record?.cacheReadTokens) ? record.cacheReadTokens : 0;
                const out = Number.isFinite(record?.outputTokens) ? record.outputTokens : 0;
                bucket.totalTokens += uncached + cached + out;
                bucket.calls += 1;
            });

            const buckets = Array.from(bucketsMap.values());
            if (range === 'all') {
                buckets.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
                if (buckets.length > 30) buckets.splice(0, buckets.length - 30);
            }
            let peakBucket = null;
            for (const b of buckets) {
                if (b.totalTokens > 0 && (!peakBucket || b.totalTokens > peakBucket.totalTokens)) {
                    peakBucket = { ...b };
                }
            }
            return { granularity, buckets, peakBucket };
        });
        const tokenUsageChatBreakdown = computed(() => {
            const groups = new Map();
            baseFilteredTokenUsageHistory.value.forEach(record => {
                const label = String(record?.chatLabel || '').trim()
                    || (record?.storyScopeId ? `对话 ${String(record.storyScopeId).slice(0, 8)}` : '未命名会话');
                const key = String(record?.storyScopeId || '').trim() || label;
                if (!groups.has(key)) groups.set(key, { key, label, records: [] });
                groups.get(key).records.push(record);
            });
            const items = Array.from(groups.values()).map(({ key, label, records }) => ({
                key,
                label,
                stats: summarizeUsageRecords(records),
                latestTimestamp: Number(records[0]?.timestamp) || 0
            }));
            const grandTotal = items.reduce((sum, item) => sum + (item.stats.totalTokens || 0), 0);
            items.forEach(item => {
                item.sharePercent = grandTotal > 0 ? Math.min(100, Math.max(0, (item.stats.totalTokens / grandTotal) * 100)) : 0;
            });
            items.sort((a, b) => (b.stats.totalTokens - a.stats.totalTokens) || (b.stats.requests - a.stats.requests));
            return items;
        });
        const tokenUsageModelBreakdown = computed(() => {
            const activeModel = String(getCurrentModel?.() || '').trim();
            const activePid = String(getCurrentProviderId?.() || '').trim();
            const groups = new Map();
            baseFilteredTokenUsageHistory.value.forEach(record => {
                const key = getUsageModelKey(record);
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(record);
            });
            const items = Array.from(groups.entries()).map(([key, records]) => {
                const stats = summarizeUsageRecords(records);
                const latest = records[0] || null;
                const model = key === '__unknown__' ? '' : key;
                return {
                    key,
                    model,
                    label: model || '未知模型',
                    providerCategory: safeClassifyUsageProvider(latest),
                    isCurrent: Boolean(activeModel && records.some(r => safeMatchesUsageModel(r, activeModel, activePid))),
                    stats,
                    latestTimestamp: Number(latest?.timestamp) || 0
                };
            });
            const grandTotal = items.reduce((sum, item) => sum + (item.stats.totalTokens || 0), 0);
            items.forEach(item => {
                item.sharePercent = grandTotal > 0 ? Math.min(100, Math.max(0, (item.stats.totalTokens / grandTotal) * 100)) : 0;
            });
            items.sort((a, b) => (b.stats.totalTokens - a.stats.totalTokens)
                || (b.stats.requests - a.stats.requests)
                || (b.latestTimestamp - a.latestTimestamp));
            return items;
        });
        const tokenUsageModelOptions = computed(() => {
            const activeModel = String(getCurrentModel?.() || '').trim();
            const activePid = String(getCurrentProviderId?.() || '').trim();
            const options = [{
                value: 'all',
                label: '全部模型',
                count: baseFilteredTokenUsageHistory.value.length
            }];
            if (activeModel) {
                const currentCount = baseFilteredTokenUsageHistory.value.filter(r => safeMatchesUsageModel(r, activeModel, activePid)).length;
                options.push({
                    value: '__current__',
                    label: '当前模型',
                    sublabel: activeModel,
                    count: currentCount
                });
            }
            const seen = new Set(['all', '__current__']);
            tokenUsageModelBreakdown.value.forEach(item => {
                seen.add(item.key);
                options.push({
                    value: item.key,
                    label: item.label,
                    count: item.stats.requests
                });
            });
            if (tokenUsageModelFilter.value && !seen.has(tokenUsageModelFilter.value)) {
                options.push({
                    value: tokenUsageModelFilter.value,
                    label: tokenUsageModelFilter.value === '__unknown__' ? '未知模型' : tokenUsageModelFilter.value,
                    count: 0
                });
            }
            return options;
        });
        const tokenUsageModelFilterLabel = computed(() => {
            const val = tokenUsageModelFilter.value;
            if (!val || val === 'all') return '全部模型';
            if (val === '__current__') {
                const activeModel = String(getCurrentModel?.() || '').trim();
                return activeModel ? `当前: ${activeModel}` : '当前模型';
            }
            if (val === '__unknown__') return '未知模型';
            return val;
        });
        const tokenUsagePageCount = computed(() => Math.max(
            1,
            Math.ceil(filteredTokenUsageHistory.value.length / pageSize)
        ));
        const displayedTokenUsageHistory = computed(() => {
            const start = (tokenUsagePage.value - 1) * pageSize;
            return filteredTokenUsageHistory.value.slice(start, start + pageSize);
        });
        const latestMainTokenUsage = computed(() => tokenUsageHistory.value.find(
            record => record.type === 'chat' || record.type === 'tool_continuation'
        ) || null);
        const formatLatestTokenCount = value => {
            const count = Number(value || 0);
            if (count <= 0) return '0.00w';
            return `${Math.max(0.01, count / 10000).toFixed(2)}w`;
        };

        let saveQueue = Promise.resolve();
        const saveTokenUsageHistoryNow = (record, clear = false) => {
            const owner = storageOwner();
            const snapshot = cloneForStorage(record ? [record] : tokenUsageHistory.value);
            const saveTask = async () => {
                await ensureStorage();
                if (storageOwner() !== owner) throw new Error('登录账号已切换');
                await saveStoredValue('token_usage_history', snapshot, {
                    clone: false, usageClear: clear, usagePatch: Boolean(record)
                });
            };
            saveQueue = saveQueue.then(saveTask, saveTask);
            return saveQueue;
        };
        const saveRecord = record => saveTokenUsageHistoryNow(record).catch(error => {
            console.error('Token usage history save failed:', error);
            toast('用量保存失败，' + (error.message || '请检查连接'), 'error');
        });
        const shouldSkipNewApiLogProbe = (record) => {
            const pid = String(record?.providerId || '').trim().toLowerCase();
            const url = String(record?.apiUrl || '').trim().toLowerCase();
            if (safeClassifyUsageProvider(record) === 'acp') return true;
            if (['deepseek', 'openrouter', 'siliconflow'].includes(pid)) return true;
            if (/api\.deepseek\.com|openrouter\.ai|siliconflow\.(?:cn|com)|api\.openai\.com|generativelanguage\.googleapis\.com|api\.anthropic\.com/.test(url)) return true;
            return false;
        };
        const fetchLatestQuota = async (record, apiKey) => {
            // 服务端代理模式下浏览器不持有明文 API Key（为空或脱敏占位符），官方直连站点也没有 /api/log/token，直接跳过避免无意义请求
            if (!apiKey || String(apiKey).includes('••••') || !record?.apiUrl || shouldSkipNewApiLogProbe(record)) return;
            try {
                const getLogKey = log => String(log?.request_id || [log?.created_at, log?.model_name, log?.prompt_tokens, log?.completion_tokens].join('|'));
                for (const delay of [500, 5000]) {
                    await new Promise(resolve => setTimeout(resolve, delay));
                    const apiRoot = record.apiUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
                    const response = await fetch(`${apiRoot}/api/log/token`, {
                        headers: { Authorization: `Bearer ${apiKey}` }
                    });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const payload = await response.json();
                    const logs = Array.isArray(payload?.data) ? payload.data : (payload?.data?.items || []);
                    const claimedLogs = new Set(tokenUsageHistory.value.map(item => item.usageLogKey).filter(Boolean));
                    const log = logs.filter(item => !claimedLogs.has(getLogKey(item))
                        && Number(item?.type) === 2
                        && String(item?.model_name || '') === record.model
                        && Math.abs(Number(item?.created_at) * 1000 - record.timestamp) < 120000
                        && (!Number.isFinite(record.inputTokens) || Number(item?.prompt_tokens) === record.inputTokens)
                        && (!Number.isFinite(record.outputTokens) || Number(item?.completion_tokens) === record.outputTokens))
                        .sort((a, b) => Math.abs(Number(a.created_at) * 1000 - record.timestamp) - Math.abs(Number(b.created_at) * 1000 - record.timestamp))[0];
                    if (!log || !Number.isFinite(Number(log.quota))) continue;
                    if (!tokenUsageHistory.value.includes(record)) return;
                    record.actualQuota = Number(log.quota);
                    record.usageGroup = String(log.group || '');
                    record.usageLogKey = getLogKey(log);
                    saveRecord(record);
                    return;
                }
            } catch (error) {
                console.warn('New API usage log fetch failed:', error);
            }
        };
        const recordApiUsage = (usage, meta = {}) => {
            const normalized = normalizeApiUsage(usage);
            if (Number.isFinite(usage?.cost) && usage.cost >= 0) normalized.reportedCost = usage.cost;
            const record = reactive({
                id: generateUUID(),
                timestamp: Date.now(),
                type: meta.type || 'chat',
                model: String(meta.model || ''),
                apiUrl: String(meta.apiUrl ?? getApiUrl?.() ?? ''),
                providerId: String(meta.providerId || ''),
                providerKind: String(meta.providerKind || ''),
                providerName: String(meta.providerName || ''),
                characterId: String(meta.characterId || ''),
                storyScopeId: String(meta.storyScopeId || ''),
                chatLabel: String(meta.chatLabel || ''),
                isStream: meta.isStream === true,
                durationMs: Number.isFinite(meta.durationMs) ? Math.max(0, meta.durationMs) : null,
                bodyHan: Number.isInteger(meta.bodyHan) ? meta.bodyHan : null,
                bodyTarget: meta.bodyTarget || 0,
                outputCharacters: Number.isFinite(meta.outputCharacters) ? Math.max(0, meta.outputCharacters) : null,
                ttftMs: Number.isFinite(meta.ttftMs) ? Math.max(0, Math.round(meta.ttftMs)) : null,
                generationMs: Number.isFinite(meta.generationMs) ? Math.max(0, Math.round(meta.generationMs)) : null,
                tokensPerSec: Number.isFinite(meta.tokensPerSec) && meta.tokensPerSec > 0 ? meta.tokensPerSec : null,
                contextUsed: Number.isFinite(meta.contextUsed) ? Math.max(0, Math.round(meta.contextUsed)) : null,
                contextSize: Number.isFinite(meta.contextSize) && meta.contextSize > 0 ? Math.round(meta.contextSize) : null,
                turnMode: String(meta.turnMode || ''),
                sessionRecreated: Boolean(meta.sessionRecreated),
                recreateReason: String(meta.recreateReason || ''),
                prefixChanged: Boolean(meta.prefixChanged),
                chunkCount: Number.isFinite(meta.chunkCount) && meta.chunkCount > 1 ? Math.round(meta.chunkCount) : 1,
                promptBytes: Number.isFinite(meta.promptBytes) && meta.promptBytes > 0 ? Math.round(meta.promptBytes) : null,
                shortSessionId: String(meta.shortSessionId || ''),
                acpSessionId: String(meta.acpSessionId || ''),
                turnId: String(meta.turnId || ''),
                stopReason: String(meta.stopReason || ''),
                ...normalized
            });
            if (record.tokensPerSec === null && record.outputTokens > 0) {
                const denom = (record.generationMs && record.generationMs >= 50)
                    ? record.generationMs
                    : (record.durationMs && record.durationMs >= 50 ? record.durationMs : 0);
                if (denom > 0) {
                    const totalOut = record.outputTokens + (Number.isFinite(record.reasoningTokens) ? record.reasoningTokens : 0);
                    record.tokensPerSec = Math.round((totalOut / (denom / 1000)) * 10) / 10;
                }
            }
            tokenUsageHistory.value.unshift(record);
            if (serverStorage() && tokenUsageHistory.value.length > 1000) tokenUsageHistory.value.length = 1000;
            const apiKey = String(meta.apiKey ?? getApiKey?.() ?? '').trim();
            if (record.apiUrl && apiKey) fetchLatestQuota(record, apiKey);
            saveRecord(record);
        };
        const clearTokenUsageHistory = () => {
            confirm('确定要清空全部 Token 用量记录吗？此操作无法撤销。', async () => {
                const owner = storageOwner();
                const previous = tokenUsageHistory.value;
                tokenUsageHistory.value = [];
                try {
                    await saveTokenUsageHistoryNow(null, true);
                } catch (error) {
                    if (storageOwner() !== owner) return;
                    tokenUsageHistory.value = tokenUsageHistory.value.concat(previous);
                    toast('清空用量失败，' + (error.message || '请检查连接'), 'error');
                    return;
                }
                tokenUsagePage.value = 1;
                toast('Token 用量记录已清空', 'success');
            });
        };

        watch([tokenUsageFilter, tokenUsageChatScope, tokenUsageTimeFilter, tokenUsageModelFilter], () => { tokenUsagePage.value = 1; });
        watch(tokenUsagePageCount, count => { tokenUsagePage.value = Math.min(tokenUsagePage.value, count); });

        return {
            classifyUsageProvider: safeClassifyUsageProvider,
            clearTokenUsageHistory,
            displayedTokenUsageHistory,
            filteredTokenUsageHistory,
            formatCacheHitRate: safeFormatCacheHitRate,
            formatLatestTokenCount,
            formatTokenAggregate: (value, reports) => {
                if (reports <= 0 || value <= 0) return '0';
                if (value >= 1e9) return `${Number((value / 1e9).toFixed(2))}B`;
                if (value >= 1e6) return `${Number((value / 1e6).toFixed(2))}M`;
                return value.toLocaleString();
            },
            formatTokenCount: (value) => Number.isFinite(value) ? value.toLocaleString() : '0',
            formatTokenUsageTime: (timestamp) => {
                const date = new Date(timestamp);
                const year = date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
                return date.toLocaleString('zh-CN', { year, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
            },
            getRecordCacheHitRate,
            getTokenUsageCategory,
            getUncachedInputTokens,
            latestMainTokenUsage,
            recordApiUsage,
            // 上游 2.0.3 把这个导出删了，但本地 app.js 仍从 useTokenUsage 解构它；
            // 函数体本身保留着（内部还有 3 处调用），这里补回导出避免解构出 undefined。
            saveTokenUsageHistoryNow,
            showTokenUsageModelFilter,
            showTokenUsageTimeFilter,
            summarizeUsageRecords,
            tokenUsageChatBreakdown,
            tokenUsageChatScope,
            tokenUsageFilter,
            tokenUsageHistory,
            tokenUsageModelBreakdown,
            tokenUsageModelFilter,
            tokenUsageModelFilterLabel,
            tokenUsageModelOptions,
            tokenUsagePage,
            tokenUsagePageCount,
            tokenUsageStats,
            tokenUsageTimeFilter,
            tokenUsageTimeFilterLabel,
            tokenUsageTimeFilterOptions,
            tokenUsageTrend
        };
    };

    const useStorageManagement = ({
        characters,
        confirm,
        deleteStorageKeys,
        ensureStorage,
        getBranchOwnerId,
        getLegacyDb,
        getMainDb,
        getStorageLogicalKey,
        globalUiTemplates,
        readStorageKeys,
        saveCharacters,
        saveStoredValue,
        scanStorageEntries,
        scopedStorageNames,
        toast
    }) => {
        const { estimateDataUrlBytes, isAvatarWorthShrinking } = window.RPHubUtils;
        const categories = Object.freeze([
            { key: 'characters', label: '角色卡', color: '#4659e2' },
            { key: 'chat', label: '聊天记录', color: '#7b8ff8' },
            { key: 'classic', label: '记忆系统', color: '#4fb3a4' },
            { key: 'other', label: '其他', color: '#9d9dab' }
        ]);
        const storageStats = reactive({
            loading: false,
            cleaning: false,
            hasMeasured: false,
            error: '',
            usage: 0,
            quota: 0,
            orphanedBytes: 0,
            orphanedItems: 0,
            categories: []
        });
        let unusedSnapshot = { mainKeys: [], legacyKeys: [], templateRuntimeKeys: [] };

        const formatStorageSize = (bytes) => {
            const size = Math.max(0, Number(bytes) || 0);
            if (size < 1024) return `${Math.round(size)} B`;
            const units = ['KB', 'MB', 'GB'];
            let value = size / 1024;
            let unit = units[0];
            for (let index = 1; index < units.length && value >= 1024; index++) {
                value /= 1024;
                unit = units[index];
            }
            return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
        };
        const getScopedStorageInfo = (logicalKey) => {
            for (const name of scopedStorageNames) {
                const prefix = `${name}_`;
                if (logicalKey.startsWith(prefix)) return { name, id: logicalKey.slice(prefix.length) };
            }
            return null;
        };
        const getStorageCategory = (logicalKey) => {
            if (logicalKey === 'characters') return 'characters';
            if (logicalKey.startsWith('chat_')) return 'chat';
            if (logicalKey.startsWith('classic_memories_')) return 'classic';
            return 'other';
        };
        const estimateStorageValueSize = (value, seen = new WeakSet()) => {
            if (value == null) return 0;
            if (typeof value === 'string') return value.length * 2;
            if (typeof value === 'number' || typeof value === 'bigint') return 8;
            if (typeof value === 'boolean') return 4;
            if (typeof value !== 'object') return 0;
            if (value instanceof Blob) return value.size;
            if (value instanceof ArrayBuffer) return value.byteLength;
            if (ArrayBuffer.isView(value)) return value.byteLength;
            if (seen.has(value)) return 0;
            seen.add(value);

            let bytes = 0;
            if (Array.isArray(value)) {
                if (value.length && typeof value[0] === 'number') return value.length * 8;
                value.forEach(item => { bytes += estimateStorageValueSize(item, seen); });
            } else {
                Object.keys(value).forEach(key => {
                    bytes += key.length * 2 + estimateStorageValueSize(value[key], seen);
                });
            }
            return bytes;
        };
        const estimateStorageEntrySize = (key, value) => String(key).length * 2 + estimateStorageValueSize(value);

        // --- 头像瘦身 ---
        // 存量数据的最大头：角色卡头像过去是原样内联的原始 PNG
        // （实测单张 9.4MB，20 张 71.5MB，base64 后 105MB，占整个快照的 89%）。
        // 这里做一次性迁移：把每张头像压到适合头像展示的尺寸，
        // 并在压缩前后如实汇报省下的空间，让用户自己决定是否保存。
        const avatarShrink = reactive({
            running: false,
            done: false,
            scanned: 0,
            changed: 0,
            beforeBytes: 0,
            afterBytes: 0
        });

        const measureAvatarBytes = (list) => list.reduce(
            (total, character) => total + estimateDataUrlBytes(character?.avatar || ''),
            0
        );

        const shrinkAvatars = async () => {
            if (avatarShrink.running) return { ok: false };
            const shrink = window.RPHubUtils?.shrinkAvatarDataUrl;
            if (typeof shrink !== 'function') {
                toast('头像压缩功能未加载，请刷新页面后重试', 'error');
                return { ok: false };
            }

            // 只挑「值得压」的：已经是 JPEG 或体积很小的直接跳过，
            // 避免把本来就不大的头像反复重编码（每次重编码都会再损失一点画质）。
            const targets = characters.value.filter(character => isAvatarWorthShrinking(character?.avatar));
            if (!targets.length) {
                avatarShrink.scanned = characters.value.length;
                avatarShrink.changed = 0;
                avatarShrink.beforeBytes = measureAvatarBytes(characters.value);
                avatarShrink.afterBytes = avatarShrink.beforeBytes;
                avatarShrink.done = true;
                toast('所有头像都已经是小图，无需压缩', 'info');
                return { ok: true, changed: 0 };
            }

            avatarShrink.running = true;
            avatarShrink.done = false;
            avatarShrink.scanned = characters.value.length;
            // 记录原值，压缩过程中任何异常都能整体回滚。
            const originals = targets.map(character => character.avatar);
            const beforeBytes = measureAvatarBytes(characters.value);
            let changed = 0;
            try {
                for (const character of targets) {
                    character.avatar = await shrink(character.avatar);
                }
                changed = targets.filter((character, index) => character.avatar !== originals[index]).length;
                const afterBytes = measureAvatarBytes(characters.value);
                avatarShrink.changed = changed;
                avatarShrink.beforeBytes = beforeBytes;
                avatarShrink.afterBytes = afterBytes;
                avatarShrink.done = true;

                if (!changed) {
                    toast('头像已经足够小，本次没有改动', 'info');
                    return { ok: true, changed: 0 };
                }
                await saveCharacters?.();
                const saved = Math.max(0, beforeBytes - afterBytes);
                toast(`已压缩 ${changed} 张头像，节省约 ${formatStorageSize(saved)}`, 'success');
                await refreshStorageStats();
                return { ok: true, changed, savedBytes: saved };
            } catch (error) {
                // 回滚，避免留下压缩到一半的状态。
                targets.forEach((character, index) => { character.avatar = originals[index]; });
                avatarShrink.done = false;
                console.error('头像压缩失败:', error);
                toast('头像压缩失败：' + error.message, 'error');
                return { ok: false, error: error.message };
            } finally {
                avatarShrink.running = false;
            }
        };

        const refreshStorageStats = async () => {
            if (storageStats.loading) return;
            storageStats.loading = true;
            storageStats.error = '';
            try {
                await ensureStorage();
                const [mainKeys, legacyKeys, estimate] = await Promise.all([
                    readStorageKeys(getMainDb()),
                    readStorageKeys(getLegacyDb()),
                    navigator.storage?.estimate?.().catch(() => ({})) || Promise.resolve({})
                ]);
                const mainLogicalKeys = new Set(mainKeys.map(getStorageLogicalKey));
                const scopedLogicalKeys = new Set([...mainKeys, ...legacyKeys]
                    .map(getStorageLogicalKey)
                    .filter(logicalKey => getScopedStorageInfo(logicalKey)));
                const liveCharacterIds = new Set(characters.value.map(character => character?.uuid).filter(Boolean));
                const isOrphanedEntry = (source, logicalKey) => {
                    // 旧正文分片已停用，仅在用户确认清理时删除。
                    if (logicalKey.startsWith('memories_')) return true;
                    if (source === 'legacy' && mainLogicalKeys.has(logicalKey)) return true;
                    const scoped = getScopedStorageInfo(logicalKey);
                    if (!scoped || liveCharacterIds.has(getBranchOwnerId(scoped.id))) return false;
                    if (scoped.name !== 'chat' || !/^\d+$/.test(scoped.id)) return true;
                    const character = characters.value[Number(scoped.id)];
                    return !character || (character.uuid && scopedLogicalKeys.has(`chat_${character.uuid}`));
                };

                const categoryBytes = new Map(categories.map(category => [category.key, 0]));
                const orphanedKeys = { main: [], legacy: [] };
                let orphanedEntryBytes = 0;
                const inspectEntry = (source, key, value) => {
                    const logicalKey = getStorageLogicalKey(key);
                    const bytes = estimateStorageEntrySize(key, value);
                    const category = getStorageCategory(logicalKey);
                    categoryBytes.set(category, categoryBytes.get(category) + bytes);
                    if (isOrphanedEntry(source, logicalKey)) {
                        orphanedKeys[source].push(key);
                        orphanedEntryBytes += bytes;
                    }
                };
                await scanStorageEntries(getMainDb(), 'main', inspectEntry);
                await scanStorageEntries(getLegacyDb(), 'legacy', inspectEntry);

                const templateRuntimeKeys = [];
                globalUiTemplates.value.forEach((template, templateIndex) => {
                    Object.keys(template.runtimeByCharacter || {}).forEach(characterId => {
                        if (!liveCharacterIds.has(getBranchOwnerId(characterId))) {
                            templateRuntimeKeys.push({ templateIndex, characterId });
                        }
                    });
                });
                const embeddedOrphanBytes = templateRuntimeKeys.reduce((total, item) => (
                    total + estimateStorageEntrySize(
                        item.characterId,
                        globalUiTemplates.value[item.templateIndex]?.runtimeByCharacter?.[item.characterId]
                    )
                ), 0);

                try {
                    for (let index = 0; index < localStorage.length; index++) {
                        const key = localStorage.key(index);
                        const bytes = estimateStorageEntrySize(key || '', localStorage.getItem(key) || '');
                        const category = getStorageCategory(key || '');
                        categoryBytes.set(category, categoryBytes.get(category) + bytes);
                    }
                } catch (_) { }

                const accountedBytes = [...categoryBytes.values()].reduce((total, bytes) => total + bytes, 0);
                const measuredUsage = Number(estimate.usage) || accountedBytes;
                const sizeScale = accountedBytes > 0 ? measuredUsage / accountedBytes : 1;
                storageStats.usage = measuredUsage;
                storageStats.quota = Number(estimate.quota) || 0;
                storageStats.orphanedBytes = (orphanedEntryBytes + embeddedOrphanBytes) * sizeScale;
                storageStats.orphanedItems = orphanedKeys.main.length + orphanedKeys.legacy.length
                    + templateRuntimeKeys.length;
                storageStats.categories = categories
                    .map(category => ({ ...category, bytes: (categoryBytes.get(category.key) || 0) * sizeScale }))
                    .filter(category => category.bytes > 0);
                unusedSnapshot = {
                    mainKeys: orphanedKeys.main,
                    legacyKeys: orphanedKeys.legacy,
                    templateRuntimeKeys
                };
                storageStats.hasMeasured = true;
            } catch (error) {
                console.error('Failed to inspect storage:', error);
                storageStats.error = '读取存储信息失败，请稍后重试';
                storageStats.orphanedBytes = 0;
                storageStats.orphanedItems = 0;
                storageStats.categories = [];
                unusedSnapshot = { mainKeys: [], legacyKeys: [], templateRuntimeKeys: [] };
            } finally {
                storageStats.loading = false;
            }
        };

        const cleanupUnusedStorage = async () => {
            await refreshStorageStats();
            if (storageStats.error) return;
            if (storageStats.orphanedItems === 0) {
                toast('没有发现无用残留', 'info');
                return;
            }
            const snapshot = {
                mainKeys: [...unusedSnapshot.mainKeys],
                legacyKeys: [...unusedSnapshot.legacyKeys],
                templateRuntimeKeys: unusedSnapshot.templateRuntimeKeys.map(item => ({ ...item }))
            };
            const orphanedBytes = storageStats.orphanedBytes;
            const orphanedItems = storageStats.orphanedItems;
            confirm(
                `将清理 ${orphanedItems} 项无用残留（约 ${formatStorageSize(orphanedBytes)}）。现有角色的数据不会受到影响。`,
                async () => {
                    storageStats.cleaning = true;
                    try {
                        await Promise.all([
                            deleteStorageKeys(getMainDb(), snapshot.mainKeys),
                            deleteStorageKeys(getLegacyDb(), snapshot.legacyKeys)
                        ]);
                        snapshot.templateRuntimeKeys.forEach(({ templateIndex, characterId }) => {
                            const runtime = globalUiTemplates.value[templateIndex]?.runtimeByCharacter;
                            if (runtime) delete runtime[characterId];
                        });
                        await Promise.all([
                            saveStoredValue('global_ui_templates', globalUiTemplates.value)
                        ]);
                        await refreshStorageStats();
                        toast(`已清理 ${orphanedItems} 项无用残留，约 ${formatStorageSize(orphanedBytes)}`, 'success');
                    } catch (error) {
                        console.error('Failed to clean unused storage:', error);
                        toast('清理失败，请稍后重试', 'error');
                    } finally {
                        storageStats.cleaning = false;
                    }
                }
            );
        };

        return {
            avatarShrink,
            cleanupUnusedStorage,
            formatStorageSize,
            refreshStorageStats,
            shrinkAvatars,
            storageStats
        };
    };

    window.RPHubComposables = Object.freeze({ useStorageManagement, useTokenUsage });
})();
