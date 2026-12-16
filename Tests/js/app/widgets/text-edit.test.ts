import {afterEach, describe, expect, it, vi} from 'vitest';
import {replaceTextUndoably, sameCodePosition} from '../../../../Resources/js-src/app/widgets/text-edit';

function textarea(value: string): HTMLTextAreaElement {
    const el = document.createElement('textarea');
    document.body.appendChild(el);
    el.value = value;

    return el;
}

/** Stands in for the browser's insertText: replaces the selection, fires input, answers `ok`. */
function stubInsertText(ok = true, apply = true): ReturnType<typeof vi.fn> {
    const exec = vi.fn((command: string, _ui: boolean, text: string) => {
        const el = document.activeElement as HTMLTextAreaElement;
        if (command === 'insertText' && apply) {
            el.value = el.value.slice(0, el.selectionStart) + text + el.value.slice(el.selectionEnd);
            el.dispatchEvent(new Event('input', {bubbles: true}));
        }

        return ok;
    });
    (document as any).execCommand = exec;

    return exec;
}

describe('replaceTextUndoably', () => {
    afterEach(() => {
        delete (document as any).execCommand;
        document.body.innerHTML = '';
    });

    it('writes through insertText over the whole selected text, so the browser can undo it', () => {
        const el = textarea('{a: 1, b: 2}');
        const exec = stubInsertText();
        const onInput = vi.fn();
        el.addEventListener('input', onInput);
        const select = vi.spyOn(el, 'setSelectionRange');

        replaceTextUndoably(el, '{\n  a: 1,\n  b: 2\n}');

        expect(exec).toHaveBeenCalledWith('insertText', false, '{\n  a: 1,\n  b: 2\n}');
        expect(select.mock.calls[0]).toEqual([0, 12]);
        expect(document.activeElement).toBe(el);
        expect(el.value).toBe('{\n  a: 1,\n  b: 2\n}');
        expect(onInput).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['refuses the command', () => stubInsertText(false, false)],
        ['claims success without writing', () => stubInsertText(true, false)],
        ['throws', () => {
            (document as any).execCommand = () => {
                throw new Error('no');
            };
        }],
        ['has no editing commands', () => {
            (document as any).execCommand = undefined;
        }]
    ])('sets the value itself, firing input, when the browser %s', (_label, setup) => {
        const el = textarea('x');
        setup();
        const onInput = vi.fn();
        el.addEventListener('input', onInput);

        replaceTextUndoably(el, 'y');

        expect(el.value).toBe('y');
        expect(onInput).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the text is already the same — no undo step, no input', () => {
        const el = textarea('same');
        const exec = stubInsertText();
        const onInput = vi.fn();
        el.addEventListener('input', onInput);

        replaceTextUndoably(el, 'same');

        expect(exec).not.toHaveBeenCalled();
        expect(onInput).not.toHaveBeenCalled();
    });

    it('keeps the caret by the same code and the scroll position', () => {
        const el = textarea('{a: 1, b: 2}');
        stubInsertText();
        el.setSelectionRange(9, 9); // after "b:"
        el.scrollTop = 40;
        el.scrollLeft = 3;

        replaceTextUndoably(el, '{\n  a: 1,\n  b: 2\n}');

        expect(el.selectionStart).toBe(14);
        expect(el.value.slice(0, 14).endsWith('b:')).toBe(true);
        expect(el.scrollTop).toBe(40);
        expect(el.scrollLeft).toBe(3);
    });
});

describe('sameCodePosition', () => {
    it('lands after the same number of non-blank characters', () => {
        expect(sameCodePosition('a  b', 'a\n    b', 4)).toBe(7);
        expect(sameCodePosition('a  b', 'a\n    b', 1)).toBe(1);
    });

    it('stays at the start before any code, and at the end past it', () => {
        expect(sameCodePosition('  a', 'a', 1)).toBe(0);
        expect(sameCodePosition('abc', 'ab', 3)).toBe(2);
        expect(sameCodePosition('abc', 'a b c', 99)).toBe(5);
    });
});
