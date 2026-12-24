import $ from 'jquery';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import messenger from 'oroui/js/messenger';
import ExportRecordsDialog, {dispositionFileName, formatBytes, type ExportEntity} from '../../../../Resources/js-src/app/widgets/export-records';
import {FakeDialog, flush, jsonResponse, resetFakes, stubFetch} from '../../helpers/page-mocks';

vi.mock('aaxiscommon/js/app/widgets/dialog', async () => (await import('../../helpers/page-mocks')).dialogModule());

const COUNT = '/aaxis_ontology_entity_export_count';
const EXPORT = '/aaxis_ontology_entity_export';
const T = (key: string): string => `aaxis.ontology.export.${key}`;

const ENTITIES: ExportEntity[] = [
    {id: 1, name: 'orders', displayName: 'Orders', systemId: 10, systemName: 'SAP', uniqueAttribute: 'uniqueid', readerAttributes: ['uniqueid', 'total', 'status'], canFilterModified: true},
    {id: 2, name: 'invoices', systemId: 10, systemName: 'SAP', uniqueAttribute: 'id', readerAttributes: ['number'], canFilterModified: true},
    {id: 3, name: 'Oro\\Product', displayName: 'Product', systemId: 20, systemName: 'OroCommerce', uniqueAttribute: 'id', readerAttributes: ['id', 'sku'], canFilterModified: false},
    {id: 4, name: 'bare', systemId: 10, systemName: 'SAP', uniqueAttribute: 'id', canFilterModified: true}
];
const SYSTEMS = [{value: '10', label: 'SAP'}, {value: '20', label: 'OroCommerce'}];

/** A streamed answer: the body read chunk by chunk. */
function streamed(chunks: string[], headers: Record<string, string> = {}): any {
    const encoder = new TextEncoder();
    const queue = chunks.map(chunk => encoder.encode(chunk));
    return {
        ok: true,
        headers: {get: (name: string) => headers[name] ?? null},
        body: {getReader: () => ({read: () => Promise.resolve(queue.length ? {done: false, value: queue.shift()} : {done: true, value: undefined})})}
    };
}

