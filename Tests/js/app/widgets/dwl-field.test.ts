import $ from 'jquery';
import {describe, expect, it, vi} from 'vitest';
import createDwlField, {formatDwl, prettyPrintDwl} from '../../../../Resources/js-src/app/widgets/dwl-field';

describe('prettyPrintDwl', () => {
    it('re-indents every line to its brace depth, two spaces per level', () => {
        const code = '%dw 2.0\noutput application/json\n---\n{\nname: payload.name,\nitems: [\n1,\n2\n]\n}';

        expect(prettyPrintDwl(code)).toBe(
            '%dw 2.0\noutput application/json\n---\n{\n  name: payload.name,\n  items: [\n    1,\n    2\n  ]\n}'
        );
    });

    it('dedents a line that starts with closers by exactly the closers it leads with', () => {
        expect(prettyPrintDwl('f(\n{\na: 1\n})')).toBe('f(\n  {\n    a: 1\n})');
        expect(prettyPrintDwl('f(\n{\na: 1\n}\n)')).toBe('f(\n  {\n    a: 1\n  }\n)');
    });

    it('keeps blank lines empty and strips existing indentation', () => {
        expect(prettyPrintDwl('{\n\n      a: 1\n}')).toBe('{\n\n  a: 1\n}');
    });

    it('ignores delimiters inside single- and double-quoted strings', () => {
        expect(prettyPrintDwl('{\na: "}{",\nb: \'[(\',\nc: 1\n}')).toBe('{\n  a: "}{",\n  b: \'[(\',\n  c: 1\n}');
    });

    it('honours backslash escapes inside strings', () => {
        expect(prettyPrintDwl('{\na: "\\"}",\nb: 1\n}')).toBe('{\n  a: "\\"}",\n  b: 1\n}');
    });

    it('ignores delimiters after a // comment', () => {
        expect(prettyPrintDwl('{\na: 1 // {[(\nb: 2\n}')).toBe('{\n  a: 1 // {[(\n  b: 2\n}');
    });

    it('never goes negative when there are more closers than openers', () => {
        expect(prettyPrintDwl('}\n}\na')).toBe('}\n}\na');
    });

    it('leaves an empty string alone', () => {
        expect(prettyPrintDwl('')).toBe('');
    });

    // A reported case: the branches lost their indentation (brackets alone say nothing about them).
    const BRANCHES = [
        "if (dt == 'orders')",
        '  { uniqueid: content.orders.headerData.VBAK_VBELN[0] }',
        "else if (dt == 'invoice')",
        "  {uniqueid: content.invoiceData[0].VBFA_VBELV ++ ':' ++ content.invoiceData[0].VBRP_VBELN}",
        "else if (dt == 'delivery')",
        "  { uniqueid: (content.itemDataDelivery[0].LIPS_VGBEL ++ ':' ++ content.itemDataDeliveryHeader.LIKP_VBELN[0])  default null }  ",
        'else',
        '  null'
    ].join('\n');

    it('keeps the indentation of lines that continue an expression — if / else branches', () => {
        expect(prettyPrintDwl(BRANCHES)).toBe(BRANCHES.replace(/ +$/gm, ''));
        expect(prettyPrintDwl('%dw 2.0\noutput application/json\n---\n' + BRANCHES)).toBe(
            '%dw 2.0\noutput application/json\n---\n' + BRANCHES.replace(/ +$/gm, '')
        );
    });

    it('measures a continuation from the first line of its expression, wherever that one moves', () => {
        const pasted = BRANCHES.split('\n').map(line => '      ' + line).join('\n');

        expect(prettyPrintDwl(pasted)).toBe(BRANCHES.replace(/ +$/gm, ''));
        expect(prettyPrintDwl('{\n      a: if (x)\n           1\n         else\n           2,\n b: 3\n}')).toBe(
            '{\n  a: if (x)\n       1\n     else\n       2,\n  b: 3\n}'
        );
        expect(prettyPrintDwl('if (a)\nelse')).toBe('if (a)\nelse');
    });

    it('puts header directives and --- at the margin; their own continuations keep their offset', () => {
        expect(prettyPrintDwl('  %dw 2.0\n  var x =\n      1\n  fun f(a) =\n    a + 1\n  ---\n  f(x)\n    map $')).toBe(
            '%dw 2.0\nvar x =\n    1\nfun f(a) =\n  a + 1\n---\nf(x)\n  map $'
        );
    });

    it('lets a line continuing inside a bracket opened on the line above keep its offset', () => {
        expect(prettyPrintDwl('{\n    total: (a ++\n              b)\n}')).toBe('{\n  total: (a ++\n            b)\n}');
    });

    it('skips block comments, also across lines, and lets comment-only lines change nothing', () => {
        expect(prettyPrintDwl('{\n/* a { [\n   still comment */ a: 1,\n// b: {\nb: 2\n}')).toBe(
            '{\n  /* a { [\n     still comment */ a: 1,\n  // b: {\n  b: 2\n}'
        );
        expect(prettyPrintDwl('f(/* ( */ 1)\nx')).toBe('f(/* ( */ 1)\nx');
        expect(prettyPrintDwl('{\n/*\n  { a\n    [ b\n*/\na: 1\n}')).toBe('{\n  /*\n    { a\n      [ b\n  */\n  a: 1\n}');
    });

    it('counts a tab as one level of the original indentation, and skips backtick strings', () => {
        expect(prettyPrintDwl('if (a)\n\tb\nelse\n\t\tc')).toBe('if (a)\n  b\nelse\n    c');
        expect(prettyPrintDwl('{\na: `}{`,\nb: 1\n}')).toBe('{\n  a: `}{`,\n  b: 1\n}');
    });
});

