import $ from 'jquery';
import __ from 'orotranslation/js/translator';
import routing from 'routing';
import messenger from 'oroui/js/messenger';
import Select2View from 'oroform/js/app/views/select2-view';
import 'jquery.select2';
import BaseComponent from 'oroui/js/app/components/base/component';
import DataGrid, {type GridPage, type GridQuery} from 'aaxiscommon/js/app/widgets/data-grid';
import Dialog from 'aaxiscommon/js/app/widgets/dialog';
import {apiFetch, bindGridToolbar, formatDateTime, setRefreshBusy, takeQueryParam} from './component-support';
import {escapeHtml, highlightJson, isPlainObject, pruneToDiff, renderVersionDiffHtml} from '../widgets/json-diff';
import {replaceTextUndoably} from '../widgets/text-edit';

/**
 * The versions dialog's "Wrap lines" choice — a viewing preference shared by every record and
 * remembered across visits (never part of any data). Storage refused (private mode, quota) just
 * falls back to the default: no wrapping.
 */
const WRAP_LINES_KEY = 'aaxis.ontology.dataView.wrapLines';

function wrapLinesPreferred(): boolean {
    try {
        return window.localStorage.getItem(WRAP_LINES_KEY) === '1';
    } catch {
        return false;
    }
}

function rememberWrapLines(on: boolean): void {
    try {
        window.localStorage.setItem(WRAP_LINES_KEY, on ? '1' : '0');
    } catch {
        // Storage refused: the choice lasts for this dialog only.
    }
}

interface OntologyDataViewOptions {
    _sourceElement: any;
    canCreate?: boolean;
}

interface DataRecord {
    id: number;
    system: string | null;
    entity: string | null;
    systemId: number | null;
    entityId: number | null;
    uniqueId: string | null;
    uuid: string | null;
    version: number | null;
    payload: string;
    updatedAt: string | null;
}

interface SystemRef {
    id: number;
    name: string;
}

interface EntityRef {
    id: number;
    name: string;
    systemId: number | null;
    uniqueAttribute: string | null;
}

interface VersionEntry {
    version: number | null;
    uuid: string | null;
    updatedAt: string | null;
    current: boolean;
    payload: any;
}

/** Working state of the textual JSON re-indenter (see reindentJson). */
interface ReindentState {
    out: string;
    depth: number;
    inString: boolean;
    escaped: boolean;
}

/** A newline plus two spaces per nesting level. */
function indentPad(depth: number): string {
    return '\n' + '  '.repeat(depth);
}

/**
 * Data View page built on the reusable DataGrid widget, with an "Add Data" form.
 */
class OntologyDataViewComponent extends BaseComponent {
    /** Counter used to give each versions dialog its own datalist id. */
    private static dialogSeq = 0;

    private $el!: any;
    private grid!: DataGrid;
    private systems: SystemRef[] = [];
    private entities: EntityRef[] = [];
    private addDialog: Dialog | null = null;
    private systemSelect2: any = null;
    private entitySelect2: any = null;
    private formatSelect2: any = null;
    private addSyncing = false;
    private addUniqueAttribute = '';
    /**
     * Update mode only: the payload exactly as it was loaded. Submit unlocks once the textarea
     * differs from it, so an accidental open-and-close cannot rewrite the record. Null = Add mode.
     */
    private addBaseline: string | null = null;
    private $addError: any = null;
    private $addEntity: any = null;
    private $addFormat: any = null;
    private $addPayload: any = null;
    private $addPayloadError: any = null;
    private $addSubmit: any = null;
    /**
     * Page requests in flight (the Refresh button spins while any is). Declared with `!` and
     * assigned in initialize() — a field initializer would run AFTER the base constructor has
     * already called initialize() (see CommonBundle/CLAUDE.md).
     */
    private pending!: number;

    initialize(options: OntologyDataViewOptions): void {
        this.$el = options._sourceElement;
        this.pending = 0;

        this.grid = new DataGrid({
            columns: [
                {key: 'system', label: __('aaxis.ontology.data_view.system'), type: 'text'},
                {key: 'entity', label: __('aaxis.ontology.data_view.entity'), type: 'text'},
                {key: 'uniqueId', label: __('aaxis.ontology.data_view.unique_id'), type: 'text'},
                {key: 'uuid', label: __('aaxis.ontology.data_view.uuid'), type: 'text', hidden: true},
                {key: 'version', label: __('aaxis.ontology.data_view.version'), type: 'number', width: '110px', hidden: true},
                {
                    key: 'updatedAt', label: __('aaxis.ontology.data_view.updated_at'), type: 'datetime',
                    width: '190px', render: (row: DataRecord) => formatDateTime(row.updatedAt)
                }
            ],
            actions: [
                // Update writes through the create endpoint, so it is offered only to users who
                // may create — same gate as the "+ Add Data" button.
                ...(options.canCreate ? [{key: 'update', label: __('aaxis.ontology.data_view.update'), icon: 'fa-pencil'}] : []),
                {key: 'versions', label: __('aaxis.ontology.data_view.versions'), icon: 'fa-clone'}
            ],
            gridKey: 'ontology-data-view',
            urlState: true,
            preferencesUrl: routing.generate('aaxis_common_grid_preference_get', {gridKey: 'ontology-data-view'}),
            emptyText: __('aaxis.ontology.data_view.empty'),
            onAction: (action, row) => this.onAction(action, row as DataRecord),
            // Paged on the server: the table holds hundreds of thousands of records.
            source: query => this.fetchPage(query)
        });
        this.applyEntityFromUrl();
        // Mounting asks for the first page — already filtered when the URL said so.
        this.grid.mount(this.$el.find('[data-role="list"]'));

        bindGridToolbar(this.$el, 'aaxisOntologyData', () => this.load(), () => this.grid);
        this.$el.on('click.aaxisOntologyData', '[data-role="add"]', (e: any) => {
            e.preventDefault();
            this.openAddData();
        });
    }

