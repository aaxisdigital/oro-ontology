/**
 * Syntax colouring for DWL code (the layer createDwlField draws under its textarea). The token
 * rules mirror the server's lexer (Dwl/Language/Lexer.php) — keep the two in step — so what reads
 * as a string, a comment or a regex here is exactly what the engine sees. On top of the colours it
 * marks what the engine cannot accept, so syntax problems stand out while typing:
 * - a bracket closing the wrong opener, closing nothing, or never closed;
 * - a string that never ends (its opening quote);
 * - a character the lexer refuses (`;`, `^`, a non-ASCII letter outside a string…).
 */

export type DwlTokenKind =
    | 'keyword' | 'constant' | 'string' | 'number' | 'date' | 'regex' | 'comment' | 'directive'
    | 'key' | 'function' | 'identifier' | 'operator' | 'bracket' | 'space' | 'invalid';

export interface DwlToken {
    kind: DwlTokenKind;
    text: string;
    /** Something the engine will refuse (see the module doc). */
    error?: boolean;
}

/** Dwl/Language/Lexer::KEYWORDS, minus the three literals kept apart as constants. */
const KEYWORDS = new Set([
    'output', 'input', 'var', 'fun', 'type', 'ns', 'import', 'from', 'as', 'is', 'if', 'else',
    'unless', 'default', 'do', 'using', 'and', 'or', 'not', 'case', 'matches', 'match', 'private',
    'async', 'yield', 'for', 'throw', 'enum'
]);
const CONSTANTS = new Set(['true', 'false', 'null']);
/** After one of these (spaces and tabs skipped) a `/` opens a regex, as in Lexer::isRegexContext. */
const REGEX_AFTER = new Set(['(', '[', '{', ',', ':', '=', '>', '<', '+', '-', '*', '/', '!', '&', '|', '~', ';']);
/**
 * … or after the `match` / `matches` KEYWORD (`s match /(\d+)/`, `case m matches /x/`), read from
 * the last 8 characters up to it — the lexer's own test. `rematch`, `payload.matches` and `$match`
 * are values, so a `/` after them stays a division. The `\n?` copies PHP: its `$` also matches
 * before a final newline, so a line ENDING in the keyword makes a `/` starting the next a regex.
 */
const REGEX_AFTER_KEYWORD = /(?:^|[^\w.$])match(?:es)?\n?$/;
const TWO_CHAR_OPERATORS = new Set(['++', '--', '>=', '<=', '==', '!=', '->', '=>', '~=', '..', '.*', '::']);
const SINGLE_CHAR_OPERATORS = new Set('+-*/%><,:.@#|&?~!='.split(''));
const OPENERS: Record<string, string> = {'(': ')', '[': ']', '{': '}'};
const CLOSERS = new Set([')', ']', '}']);
/** The inside of a date/time/period literal (`|2003-10-01|`, `|PT1S|`), as the lexer accepts it. */
const DATE_LITERAL = /^(-?P[0-9.YMWDTHS]+|\d{2,4}[:\-][0-9:.TZ+\-]+)$/i;

/** Only these four separate tokens — a pasted non-breaking space is a character the lexer refuses. */
const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= '0' && ch <= '9';
const isAlpha = (ch: string | undefined): boolean => ch !== undefined && /^[A-Za-z]$/.test(ch);
const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /^\w$/.test(ch);

function regexContext(code: string, at: number): boolean {
    let prev = at - 1;
    while (prev >= 0 && (code[prev] === ' ' || code[prev] === '\t')) {
        prev--;
    }

    return prev < 0 || REGEX_AFTER.has(code[prev])
        || REGEX_AFTER_KEYWORD.test(code.slice(Math.max(0, prev - 7), prev + 1));
}

/** The end (exclusive) of a quoted string starting at `at`, or -1 when it never closes. */
function stringEnd(code: string, at: number): number {
    const quote = code[at];
    let i = at + 1;
    while (i < code.length) {
        if (code[i] === '\\' && i + 1 < code.length) {
            i += 2;
        } else if (code[i] === quote) {
            return i + 1;
        } else {
            i++;
        }
    }

    return -1;
}

/** The end (exclusive) of a date literal starting at the `|` at `at`, or -1 when it is the pipe operator. */
function dateLiteralEnd(code: string, at: number): number {
    for (let end = at + 1; end < code.length && end - at <= 64; end++) {
        const ch = code[end];
        if (ch === '|') {
            const inner = code.slice(at + 1, end);
            return inner !== '' && DATE_LITERAL.test(inner) ? end + 1 : -1;
        }
        if (ch === '\n' || /[^0-9A-Za-z:.+\-]/.test(ch)) {
            return -1;
        }
    }

    return -1;
}