describe('createDwlField', () => {
    it('opens as plain text with the switch off: no code styling, spellcheck on', () => {
        const field = createDwlField({label: 'Content', value: '{\na:1\n}', dwl: false});

        expect(field.isDwl()).toBe(false);
        expect(field.value()).toBe('{\na:1\n}');
        expect(field.$textarea.attr('spellcheck')).toBe('true');
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--code')).toBe(false);
        expect(field.$textarea.attr('aria-label')).toBe('Content');
        expect(field.$el.find('.aaxis-dwl-field__label').text()).toBe('Content');
    });

    it('pretty-prints the value and switches to code styling when it opens in DWL mode', () => {
        const field = createDwlField({label: 'Code', value: '{\na:1\n}', dwl: true});

        expect(field.isDwl()).toBe(true);
        expect(field.value()).toBe('{\n  a:1\n}');
        expect(field.$textarea.attr('spellcheck')).toBe('false');
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--code')).toBe(true);
    });

    it('reformats and restyles when the switch is turned on, and restyles back when it is turned off', () => {
        const field = createDwlField({label: 'Code', value: '{\na:1\n}', dwl: false});
        const $switch = field.$el.find('input[type="checkbox"]');

        $switch.prop('checked', true).trigger('change');
        expect(field.isDwl()).toBe(true);
        expect(field.value()).toBe('{\n  a:1\n}');
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--code')).toBe(true);

        field.$textarea.val('{\n      a:1\n}');
        $switch.prop('checked', false).trigger('change');
        expect(field.isDwl()).toBe(false);
        expect(field.value()).toBe('{\n      a:1\n}'); // switching OFF never rewrites the text
        expect(field.$textarea.attr('spellcheck')).toBe('true');
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--code')).toBe(false);
    });

    it('a fixed field is always DWL: its switch shows ON and locked, after the format wand', () => {
        const field = createDwlField({label: 'Script', value: 'a', dwl: false, fixed: true});
        const $switch = field.$el.find('.aaxis-flow-editor__switch');

        expect(field.isDwl()).toBe(true);
        expect($switch.hasClass('is-locked')).toBe(true);
        expect($switch.attr('title')).toBe('aaxis.ontology.flow_editor.dwl_fixed_title');
        expect($switch.find('input').prop('checked')).toBe(true);
        expect($switch.find('input').prop('disabled')).toBe(true);
        expect($switch.prev().is('[data-role="dwl-format"]')).toBe(true);
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--code')).toBe(true);
    });

    it('renders the switch with its title and label, right of any host tools', () => {
        const $tools = $('<button class="host-tool"></button>');
        const field = createDwlField({label: 'Body', value: '', dwl: false, $tools});

        const $right = field.$el.find('.aaxis-dwl-field__tools');
        expect($right.children().first().is('.host-tool')).toBe(true);
        const $label = $right.find('label.aaxis-flow-editor__switch');
        expect($label.attr('title')).toBe('aaxis.ontology.flow_editor.dwl_toggle_title');
        expect($label.find('.aaxis-flow-editor__switch-text').text()).toBe('aaxis.ontology.flow_editor.dwl_toggle_label');
        expect($right.children().last()[0]).toBe($label[0]);
    });

    it('applies the host classes to the textarea, label and row', () => {
        const field = createDwlField({
            label: 'X', value: '', dwl: false, editorClass: 'my-editor', labelClass: 'my-label', rowClass: 'my-row'
        });

        expect(field.$textarea.attr('class')).toBe('form-control aaxis-dwl-field__textarea my-editor');
        expect(field.$el.find('.aaxis-dwl-field__label').attr('class')).toBe('aaxis-dwl-field__label my-label');
        expect(field.$el.find('.aaxis-dwl-field__row').attr('class')).toBe('aaxis-dwl-field__row my-row');
    });

    it('uses bare class names when the host gives none', () => {
        const field = createDwlField({label: 'X', value: '', dwl: false});

        expect(field.$textarea.attr('class')).toBe('form-control aaxis-dwl-field__textarea');
        expect(field.$el.find('.aaxis-dwl-field__row').attr('class')).toBe('aaxis-dwl-field__row');
    });

    it('exposes the live textarea value through value()', () => {
        const field = createDwlField({label: 'X', value: 'a', dwl: false});

        field.$textarea.val('typed');

        expect(field.value()).toBe('typed');
    });
});

