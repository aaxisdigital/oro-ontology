import $ from 'jquery';
import __ from 'orotranslation/js/translator';
import routing from 'routing';
import messenger from 'oroui/js/messenger';
import Dialog from 'aaxiscommon/js/app/widgets/dialog';
import {csrfToken} from '../components/component-support';

/** An entity the dialog can export (the Entities grid's rows). */
export interface ExportEntity {
    id: number;
    name: string;
    displayName?: string;
    systemId: number | null;
    systemName: string | null;
    uniqueAttribute: string | null;
    /** What a read can address: the attributes offered (the unique one need not be among them). */
    readerAttributes?: string[];
    /** Whether records can be filtered by their last change. */
    canFilterModified?: boolean;
}

export interface ExportSystem {
    value: string;
    label: string;
}

export interface ExportRecordsOptions {
    entities: ExportEntity[];
    systems: ExportSystem[];
}

type Format = 'json' | 'csv' | 'xlsx';
type FilterMode = 'all' | 'rows' | 'since';

const FORMATS: Array<{value: Format; mime: string}> = [
    {value: 'json', mime: 'application/json'},
    {value: 'csv', mime: 'text/csv'},
    {value: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}
];

const t = (key: string, params?: Record<string, unknown>): string => __('aaxis.ontology.export.' + key, params);

/** Bytes as the progress line shows them. */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** The file name a `Content-Disposition` header gives (the plain `filename=` form), or null. */
export function dispositionFileName(header: string | null): string | null {
    const match = /filename="?([^";]+)"?/i.exec(header || '');

    return match ? match[1].trim() : null;
}

/**
 * The Entities page's "Export…": one entity's records, chosen attributes only, to a JSON, CSV or
 * Excel file. System and entity sit on one row — the entity a type-to-filter box, narrowed by the
 * optional system — then the entity's attributes as a checklist (the unique id always written,
 * at least one more needed), the optional filter — the N most recently changed records, or those
 * changed after a date and time, which applies on OK (Enter) and reverts on Cancel (Escape) —
 * and the format. The count of records to write shows above Cancel / Export and follows every
 * change.
 *
 * Export streams the server's answer straight to the file where the browser lets the page write
 * one (File System Access API: the save dialog opens first, on the click), else collects it and
 * downloads it; a progress line counts the bytes meanwhile.
 */
export default class ExportRecordsDialog {
    private readonly opts: ExportRecordsOptions;
    private dialog: Dialog | null = null;
    private $root: any = null;
    private entity: ExportEntity | null = null;
    private chosen = new Set<string>();
    private total: number | null = null;
    private generation = 0;
    private debounce: number | null = null;
    private exporting = false;
    /** The "changed after" value the count and the export use: the box's value once confirmed. */
    private since = '';

    constructor(options: ExportRecordsOptions) {
        this.opts = options;
    }

    open(): void {
        this.dialog = new Dialog({
            title: t('title'),
            width: '640px',
            onClose: () => this.cleanUp()
        });
        const $content = this.dialog.open();
        this.$root = this.build();
        $content.append(this.$root);
        this.renderEntityList();
        this.recount(false);
        // The system first: the entity list opens only once its box gets the focus.
        this.part('system').trigger('focus');
    }

    private part(role: string): any {
        return this.$root.find(`[data-role="export-${role}"]`);
    }

