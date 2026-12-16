import $ from 'jquery';
import __ from 'orotranslation/js/translator';
import {highlightDwl} from './dwl-highlight';
import {replaceTextUndoably} from './text-edit';

export interface DwlFieldOptions {
    /** Already-translated title shown on the row above the textarea. */
    label: string;
    /** Initial textarea content. */
    value: string;
    /** Initial mode (ignored when `fixed`): true = the content is DWL code. */
    dwl: boolean;
    /** Always-DWL fields (e.g. the transform's code): the pure-text/DWL switch shows ON and locked. */
    fixed?: boolean;
    /** Extra class(es) for the textarea — every host brings its own sizing/layout class. */
    editorClass?: string;
    /** Extra class(es) for the title element / the title row, to match the host's look. */
    labelClass?: string;
    rowClass?: string;
    /** Optional host controls rendered on the row's right side, before the switch. */
    $tools?: any;
    /** The "format" wand before the switch (default on; it acts only while DWL mode is active). */
    format?: boolean;
}

export interface DwlField {
    /** The whole component (title row + textarea) — append this. */
    $el: any;
    /** The textarea, for host event bindings/focus. */
    $textarea: any;
    value: () => string;
    isDwl: () => boolean;
}

/** One indentation level of formatted DWL. */
const INDENT = 2;

/** Header directives: each starts a line of its own at the left margin (before `---`). */
const HEADER_LINE = /^(%dw\b|output\b|input\b|import\b|var\b|fun\b|type\b|ns\b|---)/;

/** An open bracket while re-indenting: the indentation of its line, and its current entry. */
interface IndentGroup {
    /** Indentation of the line holding the opener; its entries sit one level deeper. */
    base: number;
    /** Where the entry being read started: its new indentation and the one it had. */
    entryIndent: number;
    entryOrig: number;
}

/** What one line's scan leaves for the next: the last character of code, and an open comment. */
interface LineScan {
    last: string | null;
    inBlock: boolean;
}

/** A line's own indentation, a tab counting as one level. */
function indentWidth(raw: string): number {
    let width = 0;
    for (const ch of raw) {
        if (ch === ' ') {
            width++;
        } else if (ch === '\t') {
            width += INDENT;
        } else {
            break;
        }
    }

    return width;
}

/** Index just past the string literal opening at `at` (or the end of the line). */
function stringEnd(line: string, at: number): number {
    let i = at + 1;
    while (i < line.length && line[i] !== line[at]) {
        i += line[i] === '\\' ? 2 : 1;
    }

    return i + 1;
}

/**
 * Walks one (trimmed) line: brackets open and close groups — each new group based at the line's
 * new `indent`, its first entry measured from this line (`orig` = the indentation it had) until
 * a later line starts an entry — while strings and comments are skipped (a block comment may run
 * on into the next lines).
 */
function scanLine(line: string, indent: number, orig: number, stack: IndentGroup[], inBlock: boolean): LineScan {
    let last: string | null = null;
    let i = 0;
    if (inBlock) {
        const close = line.indexOf('*/');
        if (close < 0) {
            return {last, inBlock: true};
        }
        i = close + 2;
    }
    while (i < line.length) {
        const ch = line[i];
        if (ch === '/' && line[i + 1] === '/') {
            break;
        }
        if (ch === '/' && line[i + 1] === '*') {
            const close = line.indexOf('*/', i + 2);
            if (close < 0) {
                return {last, inBlock: true};
            }
            i = close + 2;
        } else if (ch === '"' || ch === "'" || ch === '`') {
            last = ch;
            i = stringEnd(line, i);
        } else {
            if ('{[('.includes(ch)) {
                stack.push({base: indent, entryIndent: indent, entryOrig: orig});
            } else if ('}])'.includes(ch)) {
                stack.pop();
            }
            if (ch !== ' ' && ch !== '\t') {
                last = ch;
            }
            i++;
        }
    }

    return {last, inBlock: false};
}

/**
 * Re-indents DWL code, two spaces per level, keeping its lines (only leading whitespace changes;
 * trailing whitespace goes). Where the STRUCTURE says where a line goes, it goes there: an entry
 * of an object, list or argument list — the line after an opener or a comma — sits one level
 * inside the line that opened the bracket, a line starting with closers at that opener line's
 * level, a header directive (and `---`) at the left margin. Every other line CONTINUES the
 * expression of the line before it — an `if`'s branch, `else`, the value after `var x =`, the
 * next `map` of a chain — and keeps the indentation it had relative to the first line of that
 * expression: brackets alone cannot tell how such a line was meant to be indented (they once
 * flattened every `if … else` branch to its condition's level). Characters inside strings and
 * comments never count as brackets. Re-indenting re-indented code changes nothing.
 */