describe('formatDwl', () => {
    it('puts each entry of an object literal on its own line, nested ones too', () => {
        expect(formatDwl('{statusCode: 200, body: {id: payload.id, total: payload.total}}')).toBe(
            '{\n  statusCode: 200,\n  body: {\n    id: payload.id,\n    total: payload.total\n  }\n}'
        );
    });

    it('keeps short lists, one-entry objects and parentheses inline', () => {
        expect(formatDwl('[1, 2, 3]')).toBe('[1, 2, 3]');
        expect(formatDwl('{a: 1}')).toBe('{a: 1}');
        expect(formatDwl('payload map ((item, index) -> item.id)')).toBe('payload map ((item, index) -> item.id)');
        expect(formatDwl('payload.items[0]')).toBe('payload.items[0]');
    });

    it('breaks long lists and lists of objects', () => {
        expect(formatDwl('[{a: 1}, {a: 2}]')).toBe('[\n  {a: 1},\n  {a: 2}\n]');
        const long = `[${Array.from({length: 20}, (_v, i) => `"value${i}"`).join(', ')}]`;
        expect(formatDwl(long).split('\n')).toHaveLength(22);
    });

    it('never touches strings or comments, and keeps a comment trailing a comma on its line', () => {
        expect(formatDwl('{a: "x, {y}", b: 1}')).toBe('{\n  a: "x, {y}",\n  b: 1\n}');
        expect(formatDwl('{a: 1, // note, {not code}\nb: 2}')).toBe('{\n  a: 1, // note, {not code}\n  b: 2\n}');
        expect(formatDwl('{a: 1, /* x, y */ b: 2}')).toBe('{\n  a: 1,\n  /* x, y */ b: 2\n}');
    });

    it('keeps existing line breaks, re-indents, and changes nothing the second time', () => {
        const once = formatDwl('%dw 2.0\noutput application/json\n---\n{\n      a: 1, b: [1, 2],\n c: 3}');
        expect(once).toBe('%dw 2.0\noutput application/json\n---\n{\n  a: 1,\n  b: [1, 2],\n  c: 3\n}');
        expect(formatDwl(once)).toBe(once);
    });

    it('keeps the if / else layout, and continuations of a line it splits stay put relative to it', () => {
        const code = "if (x)\n  {a: 1}\nelse\n  {\n    id: o.id, total: (o.a ++\n                        o.b)\n  }";

        // "total:" stood at column 14 and "o.b)" at 24: ten past it, wherever "total:" goes.
        expect(formatDwl(code)).toBe("if (x)\n  {a: 1}\nelse\n  {\n    id: o.id,\n    total: (o.a ++\n              o.b)\n  }");
        expect(formatDwl(formatDwl(code))).toBe(formatDwl(code));
    });
});

