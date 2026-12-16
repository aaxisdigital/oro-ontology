import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import messenger from 'oroui/js/messenger';
import {ENTITIES, LIST_URL, mountDataView, record, SYSTEMS} from '../../helpers/data-view';
import {FakeDialog, FakeRecordForm, FIRST_PAGE_QUERY, flush, jsonResponse, resetFakes, stubFetch} from '../../helpers/page-mocks';

vi.mock('aaxiscommon/js/app/widgets/data-grid', async () => (await import('../../helpers/page-mocks')).dataGridModule());
vi.mock('aaxiscommon/js/app/widgets/dialog', async () => (await import('../../helpers/page-mocks')).dialogModule());
vi.mock('oroform/js/app/views/select2-view', async () => (await import('../../helpers/page-mocks')).select2Module());

describe('OntologyDataViewComponent — grid, loading and version lookup', () => {
    beforeEach(() => {
        resetFakes();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        window.history.replaceState({}, '', '/');
    });

    describe('grid', () => {
        it('mounts a grid on the list slot with the data columns and a dedicated preferences key', () => {
            const {grid, $el} = mountDataView();

            expect(grid.mount).toHaveBeenCalledWith($el.find('[data-role="list"]'));
            expect(grid.options.columns.map((c: any) => c.key)).toEqual(
                ['system', 'entity', 'uniqueId', 'uuid', 'version', 'updatedAt']
            );
            expect(grid.options.gridKey).toBe('ontology-data-view');
            expect(grid.options.preferencesUrl).toBe('/aaxis_common_grid_preference_get?gridKey=ontology-data-view');
            expect(grid.options.emptyText).toBe('aaxis.ontology.data_view.empty');
        });

        it('hides uuid and version by default', () => {
            const {grid} = mountDataView();

            expect(grid.column('uuid').hidden).toBe(true);
            expect(grid.column('version').hidden).toBe(true);
            expect(grid.column('system').hidden).toBeUndefined();
        });

        it('offers Update only to users who may create, always Versions', () => {
            expect(mountDataView({canCreate: true}).grid.options.actions.map((a: any) => a.key)).toEqual(['update', 'versions']);

            resetFakes();
            expect(mountDataView({canCreate: false}).grid.options.actions.map((a: any) => a.key)).toEqual(['versions']);
        });

        it('formats the updated-at stamp', () => {
            const {grid} = mountDataView();

            expect(grid.column('updatedAt').render(record())).toBe(new Date('2026-05-12T10:00:00Z').toLocaleString());
            expect(grid.column('updatedAt').render(record({updatedAt: null}))).toBe('');
        });

        it('has no payload column (the Versions action shows payloads with its own tools)', () => {
            const {grid} = mountDataView();

            expect(grid.options.columns.some((c: any) => c.key === 'payload')).toBe(false);
        });
    });

    describe('loading (one page at a time — DataGrid remote mode)', () => {
        const listCalls = (fetchSpy: any): string[] => fetchSpy.mock.calls.map((c: any[]) => c[0]).filter((u: string) => u.startsWith(LIST_URL));
        const sentQuery = (url: string): any => JSON.parse(new URL(url, 'http://x').searchParams.get('q') || 'null');

        it('hands the grid a page source; mounting asks for the first page with the query as ?q= JSON', async () => {
            const {grid, component, $el, fetchSpy} = mountDataView();

            expect(typeof grid.options.source).toBe('function');
            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(true);
            const page = await grid.lastPage;

            expect(listCalls(fetchSpy)).toHaveLength(1);
            expect(sentQuery(listCalls(fetchSpy)[0])).toEqual(FIRST_PAGE_QUERY);
            expect(fetchSpy.mock.calls[0][1]).toEqual({credentials: 'same-origin'});
            expect(page).toEqual({rows: [record()], total: 1, page: 1});
            expect(grid.setRows).not.toHaveBeenCalled();
            expect(component.systems).toEqual(SYSTEMS);
            expect(component.entities).toEqual(ENTITIES);
            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(false);
        });

        it('sends whatever the grid asks — sort, filters, page — and passes the served page back', async () => {
            const {grid, fetchSpy} = mountDataView({}, {
                [LIST_URL]: jsonResponse({records: [record({id: 9})], total: 61, page: 3, systems: SYSTEMS, entities: ENTITIES})
            });
            await grid.lastPage;
            const query = {page: 4, pageSize: 25, sort: {key: 'uniqueId', dir: 'desc'}, filters: [{key: 'entity', operator: 'equals', value: 'Order'}]};

            const page = await grid.options.source(query);

            expect(sentQuery(listCalls(fetchSpy)[1])).toEqual(query);
            expect(page).toEqual({rows: [record({id: 9})], total: 61, page: 3});
        });

        it('tolerates an answer with no lists or counts', async () => {
            const {grid, component} = mountDataView({}, {[LIST_URL]: jsonResponse({})});

            expect(await grid.lastPage).toEqual({rows: [], total: 0, page: undefined});
            expect(component.systems).toEqual([]);
            expect(component.entities).toEqual([]);
        });

        it.each([
            ['a network failure', () => Promise.reject(new Error('down'))],
            ['an HTTP error', () => jsonResponse({error: 'nope'}, false)]
        ])('flashes and rejects on %s, so the grid keeps its rows', async (_label, answer) => {
            const {grid, $el} = mountDataView({}, {[LIST_URL]: answer});
            await flush();

            await expect(grid.options.source(FIRST_PAGE_QUERY)).rejects.toThrow();
            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('error', 'aaxis.ontology.data_view.load_error');
            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(false);
        });

        it('keeps Refresh spinning until the LAST of overlapping requests settles', async () => {
            let release: (v: any) => void = () => undefined;
            const {grid, $el} = mountDataView();
            await grid.lastPage;
            stubFetch({[LIST_URL]: new Promise(resolve => {
                release = resolve;
            })});

            const first = grid.options.source(FIRST_PAGE_QUERY);
            const second = grid.options.source(FIRST_PAGE_QUERY);
            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(true);
            release(jsonResponse({records: [], total: 0}));
            await Promise.all([first, second]);

            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(false);
        });

        it('wires the toolbar: refresh asks the grid again, columns opens the settings', async () => {
            const {grid, $el, fetchSpy} = mountDataView();
            await grid.lastPage;

            $el.find('[data-role="refresh"]').trigger('click');
            $el.find('[data-role="columns-settings"]').trigger('click');
            await grid.lastPage;

            expect(grid.reload).toHaveBeenCalledTimes(1);
            expect(listCalls(fetchSpy)).toHaveLength(2);
            expect(grid.toggleColumnSettings).toHaveBeenCalledTimes(1);
        });
    });

    describe('?entity= deep link', () => {
        it('filters the grid on the entity name BEFORE it mounts, so the first page is already filtered', async () => {
            window.history.replaceState({}, '', '/?entity=%20Order%20');
            const {grid, $el} = mountDataView();
            await grid.lastPage;

            expect(grid.setFilter).toHaveBeenCalledWith('entity', {operator: 'equals', value: 'Order'});
            expect(grid.setFilter.mock.invocationCallOrder[0]).toBeLessThan(grid.mount.mock.invocationCallOrder[0]);
            expect(grid.options.urlState).toBe(true);
            expect(window.location.search).toBe('');

            $el.find('[data-role="refresh"]').trigger('click');
            await grid.lastPage;
            expect(grid.setFilter).toHaveBeenCalledTimes(1);
        });

        it.each(['/', '/?entity=', '/?entity=%20'])('does not filter for %s', async url => {
            window.history.replaceState({}, '', url);
            const {grid} = mountDataView();
            await flush();

            expect(grid.setFilter).not.toHaveBeenCalled();
        });
    });

    describe('row actions', () => {
        it('opens the Add Data dialog on the Add button', async () => {
            const {$el} = mountDataView();
            await flush();
            const event = new MouseEvent('click', {cancelable: true, bubbles: true});

            $el.find('[data-role="add"]')[0].dispatchEvent(event);

            expect(event.defaultPrevented).toBe(true);
            expect(FakeDialog.instances).toHaveLength(1);
            expect(FakeDialog.instances[0].options.title).toBe('aaxis.ontology.data_view.add_title');
        });

        it('opens the Update dialog for the row on the update action', async () => {
            const {grid} = mountDataView();
            await flush();

            grid.options.onAction('update', record());

            expect(FakeDialog.instances[0].options.title).toBe('aaxis.ontology.data_view.update_title');
        });

        it('ignores an unknown action', async () => {
            const {grid} = mountDataView();
            await flush();

            grid.options.onAction('bogus', record());

            expect(FakeDialog.instances).toHaveLength(0);
            expect(FakeRecordForm.instances).toHaveLength(0);
        });
    });

    describe('versions lookup', () => {
        const VERSIONS_URL = '/aaxis_ontology_data_versions';

        async function open(row: any, routes: Record<string, any> = {}) {
            const ctx = mountDataView({}, routes);
            await flush();
            ctx.grid.options.onAction('versions', row);

            return {...ctx, dialog: FakeDialog.instances[0]};
        }

        it('opens a 720px dialog titled and subtitled after the record, with a loading note', async () => {
            const {dialog} = await open(record(), {[VERSIONS_URL]: new Promise(() => undefined)});

            expect(dialog.options).toMatchObject({
                title: 'aaxis.ontology.data_view.versions_title', subtitle: 'Order — A-1', width: '720px'
            });
            expect(dialog.$content.find('.text-muted').text()).toBe('aaxis.ontology.data_view.versions_loading');
        });

        it.each([
            [{entity: 'Order', uniqueId: null}, 'Order'],
            [{entity: null, uniqueId: 'A-1'}, 'A-1'],
            [{entity: null, uniqueId: ''}, undefined]
        ])('builds the subtitle from %j as %s', async (overrides, subtitle) => {
            const {dialog} = await open(record(overrides), {[VERSIONS_URL]: new Promise(() => undefined)});

            expect(dialog.options.subtitle).toBe(subtitle);
        });

        it('requests the versions of a DB row by its numeric id', async () => {
            const {fetchSpy} = await open(record({id: 77}), {[VERSIONS_URL]: new Promise(() => undefined)});

            expect(fetchSpy).toHaveBeenCalledWith('/aaxis_ontology_data_versions?id=77', {credentials: 'same-origin'});
        });

        it('addresses a bucket row by entity id and unique id, url-encoded', async () => {
            const {fetchSpy} = await open(
                record({bucket: true, entityId: 10, uniqueId: 'A/1 x'}),
                {'/aaxis_ontology_data_versions_by_key': new Promise(() => undefined)}
            );

            expect(fetchSpy).toHaveBeenCalledWith(
                '/aaxis_ontology_data_versions_by_key?entityId=10&uniqueId=A%2F1%20x', {credentials: 'same-origin'}
            );
        });

        it('sends empty key parts for a bucket row missing them', async () => {
            const {fetchSpy} = await open(
                record({bucket: true, entityId: null, uniqueId: null}),
                {'/aaxis_ontology_data_versions_by_key': new Promise(() => undefined)}
            );

            expect(fetchSpy).toHaveBeenCalledWith(
                '/aaxis_ontology_data_versions_by_key?entityId=&uniqueId=', {credentials: 'same-origin'}
            );
        });

        it('replaces the loading note with the version viewer once loaded', async () => {
            const {dialog} = await open(record(), {
                [VERSIONS_URL]: jsonResponse({versions: [
                    {version: 2, uuid: 'u2', updatedAt: null, current: true, payload: {a: 2}},
                    {version: 1, uuid: 'u1', updatedAt: null, current: false, payload: {a: 1}}
                ]})
            });
            await flush();

            expect(dialog.$content.find('.text-muted')).toHaveLength(0);
            expect(dialog.$content.hasClass('aaxis-json-dialog')).toBe(true);
            expect(dialog.$content.find('.aaxis-json-view')).toHaveLength(1);
        });

        it('says the record has no versions when the list is empty or absent', async () => {
            const {dialog} = await open(record(), {[VERSIONS_URL]: jsonResponse({versions: []})});
            await flush();
            expect(dialog.$content.find('.text-muted').text()).toBe('aaxis.ontology.data_view.empty');
            expect(dialog.$content.hasClass('aaxis-json-dialog')).toBe(false);
        });

        it('treats a missing versions key like an empty list', async () => {
            const {dialog} = await open(record(), {[VERSIONS_URL]: jsonResponse({})});
            await flush();

            expect(dialog.$content.find('.text-muted').text()).toBe('aaxis.ontology.data_view.empty');
        });

        it('turns the loading note into an error when the request fails', async () => {
            const {dialog} = await open(record(), {[VERSIONS_URL]: Promise.reject(new Error('x'))});
            await flush();

            expect(dialog.$content.find('.text-muted').text()).toBe('aaxis.ontology.data_view.versions_load_error');
        });
    });

    describe('dispose', () => {
        it('unbinds the page and disposes the grid; a second dispose is a no-op', async () => {
            const {component, grid, $el} = mountDataView();
            await flush();

            component.dispose();
            component.dispose();
            $el.find('[data-role="add"]').trigger('click');

            expect(component.disposed).toBe(true);
            expect(grid.dispose).toHaveBeenCalledTimes(1);
            expect(FakeDialog.instances).toHaveLength(0);
        });
    });
});
