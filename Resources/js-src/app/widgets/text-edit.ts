/**
 * Replaces a textarea's whole text the way an edit by the user would, so the browser's own undo
 * (Cmd/Ctrl+Z) takes it back in ONE step. Setting `value` (or jQuery's `.val()`) bypasses the
 * undo history: after "paste, then Format", the first Cmd+Z skipped the format and undid the
 * paste. `insertText` over the selected text is the one way to write into the history; where the
 * browser refuses it (or jsdom, which has no editing commands) the value is set directly, firing
 * `input` as the browser would.
 *
 * The caret keeps its place in the CODE: a formatter only moves whitespace, so the caret lands
 * after the same number of non-blank characters; the scroll position is kept too.
 */
export function replaceTextUndoably(textarea: HTMLTextAreaElement, text: string): void {
    const old = textarea.value;
    if (old === text) {
        return;
    }
    const caret = sameCodePosition(old, text, textarea.selectionStart);
    const {scrollTop, scrollLeft} = textarea;

    textarea.focus();
    textarea.setSelectionRange(0, old.length);
    let inserted = false;
    try {
        // Deprecated, yet still the only API that edits a textarea THROUGH its undo history.
        inserted = typeof document.execCommand === 'function'
            && document.execCommand('insertText', false, text)
            && textarea.value === text;
    } catch {
        inserted = false;
    }
    if (!inserted) {
        textarea.value = text;
        textarea.dispatchEvent(new Event('input', {bubbles: true}));
    }
    textarea.setSelectionRange(caret, caret);
    textarea.scrollTop = scrollTop;
    textarea.scrollLeft = scrollLeft;
}

/** The offset in `after` that follows as many non-blank characters as `at` does in `before`. */
export function sameCodePosition(before: string, after: string, at: number): number {
    let code = 0;
    for (let i = 0; i < Math.min(at, before.length); i++) {
        if (!/\s/.test(before[i])) {
            code++;
        }
    }
    if (code === 0) {
        return 0;
    }
    for (let i = 0; i < after.length; i++) {
        if (!/\s/.test(after[i]) && --code === 0) {
            return i + 1;
        }
    }

    return after.length;
}