/** One raw token at `at` (keys, functions and bracket matching are settled afterwards). */
function readToken(code: string, at: number): DwlToken[] {
    const ch = code[at];
    const next = code[at + 1];
    const take = (kind: DwlTokenKind, end: number): DwlToken[] => [{kind, text: code.slice(at, end)}];

    if (isSpace(ch)) {
        let end = at + 1;
        while (end < code.length && isSpace(code[end])) {
            end++;
        }
        return take('space', end);
    }
    if (ch === '/' && next === '/') {
        const newline = code.indexOf('\n', at);
        return take('comment', newline < 0 ? code.length : newline);
    }
    if (ch === '/' && next === '*') {
        const close = code.indexOf('*/', at + 2);
        return take('comment', close < 0 ? code.length : close + 2);
    }
    if (ch === '%' && code.startsWith('dw ', at + 1)) {
        let end = at + 3;
        while (end < code.length && (code[end] === ' ' || code[end] === '\t')) {
            end++;
        }
        while (end < code.length && (isDigit(code[end]) || code[end] === '.')) {
            end++;
        }
        return take('directive', end);
    }
    if (code.startsWith('---', at)) {
        return take('directive', at + 3);
    }
    if (isDigit(ch) || (ch === '.' && isDigit(next))) {
        let end = at;
        let decimal = false;
        while (end < code.length) {
            if (isDigit(code[end])) {
                end++;
            } else if (code[end] === '.' && !decimal && isDigit(code[end + 1])) {
                decimal = true;
                end++;
            } else {
                break;
            }
        }
        return take('number', end);
    }
    if (ch === '"' || ch === "'" || ch === '`') {
        const end = stringEnd(code, at);
        // Never closed: the opening quote is the problem, the rest still reads as the string it swallows.
        return end < 0
            ? [{kind: 'string', text: ch, error: true}, {kind: 'string', text: code.slice(at + 1)}]
            : take('string', end);
    }
    if (ch === '/' && regexContext(code, at)) {
        let end = at + 1;
        while (end < code.length && code[end] !== '/') {
            end += code[end] === '\\' && end + 1 < code.length ? 2 : 1;
        }
        return take('regex', Math.min(code.length, end + 1));
    }
    if (isAlpha(ch) || ch === '_') {
        let end = at + 1;
        while (end < code.length && isWordChar(code[end])) {
            end++;
        }
        const word = code.slice(at, end).toLowerCase();
        return take(CONSTANTS.has(word) ? 'constant' : (KEYWORDS.has(word) ? 'keyword' : 'identifier'), end);
    }
    if (ch === '|') {
        const end = dateLiteralEnd(code, at);
        if (end > 0) {
            return take('date', end);
        }
    }
    if (ch === '$') {
        let end = at + 1;
        while (end < code.length && end - at < 3 && code[end] === '$') {
            end++;
        }
        return take('identifier', end);
    }
    if (TWO_CHAR_OPERATORS.has(ch + (next ?? ''))) {
        return take('operator', at + 2);
    }
    if (ch in OPENERS || CLOSERS.has(ch)) {
        return take('bracket', at + 1);
    }
    if (SINGLE_CHAR_OPERATORS.has(ch)) {
        return take('operator', at + 1);
    }
    // Anything else makes the lexer throw "Unexpected character" (a whole code point, so an
    // emoji is marked as one).
    const point = String.fromCodePoint(code.codePointAt(at) ?? 0);
    return [{kind: 'invalid', text: point, error: true}];
}

/** The nearest token that is not whitespace, walking from `from` by `step` (+1 or -1). */
function significant(tokens: DwlToken[], from: number, step: 1 | -1): DwlToken | undefined {
    for (let i = from; i >= 0 && i < tokens.length; i += step) {
        if (tokens[i].kind !== 'space') {
            return tokens[i];
        }
    }

    return undefined;
}

/**
 * The tokens of `code`, in order; joined, their texts give `code` back exactly. Object keys (a
 * name or a string followed by a single `:`) and function names (followed by `(`, or after `fun`)
 * get their own kinds, and every bracket that does not pair up is flagged.
 */
export function tokenizeDwl(code: string): DwlToken[] {
    const tokens: DwlToken[] = [];
    for (let at = 0; at < code.length;) {
        const read = readToken(code, at);
        read.forEach(token => {
            tokens.push(token);
            at += token.text.length;
        });
    }

    tokens.forEach((token, i) => {
        if (token.kind !== 'identifier' && token.kind !== 'keyword' && token.kind !== 'string') {
            return;
        }
        const after = significant(tokens, i + 1, 1);
        if (after?.text === ':' && !token.error) {
            token.kind = 'key';
        } else if (token.kind === 'identifier' && !token.text.startsWith('$')) {
            const before = significant(tokens, i - 1, -1);
            if (after?.text === '(' || (before?.kind === 'keyword' && before.text.toLowerCase() === 'fun')) {
                token.kind = 'function';
            }
        }
    });

    const open: DwlToken[] = [];
    tokens.filter(t => t.kind === 'bracket').forEach(token => {
        if (token.text in OPENERS) {
            open.push(token);
        } else if (open.length && OPENERS[open[open.length - 1].text] === token.text) {
            open.pop();
        } else {
            token.error = true; // closes nothing, or not the bracket that is open
        }
    });
    open.forEach(token => {
        token.error = true; // never closed
    });

    return tokens;
}

const escapeHtml = (text: string): string => text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** Kinds drawn in the default colour (no span of their own). */
const PLAIN = new Set<DwlTokenKind>(['space', 'identifier', 'operator', 'bracket']);

/** `code` as HTML: one `aaxis-dwl-tok--<kind>` span per coloured token, `--error` on the problems. */
export function highlightDwl(code: string): string {
    return tokenizeDwl(code).map(token => {
        const text = escapeHtml(token.text);
        if (!token.error && PLAIN.has(token.kind)) {
            return text;
        }
        const classes = `aaxis-dwl-tok aaxis-dwl-tok--${token.kind}${token.error ? ' aaxis-dwl-tok--error' : ''}`;
        return `<span class="${classes}">${text}</span>`;
    }).join('');
}