export function prettyPrintDwl(code: string): string {
    const top: IndentGroup = {base: -INDENT, entryIndent: 0, entryOrig: 0};
    const stack: IndentGroup[] = [];
    // The next line of code starts an entry (after an opener or a comma, and at the very start).
    let entryNext = true;
    let inBlock = false;
    let headerDone = false;

    return code.split('\n').map(raw => {
        const line = raw.trim();
        if (line === '') {
            return '';
        }
        const orig = indentWidth(raw);
        const group = stack[stack.length - 1] ?? top;
        const closers = inBlock ? 0 : (/^[)\]}]+/.exec(line) || [''])[0].length;
        const header = !inBlock && stack.length === 0 && !headerDone && HEADER_LINE.test(line);
        let indent: number;
        if (closers > 0) {
            // At the level of the line that opened the outermost bracket it closes.
            indent = Math.max(0, (stack[stack.length - closers] ?? top).base);
        } else if (inBlock || (!entryNext && !header)) {
            indent = group.entryIndent + Math.max(0, orig - group.entryOrig);
        } else {
            indent = header || group === top ? 0 : group.base + INDENT;
            group.entryIndent = indent;
            group.entryOrig = orig;
        }

        const scan = scanLine(line, indent, orig, stack, inBlock);
        inBlock = scan.inBlock;
        if (scan.last !== null) {
            // A comment-only line leaves the state to the code around it.
            entryNext = '{[(,'.includes(scan.last);
        }
        if (line === '---' && stack.length === 0) {
            headerDone = true;
            entryNext = true;
        }

        return ' '.repeat(indent) + line;
    }).join('\n');
}

/** The column of `at` in its line, a tab counting as one level (as {@see indentWidth} does). */
function columnAt(code: string, at: number): number {
    return indentWidth(code.slice(code.lastIndexOf('\n', at - 1) + 1, at).replace(/[^\t]/g, ' '));
}

/** Object literals break when they have several entries; lists only past this length or holding objects. */
const INLINE_LIST_LIMIT = 60;

/**
 * Formats DWL code (the field's wand): object literals with several entries get one entry per
 * line — lists too when long or holding objects — then every line is re-indented
 * ({@see prettyPrintDwl}). Strings and comments are never touched, parentheses (calls, lambdas)
 * never broken, existing line breaks are kept, and a comment trailing a comma stays on its line.
 * Formatting formatted code changes nothing.
 */
export function formatDwl(code: string): string {
    const n = code.length;
    // Characters inside strings or comments (never structure).
    const literal = new Array<boolean>(n).fill(false);
    for (let i = 0; i < n; i++) {
        const ch = code[i];
        let end = -1;
        if (ch === '"' || ch === "'" || ch === '`') {
            end = i + 1;
            while (end < n && code[end] !== ch) {
                end += code[end] === '\\' ? 2 : 1;
            }
        } else if (ch === '/' && code[i + 1] === '/') {
            end = code.indexOf('\n', i);
            end = (end < 0 ? n : end) - 1;
        } else if (ch === '/' && code[i + 1] === '*') {
            end = code.indexOf('*/', i + 2);
            end = end < 0 ? n - 1 : end + 1;
        }
        if (end >= 0) {
            for (let k = i; k <= Math.min(end, n - 1); k++) {
                literal[k] = true;
            }
            i = end;
        }
    }

    // Bracket pairs and the commas directly inside each.
    const closers = new Map<number, number>();
    const commas = new Map<number, number[]>();
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
        if (literal[i]) {
            continue;
        }
        if ('{[('.includes(code[i])) {
            stack.push(i);
            commas.set(i, []);
        } else if ('}])'.includes(code[i])) {
            const open = stack.pop();
            if (open !== undefined) {
                closers.set(open, i);
            }
        } else if (code[i] === ',' && stack.length) {
            commas.get(stack[stack.length - 1])?.push(i);
        }
    }

    const breakAfter = new Set<number>();
    const breakBefore = new Set<number>();
    closers.forEach((close, open) => {
        const groupCommas = commas.get(open) || [];
        const inner = code.slice(open, close + 1);
        if (code[open] === '(' || !groupCommas.length
            || (code[open] === '[' && inner.length <= INLINE_LIST_LIMIT && !inner.includes('{'))
        ) {
            return;
        }
        breakAfter.add(open);
        groupCommas.forEach(c => breakAfter.add(c));
        breakBefore.add(close);
    });

    let out = '';
    for (let i = 0; i < n; i++) {
        if (breakBefore.has(i)) {
            out = out.replace(/[ \t]+$/, '');
            if (!out.endsWith('\n')) {
                out += '\n';
            }
        }
        out += code[i];
        if (breakAfter.has(i)) {
            let j = i + 1;
            while (j < n && (code[j] === ' ' || code[j] === '\t')) {
                j++;
            }
            const trailingComment = code[j] === '/' && code[j + 1] === '/';
            if (j < n && code[j] !== '\n' && !trailingComment && !breakBefore.has(j)) {
                // The new line starts where the text stood: lines continuing it below keep
                // their indentation relative to it ({@see prettyPrintDwl}).
                out += '\n' + ' '.repeat(columnAt(code, j));
                i = j - 1;
            }
        }
    }

    return prettyPrintDwl(out);
}

