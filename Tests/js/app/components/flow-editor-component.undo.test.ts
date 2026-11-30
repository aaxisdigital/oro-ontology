import $ from 'jquery';
import {describe, expect, it, vi} from 'vitest';
import FlowEditorComponent from '../../../../Resources/js-src/app/components/flow-editor-component';
import {
    activeTabIndex, confirmSettings, createEditor, dragTile, dropFromToolbox, flowRecord, flush, linksOf, openSettings,
    positionOf, root, st, tile, tileNames, useFlowEditorEnv
} from '../../helpers/flow-editor';

vi.mock('aaxiscommon/js/app/widgets/dialog', async () => (await import('../../helpers/flow-editor')).dialogModule());

const CRON = {enabled: true, mode: 'interval', value: 1, unit: 'day'};

/** trigger → first → second, saved (flow 7). */
function chain(): any {
    return flowRecord(7, 'Main', [
        st('t1', 'cron', 'nightly', 0, 0, CRON),
        st('a1', 'logger', 'first', 160, 0, {message: 'x'}),
        st('b1', 'logger', 'second', 320, 0, {message: 'x'})
    ], [{from: 't1', fromPort: 0, to: 'a1'}, {from: 'a1', fromPort: 0, to: 'b1'}]);
}

function press(key: string, mods: {metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean} = {ctrlKey: true}, target: EventTarget = document): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...mods});
    target.dispatchEvent(event);
    return event;
}

const undo = (): KeyboardEvent => press('z');
const redo = (): KeyboardEvent => press('z', {ctrlKey: true, shiftKey: true});
const saveDisabled = (editor: any): boolean => root(editor).find('[data-role="save"]').prop('disabled');

describe('OntologyFlowEditorComponent — undo / redo', () => {
    useFlowEditorEnv(FlowEditorComponent);

    it('undoes a drop with Ctrl+Z and redoes it with Ctrl+Shift+Z, back to the clean state', async () => {
        const editor = createEditor({flow: chain()});
        await flush();
        expect(saveDisabled(editor)).toBe(true);

        dropFromToolbox('event', 600, 300);
        await flush();
        expect(tileNames()).toContain('event-1');
        expect(saveDisabled(editor)).toBe(false);

        expect(undo().defaultPrevented).toBe(true);
        expect(tileNames()).not.toContain('event-1');
        expect(saveDisabled(editor)).toBe(true);

        redo();
        expect(tileNames()).toContain('event-1');
        // The red mark of an unconfigured drop comes back with it.
        expect(tile('event-1').classList.contains('is-config-invalid')).toBe(true);
        expect(saveDisabled(editor)).toBe(false);
    });

    it('walks back several changes in order (⌘+Z too), and a new change drops the redo states', async () => {
        const editor = createEditor({flow: chain()});
        await flush();

        dragTile('second', 0, 160);
        await flush();
        openSettings('first');
        await flush();
        $('.aaxis-flow-editor__settings input.form-control').first().val('renamed');
        confirmSettings();
        await flush();
        expect(tileNames()).toContain('renamed');

        press('z', {metaKey: true});
        expect(tileNames()).toContain('first');
        expect(positionOf('second')).toEqual([320, 160]);
        press('z', {metaKey: true});
        expect(positionOf('second')).toEqual([320, 0]);
        // Nothing further back: the shortcut is still the editor's, and nothing changes.
        expect(undo().defaultPrevented).toBe(true);
        expect(positionOf('second')).toEqual([320, 0]);

        redo();
        expect(positionOf('second')).toEqual([320, 160]);
        dropFromToolbox('event', 600, 400);
        await flush();
        redo();
        // The rename was dropped from the redo states by the new change.
        expect(tileNames()).toContain('first');
        expect(linksOf(editor)).toEqual(['nightly:0->first', 'first:0->second']);
    });

    it('undoes a drop on a line — the new element, the moved steps and the new lines — in one step', async () => {
        const editor = createEditor({flow: chain()});
        await flush();

        dropFromToolbox('event', 280, 41);
        await flush();
        expect(positionOf('second')).toEqual([480, 0]);

        undo();
        expect(tileNames()).not.toContain('event-1');
        expect(positionOf('second')).toEqual([320, 0]);
        expect(linksOf(editor)).toEqual(['nightly:0->first', 'first:0->second']);
    });

    it('leaves text fields, open popups and Alt combinations alone', async () => {
        createEditor({flow: chain()});
        await flush();
        dropFromToolbox('event', 600, 300);
        await flush();

        const input = document.createElement('input');
        document.body.appendChild(input);
        expect(press('z', {ctrlKey: true}, input).defaultPrevented).toBe(false);
        expect(press('z', {ctrlKey: true, altKey: true} as any).defaultPrevented).toBe(false);
        expect(tileNames()).toContain('event-1');

        openSettings('first');
        await flush();
        expect(undo().defaultPrevented).toBe(false);
        expect(tileNames()).toContain('event-1');
        input.remove();
    });

    it('keeps one history per tab', async () => {
        const editor = createEditor({flow: chain()});
        await flush();
        dropFromToolbox('event', 600, 300);
        await flush();

        root(editor).find('[data-role="tab-add"]').trigger('click');
        await flush();
        expect(activeTabIndex()).toBe(1);
        undo();
        expect(tileNames()).toEqual([]);

        root(editor).find('[data-role="tab"]').eq(0).trigger('click');
        await flush();
        expect(tileNames()).toContain('event-1');
        undo();
        expect(tileNames()).not.toContain('event-1');
    });

    it('does nothing while a debug session is open', async () => {
        const editor = createEditor({flow: chain()});
        await flush();
        dropFromToolbox('event', 600, 300);
        await flush();

        (editor as any).debugSession = {mode: 'step'};
        expect(undo().defaultPrevented).toBe(true);
        expect(tileNames()).toContain('event-1');
        (editor as any).debugSession = null;
    });
});