describe('createDwlField format wand', () => {
    it('formats the code (firing input) from a wand before the switch', () => {
        const field = createDwlField({label: 'Code', value: '{a: 1, b: 2}', dwl: true});
        const onInput = vi.fn();
        field.$textarea.on('input', onInput);
        const $wand = field.$el.find('[data-role="dwl-format"]');

        expect($wand.next().is('.aaxis-flow-editor__switch')).toBe(true);
        expect($wand.attr('title')).toBe('aaxis.ontology.flow_editor.dwl_format');
        $wand.trigger('click');

        expect(field.value()).toBe('{\n  a: 1,\n  b: 2\n}');
        expect(onInput).toHaveBeenCalled();
    });

    it('formats through the browser\'s editing, so Cmd/Ctrl+Z takes the formatting back', () => {
        const field = createDwlField({label: 'Code', value: '{a: 1, b: 2}', dwl: true});
        document.body.appendChild(field.$el[0]);
        const exec = vi.fn((_command: string, _ui: boolean, text: string) => {
            field.$textarea[0].value = text;

            return true;
        });
        (document as any).execCommand = exec;
        try {
            field.$el.find('[data-role="dwl-format"]').trigger('click');
        } finally {
            delete (document as any).execCommand;
            field.$el.remove();
        }

        expect(exec).toHaveBeenCalledWith('insertText', false, '{\n  a: 1,\n  b: 2\n}');
        expect(field.value()).toBe('{\n  a: 1,\n  b: 2\n}');
    });

    it('is disabled in plain-text mode and while the host disables the field', () => {
        const field = createDwlField({label: 'Message', value: '{a: 1, b: 2}', dwl: false});
        const $wand = field.$el.find('[data-role="dwl-format"]');
        expect($wand.prop('disabled')).toBe(true);

        field.$el.find('input[type="checkbox"]').prop('checked', true).trigger('change');
        expect($wand.prop('disabled')).toBe(false);

        field.$textarea.prop('disabled', true).trigger('aaxis:dwl-sync');
        expect($wand.prop('disabled')).toBe(true);
    });

    it('shows on fixed DWL fields too, and can be left out', () => {
        expect(createDwlField({label: 'Code', value: '', dwl: true, fixed: true}).$el.find('[data-role="dwl-format"]')).toHaveLength(1);
        expect(createDwlField({label: 'Code', value: '', dwl: true, format: false}).$el.find('[data-role="dwl-format"]')).toHaveLength(0);
    });
});