/** What the colouring layer copies from its textarea, so both lay the text out identically. */
const MIRRORED_STYLES = [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing',
    'tabSize', 'textIndent', 'whiteSpace', 'overflowWrap', 'wordBreak', 'textAlign',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'
] as const;

/**
 * The syntax colouring of a DWL textarea: a layer UNDER it (the textarea's own text and
 * background turn transparent, its caret, selection and border stay) holding the same text as
 * coloured spans ({@see highlightDwl}). It mirrors the textarea's box and text styles — measured
 * from its client area, so a scrollbar never shifts the wrapping — and follows its scrolling and
 * resizing, every value change (also those a host makes through `.val()`) and the DWL switch.
 * Pure text mode shows no layer.
 */
function attachHighlight($field: any, textarea: HTMLTextAreaElement, isDwl: () => boolean): () => void {
    const layer = document.createElement('div');
    layer.className = 'aaxis-dwl-field__highlight';
    layer.dataset.role = 'dwl-highlight';
    layer.setAttribute('aria-hidden', 'true');
    const content = document.createElement('div');
    content.className = 'aaxis-dwl-field__highlight-text';
    layer.appendChild(content);
    $field.prepend(layer);

    const follow = (): void => {
        content.style.transform = `translate(${-textarea.scrollLeft}px, ${-textarea.scrollTop}px)`;
    };
    const place = (): void => {
        if (layer.hidden || !textarea.isConnected) {
            return;
        }
        const style = window.getComputedStyle(textarea);
        MIRRORED_STYLES.forEach(name => {
            (layer.style as any)[name] = style[name];
        });
        const borderX = (Number.parseFloat(style.borderLeftWidth) || 0) + (Number.parseFloat(style.borderRightWidth) || 0);
        const borderY = (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
        layer.style.top = `${textarea.offsetTop}px`;
        layer.style.left = `${textarea.offsetLeft}px`;
        layer.style.width = `${textarea.clientWidth + borderX}px`;
        layer.style.height = `${textarea.clientHeight + borderY}px`;
        follow();
    };
    const render = (): void => {
        const on = isDwl();
        layer.hidden = !on;
        textarea.classList.toggle('aaxis-dwl-field__textarea--highlighted', on);
        if (on) {
            // A trailing newline is an empty last line in the textarea; give it a line here too.
            const text = textarea.value;
            content.innerHTML = highlightDwl(text) + (text.endsWith('\n') ? ' ' : '');
            place();
        }
    };

    // Hosts rewrite the code through `.val()` (a template, a followed input name…), which fires
    // no event: hook the element's value setter so the colours follow every change.
    const native = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (native?.get && native.set) {
        Object.defineProperty(textarea, 'value', {
            configurable: true,
            get(): string {
                return native.get!.call(this);
            },
            set(value: string): void {
                native.set!.call(this, value);
                render();
            }
        });
    }
    textarea.addEventListener('input', render);
    textarea.addEventListener('scroll', follow);
    textarea.addEventListener('focus', place);
    if (typeof ResizeObserver !== 'undefined') {
        // The user resizing the textarea, the dialog around it growing, the field appearing.
        new ResizeObserver(() => place()).observe(textarea);
    }

    return render;
}

/**
 * Reusable "text or DWL" field: one component holding the title row — label on the left, host
 * tools and the pure-text/DWL switch always right-aligned over the textarea — plus the textarea
 * itself. Whenever DWL mode is active (switch turned on, or the field opens with it on — `fixed`
 * fields always are), the content is pretty-printed, shown with code styling and syntax-coloured
 * — with brackets that do not pair up, unterminated strings and refused characters marked
 * ({@see attachHighlight}).
 */
export default function createDwlField(options: DwlFieldOptions): DwlField {
    const fixed = Boolean(options.fixed);
    const $toggleInput = $('<input/>', {type: 'checkbox'});
    $toggleInput.prop('checked', fixed || options.dwl);
    const isDwl = (): boolean => fixed || Boolean($toggleInput.prop('checked'));

    const $textarea = $('<textarea/>', {
        'class': ('form-control aaxis-dwl-field__textarea ' + (options.editorClass || '')).trim(),
        autocomplete: 'off',
        'aria-label': options.label
    });
    const $el = $('<div/>', {'class': 'aaxis-dwl-field'});
    const highlight = attachHighlight($el, $textarea[0] as HTMLTextAreaElement, isDwl);
    $textarea.val(options.value); // a textarea's value must be set via .val()

    const syncStyle = (): void => {
        $textarea.attr('spellcheck', isDwl() ? 'false' : 'true');
        $textarea.toggleClass('aaxis-dwl-field__textarea--code', isDwl());
    };
    $toggleInput.on('change', () => {
        syncStyle();
        if (isDwl()) {
            $textarea.val(prettyPrintDwl(String($textarea.val() || '')));
        }
        highlight();
    });
    if (isDwl()) {
        $textarea.val(prettyPrintDwl(String($textarea.val() || '')));
    }
    syncStyle();
    highlight();

    const $right = $('<div/>', {'class': 'aaxis-dwl-field__tools'});
    if (options.$tools) {
        $right.append(options.$tools);
    }
    if (options.format !== false) {
        // The wand (the Data View's "Format" glyph): formats the code — while DWL mode is on.
        const label = __('aaxis.ontology.flow_editor.dwl_format');
        const $wand = $('<button/>', {
            type: 'button', 'class': 'aaxis-dwl-field__wand', 'data-role': 'dwl-format', title: label, 'aria-label': label
        }).append($('<span/>', {'class': 'fa fa-magic', 'aria-hidden': 'true'}));
        $wand.on('click', (e: any) => {
            e.preventDefault();
            // Through the browser's undo history: Cmd/Ctrl+Z takes the formatting back.
            const textarea = $textarea[0] as HTMLTextAreaElement;
            replaceTextUndoably(textarea, formatDwl(textarea.value));
        });
        const syncWand = (): void => {
            $wand.prop('disabled', !isDwl() || Boolean($textarea.prop('disabled')));
        };
        $toggleInput.on('change', syncWand);
        // A host may disable the whole field later (e.g. HTTP Request body while Body = Empty).
        $textarea.on('aaxis:dwl-sync', syncWand);
        syncWand();
        $right.append($wand);
    }
    // Same visuals as the flow editor's small switch. An always-DWL (`fixed`) field shows it ON and
    // LOCKED, so every DWL textarea reads the same way: format wand, then the DWL switch.
    $toggleInput.prop('disabled', fixed);
    $right.append($('<label/>', {
        'class': 'aaxis-flow-editor__switch aaxis-flow-editor__switch--small' + (fixed ? ' is-locked' : ''),
        title: __(fixed ? 'aaxis.ontology.flow_editor.dwl_fixed_title' : 'aaxis.ontology.flow_editor.dwl_toggle_title')
    }).append(
        $toggleInput,
        $('<span/>', {'class': 'aaxis-flow-editor__switch-track'})
            .append($('<span/>', {'class': 'aaxis-flow-editor__switch-thumb'})),
        $('<span/>', {'class': 'aaxis-flow-editor__switch-text', text: __('aaxis.ontology.flow_editor.dwl_toggle_label')})
    ));

    const $row = $('<div/>', {'class': ('aaxis-dwl-field__row ' + (options.rowClass || '')).trim()}).append(
        $('<span/>', {'class': ('aaxis-dwl-field__label ' + (options.labelClass || '')).trim(), text: options.label}),
        $right
    );
    // The colouring layer is already the field's first child: placed absolutely, out of the flex
    // flow, and painted under the textarea that follows the title row.
    $el.append($row, $textarea);

    return {$el, $textarea, value: () => String($textarea.val() || ''), isDwl};
}