describe('ExportRecordsDialog', () => {
    beforeEach(() => {
        resetFakes();
        vi.mocked(messenger.notificationFlashMessage).mockClear();
        vi.spyOn(document, 'cookie', 'get').mockReturnValue('_csrf=tok');
    });

    afterEach(() => {
        $('.fake-dialog-body').remove();
        delete (window as any).showSaveFilePicker;
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function open(routes: Record<string, any> = {[COUNT]: jsonResponse({success: true, total: 12})}) {
        const fetchSpy = stubFetch(routes);
        new ExportRecordsDialog({entities: ENTITIES, systems: SYSTEMS}).open();
        const dialog = FakeDialog.instances.at(-1)!;

        return {dialog, fetchSpy, q: (role: string) => dialog.$content.find(`[data-role="export-${role}"]`)};
    }

    const optionTexts = (q: (r: string) => any): string[] => q('entity-option').map((_i: number, el: HTMLElement) => $(el).children().first().text()).get();
    const choose = (q: (r: string) => any, label: string): void => {
        q('entity-option').filter((_i: number, el: HTMLElement) => $(el).children().first().text() === label).trigger('pointerdown');
    };

    it('opens with System and an entity type-ahead on one row, nothing exportable yet', () => {
        const {dialog, q} = open();

        expect(dialog.options).toMatchObject({title: T('title'), width: '640px'});
        expect(q('system').closest('.aaxis-export__row').find('[data-role="export-entity-filter"]')).toHaveLength(1);
        expect(q('system').find('option').map((_i: number, el: HTMLElement) => $(el).text()).get()).toEqual([T('system_all'), 'SAP', 'OroCommerce']);
        // The system has the focus; the entity list opens only when its box gets it.
        expect(document.activeElement).toBe(q('system')[0]);
        expect(q('entity-list').prop('hidden')).toBe(true);
        q('entity-filter').trigger('focus');
        expect(q('entity-list').prop('hidden')).toBe(false);
        expect(q('attributes-section').prop('hidden')).toBe(true);
        // The filter has a row of its own; the format follows on the next.
        expect(q('mode').closest('.aaxis-export__row').find('[data-role="export-format"]')).toHaveLength(0);
        expect(q('mode').closest('.aaxis-export__row').next().find('[data-role="export-format"]')).toHaveLength(3);
        expect(q('total').text()).toBe(T('choose_entity'));
        expect(q('confirm').prop('disabled')).toBe(true);
        expect(optionTexts(q)).toEqual(['bare', 'invoices', 'Orders', 'Product']);
    });

    it('filters the entities by system and by what is typed, and Enter takes the first match', async () => {
        const {q} = open();

        q('system').val('10').trigger('change');
        expect(optionTexts(q)).toEqual(['bare', 'invoices', 'Orders']);
        expect(q('entity-option').first().find('.aaxis-export__option-system')).toHaveLength(0);
        q('entity-filter').val('ord').trigger('input');
        expect(optionTexts(q)).toEqual(['Orders']);
        q('entity-filter').val('zzz').trigger('input');
        expect(q('entity-list').find('.is-empty').text()).toBe(T('entity_none'));

        q('entity-filter').val('inv').trigger('input');
        q('entity-filter').trigger($.Event('keydown', {key: 'Enter'}));
        await flush();
        expect(q('entity-filter').val()).toBe('invoices');
        expect(q('entity-list').prop('hidden')).toBe(true);
    });

    it('a picked entity lists its attributes, all chosen, the unique id locked first — and counts', async () => {
        const {q, fetchSpy} = open();

        choose(q, 'Orders');
        await flush();

        expect(q('entity-filter').val()).toBe('Orders');
        const $boxes = q('attribute');
        expect($boxes.map((_i: number, el: HTMLInputElement) => [[el.value, el.checked, el.disabled]]).get())
            .toEqual([['uniqueid', true, true], ['total', true, false], ['status', true, false]]);
        expect(q('attributes').find('.aaxis-export__unique')).toHaveLength(1);
        expect(q('chosen').text()).toBe(T('chosen').replace('{{ count }}', '2'));
        expect(fetchSpy.mock.calls[0][0]).toBe(COUNT + '?id=1');
        expect(q('total').text()).toBe(T('total').replace('{{ count }}', '12'));
        expect(q('confirm').prop('disabled')).toBe(false);
    });

    it('needs one attribute besides the unique id: none disables Export, all brings them back', async () => {
        const {q} = open();
        choose(q, 'Orders');
        await flush();

        q('none').trigger('click');
        expect(q('attribute').filter(':checked').map((_i: number, el: HTMLInputElement) => el.value).get()).toEqual(['uniqueid']);
        expect(q('confirm').prop('disabled')).toBe(true);
        expect(q('confirm').attr('title')).toBe(T('attributes_required'));

        q('attribute').filter('[value="status"]').prop('checked', true).trigger('change');
        expect(q('confirm').prop('disabled')).toBe(false);
        q('attribute').filter('[value="status"]').prop('checked', false).trigger('change');
        q('all').trigger('click');
        expect(q('attribute').filter(':checked')).toHaveLength(3);
    });

    it('an entity whose only attribute is the unique id, or that has none listed, says so', async () => {
        const {q} = open();
        choose(q, 'bare');
        await flush();
        expect(q('attributes').find('.aaxis-export__empty').text()).toBe(T('attributes_none'));

        q('entity-filter').trigger('focus');
        choose(q, 'invoices');
        await flush();
        expect(q('attribute').map((_i: number, el: HTMLInputElement) => el.value).get()).toEqual(['id', 'number']);
    });

    it('counts with the filter: max rows, or changed after a local date-time sent in UTC', async () => {
        vi.useFakeTimers();
        const {q, fetchSpy} = open();
        choose(q, 'Orders');
        await vi.advanceTimersByTimeAsync(0);

        q('mode').val('rows').trigger('change');
        expect(q('rows').prop('hidden')).toBe(false);
        expect(q('total').text()).toBe(T('filter_rows_invalid'));
        expect(q('total').hasClass('is-error')).toBe(true);
        q('rows').val('50').trigger('input');
        expect(q('total').text()).toBe(T('counting'));
        await vi.advanceTimersByTimeAsync(400);
        expect(fetchSpy.mock.calls.at(-1)![0]).toBe(COUNT + '?id=1&limit=50');

        q('mode').val('since').trigger('change');
        expect([q('rows').prop('hidden'), q('since-box').prop('hidden')]).toEqual([true, false]);
        expect(q('total').text()).toBe(T('filter_since_invalid'));
        const calls = fetchSpy.mock.calls.length;
        q('since').val('2026-12-10T10:15').trigger('input');
        await vi.advanceTimersByTimeAsync(400);
        // Picked, not chosen yet: OK / Cancel show, nothing is counted, Export waits.
        expect(fetchSpy.mock.calls.length).toBe(calls);
        expect([q('since-ok').prop('hidden'), q('since-cancel').prop('hidden')]).toEqual([false, false]);
        expect(q('confirm').prop('disabled')).toBe(true);
        expect(q('confirm').attr('title')).toBe(T('since_pending'));

        q('since-ok').trigger('click');
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchSpy.mock.calls.at(-1)![0]).toBe(COUNT + '?id=1&since=' + encodeURIComponent(new Date('2026-12-10T10:15').toISOString()));
        expect(q('since-ok').prop('hidden')).toBe(true);
        expect(q('confirm').prop('disabled')).toBe(false);
    });

    it('Cancel (or Escape) puts the confirmed date back; Enter confirms', async () => {
        vi.useFakeTimers();
        const {q, fetchSpy} = open();
        choose(q, 'Orders');
        await vi.advanceTimersByTimeAsync(0);
        q('mode').val('since').trigger('change');
        q('since').val('2026-12-10T10:15').trigger('input');
        q('since').trigger($.Event('keydown', {key: 'Enter'}));
        await vi.advanceTimersByTimeAsync(0);
        const counted = fetchSpy.mock.calls.length;

        q('since').val('2026-01-01T00:00').trigger('input');
        q('since-cancel').trigger('click');
        expect(q('since').val()).toBe('2026-12-10T10:15');
        expect(q('since-cancel').prop('hidden')).toBe(true);

        q('since').val('2025-05-05T05:05').trigger('change');
        const escape = $.Event('keydown', {key: 'Escape'});
        q('since').trigger(escape);
        expect(q('since').val()).toBe('2026-12-10T10:15');
        expect(escape.isPropagationStopped()).toBe(true);
        expect(fetchSpy.mock.calls.length).toBe(counted);
    });

    it('offers no date filter for an entity that keeps no modification time', async () => {
        const {q} = open();
        choose(q, 'Orders');
        await flush();
        q('mode').val('since').trigger('change');

        q('entity-filter').trigger('focus');
        choose(q, 'Product');
        await flush();

        const $since = q('mode').find('option[value="since"]');
        expect($since.prop('disabled')).toBe(true);
        expect($since.attr('title')).toBe(T('filter_since_unavailable'));
        expect(q('mode').val()).toBe('all');
    });

    it('shows the server\'s reason when it refuses to count, and a plain error when it cannot', async () => {
        const {q} = open({[COUNT]: jsonResponse({success: false, message: 'Nope.'}, false)});
        choose(q, 'Orders');
        await flush();
        expect(q('total').text()).toBe('Nope.');
        expect(q('confirm').prop('disabled')).toBe(true);

        FakeDialog.instances.length = 0;
        const failing = open({[COUNT]: () => Promise.reject(new Error('down'))});
        choose(failing.q, 'Orders');
        await flush();
        expect(failing.q('total').text()).toBe(T('count_error'));
    });

    it('clears the entity when another system is picked, and keeps it for its own', async () => {
        const {q} = open();
        choose(q, 'Orders');
        await flush();

        q('system').val('10').trigger('change');
        expect(q('entity-filter').val()).toBe('Orders');
        q('system').val('20').trigger('change');
        expect(q('entity-filter').val()).toBe('');
        expect(q('attributes-section').prop('hidden')).toBe(true);
    });

    it('exports: POSTs the choice with the CSRF header and downloads the streamed file', async () => {
        vi.useFakeTimers();
        const created: Blob[] = [];
        vi.stubGlobal('URL', {...URL, createObjectURL: (blob: Blob) => {
            created.push(blob);
            return 'blob:x';
        }, revokeObjectURL: vi.fn()});
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        const {q, dialog, fetchSpy} = open({
            [COUNT]: jsonResponse({success: true, total: 2}),
            [EXPORT]: streamed(['id,total\n', 'A,1\n'], {'Content-Disposition': 'attachment; filename=orders_20261223-100000.csv', 'Content-Type': 'text/csv'})
        });
        choose(q, 'Orders');
        await flush();
        q('attribute').filter('[value="status"]').prop('checked', false).trigger('change');
        dialog.$content.find('[data-role="export-format"][value="csv"]').prop('checked', true).trigger('change');
        q('mode').val('rows').trigger('change');
        q('rows').val('5').trigger('input');
        await vi.advanceTimersByTimeAsync(400); // the typed value is counted after a moment

        q('confirm').trigger('click');
        await vi.advanceTimersByTimeAsync(0);

        const [url, init] = fetchSpy.mock.calls.find((c: any[]) => c[0].startsWith(EXPORT + '?'))!;
        expect(url).toBe(EXPORT + '?id=1');
        expect(init.method).toBe('POST');
        expect(init.headers['X-CSRF-Header']).toBe('tok');
        expect(JSON.parse(init.body)).toEqual({format: 'csv', attributes: ['total'], limit: 5});
        vi.useRealTimers(); // jsdom's FileReader reports through a timer
        const text = await new Promise(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.readAsText(created[0]);
        });
        expect(text).toBe('id,total\nA,1\n');
        expect(click).toHaveBeenCalled();
        expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('success', T('exported').replace('{{ file }}', 'orders_20261223-100000.csv'));
        expect(dialog.close).toHaveBeenCalled();
    });

    it('writes straight into the file the save dialog gives, where the browser offers one', async () => {
        const written: string[] = [];
        const writable = {write: vi.fn((chunk: Uint8Array) => {
            written.push(new TextDecoder().decode(chunk));
            return Promise.resolve();
        }), close: vi.fn(() => Promise.resolve()), abort: vi.fn(() => Promise.resolve())};
        const picker = vi.fn(() => Promise.resolve({createWritable: () => Promise.resolve(writable)}));
        (window as any).showSaveFilePicker = picker;
        const {q, dialog} = open({[COUNT]: jsonResponse({success: true, total: 1}), [EXPORT]: streamed(['[', ']'])});
        choose(q, 'Product');
        await flush();
        dialog.$content.find('[data-role="export-format"][value="xlsx"]').prop('checked', true).trigger('change');

        q('confirm').trigger('click');
        await flush();

        expect((picker.mock.calls[0] as any)[0].suggestedName).toMatch(/^Product_\d{8}-\d{6}\.xlsx$/);
        expect(written).toEqual(['[', ']']);
        expect(writable.close).toHaveBeenCalled();
        expect(dialog.close).toHaveBeenCalled();
    });

    it('does nothing when the save dialog is cancelled', async () => {
        (window as any).showSaveFilePicker = () => Promise.reject(Object.assign(new Error('cancelled'), {name: 'AbortError'}));
        const {q, fetchSpy, dialog} = open();
        choose(q, 'Orders');
        await flush();

        q('confirm').trigger('click');
        await flush();

        expect(fetchSpy.mock.calls.some((c: any[]) => c[0].startsWith(EXPORT + '?'))).toBe(false);
        expect(dialog.close).not.toHaveBeenCalled();
    });

    it('shows the server\'s refusal in the dialog and gives the controls back', async () => {
        const {q, dialog} = open({
            [COUNT]: jsonResponse({success: true, total: 3}),
            [EXPORT]: jsonResponse({success: false, message: 'Choose at least one attribute besides the unique id.'}, false)
        });
        choose(q, 'Orders');
        await flush();

        q('confirm').trigger('click');
        await flush();

        expect(q('error').text()).toBe('Choose at least one attribute besides the unique id.');
        expect(q('error').prop('hidden')).toBe(false);
        expect(q('confirm').prop('disabled')).toBe(false);
        expect(q('attribute').first().prop('disabled')).toBe(true);
        expect(dialog.close).not.toHaveBeenCalled();
    });
});

describe('export helpers', () => {
    it('formats byte counts', () => {
        expect([formatBytes(512), formatBytes(2048), formatBytes(5 * 1024 * 1024), formatBytes(30 * 1024 ** 3)]).toEqual(['512 B', '2.0 KB', '5.0 MB', '30 GB']);
    });

    it('reads the file name of a Content-Disposition', () => {
        expect(dispositionFileName('attachment; filename=a_1.csv')).toBe('a_1.csv');
        expect(dispositionFileName('attachment; filename="b c.json"; filename*=utf-8\'\'b%20c.json')).toBe('b c.json');
        expect(dispositionFileName(null)).toBeNull();
    });
});
