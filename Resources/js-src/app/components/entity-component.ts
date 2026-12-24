import $ from 'jquery';
import __ from 'orotranslation/js/translator';
import routing from 'routing';
import messenger from 'oroui/js/messenger';
import BaseComponent from 'oroui/js/app/components/base/component';
import DataGrid, {GridAction, navigateTo} from 'aaxiscommon/js/app/widgets/data-grid';
import Dialog from 'aaxiscommon/js/app/widgets/dialog';
import RecordFormModal, {FieldChangeContext, FormField, ReloadResult, SelectOption, SelectPickerApi} from 'aaxiscommon/js/app/widgets/record-form-modal';
import DwlPlayground from '../widgets/dwl-playground';
import EraseRecordsDialog from '../widgets/erase-records';
import ExportRecordsDialog from '../widgets/export-records';
import {apiFetch, bindGridToolbar, setRefreshBusy, takeQueryParam} from './component-support';

interface OntologyEntityOptions {
    _sourceElement: any;
    canCreate: boolean;
    canUpdate: boolean;
    canDelete: boolean;
    /** The Systems page opening its create form — offered as "Add new system…" (null = not allowed). */
    systemCreateUrl?: string | null;
    /** The project's "Use Bucket for Entity Data" toggle: only then is "Always Bucket" offered. */
    bucketForEntityData?: boolean;
}

/** Where an entity's records are kept (`OntologyEntity::STORAGE_MODES`). */
type StorageMode = 'default' | 'db' | 'bucket';

/** A system as the entity list ships it. */
interface SystemOption {
    id: number;
    name: string;
    external?: boolean;
}

interface AttributeRecord {
    name: string;
    datatype: string;
    required: boolean;
    /** Internal entities: false = kept in the list but left out of every read. */
    enabled?: boolean;
}

interface EntityRecord {
    id: number;
    name: string;
    displayName: string;
    uniqueAttribute: string | null;
    enabled: boolean;
    storageMode: StorageMode;
    systemId: number | null;
    systemName: string | null;
    attributeCount: number;
    attributes: AttributeRecord[];
    /** Internal entities: the Oro fields removed from the mirrored attribute list. */
    hiddenAttributes?: string[];
    /** Whether records can be filtered by their last change (Export…). */
    canFilterModified?: boolean;
    /** What a read can address (internal: the readable Oro fields). */
    readerAttributes?: string[];
    /** Stored records (ontology data for external systems, the OroCommerce table for internal). */
    recordCount: number;
    /** How many flows reference this entity (not implemented yet — currently 0). */
    flowCount: number;
}

/** An OroCommerce entity field offered when the selected system is internal. */
interface OroField {
    value: string;
    label: string;
    datatype: string;
}

/** What an OroCommerce entity offers (`aaxis_ontology_entity_oro_fields`). */
interface OroDefinition {
    /** Every field Oro lists. */
    fields: OroField[];
    /** The fields a record carries: what the attribute list mirrors. */
    readable: OroField[];
    /** The fields the unique attribute may be. */
    unique: string[];
    /** Whether records keep a modification time. */
    modified: boolean;
}

/** A row of the attributes collection as the form holds it. */
interface AttributeRow {
    name: string;
    datatype: string;
    required: boolean;
    enabled: boolean;
}

/**
 * Entity management page, built on the reusable DataGrid + RecordFormModal widgets. Entities own a
 * 1:N collection of attributes edited inline in the record form.
 */
class OntologyEntityComponent extends BaseComponent {
    private $el!: any;
    private opts!: OntologyEntityOptions;
    private grid!: DataGrid;
    private systems: SelectOption[] = [];
    private datatypes: SelectOption[] = [];
    /** The entities of the last load (Export… picks among them). */
    private records: EntityRecord[] = [];
    /** systemId (as string) -> whether that system is external. Internal systems drive the combobox UI. */
    private systemExternalById: Record<string, boolean> = {};
    /** OroCommerce entity options for internal systems; null until first loaded. */
    private oroEntities: SelectOption[] | null = null;
    /** Cache of an OroCommerce entity class -> what it offers (fields, readable, unique). */
    private oroDefinitions: Record<string, OroDefinition> = {};
    /**
     * The open form of an INTERNAL entity: the Oro fields already decided on — kept as attributes
     * or removed (hidden). A Refresh adds the readable fields NOT in it; saving hides those in it
     * that are no longer rows. Null while no such form is open. Assigned per form (openForm).
     */
    private formKnown: Set<string> | null = null;
    /** The open form's attributes a Refresh brought in: highlighted until the form is submitted. */
    private formAdded: Set<string> = new Set();
    /** The entity the open form edits (null: a new one) — its own name stays pickable. */
    private formEntityId: number | null = null;
    /**
     * `?system=` seeds the grid filter once; later refreshes must not re-impose it. Declared with
     * `!` and assigned in initialize() — a field initializer would run AFTER the base constructor
     * has already called initialize() (see CommonBundle/CLAUDE.md).
     */
    private systemFilterApplied!: boolean;
    /** Where "Add new system…" leads (the Systems page with its create form open); null = hidden. */
    private systemCreateUrl!: string | null;

