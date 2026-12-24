import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import messenger from 'oroui/js/messenger';
import EntityComponent from '../../../../Resources/js-src/app/components/entity-component';
import {
    FakeDialog, FakeGrid, FakeRecordForm, flush, jsonResponse, navigateTo, pageElement, resetFakes, stubFetch
} from '../../helpers/page-mocks';

vi.mock('aaxiscommon/js/app/widgets/data-grid', async () => (await import('../../helpers/page-mocks')).dataGridModule());
vi.mock('aaxiscommon/js/app/widgets/dialog', async () => (await import('../../helpers/page-mocks')).dialogModule());
vi.mock('aaxiscommon/js/app/widgets/record-form-modal', async () => (await import('../../helpers/page-mocks')).recordFormModule());

const playgrounds: Array<{options: any; open: ReturnType<typeof vi.fn>}> = [];
vi.mock('../../../../Resources/js-src/app/widgets/dwl-playground', () => ({
    default: class {
        open = vi.fn();

        constructor(public options: any) {
            playgrounds.push(this);
        }
    }
}));

const exporters: Array<{options: any; open: ReturnType<typeof vi.fn>}> = [];
vi.mock('../../../../Resources/js-src/app/widgets/export-records', () => ({
    default: class {
        open = vi.fn();

        constructor(public options: any) {
            exporters.push(this);
        }
    }
}));

const erasers: Array<{options: any; open: ReturnType<typeof vi.fn>}> = [];
vi.mock('../../../../Resources/js-src/app/widgets/erase-records', () => ({
    default: class {
        open = vi.fn();

        constructor(public options: any) {
            erasers.push(this);
        }
    }
}));

const LIST_URL = '/aaxis_ontology_entity_list';
const ORO_ENTITIES_URL = '/aaxis_ontology_entity_oro_entities';
const ORO_FIELDS_URL = '/aaxis_ontology_entity_oro_fields';

const SYSTEMS = [
    {id: 1, name: 'ERP', external: true},
    {id: 2, name: 'OroCommerce', external: false}
];
const DATATYPES = [{value: 'text', label: 'Text'}, {value: 'number', label: 'Number'}];

function entity(overrides: Record<string, unknown> = {}): any {
    return {
        id: 10, name: 'Order', displayName: 'Orders', uniqueAttribute: 'id', enabled: true, storageMode: 'default',
        systemId: 1, systemName: 'ERP', attributeCount: 2,
        attributes: [{name: 'id', datatype: 'number', required: true}, {name: 'total', datatype: 'number', required: false}],
        recordCount: 7, flowCount: 0, ...overrides
    };
}

