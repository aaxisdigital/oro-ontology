import $ from 'jquery';
import {describe, expect, it, vi} from 'vitest';
import FlowEditorComponent from '../../../../Resources/js-src/app/components/flow-editor-component';
import {
    client, configOf, createEditor, designOf, dropFromToolbox, flowRecord, flush, linksOf, mockFetch, openSettings, pointer,
    positionOf, root, selectedNames, st, tabTitles, tile, tileNames, TOOLBOX_RECT, useFlowEditorEnv, placedOf
} from '../../helpers/flow-editor';

vi.mock('aaxiscommon/js/app/widgets/dialog', async () => (await import('../../helpers/flow-editor')).dialogModule());

const KEY = (key: string): string => `aaxis.ontology.flow_editor.${key}`;
const CRON = {enabled: true, mode: 'interval', value: 1, unit: 'day'};
const FLOWS = {records: [
    {id: 7, name: 'Main', type: 'flow', design: null},
    {id: 20, name: 'Enrich', type: 'subflow', steps: [], design: {version: 2, steps: [st('s', 'subflow', 'enrich', 0, 0, {enabled: true})], links: []}}
]};

/** Lets the catalog load and the frame-coalesced redraw run. */
async function settle(): Promise<void> {
    await flush();
    await new Promise(resolve => setTimeout(resolve, 40));
}

/** The name glyphs: [step name, its icon class, tooltip]. */
const glyphs = (): Array<[string, string, string]> => $('[data-role="step-link"]').map((_i: number, el: HTMLElement) => {
    const step = el.closest('[data-role="step"]') as HTMLElement;
    const icon = Array.from(el.classList).find(c => c.startsWith('fa-') && c !== 'fa') as string;
    return [[step.querySelector('.aaxis-flow-editor__step-name')!.textContent, icon, el.title]];
}).get();

const glyphOf = (name: string): HTMLElement => tile(name).querySelector('[data-role="step-link"]') as HTMLElement;

function click(el: Element, mods: {metaKey?: boolean; altKey?: boolean; ctrlKey?: boolean} = {}): void {
    el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, ...mods}));
}

/** trigger → call (→ "after"), plus an inner flow box the call may point at. */
function callFlow(callConfig: Record<string, any>): any {
    return flowRecord(7, 'Main', [
        st('t1', 'cron', 'nightly', 0, 0, CRON),
        st('c1', 'sub_flow', 'call', 200, 0, callConfig),
        st('a1', 'logger', 'after', 400, 0, {message: 'x'}),
        st('b1', 'inner_flow', 'box', 0, 300, {children: []})
    ], [{from: 't1', fromPort: 0, to: 'c1'}, {from: 'c1', fromPort: 0, to: 'a1'}]);
}

describe('OntologyFlowEditorComponent — the glyph after a Call Subflow / Foreach name', () => {
    useFlowEditorEnv(FlowEditorComponent);

    it('marks a Call Subflow with the subflow glyph, named in its tooltip, once the catalog is in', async () => {
        mockFetch({aaxis_ontology_flow_list: {body: FLOWS}});
        createEditor({flow: callFlow({subflow: '20'})});
        await settle();

        expect(glyphs()).toEqual([['call', 'fa-sitemap', KEY('step_link_title')]]);
        // Text-less: the label still reads the name (and the tile is found by it).
        expect(tile('call').querySelector('.aaxis-flow-editor__step-name')!.textContent).toBe('call');
    });

    it('opens the subflow on Cmd/Alt+click only', async () => {
        mockFetch({aaxis_ontology_flow_list: {body: FLOWS}});
        createEditor({flow: callFlow({subflow: '20'})});
        await settle();

        click(glyphOf('call'));
        await flush();
        expect(tabTitles()).toHaveLength(1);

        click(glyphOf('call'), {metaKey: true});
        await flush();
        expect(tabTitles()).toEqual(['nightly', 'enrich']);
    });

    it('marks an inner-flow target with the inner-flow glyph, and brings its box into view on Alt+click', async () => {
        createEditor({flow: callFlow({inner: 'b1'})});
        await settle();

        expect(glyphs()).toEqual([['call', 'fa-object-group', KEY('step_link_title')]]);
        click(glyphOf('call'), {altKey: true});
        expect(selectedNames()).toEqual(['box']);
    });

    it('marks a Foreach Loop too — even without an outgoing line — but not a missing target', async () => {
        mockFetch({aaxis_ontology_flow_list: {body: FLOWS}});
        createEditor({flow: flowRecord(7, 'Main', [
            st('t1', 'cron', 'nightly', 0, 0, CRON),
            st('c1', 'sub_flow', 'call', 200, 0, {subflow: '404'}),
            st('c2', 'foreach', 'each', 400, 0, {subflow: '20', array: 'rows', item: 'row'})
        ], [{from: 't1', fromPort: 0, to: 'c1'}, {from: 'c1', fromPort: 0, to: 'c2'}])});
        await settle();

        expect(glyphs().map(g => g[0])).toEqual(['each']);
    });

    it('follows a new target picked in the settings, and survives a rename', async () => {
        mockFetch({aaxis_ontology_flow_list: {body: FLOWS}});
        const editor = createEditor({flow: callFlow({subflow: '20'})});
        await settle();

        openSettings('call');
        await flush();
        $('.aaxis-flow-editor__settings input.form-control').first().val('call renamed');
        $('.aaxis-flow-editor__combo input').trigger('focus').val('').trigger('input');
        const option = $('.aaxis-flow-editor__combo-option').filter((_i: number, el: HTMLElement) => el.textContent === KEY('inner_flow_option'))[0];
        option.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, cancelable: true}));
        $('.aaxis-flow-editor__settings .btn-primary').trigger('click');

        expect(configOf(editor, 'call renamed')).toEqual({inner: 'b1'});
        expect(glyphs()).toEqual([['call renamed', 'fa-object-group', KEY('step_link_title')]]);
    });
});