    initialize(options: OntologyEntityOptions): void {
        this.$el = options._sourceElement;
        this.opts = options;
        this.systemFilterApplied = false;
        this.systemCreateUrl = options.systemCreateUrl || null;

        // At most THREE icons per row: view data records (the Events page's "View flow" glyph — it
        // leads somewhere else too), edit, and a ⋮ menu (oro-common's GridAction.menu) with the rest.
        const actions: GridAction[] = [
            {key: 'data', label: __('aaxis.ontology.entity_manager.view_data'), icon: 'fa-external-link'}
        ];
        if (options.canUpdate) {
            actions.push({key: 'edit', label: __('aaxis.common.grid.edit'), icon: 'fa-pencil'});
        }
        // The DWL playground is read-only (it evaluates, never writes), so viewing the page is
        // enough for it.
        const more: GridAction[] = [{key: 'dwl', label: __('aaxis.ontology.dwl.action'), badge: 'dwl'}];
        if (options.canDelete) {
            // Clean-up erases records and keeps the entity. Disabled when there is nothing stored to
            // erase: no records, or an OroCommerce (internal-system) entity, whose data is its own
            // table (its record count is that table's size).
            more.push(
                {
                    key: 'purge', label: __('aaxis.ontology.entity_manager.purge_title'), icon: 'fa-eraser',
                    variant: 'danger',
                    disabled: (row: EntityRecord) => !row.recordCount || this.isInternal(String(row.systemId ?? '')),
                    disabledTitle: __('aaxis.ontology.entity_manager.purge_empty')
                },
                {key: 'delete', label: __('aaxis.common.grid.delete'), icon: 'fa-trash-o', variant: 'danger'}
            );
        }
        actions.push({key: 'more', label: __('aaxis.ontology.entity_manager.more_actions'), menu: more});

        this.grid = new DataGrid({
            columns: [
                {
                    key: 'name', label: __('aaxis.ontology.entity.name.label'), type: 'text',
                    // Internal-system entities store the OroCommerce class as `name`; show its label.
                    render: (row: EntityRecord) => row.displayName || row.name
                },
                {key: 'systemName', label: __('aaxis.ontology.entity.system.label'), type: 'text'},
                {key: 'uniqueAttribute', label: __('aaxis.ontology.entity.unique_attribute.label'), type: 'text'},
                {
                    key: 'attributeCount',
                    label: __('aaxis.ontology.entity_attribute.entity_plural_label'),
                    type: 'number',
                    width: '120px',
                    render: (row: EntityRecord) => this.renderAttributesCell(row)
                },
                {key: 'recordCount', label: __('aaxis.ontology.entity.record_count.label'), type: 'number', width: '110px'},
                {key: 'flowCount', label: __('aaxis.ontology.entity.flow_count.label'), type: 'number', width: '110px'},
                {key: 'enabled', label: __('aaxis.ontology.entity.enabled.label'), type: 'boolean', width: '120px'}
            ],
            actions,
            gridKey: 'ontology-entity',
            urlState: true,
            preferencesUrl: routing.generate('aaxis_common_grid_preference_get', {gridKey: 'ontology-entity'}),
            emptyText: __('aaxis.ontology.entity_manager.empty'),
            onAction: (action, row, event) => this.onAction(action, row as EntityRecord, event)
        });
        this.grid.mount(this.$el.find('[data-role="list"]'));

        this.$el.on('click.aaxisOntologyEntity', '[data-role="add"]', this.onAdd.bind(this));
        this.$el.on('click.aaxisOntologyEntity', '[data-role="export"]', (e: any) => {
            e.preventDefault();
            this.openExport();
        });
        bindGridToolbar(this.$el, 'aaxisOntologyEntity', () => this.load(), () => this.grid);

        this.load();
    }

    private load(): void {
        this.setBusy(true);
        this.grid.setFetching(true);
        fetch(routing.generate('aaxis_ontology_entity_list'), {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: {entities: EntityRecord[]; systems: SystemOption[]; datatypes: SelectOption[]}) => {
                this.applySystems(data.systems || []);
                this.datatypes = data.datatypes || [];
                this.records = data.entities || [];
                this.grid.setRows(this.records);
                this.applySystemFromUrl();
            })
            .catch(() => messenger.notificationFlashMessage('error', __('aaxis.ontology.entity_manager.load_error')))
            .finally(() => {
                this.setBusy(false);
                this.grid.setFetching(false);
            });
    }

