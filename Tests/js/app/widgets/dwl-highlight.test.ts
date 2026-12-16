import {describe, expect, it} from 'vitest';
import {highlightDwl, tokenizeDwl} from '../../../../Resources/js-src/app/widgets/dwl-highlight';

/** [kind, text] of every token that is not whitespace. */
const kinds = (code: string): Array<[string, string]> => tokenizeDwl(code)
    .filter(t => t.kind !== 'space')
    .map(t => [t.kind, t.text]);

/** The texts of the tokens flagged as problems. */
const errors = (code: string): string[] => tokenizeDwl(code).filter(t => t.error).map(t => t.text);

describe('tokenizeDwl', () => {
    it('gives the code back exactly, whitespace and all', () => {
        const code = '%dw 2.0\noutput application/json\n---\n{\n\ta: [1, "x"], // c\n  b: /* y */ |2024-01-01|\n}\n';
        expect(tokenizeDwl(code).map(t => t.text).join('')).toBe(code);
    });

    it('reads the header: the version directive, keywords and the separator', () => {
        expect(kinds('%dw 2.0\noutput application/json\nvar n = 1.5\n---\nn')).toEqual([
            ['directive', '%dw 2.0'], ['keyword', 'output'], ['identifier', 'application'], ['operator', '/'],
            ['identifier', 'json'], ['keyword', 'var'], ['identifier', 'n'], ['operator', '='], ['number', '1.5'],
            ['directive', '---'], ['identifier', 'n']
        ]);
    });

    it('tells keys, functions, constants and keywords apart (keywords ignoring case)', () => {
        expect(kinds('{"a": f(x), b : true, type: null} map (i) -> i IF')).toEqual([
            ['bracket', '{'], ['key', '"a"'], ['operator', ':'], ['function', 'f'], ['bracket', '('],
            ['identifier', 'x'], ['bracket', ')'], ['operator', ','], ['key', 'b'], ['operator', ':'],
            ['constant', 'true'], ['operator', ','], ['key', 'type'], ['operator', ':'], ['constant', 'null'],
            ['bracket', '}'], ['function', 'map'], ['bracket', '('], ['identifier', 'i'], ['bracket', ')'],
            ['operator', '->'], ['identifier', 'i'], ['keyword', 'IF']
        ]);
    });

    it('names a function after `fun`, and `::` makes no key', () => {
        expect(kinds('fun total(xs) = dw::core::Strings::upper')).toEqual([
            ['keyword', 'fun'], ['function', 'total'], ['bracket', '('], ['identifier', 'xs'], ['bracket', ')'],
            ['operator', '='], ['identifier', 'dw'], ['operator', '::'], ['identifier', 'core'], ['operator', '::'],
            ['identifier', 'Strings'], ['operator', '::'], ['identifier', 'upper']
        ]);
    });

    it('reads strings in all three quotes with their escapes, and comments of both kinds', () => {
        expect(kinds(`"a\\"b" 'c' \`d\` // rest "x"\n/* multi\nline */ 1`)).toEqual([
            ['string', '"a\\"b"'], ['string', "'c'"], ['string', '`d`'], ['comment', '// rest "x"'],
            ['comment', '/* multi\nline */'], ['number', '1']
        ]);
    });

    it('reads a `/` as a regex where the lexer does (after an opener, a comma, an operator…)', () => {
        expect(kinds('f(/a\\/b/, 2 / 4)')).toEqual([
            ['function', 'f'], ['bracket', '('], ['regex', '/a\\/b/'], ['operator', ','], ['number', '2'],
            ['operator', '/'], ['number', '4'], ['bracket', ')']
        ]);
    });

    it('reads it as a regex after the match / matches keyword, like the lexer since f9f9eeb', () => {
        expect(kinds('x matches /ab/')).toEqual([['identifier', 'x'], ['keyword', 'matches'], ['regex', '/ab/']]);
        expect(kinds('s match /(\\d+)/')).toEqual([['identifier', 's'], ['keyword', 'match'], ['regex', '/(\\d+)/']]);
        expect(kinds('case m matches /x/')).toEqual([['keyword', 'case'], ['identifier', 'm'], ['keyword', 'matches'], ['regex', '/x/']]);
        // The lexer's PHP `$` also matches before a final newline: a line ENDING in the keyword
        // makes the next line's "/" a regex — but not with a space or \r before the break.
        expect(kinds('x match\n/re/').slice(-1)).toEqual([['regex', '/re/']]);
        expect(kinds('x match \n/re/').slice(-3)).toEqual([['operator', '/'], ['identifier', 're'], ['operator', '/']]);
    });

    it('reads it as a division after any other name or a line break, exactly like the lexer', () => {
        const division = (name: string): any[] => [['identifier', name], ['operator', '/'], ['number', '2']];
        expect(kinds('rematch / 2')).toEqual(division('rematch'));
        expect(kinds('total / 2')).toEqual(division('total'));
        expect(kinds('payload.matches / 2').slice(-2)).toEqual([['operator', '/'], ['number', '2']]);
        expect(kinds('$match / 2').slice(-2)).toEqual([['operator', '/'], ['number', '2']]);
        expect(kinds('a\n/re/')).toEqual([['identifier', 'a'], ['operator', '/'], ['identifier', 're'], ['operator', '/']]);
    });

    it('reads a date literal between pipes, and a pipe that wraps no date as the operator', () => {
        expect(kinds('|2003-10-01| |PT1S| String | Null')).toEqual([
            ['date', '|2003-10-01|'], ['date', '|PT1S|'], ['identifier', 'String'], ['operator', '|'], ['constant', 'Null']
        ]);
        // No closing pipe before the code ends: the pipe operator, then a number.
        expect(kinds('|2003')).toEqual([['operator', '|'], ['number', '2003']]);
    });

    it('reads $, $$ and $$$ as the lambda shorthands', () => {
        expect(kinds('$$$ $$ $')).toEqual([['identifier', '$$$'], ['identifier', '$$'], ['identifier', '$']]);
    });

    it('passes code that pairs up', () => {
        expect(errors('{a: [1, (2)], b: "}"} // )')).toEqual([]);
    });

    it('flags a bracket closing the wrong opener, closing nothing, or never closed', () => {
        expect(errors('(1 + 2]')).toEqual(['(', ']']);
        expect(errors('a)')).toEqual([')']);
        expect(errors('{a: [1, 2}')).toEqual(['{', '[', '}']);
        expect(errors('f(x')).toEqual(['(']);
    });

    it('flags the opening quote of a string that never ends, which swallows the rest', () => {
        const tokens = tokenizeDwl('{a: "open, b: 1}');
        expect(tokens.filter(t => t.error).map(t => t.text)).toEqual(['{', '"']);
        expect(tokens.at(-1)).toEqual({kind: 'string', text: 'open, b: 1}'});
    });

    it('flags characters the lexer refuses — a non-breaking space or an emoji whole', () => {
        expect(errors('a; b ^ c d 😀')).toEqual([';', '^', ' ', '😀']);
    });
});

describe('highlightDwl', () => {
    it('wraps coloured tokens in spans and leaves the rest as escaped text', () => {
        expect(highlightDwl('a < "<b>" // &')).toBe(
            'a &lt; <span class="aaxis-dwl-tok aaxis-dwl-tok--string">"&lt;b&gt;"</span> '
            + '<span class="aaxis-dwl-tok aaxis-dwl-tok--comment">// &amp;</span>'
        );
    });

    it('marks the problems', () => {
        expect(highlightDwl('(]')).toBe(
            '<span class="aaxis-dwl-tok aaxis-dwl-tok--bracket aaxis-dwl-tok--error">(</span>'
            + '<span class="aaxis-dwl-tok aaxis-dwl-tok--bracket aaxis-dwl-tok--error">]</span>'
        );
    });

    it('renders nothing for no code', () => {
        expect(highlightDwl('')).toBe('');
    });
});