    private build(): any {
        const $system = $('<select/>', {'class': 'form-control no-uniform', 'data-role': 'export-system', 'aria-label': t('system')})
            .append($('<option/>', {value: '', text: t('system_all')}));
        this.opts.systems.forEach(system => $system.append($('<option/>', {value: system.value, text: system.label})));
        const $filter = $('<input/>', {
            type: 'text', 'class': 'form-control', 'data-role': 'export-entity-filter', autocomplete: 'off',
            placeholder: t('entity_placeholder'), 'aria-label': t('entity'), role: 'combobox', 'aria-expanded': 'false'
        });
        const field = (label: string, $control: any, extra = ''): any => $('<div/>', {'class': 'aaxis-export__field ' + extra}).append(
            $('<label/>', {'class': 'aaxis-export__label', text: label}), $control
        );
        const $formats = $('<div/>', {'class': 'aaxis-export__formats', role: 'radiogroup', 'aria-label': t('format')});
        FORMATS.forEach((format, index) => $formats.append($('<label/>', {'class': 'aaxis-export__format'}).append(
            $('<input/>', {type: 'radio', name: 'aaxis-export-format', value: format.value, 'data-role': 'export-format', checked: index === 0}),
            $('<span/>', {text: ' ' + t('format_' + format.value)})
        )));
        const $mode = $('<select/>', {'class': 'form-control no-uniform', 'data-role': 'export-mode', 'aria-label': t('filter')}).append(
            $('<option/>', {value: 'all', text: t('filter_all')}),
            $('<option/>', {value: 'rows', text: t('filter_rows')}),
            $('<option/>', {value: 'since', text: t('filter_since')})
        );

        const $root = $('<div/>', {'class': 'aaxis-export'}).append(
            $('<div/>', {'class': 'aaxis-export__row'}).append(
                field(t('system'), $system, 'aaxis-export__field--system'),
                field(t('entity'), $('<div/>', {'class': 'aaxis-export__combo'}).append(
                    $filter,
                    $('<div/>', {'class': 'aaxis-export__options', 'data-role': 'export-entity-list', role: 'listbox', hidden: true})
                ), 'aaxis-export__field--entity')
            ),
            $('<div/>', {'class': 'aaxis-export__attributes', 'data-role': 'export-attributes-section', hidden: true}).append(
                $('<div/>', {'class': 'aaxis-export__attributes-head'}).append(
                    $('<span/>', {'class': 'aaxis-export__label', text: t('attributes')}),
                    $('<span/>', {'class': 'aaxis-export__chosen', 'data-role': 'export-chosen'}),
                    $('<button/>', {type: 'button', 'class': 'btn btn-sm', 'data-role': 'export-all', text: t('select_all')}),
                    $('<button/>', {type: 'button', 'class': 'btn btn-sm', 'data-role': 'export-none', text: t('select_none')})
                ),
                $('<div/>', {'class': 'aaxis-export__checklist', 'data-role': 'export-attributes'})
            ),
            // The filter gets the whole row: its value box needs the room.
            $('<div/>', {'class': 'aaxis-export__row'}).append(
                field(t('filter'), $('<div/>', {'class': 'aaxis-export__filter'}).append(
                    $mode,
                    $('<input/>', {type: 'number', min: 1, step: 1, 'class': 'form-control', 'data-role': 'export-rows', 'aria-label': t('filter_rows'), hidden: true}),
                    $('<div/>', {'class': 'aaxis-export__since', 'data-role': 'export-since-box', hidden: true}).append(
                        $('<input/>', {type: 'datetime-local', 'class': 'form-control', 'data-role': 'export-since', 'aria-label': t('filter_since')}),
                        $('<button/>', {type: 'button', 'class': 'btn btn-sm btn-primary', 'data-role': 'export-since-ok', text: t('since_ok'), hidden: true}),
                        $('<button/>', {type: 'button', 'class': 'btn btn-sm', 'data-role': 'export-since-cancel', text: t('since_cancel'), hidden: true})
                    )
                ), 'aaxis-export__field--filter')
            ),
            $('<div/>', {'class': 'aaxis-export__row'}).append(
                field(t('format'), $formats, 'aaxis-export__field--format')
            ),
            $('<p/>', {'class': 'aaxis-export__total', 'data-role': 'export-total', 'aria-live': 'polite'}),
            $('<p/>', {'class': 'aaxis-export__error', 'data-role': 'export-error', hidden: true}),
            $('<div/>', {'class': 'aaxis-ontology-confirm__actions'}).append(
                $('<button/>', {type: 'button', 'class': 'btn', 'data-role': 'export-cancel', text: __('Cancel')}),
                $('<button/>', {type: 'button', 'class': 'btn btn-primary', 'data-role': 'export-confirm', disabled: true}).append(
                    $('<span/>', {'class': 'fa fa-download', 'aria-hidden': 'true'}),
                    $('<span/>', {'data-role': 'export-confirm-label', text: ' ' + t('confirm')})
                )
            )
        );

        $system.on('change', () => {
            if (this.entity && $system.val() && String(this.entity.systemId) !== String($system.val())) {
                this.pickEntity(null);
            }
            this.renderEntityList();
        });
        $filter.on('focus', () => this.showEntityList(true));
        $filter.on('input', () => {
            this.showEntityList(true);
            this.renderEntityList();
        });
        $filter.on('blur', () => {
            this.showEntityList(false);
            $filter.val(this.entity ? this.entityLabel(this.entity) : '');
        });
        $filter.on('keydown', (e: any) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const first = this.matchingEntities()[0];
                if (first) {
                    this.pickEntity(first);
                    $filter.trigger('blur');
                }
            } else if (e.key === 'Escape' && !$root.find('[data-role="export-entity-list"]').prop('hidden')) {
                e.stopPropagation(); // closes the list, not the dialog
                $filter.trigger('blur');
            }
        });
        // pointerdown, not click: the box's blur would hide the list before the click lands.
        $root.on('pointerdown', '[data-role="export-entity-option"]', (e: any) => {
            e.preventDefault();
            const entity = this.opts.entities.find(candidate => String(candidate.id) === String($(e.currentTarget).attr('data-entity-id')));
            this.pickEntity(entity || null);
            $filter.trigger('blur');
        });
        $root.on('change', '[data-role="export-attribute"]', (e: any) => {
            const name = String($(e.currentTarget).val());
            if ($(e.currentTarget).is(':checked')) {
                this.chosen.add(name);
            } else {
                this.chosen.delete(name);
            }
            this.sync();
        });
        $root.on('click', '[data-role="export-all"]', () => this.chooseAll(true));
        $root.on('click', '[data-role="export-none"]', () => this.chooseAll(false));
        $root.on('change', '[data-role="export-format"]', () => this.sync());
        $mode.on('change', () => this.filterChanged(false));
        $root.on('input', '[data-role="export-rows"]', () => this.filterChanged(true));
        // The date applies on OK (or Enter) and reverts on Cancel (or Escape): picking it in the
        // browser's calendar is not yet choosing it.
        $root.on('input change', '[data-role="export-since"]', () => this.syncSince());
        $root.on('click', '[data-role="export-since-ok"]', () => this.confirmSince(true));
        $root.on('click', '[data-role="export-since-cancel"]', () => this.confirmSince(false));
        $root.on('keydown', '[data-role="export-since"]', (e: any) => {
            if (e.key === 'Enter' || (e.key === 'Escape' && this.sincePending())) {
                e.preventDefault();
                e.stopPropagation(); // Escape cancels the date, not the dialog
                this.confirmSince(e.key === 'Enter');
            }
        });
        $root.on('click', '[data-role="export-cancel"]', () => this.dialog?.close());
        $root.on('click', '[data-role="export-confirm"]', () => {
            void this.exportNow();
        });

        return $root;
    }

    // --- entity ---------------------------------------------------------------------------------

    private entityLabel(entity: ExportEntity): string {
        return entity.displayName || entity.name;
    }

    /** The entities offered: of the chosen system, matching the typed text (unless it shows the pick). */
    private matchingEntities(): ExportEntity[] {
        const system = String(this.part('system').val() || '');
        const typed = String(this.part('entity-filter').val() || '').trim().toLowerCase();
        const query = this.entity && typed === this.entityLabel(this.entity).toLowerCase() ? '' : typed;

        return this.opts.entities
            .filter(entity => system === '' || String(entity.systemId) === system)
            .filter(entity => query === '' || this.entityLabel(entity).toLowerCase().includes(query)
                || entity.name.toLowerCase().includes(query) || (entity.systemName || '').toLowerCase().includes(query))
            .sort((a, b) => this.entityLabel(a).localeCompare(this.entityLabel(b)));
    }

    private showEntityList(show: boolean): void {
        this.part('entity-list').prop('hidden', !show);
        this.part('entity-filter').attr('aria-expanded', String(show));
    }

    private renderEntityList(): void {
        const $list = this.part('entity-list').empty();
        const showSystem = String(this.part('system').val() || '') === '';
        const matches = this.matchingEntities();
        matches.forEach(entity => $list.append($('<div/>', {
            'class': 'aaxis-export__option' + (entity.id === this.entity?.id ? ' is-selected' : ''),
            'data-role': 'export-entity-option', 'data-entity-id': String(entity.id), role: 'option',
            'aria-selected': String(entity.id === this.entity?.id)
        }).append(
            $('<span/>', {text: this.entityLabel(entity)}),
            showSystem && entity.systemName ? $('<span/>', {'class': 'aaxis-export__option-system', text: entity.systemName}) : ''
        )));
        if (!matches.length) {
            $list.append($('<div/>', {'class': 'aaxis-export__option is-empty', text: t('entity_none')}));
        }
    }

    /** Picks an entity (null = none): its attributes come in, every one chosen. */
    private pickEntity(entity: ExportEntity | null): void {
        this.entity = entity;
        this.chosen = new Set(entity ? this.attributes(entity).filter(name => name !== entity.uniqueAttribute) : []);
        this.part('entity-filter').val(entity ? this.entityLabel(entity) : '');
        // A date filter needs a modification time the entity keeps (read the mode BEFORE disabling
        // its option: a select whose chosen option is disabled reads as null).
        const unavailable = !!entity && entity.canFilterModified === false;
        if (unavailable && this.mode() === 'since') {
            this.part('mode').val('all');
            this.syncFilterInputs();
        }
        this.part('mode').find('option[value="since"]').prop('disabled', unavailable)
            .attr('title', unavailable ? t('filter_since_unavailable') : null);
        this.renderAttributes();
        this.renderEntityList();
        this.recount(false);
    }

    /** The unique attribute first, then the others in the entity's order. */
    private attributes(entity: ExportEntity): string[] {
        const unique = entity.uniqueAttribute || '';
        const others = (entity.readerAttributes || []).filter(name => name && name !== unique);

        return unique ? [unique, ...others] : others;
    }

    private renderAttributes(): void {
        const $list = this.part('attributes').empty();
        this.part('attributes-section').prop('hidden', this.entity === null);
        if (this.entity === null) {
            return;
        }
        const unique = this.entity.uniqueAttribute || '';
        this.attributes(this.entity).forEach(name => {
            const isUnique = name === unique;
            $list.append($('<label/>', {'class': 'aaxis-export__attribute' + (isUnique ? ' is-unique' : ''), title: name}).append(
                $('<input/>', {type: 'checkbox', value: name, 'data-role': 'export-attribute', checked: isUnique || this.chosen.has(name), disabled: isUnique}),
                $('<span/>', {'class': 'aaxis-export__attribute-name', text: ' ' + name}),
                isUnique ? $('<span/>', {'class': 'aaxis-export__unique', text: t('unique_id')}) : ''
            ));
        });
        if (this.attributes(this.entity).length <= (unique ? 1 : 0)) {
            $list.append($('<p/>', {'class': 'aaxis-export__empty', text: t('attributes_none')}));
        }
    }

    private chooseAll(on: boolean): void {
        if (this.entity === null) {
            return;
        }
        const unique = this.entity.uniqueAttribute;
        this.chosen = new Set(on ? this.attributes(this.entity).filter(name => name !== unique) : []);
        this.renderAttributes();
        this.sync();
    }

    // --- filter and count -----------------------------------------------------------------------

    private mode(): FilterMode {
        return String(this.part('mode').val() || 'all') as FilterMode;
    }

    private syncFilterInputs(): void {
        this.part('rows').prop('hidden', this.mode() !== 'rows');
        this.part('since-box').prop('hidden', this.mode() !== 'since');
    }

    /** Whether the date box holds a value not confirmed yet. */
    private sincePending(): boolean {
        return String(this.part('since').val() || '') !== this.since;
    }

    /** Shows OK / Cancel while the date box differs from the confirmed value. */
    private syncSince(): void {
        const pending = this.sincePending();
        this.part('since-ok').prop('hidden', !pending);
        this.part('since-cancel').prop('hidden', !pending);
        this.sync();
    }

    /** OK takes the box's date (and counts with it); Cancel puts the confirmed one back. */
    private confirmSince(ok: boolean): void {
        if (ok) {
            this.since = String(this.part('since').val() || '');
        } else {
            this.part('since').val(this.since);
        }
        this.syncSince();
        if (ok) {
            this.recount(false);
        }
    }

    private filterChanged(typed: boolean): void {
        this.syncFilterInputs();
        this.recount(typed);
    }

    /** The filter as the server takes it, or the reason it cannot be read yet. */
    private filter(): {limit?: number; since?: string} | {problem: string} {
        if (this.mode() === 'rows') {
            const rows = Number(String(this.part('rows').val() || '').trim());
            return Number.isInteger(rows) && rows >= 1 ? {limit: rows} : {problem: t('filter_rows_invalid')};
        }
        if (this.mode() === 'since') {
            // The CONFIRMED date: a LOCAL date-time, whose instant goes out in UTC.
            const raw = this.since;
            const at = raw === '' ? NaN : new Date(raw).getTime();
            return Number.isNaN(at) ? {problem: t('filter_since_invalid')} : {since: new Date(at).toISOString()};
        }
        return {};
    }

    /** Re-counts the records the export would write (typed values wait a moment). */
    private recount(debounced: boolean): void {
        if (this.debounce !== null) {
            window.clearTimeout(this.debounce);
            this.debounce = null;
        }
        const generation = ++this.generation;
        this.total = null;
        const filter = this.filter();
        if (this.entity === null || 'problem' in filter) {
            this.setTotal(this.entity === null ? t('choose_entity') : (filter as {problem: string}).problem, this.entity !== null);
            this.sync();
            return;
        }
        this.setTotal(t('counting'));
        this.sync();
        const entity = this.entity;
        const run = (): void => {
            this.debounce = null;
            const params: Record<string, unknown> = {id: entity.id};
            if ('limit' in filter) {
                params.limit = filter.limit;
            }
            if ('since' in filter) {
                params.since = filter.since;
            }
            fetch(routing.generate('aaxis_ontology_entity_export_count', params), {credentials: 'same-origin'})
                .then(r => r.json().then(data => ({ok: r.ok, data})))
                .then(({ok, data}) => {
                    if (generation !== this.generation) {
                        return;
                    }
                    if (!ok || !data?.success) {
                        this.setTotal(data?.message || t('count_error'), true);
                    } else {
                        this.total = Number(data.total) || 0;
                        this.setTotal(t('total', {count: this.total.toLocaleString()}));
                    }
                    this.sync();
                })
                .catch(() => {
                    if (generation === this.generation) {
                        this.setTotal(t('count_error'), true);
                        this.sync();
                    }
                });
        };
        if (debounced) {
            this.debounce = window.setTimeout(run, 350);
        } else {
            run();
        }
    }

    private setTotal(text: string, error = false): void {
        this.part('total').text(text).toggleClass('is-error', error);
    }

    // --- export ---------------------------------------------------------------------------------

    private format(): Format {
        return String(this.$root.find('[data-role="export-format"]:checked').val() || 'json') as Format;
    }

    /** Enables Export only for a complete selection: entity, ≥ 1 attribute besides the unique id, records. */
    private sync(): void {
        if (!this.$root) {
            return;
        }
        const others = this.chosen.size;
        this.part('chosen').text(this.entity ? t('chosen', {count: String(others)}) : '');
        const pending = this.mode() === 'since' && this.sincePending();
        const ready = this.entity !== null && others > 0 && this.total !== null && this.total > 0 && !this.exporting && !pending;
        let title: string | null = null;
        if (this.entity !== null && others === 0) {
            title = t('attributes_required');
        } else if (pending) {
            title = t('since_pending');
        }
        this.part('confirm').prop('disabled', !ready).attr('title', title);
    }

    private exportBody(): Record<string, unknown> {
        const filter = this.filter();
        const entity = this.entity!;

        return {
            format: this.format(),
            attributes: this.attributes(entity).filter(name => this.chosen.has(name)),
            ...('limit' in filter ? {limit: filter.limit} : {}),
            ...('since' in filter ? {since: filter.since} : {})
        };
    }

    /** A file name for the save dialog (the server names the download the same way). */
    private suggestedName(): string {
        const entity = this.entity!;
        const base = (entity.name.split('\\').pop() || 'records').replace(/[^A-Za-z0-9._-]+/g, '_');
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

        return `${base}_${stamp}.${this.format()}`;
    }

    private async exportNow(): Promise<void> {
        if (this.exporting || this.entity === null || this.part('confirm').prop('disabled')) {
            return;
        }
        const format = FORMATS.find(f => f.value === this.format())!;
        const fileName = this.suggestedName();
        let writable: any = null;
        const picker = (window as any).showSaveFilePicker;
        if (typeof picker === 'function') {
            try {
                // On the click itself: the browser opens its save dialog only inside a user gesture.
                const handle = await picker.call(window, {suggestedName: fileName, types: [{description: t('format_' + format.value), accept: {[format.mime]: [`.${format.value}`]}}]});
                writable = await handle.createWritable();
            } catch (error: any) {
                if (error?.name === 'AbortError') {
                    return; // the user cancelled the save dialog
                }
                writable = null; // no file access: download it instead
            }
        }

        this.setExporting(true);
        try {
            const response = await fetch(routing.generate('aaxis_ontology_entity_export', {id: this.entity.id}), {
                method: 'POST',
                credentials: 'same-origin',
                headers: {'Content-Type': 'application/json', 'X-CSRF-Header': csrfToken()},
                body: JSON.stringify(this.exportBody())
            });
            if (!response.ok) {
                const data = await response.json().catch(() => null);
                throw new Error(data?.message || t('export_error'));
            }
            const name = dispositionFileName(response.headers.get('Content-Disposition')) || fileName;
            await this.receive(response, writable, name);
            messenger.notificationFlashMessage('success', t('exported', {file: writable ? fileName : name}));
            this.dialog?.close();
        } catch (error: any) {
            if (writable) {
                await writable.abort?.().catch?.(() => undefined);
            }
            this.part('error').text(error?.message || t('export_error')).prop('hidden', false);
            this.setExporting(false);
        }
    }

    /** Reads the answer chunk by chunk: into the file, or into a Blob downloaded at the end. */
    private async receive(response: Response, writable: any, name: string): Promise<void> {
        const chunks: BlobPart[] = [];
        let bytes = 0;
        const reader = response.body?.getReader();
        if (reader) {
            for (;;) {
                const {done, value} = await reader.read();
                if (done) {
                    break;
                }
                bytes += value.byteLength;
                if (writable) {
                    await writable.write(value);
                } else {
                    chunks.push(value);
                }
                this.progress(bytes);
            }
        } else {
            const blob = await response.blob();
            bytes = blob.size;
            chunks.push(blob);
        }
        if (writable) {
            await writable.close();
            return;
        }
        const url = URL.createObjectURL(new Blob(chunks, {type: response.headers.get('Content-Type') || 'application/octet-stream'}));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    private progress(bytes: number): void {
        this.part('confirm-label').text(' ' + t('exporting', {size: formatBytes(bytes)}));
    }

    private setExporting(on: boolean): void {
        this.exporting = on;
        this.$root.find('input, select, button').not('[data-role="export-cancel"]').prop('disabled', on);
        this.part('confirm').find('.fa').toggleClass('fa-download', !on).toggleClass('fa-spinner fa-spin', on);
        this.part('confirm-label').text(' ' + (on ? t('exporting', {size: formatBytes(0)}) : t('confirm')));
        if (on) {
            this.part('error').prop('hidden', true);
        } else {
            // Give the controls their own rules back (the unique id stays locked, the date filter too).
            this.renderAttributes();
            this.pickEntityControls();
            this.sync();
        }
    }

    /** After an export failed: re-enables what setExporting(true) disabled, per the current entity. */
    private pickEntityControls(): void {
        const $since = this.part('mode').find('option[value="since"]');
        $since.prop('disabled', !!this.entity && this.entity.canFilterModified === false);
    }

    private cleanUp(): void {
        if (this.debounce !== null) {
            window.clearTimeout(this.debounce);
        }
        this.generation++;
        this.dialog = null;
    }
}