    /** Takes a fresh systems list: the System picker's options and which ones are external. */
    private applySystems(systems: SystemOption[]): void {
        this.systems = systems.map(s => ({value: String(s.id), label: s.name}));
        this.systemExternalById = {};
        systems.forEach(s => {
            this.systemExternalById[String(s.id)] = s.external !== false;
        });
    }

    /**
     * The System picker's refresh: re-reads the systems (through the entity list this page already
     * reads — no extra permission needed), keeping the page's own copy in step for later rebuilds.
     */
    private reloadSystems(): Promise<SelectOption[]> {
        return fetch(routing.generate('aaxis_ontology_entity_list'), {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: {systems?: SystemOption[]}) => {
                this.applySystems(data.systems || []);
                return this.systems;
            })
            .catch((error: unknown) => {
                messenger.notificationFlashMessage('error', __('aaxis.ontology.entity_manager.load_error'));
                throw error;
            });
    }

    /**
     * "Add new system…" (the flow editor's "Add new connector…"): the Systems page opens in a NEW
     * browser tab with its create form; on this window's next focus the list is reloaded and the new
     * system is picked when exactly one appeared.
     */
    private addSystem(api: SelectPickerApi): void {
        const known = new Set(api.values());
        window.open(String(this.systemCreateUrl), '_blank');
        $(window).off('focus.aaxisEntitySystemAdd').one('focus.aaxisEntitySystemAdd', () => {
            void api.refresh().then(() => {
                const fresh = api.values().filter(value => !known.has(value));
                if (fresh.length === 1) {
                    api.pick(fresh[0]);
                }
            });
        });
    }

    /**
     * Honours `?system=<name>` (the Systems page's "View entities" action links here) by
     * pre-applying it as the systemName column's filter. Applied once, after the first load, so a
     * Refresh doesn't re-impose a filter the user cleared — same contract as the Data View's
     * `?entity=`.
     */
    private applySystemFromUrl(): void {
        if (this.systemFilterApplied) {
            return;
        }
        this.systemFilterApplied = true;
        const system = takeQueryParam('system');
        if (system !== null) {
            this.grid.setFilter('systemName', {operator: 'equals', value: system});
        }
    }

    private renderAttributesCell(row: EntityRecord): any {
        return $('<span/>', {'class': 'aaxis-attr-cell', text: String(row.attributeCount || 0)});
    }

    private onAction(action: string, row: EntityRecord, event?: MouseEvent): void {
        if (action === 'edit') {
            this.openForm(row);
        } else if (action === 'delete') {
            this.remove(row);
        } else if (action === 'dwl') {
            this.openDwlPlayground(row);
        } else if (action === 'data') {
            this.openDataView(row, event);
        } else if (action === 'purge') {
            this.openErase(row);
        }
    }