    private onAction(action: string, row: DataRecord): void {
        if (action === 'versions') {
            this.openVersions(row);
        } else if (action === 'update') {
            // The same Add Data form, preloaded with this record and locked to its system/entity.
            this.openAddData(row);
        }
    }

    private openVersions(row: DataRecord): void {
        const dialog = new Dialog({
            title: __('aaxis.ontology.data_view.versions_title'),
            subtitle: [row.entity, row.uniqueId].filter(part => !!part).join(' — ') || undefined,
            width: '720px'
        });
        const $content = dialog.open();

        const $loading = $('<p/>', {
            'class': 'text-muted', text: __('aaxis.ontology.data_view.versions_loading')
        });
        $content.append($loading);

        // Bucket-store rows have no numeric row id — their versions are addressed by key.
        const versionsUrl = (row as any).bucket
            ? routing.generate('aaxis_ontology_data_versions_by_key')
                + '?entityId=' + encodeURIComponent(String(row.entityId ?? ''))
                + '&uniqueId=' + encodeURIComponent(row.uniqueId || '')
            : routing.generate('aaxis_ontology_data_versions', {id: row.id});
        fetch(versionsUrl, {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: {versions?: VersionEntry[]}) => {
                $loading.remove();
                this.renderVersions($content, data.versions || []);
            })
            .catch(() => {
                $loading.text(__('aaxis.ontology.data_view.versions_load_error'));
            });
    }