describe('OntologyFlowEditorComponent — dropping a new element on a line', () => {
    useFlowEditorEnv(FlowEditorComponent);

    function twoSteps(sourceType = 'dwl_transform', fromPort = 0): any {
        return flowRecord(7, 'Main', [
            st('t1', 'cron', 'nightly', 0, 200, CRON),
            st('a1', sourceType, 'first', 0, 0, sourceType === 'choice' ? {expression: 'x'} : {code: 'x', destination: 'x'}),
            st('b1', 'logger', 'second', 400, 0, {message: 'x'})
        ], [{from: 'a1', fromPort, to: 'b1'}]);
    }

    it('splices the new element in between the two, on the next aligned spot', () => {
        const editor = createEditor({flow: twoSteps()});

        dropFromToolbox('event', 240, 41);

        expect(linksOf(editor)).toEqual(['first:0->event-1', 'event-1:0->second']);
        // One Align-gap (2 tiles) after "first"; "second" already leaves room, so it stays.
        expect(positionOf('event-1')).toEqual([160, 0]);
        expect(positionOf('second')).toEqual([400, 0]);
        expect(tile('event-1').classList.contains('is-config-invalid')).toBe(true);
    });

    it('moves everything after a line pointing right, and nothing else', () => {
        const editor = createEditor({flow: flowRecord(7, 'Main', [
            st('t1', 'cron', 'nightly', 0, 0, CRON),
            st('a1', 'choice', 'gate', 160, 0, {expression: 'x'}),
            st('b1', 'logger', 'yes', 320, 0, {message: 'x'}),
            st('c1', 'logger', 'then', 480, 0, {message: 'x'}),
            st('n1', 'logger', 'no', 160, 160, {message: 'x'}, {inSide: 'north'}),
            st('x1', 'logger', 'loose', 320, 320, {message: 'x'})
        ], [
            {from: 't1', fromPort: 0, to: 'a1'}, {from: 'a1', fromPort: 0, to: 'b1'},
            {from: 'b1', fromPort: 0, to: 'c1'}, {from: 'a1', fromPort: 1, to: 'n1'}
        ])});

        dropFromToolbox('event', 280, 41);

        expect(linksOf(editor)).toEqual(['nightly:0->gate', 'yes:0->then', 'gate:1->no', 'gate:0->event-1', 'event-1:0->yes']);
        expect(positionOf('event-1')).toEqual([320, 0]);
        expect([positionOf('yes'), positionOf('then')]).toEqual([[480, 0], [640, 0]]);
        // The red branch and an unconnected step are not after the line.
        expect([positionOf('nightly'), positionOf('gate'), positionOf('no'), positionOf('loose')])
            .toEqual([[0, 0], [160, 0], [160, 160], [320, 320]]);
        expect(placedOf(editor).find((s: any) => s.name === 'event-1')).not.toHaveProperty('outSides');
    });

    it('moves everything after a line pointing down, and the new element keeps the line straight', () => {
        const editor = createEditor({flow: flowRecord(7, 'Main', [
            st('a1', 'choice', 'gate', 0, 0, {expression: 'x'}),
            st('n1', 'logger', 'no', 0, 160, {message: 'x'}, {inSide: 'north'}),
            st('m1', 'logger', 'next', 160, 160, {message: 'x'})
        ], [{from: 'a1', fromPort: 1, to: 'n1'}, {from: 'n1', fromPort: 0, to: 'm1'}])});

        dropFromToolbox('choice', 41, 120);

        expect(linksOf(editor)).toEqual(['no:0->next', 'gate:1->choice-1', 'choice-1:0->no']);
        expect(positionOf('choice-1')).toEqual([0, 160]);
        expect([positionOf('no'), positionOf('next')]).toEqual([[0, 320], [160, 320]]);
        // In from above, on down along its green port; the red one takes the first free side.
        const added = placedOf(editor).find((s: any) => s.name === 'choice-1');
        expect([added.inSide, added.outSides]).toEqual(['north', ['south', 'east']]);
    });

    it('keeps the plain drop on a line pointing up, moving nothing', () => {
        const editor = createEditor({flow: flowRecord(7, 'Main', [
            st('a1', 'logger', 'low', 0, 240, {message: 'x'}, {outSides: ['north']}),
            st('b1', 'logger', 'high', 0, 0, {message: 'x'}, {inSide: 'south'})
        ], [{from: 'a1', fromPort: 0, to: 'b1'}])});

        dropFromToolbox('event', 41, 160);

        expect(linksOf(editor)).toEqual(['low:0->event-1', 'event-1:0->high']);
        expect(positionOf('event-1')).toEqual([0, 120]);
        expect([positionOf('low'), positionOf('high')]).toEqual([[0, 240], [0, 0]]);
    });

    it('keeps the plain drop when the steps after the line lead back to its start', () => {
        const editor = createEditor({flow: flowRecord(7, 'Main', [
            st('a1', 'logger', 'first', 0, 0, {message: 'x'}, {inSide: 'south'}),
            st('b1', 'logger', 'second', 160, 0, {message: 'x'}),
            st('c1', 'logger', 'third', 160, 240, {message: 'x'}, {outSides: ['west']})
        ], [{from: 'a1', fromPort: 0, to: 'b1'}, {from: 'b1', fromPort: 0, to: 'c1'}, {from: 'c1', fromPort: 0, to: 'a1'}])});

        dropFromToolbox('event', 120, 41);

        expect(linksOf(editor)).toEqual(['second:0->third', 'third:0->first', 'first:0->event-1', 'event-1:0->second']);
        expect(positionOf('event-1')).toEqual([80, 0]);
        expect([positionOf('second'), positionOf('third')]).toEqual([[160, 0], [160, 240]]);
    });

    it('keeps a Choice\'s branch: the new element takes the line\'s port', () => {
        const editor = createEditor({flow: flowRecord(7, 'Main', [
            st('a1', 'choice', 'gate', 0, 0, {expression: 'x'}),
            st('b1', 'logger', 'second', 400, 0, {message: 'x'})
        ], [{from: 'a1', fromPort: 0, to: 'b1'}])});

        dropFromToolbox('choice', 240, 41);

        // gate's green line now goes to the new Choice, which continues on ITS green line.
        expect(linksOf(editor)).toEqual(['gate:0->choice-1', 'choice-1:0->second']);
    });

    it('highlights the line while the new element hovers it', () => {
        createEditor({flow: twoSteps()});
        const item = document.querySelector('[data-role="toolbox"] [data-step-type="event"]') as HTMLElement;

        pointer(item, 'pointerdown', TOOLBOX_RECT.left + 10, TOOLBOX_RECT.top + 10);
        pointer(window, 'pointermove', ...client(240, 41));
        expect(document.querySelectorAll('[data-role="wire-group"].is-splice-target')).toHaveLength(1);
        pointer(window, 'pointermove', ...client(240, 140));
        expect(document.querySelectorAll('[data-role="wire-group"].is-splice-target')).toHaveLength(0);
        pointer(window, 'pointermove', ...client(240, 41));
        pointer(window, 'pointerup', ...client(240, 41));
        expect(document.querySelectorAll('[data-role="wire-group"].is-splice-target')).toHaveLength(0);
    });

    it('leaves the line alone for a drop beside it, a trigger or an inner flow', () => {
        const editor = createEditor({flow: twoSteps()});

        dropFromToolbox('logger', 240, 90);
        expect(linksOf(editor)).toEqual(['first:0->second']);

        dropFromToolbox('inner_flow', 240, 41);
        expect(linksOf(editor)).toEqual(['first:0->second']);
    });
});