describe('createDwlField syntax colouring', () => {
    const layer = (field: any): HTMLElement => field.$el.find('[data-role="dwl-highlight"]')[0];
    const coloured = (field: any): string => layer(field).firstElementChild!.innerHTML;

    it('draws the code coloured under the textarea in DWL mode, whose own text turns transparent', () => {
        const field = createDwlField({label: 'Code', value: 'fun f(x) = "a"', dwl: true});

        expect(field.$el.children().first()[0]).toBe(layer(field)); // first: it paints under the textarea
        expect(layer(field).hidden).toBe(false);
        expect(layer(field).getAttribute('aria-hidden')).toBe('true');
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--highlighted')).toBe(true);
        expect(coloured(field)).toBe(
            '<span class="aaxis-dwl-tok aaxis-dwl-tok--keyword">fun</span> '
            + '<span class="aaxis-dwl-tok aaxis-dwl-tok--function">f</span>(x) = '
            + '<span class="aaxis-dwl-tok aaxis-dwl-tok--string">"a"</span>'
        );
    });

    it('shows no colouring in pure-text mode, and follows the switch both ways', () => {
        const field = createDwlField({label: 'Content', value: 'a (', dwl: false});
        const $switch = field.$el.find('input[type="checkbox"]');

        expect(layer(field).hidden).toBe(true);
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--highlighted')).toBe(false);

        $switch.prop('checked', true).trigger('change');
        expect(layer(field).hidden).toBe(false);
        expect(coloured(field)).toContain('aaxis-dwl-tok--error');

        $switch.prop('checked', false).trigger('change');
        expect(layer(field).hidden).toBe(true);
        expect(field.$textarea.hasClass('aaxis-dwl-field__textarea--highlighted')).toBe(false);
    });

    it('follows typing, and a value a host writes through .val() without any event', () => {
        const field = createDwlField({label: 'Code', value: 'a', dwl: true, fixed: true});

        field.$textarea[0].value = '"x"';
        field.$textarea.trigger('input');
        expect(coloured(field)).toBe('<span class="aaxis-dwl-tok aaxis-dwl-tok--string">"x"</span>');

        field.$textarea.val('true');
        expect(coloured(field)).toBe('<span class="aaxis-dwl-tok aaxis-dwl-tok--constant">true</span>');
        expect(field.value()).toBe('true'); // reading still goes through the element's own value
    });

    it('gives a trailing empty line a line of its own', () => {
        const field = createDwlField({label: 'Code', value: 'a\n', dwl: true, fixed: true});

        expect(coloured(field)).toBe('a\n ');
    });

    it('mirrors the textarea box and follows its scrolling and resizing', () => {
        const observed: Array<{callback: () => void; target: Element}> = [];
        vi.stubGlobal('ResizeObserver', class {
            constructor(private readonly callback: () => void) {}
            observe(target: Element): void {
                observed.push({callback: this.callback, target});
            }
        });
        const field = createDwlField({label: 'Code', value: 'a', dwl: true, fixed: true});
        const textarea = field.$textarea[0] as HTMLTextAreaElement;
        $(document.body).append(field.$el);
        textarea.style.padding = '8px 10px';
        textarea.style.borderWidth = '1px';
        textarea.style.borderStyle = 'solid';
        const size: Record<string, number> = {offsetTop: 24, offsetLeft: 0, clientWidth: 300, clientHeight: 120};
        Object.keys(size).forEach(key => Object.defineProperty(textarea, key, {configurable: true, get: () => size[key]}));

        expect(observed.map(o => o.target)).toEqual([textarea]);
        observed[0].callback();
        expect([layer(field).style.top, layer(field).style.width, layer(field).style.height, layer(field).style.paddingLeft])
            .toEqual(['24px', '302px', '122px', '10px']);

        size.clientWidth = 500;
        observed[0].callback();
        expect(layer(field).style.width).toBe('502px');

        textarea.scrollTop = 40;
        textarea.scrollLeft = 7;
        textarea.dispatchEvent(new Event('scroll'));
        expect((layer(field).firstElementChild as HTMLElement).style.transform).toBe('translate(-7px, -40px)');
        vi.unstubAllGlobals();
    });
});