    /**
     * "Erase": all of the entity's stored records, or those matching one attribute comparison,
     * counted and previewable before anything goes ({@see EraseRecordsDialog}). The filter offers
     * the unique attribute first, then the configured attributes alphabetically.
     */
    private openErase(entity: EntityRecord): void {
        const names = (entity.attributes || []).map(a => a.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
        const unique = entity.uniqueAttribute || '';
        new EraseRecordsDialog({
            entityId: entity.id,
            entityLabel: entity.displayName || entity.name,
            attributes: unique ? [unique, ...names.filter(n => n !== unique)] : names,
            onErased: () => this.load()
        }).open();
    }

    /**
     * Opens the Data View pre-filtered to this entity. The name (not the id) is passed because that
     * is what the Data View grid's `entity` column holds — the page turns it into a column filter.
     */
    private openDataView(row: EntityRecord, event?: MouseEvent): void {
        const url = routing.generate('aaxis_ontology_data_view')
            + '?entity=' + encodeURIComponent(String(row.name || ''));
        navigateTo(url, event); // cmd/ctrl+click opens the filtered Data View in a new tab
    }

    /** Opens the DataWeave playground over this entity's stored records. */
    private openDwlPlayground(row: EntityRecord): void {
        new DwlPlayground({
            entityId: row.id,
            entityLabel: row.displayName || row.name
        }).open();
    }

    /** "Export…": one entity's records, chosen attributes only, to a file ({@see ExportRecordsDialog}). */
    private openExport(): void {
        new ExportRecordsDialog({entities: this.records, systems: this.systems}).open();
    }

    private onAdd(): void {
        this.openForm(null);
    }

    private openForm(entity: EntityRecord | null): void {
        this.formAdded = new Set();
        this.formEntityId = entity ? entity.id : null;
        // What an internal entity has decided on: its attributes plus the fields it hid.
        this.formKnown = new Set([
            ...(entity?.attributes || []).map(a => a.name),
            ...(entity?.hiddenAttributes || [])
        ]);
        const values: Record<string, any> = entity
            ? {
                name: entity.name, systemId: String(entity.systemId ?? ''),
                uniqueAttribute: entity.uniqueAttribute ?? '', enabled: entity.enabled,
                storageMode: entity.storageMode || 'default',
                attributes: (entity.attributes || []).map(a => ({...a, enabled: a.enabled !== false}))
            }
            : {enabled: true, storageMode: 'default', attributes: []};

        const modal = this.openModal(entity, values);
        // Editing an internal-system entity: the form opens at once and WAITS — visibly — for the
        // OroCommerce entity list and this entity's fields, then fills its comboboxes.
        const systemId = String(values.systemId ?? '');
        const name = String(values.name ?? '');
        if (systemId !== '' && this.isInternal(systemId) && this.internalDataPending(name)) {
            modal.busy(__('aaxis.ontology.entity_manager.loading_entity'));
            this.ensureInternalData(name)
                .then(error => {
                    modal.rebuild(this.buildFields(values), values);
                    if (error) {
                        modal.showError(error);
                    }
                })
                .finally(() => modal.busy(null));
        }
    }

    private openModal(entity: EntityRecord | null, values: Record<string, any>): RecordFormModal {
        const modal = new RecordFormModal({
            title: entity
                ? __('aaxis.ontology.entity_manager.edit_title')
                : __('aaxis.ontology.entity_manager.create_title'),
            width: '840px',
            subtitle: entity
                ? __('aaxis.ontology.entity_manager.edit_subtitle')
                : __('aaxis.ontology.entity_manager.create_subtitle'),
            fields: this.buildFields(values),
            values,
            onFieldChange: ctx => this.onFieldChange(ctx),
            onSubmit: vals => this.save(entity, vals)
        });
        modal.open();
        return modal;
    }

    /**
     * The Storage dropdown: Use Default (the project setting) and Always DB; Always Bucket only
     * while the project keeps entity data on the bucket — or when this entity already has it, so
     * its value still shows (and is kept) after the setting was turned off.
     */
    private storageOptions(current: string): SelectOption[] {
        const options: SelectOption[] = [
            {value: 'default', label: __('aaxis.ontology.entity.storage_mode.default')},
            {value: 'db', label: __('aaxis.ontology.entity.storage_mode.db')}
        ];
        if (this.opts.bucketForEntityData || current === 'bucket') {
            options.push({value: 'bucket', label: __('aaxis.ontology.entity.storage_mode.bucket')});
        }
        return options;
    }

    /**
     * Builds the form schema for the current values. When the selected system is internal
     * (external = false), the entity Name and each attribute Name become comboboxes constrained to
     * the real OroCommerce entity model; otherwise they are free-text inputs (the original UI).
     */
    private buildFields(values: Record<string, any>): FormField[] {
        const systemId = String(values.systemId ?? '');
        const internal = systemId !== '' && this.isInternal(systemId);
        const entityName = String(values.name ?? '');

        const nameField: FormField = internal
            ? {
                key: 'name', label: __('aaxis.ontology.entity.name.label'), type: 'select',
                required: true, options: this.entityOptions(entityName, systemId), row: 'identity', width: '50%'
            }
            : {
                key: 'name', label: __('aaxis.ontology.entity.name.label'), type: 'text',
                required: true, placeholder: __('aaxis.ontology.entity_manager.name_placeholder'),
                row: 'identity', width: '50%'
            };

        const attrNameField: FormField = internal
            ? {
                key: 'name', label: __('aaxis.ontology.entity_attribute.name.label'), type: 'select',
                required: true, options: this.fieldOptions(entityName, values.attributes)
            }
            : {key: 'name', label: __('aaxis.ontology.entity_attribute.name.label'), type: 'text', required: true};
        // An internal entity's unique attribute is one of the Oro entity's UNIQUE fields.
        const uniqueField: FormField = internal
            ? {
                key: 'uniqueAttribute', label: __('aaxis.ontology.entity.unique_attribute.label'), type: 'select',
                required: true, options: this.uniqueOptions(entityName, String(values.uniqueAttribute ?? '')),
                row: 'settings', width: '50%'
            }
            : {
                key: 'uniqueAttribute', label: __('aaxis.ontology.entity.unique_attribute.label'), type: 'text',
                required: true, placeholder: __('aaxis.ontology.entity_manager.unique_attribute_placeholder'),
                row: 'settings', width: '50%'
            };

        // Row 1: System | Name (50/50). Row 2: Unique attribute | Enabled | Storage (50/15/35 —
        // the switch centers on the inputs' line). Then the attributes, whose ROWS alone scroll
        // (`fill`): everything above, the "Attributes" title and the Add attribute button stay in
        // view. Storage is disabled for internal systems: their records are the Oro tables.
        return [
            {
                // A type-to-filter picker (like the flow editor's connector picker): "Add new
                // system…" when the user may create one, and a refresh beside it.
                key: 'systemId', label: __('aaxis.ontology.entity.system.label'), type: 'select',
                required: true, options: this.systems, row: 'identity', width: '50%',
                picker: {
                    placeholder: __('aaxis.ontology.entity_manager.system_filter_placeholder'),
                    refresh: () => this.reloadSystems(),
                    ...(this.systemCreateUrl
                        ? {addNew: {label: __('aaxis.ontology.entity_manager.system_add'), onAdd: (api: SelectPickerApi) => this.addSystem(api)}}
                        : {})
                }
            },
            nameField,
            uniqueField,
            {key: 'enabled', label: __('aaxis.ontology.entity.enabled.label'), type: 'boolean', row: 'settings', width: '15%'},
            {
                key: 'storageMode', label: __('aaxis.ontology.entity.storage_mode.label'), type: 'select',
                options: this.storageOptions(String(values.storageMode ?? 'default')), disabled: internal,
                hint: __('aaxis.ontology.entity.storage_mode.hint'), row: 'settings', width: '35%'
            },
            {
                key: 'attributes',
                label: __('aaxis.ontology.entity_attribute.entity_plural_label'),
                type: 'collection',
                fill: true,
                addLabel: __('aaxis.ontology.entity_manager.add_attribute'),
                // An internal entity's attributes MIRROR the Oro entity: shown, not edited — a row
                // can only be removed (hidden from the ontology) — and refreshed from it.
                ...(internal
                    ? {
                        readonly: true,
                        hint: __('aaxis.ontology.entity_manager.internal_attributes_hint'),
                        rowClass: (row: Record<string, any>) => (this.formAdded.has(String(row.name ?? '')) ? 'aaxis-rfm__collection-row--new' : null),
                        reload: {
                            label: __('aaxis.ontology.entity_manager.refresh_attributes'),
                            load: (rows: Array<Record<string, any>>) => this.refreshAttributes(entityName, rows)
                        }
                    }
                    : {}),
                fields: [
                    attrNameField,
                    {key: 'datatype', label: __('aaxis.ontology.entity_attribute.datatype.label'), type: 'select', options: this.datatypes, width: '180px'},
                    {key: 'required', label: __('aaxis.ontology.entity_attribute.required.label'), type: 'boolean', width: '110px'},
                    // An internal entity's attribute can be switched OFF: it stays listed but is
                    // left out of every read (a relation reads as whole records, which can be big).
                    // The unique id is always read.
                    ...(internal
                        ? [{
                            key: 'enabled', label: __('aaxis.ontology.entity_attribute.enabled.label'), type: 'boolean' as const,
                            width: '100px', editable: true, dimsRow: true,
                            disabledWhen: (row: Record<string, any>) => String(row.name ?? '') === String(values.uniqueAttribute ?? '')
                        }]
                        : [])
                ]
            }
        ];
    }

    private onFieldChange(ctx: FieldChangeContext): void {
        // Within the attributes collection, the only change that matters is picking an Oro field as
        // the attribute Name → pre-fill that row's Data type from the field type. Nothing else in a
        // collection row re-shapes the form.
        if (ctx.collectionKey) {
            if (ctx.collectionKey === 'attributes' && ctx.key === 'name') {
                const datatype = this.datatypeForField(String(ctx.api.values().name ?? ''), String(ctx.value ?? ''));
                if (datatype) {
                    ctx.api.setRowValue('datatype', datatype);
                }
            }
            return;
        }

        const values = ctx.api.values();
        const systemId = String(values.systemId ?? '');
        const internal = systemId !== '' && this.isInternal(systemId);

        if (ctx.key === 'systemId') {
            // System changed → re-shape the form (free text ↔ the Oro entity's mirror).
            if (internal) {
                this.loadInternal(ctx, __('aaxis.ontology.entity_manager.loading_entities'));
            } else {
                ctx.api.rebuildFields(this.buildFields(values));
            }
        } else if (ctx.key === 'name' && internal) {
            // Entity picked within an internal system → its attributes come from the Oro entity.
            this.loadInternal(ctx, __('aaxis.ontology.entity_manager.loading_attributes'));
        } else if (ctx.key === 'uniqueAttribute' && internal) {
            // The unique id is always read: its row's Enabled switch turns on and locks.
            const unique = String(values.uniqueAttribute ?? '');
            const attributes = (values.attributes || []).map((row: Record<string, any>) => (
                String(row.name ?? '') === unique ? {...row, enabled: true} : row
            ));
            ctx.api.rebuildFields(this.buildFields({...values, attributes}), {attributes});
        }
    }

    /**
     * Reads what the internal form needs (the Oro entity list, the picked entity's fields) — the
     * form saying what it waits for when that takes a request — then mirrors the entity. A failed
     * read is told in the form's error box (and retried on the next pick).
     */
    private loadInternal(ctx: FieldChangeContext, message: string): void {
        const name = String(ctx.api.values().name ?? '');
        const pending = this.internalDataPending(name);
        if (pending) {
            ctx.api.busy(message);
        }
        this.ensureInternalData(name)
            .then(error => {
                this.mirrorOroEntity(ctx);
                ctx.api.showError(error || '');
            })
            .finally(() => {
                if (pending) {
                    ctx.api.busy(null);
                }
            });
    }

    /** Whether {@see ensureInternalData} will have to ask the server (so the form shows it waits). */
    private internalDataPending(entityName: string): boolean {
        if (this.oroEntities === null) {
            return true;
        }
        return entityName !== '' && this.oroEntities.some(e => e.value === entityName) && !this.oroDefinitions[entityName];
    }

    /**
     * Fills an internal entity's form from the picked Oro entity: EVERY readable field becomes an
     * attribute (the user may remove some), and the unique attribute defaults to its first unique
     * field (the identifier) unless the current one is unique too. No Oro entity picked yet: no
     * attributes.
     */
    private mirrorOroEntity(ctx: FieldChangeContext): void {
        const values = ctx.api.values();
        const definition = this.oroDefinitions[String(values.name ?? '')];
        const rows = definition ? definition.readable.map(field => this.attributeRow(field)) : [];
        this.formKnown = new Set(rows.map(row => row.name));
        this.formAdded = new Set();
        const unique = definition?.unique || [];
        const current = String(values.uniqueAttribute ?? '');
        const uniqueAttribute = unique.includes(current) ? current : (unique[0] || '');
        ctx.api.rebuildFields(this.buildFields({...values, uniqueAttribute, attributes: rows}), {uniqueAttribute, attributes: rows});
    }

    /** An Oro field as a mirrored attribute row (its datatype mapped; required only for the unique id, server-side). */
    private attributeRow(field: OroField): AttributeRow {
        return {name: field.value, datatype: field.datatype, required: false, enabled: true};
    }

    /**
     * The attribute list's Refresh: re-reads the Oro entity, keeps the rows whose field still
     * exists (datatype as the entity says now), drops the others, and appends the readable fields
     * this form has not decided on yet — fields the user removed stay out. The new ones are
     * highlighted until the form is submitted, and the result is told beside the button.
     */
    private refreshAttributes(entityClass: string, rows: Array<Record<string, any>>): Promise<ReloadResult> {
        if (!entityClass) {
            return Promise.resolve({rows});
        }
        return this.ensureOroDefinition(entityClass, true).then(definition => {
            if (definition === null) {
                throw new Error(__('aaxis.ontology.entity_manager.refresh_attributes_error'));
            }
            const byName = new Map(definition.readable.map(field => [field.value, field]));
            const known = this.formKnown || new Set<string>();
            const kept: Array<Record<string, any>> = rows
                .filter(row => byName.has(String(row.name)))
                .map(row => ({...row, datatype: byName.get(String(row.name))!.datatype}));
            const keptNames = new Set(kept.map(row => String(row.name)));
            const added = definition.readable
                .filter(field => !known.has(field.value) && !keptNames.has(field.value))
                .map(field => this.attributeRow(field));
            this.formKnown = new Set(byName.keys());
            added.forEach(row => this.formAdded.add(row.name));
            const removed = rows.length - kept.length;
            const parts = [added.length
                ? __('aaxis.ontology.entity_manager.refresh_found', {count: String(added.length)})
                : __('aaxis.ontology.entity_manager.refresh_none')];
            if (removed > 0) {
                parts.push(__('aaxis.ontology.entity_manager.refresh_removed', {count: String(removed)}));
            }
            return {rows: [...kept, ...added], message: parts.join(' ')};
        });
    }

    private isInternal(systemId: string): boolean {
        return this.systemExternalById[systemId] === false;
    }

    /**
     * Loads the data needed to render the internal-system comboboxes: the entity list and (when an
     * entity is selected) its fields. Resolves the message to show when a read failed, else null.
     */
    private ensureInternalData(entityName: string): Promise<string | null> {
        return this.ensureOroEntities().then(ok => {
            if (!ok) {
                return __('aaxis.ontology.entity_manager.oro_entities_load_error');
            }
            if (entityName && (this.oroEntities || []).some(e => e.value === entityName)) {
                return this.ensureOroDefinition(entityName)
                    .then(definition => (definition === null ? __('aaxis.ontology.entity_manager.oro_fields_load_error') : null));
            }
            return null;
        });
    }

    /** The OroCommerce entity list, read once; a failed read is NOT cached (the next pick retries). */
    private ensureOroEntities(): Promise<boolean> {
        if (this.oroEntities !== null) {
            return Promise.resolve(true);
        }
        return fetch(routing.generate('aaxis_ontology_entity_oro_entities'), {credentials: 'same-origin'})
            .then(r => {
                if (!r.ok) {
                    throw new Error('HTTP ' + r.status);
                }
                return r.json();
            })
            .then((data: {entities: SelectOption[]}) => {
                this.oroEntities = data.entities || [];
                return true;
            })
            .catch(() => false);
    }

    /**
     * What an Oro entity offers, cached per class; `fresh` reads it again (the Refresh button). A
     * failed read is not cached: it resolves null (and a cached one stays as it was).
     */
    private ensureOroDefinition(entityClass: string, fresh = false): Promise<OroDefinition | null> {
        if (!fresh && this.oroDefinitions[entityClass]) {
            return Promise.resolve(this.oroDefinitions[entityClass]);
        }
        return fetch(routing.generate('aaxis_ontology_entity_oro_fields', {entity: entityClass}), {credentials: 'same-origin'})
            .then(r => {
                if (!r.ok) {
                    throw new Error('HTTP ' + r.status);
                }
                return r.json();
            })
            .then((data: Partial<OroDefinition>) => {
                const definition: OroDefinition = {
                    fields: data.fields || [], readable: data.readable || [], unique: data.unique || [], modified: !!data.modified
                };
                this.oroDefinitions[entityClass] = definition;
                return definition;
            })
            .catch(() => null);
    }

    /**
     * Options for the internal entity Name combobox: the Oro entities this system does not have
     * yet (the edited entity's own one stays), a placeholder, and an unknown current value kept.
     */
    private entityOptions(current: string, systemId: string): SelectOption[] {
        const taken = new Set(this.records
            .filter(r => r.id !== this.formEntityId && String(r.systemId ?? '') === systemId)
            .map(r => r.name));
        const options: SelectOption[] = [{value: '', label: __('aaxis.ontology.entity_manager.entity_select_placeholder')}];
        (this.oroEntities || []).forEach(e => {
            if (!taken.has(e.value) || e.value === current) {
                options.push(e);
            }
        });
        if (current && !options.some(o => o.value === current)) {
            options.push({value: current, label: current});
        }
        return options;
    }

    /** An Oro field as an option: "Label (name)", or the bare name when Oro gives no other label. */
    private static fieldLabel(field: OroField): string {
        return field.label && field.label !== field.value ? `${field.label} (${field.value})` : field.value;
    }

    /**
     * Options for the internal entity's Unique attribute: its unique fields (labelled), a current
     * value that is not one of them kept (entities saved before the rule), and a placeholder.
     */
    private uniqueOptions(entityName: string, current: string): SelectOption[] {
        const definition = this.oroDefinitions[entityName];
        const labels = new Map((definition?.fields || []).map(field => [field.value, OntologyEntityComponent.fieldLabel(field)]));
        const options: SelectOption[] = [{value: '', label: __('aaxis.ontology.entity_manager.unique_attribute_choose')}];
        (definition?.unique || []).forEach(name => options.push({value: name, label: labels.get(name) || name}));
        if (current && !options.some(o => o.value === current)) {
            options.push({value: current, label: current});
        }
        return options;
    }

    /** Options for an internal attribute Name (shown read-only): the entity's fields, plus any
     *  existing attribute names not (any longer) present in the model. */
    private fieldOptions(entityName: string, attributes: any): SelectOption[] {
        const options: SelectOption[] = [{value: '', label: __('aaxis.ontology.entity_manager.field_select_placeholder')}];
        (this.oroDefinitions[entityName]?.fields || []).forEach(f => options.push({value: f.value, label: OntologyEntityComponent.fieldLabel(f)}));
        (Array.isArray(attributes) ? attributes : []).forEach((a: any) => {
            const name = String(a?.name || '');
            if (name && !options.some(o => o.value === name)) {
                options.push({value: name, label: name});
            }
        });
        return options;
    }

    private datatypeForField(entityName: string, fieldName: string): string | null {
        const field = (this.oroDefinitions[entityName]?.fields || []).find(f => f.value === fieldName);
        return field ? field.datatype : null;
    }

    private save(entity: EntityRecord | null, values: Record<string, any>): Promise<void> {
        // The unique id is extracted by a flat top-level key lookup on upsert, so a dotted/nested
        // (or array) path can never resolve — reject it up front instead of at every upsert.
        if (String(values.uniqueAttribute ?? '').includes('.')) {
            return Promise.reject(new Error(__('aaxis.ontology.entity_manager.unique_attribute_no_dots')));
        }

        // Names are unique per system: refuse a taken one at once (the server refuses it too).
        const systemNumber = values.systemId ? Number(values.systemId) : null;
        const name = String(values.name ?? '').trim();
        if (this.records.some(r => r.id !== entity?.id && (r.systemId ?? null) === systemNumber && r.name === name)) {
            return Promise.reject(new Error(__('aaxis.ontology.entity_manager.name_taken')));
        }

        const url = entity === null
            ? routing.generate('aaxis_ontology_entity_api_create')
            : routing.generate('aaxis_ontology_entity_api_update', {id: entity.id});

        // An internal entity hides the fields it decided on that are no longer rows, and its
        // attributes can be switched off (external ones are always on).
        const internal = this.isInternal(String(values.systemId ?? ''));
        const attributes = (values.attributes || []).map((a: any) => ({
            name: a.name,
            datatype: a.datatype || 'undefined',
            required: !!a.required,
            enabled: internal ? a.enabled !== false : true
        }));
        const rowNames = new Set(attributes.map((a: AttributeRow) => a.name));
        const hiddenAttributes = internal ? Array.from(this.formKnown || []).filter(name => !rowNames.has(name)) : [];

        return apiFetch(url, entity === null ? 'POST' : 'PUT', {
            name: values.name,
            systemId: values.systemId ? Number(values.systemId) : null,
            uniqueAttribute: values.uniqueAttribute,
            enabled: !!values.enabled,
            storageMode: values.storageMode || 'default',
            attributes,
            hiddenAttributes
        }).then(res => {
            if (!res.ok || !res.data?.success) {
                throw new Error(res.data?.message || __('aaxis.ontology.entity_manager.save_error'));
            }
            messenger.notificationFlashMessage('success', __('aaxis.ontology.entity_manager.saved'));
            this.load();
        });
    }

    private remove(entity: EntityRecord): void {
        const internal = entity.systemId != null && this.isInternal(String(entity.systemId));
        const dialog = new Dialog({title: __('aaxis.ontology.entity_manager.delete_title'), width: '520px'});
        const $content = dialog.open();

        const $body = $('<div/>', {'class': 'aaxis-ontology-confirm'});
        $body.append($('<p/>', {
            'class': 'aaxis-ontology-confirm__q',
            text: __('aaxis.ontology.entity_manager.confirm_delete', {name: entity.displayName || entity.name})
        }));

        if (internal) {
            // The OroCommerce data is untouched; only the ontology mapping (and any flow that
            // references it) is affected.
            $body.append($('<p/>', {text: __('aaxis.ontology.entity_manager.delete_internal_data_note')}));
        } else {
            $body.append($('<p/>', {
                'class': 'aaxis-ontology-confirm__danger',
                text: __('aaxis.ontology.entity_manager.delete_external_data_warning', {count: String(entity.recordCount || 0)})
            }));
        }
        $body.append($('<p/>', {
            'class': 'aaxis-ontology-confirm__danger',
            text: __('aaxis.ontology.entity_manager.delete_flows_warning')
        }));

        const $actions = $('<div/>', {'class': 'aaxis-ontology-confirm__actions'});
        const $cancel = $('<button/>', {type: 'button', 'class': 'btn', text: __('Cancel')});
        const $confirm = $('<button/>', {type: 'button', 'class': 'btn aaxis-ontology-confirm__delete', text: __('aaxis.common.grid.delete')});
        $actions.append($cancel, $confirm);
        $body.append($actions);
        $content.append($body);

        $cancel.on('click', () => dialog.close());
        $confirm.on('click', () => {
            // The delete goes to the server: the button says so until it answers.
            $confirm.prop('disabled', true).attr('aria-busy', 'true')
                .prepend($('<span/>', {'class': 'fa fa-spinner fa-spin aaxis-ontology-confirm__spinner', 'aria-hidden': 'true'}));
            this.doDelete(entity, () => dialog.close());
        });
    }

    private doDelete(entity: EntityRecord, done: () => void): void {
        this.setBusy(true);
        apiFetch(routing.generate('aaxis_ontology_entity_delete', {id: entity.id}), 'DELETE')
            .then(res => {
                if (!res.ok || !res.data?.successful) {
                    messenger.notificationFlashMessage('error', res.data?.message || __('aaxis.ontology.entity_manager.delete_error'));
                    return;
                }
                messenger.notificationFlashMessage('success', __('aaxis.ontology.entity_manager.deleted'));
                this.load();
            })
            .catch(() => messenger.notificationFlashMessage('error', __('aaxis.ontology.entity_manager.delete_error')))
            .finally(() => {
                this.setBusy(false);
                done();
            });
    }

    private setBusy(busy: boolean): void {
        setRefreshBusy(this.$el, busy);
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.$el.off('.aaxisOntologyEntity');
        if (this.grid) {
            this.grid.dispose();
        }
        super.dispose();
    }
}

export default OntologyEntityComponent;