describe('OntologyFlowEditorComponent — previewing a drop on a line', () => {
    useFlowEditorEnv(FlowEditorComponent);

    /** first → second → third on one row; "second" sits too close for a splice after "first". */
    function row(): any {
        return flowRecord(7, 'Main', [
            st('t1', 'cron', 'nightly', 0, 200, CRON),
            st('a1', 'logger', 'first', 0, 0, {message: 'x'}),
            st('b1', 'logger', 'second', 240, 0, {message: 'x'}),
            st('c1', 'logger', 'third', 400, 0, {message: 'x'})
        ], [{from: 'a1', fromPort: 0, to: 'b1'}, {from: 'b1', fromPort: 0, to: 'c1'}]);
    }

    /** Picks a toolbox item and drags it to the canvas point (x, y), without releasing. */
    function dragFromToolbox(type: string, x: number, y: number): void {
        const item = document.querySelector(`[data-role="toolbox"] [data-step-type="${type}"]`) as HTMLElement;
        pointer(item, 'pointerdown', TOOLBOX_RECT.left + 10, TOOLBOX_RECT.top + 10);
        pointer(window, 'pointermove', ...client(x, y));
    }

    const spot = (): [number, number] | null => {
        const el = document.querySelector('[data-role="splice-spot"]') as HTMLElement | null;
        return el ? [Number.parseFloat(el.style.left), Number.parseFloat(el.style.top)] : null;
    };
    const highlighted = (): number => document.querySelectorAll('[data-role="wire-group"].is-splice-target').length;
    const rowPositions = (): Array<[number, number]> => [positionOf('first'), positionOf('second'), positionOf('third')];
    const saveDisabled = (editor: any): boolean => root(editor).find('[data-role="save"]').prop('disabled');
    const ORIGINAL: Array<[number, number]> = [[0, 0], [240, 0], [400, 0]];
    const MADE_ROOM: Array<[number, number]> = [[0, 0], [320, 0], [480, 0]];

    function press(key: string, mods: {ctrlKey?: boolean} = {}): KeyboardEvent {
        const event = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...mods});
        document.dispatchEvent(event);
        return event;
    }

    it('moves the steps after the hovered line while the drag is over it, and back once it leaves', async () => {
        const editor = createEditor({flow: row()});
        await flush();

        dragFromToolbox('event', 200, 41);
        expect(rowPositions()).toEqual(MADE_ROOM);
        expect(spot()).toEqual([160, 0]);
        expect(highlighted()).toBe(1);
        // A preview is no edit.
        expect(saveDisabled(editor)).toBe(true);

        pointer(window, 'pointermove', ...client(190, 39));
        expect(rowPositions()).toEqual(MADE_ROOM);
        expect(highlighted()).toBe(1);

        pointer(window, 'pointermove', ...client(200, 140));
        expect(rowPositions()).toEqual(ORIGINAL);
        expect(spot()).toBeNull();
        expect(highlighted()).toBe(0);
        expect(linksOf(editor)).toEqual(['first:0->second', 'second:0->third']);

        // Back on the line: the preview shows again.
        pointer(window, 'pointermove', ...client(200, 41));
        expect(rowPositions()).toEqual(MADE_ROOM);
        pointer(window, 'pointerup', ...client(200, 41));
    });

    it('applies the previewed move on release, as ONE undo step', async () => {
        const editor = createEditor({flow: row()});
        await flush();

        dragFromToolbox('event', 200, 41);
        pointer(window, 'pointerup', ...client(200, 41));
        await flush();

        expect(rowPositions()).toEqual(MADE_ROOM);
        expect(positionOf('event-1')).toEqual([160, 0]);
        expect(spot()).toBeNull();
        expect(highlighted()).toBe(0);
        expect(linksOf(editor)).toEqual(['second:0->third', 'first:0->event-1', 'event-1:0->second']);

        expect(press('z', {ctrlKey: true}).defaultPrevented).toBe(true);
        expect(tileNames()).not.toContain('event-1');
        expect(rowPositions()).toEqual(ORIGINAL);
        expect(saveDisabled(editor)).toBe(true);
    });

    it('puts everything back when the drag is cancelled with Escape', async () => {
        const editor = createEditor({flow: row()});
        await flush();

        dragFromToolbox('event', 200, 41);
        expect(press('Escape').defaultPrevented).toBe(true);

        expect(rowPositions()).toEqual(ORIGINAL);
        expect(spot()).toBeNull();
        expect(highlighted()).toBe(0);
        expect(document.querySelector('.is-ghost')).toBeNull();
        // The release that follows adds nothing.
        pointer(window, 'pointerup', ...client(200, 41));
        await flush();
        expect(tileNames()).not.toContain('event-1');
        expect(linksOf(editor)).toEqual(['first:0->second', 'second:0->third']);
        expect(saveDisabled(editor)).toBe(true);
    });

    it('puts everything back when the browser cancels the pointer', async () => {
        createEditor({flow: row()});
        await flush();

        dragFromToolbox('event', 200, 41);
        pointer(window, 'pointercancel', ...client(200, 41));

        expect(rowPositions()).toEqual(ORIGINAL);
        expect(document.querySelector('.is-ghost')).toBeNull();
        expect(tileNames()).not.toContain('event-1');
    });

    it('shows nothing over the toolbox, and a release outside the canvas adds nothing', async () => {
        const editor = createEditor({flow: row()});
        await flush();

        dragFromToolbox('event', 200, 41);
        pointer(window, 'pointermove', TOOLBOX_RECT.left + 20, TOOLBOX_RECT.top + 20);
        expect(rowPositions()).toEqual(ORIGINAL);
        expect(highlighted()).toBe(0);

        pointer(window, 'pointermove', ...client(200, 41));
        expect(rowPositions()).toEqual(MADE_ROOM);
        pointer(window, 'pointerup', 20, 700);
        await flush();

        expect(rowPositions()).toEqual(ORIGINAL);
        expect(tileNames()).not.toContain('event-1');
        expect(saveDisabled(editor)).toBe(true);
    });

    it('keeps the preview while the pointer stays on the line as it was drawn before the move', async () => {
        // first's line bends down to "second": once "second" moves right, its vertical run moves
        // with it — hovering the old run must neither drop the preview nor flicker it.
        const editor: any = createEditor({flow: flowRecord(7, 'Main', [
            st('a1', 'logger', 'first', 0, 0, {message: 'x'}),
            st('b1', 'logger', 'second', 240, 160, {message: 'x'})
        ], [{from: 'a1', fromPort: 0, to: 'b1'}])});
        await flush();
        const run = editor.linkRoutes[0].points.slice(1, 3);
        expect(run).toEqual([{x: 100, y: 40}, {x: 100, y: 200}]);

        dragFromToolbox('event', 101, 120);
        expect(positionOf('second')).toEqual([320, 160]);
        // The redrawn line no longer passes there …
        expect(editor.linkAt(101, 121)).toBeNull();
        // … but the preview holds, and the release splices into it.
        pointer(window, 'pointermove', ...client(101, 121));
        expect(positionOf('second')).toEqual([320, 160]);
        expect(highlighted()).toBe(1);
        pointer(window, 'pointerup', ...client(101, 121));

        expect(linksOf(editor)).toEqual(['first:0->event-1', 'event-1:0->second']);
        expect([positionOf('event-1'), positionOf('second')]).toEqual([[160, 0], [320, 160]]);
    });

    it('only highlights a line pointing up: nothing moves before the drop', async () => {
        createEditor({flow: flowRecord(7, 'Main', [
            st('a1', 'logger', 'low', 0, 240, {message: 'x'}, {outSides: ['north']}),
            st('b1', 'logger', 'high', 0, 0, {message: 'x'}, {inSide: 'south'})
        ], [{from: 'a1', fromPort: 0, to: 'b1'}])});
        await flush();

        dragFromToolbox('event', 41, 160);

        expect(highlighted()).toBe(1);
        expect(spot()).toBeNull();
        expect([positionOf('low'), positionOf('high')]).toEqual([[0, 240], [0, 0]]);
        pointer(window, 'pointerup', ...client(41, 160));
    });
});