    /**
     * Builds the versions dialog body: a combobox listing every version (newest first) followed by
     * the JSON view. Selecting an older version reconstructs how the record looked back then,
     * highlighting in yellow the values that differ from the current version and striking through
     * the keys that were not present yet.
     */
    private renderVersions($content: any, versions: VersionEntry[]): void {
        if (versions.length === 0) {
            $content.append($('<p/>', {'class': 'text-muted', text: __('aaxis.ontology.data_view.empty')}));
            return;
        }

        // Fixed-height flex layout (see ontology.scss .aaxis-json-dialog) so the version picker,
        // search toolbar and copy button stay visible while only the JSON view scrolls.
        $content.addClass('aaxis-json-dialog');

        // Version picker. Deliberately an editable box holding ONLY the current selection instead
        // of a list of every version: the option list would grow with the record's history, while
        // jumping is done by typing a version number or a uuid (looked up below) or by dragging the
        // slider. The two controls mirror each other.
        const $select = $('<input/>', {
            type: 'text', 'class': 'form-control aaxis-json-version__select', 'data-role': 'version',
            autocomplete: 'off', spellcheck: false,
            title: __('aaxis.ontology.data_view.version_search_hint'),
            placeholder: __('aaxis.ontology.data_view.version_search_placeholder')
        });
        const $versionError = $('<span/>', {'class': 'aaxis-json-version__error', role: 'alert'});
        // "/ 12" — how many versions exist, so the box reads as "this one out of that many".
        const $versionCount = $('<span/>', {
            'class': 'aaxis-json-version__count',
            text: '/ ' + versions.length
        });
        const $selectField = $('<div/>', {'class': 'aaxis-json-version'}).append(
            $('<label/>', {'class': 'aaxis-json-version__label', text: __('aaxis.ontology.data_view.version')}),
            $select,
            $versionCount,
            $versionError
        );

        // Slider: one stop per version, oldest on the left so dragging right moves forward in time.
        // Its value is the distance from the OLDEST version; `versions` is newest-first, so the two
        // are mirror images of each other (see toIndex/toSlider). Tick marks (one per version) make
        // the number of versions readable at a glance; it is a POSITION picker, not a progress bar,
        // so the track is not filled up to the thumb.
        const lastIndex = versions.length - 1;
        // Unique per open: a datalist is referenced by id, so a stale one from a previous dialog
        // must never be the one the browser resolves.
        const stopsId = 'aaxis-json-version-stops-' + (++OntologyDataViewComponent.dialogSeq);
        const $slider = $('<input/>', {
            type: 'range', 'class': 'aaxis-json-version__slider', min: 0, max: lastIndex, step: 1,
            list: stopsId,
            'aria-label': __('aaxis.ontology.data_view.version_slider')
        });
        const $stops = $('<datalist/>', {id: stopsId});
        versions.forEach((_v, i) => $stops.append($('<option/>', {value: String(i)})));
        // Tick spacing is per record (one mark per version), so the stylesheet reads it from here.
        if (lastIndex > 0) {
            $slider.css('--tick-gap', (100 / lastIndex) + '%');
        }
        const $sliderField = $('<div/>', {'class': 'aaxis-json-slider'}).append(
            $('<span/>', {'class': 'aaxis-json-slider__end', text: 'v' + (versions[lastIndex].version ?? '')}),
            $slider,
            $stops,
            $('<span/>', {'class': 'aaxis-json-slider__end', text: 'v' + (versions[0].version ?? '')})
        );
        const toIndex = (sliderValue: number): number => lastIndex - sliderValue;
        const toSlider = (index: number): number => lastIndex - index;

        // Search toolbar (same behaviour as the payload preview).
        const $search = $('<input/>', {
            type: 'search', 'class': 'form-control aaxis-json-search__input',
            placeholder: __('aaxis.ontology.data_view.search_placeholder'), spellcheck: false, autocomplete: 'off'
        });
        const $count = $('<span/>', {'class': 'aaxis-json-search__count'});
        const $prev = $('<button/>', {
            type: 'button', 'class': 'aaxis-json-search__nav', title: __('aaxis.ontology.data_view.search_prev'),
            'aria-label': __('aaxis.ontology.data_view.search_prev')
        }).append($('<span/>', {'class': 'fa fa-chevron-up', 'aria-hidden': 'true'}));
        const $next = $('<button/>', {
            type: 'button', 'class': 'aaxis-json-search__nav', title: __('aaxis.ontology.data_view.search_next'),
            'aria-label': __('aaxis.ontology.data_view.search_next')
        }).append($('<span/>', {'class': 'fa fa-chevron-down', 'aria-hidden': 'true'}));
        // Full view ⇄ diff only. Sits before the search box, since it decides WHAT is searchable.
        const $diffToggle = $('<input/>', {type: 'checkbox', 'class': 'aaxis-json-mode__check', 'data-role': 'diff-only'});
        const $mode = $('<label/>', {
            'class': 'aaxis-json-mode', title: __('aaxis.ontology.data_view.diff_only_hint')
        }).append(
            $diffToggle,
            $('<span/>', {'class': 'aaxis-json-mode__track', 'aria-hidden': 'true'})
                .append($('<span/>', {'class': 'aaxis-json-mode__thumb'})),
            $('<span/>', {'class': 'aaxis-json-mode__label', text: __('aaxis.ontology.data_view.diff_only')})
        );

        const $searchGroup = $('<div/>', {'class': 'aaxis-json-search'})
            .append($mode, $search, $count, $prev, $next);

        const $pre = $('<pre/>', {'class': 'aaxis-json-view'});

        const $copy = $('<button/>', {type: 'button', 'class': 'btn btn-sm aaxis-json-copy'}).append(
            $('<span/>', {'class': 'fa fa-clipboard', 'aria-hidden': 'true'}),
            $('<span/>', {text: ' ' + __('aaxis.ontology.data_view.copy')})
        );
        // Wrap lines: a long value breaks onto the next lines instead of needing the horizontal
        // scrollbar (same switch look as Diff only).
        const $wrapToggle = $('<input/>', {type: 'checkbox', 'class': 'aaxis-json-mode__check', 'data-role': 'wrap-lines'})
            .prop('checked', wrapLinesPreferred());
        const $wrap = $('<label/>', {
            'class': 'aaxis-json-mode aaxis-json-wrap', title: __('aaxis.ontology.data_view.wrap_lines_hint')
        }).append(
            $wrapToggle,
            $('<span/>', {'class': 'aaxis-json-mode__track', 'aria-hidden': 'true'})
                .append($('<span/>', {'class': 'aaxis-json-mode__thumb'})),
            $('<span/>', {'class': 'aaxis-json-mode__label', text: __('aaxis.ontology.data_view.wrap_lines')})
        );
        $pre.toggleClass('is-wrapped', $wrapToggle.is(':checked'));
        // Search, Copy and Wrap lines share the bottom row: they act on the JSON above them, so
        // they belong together under it rather than split across the top and bottom of the dialog.
        const $footer = $('<div/>', {'class': 'aaxis-json-footer aaxis-json-footer--tools'})
            .append($searchGroup, $copy, $wrap);

        // A single-version record has nothing to navigate between — no slider at all.
        $content.append($selectField);
        if (versions.length > 1) {
            $content.append($sliderField);
        }
        $content.append($pre, $footer);

        // --- Rendering + search state ---------------------------------------
        let baseHtml = '';
        let plainText = '';
        let current_match = 0;

        const setCurrent = (index: number): void => {
            const $marks = $pre.find('.aaxis-json-mark');
            if ($marks.length === 0) {
                $count.text('');
                return;
            }
            current_match = (index + $marks.length) % $marks.length;
            $marks.removeClass('is-current');
            const $cur = $marks.eq(current_match).addClass('is-current');
            $count.text((current_match + 1) + ' / ' + $marks.length);
            const el = $cur.get(0);
            if (el?.scrollIntoView) {
                el.scrollIntoView({block: 'nearest'});
            }
        };
        const runSearch = (): void => {
            const query = String($search.val() || '');
            const matches = this.highlightSearch($pre, baseHtml, query);
            current_match = 0;
            if (matches > 0) {
                setCurrent(0);
            } else {
                $count.text(query === '' ? '' : '0 / 0');
            }
        };

        // The selection lives here (not in the input's value) because the input is free text the
        // user may be mid-way through typing.
        let selectedIndex = 0;

        /** Label shown in the box for a version: "v3 — 12/05/2026 14:22 — <uuid>  (current)". */
        const versionLabel = (v: VersionEntry): string => [
            'v' + v.version,
            formatDateTime(v.updatedAt),
            v.uuid || ''
        ].filter(part => part !== '').join(' — ')
            + (v.current ? '  (' + __('aaxis.ontology.data_view.version_current') + ')' : '');

        /** A muted one-liner in the JSON pane (nothing to diff / nothing changed). */
        const note = (text: string): string =>
            '<span class="aaxis-json-note">' + this.escapeHtml(text) + '</span>';

        const renderSelected = (): void => {
            const idx = selectedIndex;
            const selected = versions[idx];
            const selectedPayload = selected.payload || {};
            const diffOnly = $diffToggle.is(':checked');
            plainText = JSON.stringify(selectedPayload, null, 2);
            // In the DESC-ordered list, the immediately previous (older) version is the next index.
            const previous = versions[idx + 1];

            if (!previous) {
                // Oldest version: EVERYTHING is new, so both modes show the complete payload —
                // without change markers (yellow-highlighting the whole document would be noise).
                baseHtml = this.highlightJson(plainText);
            } else if (diffOnly) {
                const pruned = this.pruneToDiff(selectedPayload, previous.payload || {});
                if (pruned === null) {
                    baseHtml = note(__('aaxis.ontology.data_view.diff_no_changes'));
                    plainText = '';
                } else {
                    baseHtml = this.renderVersionDiffHtml(pruned.sel, pruned.prev);
                    // Copy follows what is on screen.
                    plainText = JSON.stringify(pruned.sel, null, 2);
                }
            } else {
                baseHtml = this.renderVersionDiffHtml(selectedPayload, previous.payload || {});
            }
            $pre.html(baseHtml);
            runSearch();
        };

        /** Single entry point for changing version: keeps box, slider and JSON in lockstep. */
        const select = (index: number): void => {
            selectedIndex = Math.min(Math.max(index, 0), lastIndex);
            $select.val(versionLabel(versions[selectedIndex]));
            $slider.val(String(toSlider(selectedIndex)));
            $versionError.text('');
            renderSelected();
        };

        /**
         * Resolves what the user typed to a version: a bare number matches the version number
         * (a leading "v" is tolerated), anything else is matched against the uuid — full or a
         * unique prefix, so pasting a partial id works. Returns -1 when nothing matches.
         */
        const findVersion = (raw: string): number => {
            const query = raw.trim().toLowerCase();
            if (query === '') {
                return -1;
            }
            const asNumber = query.replace(/^v/, '');
            if (/^\d+$/.test(asNumber)) {
                const byNumber = versions.findIndex(v => String(v.version) === asNumber);
                if (byNumber >= 0) {
                    return byNumber;
                }
            }
            const exact = versions.findIndex(v => (v.uuid || '').toLowerCase() === query);
            if (exact >= 0) {
                return exact;
            }
            const partial = versions.filter(v => (v.uuid || '').toLowerCase().startsWith(query));

            return partial.length === 1 ? versions.indexOf(partial[0]) : -1;
        };

        const commitVersionSearch = (): void => {
            const raw = String($select.val() || '');
            // Unchanged text (the label we put there) is not a search — just restore it.
            if (raw === versionLabel(versions[selectedIndex])) {
                return;
            }
            const found = findVersion(raw);
            if (found >= 0) {
                select(found);
            } else {
                $versionError.text(__('aaxis.ontology.data_view.version_not_found'));
            }
        };

        $select.on('keydown', (e: any) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitVersionSearch();
            }
        });
        // Leaving the box without a match would strand a half-typed query on screen — put the
        // current version's label back so the box always reflects what is displayed.
        $select.on('blur', () => {
            const raw = String($select.val() || '');
            if (raw !== versionLabel(versions[selectedIndex])) {
                commitVersionSearch();
                if ($versionError.text() !== '') {
                    $select.val(versionLabel(versions[selectedIndex]));
                }
            }
        });
        $select.on('focus', () => $select.trigger('select'));
        $slider.on('input', () => select(toIndex(Number($slider.val()))));
        $diffToggle.on('change', () => renderSelected());

        $search.on('input', () => runSearch());
        $search.on('keydown', (e: any) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                setCurrent(current_match + (e.shiftKey ? -1 : 1));
            }
        });
        $prev.on('click', () => setCurrent(current_match - 1));
        $next.on('click', () => setCurrent(current_match + 1));
        $copy.on('click', () => this.copyToClipboard(plainText));
        $wrapToggle.on('change', () => {
            const on = $wrapToggle.is(':checked');
            $pre.toggleClass('is-wrapped', on);
            rememberWrapLines(on);
            // The lines moved: bring the current search match back into view.
            if ($pre.find('.aaxis-json-mark').length) {
                setCurrent(current_match);
            }
        });

        select(0);
    }

    // The JSON render/diff machinery lives in the shared widgets/json-diff module (the flow
    // editor's View source / Flow history dialogs use the same functions); these thin wrappers
    // keep this component's many call sites unchanged.
    private renderVersionDiffHtml(selected: any, previous: any): string {
        return renderVersionDiffHtml(selected, previous);
    }

    private pruneToDiff(sel: any, prev: any): {sel: any; prev: any} | null {
        return pruneToDiff(sel, prev);
    }

    private isPlainObject(value: any): boolean {
        return isPlainObject(value);
    }

    private escapeHtml(text: string): string {
        return escapeHtml(text);
    }

    // --- Add Data ------------------------------------------------------------

    /**
     * The Add Data form. With `record` it becomes "Update Data" for that row: same form and same
     * upsert submit, but the system/entity are preloaded and LOCKED (the record's identity is not
     * up for editing), the payload arrives pretty-printed, and Submit stays disabled until the
     * payload is actually edited — reopening and closing a record must not rewrite it.
     */
    private openAddData(record?: DataRecord): void {
        const isUpdate = !!record;
        const dialog = new Dialog({
            title: isUpdate ? __('aaxis.ontology.data_view.update_title') : __('aaxis.ontology.data_view.add_title'),
            subtitle: isUpdate
                ? [record?.entity, record?.uniqueId].filter(part => !!part).join(' — ') || undefined
                : undefined,
            width: '860px',
            onClose: () => this.disposeAddSelects()
        });
        const $content = dialog.open();
        this.addDialog = dialog;

        this.$addError = $('<div/>', {'class': 'aaxis-rfm__alert', role: 'alert', hidden: 'hidden'});
        $content.append(this.$addError);

        const $form = $('<div/>', {'class': 'aaxis-data-form'});

        // Row 1: System (30%) + Entity (40%) + Format (20%), all comboboxes.
        const $system = $('<select/>', {'class': 'form-control', 'data-role': 'system'});
        $system.append($('<option/>', {value: '', text: __('aaxis.ontology.data_view.choose_system')}));
        this.systems.forEach(s => $system.append($('<option/>', {value: s.id, text: s.name})));
        const $systemField = this.field(__('aaxis.ontology.data_view.system'), false, $system);

        const $entity = $('<select/>', {'class': 'form-control', 'data-role': 'entity'});
        const $entityField = this.field(__('aaxis.ontology.data_view.entity'), true, $entity);

        const $format = $('<select/>', {'class': 'form-control', 'data-role': 'format'}).append(
            $('<option/>', {value: 'json', text: 'JSON'}),
            $('<option/>', {value: 'csv', text: 'CSV'})
        );
        // Format combobox + a wand icon button that pretty-prints the payload.
        const $formatWand = $('<button/>', {
            type: 'button', 'class': 'aaxis-data-form__wand', 'data-role': 'format-payload',
            title: __('aaxis.ontology.data_view.format_action'),
            'aria-label': __('aaxis.ontology.data_view.format_action')
        }).append($('<span/>', {'class': 'fa fa-magic', 'aria-hidden': 'true'}));
        const $formatInline = $('<div/>', {'class': 'aaxis-data-form__inline'}).append($format, $formatWand);
        const $formatField = this.field(__('aaxis.ontology.data_view.format'), false, $formatInline);

        $form.append($('<div/>', {'class': 'aaxis-data-form__row aaxis-data-form__row--sem'})
            .append($systemField, $entityField, $formatField));

        // Payload (full width). A single JSON object is one record; a JSON array / CSV rows are a
        // batch. The unique id of each record is inferred from the payload via the entity's unique
        // attribute, so there is no unique-id field here.
        const $payload = $('<textarea/>', {'class': 'form-control aaxis-data-form__payload', 'data-role': 'payload', spellcheck: false});
        const $payloadError = $('<span/>', {'class': 'aaxis-rfm__field-error aaxis-data-form__payload-error', 'data-role': 'payload-error'});
        const $payloadField = $('<div/>', {'class': 'aaxis-rfm__field'});
        $payloadField.append(
            $('<label/>', {'class': 'aaxis-rfm__label', text: __('aaxis.ontology.data_view.payload')}),
            $payload, $payloadError
        );
        $form.append($payloadField);
        $content.append($form);

        // Actions: Cancel/Submit on the right, aligned with the payload textarea's right edge.
        const $actions = $('<div/>', {'class': 'aaxis-data-form__footer'});
        const $cancel = $('<button/>', {type: 'button', 'class': 'btn', text: __('Cancel'), 'data-role': 'close'});
        const $submit = $('<button/>', {type: 'button', 'class': 'btn btn-primary', text: __('aaxis.common.grid.submit')});
        $actions.append($cancel, $submit);
        $content.append($actions);

        // Keep references used by the auto-validation / submit-state helpers.
        this.$addEntity = $entity;
        this.$addFormat = $format;
        this.$addPayload = $payload;
        this.$addPayloadError = $payloadError;
        this.$addSubmit = $submit;
        this.addUniqueAttribute = '';

        if (isUpdate && record) {
            // Locked context: exactly this record's system/entity, so there is nothing to rebuild.
            // Disabled BEFORE Select2 initialises — it renders the disabled state from the source
            // select, and a jQuery .val() on a disabled control still reaches the submit payload.
            $system.val(String(record.systemId ?? ''));
            $entity.empty().append($('<option/>', {value: String(record.entityId ?? ''), text: record.entity || ''}));
            $entity.val(String(record.entityId ?? ''));
            $system.prop('disabled', true);
            $entity.prop('disabled', true);
            const ent = this.entities.find(e => String(e.id) === String(record.entityId));
            this.addUniqueAttribute = ent ? String(ent.uniqueAttribute || '') : '';

            // JSON, pretty-printed — the row carries it compact.
            $format.val('json');
            $payload.val(this.prettyJsonOrRaw(record.payload));
            this.addBaseline = String($payload.val() || '');
        } else {
            this.addBaseline = null;
        }

        // Initialise the comboboxes (single-select with an internal clear "x"). Format is also a
        // Select2 (no clear, no search) so its height matches System/Entity.
        this.systemSelect2 = this.initSelect2($system, {width: '100%', allowClear: true});
        this.formatSelect2 = this.initSelect2($format, {width: '100%', minimumResultsForSearch: Infinity});
        if (isUpdate) {
            this.entitySelect2 = this.initSelect2($entity, {width: '100%'});
        } else {
            this.rebuildEntityOptions($entity, null);
        }

        // Wiring.
        $system.on('change', () => {
            if (this.addSyncing) {
                return;
            }
            this.rebuildEntityOptions($entity, this.systemId($system));
            this.updateAddState();
        });
        $entity.on('change', () => {
            const ent = this.entities.find(e => String(e.id) === String($entity.val()));
            this.addUniqueAttribute = ent ? String(ent.uniqueAttribute || '') : '';
            if (ent?.systemId != null) {
                this.addSyncing = true;
                $system.val(String(ent.systemId)).trigger('change');
                this.addSyncing = false;
            }
            this.updateAddState();
        });
        $format.on('change', () => this.updateAddState());
        $payload.on('input', () => this.updateAddState());
        $formatWand.on('click', () => {
            this.formatAddPayload();
            this.updateAddState();
        });
        $cancel.on('click', () => dialog.close());
        $submit.on('click', () => this.submitAddData(dialog));

        this.updateAddState();
    }

    private field(label: string, required: boolean, $control: any): any {
        const $field = $('<div/>', {'class': 'aaxis-rfm__field'});
        const $label = $('<label/>', {'class': 'aaxis-rfm__label', text: label});
        if (required) {
            $label.append($('<span/>', {'class': 'aaxis-rfm__req', text: ' *', 'aria-hidden': 'true'}));
        }
        $field.append($label, $control);
        return $field;
    }

    private systemId($system: any): number | null {
        const val = String($system.val() || '');
        return val === '' ? null : Number(val);
    }

    private rebuildEntityOptions($entity: any, systemId: number | null): void {
        const current = String($entity.val() || '');
        const list = systemId != null
            ? this.entities.filter(e => e.systemId === systemId)
            : this.entities;

        if (this.entitySelect2) {
            this.entitySelect2.dispose();
            this.entitySelect2 = null;
        }
        $entity.empty().append($('<option/>', {value: '', text: __('aaxis.ontology.data_view.choose_entity')}));
        list.forEach(e => $entity.append($('<option/>', {value: e.id, text: e.name})));
        $entity.val(list.some(e => String(e.id) === current) ? current : '');

        this.entitySelect2 = this.initSelect2($entity, {width: '100%', allowClear: true});
    }

    private initSelect2($el: any, config: any): any {
        try {
            return new Select2View({el: $el, select2Config: config});
        } catch (e) {
            // If Select2 can't initialise, leave the native control in place.
            return null;
        }
    }

    private disposeAddSelects(): void {
        if (this.systemSelect2) {
            this.systemSelect2.dispose();
            this.systemSelect2 = null;
        }
        if (this.entitySelect2) {
            this.entitySelect2.dispose();
            this.entitySelect2 = null;
        }
        if (this.formatSelect2) {
            this.formatSelect2.dispose();
            this.formatSelect2 = null;
        }
        this.addDialog = null;
        // Back to Add semantics: the next plain "+ Add Data" must not inherit an update baseline.
        this.addBaseline = null;
    }

    /**
     * Validates the payload: it must parse for the chosen format and (for JSON/CSV, which we can
     * parse client-side) every record must carry the entity's unique attribute. A single object is
     * one record, a JSON array / CSV rows are a batch. XML attribute-presence is left to the server.
     */
    private validateAddPayload(): boolean {
        this.$addPayloadError.text('');
        const format = String(this.$addFormat.val());
        const raw = String(this.$addPayload.val() || '').trim();

        if (raw === '') {
            if (format === 'csv') {
                this.$addPayloadError.text(__('aaxis.ontology.data_view.csv_header_required'));
            }
            // An empty payload cannot produce a record; submit stays disabled (no nag for json/xml).
            return false;
        }

        if (!this.isFormatValid(format, raw)) {
            this.$addPayloadError.text(this.invalidPayloadMessage(format));
            return false;
        }

        const attr = this.addUniqueAttribute;
        if (attr !== '' && (format === 'json' || format === 'csv')) {
            return this.validateUniqueAttribute(format, raw, attr);
        }
        return true;
    }

    /** The message for a payload that does not parse: CSV's only failure mode is a missing header row. */
    private invalidPayloadMessage(format: string): string {
        return format === 'csv'
            ? __('aaxis.ontology.data_view.csv_header_required')
            : __('aaxis.ontology.data_view.payload_invalid');
    }

    /** Every parsed record must carry the entity's unique attribute; flags the first row that does not. */
    private validateUniqueAttribute(format: string, raw: string, attr: string): boolean {
        const records = this.parseAllRecords(format, raw);
        if (records === null || records.length === 0) {
            this.$addPayloadError.text(__('aaxis.ontology.data_view.payload_invalid'));
            return false;
        }
        for (let i = 0; i < records.length; i++) {
            const rec = records[i];
            const value = (rec && typeof rec === 'object' && !Array.isArray(rec)) ? rec[attr] : undefined;
            if (value === undefined || value === null || String(value).trim() === '') {
                this.$addPayloadError.text(__('aaxis.ontology.data_view.unique_attribute_missing', {
                    attribute: attr, row: i + 1
                }));
                return false;
            }
        }
        return true;
    }

    /** Whether the raw payload parses for the given format. */
    private isFormatValid(format: string, raw: string): boolean {
        try {
            if (format === 'json') {
                JSON.parse(raw);
                return true;
            }
            if (format === 'xml') {
                const doc = new DOMParser().parseFromString(raw, 'application/xml');
                return doc.getElementsByTagName('parsererror').length === 0;
            }
            if (format === 'csv') {
                const lines = raw.split(/\r\n|\r|\n/).filter(l => l.trim() !== '');
                return lines.length > 0 && lines[0].trim() !== '';
            }
        } catch {
            return false;
        }
        return false;
    }

    /**
     * Parses the payload into a list of record objects (a single JSON object becomes one record);
     * returns null when it can't be parsed to records for the given format.
     */
    private parseAllRecords(format: string, raw: string): any[] | null {
        if (raw.trim() === '') {
            return [];
        }
        if (format === 'json') {
            let parsed: any;
            try {
                parsed = JSON.parse(raw);
            } catch (e) {
                return null;
            }
            if (Array.isArray(parsed)) {
                return parsed;
            }
            return (parsed !== null && typeof parsed === 'object') ? [parsed] : null;
        }
        if (format === 'csv') {
            const lines = raw.split(/\r\n|\r|\n/).filter(l => l.trim() !== '');
            if (lines.length < 2) {
                return null;
            }
            const headers = this.splitCsv(lines[0]);
            return lines.slice(1).map(line => {
                const values = this.splitCsv(line);
                const obj: Record<string, string> = {};
                headers.forEach((h, i) => {
                    obj[h] = values[i] ?? '';
                });
                return obj;
            });
        }
        return null;
    }

    private splitCsv(line: string): string[] {
        return line.split(',').map(s => s.trim().replace(/^"(.*)"$/, '$1'));
    }

    /** Pretty-prints the payload for the chosen format (used by the Format button). */
    private formatAddPayload(): void {
        const format = String(this.$addFormat.val());
        const raw = String(this.$addPayload.val() || '').trim();
        if (raw === '') {
            return;
        }
        // Only gate formatting on parseability (not the unique-attribute check), so the payload can
        // be tidied before the id attribute is filled in.
        if (!this.isFormatValid(format, raw)) {
            this.$addPayloadError.text(this.invalidPayloadMessage(format));
            return;
        }
        let formatted = raw;
        if (format === 'json') {
            // Textual re-indent: never round-trips numbers through JS floats (see reindentJson).
            formatted = this.prettyJsonOrRaw(raw);
        } else if (format === 'xml') {
            formatted = this.prettyXml(raw);
        } else if (format === 'csv') {
            formatted = raw.split(/\r\n|\r|\n/).filter(l => l.trim() !== '').join('\n');
        }
        // Through the browser's undo history: Cmd/Ctrl+Z takes the formatting back.
        replaceTextUndoably(this.$addPayload[0], formatted);
    }

    /** Enables Submit only when an entity is selected and the payload is valid. */
    private updateAddState(): void {
        const entityOk = !!this.$addEntity.val();
        const payloadOk = this.validateAddPayload();
        // Update mode additionally requires an actual edit — reopening a record and submitting it
        // untouched would write a pointless new version.
        const changed = this.addBaseline === null || String(this.$addPayload.val() || '') !== this.addBaseline;
        this.$addSubmit.prop('disabled', !(entityOk && payloadOk && changed));
    }

    /** Pretty-prints a JSON payload for editing; anything unparseable is shown as it came. */
    private prettyJsonOrRaw(payload: string): string {
        const raw = String(payload || '').trim();
        if (raw === '') {
            return '';
        }
        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return raw;
        }
        const pretty = this.reindentJson(raw);
        try {
            // Only trust the re-indenter when it round-trips to the same structure; otherwise show
            // the payload untouched rather than risk handing back something altered.
            if (JSON.stringify(JSON.parse(pretty)) === JSON.stringify(parsed)) {
                return pretty;
            }
        } catch {
            // fall through
        }
        return raw;
    }

    /**
     * Re-indents JSON **textually**: string literals are copied verbatim and number tokens are
     * never parsed. That matters because this text is what gets submitted back — running a payload
     * through JSON.parse/stringify would round an integer beyond 2^53 (a 16+ digit ERP id) to a
     * different value and silently rewrite a field the user never touched, since jsonb keeps such
     * numbers exactly and compares them numerically.
     */
    private reindentJson(raw: string): string {
        const state: ReindentState = {out: '', depth: 0, inString: false, escaped: false};

        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (state.inString) {
                this.reindentStringChar(state, ch);
            } else if (ch === '"') {
                state.inString = true;
                state.out += ch;
            } else if (ch === '{' || ch === '[') {
                i += this.reindentOpener(state, raw, i);
            } else {
                this.reindentStructural(state, ch);
            }
        }

        return state.out;
    }

    /** Inside a string literal every character is copied verbatim; only the closing quote ends it. */
    private reindentStringChar(state: ReindentState, ch: string): void {
        state.out += ch;
        if (state.escaped) {
            state.escaped = false;
        } else if (ch === '\\') {
            state.escaped = true;
        } else if (ch === '"') {
            state.inString = false;
        }
    }

    /** Opens a container; returns how many extra characters of `raw` an EMPTY container consumed. */
    private reindentOpener(state: ReindentState, raw: string, at: number): number {
        const ch = raw[at];
        // An empty container stays on one line, like JSON.stringify renders it.
        const next = raw.slice(at + 1).search(/\S/);
        const closer = ch === '{' ? '}' : ']';
        if (next !== -1 && raw[at + 1 + next] === closer) {
            state.out += ch + closer;
            return 1 + next;
        }
        state.depth++;
        state.out += ch + indentPad(state.depth);

        return 0;
    }

    /** Closers, commas, colons and other tokens outside strings; structural whitespace is dropped. */
    private reindentStructural(state: ReindentState, ch: string): void {
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            return; // structural whitespace is rebuilt from the depth
        }
        if (ch === '}' || ch === ']') {
            state.depth = Math.max(0, state.depth - 1);
            state.out += indentPad(state.depth) + ch;
        } else if (ch === ',') {
            state.out += ',' + indentPad(state.depth);
        } else if (ch === ':') {
            state.out += ': ';
        } else {
            state.out += ch;
        }
    }

    private prettyXml(xml: string): string {
        const withBreaks = xml.replace(/>\s*</g, '>\n<');
        let pad = 0;
        return withBreaks.split('\n').map(line => {
            const node = line.trim();
            if (/^<\/.+>$/.test(node)) {
                pad = Math.max(pad - 1, 0);
            }
            const indented = '  '.repeat(pad) + node;
            if (/^<[^!?][^>]*[^/]>$/.test(node) && !/^<.*<\/.*>$/.test(node)) {
                pad += 1;
            }
            return indented;
        }).join('\n');
    }

    private submitAddData(dialog: Dialog): void {
        this.$addError.attr('hidden', 'hidden').text('');
        if (!this.validateAddPayload()) {
            return;
        }

        const entityId = Number(this.$addEntity.val());
        if (!entityId) {
            return;
        }

        const body = {
            entityId,
            format: String(this.$addFormat.val()),
            payload: String(this.$addPayload.val() || '')
        };
        this.setAddSubmitBusy(true);
        apiFetch(routing.generate('aaxis_ontology_data_create'), 'POST', body).then(res => {
            if (!res.ok || !res.data?.success) {
                this.setAddSubmitBusy(false);
                this.showFormError(this.$addError, res.data?.message || __('aaxis.ontology.data_view.save_error'));
                this.updateAddState();
                return;
            }
            messenger.notificationFlashMessage('success', __('aaxis.ontology.data_view.saved'));
            dialog.close();
            this.load();
        }).catch(() => {
            this.setAddSubmitBusy(false);
            this.showFormError(this.$addError, __('aaxis.ontology.data_view.save_error'));
            this.updateAddState();
        });
    }

    /** Toggles the submit button between its idle label and an in-progress spinner. */
    private setAddSubmitBusy(busy: boolean): void {
        if (busy) {
            this.$addSubmit.prop('disabled', true).empty().append(
                $('<span/>', {'class': 'fa fa-spinner fa-spin', 'aria-hidden': 'true'}),
                $('<span/>', {text: ' ' + __('aaxis.ontology.data_view.sending')})
            );
            return;
        }
        this.$addSubmit.empty().text(__('aaxis.common.grid.submit'));
    }

    private showFormError($error: any, message: string): void {
        $error.text(message).removeAttr('hidden');
    }

    /** Refresh / after a write: the grid asks for the page on screen again. */
    private load(): void {
        void this.grid.reload();
    }

    /**
     * The grid's page requests (DataGrid `source`): the query travels as JSON in `?q=` and the
     * server answers that page, the total, and the system / entity lists the Add Data form uses.
     * A failure flashes and rejects, so the grid keeps the rows it shows.
     */
    private fetchPage(query: GridQuery): Promise<GridPage> {
        this.pending++;
        this.setBusy(true);
        const url = routing.generate('aaxis_ontology_data_list') + '?q=' + encodeURIComponent(JSON.stringify(query));

        return fetch(url, {credentials: 'same-origin'})
            .then(r => {
                if (!r.ok) {
                    throw new Error('HTTP ' + r.status);
                }
                return r.json();
            })
            .then((data: {records?: DataRecord[]; total?: number; page?: number; systems?: SystemRef[]; entities?: EntityRef[]}) => {
                this.systems = data.systems || [];
                this.entities = data.entities || [];

                return {rows: data.records || [], total: Number(data.total) || 0, page: data.page};
            })
            .catch((error: unknown) => {
                messenger.notificationFlashMessage('error', __('aaxis.ontology.data_view.load_error'));
                throw error;
            })
            .finally(() => {
                this.pending--;
                if (this.pending === 0) {
                    this.setBusy(false);
                }
            });
    }

    /**
     * Honours `?entity=<name>` (the Entities page's "View data" action links here) by pre-applying
     * it as the entity column's filter, so the deep link lands on that entity's records with the
     * filter visible and clearable like any other. Set BEFORE the grid mounts, so the very first
     * page request is already the filtered one; the parameter leaves the URL (the grid keeps its
     * own `f.entity`), so a refresh never re-imposes a filter the user cleared.
     */
    private applyEntityFromUrl(): void {
        const entity = takeQueryParam('entity');
        if (entity !== null) {
            this.grid.setFilter('entity', {operator: 'equals', value: entity});
        }
    }

    /**
     * Re-renders the pre from the syntax-highlighted HTML and wraps every case-insensitive match of
     * the query in a &lt;mark&gt;, preserving the JSON colouring. Returns the number of matches.
     */
    private highlightSearch($pre: any, syntaxHtml: string, query: string): number {
        $pre.html(syntaxHtml);
        const needle = query.toLowerCase();
        if (needle === '') {
            return 0;
        }

        const root = $pre.get(0);
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        const textNodes: Text[] = [];
        let node = walker.nextNode();
        while (node) {
            textNodes.push(node as Text);
            node = walker.nextNode();
        }

        let count = 0;
        textNodes.forEach(textNode => {
            const text = textNode.nodeValue || '';
            const lower = text.toLowerCase();
            if (!lower.includes(needle)) {
                return;
            }
            const fragment = document.createDocumentFragment();
            let from = 0;
            let at = lower.indexOf(needle, from);
            while (at !== -1) {
                if (at > from) {
                    fragment.appendChild(document.createTextNode(text.slice(from, at)));
                }
                const mark = document.createElement('mark');
                mark.className = 'aaxis-json-mark';
                mark.textContent = text.slice(at, at + query.length);
                fragment.appendChild(mark);
                count++;
                from = at + query.length;
                at = lower.indexOf(needle, from);
            }
            if (from < text.length) {
                fragment.appendChild(document.createTextNode(text.slice(from)));
            }
            textNode.parentNode?.replaceChild(fragment, textNode);
        });

        return count;
    }

    private copyToClipboard(text: string): void {
        const done = () => messenger.notificationFlashMessage('success', __('aaxis.ontology.data_view.copied'));
        const fail = () => messenger.notificationFlashMessage('error', __('aaxis.ontology.data_view.copy_error'));
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(fail);
            return;
        }
        // Fallback for browsers without the async clipboard API.
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
            done();
        } catch {
            fail();
        }
    }

    /**
     * Produces HTML with syntax-colouring spans for a pretty-printed JSON string. The input is
     * HTML-escaped first, so the output is safe to inject.
     */
    private highlightJson(json: string): string {
        return highlightJson(json);
    }

    private setBusy(busy: boolean): void {
        setRefreshBusy(this.$el, busy);
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.$el.off('.aaxisOntologyData');
        if (this.grid) {
            this.grid.dispose();
        }
        super.dispose();
    }
}

export default OntologyDataViewComponent;