describe('OntologyEntityComponent', () => {
    let $el: any;

    beforeEach(() => {
        resetFakes();
        playgrounds.length = 0;
        erasers.length = 0;
        exporters.length = 0;
        vi.spyOn(document, 'cookie', 'get').mockReturnValue('_csrf=tok');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        window.history.replaceState({}, '', '/');
    });

    function mount(options: Record<string, unknown> = {}, routes: Record<string, any> = {}, entities = [entity()]) {
        $el = pageElement();
        const fetchSpy = stubFetch({
            [LIST_URL]: jsonResponse({entities, systems: SYSTEMS, datatypes: DATATYPES}),
            ...routes
        });
        const component: any = new (EntityComponent as any)({
            _sourceElement: $el, canCreate: true, canUpdate: true, canDelete: true, ...options
        });

        return {component, fetchSpy, grid: FakeGrid.instances[0]};
    }

    /** Mounts, waits for the initial load, and opens the edit/create form; returns the modal. */
    async function openForm(row: any | null, routes: Record<string, any> = {}, options: Record<string, unknown> = {}) {
        const ctx = mount(options, routes);
        await flush();
        if (row === null) {
            $el.find('[data-role="add"]').trigger('click');
        } else {
            ctx.grid.options.onAction('edit', row);
        }
        await flush();

        return {...ctx, modal: FakeRecordForm.instances[0]};
    }

    describe('grid', () => {
        it('builds the entity grid columns with the expected keys and preferences', () => {
            const {grid} = mount();

            expect(grid.options.columns.map((c: any) => c.key)).toEqual([
                'name', 'systemName', 'uniqueAttribute', 'attributeCount', 'recordCount', 'flowCount', 'enabled'
            ]);
            expect(grid.options.gridKey).toBe('ontology-entity');
            expect(grid.options.preferencesUrl).toBe('/aaxis_common_grid_preference_get?gridKey=ontology-entity');
            expect(grid.mount).toHaveBeenCalledWith($el.find('[data-role="list"]'));
        });

        it('shows the display name when there is one, else the raw name', () => {
            const {grid} = mount();

            expect(grid.column('name').render(entity())).toBe('Orders');
            expect(grid.column('name').render(entity({displayName: ''}))).toBe('Order');
        });

        it('renders the attribute count cell, 0 when absent', () => {
            const {grid} = mount();

            expect(grid.column('attributeCount').render(entity()).text()).toBe('2');
            expect(grid.column('attributeCount').render(entity({attributeCount: undefined})).text()).toBe('0');
            expect(grid.column('attributeCount').render(entity()).hasClass('aaxis-attr-cell')).toBe(true);
        });

        it.each([
            [{canUpdate: true, canDelete: true}, ['data', 'edit', 'more'], ['dwl', 'purge', 'delete']],
            [{canUpdate: true, canDelete: false}, ['data', 'edit', 'more'], ['dwl']],
            [{canUpdate: false, canDelete: true}, ['data', 'more'], ['dwl', 'purge', 'delete']],
            [{canUpdate: false, canDelete: false}, ['data', 'more'], ['dwl']]
        ])('offers at most three icons, the rest in the menu, for %j', (perms, icons, menu) => {
            const {grid} = mount(perms);

            expect(grid.options.actions.map((a: any) => a.key)).toEqual(icons);
            expect(grid.action('more').menu.map((a: any) => a.key)).toEqual(menu);
            expect(grid.action('more').label).toBe('aaxis.ontology.entity_manager.more_actions');
        });

        it('shows View data with the "leads elsewhere" glyph, DWL as a badge, and disables Clean-up when there is nothing to erase', () => {
            const {grid} = mount();

            expect(grid.action('data').icon).toBe('fa-external-link');

            expect(grid.action('dwl').badge).toBe('dwl');
            expect(grid.action('purge').variant).toBe('danger');
            expect(grid.action('purge').disabled(entity({recordCount: 0}))).toBe(true);
            expect(grid.action('purge').disabled(entity({recordCount: 3}))).toBe(false);
            expect(grid.action('purge').label).toBe('aaxis.ontology.entity_manager.purge_title');
            expect(grid.action('purge').disabledTitle).toBe('aaxis.ontology.entity_manager.purge_empty');
            expect(grid.action('delete').variant).toBe('danger');
        });
    });

    describe('loading', () => {
        it('loads the entities into the grid and clears the busy state', async () => {
            const {grid, fetchSpy} = mount();

            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(true);
            await flush();

            expect(fetchSpy).toHaveBeenCalledWith(LIST_URL, {credentials: 'same-origin'});
            expect(grid.setRows).toHaveBeenCalledWith([entity()]);
            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(false);
        });

        it('tolerates a payload with no lists at all', async () => {
            const {grid} = mount({}, {[LIST_URL]: jsonResponse({})});
            await flush();

            expect(grid.setRows).toHaveBeenCalledWith([]);
        });

        it('flashes an error when loading fails', async () => {
            mount({}, {[LIST_URL]: Promise.reject(new Error('down'))});
            await flush();

            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('error', 'aaxis.ontology.entity_manager.load_error');
            expect($el.find('[data-role="refresh"]').prop('disabled')).toBe(false);
        });

        it('wires the toolbar: refresh reloads, columns opens the settings', async () => {
            const {grid, fetchSpy} = mount();
            await flush();

            $el.find('[data-role="refresh"]').trigger('click');
            $el.find('[data-role="columns-settings"]').trigger('click');

            expect(fetchSpy.mock.calls.filter(c => c[0] === LIST_URL)).toHaveLength(2);
            expect(grid.toggleColumnSettings).toHaveBeenCalledTimes(1);
        });
    });

    describe('?system= deep link', () => {
        it('filters the grid on the system name, once', async () => {
            window.history.replaceState({}, '', '/?system=%20ERP%20&keep=1#top');
            const {grid} = mount();
            await flush();

            expect(grid.setFilter).toHaveBeenCalledWith('systemName', {operator: 'equals', value: 'ERP'});
            // The one-shot parameter is consumed: the grid's URL state carries the filter now.
            expect(grid.options.urlState).toBe(true);
            expect(window.location.search + window.location.hash).toBe('?keep=1#top');

            $el.find('[data-role="refresh"]').trigger('click');
            await flush();
            expect(grid.setFilter).toHaveBeenCalledTimes(1);
        });

        it.each(['/', '/?system=', '/?system=%20'])('does nothing for %s', async url => {
            window.history.replaceState({}, '', url);
            const {grid} = mount();
            await flush();

            expect(grid.setFilter).not.toHaveBeenCalled();
        });
    });

    describe('navigation and playground actions', () => {
        it('opens the Data View filtered on the entity NAME, forwarding the event', () => {
            const {grid} = mount();
            const event = {metaKey: true} as MouseEvent;

            grid.options.onAction('data', entity({name: 'Sales Order'}), event);

            expect(navigateTo).toHaveBeenCalledWith('/aaxis_ontology_data_view?entity=Sales%20Order', event);
        });

        it('encodes a missing name as empty', () => {
            const {grid} = mount();

            grid.options.onAction('data', entity({name: null}));

            expect(navigateTo).toHaveBeenCalledWith('/aaxis_ontology_data_view?entity=', undefined);
        });

        it('opens the DWL playground over the entity, labelled with its display name', () => {
            const {grid} = mount();

            grid.options.onAction('dwl', entity());
            grid.options.onAction('dwl', entity({id: 11, displayName: '', name: 'Plain'}));

            expect(playgrounds.map(p => p.options)).toEqual([
                {entityId: 10, entityLabel: 'Orders'},
                {entityId: 11, entityLabel: 'Plain'}
            ]);
            expect(playgrounds[0].open).toHaveBeenCalledTimes(1);
        });

        it('ignores an unknown action', () => {
            const {grid} = mount();

            grid.options.onAction('bogus', entity());

            expect(FakeDialog.instances).toHaveLength(0);
            expect(FakeRecordForm.instances).toHaveLength(0);
            expect(navigateTo).not.toHaveBeenCalled();
        });
    });

    describe('erase', () => {
        it('is disabled for an OroCommerce entity, whose data is its own table', async () => {
            const {grid} = mount();
            await flush(); // the systems (external or not) arrive with the list

            expect(grid.action('purge').disabled(entity({systemId: 2, recordCount: 900}))).toBe(true);
            expect(grid.action('purge').disabled(entity({systemId: 1, recordCount: 900}))).toBe(false);
        });

        it('opens the Erase popup with the unique attribute first, then the others alphabetically', async () => {
            const {grid} = mount();
            await flush();

            grid.options.onAction('purge', entity({
                uniqueAttribute: 'sku',
                attributes: [{name: 'weight'}, {name: 'sku'}, {name: 'address.city'}, {name: ''}]
            }));

            expect(erasers).toHaveLength(1);
            expect(erasers[0].open).toHaveBeenCalled();
            expect(erasers[0].options).toMatchObject({entityId: 10, entityLabel: 'Orders', attributes: ['sku', 'address.city', 'weight']});
        });

        it('offers just the configured attributes when there is no unique attribute, labelled by name', async () => {
            const {grid} = mount();
            await flush();

            grid.options.onAction('purge', entity({uniqueAttribute: null, displayName: '', attributes: undefined}));

            expect(erasers[0].options).toMatchObject({entityLabel: 'Order', attributes: []});
        });

        it('reloads the grid once records were erased', async () => {
            const {grid, fetchSpy} = mount();
            await flush();
            grid.options.onAction('purge', entity());
            fetchSpy.mockClear();

            erasers[0].options.onErased(3);
            await flush();

            expect(fetchSpy.mock.calls.map(c => c[0])).toEqual([LIST_URL]);
        });
    });

    describe('delete', () => {
        function openDelete(routes: Record<string, any> = {}, row: any = entity()) {
            const ctx = mount({}, routes);
            return flush().then(() => {
                ctx.grid.options.onAction('delete', row);

                return {...ctx, dialog: FakeDialog.instances[0]};
            });
        }

        it('warns about the data loss for an external-system entity', async () => {
            const {dialog} = await openDelete();

            expect(dialog.options).toMatchObject({title: 'aaxis.ontology.entity_manager.delete_title', width: '520px'});
            expect(dialog.$content.find('.aaxis-ontology-confirm__danger')).toHaveLength(2);
            expect(dialog.$content.find('.aaxis-ontology-confirm__danger').first().text())
                .toBe('aaxis.ontology.entity_manager.delete_external_data_warning');
            expect(dialog.$content.text()).not.toContain('delete_internal_data_note');
        });

        it('reassures that OroCommerce data is untouched for an internal-system entity', async () => {
            const {dialog} = await openDelete({}, entity({systemId: 2}));

            expect(dialog.$content.text()).toContain('aaxis.ontology.entity_manager.delete_internal_data_note');
            expect(dialog.$content.find('.aaxis-ontology-confirm__danger')).toHaveLength(1);
            expect(dialog.$content.find('.aaxis-ontology-confirm__danger').text())
                .toBe('aaxis.ontology.entity_manager.delete_flows_warning');
        });

        it('treats an entity with no system as external', async () => {
            const {dialog} = await openDelete({}, entity({systemId: null}));

            expect(dialog.$content.find('.aaxis-ontology-confirm__danger')).toHaveLength(2);
        });

        it('cancels without a request', async () => {
            const {dialog, fetchSpy} = await openDelete();
            fetchSpy.mockClear();

            dialog.$content.find('button.btn').first().trigger('click');

            expect(dialog.close).toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('deletes, flashes success, reloads and closes on Confirm', async () => {
            const {dialog, fetchSpy} = await openDelete({'/aaxis_ontology_entity_delete': jsonResponse({successful: true})});

            dialog.$content.find('.aaxis-ontology-confirm__delete').trigger('click');
            await flush();

            const [url, init] = fetchSpy.mock.calls.find(c => c[0].startsWith('/aaxis_ontology_entity_delete'))!;
            expect(url).toBe('/aaxis_ontology_entity_delete?id=10');
            expect(init.method).toBe('DELETE');
            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('success', 'aaxis.ontology.entity_manager.deleted');
            expect(fetchSpy.mock.calls.filter(c => c[0] === LIST_URL)).toHaveLength(2);
            expect(dialog.close).toHaveBeenCalled();
        });

        it.each([
            ['with the server message', jsonResponse({successful: false, message: 'In use'}), 'In use'],
            ['generic on HTTP failure', jsonResponse({}, false), 'aaxis.ontology.entity_manager.delete_error'],
            ['generic on an empty body', jsonResponse(null), 'aaxis.ontology.entity_manager.delete_error']
        ])('flashes an error %s', async (_name, response, message) => {
            const {dialog} = await openDelete({'/aaxis_ontology_entity_delete': response});

            dialog.$content.find('.aaxis-ontology-confirm__delete').trigger('click');
            await flush();

            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('error', message);
            expect(dialog.close).toHaveBeenCalled();
        });

        it('flashes the generic error when the request fails', async () => {
            const {dialog} = await openDelete({'/aaxis_ontology_entity_delete': Promise.reject(new Error('net'))});

            dialog.$content.find('.aaxis-ontology-confirm__delete').trigger('click');
            await flush();

            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('error', 'aaxis.ontology.entity_manager.delete_error');
        });
    });

    describe('create form', () => {
        it('opens an empty create form with the system list, datatypes and free-text names', async () => {
            const {modal} = await openForm(null);

            expect(modal.open).toHaveBeenCalled();
            expect(modal.options).toMatchObject({
                title: 'aaxis.ontology.entity_manager.create_title',
                subtitle: 'aaxis.ontology.entity_manager.create_subtitle',
                width: '840px',
                values: {enabled: true, storageMode: 'default', attributes: []}
            });
            expect(modal.field('systemId').options).toEqual([{value: '1', label: 'ERP'}, {value: '2', label: 'OroCommerce'}]);
            expect(modal.field('name').type).toBe('text');
            expect(modal.field('uniqueAttribute').required).toBe(true);
            const attributes = modal.field('attributes');
            expect(attributes.type).toBe('collection');
            expect(attributes.fields.map((f: any) => [f.key, f.type])).toEqual([
                ['name', 'text'], ['datatype', 'select'], ['required', 'boolean']
            ]);
            expect(attributes.fields[1].options).toEqual(DATATYPES);
        });

        it('picks the system with a type-to-filter picker and a refresh, without "Add new" by default', async () => {
            const {modal} = await openForm(null);
            const picker = modal.field('systemId').picker;

            expect(picker.placeholder).toBe('aaxis.ontology.entity_manager.system_filter_placeholder');
            expect(typeof picker.refresh).toBe('function');
            expect(picker.addNew).toBeUndefined();
        });

        it('reloads the systems through the entity list and keeps them for later rebuilds', async () => {
            const {modal, fetchSpy} = await openForm(null);
            fetchSpy.mockImplementation(() => Promise.resolve(jsonResponse({entities: [], datatypes: DATATYPES, systems: [...SYSTEMS, {id: 3, name: 'CRM', external: true}]})));

            const options = await modal.field('systemId').picker.refresh();

            expect(options).toEqual([{value: '1', label: 'ERP'}, {value: '2', label: 'OroCommerce'}, {value: '3', label: 'CRM'}]);
            // A later rebuild offers the fresh list too.
            const rebuilt: any[] = [];
            modal.options.onFieldChange({key: 'systemId', value: '3', api: {
                values: () => ({systemId: '3', name: '', attributes: []}),
                rebuildFields: (fields: any[]) => rebuilt.push(fields),
                setRowValue: vi.fn()
            }});
            expect(rebuilt[0].find((f: any) => f.key === 'systemId').options).toHaveLength(3);
        });

        it('reports a failed system reload', async () => {
            const {modal, fetchSpy} = await openForm(null);
            fetchSpy.mockImplementation(() => Promise.reject(new Error('down')));

            await expect(modal.field('systemId').picker.refresh()).rejects.toThrow('down');
            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('error', 'aaxis.ontology.entity_manager.load_error');
        });

        it('adds a new system in a new tab and picks it on coming back', async () => {
            const {modal} = await openForm(null, {}, {systemCreateUrl: '/systems?add=1'});
            const open = vi.spyOn(window, 'open').mockReturnValue(null);
            let values = ['1', '2'];
            const api = {
                values: () => values,
                refresh: vi.fn(() => {
                    values = ['1', '2', '7'];
                    return Promise.resolve();
                }),
                pick: vi.fn()
            };

            const addNew = modal.field('systemId').picker.addNew;
            expect(addNew.label).toBe('aaxis.ontology.entity_manager.system_add');
            addNew.onAdd(api);
            expect(open).toHaveBeenCalledWith('/systems?add=1', '_blank');
            expect(api.refresh).not.toHaveBeenCalled();

            window.dispatchEvent(new Event('focus'));
            await flush();
            expect(api.refresh).toHaveBeenCalledTimes(1);
            expect(api.pick).toHaveBeenCalledWith('7');

            // Only the NEXT focus counts.
            window.dispatchEvent(new Event('focus'));
            await flush();
            expect(api.refresh).toHaveBeenCalledTimes(1);
        });

        it('picks nothing when no single new system appeared', async () => {
            const {modal} = await openForm(null, {}, {systemCreateUrl: '/systems?add=1'});
            vi.spyOn(window, 'open').mockReturnValue(null);
            const api = {values: () => ['1', '2'], refresh: vi.fn(() => Promise.resolve()), pick: vi.fn()};

            modal.field('systemId').picker.addNew.onAdd(api);
            window.dispatchEvent(new Event('focus'));
            await flush();

            expect(api.pick).not.toHaveBeenCalled();
        });

        it('lays the rows out as system + name (50/50), then unique attribute + enabled + storage (50/15/35)', async () => {
            const {modal} = await openForm(null);

            expect(modal.options.fields.map((f: any) => [f.key, f.row ?? null, f.width ?? null])).toEqual([
                ['systemId', 'identity', '50%'], ['name', 'identity', '50%'],
                ['uniqueAttribute', 'settings', '50%'], ['enabled', 'settings', '15%'], ['storageMode', 'settings', '35%'],
                ['attributes', null, null]
            ]);
            expect(modal.field('storageMode').hint).toBe('aaxis.ontology.entity.storage_mode.hint');
            // Only the attribute rows scroll; the fields, the title and the add button stay in view.
            expect(modal.field('attributes').fill).toBe(true);
        });

        it('offers Use Default and Always DB, and Always Bucket only while the bucket keeps entity data', async () => {
            const KEY = (k: string): string => `aaxis.ontology.entity.storage_mode.${k}`;
            const {modal} = await openForm(null);
            expect(modal.field('storageMode')).toMatchObject({type: 'select', disabled: false});
            expect(modal.field('storageMode').options).toEqual([
                {value: 'default', label: KEY('default')}, {value: 'db', label: KEY('db')}
            ]);

            FakeRecordForm.instances.length = 0;
            const on = await openForm(null, {}, {bucketForEntityData: true});
            expect(on.modal.field('storageMode').options.map((o: any) => o.value)).toEqual(['default', 'db', 'bucket']);
        });

    });

    describe('edit form', () => {
        it('keeps showing Always Bucket for an entity that has it after the bucket was turned off', async () => {
            const {modal} = await openForm(entity({storageMode: 'bucket'}));

            expect(modal.options.values.storageMode).toBe('bucket');
            expect(modal.field('storageMode').options.map((o: any) => o.value)).toEqual(['default', 'db', 'bucket']);
        });

        it('disables Storage for an internal system (its records are the Oro tables)', async () => {
            const {modal} = await openForm(entity({systemId: 2, name: 'Oro\\Order'}), {
                [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}]}),
                [ORO_FIELDS_URL]: jsonResponse({fields: []})
            });

            expect(modal.field('storageMode').disabled).toBe(true);
        });

        it('preloads the entity values for an external system without any Oro lookups', async () => {
            const {modal, fetchSpy} = await openForm(entity({storageMode: 'db'}));

            expect(modal.options.title).toBe('aaxis.ontology.entity_manager.edit_title');
            expect(modal.options.values).toEqual({
                name: 'Order', systemId: '1', uniqueAttribute: 'id', enabled: true, storageMode: 'db',
                // every attribute reads as enabled unless it says otherwise
                attributes: entity().attributes.map((a: any) => ({...a, enabled: true}))
            });
            expect(modal.field('name').type).toBe('text');
            expect(fetchSpy.mock.calls.some(c => c[0].startsWith(ORO_ENTITIES_URL))).toBe(false);
        });

        it('tolerates an entity with no system or unique attribute', async () => {
            const {modal} = await openForm(entity({systemId: null, uniqueAttribute: null}));

            expect(modal.options.values).toMatchObject({systemId: '', uniqueAttribute: ''});
        });

        it('preloads the Oro entity and field lists for an internal system, then shows comboboxes', async () => {
            const {modal, fetchSpy} = await openForm(entity({systemId: 2, name: 'Oro\\Order'}), {
                [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}, {value: 'Oro\\User', label: 'User'}]}),
                [ORO_FIELDS_URL]: jsonResponse({fields: [
                    {value: 'id', label: 'Id', datatype: 'number'}, {value: 'total', label: 'Total', datatype: 'number'}
                ]})
            });

            expect(fetchSpy).toHaveBeenCalledWith(ORO_ENTITIES_URL, {credentials: 'same-origin'});
            expect(fetchSpy).toHaveBeenCalledWith(ORO_FIELDS_URL + '?entity=Oro%5COrder', {credentials: 'same-origin'});
            const name = modal.field('name');
            expect(name.type).toBe('select');
            expect(name.options.map((o: any) => o.value)).toEqual(['', 'Oro\\Order', 'Oro\\User']);
            const attrName = modal.field('attributes').fields[0];
            expect(attrName.type).toBe('select');
            // the entity's fields first, then any existing attribute names the model no longer has
            expect(attrName.options.map((o: any) => o.value)).toEqual(['', 'id', 'total']);
        });

        it('keeps an existing attribute the Oro model no longer has, and an unknown current entity name', async () => {
            const {modal} = await openForm(
                entity({
                    systemId: 2, name: 'Legacy\\Thing',
                    attributes: [{name: 'gone', datatype: 'text', required: false}, {name: '', datatype: 'text', required: false}]
                }),
                {[ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\User', label: 'User'}]})}
            );

            expect(modal.field('name').options.map((o: any) => o.value)).toEqual(['', 'Oro\\User', 'Legacy\\Thing']);
            // Legacy\Thing is not in the Oro entity list, so its fields are never requested
            expect(modal.field('attributes').fields[0].options.map((o: any) => o.value)).toEqual(['', 'gone']);
        });

        it('says so when the Oro entity list cannot be read, and retries it the next time', async () => {
            const {modal, fetchSpy, grid} = await openForm(entity({systemId: 2, name: 'Oro\\Order'}), {
                [ORO_ENTITIES_URL]: Promise.reject(new Error('down'))
            });

            expect(modal.field('name').options.map((o: any) => o.value)).toEqual(['', 'Oro\\Order']);
            expect(modal.showError).toHaveBeenCalledWith('aaxis.ontology.entity_manager.oro_entities_load_error');
            expect(modal.busy.mock.calls).toEqual([['aaxis.ontology.entity_manager.loading_entity'], [null]]);

            grid.options.onAction('edit', entity({systemId: 2, name: 'Oro\\Order'}));
            await flush();
            // A failed read is not cached: the next form asks again.
            expect(fetchSpy.mock.calls.filter(c => c[0] === ORO_ENTITIES_URL)).toHaveLength(2);
        });

        it('caches an entity\'s fields, and falls back to none when the fields request fails', async () => {
            const fields = vi.fn(() => jsonResponse({fields: [{value: 'id', label: 'Id', datatype: 'number'}]}));
            const {fetchSpy, grid} = await openForm(entity({systemId: 2, name: 'Oro\\Order'}), {
                [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}, {value: 'Oro\\User', label: 'User'}]}),
                [ORO_FIELDS_URL]: fields
            });

            grid.options.onAction('edit', entity({systemId: 2, name: 'Oro\\Order'}));
            await flush();
            expect(fields).toHaveBeenCalledTimes(1);

            fields.mockImplementation((() => Promise.reject(new Error('x'))) as any);
            grid.options.onAction('edit', entity({systemId: 2, name: 'Oro\\User'}));
            await flush();
            const modal = FakeRecordForm.instances.at(-1)!;
            expect(modal.field('attributes').fields[0].options.map((o: any) => o.value)).toEqual(['', 'id', 'total']);
            expect(fetchSpy.mock.calls.filter(c => c[0].startsWith(ORO_FIELDS_URL))).toHaveLength(2);
        });

        it('treats a missing entities / fields payload as empty', async () => {
            const {modal} = await openForm(entity({systemId: 2, name: 'Oro\\Order'}), {
                [ORO_ENTITIES_URL]: jsonResponse({}),
                [ORO_FIELDS_URL]: jsonResponse({})
            });

            expect(modal.field('name').options.map((o: any) => o.value)).toEqual(['', 'Oro\\Order']);
        });
    });

    describe('Export…', () => {
        it('opens the export dialog over the loaded entities and systems', async () => {
            const rows = [entity(), entity({id: 11, name: 'Invoice'})];
            const {component} = mount({}, {}, rows);
            await flush();
            const event = new MouseEvent('click', {cancelable: true, bubbles: true});
            $el.append('<button data-role="export"></button>');

            $el.find('[data-role="export"]')[0].dispatchEvent(event);

            expect(event.defaultPrevented).toBe(true);
            expect(exporters).toHaveLength(1);
            expect(exporters[0].options.entities).toEqual(rows);
            expect(exporters[0].options.systems).toEqual(component.systems);
            expect(exporters[0].open).toHaveBeenCalled();
        });
    });

    describe('an internal entity mirrors its Oro entity', () => {
        const ORDER = {
            fields: [
                {value: 'id', label: 'Id', datatype: 'number'}, {value: 'number', label: 'Order #', datatype: 'text'},
                {value: 'total', label: 'Total', datatype: 'number'}, {value: 'notes', label: 'Notes', datatype: 'text'},
                {value: 'lines', label: 'Lines', datatype: 'undefined'}
            ],
            readable: [
                {value: 'id', label: 'Id', datatype: 'number'}, {value: 'number', label: 'Order #', datatype: 'text'},
                {value: 'total', label: 'Total', datatype: 'number'}, {value: 'notes', label: 'Notes', datatype: 'text'}
            ],
            unique: ['id', 'number'],
            modified: true
        };
        const routes = (definition: any = ORDER): Record<string, any> => ({
            [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}]}),
            [ORO_FIELDS_URL]: () => jsonResponse(definition)
        });
        const internal = (overrides: Record<string, unknown> = {}): any => entity({
            systemId: 2, name: 'Oro\\Order',
            attributes: [{name: 'id', datatype: 'number', required: true}, {name: 'total', datatype: 'number', required: false}],
            hiddenAttributes: ['notes'], ...overrides
        });

        it('shows the attributes read-only with a Refresh, and the unique attribute as a pick of the unique fields', async () => {
            const {modal} = await openForm(internal({uniqueAttribute: 'legacy'}), routes());

            const attributes = modal.field('attributes');
            expect(attributes.readonly).toBe(true);
            expect(attributes.hint).toBe('aaxis.ontology.entity_manager.internal_attributes_hint');
            expect(attributes.reload.label).toBe('aaxis.ontology.entity_manager.refresh_attributes');
            const unique = modal.field('uniqueAttribute');
            expect(unique.type).toBe('select');
            expect(unique.options).toEqual([
                {value: '', label: 'aaxis.ontology.entity_manager.unique_attribute_choose'},
                {value: 'id', label: 'Id (id)'}, {value: 'number', label: 'Order # (number)'},
                // an entity saved before the rule keeps showing (and keeping) its value
                {value: 'legacy', label: 'legacy'}
            ]);
            expect(attributes.fields[0].options.find((o: any) => o.value === 'total').label).toBe('Total (total)');
        });

        it('an external entity keeps the editable list and the free-text unique attribute', async () => {
            const {modal} = await openForm(entity());

            expect(modal.field('attributes').readonly).toBeUndefined();
            expect(modal.field('attributes').reload).toBeUndefined();
            expect(modal.field('uniqueAttribute').type).toBe('text');
        });

        it('picking the Oro entity loads EVERY readable field as an attribute, unique defaulting to the first unique field', async () => {
            const {modal} = await openForm(null, routes());
            const api = {values: vi.fn(() => ({systemId: '2', name: 'Oro\\Order', uniqueAttribute: 'total'})), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()};

            modal.options.onFieldChange({key: 'name', value: 'Oro\\Order', api});
            await flush();

            const [fields, values] = api.rebuildFields.mock.calls[0];
            expect(values).toEqual({
                uniqueAttribute: 'id',
                attributes: [
                    {name: 'id', datatype: 'number', required: false, enabled: true}, {name: 'number', datatype: 'text', required: false, enabled: true},
                    {name: 'total', datatype: 'number', required: false, enabled: true}, {name: 'notes', datatype: 'text', required: false, enabled: true}
                ]
            });
            expect(fields.find((f: any) => f.key === 'attributes').readonly).toBe(true);
        });

        it('keeps a unique attribute that is unique, and loads nothing for an entity Oro does not offer', async () => {
            const {modal} = await openForm(null, routes());
            const keep = {values: vi.fn(() => ({systemId: '2', name: 'Oro\\Order', uniqueAttribute: 'number'})), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()};
            modal.options.onFieldChange({key: 'name', value: 'Oro\\Order', api: keep});
            await flush();
            expect(keep.rebuildFields.mock.calls[0][1].uniqueAttribute).toBe('number');

            const none = {values: vi.fn(() => ({systemId: '2', name: 'Other\\Thing', uniqueAttribute: ''})), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()};
            modal.options.onFieldChange({key: 'systemId', value: '2', api: none});
            await flush();
            expect(none.rebuildFields.mock.calls[0][1]).toEqual({uniqueAttribute: '', attributes: []});
        });

        it('Refresh keeps the rows still in the entity, drops the gone ones, and adds only the fields not decided on', async () => {
            const changed = {...ORDER, readable: [
                {value: 'id', label: 'Id', datatype: 'text'}, {value: 'notes', label: 'Notes', datatype: 'text'},
                {value: 'created', label: 'Created', datatype: 'datetime'}
            ]};
            const {modal, fetchSpy} = await openForm(internal(), routes(changed));

            const attributes = modal.field('attributes');
            const result = await attributes.reload.load([
                {name: 'id', datatype: 'number', required: true}, {name: 'total', datatype: 'number', required: false}
            ]);

            // id stays (datatype as the entity says now), total is gone, notes stays hidden, created is new.
            expect(result.rows).toEqual([
                {name: 'id', datatype: 'text', required: true},
                {name: 'created', datatype: 'datetime', required: false, enabled: true}
            ]);
            expect(result.message).toBe('aaxis.ontology.entity_manager.refresh_found aaxis.ontology.entity_manager.refresh_removed');
            // The new one is highlighted until the form is submitted.
            expect(attributes.rowClass({name: 'created'})).toBe('aaxis-rfm__collection-row--new');
            expect(attributes.rowClass({name: 'id'})).toBeNull();
            expect(messenger.notificationFlashMessage).not.toHaveBeenCalled();
            // A Refresh always asks the server again, past the cache.
            expect(fetchSpy.mock.calls.filter(c => c[0].startsWith(ORO_FIELDS_URL))).toHaveLength(2);
        });

        it('a Refresh that finds nothing says so', async () => {
            const {modal} = await openForm(internal(), routes());

            const result = await modal.field('attributes').reload.load([{name: 'id'}, {name: 'total'}]);

            expect(result.rows.map((row: any) => row.name)).toEqual(['id', 'total', 'number']);
            FakeRecordForm.instances.length = 0;
            const again = await openForm(internal({attributes: [{name: 'id'}, {name: 'number'}, {name: 'total'}]}), routes());
            const none = await again.modal.field('attributes').reload.load([{name: 'id'}, {name: 'number'}, {name: 'total'}]);
            expect(none.message).toBe('aaxis.ontology.entity_manager.refresh_none');
            // A new form highlights nothing.
            expect(again.modal.field('attributes').rowClass({name: 'number'})).toBeNull();
        });

        it('a failed Refresh rejects with the reason (shown beside the button), so the rows stay; no entity picked leaves them alone', async () => {
            const {modal} = await openForm(internal(), {...routes(), [ORO_FIELDS_URL]: () => jsonResponse({}, false)});

            await expect(modal.field('attributes').reload.load([{name: 'id'}])).rejects.toThrow('aaxis.ontology.entity_manager.refresh_attributes_error');

            FakeRecordForm.instances.length = 0;
            const blank = await openForm(internal({name: ''}), routes());
            await expect(blank.modal.field('attributes').reload.load([{name: 'x'}])).resolves.toEqual({rows: [{name: 'x'}]});
        });

        it('offers an Enabled switch per attribute (editable, dimming its row), locked on for the unique attribute', async () => {
            const {modal} = await openForm(internal({attributes: [
                {name: 'id', datatype: 'number', required: true, enabled: true},
                {name: 'total', datatype: 'object', required: false, enabled: false}
            ]}), routes());

            const column = modal.field('attributes').fields.find((f: any) => f.key === 'enabled');
            expect(column).toMatchObject({type: 'boolean', editable: true, dimsRow: true, label: 'aaxis.ontology.entity_attribute.enabled.label'});
            expect(column.disabledWhen({name: 'id'})).toBe(true);
            expect(column.disabledWhen({name: 'total'})).toBe(false);
            expect(modal.options.values.attributes.map((a: any) => a.enabled)).toEqual([true, false]);

            FakeRecordForm.instances.length = 0;
            const external = await openForm(entity());
            expect(external.modal.field('attributes').fields.some((f: any) => f.key === 'enabled')).toBe(false);
        });

        it('switches the new unique attribute on (and locks it) when the unique attribute changes', async () => {
            const {modal} = await openForm(internal(), routes());
            const rows = [{name: 'id', enabled: true}, {name: 'number', enabled: false}];
            const api = {values: vi.fn(() => ({systemId: '2', name: 'Oro\\Order', uniqueAttribute: 'number', attributes: rows})), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()};

            modal.options.onFieldChange({key: 'uniqueAttribute', value: 'number', api});

            const [fields, values] = api.rebuildFields.mock.calls[0];
            expect(values.attributes).toEqual([{name: 'id', enabled: true}, {name: 'number', enabled: true}]);
            const column = fields.find((f: any) => f.key === 'attributes').fields.find((f: any) => f.key === 'enabled');
            expect(column.disabledWhen({name: 'number'})).toBe(true);
            expect(column.disabledWhen({name: 'id'})).toBe(false);

            // An external entity's unique attribute re-shapes nothing.
            FakeRecordForm.instances.length = 0;
            const external = await openForm(entity());
            const quiet = {values: vi.fn(() => ({systemId: '1', uniqueAttribute: 'x'})), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()};
            external.modal.options.onFieldChange({key: 'uniqueAttribute', value: 'x', api: quiet});
            expect(quiet.rebuildFields).not.toHaveBeenCalled();
        });

        it('saves each attribute\'s Enabled switch', async () => {
            const {modal, fetchSpy} = await openForm(internal(), {...routes(), '/aaxis_ontology_entity_api_update': jsonResponse({success: true})});

            await modal.options.onSubmit({
                name: 'Oro\\Order', systemId: '2', uniqueAttribute: 'id', enabled: true, storageMode: 'default',
                attributes: [{name: 'id', datatype: 'number', required: true, enabled: true}, {name: 'total', datatype: 'object', enabled: false}]
            });

            const [, init] = fetchSpy.mock.calls.find(c => c[0].startsWith('/aaxis_ontology_entity_api_update'))!;
            expect(JSON.parse(init.body).attributes.map((a: any) => a.enabled)).toEqual([true, false]);
        });

        it('saving hides the decided-on fields that are no longer rows', async () => {
            const {modal, fetchSpy} = await openForm(internal(), {...routes(), '/aaxis_ontology_entity_api_update': jsonResponse({success: true})});

            await modal.options.onSubmit({
                name: 'Oro\\Order', systemId: '2', uniqueAttribute: 'id', enabled: true, storageMode: 'default',
                attributes: [{name: 'id', datatype: 'number', required: true}]
            });

            const [, init] = fetchSpy.mock.calls.find(c => c[0].startsWith('/aaxis_ontology_entity_api_update'))!;
            expect(JSON.parse(init.body).hiddenAttributes).toEqual(['total', 'notes']);
        });
    });

    describe('form reactions', () => {
        function ctxFor(key: string, value: any, api: any, collectionKey?: string): any {
            return {key, value, api, collectionKey};
        }

        function makeApi(values: Record<string, any>) {
            return {values: vi.fn(() => values), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()};
        }

        it('pre-fills a collection row\'s datatype when an Oro field is picked as the attribute name', async () => {
            const {modal} = await openForm(entity({systemId: 2, name: 'Oro\\Order'}), {
                [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}]}),
                [ORO_FIELDS_URL]: jsonResponse({fields: [{value: 'total', label: 'Total', datatype: 'decimal'}]})
            });
            const api = makeApi({name: 'Oro\\Order'});

            modal.options.onFieldChange(ctxFor('name', 'total', api, 'attributes'));

            expect(api.setRowValue).toHaveBeenCalledWith('datatype', 'decimal');
        });

        it('leaves the datatype alone for a field the entity does not have', async () => {
            const {modal} = await openForm(null);
            const api = makeApi({name: 'Oro\\Order'});

            modal.options.onFieldChange(ctxFor('name', 'unknown', api, 'attributes'));

            expect(api.setRowValue).not.toHaveBeenCalled();
        });

        it('ignores every other change inside a collection', async () => {
            const {modal} = await openForm(null);
            const api = makeApi({});

            modal.options.onFieldChange(ctxFor('datatype', 'text', api, 'attributes'));
            modal.options.onFieldChange(ctxFor('name', 'x', api, 'something_else'));

            expect(api.setRowValue).not.toHaveBeenCalled();
            expect(api.rebuildFields).not.toHaveBeenCalled();
        });

        it('rebuilds the form immediately when switching to an external system', async () => {
            const {modal} = await openForm(null);
            const api = makeApi({systemId: '1', name: 'X'});

            modal.options.onFieldChange(ctxFor('systemId', '1', api));

            expect(api.rebuildFields).toHaveBeenCalledTimes(1);
            const fields = api.rebuildFields.mock.calls[0][0];
            expect(fields.find((f: any) => f.key === 'name').type).toBe('text');
        });

        it('rebuilds the form immediately when the system is cleared', async () => {
            const {modal} = await openForm(null);
            const api = makeApi({systemId: '', name: ''});

            modal.options.onFieldChange(ctxFor('systemId', '', api));

            expect(api.rebuildFields.mock.calls[0][0].find((f: any) => f.key === 'name').type).toBe('text');
        });

        it('loads the Oro entities before rebuilding into comboboxes for an internal system', async () => {
            const {modal} = await openForm(null, {
                [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}]})
            });
            const api = makeApi({systemId: '2', name: 'Oro\\Order'});

            modal.options.onFieldChange(ctxFor('systemId', '2', api));
            expect(api.rebuildFields).not.toHaveBeenCalled(); // waits for the lookup
            await flush();

            expect(api.rebuildFields).toHaveBeenCalledTimes(1);
            const internalName = api.rebuildFields.mock.calls[0][0].find((f: any) => f.key === 'name');
            expect([internalName.type, internalName.row, internalName.width]).toEqual(['select', 'identity', '50%']);
        });

        it('reloads the fields and rebuilds when the entity changes within an internal system', async () => {
            const {modal, fetchSpy} = await openForm(null, {
                [ORO_ENTITIES_URL]: jsonResponse({entities: [{value: 'Oro\\Order', label: 'Order'}]}),
                [ORO_FIELDS_URL]: jsonResponse({fields: [{value: 'total', label: 'Total', datatype: 'decimal'}]})
            });
            // make system 2 (internal) the current one
            const system = makeApi({systemId: '2', name: ''});
            modal.options.onFieldChange(ctxFor('systemId', '2', system));
            await flush();

            const api = makeApi({systemId: '2', name: 'Oro\\Order'});
            modal.options.onFieldChange(ctxFor('name', 'Oro\\Order', api));
            await flush();

            expect(fetchSpy).toHaveBeenCalledWith(ORO_FIELDS_URL + '?entity=Oro%5COrder', {credentials: 'same-origin'});
            const fields = api.rebuildFields.mock.calls[0][0];
            expect(fields.find((f: any) => f.key === 'attributes').fields[0].options.map((o: any) => o.value))
                .toEqual(['', 'total']);
        });

        it('does nothing when the entity name changes on an external system, or an unrelated field changes', async () => {
            const {modal} = await openForm(null);
            const api = makeApi({systemId: '1', name: 'X'});

            modal.options.onFieldChange(ctxFor('name', 'X', api));
            modal.options.onFieldChange(ctxFor('uniqueAttribute', 'id', api));

            expect(api.rebuildFields).not.toHaveBeenCalled();
        });
    });

    describe('save', () => {
        it('rejects a dotted unique attribute up front, without a request', async () => {
            const {modal, fetchSpy} = await openForm(null);
            fetchSpy.mockClear();

            await expect(modal.options.onSubmit({name: 'X', uniqueAttribute: 'a.b'}))
                .rejects.toThrow('aaxis.ontology.entity_manager.unique_attribute_no_dots');
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('creates with POST: system id numeric or null, attribute datatype defaulting to "undefined"', async () => {
            const {modal, fetchSpy} = await openForm(null, {'/aaxis_ontology_entity_api_create': jsonResponse({success: true})});

            await modal.options.onSubmit({
                name: 'X', systemId: '2', uniqueAttribute: 'id', enabled: 1, storageMode: 'db',
                attributes: [{name: 'a', datatype: '', required: 1}, {name: 'b', datatype: 'text'}]
            });

            const [url, init] = fetchSpy.mock.calls.find(c => c[0] === '/aaxis_ontology_entity_api_create')!;
            expect(url).toBe('/aaxis_ontology_entity_api_create');
            expect(init.method).toBe('POST');
            expect(init.headers['X-CSRF-Header']).toBe('tok');
            expect(JSON.parse(init.body)).toEqual({
                name: 'X', systemId: 2, uniqueAttribute: 'id', enabled: true, storageMode: 'db',
                attributes: [
                    {name: 'a', datatype: 'undefined', required: true, enabled: true},
                    {name: 'b', datatype: 'text', required: false, enabled: true}
                ],
                hiddenAttributes: []
            });
            expect(messenger.notificationFlashMessage).toHaveBeenCalledWith('success', 'aaxis.ontology.entity_manager.saved');
            await flush();
            expect(fetchSpy.mock.calls.filter(c => c[0] === LIST_URL)).toHaveLength(2);
        });

        it('sends a null system id when none was chosen and tolerates missing attributes', async () => {
            const {modal, fetchSpy} = await openForm(null, {'/aaxis_ontology_entity_api_create': jsonResponse({success: true})});

            await modal.options.onSubmit({name: 'X', systemId: '', uniqueAttribute: 'id'});

            const body = JSON.parse(fetchSpy.mock.calls.find(c => c[0] === '/aaxis_ontology_entity_api_create')![1].body);
            expect(body.systemId).toBeNull();
            expect(body.attributes).toEqual([]);
        });

        it('updates with PUT on the entity id', async () => {
            const {modal, fetchSpy} = await openForm(entity(), {'/aaxis_ontology_entity_api_update': jsonResponse({success: true})});

            await modal.options.onSubmit({name: 'X', systemId: '1', uniqueAttribute: 'id', attributes: []});

            const [url, init] = fetchSpy.mock.calls.find(c => c[0].startsWith('/aaxis_ontology_entity_api_update'))!;
            expect(url).toBe('/aaxis_ontology_entity_api_update?id=10');
            expect(init.method).toBe('PUT');
        });

        it.each([
            ['with the server message', jsonResponse({success: false, message: 'Name taken'}, false), 'Name taken'],
            ['without a message', jsonResponse({success: false}), 'aaxis.ontology.entity_manager.save_error'],
            ['with an empty body', jsonResponse(null), 'aaxis.ontology.entity_manager.save_error']
        ])('rejects the submit when the server refuses %s', async (_name, response, message) => {
            const {modal} = await openForm(null, {'/aaxis_ontology_entity_api_create': response});

            await expect(modal.options.onSubmit({name: 'X', uniqueAttribute: 'id'})).rejects.toThrow(message);
            expect(messenger.notificationFlashMessage).not.toHaveBeenCalledWith('success', expect.anything());
        });
    });

    describe('waiting for the server, and refusals', () => {
        const ORO_LIST = {entities: [{value: 'Oro\\Order', label: 'Order'}, {value: 'Oro\\User', label: 'User'}, {value: 'Oro\\Quote', label: 'Quote'}]};
        const DEFINITION = {fields: [{value: 'id', label: 'Id', datatype: 'number'}], readable: [{value: 'id', label: 'Id', datatype: 'number'}], unique: ['id'], modified: false};
        const api = (values: Record<string, any>) => ({values: vi.fn(() => values), rebuildFields: vi.fn(), setRowValue: vi.fn(), busy: vi.fn(), showError: vi.fn()});

        it('opens an internal entity\'s form at once, saying it loads, and fills it when the data is in', async () => {
            let answer!: (value: any) => void;
            const {grid} = mount({}, {[ORO_ENTITIES_URL]: new Promise(resolve => { answer = resolve; }), [ORO_FIELDS_URL]: jsonResponse(DEFINITION)});
            await flush();

            grid.options.onAction('edit', entity({systemId: 2, name: 'Oro\\Order'}));

            const modal = FakeRecordForm.instances[0];
            expect(modal.open).toHaveBeenCalled();
            expect(modal.busy).toHaveBeenCalledWith('aaxis.ontology.entity_manager.loading_entity');
            expect(modal.rebuild).not.toHaveBeenCalled();

            answer(jsonResponse(ORO_LIST));
            await flush();
            expect(modal.rebuild).toHaveBeenCalledTimes(1);
            expect(modal.field('name').options.map((o: any) => o.value)).toContain('Oro\\User');
            expect(modal.busy).toHaveBeenLastCalledWith(null);
            expect(modal.showError).not.toHaveBeenCalled();

            // Everything cached: the next form does not wait.
            grid.options.onAction('edit', entity({systemId: 2, name: 'Oro\\Order'}));
            const again = FakeRecordForm.instances[1];
            expect(again.busy).not.toHaveBeenCalled();
            expect(again.rebuild).not.toHaveBeenCalled();
        });

        it('says what it waits for when OroCommerce or an entity is picked, and when a read fails', async () => {
            const fields = vi.fn(() => Promise.reject(new Error('down')));
            const {modal} = await openForm(null, {[ORO_ENTITIES_URL]: jsonResponse(ORO_LIST), [ORO_FIELDS_URL]: fields});

            const system = api({systemId: '2', name: ''});
            modal.options.onFieldChange({key: 'systemId', value: '2', api: system});
            await flush();
            expect(system.busy.mock.calls).toEqual([['aaxis.ontology.entity_manager.loading_entities'], [null]]);
            expect(system.showError).toHaveBeenCalledWith(''); // a successful read clears an older error

            const picked = api({systemId: '2', name: 'Oro\\User'});
            modal.options.onFieldChange({key: 'name', value: 'Oro\\User', api: picked});
            await flush();
            expect(picked.busy.mock.calls).toEqual([['aaxis.ontology.entity_manager.loading_attributes'], [null]]);
            expect(picked.showError).toHaveBeenCalledWith('aaxis.ontology.entity_manager.oro_fields_load_error');
            expect(picked.rebuildFields).toHaveBeenCalled(); // the form still follows the pick (no attributes)

            // The failure was not cached: picking it again asks again.
            const retry = api({systemId: '2', name: 'Oro\\User'});
            modal.options.onFieldChange({key: 'name', value: 'Oro\\User', api: retry});
            await flush();
            expect(fields).toHaveBeenCalledTimes(2);
        });

        it('offers only the Oro entities the system does not have yet — the edited one stays', async () => {
            const existing = [
                entity(),
                entity({id: 11, systemId: 2, name: 'Oro\\Order'}),
                entity({id: 12, systemId: 2, name: 'Oro\\User'}),
                entity({id: 13, systemId: 1, name: 'Oro\\Quote'})
            ];
            const {grid} = mount({}, {[ORO_ENTITIES_URL]: jsonResponse(ORO_LIST), [ORO_FIELDS_URL]: jsonResponse(DEFINITION)}, existing);
            await flush();

            $el.find('[data-role="add"]').trigger('click');
            const create = FakeRecordForm.instances[0];
            const system = api({systemId: '2', name: ''});
            create.options.onFieldChange({key: 'systemId', value: '2', api: system});
            await flush();
            const nameField = system.rebuildFields.mock.calls[0][0].find((f: any) => f.key === 'name');
            // Order and User are taken in OroCommerce; Quote only in another system.
            expect(nameField.options.map((o: any) => o.value)).toEqual(['', 'Oro\\Quote']);

            grid.options.onAction('edit', existing[2]);
            await flush();
            const edit = FakeRecordForm.instances[1];
            expect(edit.field('name').options.map((o: any) => o.value)).toEqual(['', 'Oro\\User', 'Oro\\Quote']);
        });

        it('refuses a name the system already has, without a request', async () => {
            const {modal, fetchSpy} = await openForm(null);
            fetchSpy.mockClear();

            await expect(modal.options.onSubmit({name: ' Order ', systemId: '1', uniqueAttribute: 'id'}))
                .rejects.toThrow('aaxis.ontology.entity_manager.name_taken');
            expect(fetchSpy).not.toHaveBeenCalled();

            // The same name in another system, or the entity's own name when editing it, is fine.
            FakeRecordForm.instances.length = 0;
            const own = await openForm(entity(), {'/aaxis_ontology_entity_api_update': jsonResponse({success: true})});
            await expect(own.modal.options.onSubmit({name: 'Order', systemId: '1', uniqueAttribute: 'id'})).resolves.toBeUndefined();
        });

        it('shows the grid reloading, and the delete in flight', async () => {
            const {grid, fetchSpy} = mount({}, {'/aaxis_ontology_entity_delete': jsonResponse({successful: true})});
            expect(grid.setFetching).toHaveBeenLastCalledWith(true);
            await flush();
            expect(grid.setFetching).toHaveBeenLastCalledWith(false);

            grid.options.onAction('delete', entity());
            const dialog = FakeDialog.instances[0];
            const $confirm = dialog.$content.find('.aaxis-ontology-confirm__delete');
            $confirm.trigger('click');
            expect($confirm.prop('disabled')).toBe(true);
            expect($confirm.find('.fa-spinner')).toHaveLength(1);
            await flush();
            expect(fetchSpy.mock.calls.filter(c => c[0] === LIST_URL)).toHaveLength(2);
        });
    });

    describe('dispose', () => {
        it('unbinds the page and disposes the grid; a second dispose is a no-op', async () => {
            const {component, grid} = mount();
            await flush();

            component.dispose();
            component.dispose();
            $el.find('[data-role="add"]').trigger('click');

            expect(component.disposed).toBe(true);
            expect(grid.dispose).toHaveBeenCalledTimes(1);
            expect(FakeRecordForm.instances).toHaveLength(0);
        });
    });
});
