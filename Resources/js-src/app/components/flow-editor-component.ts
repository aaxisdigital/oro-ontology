import $ from 'jquery';
import __ from 'orotranslation/js/translator';
import routing from 'routing';
import messenger from 'oroui/js/messenger';
import mediator from 'oroui/js/mediator';
import pageStateChecker from 'oronavigation/js/app/services/page-state-checker';
import BaseComponent from 'oroui/js/app/components/base/component';
import Dialog from 'aaxiscommon/js/app/widgets/dialog';
import createDwlField from '../widgets/dwl-field';
import createDwlInput, {type DwlInput} from '../widgets/dwl-input';
import {placedSteps, upgradeDesign} from '../widgets/flow-design';
import {apiFetch, formatDateTime} from './component-support';
import {highlightJson, pruneToDiff, renderVersionDiffHtml} from '../widgets/json-diff';
import {buildClipboardDoc, ClipboardDoc, parseClipboardDoc, pastedName} from '../widgets/flow-clipboard';
import {readClipboard, writeClipboard} from '../widgets/clipboard';
import FlowPickerDialog from '../widgets/flow-picker';

interface FlowStep {
    type: string;
    name: string;
    x: number;
    y: number;
    config?: Record<string, any> | null;
}

/**
 * Validates a linux (vixie) cron expression: the @-macros or 5 whitespace-separated fields
 * (minute, hour, day-of-month, month, day-of-week), each a comma list of `*`, values, ranges,
 * with optional /step; month and weekday accept their english names.
 */
/**
 * Strips every leading and trailing `ch` from `value`.
 *
 * A scan rather than /^c+|c+$/g: that pattern's trailing alternative backtracks quadratically on a
 * long run of the character, which a pasted label or path can trivially contain.
 */
function trimChar(value: string, ch: string): string {
    let start = 0;
    let end = value.length;
    while (start < end && value[start] === ch) {
        start++;
    }
    while (end > start && value[end - 1] === ch) {
        end--;
    }

    return value.slice(start, end);
}

function isValidCron(expression: string): boolean {
    const expr = expression.trim().toLowerCase();
    if (/^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/.test(expr)) {
        return true;
    }
    const fields = expr.split(/\s+/);
    if (fields.length !== 5) {
        return false;
    }
    const specs: {min: number; max: number; names?: string[]}[] = [
        {min: 0, max: 59},
        {min: 0, max: 23},
        {min: 1, max: 31},
        {min: 1, max: 12, names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']},
        {min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']}
    ];
    return fields.every((field, i) => {
        const spec = specs[i];
        const value = (token: string): number => {
            if (spec.names) {
                const named = spec.names.indexOf(token);
                if (named >= 0) {
                    return named + (i === 3 ? 1 : 0); // months are 1-based, weekdays 0-based
                }
            }
            return /^\d+$/.test(token) ? Number(token) : Number.NaN;
        };
        return field.split(',').every(item => {
            const [range, step, extra] = item.split('/');
            if (extra !== undefined || range === '' || step === '') {
                return false;
            }
            if (step !== undefined && (!/^\d+$/.test(step) || Number(step) < 1)) {
                return false;
            }
            if (range === '*') {
                return true;
            }
            const [lo, hi, more] = range.split('-');
            if (more !== undefined) {
                return false;
            }
            const loV = value(lo);
            if (!Number.isFinite(loV) || loV < spec.min || loV > spec.max) {
                return false;
            }
            if (hi === undefined) {
                return true; // single value (cron tolerates a /step on it)
            }
            const hiV = value(hi);
            return Number.isFinite(hiV) && hiV >= loV && hiV <= spec.max;
        });
    });
}

/**
 * Renders a value as a collapsible JSON tree: objects/arrays carry a caret and expand/collapse on
 * click (everything starts expanded; a collapsed node shows an item-count preview), primitives
 * reuse the aaxis-json-* color classes. JSON-faithful punctuation, pure DOM.
 */
function renderJsonTree(value: any): HTMLElement {
    const root = document.createElement('div');
    root.className = 'aaxis-json-view aaxis-json-tree';
    root.appendChild(jsonTreeNode(value, null, true));
    return root;
}

/** The aaxis-json-* color class of a JSON primitive. */
function jsonPrimitiveClass(value: any): string {
    if (value === null) {
        return 'aaxis-json-null';
    }
    if (typeof value === 'string') {
        return 'aaxis-json-str';
    }
    return typeof value === 'number' ? 'aaxis-json-num' : 'aaxis-json-bool';
}

/**
 * How many entries the debugger's Variables pane shows per object/array; beyond it a "more" line
 * points to the evaluator (the server ships the pane a preview cut the same way).
 */
const PANE_ITEM_LIMIT = 100;

/**
 * Pane-mode options of a tree node: its JSON Pointer, the server's map of pointers to the sizes
 * values had before the preview cut them, and the per-node entry limit.
 */
interface TreeLimit {
    pointer: string;
    truncated: Record<string, number>;
    limit: number;
}

/** A child's JSON Pointer (RFC 6901 escaping, like the server's DebugContextPreview). */
function childPointer(pointer: string, key: string | number): string {
    return `${pointer}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

/** The "… N more — use Evaluate" line closing a cut object/array in the Variables pane. */
function moreItemsLine(count: number): HTMLElement {
    const line = document.createElement('div');
    line.className = 'aaxis-json-tree__line aaxis-json-tree__more';
    line.textContent = __('aaxis.ontology.flow_editor.debug_more_items', {count});
    return line;
}

function jsonTreeNode(value: any, key: string | null, isLast: boolean, limit?: TreeLimit): HTMLElement {
    const node = document.createElement('div');
    node.className = 'aaxis-json-tree__node';
    const line = document.createElement('div');
    line.className = 'aaxis-json-tree__line';
    node.appendChild(line);
    const comma = isLast ? '' : ',';

    const spacer = (): HTMLElement => {
        const el = document.createElement('span');
        el.className = 'aaxis-json-tree__spacer';
        return el;
    };
    const appendKey = (): void => {
        if (key !== null) {
            const k = document.createElement('span');
            k.className = 'aaxis-json-key';
            k.textContent = JSON.stringify(key);
            line.appendChild(k);
            line.appendChild(document.createTextNode(': '));
        }
    };

    const isArray = Array.isArray(value);
    if (!isArray && (value === null || typeof value !== 'object')) {
        line.appendChild(spacer());
        appendKey();
        const v = document.createElement('span');
        v.className = jsonPrimitiveClass(value);
        v.textContent = JSON.stringify(value);
        line.appendChild(v);
        line.appendChild(document.createTextNode(comma));
        return node;
    }

    const all: [string | null, any][] = isArray
        ? value.map((item: any) => [null, item])
        : Object.keys(value).map(k => [k, value[k]]);
    // Pane mode: at most `limit` entries; the TRUE size comes from the server when its preview
    // already cut this value.
    const entries = limit ? all.slice(0, limit.limit) : all;
    const total = limit ? Math.max(all.length, limit.truncated[limit.pointer] ?? 0) : all.length;
    const more = total - entries.length;
    const open = isArray ? '[' : '{';
    const closeCh = isArray ? ']' : '}';

    if (entries.length === 0) {
        line.appendChild(spacer());
        appendKey();
        line.appendChild(document.createTextNode(open + closeCh + comma));
        return node;
    }

    node.classList.add('aaxis-json-tree__node--collapsible');
    const caret = document.createElement('button');
    caret.type = 'button';
    caret.className = 'aaxis-json-tree__caret';
    caret.setAttribute('aria-label', 'Expand/collapse');
    line.appendChild(caret);
    appendKey();
    line.appendChild(document.createTextNode(open));
    const preview = document.createElement('span');
    preview.className = 'aaxis-json-tree__preview';
    preview.textContent = ` … ${total} ${isArray ? 'item' : 'key'}${total === 1 ? '' : 's'} … ${closeCh}${comma}`;
    line.appendChild(preview);

    const children = document.createElement('div');
    children.className = 'aaxis-json-tree__children';
    entries.forEach(([childKey, childValue], i) => {
        const childLimit = limit ? {...limit, pointer: childPointer(limit.pointer, childKey ?? i)} : undefined;
        children.appendChild(jsonTreeNode(childValue, childKey, i === entries.length - 1 && more === 0, childLimit));
    });
    if (more > 0) {
        children.appendChild(moreItemsLine(more));
    }
    node.appendChild(children);

    const closeLine = document.createElement('div');
    closeLine.className = 'aaxis-json-tree__line aaxis-json-tree__close';
    closeLine.appendChild(spacer());
    closeLine.appendChild(document.createTextNode(closeCh + comma));
    node.appendChild(closeLine);

    // The whole opening line toggles (bigger target than the caret alone).
    line.addEventListener('click', () => node.classList.toggle('is-collapsed'));
    return node;
}

/**
 * The debugger's Variables view: each top-level context entry on its own line — objects/arrays
 * START COLLAPSED (count preview, expandable), primitives inline. Same tree pieces as
 * renderJsonTree, minus the wrapping root braces. Every object/array shows at most
 * PANE_ITEM_LIMIT entries and then how many more there are — the evaluator looks further;
 * `truncated` (JSON Pointer → true size) comes with the server's cut-down preview.
 */
function renderVariablesList(context: Record<string, any>, truncated: Record<string, number> = {}): HTMLElement {
    const root = document.createElement('div');
    root.className = 'aaxis-json-view aaxis-json-tree';
    const keys = Object.keys(context);
    if (keys.length === 0) {
        root.appendChild(jsonTreeNode({}, null, true));
        return root;
    }
    keys.slice(0, PANE_ITEM_LIMIT).forEach(key => {
        const node = jsonTreeNode(context[key], key, true, {pointer: childPointer('', key), truncated, limit: PANE_ITEM_LIMIT});
        if (node.classList.contains('aaxis-json-tree__node--collapsible')) {
            node.classList.add('is-collapsed');
        }
        root.appendChild(node);
    });
    const more = Math.max(keys.length, truncated[''] ?? 0) - Math.min(keys.length, PANE_ITEM_LIMIT);
    if (more > 0) {
        root.appendChild(moreItemsLine(more));
    }
    return root;
}

/** A context-menu entry of a hover submenu. */
interface MenuChild {
    label: string;
    icon: string;
    action: () => void;
    disabled?: boolean;
    active?: boolean;
}

/** Adds one context-menu item (see showMenuAt). */
type MenuAddItem = (label: string, icon: string, action: () => void, opts?: {disabled?: boolean; active?: boolean}) => void;

/** Adds one hover submenu with its children (see showMenuAt). */
type MenuAddSubmenu = (label: string, icon: string, children: MenuChild[]) => void;

/**
 * Whether a Call Subflow / Foreach Loop NAMES its subflow by a DWL expression (`subflow_dwl`):
 * `subflow` then holds that expression, resolved at run time — never a flow id.
 */
function computedSubflow(config: Record<string, any> | null | undefined): boolean {
    return config?.subflow_dwl === true;
}

/** Whether a stored step definition invokes the subflow with this id (Call Subflow / Foreach). */
function invokesSubflow(st: any, subflowId: number): boolean {
    return Boolean(st) && (st.type === 'sub_flow' || st.type === 'foreach') && !computedSubflow(st.config)
        && Number(st.config?.subflow || 0) === subflowId;
}

/** One type-specific block of the step settings popup (error() = '' when complete). */
interface SettingsSection {
    error: () => string;
    merge: (config: Record<string, any>) => Record<string, any>;
    /** Settles once the section's catalog data (systems, connectors, …) has loaded. */
    ready?: Promise<any>;
    /** Config key → the control showing it: where a problem with that key gets its red border. */
    fields?: Record<string, any>;
    /** EVERY config key whose current value keeps the step from running, with why (error() = the first). */
    problems?: () => Record<string, string>;
}

/** The queues and topics the Message Queue trigger / Queue Message step suggest (aaxis_ontology_flow_mq_catalog). */
interface MqCatalog {
    queues: Array<{name: string; transport: string}>;
    topics: Array<{name: string; queues: string[]; description: string}>;
}

/**
 * The triggers whose REAL runs a Debug Breakpoint can catch (FlowDebugTrap::REAL_TRIGGERS): the
 * next one opens in this editor's debugger, once. A Subflow entry is only ever called.
 */
const CATCHABLE_TRIGGERS = new Set(['cron', 'endpoint', 'entity_change', 'message_queue']);

/** How often an open editor tells the server its trigger breakpoints are still there. */
const ARM_HEARTBEAT_MS = 4000;

/** What an Entity Change trigger can listen to (FlowStepConfigRules::ENTITY_OPERATIONS). */
const ENTITY_OPERATIONS = ['create', 'update', 'delete'];

/** One rule of a settings section: the config key it judges, and its problem ('' = fine). */
type FieldRule = [string, () => string];

/**
 * A section's ORDERED rules as its error() (the first problem, as before) plus problems() (every
 * failing config key with its message — what the popup paints red).
 */
function ruled(rules: FieldRule[]): {error: () => string; problems: () => Record<string, string>} {
    const problems = (): Record<string, string> => {
        const found: Record<string, string> = {};
        rules.forEach(([key, check]) => {
            const problem = check();
            if (problem !== '' && found[key] === undefined) {
                found[key] = problem;
            }
        });
        return found;
    };
    return {problems, error: () => Object.values(problems())[0] ?? ''};
}

/** A plain object from a JSON payload ({} for anything else — e.g. PHP's empty-array `[]`). */
function plainObject(value: unknown): Record<string, any> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

/** Distance from a point to the segment a–b. */
function segmentDistance(p: Point, a: Point, b: Point): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length2 = dx * dx + dy * dy;
    const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** The SUBFLOW id a stored step invokes (Call Subflow / Foreach Loop), null otherwise (a computed one too). */
function subflowTargetOf(step: any): string | null {
    const id = (step?.type === 'sub_flow' || step?.type === 'foreach') && !computedSubflow(step.config) ? step.config?.subflow : null;
    return id !== null && id !== undefined && String(id) !== '' ? String(id) : null;
}

/** Whether two config values are the same (what a server judgement of a key still applies to). */
function sameConfigValue(a: unknown, b: unknown): boolean {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** A canvas point (also a polyline corner of a routed wire). */
interface Point {
    x: number;
    y: number;
}

// --- Wire routing helpers (A* over the dot grid, crossing jumps) ---------------------------

/** Removes the cheapest [f, idx] entry from the heap (the first one on ties) and returns its idx. */
function popCheapest(heap: number[][]): number {
    let best = 0;
    for (let i = 1; i < heap.length; i++) {
        if (heap[i][0] < heap[best][0]) {
            best = i;
        }
    }
    return heap.splice(best, 1)[0][1];
}

/** The grid cells from the search start to `goal`, following the parent links back. */
function tracePath(parent: Int32Array, goal: number, cols: number): {c: number; r: number}[] {
    const cells: {c: number; r: number}[] = [];
    for (let cur = goal; cur !== -1; cur = parent[cur]) {
        cells.push({c: cur % cols, r: Math.floor(cur / cols)});
    }
    return cells.reverse();
}

/** The in-bounds 4-neighbours of a cell index — east, west, south, north. */
function gridNeighbours(idx: number, cols: number, rows: number): number[] {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    const neighbours: number[] = [];
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nc = c + dc;
        const nr = r + dr;
        if (nc >= 0 && nr >= 0 && nc < cols && nr < rows) {
            neighbours.push(nr * cols + nc);
        }
    }
    return neighbours;
}

/** The A* penalty for changing direction (`pdir` -1 = the start cell, which has none). */
function turnCost(pdir: number, step: number): number {
    return pdir !== -1 && step !== pdir ? 3 : 0;
}

/** The xs where the horizontal segment p→q properly crosses a vertical run of the other routes. */
function horizontalCrossings(p: Point, q: Point, others: Point[][]): number[] {
    if (p.y !== q.y || p.x === q.x) {
        return []; // hops live on horizontal segments only
    }
    const x1 = Math.min(p.x, q.x);
    const x2 = Math.max(p.x, q.x);
    const xs: number[] = [];
    for (const other of others) {
        for (let t = 0; t < other.length - 1; t++) {
            const v1 = other[t];
            const v2 = other[t + 1];
            const vertical = v1.x === v2.x && v1.y !== v2.y;
            if (vertical && v1.x > x1 && v1.x < x2 && p.y > Math.min(v1.y, v2.y) && p.y < Math.max(v1.y, v2.y)) {
                xs.push(v1.x);
            }
        }
    }
    return xs;
}

/**
 * The jump commands a horizontal run p→q draws over the crossings at `xs` (radius r), in the run's
 * direction; jumps that would collide with the segment's own corners are skipped.
 */
function hopArcs(p: Point, q: Point, xs: number[], r: number): string {
    const dir = q.x > p.x ? 1 : -1;
    let d = '';
    for (const hx of xs.slice().sort((a, b) => (a - b) * dir)) {
        if (Math.abs(hx - p.x) >= 2 * r && Math.abs(hx - q.x) >= 2 * r) {
            // Semicircle over the crossed line (bulge upward on screen).
            d += ` L ${hx - r * dir} ${p.y} A ${r} ${r} 0 0 ${dir > 0 ? 1 : 0} ${hx + r * dir} ${p.y}`;
        }
    }
    return d;
}

/** A directed connection: output port `fromPort` of step `from` → the input of step `to`. */
interface FlowLink {
    from: string;
    fromPort: number;
    to: string;
}

interface FlowRecord {
    id: number;
    name: string | null;
    enabled: boolean;
    type: string;
    /** The flow's one stored document (step definitions, links, start, layout — widgets/flow-design). */
    design: any;
    invalidSteps?: string[];
    /** Per step name: config keys only the server can judge (DWL syntax, cron) → why. */
    invalidFields?: Record<string, Record<string, string>> | any[];
    lastModified?: string | null;
}

/** One open editor tab: a flow (or a new one) plus its stashed working state while inactive. */
interface EditorTab {
    flow: FlowRecord | null;
    /** The canvas state captured when the tab was last active; null = never activated/stashed. */
    design: any;
    /** The dirty-tracking baseline captured on stash; null = fresh (baseline set on activation). */
    savedState: string | null;
    invalidNames: string[];
    /** The server-judged field problems per step name, stashed with the tab (undefined = the flow's own). */
    fieldProblems?: Record<string, Record<string, string>>;
    /** The canvas's debug breakpoints, stashed with the tab (undefined = the stored ones). */
    breakpoints?: string[];
    /** The tab's undo/redo history, stashed with it (undefined = none yet). */
    history?: UndoHistory;
}

/** One undoable canvas state: a deep copy of the design plus the red marks that go with it. */
interface UndoEntry {
    design: any;
    /** The design's JSON — how a change is detected. */
    key: string;
    invalidNames: string[];
    fieldProblems: Record<string, Record<string, string>>;
}

/** A canvas's undo/redo stacks; `current` is the state on screen (null until first recorded). */
interface UndoHistory {
    undo: UndoEntry[];
    redo: UndoEntry[];
    current: UndoEntry | null;
}

/** How many states Ctrl/⌘+Z can walk back, per tab. */
const UNDO_LIMIT = 100;

/**
 * What a splice onto an east/south line does to the layout: where the new element lands, and
 * which steps move by how much to keep one Align-gap after it ({@see spliceIntoLink}).
 */
interface SplicePlan {
    spot: {x: number; y: number};
    side: 'east' | 'south';
    to: PlacedStep;
    moved: PlacedStep[];
    dx: number;
    dy: number;
}

/**
 * A splice shown while a toolbox drag hovers a line: the steps it moved (with where they stood),
 * the routes from BEFORE the move — hovering keeps being judged on the layout the drop will see,
 * so a re-routed line cannot flicker the preview off and on — and the outline of the spot.
 */
interface SplicePreview {
    origin: Map<PlacedStep, {x: number; y: number}>;
    routes: Array<{link: FlowLink; points: Point[]}>;
    spot: HTMLElement | null;
}

/**
 * The stored flow document's version (widgets/flow-design, Manager/FlowDesign.php). Version 2 is
 * still READ (upgraded on load); any other version loads as "corrupted". Bump it — with an upgrade
 * path in both places — when the shape changes.
 */
const DESIGN_VERSION = 3;

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * The INNER FLOW container type: a subflow drawn inside the flow. It holds an ordered row of
 * elements (`config.children`, step ids) that are chained automatically left to right, takes no
 * flow lines at all, and runs only when a Call Subflow / Foreach Loop points at it
 * (`config.inner` = its id) — exactly how a subflow is referenced.
 */
const INNER_FLOW = 'inner_flow';

/**
 * How many output ports a step type exposes ("choice" branches, everything else is linear — and
 * an inner flow has none: it is invoked, never wired).
 */
function portCount(type: string): number {
    if (type === INNER_FLOW) {
        return 0;
    }
    return type === 'choice' ? 2 : 1;
}

/** The ordered element ids an inner flow's config holds (anything malformed reads as none). */
function innerChildIds(config: Record<string, any> | null | undefined): string[] {
    const children = config?.children;
    return Array.isArray(children) ? children.filter((id: any) => typeof id === 'string' && id !== '') : [];
}

/**
 * The FALSE lanes of an inner flow's Choices (`config.branches`): Choice step id → the ordered
 * element ids it continues with when it does not match. Anything malformed reads as none.
 */
function innerBranchIds(config: Record<string, any> | null | undefined): Record<string, string[]> {
    const branches = config?.branches;
    if (!branches || typeof branches !== 'object' || Array.isArray(branches)) {
        return {};
    }
    const lanes: Record<string, string[]> = {};
    Object.entries(branches).forEach(([choice, ids]) => {
        if (choice !== '' && Array.isArray(ids)) {
            lanes[choice] = ids.filter((id: any) => typeof id === 'string' && id !== '');
        }
    });
    return lanes;
}

/** Every element id an inner flow's config holds: the main row, then each false lane. */
function innerMemberIds(config: Record<string, any> | null | undefined): string[] {
    return [...innerChildIds(config), ...Object.values(innerBranchIds(config)).flat()];
}

/**
 * A config with these lanes stored: `children` = the main row ('' lane), `branches` = the
 * non-empty false lanes — left out entirely while there are none (so configs without false
 * lanes keep their old shape).
 */
function innerLanesConfig(config: Record<string, any> | null | undefined, lanes: Map<string, string[]>): Record<string, any> {
    const branches: Record<string, string[]> = {};
    lanes.forEach((ids, key) => {
        if (key !== '' && ids.length) {
            branches[key] = ids;
        }
    });
    const next: Record<string, any> = {...(config || {}), children: lanes.get('') || []};
    delete next.branches;
    return Object.keys(branches).length ? {...next, branches} : next;
}

/** Whether a Call Subflow / Foreach Loop config points at an inner flow (vs a subflow). */
function innerTargetOf(config: Record<string, any> | null | undefined): string | null {
    const target = config?.inner;
    return typeof target === 'string' && target !== '' ? target : null;
}

/** The invoke-picker key a Call Subflow / Foreach Loop config stands for ('' = nothing picked). */
function invokeKeyOf(config: Record<string, any> | null | undefined): string {
    const inner = innerTargetOf(config);
    if (inner !== null) {
        return `inner:${inner}`;
    }
    return config?.subflow && !computedSubflow(config) ? `flow:${String(config.subflow)}` : '';
}

/** What a picked invoke key stores: `inner` (an inner flow's step id) or `subflow` (a flow id). */
function invokeConfig(key: string): {subflow: string} | {inner: string} {
    if (key.startsWith('inner:')) {
        return {inner: key.slice('inner:'.length)};
    }
    return {subflow: key.startsWith('flow:') ? key.slice('flow:'.length) : ''};
}

const OPPOSITE_SIDE: Record<AnchorSide, AnchorSide> = {north: 'south', south: 'north', east: 'west', west: 'east'};

/**
 * VSCode-style debugger glyphs (16×16, drawn with currentColor so CSS owns the palette):
 * continue = bar + hollow triangle, step over = arc onto a dot, step into/out = arrow to/from a
 * dot, stop = hollow square.
 */
const DEBUG_ICONS: Record<string, string> = {
    continue: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">'
        + '<rect x="3" y="3" width="2" height="10" fill="currentColor"/>'
        + '<path d="M7 3.6 L13.2 8 L7 12.4 Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    over: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">'
        + '<path d="M2.8 9.2 A5.2 5.2 0 0 1 13 8.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'
        + '<path d="M13.9 4.6 L13.4 9.3 L9.7 7.1 Z" fill="currentColor"/>'
        + '<circle cx="8" cy="12.6" r="1.8" fill="currentColor"/></svg>',
    into: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">'
        + '<path d="M8 1.6 V7.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
        + '<path d="M4.7 6.2 L11.3 6.2 L8 10.4 Z" fill="currentColor"/>'
        + '<circle cx="8" cy="13.4" r="1.8" fill="currentColor"/></svg>',
    out: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">'
        + '<path d="M8 9.4 V5.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
        + '<path d="M4.7 5.8 L11.3 5.8 L8 1.6 Z" fill="currentColor"/>'
        + '<circle cx="8" cy="13.4" r="1.8" fill="currentColor"/></svg>',
    stop: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">'
        + '<rect x="3.5" y="3.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>'
};

/** A VSCode-style square debugger button: the glyph centered, the label only in title/aria-label. */
function debugIconButton(labelKey: string, icon: string, disabled: boolean): any {
    const label = __('aaxis.ontology.flow_editor.' + labelKey);
    return $('<button/>', {
        type: 'button',
        'class': 'aaxis-flow-editor__debug-btn' + (icon === 'stop' ? ' aaxis-flow-editor__debug-btn--stop' : ''),
        title: label,
        'aria-label': label,
        disabled
    }).append($(DEBUG_ICONS[icon]));
}

/** The decreasing auto-dismiss bar under the buttons of a cleanly finished debug session. */
function debugAutoCloseBar(autoClose: {deadline: number; duration: number}): any {
    const remaining = Math.max(0, autoClose.deadline - Date.now());
    return $('<div/>', {'class': 'aaxis-flow-editor__debug-autoclose'}).append(
        $('<div/>', {'class': 'aaxis-flow-editor__debug-autoclose-bar', 'data-role': 'debug-autoclose-bar'})
            .css('width', `${(remaining / autoClose.duration) * 100}%`)
    );
}

/**
 * The debug session's key for a tick's frame: 'root' for the debugged flow (depth 0), else the
 * subflow's id (the keys of `marksByFlow`). An INNER FLOW frame paints on its caller's canvas —
 * `canvasDepth` is that canvas's depth (0 = the debugged flow).
 */
function debugFrameKey(frame: {flowId?: number | string | null; depth?: number; canvasDepth?: number} | null | undefined): string {
    const depth = Number(frame?.canvasDepth ?? frame?.depth ?? 0);
    return frame && depth > 0 && frame.flowId ? String(frame.flowId) : 'root';
}

/** A running inner flow's loop position (a Foreach Loop's; all null for a Call Subflow's). */
interface InnerRun {
    itemVar: string | null;
    iteration: number | null;
    iterations: number | null;
}

/** Fire-and-forget: closes a step-debug walk's run on the server ("debug-stop"). */
function sendDebugStop(contextKey: string, keepalive = false): void {
    apiFetch(routing.generate('aaxis_ontology_flow_debug_stop'), 'POST', {contextKey}, keepalive).catch(() => undefined);
}

/** Which debugger button a request was started from (it carries the spinner meanwhile). */
function debugBusyAction(runAll: boolean, stepInto: boolean, stepOut: boolean): 'runAll' | 'out' | 'into' | 'next' {
    if (runAll) {
        return 'runAll';
    }
    if (stepOut) {
        return 'out';
    }
    return stepInto ? 'into' : 'next';
}

/** The stepping button showing the spinner for a busy action (a subflow visit shows it on Next). */
function spinnerButtonOf(action: string | null): 'runAll' | 'into' | 'out' | 'next' {
    return action === 'runAll' || action === 'into' || action === 'out' ? action : 'next';
}

/** Seeded into a freshly-dropped Endpoint trigger: the Response binding's example shape. */
const ENDPOINT_RESPONSE_EXAMPLE = '{\n    statusCode: 200,\n    body: payload\n}';

/**
 * Step types a fresh drop CANNOT run yet — they need configuration beyond the name, so the new
 * tile starts red (is-config-invalid) until its properties are confirmed/saved complete. MUST
 * mirror FlowStepValidator::isStepConfigValid (server side, where an absent config now counts as
 * incomplete for these types); triggers (seeded {enabled: true}) and the parameterless
 * placeholder types are valid empty and start clean.
 */
const REQUIRES_CONFIG = new Set([
    'choice', 'sub_flow', 'foreach', 'logger', 'event', 'power_automate_webhook', 'email', 'invoke_php', 'queue_message',
    'dwl_transform', 'invoke', 'entity_read', 'entity_write', 'sql_query',
    'file_read', 'file_write', 'file_list', 'file_delete', 'file_rename'
]);

/**
 * Read File's Content type choices (besides None = the raw text): the formats DWL's `read()`
 * parses — the server accepts any type `DataFormats::supports()` knows (text/csv, +json, …).
 */
const FILE_READ_CONTENT_TYPES = ['application/json', 'application/xml', 'application/csv', 'application/dw'];

/** The four tile sides a flow line can attach to. */
type AnchorSide = 'north' | 'south' | 'east' | 'west';

const ANCHOR_SIDES: AnchorSide[] = ['north', 'south', 'east', 'west'];

/** Outward unit vector of each side (canvas coordinates: y grows downward). */
const SIDE_VECTOR: Record<AnchorSide, {dx: number; dy: number}> = {
    north: {dx: 0, dy: -1},
    south: {dx: 0, dy: 1},
    west: {dx: -1, dy: 0},
    east: {dx: 1, dy: 0}
};

/** Inline placement of a tile's "×" port handle on each side (beats the CSS default spot). */
const PORT_STYLE: Record<AnchorSide, {left: string; right: string; top: string; bottom: string; transform: string}> = {
    north: {left: '50%', right: 'auto', top: '-9px', bottom: 'auto', transform: 'translateX(-50%)'},
    south: {left: '50%', right: 'auto', top: 'auto', bottom: '-9px', transform: 'translateX(-50%)'},
    west: {left: '-9px', right: 'auto', top: '50%', bottom: 'auto', transform: 'translateY(-50%)'},
    east: {left: 'auto', right: '-9px', top: '50%', bottom: 'auto', transform: 'translateY(-50%)'}
};

/** The arrow-head marker of each wire branch ('' = a plain, non-choice wire). */
const BRANCH_MARKER: Record<'' | 'matched' | 'not-matched', string> = {
    '': 'url(#aaxis-flow-arrow)',
    matched: 'url(#aaxis-flow-arrow-green)',
    'not-matched': 'url(#aaxis-flow-arrow-red)'
};

interface FlowEditorOptions {
    _sourceElement: any;
    flow?: FlowRecord | null;
    gridSpacing?: number;
    stepSizeFactor?: number;
    listUrl?: string;
    /** The connector create page — offered as "Add new connector…" in the connector pickers (null = not allowed). */
    connectorCreateUrl?: string | null;
}

interface StepMeta {
    category: string;
    icon: string;
    label: string;
    /** A type the toolbox no longer offers (e.g. the old `ms_teams`): drawn as a broken tile. */
    broken?: boolean;
}

interface PlacedStep extends FlowStep {
    id: string;
    el: HTMLElement;
    /** The stored config is incomplete/invalid — the tile renders red and the flow cannot run. */
    invalid?: boolean;
    /**
     * Problems only the SERVER can judge (DWL that does not parse, an invalid cron expression):
     * config key → message, as of the stored config. A key is dropped once its value changes.
     */
    serverProblems?: Record<string, string>;
    /** Which side incoming links arrive at (default west). */
    inSide?: AnchorSide;
    /** Which side each output port leaves from (defaults: port 0 east; choice port 1 south). */
    outSides?: AnchorSide[];
}

/** The tab bar's split controls with a caret menu. */
type SplitMenu = 'toolbox' | 'run';
const SPLIT_MENUS: SplitMenu[] = ['toolbox', 'run'];

/**
 * Flow editor page: a tab bar (one tab per open flow; every editor action as an icon at its
 * right edge — there is no top bar) over a dot-matrix canvas (spacing from System Configuration). Steps are dragged from the
 * floating toolbox onto the canvas as Z×Z tiles (Z = configurable multiple of the dot spacing,
 * default 8×) showing the step icon with the step NAME (unique, up to two rows) centered below.
 * Tiles move freely afterwards, always snapping to the grid; double-click opens the step settings
 * modal. Only one trigger step is allowed — dropping a second one asks to replace it.
 *
 * Flow LINKS are dragged from a tile's "×" output port (right edge; choice exposes two ports,
 * everything else one) onto another tile: each port drives one link (re-dragging re-wires it),
 * each element receives at most ONE incoming link, triggers accept none, and links render as
 * arrows arriving at the target's left-center (2px off the border). Everything is persisted in
 * the flow's `design` (steps carry stable ids; links reference them, so renames are free).
 */
class OntologyFlowEditorComponent extends BaseComponent {
    /**
     * Pointer travel (px) that separates a click from a drag. A `static readonly` is exempt from the
     * no-field-initializer rule below — it belongs to the class, not the instance, so it is set
     * before any constructor runs.
     */
    private static readonly DRAG_THRESHOLD = 5;

    // NO field initializers here: BaseComponent's constructor calls initialize() BEFORE the
    // subclass field initializers would run, and any initializer would then also OVERWRITE what
    // initialize() assigned. Everything is definite-assigned (!) and set up in initialize().
    private $el!: any;
    private flow!: FlowRecord | null;
    private listUrl!: string;
    private connectorCreateUrl!: string | null;
    private spacing!: number;
    private tileSize!: number;
    private stepMeta!: Record<string, StepMeta>;
    private steps!: PlacedStep[];

    private links!: FlowLink[];
    private discarding!: boolean;
    private pendingTabIds!: number[];
    /** While true, tab switches keep the debug session alive (the subflow visit). */
    private debugVisiting!: boolean;
    /** Synchronous copy of the flow catalog once fetched (context menus need sync reads). */
    private catalogFlowRecords!: FlowRecord[] | null;
    /** Seconds before a FINISHED debug pane closes itself (System Configuration; 0 = never). */
    private debugAutoCloseSeconds!: number;
    /** Index of the tab being dragged for reordering (null when no tab drag is active). */
    private tabDragIndex!: number | null;
    /** True while Save all is persisting the dirty tabs (both save buttons disabled). */
    private savingAll!: boolean;
    /** A single-tab Save is in flight (keeps its button disabled across re-syncs). */
    private saving!: boolean;
    private dirtyChecker!: () => boolean;
    /** Where the pointer last was over the canvas (plane coordinates) — a keyboard paste lands there. */
    private lastCanvasPoint!: {x: number; y: number} | null;
    private onOpenLinkBefore!: (e: any) => void;
    private onBeforeRefresh!: (queue: any[]) => void;
    /** The page's own browser title, which the edited flow's name is put in front of. */
    private baseTitle!: string;
    private onPageAfterChange!: () => void;
    // Sub-flow entry marker: the id of the step the flow "starts at" when there is no trigger,
    // drawn as an origin-less arrow into that step.
    private startId!: string | null;
    private wires!: SVGSVGElement;
    /** The routed polyline of every drawn link (canvas coordinates) — a toolbox drop on a line uses them. */
    private linkRoutes!: Array<{link: FlowLink; points: Point[]}>;
    private selection!: Set<PlacedStep>;
    /** Step ids of the ACTIVE canvas carrying a debug breakpoint (see toggleBreakpoint). */
    private breakpoints!: Set<string>;
    /** Trigger breakpoints armed on the server: flow id → the arm's token (see syncTriggerArms). */
    private armTokens!: Map<number, string>;
    private armTimer!: number | null;
    /**
     * The toolbox sections behave as an ACCORDION (opening one collapses the others) until the
     * user presses Expand all; then several stay open until Collapse all, or until they collapse
     * all but one themselves. Window state only — every editor page starts as an accordion.
     */
    private toolboxMultiOpen!: boolean;
    private armBusy!: boolean;
    /** A caught run that arrived while a debug session was open: debugged once it closes. */
    private pendingCapture!: {flowId: number; key: string; trigger: string} | null;
    private menuEl!: HTMLElement | null;
    private redrawScheduled!: boolean;
    private savedState!: string;
    /** The ACTIVE canvas's undo/redo history (each tab stashes its own). */
    private history!: UndoHistory;
    /** A change is waiting for its history capture (one per task, so one per user action). */
    private undoCaptureQueued!: boolean;

    private panelDrag!: {pointerId: number; dx: number; dy: number} | null;
    private tabs!: EditorTab[];
    private activeTab!: number;
    /**
     * Toolbox → canvas drag. `el` is null until the pointer has actually moved past
     * {@see DRAG_THRESHOLD}: a plain click on a toolbox item must not spawn anything.
     */
    private ghostDrag!: {
        pointerId: number;
        type: string;
        el: HTMLElement | null;
        startX: number;
        startY: number;
        /** The line a release right now would splice the new element into (highlighted). */
        link?: FlowLink | null;
        /** What hovering that line moved to show the splice ahead of the drop ({@see showSplicePreview}). */
        preview?: SplicePreview | null;
    } | null;
    private stepDrag!: {
        pointerId: number;
        step: PlacedStep;
        dx: number;
        dy: number;
        // Other selected tiles moving along, as offsets relative to the dragged one (an inner
        // flow's elements always travel with their box).
        group: {step: PlacedStep; offX: number; offY: number}[];
        /** Where the dragged tile started — a drop the inner-flow rules refuse goes back there. */
        origin: {x: number; y: number};
        /** The tile actually moved (a plain click must not reorder an inner flow). */
        moved: boolean;
        /** The inner flow highlighted as the drop target under the pointer. */
        dropBox: PlacedStep | null;
    } | null;
    /**
     * Drawing a wire. `editing` is set when the user grabbed the ARROW of an existing link to
     * re-route it: that link is pulled out of `links` for the duration of the drag and either
     * re-added (retargeted / cancelled) or left out (deleted) on drop.
     */
    private linkDrag!: {
        pointerId: number;
        from: PlacedStep;
        fromPort: number;
        path: SVGPathElement;
        target: PlacedStep | null;
        editing: FlowLink | null;
    } | null;
    private marqueeDrag!: {pointerId: number; x0: number; y0: number; el: HTMLElement; moved: boolean} | null;
    /** Active Debug / Run Now session (the sidebar); steps+links are a SNAPSHOT taken at start. */
    private debugSession!: {
        mode: 'step' | 'run';
        input: Record<string, any>;
        steps: {id: string; type: string; name: string; config: Record<string, any> | null}[];
        links: {from: string; fromPort: number; to: string}[];
        context: Record<string, any> | null;
        /** Where the server's preview cut the context (JSON Pointer → true size). */
        truncated: Record<string, number>;
        /** Server-side session handle: the context lives in the app cache between step calls. */
        contextKey: string | null;
        /** A debug-step request is on its way — its answer carries the newest contextKey. */
        pending: boolean;
        index: number;
        total: number;
        done: boolean;
        busy: boolean;
        /** Which sidebar button started the in-flight request — it carries the spinner. */
        busyAction: 'next' | 'runAll' | 'into' | 'out' | 'visit' | null;
        error: string | null;
        statusLabel: string;
        /** Amber ids per canvas (key: flow id, or 'root' for the debugged flow) — a tab switch
         * re-renders the canvas, so the marks are repainted from here. */
        marksByFlow: Record<string, string[]>;
        /**
         * The INNER FLOWS running right now, per canvas (same keys as marksByFlow) → box id → its
         * loop position: the box is light orange until the run that entered it completes.
         */
        innerRuns: Record<string, Record<string, InnerRun>>;
        failedId: string | null;
        /** The debugged flow's tab index — where 'returned' transitions come home to. */
        homeIndex: number;
        /** What the next tick would execute — Step into appears when it is a subflow invoker. */
        next: {id: string; name: string; type: string} | null;
        /** The canvas `next` belongs to (same keys as marksByFlow) — it is painted orange there. */
        nextKey: string | null;
        /** Current frame depth (0 = the debugged flow) — Step out appears inside a subflow. */
        depth: number;
        /** The auto-dismiss countdown once the run FINISHED (config seconds; 0 = never). */
        autoClose: {deadline: number; duration: number; timer: number} | null;
    } | null;
    private debugUi!: {$status: any; $vars: any; $actions: any; evalField: any; $evalRun: any} | null;
    private onPointerMove!: (e: PointerEvent) => void;
    private onPointerUp!: (e: PointerEvent) => void;
    private onPointerCancel!: (e: PointerEvent) => void;
    private onDocPointerDown!: (e: PointerEvent) => void;
    /**
     * Catalogs the step settings panel needs (systems+entities, connectors), fetched at most ONCE
     * per editor session. Reopening a reader/writer panel used to re-request both every time, and a
     * round trip costs well over a second in dev (kernel boot, not the queries) — so the panel took
     * seconds to populate on every double-click. Holding the promises makes reopening instant.
     * Null = not requested yet (or the last attempt failed and may be retried).
     */
    private catalogEntities!: Promise<any> | null;
    private catalogConnectors!: Promise<any> | null;
    private catalogFlows!: Promise<any> | null;
    private catalogPhpClasses!: Promise<any> | null;
    private catalogMq!: Promise<MqCatalog> | null;
    /** Makes the topic datalists' ids unique. */
    private datalistSeq!: number;
    private phpMethodsCache!: Record<string, Promise<any>>;

    initialize(options: FlowEditorOptions): void {
        this.$el = options._sourceElement;
        this.flow = options.flow || null;
        this.listUrl = options.listUrl || routing.generate('aaxis_ontology_flows');
        this.connectorCreateUrl = options.connectorCreateUrl || null;
        this.stepMeta = {};
        this.catalogEntities = null;
        this.catalogConnectors = null;
        this.catalogFlows = null;
        this.catalogPhpClasses = null;
        this.catalogMq = null;
        this.datalistSeq = 0;
        this.phpMethodsCache = {};
        this.steps = [];
        this.links = [];
        this.linkRoutes = [];
        this.startId = null;
        this.selection = new Set();
        this.breakpoints = new Set();
        this.armTokens = new Map();
        this.armTimer = null;
        this.toolboxMultiOpen = false;
        this.armBusy = false;
        this.pendingCapture = null;
        this.menuEl = null;
        this.redrawScheduled = false;
        this.savedState = '';
        this.history = {undo: [], redo: [], current: null};
        this.undoCaptureQueued = false;
        this.panelDrag = null;
        this.ghostDrag = null;
        this.stepDrag = null;
        this.linkDrag = null;
        this.marqueeDrag = null;
        this.debugSession = null;
        this.debugUi = null;
        this.onPointerMove = (e: PointerEvent): void => this.pointerMove(e);
        this.onPointerUp = (e: PointerEvent): void => this.pointerUp(e);
        this.onPointerCancel = (e: PointerEvent): void => this.pointerCancel(e);
        // Closes the context menu on any press outside it (including outside the editor).
        this.onDocPointerDown = (e: PointerEvent): void => {
            if (this.menuEl && !this.menuEl.contains(e.target as Node)) {
                this.closeContextMenu();
            }
        };

        this.spacing = Math.min(100, Math.max(4, Number(options.gridSpacing) || 10));
        const factor = Math.min(16, Math.max(2, Number(options.stepSizeFactor) || 8));
        this.debugAutoCloseSeconds = Math.max(0, Number((options as any).debugAutoCloseSeconds ?? 15) || 0);
        this.tabDragIndex = null;
        this.savingAll = false;
        this.saving = false;
        this.tileSize = factor * this.spacing;

        this.syncFlowNameDisplay();

        // Dot-matrix spacing is a CSS custom property so the SCSS owns the pattern itself.
        this.canvas().style.setProperty('--aaxis-flow-grid', `${this.spacing}px`);

        // type → {category, icon, label}, harvested from the server-rendered toolbox items.
        this.$el.find('[data-role="toolbox"] [data-step-type]').each((_i: number, el: HTMLElement) => {
            const $item = $(el);
            this.stepMeta[String($item.data('stepType'))] = {
                category: String($item.data('stepCategory')),
                icon: String($item.data('stepIcon')),
                label: String($item.data('stepLabel'))
            };
        });

        // Fill the viewport below Oro's page chrome exactly (the CSS calc is only a fallback) and
        // keep it fitted — and the toolbox reachable — across window resizes.
        this.fitEditorHeight();
        $(window).on('resize.aaxisFlowEditor', () => {
            this.fitEditorHeight();
            this.clampToolboxIntoView();
        });

        // Unsaved-changes guards, ANY open tab counts: the browser's native prompt for close /
        // reload / external URLs, the same mediator hook Oro's PageStateView uses for its forms
        // for in-app (pushState) navigation and the toolbar refresh, plus the checker registry
        // other components (grid inline editing, config form, hidden redirects) consult.
        this.discarding = false;
        this.debugVisiting = false;
        this.catalogFlowRecords = null;
        this.dirtyChecker = () => this.anyTabDirty();
        this.lastCanvasPoint = null;
        pageStateChecker.registerChecker(this.dirtyChecker);
        // Closing or reloading the browser tab ends an open debug session too.
        $(window).on('pagehide.aaxisFlowEditor', () => this.stopDebugRun(true));
        $(window).on('beforeunload.aaxisFlowEditor', (e: any) => {
            if (this.anyTabDirty()) {
                e.preventDefault();
                const message = __('oro.ui.leave_page_with_unsaved_data_confirm');
                (e.originalEvent || e).returnValue = message;
                return message;
            }
        });
        this.onOpenLinkBefore = (e: any) => {
            if (!e.prevented && this.anyTabDirty()) {
                e.prevented = !window.confirm(__('oro.ui.leave_page_with_unsaved_data_confirm'));
            }
        };
        mediator.on('openLink:before', this.onOpenLinkBefore);
        this.onBeforeRefresh = (queue: any[]) => {
            if (this.anyTabDirty()) {
                const deferred = ($ as any).Deferred();
                if (window.confirm(__('oro.ui.leave_page_with_unsaved_data_confirm'))) {
                    deferred.resolve();
                } else {
                    deferred.reject();
                }
                queue.push(deferred);
            }
        };
        mediator.on('page:beforeRefresh', this.onBeforeRefresh);
        // The browser tab names the flow being edited (synced with every tab render). A full page
        // load may still set Oro's title after this component starts — re-apply once it settled.
        this.baseTitle = document.title;
        this.onPageAfterChange = () => this.syncDocumentTitle();
        mediator.once('page:afterChange', this.onPageAfterChange);

        this.buildWires();
        this.restore();
        this.applyInvalidStepNames((this.flow && (this.flow as any).invalidSteps) || [], this.flow?.invalidFields);
        this.restoreBreakpoints();
        this.restoreToolboxState();
        // Sync the toggle's active state with however the restore left the toolbox.
        this.setToolboxVisible(!this.toolbox().hidden, false);
        this.markSaved();
        // The tab bar: the URL's flow is the first tab; more open via the folder/+ action tabs.
        // ?tabs= (a previous session's open set) is parsed BEFORE anything rewrites the URL.
        this.pendingTabIds = (new URLSearchParams(window.location.search).get('tabs') || '')
            .split(',')
            .map(x => Number.parseInt(x, 10))
            .filter(n => Number.isFinite(n) && n > 0);
        this.tabs = [{flow: this.flow, design: null, savedState: null, invalidNames: (this.flow as any)?.invalidSteps || []}];
        this.activeTab = 0;
        this.renderTabs();
        this.restoreTabsFromUrl();
        this.$el.on('click.aaxisFlowEditor', '[data-role="tab"]', (e: any) => {
            e.preventDefault();
            this.switchTab(Number($(e.currentTarget).data('tabIndex')));
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="tab-close"]', (e: any) => {
            e.preventDefault();
            e.stopPropagation();
            this.closeTab(Number($(e.currentTarget).closest('[data-role="tab"]').data('tabIndex')));
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="tab-open"]', (e: any) => {
            e.preventDefault();
            this.openFlowPicker();
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="tab-add"]', (e: any) => {
            e.preventDefault();
            this.tabs.push({flow: null, design: null, savedState: null, invalidNames: []});
            this.switchTab(this.tabs.length - 1);
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="tab-close-all"]', (e: any) => {
            e.preventDefault();
            this.closeEditor();
        });
        // Warm the settings catalogs in the background so the first panel opens instantly too.
        this.prefetchCatalogs();
        this.openToolboxStartSection();

        // While the finished-debug COUNTDOWN runs, any click outside the debug pane (the design
        // space) dismisses it immediately — the user is back to work, no need to wait it out.
        // The click keeps its normal effect (select a tile, open a menu, …).
        this.$el.on('click.aaxisFlowEditor', (e: any) => {
            if (this.debugSession?.autoClose && !$(e.target).closest('[data-role="debugger"]').length) {
                this.closeDebugSession();
            }
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="save-all"]', (e: any) => {
            e.preventDefault();
            this.saveAll();
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="save"]', (e: any) => {
            e.preventDefault();
            this.save();
        });
        this.$el.on('pointerdown.aaxisFlowEditor', '[data-role="toolbox-handle"]', (e: any) => {
            this.closeContextMenu();
            this.clearSelection();
            // The buttons inside the handle (expand/collapse all, hide) must click, not start a drag.
            if (e.originalEvent.button === 0 && !$(e.target).closest('button').length) {
                this.startPanelDrag(e.originalEvent as PointerEvent);
            }
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="toolbox-toggle"]', (e: any) => {
            e.preventDefault();
            this.closeContextMenu();
            this.clearSelection();
            // DOM lib types `hidden` as string | boolean ("until-found") — coerce for the toggle.
            this.setToolboxVisible(Boolean(this.toolbox().hidden));
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="toolbox-hide"]', (e: any) => {
            e.preventDefault();
            this.setToolboxVisible(false);
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="toolbox-expand-all"], [data-role="toolbox-collapse-all"]', (e: any) => {
            e.preventDefault();
            const collapse = $(e.currentTarget).data('role') === 'toolbox-collapse-all';
            // Expand all lets several sections stay open; Collapse all brings the accordion back.
            this.toolboxMultiOpen = !collapse;
            this.collapseToolboxSections(collapse);
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="view-source"]', (e: any) => {
            e.preventDefault();
            this.openViewSource();
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="flow-history"]', (e: any) => {
            e.preventDefault();
            this.openFlowHistory();
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="organize"]', (e: any) => {
            e.preventDefault();
            this.closeSplitMenu();
            this.closeContextMenu();
            this.clearSelection();
            this.organizeSteps();
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="debug"]', (e: any) => {
            e.preventDefault();
            this.closeContextMenu();
            this.closeSplitMenu();
            // Run Now: the whole flow in one request; the sidebar shows the result at the end.
            this.collectDebugInput(input => this.startDebugSession('run', input));
        });
        // The carets next to the toolbox toggle and Run Now open their sub-options (Organize, Debug).
        this.$el.on('click.aaxisFlowEditor', '[data-role="toolbox-menu-toggle"], [data-role="run-menu-toggle"]', (e: any) => {
            e.preventDefault();
            this.closeContextMenu();
            const name: SplitMenu = $(e.currentTarget).data('role') === 'run-menu-toggle' ? 'run' : 'toolbox';
            if (this.$el.find(`[data-role="${name}-menu"]`).prop('hidden')) {
                this.openSplitMenu(name);
            } else {
                this.closeSplitMenu(name);
            }
        });
        this.$el.on('click.aaxisFlowEditor', '[data-role="debug-step"]', (e: any) => {
            e.preventDefault();
            this.closeContextMenu();
            this.closeSplitMenu();
            // Debug: step-by-step in the sidebar — variables, stepper buttons, DWL evaluator.
            this.collectDebugInput(input => this.startDebugSession('step', input));
        });
        this.$el.on('pointerdown.aaxisFlowEditor', '[data-role="toolbox"] [data-step-type]', (e: any) => {
            this.closeContextMenu();
            this.clearSelection();
            if (e.originalEvent.button === 0) {
                this.startGhostDrag(e.originalEvent as PointerEvent, String($(e.currentTarget).data('stepType')));
            }
        });
        // Toolbox sections expand/collapse with a click anywhere on their title (the label or the
        // +/- at its right).
        this.$el.on('click.aaxisFlowEditor', '.aaxis-flow-editor__toolbox-section-title', (e: any) => {
            e.preventDefault();
            e.stopPropagation();
            const $section = $(e.currentTarget).closest('.aaxis-flow-editor__toolbox-section');
            const expanding = $section.hasClass('is-collapsed');
            this.setSectionCollapsed($section, !expanding);
            if (expanding && !this.toolboxMultiOpen) {
                // Accordion: the section opened is the only one open.
                this.toolboxSections().not($section).each((_i: number, other: HTMLElement) => this.setSectionCollapsed($(other), true));
            } else if (!expanding && this.toolboxMultiOpen && this.toolboxSections().not('.is-collapsed').length <= 1) {
                // The user folded it back down to one section: the accordion is back.
                this.toolboxMultiOpen = false;
            }
            this.clampToolboxIntoView(); // the content height changed
        });
        // Dragging the arrow head of an existing wire re-routes that wire.
        this.$el.on('pointerdown.aaxisFlowEditor', '[data-role="wire-end"]', (e: any) => {
            this.closeContextMenu();
            if (e.originalEvent.button !== 0) {
                return;
            }
            const group = (e.currentTarget as SVGElement).parentElement as unknown as SVGGElement | null;
            if (!group) {
                return;
            }
            const link = this.wireGroupLink(group);
            if (link) {
                e.stopPropagation();
                this.startRelinkDrag(e.originalEvent as PointerEvent, link);
            }
        });
        this.$el.on('pointerdown.aaxisFlowEditor', '[data-role="port"]', (e: any) => {
            this.closeContextMenu();
            const stepEl = (e.currentTarget as HTMLElement).closest('[data-role="step"]') as HTMLElement;
            const step = this.steps.find(s => s.el === stepEl);
            if (step && e.originalEvent.button === 0) {
                this.startLinkDrag(e.originalEvent as PointerEvent, step, Number($(e.currentTarget).data('port')) || 0);
            }
        });
        this.$el.on('pointerdown.aaxisFlowEditor', '[data-role="step"]', (e: any) => {
            this.closeContextMenu();
            // Ports start a link drag, not a tile move.
            if ($(e.target).closest('[data-role="port"]').length) {
                return;
            }
            const step = this.steps.find(s => s.el === e.currentTarget);
            if (!step) {
                return;
            }
            // Clicking a step selects it; clicking inside an existing multi-selection keeps it
            // (so the group survives a right-click or an accidental micro-drag).
            if (!this.selection.has(step)) {
                this.select([step]);
            }
            if (e.originalEvent.button === 0) {
                this.startStepDrag(e.originalEvent as PointerEvent, e.currentTarget as HTMLElement);
            }
        });
        this.$el.on('pointerdown.aaxisFlowEditor', '[data-role="canvas"]', (e: any) => {
            this.closeContextMenu();
            // Only the bare canvas (not tiles/toolbox/ports) starts a rubber-band selection.
            if (e.target === this.canvas() && e.originalEvent.button === 0) {
                this.startMarquee(e.originalEvent as PointerEvent);
            }
        });
        this.$el.on('contextmenu.aaxisFlowEditor', '[data-role="step"]', (e: any) => {
            e.preventDefault();
            const step = this.steps.find(s => s.el === e.currentTarget);
            if (step) {
                this.openContextMenu(e.originalEvent as PointerEvent, step);
            }
        });
        // Right-click on EMPTY canvas (tiles and wires have their own menus): Paste, landing the
        // copied group's top-left corner where the menu was opened.
        this.$el.on('contextmenu.aaxisFlowEditor', '[data-role="canvas"]', (e: any) => {
            if (e.target !== this.canvas()) {
                return;
            }
            e.preventDefault();
            const ev = e.originalEvent as PointerEvent;
            const bounds = this.canvas().getBoundingClientRect();
            const at = {x: ev.clientX - bounds.left, y: ev.clientY - bounds.top};
            this.showMenuAt(ev, addItem => {
                addItem(__('aaxis.ontology.flow_editor.menu_paste'), 'fa-clipboard', () => this.pasteFromClipboard(at));
            });
        });
        // KEYBOARD copy / paste (Cmd/Ctrl+C, Cmd/Ctrl+V) of flow elements. The browser's native
        // clipboard events carry the text WITHOUT the async Clipboard API's permission prompt —
        // the menu's Paste depends on that permission, which a browser may refuse. Text fields,
        // selected text and open popups keep the browser's own copy/paste.
        this.$el.on('pointermove.aaxisFlowEditor', '[data-role="canvas-viewport"]', (e: any) => {
            const bounds = this.canvas().getBoundingClientRect();
            this.lastCanvasPoint = {x: e.originalEvent.clientX - bounds.left, y: e.originalEvent.clientY - bounds.top};
        });
        $(document).on('copy.aaxisFlowClipboard', (e: any) => {
            const event = (e.originalEvent || e) as ClipboardEvent;
            const steps = this.copyableSelection();
            if (!steps.length || !event.clipboardData || !this.ownsEditorShortcut(event)
                || (window.getSelection()?.toString() || '') !== '') {
                return;
            }
            event.clipboardData.setData('text/plain', JSON.stringify(buildClipboardDoc(steps, this.links), null, 2));
            event.preventDefault();
            messenger.notificationFlashMessage('success', __('aaxis.ontology.flow_editor.copy_done', {count: steps.length}));
        });
        // Ctrl/⌘+Z undoes the last canvas change, Ctrl/⌘+Shift+Z (or Ctrl+Y) redoes it. Text
        // fields keep the browser's own undo; nothing happens mid-gesture or while debugging
        // (rebuilding the canvas would end the session).
        $(document).on('keydown.aaxisFlowClipboard', (e: any) => {
            const event = (e.originalEvent || e) as KeyboardEvent;
            // Escape abandons a drag out of the toolbox (and puts back what its preview moved).
            if (event.key === 'Escape' && this.ghostDrag) {
                event.preventDefault();
                this.cancelGhostDrag();
                return;
            }
            const direction = this.historyShortcut(event);
            if (direction === null) {
                return;
            }
            event.preventDefault();
            if (!this.debugSession && !this.stepDrag && !this.ghostDrag && !this.linkDrag && !this.marqueeDrag) {
                this.stepHistory(direction);
            }
        });
        $(document).on('paste.aaxisFlowClipboard', (e: any) => {
            const event = (e.originalEvent || e) as ClipboardEvent;
            if (!event.clipboardData || !this.ownsEditorShortcut(event)) {
                return;
            }
            event.preventDefault();
            this.pasteText(event.clipboardData.getData('text/plain'), this.keyboardPastePoint());
        });
        this.$el.on('contextmenu.aaxisFlowEditor', '[data-role="start-group"]', (e: any) => {
            e.preventDefault();
            this.showMenuAt(e.originalEvent as PointerEvent, addItem => {
                addItem(__('aaxis.ontology.flow_editor.menu_remove'), 'fa-trash-o', () => this.setStart(null));
            });
        });
        this.$el.on('contextmenu.aaxisFlowEditor', '[data-role="wire-group"]', (e: any) => {
            e.preventDefault();
            const link = this.wireGroupLink(e.currentTarget as SVGGElement);
            if (link) {
                this.openLinkContextMenu(e.originalEvent as PointerEvent, link);
            }
        });
        // The glyph after a Call Subflow / Foreach Loop name: Cmd/Alt (or Ctrl)+click opens what it invokes.
        this.$el.on('click.aaxisFlowEditor', '[data-role="step-link"]', (e: any) => {
            const ev = e.originalEvent as MouseEvent;
            if (!ev.metaKey && !ev.altKey && !ev.ctrlKey) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            const stepEl = (e.currentTarget as HTMLElement).closest('[data-role="step"]');
            const from = this.steps.find(st => st.el === stepEl) || null;
            const target = from ? this.invokedTarget(from) : null;
            if (target) {
                this.closeContextMenu();
                target.open();
            }
        });
        this.$el.on('dblclick.aaxisFlowEditor', '[data-role="step"]', (e: any) => {
            const step = this.steps.find(s => s.el === e.currentTarget);
            if (step) {
                this.openStepSettings(step);
            }
        });
    }

    /** The link a rendered wire group stands for (its data-from / data-from-port / data-to). */
    private wireGroupLink(group: SVGElement): FlowLink | undefined {
        const {from, fromPort, to} = group.dataset;
        const port = Number(fromPort) || 0;
        return this.links.find(l => l.from === from && l.fromPort === port && l.to === to);
    }

    /**
     * Sizes the editor to end at the viewport bottom (minus a small page margin): the measured
     * top position adapts to whatever chrome Oro renders above it, where the CSS calc fallback
     * can only guess — the difference is the "dead" stripe of unused page below the canvas.
     */
    private fitEditorHeight(): void {
        const root: HTMLElement = this.$el.hasClass('aaxis-flow-editor')
            ? this.$el[0]
            : this.$el.find('.aaxis-flow-editor')[0];
        if (!root) {
            return;
        }
        const top = root.getBoundingClientRect().top;
        root.style.minHeight = `${Math.max(320, window.innerHeight - top - 16)}px`;
    }

    /** The content plane where steps/wires live — every canvas coordinate is measured on it. */
    private canvas(): HTMLElement {
        return this.$el.find('[data-role="canvas"]')[0];
    }

    /** The scroll viewport around the content plane (also the toolbox's pinning area). */
    private canvasViewport(): HTMLElement {
        return this.$el.find('[data-role="canvas-viewport"]')[0];
    }

    /**
     * Sizes the content plane to the step extent (plus one tile of margin), so anything placed
     * beyond the visible area shows up as scrollbars on the viewport instead of being clipped.
     * The plane's CSS min 100% keeps it at least viewport-sized.
     */
    private syncCanvasExtent(): void {
        const inner = this.canvas();
        let maxX = 0;
        let maxY = 0;
        for (const step of this.steps) {
            const {w, h} = this.stepSize(step);
            maxX = Math.max(maxX, step.x + w);
            maxY = Math.max(maxY, step.y + h);
        }
        inner.style.width = maxX > 0 ? `${maxX + this.tileSize}px` : '';
        inner.style.height = maxY > 0 ? `${maxY + this.tileSize}px` : '';
    }

    private toolbox(): HTMLElement {
        return this.$el.find('[data-role="toolbox"]')[0];
    }

    /** SVG layer for the flow links: first child of the canvas so tiles paint above the wires. */
    private buildWires(): void {
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('class', 'aaxis-flow-editor__wires');
        const defs = document.createElementNS(SVG_NS, 'defs');
        // One arrow head per wire color: the default blue plus the choice branches (markers cannot
        // inherit their wire's stroke, so each branch needs its own tinted twin).
        [['aaxis-flow-arrow', ''], ['aaxis-flow-arrow-green', 'matched'], ['aaxis-flow-arrow-red', 'not-matched']]
            .forEach(([id, branch]) => {
                const marker = document.createElementNS(SVG_NS, 'marker');
                marker.setAttribute('id', id);
                if (branch !== '') {
                    marker.dataset.branch = branch;
                }
                marker.setAttribute('viewBox', '0 0 10 10');
                marker.setAttribute('refX', '9');
                marker.setAttribute('refY', '5');
                marker.setAttribute('markerWidth', '7');
                marker.setAttribute('markerHeight', '7');
                marker.setAttribute('orient', 'auto-start-reverse');
                const tip = document.createElementNS(SVG_NS, 'path');
                tip.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
                marker.appendChild(tip);
                defs.appendChild(marker);
            });
        svg.appendChild(defs);
        this.canvas().prepend(svg);
        this.wires = svg;
    }

    /** The branch a link carries: green/red for a choice source, '' for everything else. */
    private linkBranch(link: FlowLink): '' | 'matched' | 'not-matched' {
        const src = this.stepById(link.from);
        if (!src || portCount(src.type) !== 2) {
            return '';
        }
        return link.fromPort === 0 ? 'matched' : 'not-matched';
    }

    /** Colors an in-drag temp wire like the link it would create (branch stroke + arrow head). */
    private brandTempWire(path: SVGPathElement, from: PlacedStep, fromPort: number): void {
        const branch = this.linkBranch({from: from.id, fromPort, to: ''});
        if (branch === '') {
            path.setAttribute('marker-end', BRANCH_MARKER['']);
            return;
        }
        path.dataset.branch = branch;
        path.setAttribute('marker-end', BRANCH_MARKER[branch]);
    }

    // --- Inner flows (containers of auto-chained elements) --------------------------------

    private isInner(step: {type: string} | null | undefined): boolean {
        return step?.type === INNER_FLOW;
    }

    /** Types that may live inside an inner flow: anything but a trigger or another inner flow. */
    private canJoinInner(type: string): boolean {
        return type !== INNER_FLOW && this.stepMeta[type]?.category !== 'trigger';
    }

    /**
     * Every element of an inner flow — its main row and every Choice's FALSE lane (ids that
     * resolve to nothing or to a type an inner flow cannot hold are skipped).
     */
    private innerMembers(container: PlacedStep): PlacedStep[] {
        return innerMemberIds(container.config)
            .map(id => this.stepById(id))
            .filter((s): s is PlacedStep => s !== null && this.canJoinInner(s.type));
    }

    /** The inner flow holding `step` (in any of its lanes), or null when it lies on the canvas itself. */
    private innerContainerOf(step: PlacedStep): PlacedStep | null {
        return this.steps.find(s => this.isInner(s) && innerMemberIds(s.config).includes(step.id)) || null;
    }

    /** An inner flow's lanes as stored: '' = the main row, a Choice's id = that Choice's false lane. */
    private innerLanes(container: PlacedStep): Map<string, string[]> {
        const lanes = new Map<string, string[]>([['', innerChildIds(container.config)]]);
        Object.entries(innerBranchIds(container.config)).forEach(([choice, ids]) => lanes.set(choice, ids));
        return lanes;
    }

    /** Stores lanes into the config: `children` = the main row, `branches` only while a false lane holds something. */
    private writeInnerLanes(container: PlacedStep, lanes: Map<string, string[]>): void {
        container.config = innerLanesConfig(container.config, lanes);
    }

    /** Padding around (and gap between) the elements of an inner flow — half a tile, on the grid. */
    private innerPad(): number {
        return Math.max(this.spacing, this.snap(this.tileSize / 2));
    }

    /** Offset of the first row from the box's top edge (the header strip above it). */
    private innerTop(): number {
        return this.snap(this.tileSize / 2);
    }

    /**
     * An inner flow's box for a grid of `cols` × `rows` element cells: rows stacked one tile + pad
     * apart below the header, two tiles tall and wide at least (the original single row).
     */
    private innerBoxSize(cols: number, rows: number): {w: number; h: number} {
        const pad = this.innerPad();
        const pitch = this.tileSize + pad;
        const width = cols > 0 ? pad + cols * pitch : 0;
        const height = 2 * this.tileSize + (Math.max(1, rows) - 1) * pitch;
        return {w: Math.max(2 * this.tileSize, width), h: height};
    }

    /**
     * Where everything of an inner flow sits, in cells: the main row on row 0 from column 0, and
     * each Choice's FALSE lane starting right BELOW it (an empty one keeps one slot — a drop
     * target), on the first row down where the lane fits and the red line can drop straight to
     * it. Choices are handled right to left (depth first), so a lane to the left can always pass
     * below the ones to its right; a nesting so deep that no free drop exists crosses instead.
     */
    private innerGrid(container: PlacedStep): {cells: Map<string, {row: number; col: number}>; lanes: Array<{key: string; row: number; col: number; ids: string[]}>; rows: number; cols: number} {
        const stored = this.innerLanes(container);
        const cells = new Map<string, {row: number; col: number}>();
        const lanes: Array<{key: string; row: number; col: number; ids: string[]}> = [];
        const used = new Set<string>();
        const seen = new Set<string>();
        let rows = 1;
        let cols = 0;
        const usable = (id: string): boolean => {
            const step = this.stepById(id);
            return step !== null && this.canJoinInner(step.type) && !seen.has(id);
        };
        const laneIds = (key: string): string[] => (stored.get(key) || []).filter(usable);
        const fits = (row: number, col: number, span: number, from: number, crossing: boolean): boolean => {
            for (let c = col; c < col + span; c++) {
                if (used.has(`${row}:${c}`)) {
                    return false;
                }
            }
            for (let r = from + 1; !crossing && r < row; r++) {
                if (used.has(`${r}:${col}`)) {
                    return false;
                }
            }
            return true;
        };
        const place = (key: string, row: number, col: number): void => {
            const ids = laneIds(key);
            ids.forEach(id => seen.add(id));
            lanes.push({key, row, col, ids});
            const span = Math.max(1, ids.length);
            for (let c = col; c < col + span; c++) {
                used.add(`${row}:${c}`);
            }
            rows = Math.max(rows, row + 1);
            cols = Math.max(cols, key === '' && ids.length === 0 ? 0 : col + span);
            ids.forEach((id, i) => cells.set(id, {row, col: col + i}));
            [...ids].reverse().forEach(id => {
                if (this.stepById(id)?.type !== 'choice') {
                    return;
                }
                const at = cells.get(id) as {row: number; col: number};
                const span2 = Math.max(1, laneIds(id).length);
                let target = at.row + 1;
                const crossing = !Array.from({length: 64}, (_v, k) => at.row + 1 + k).some(r => fits(r, at.col, span2, at.row, false));
                while (!fits(target, at.col, span2, at.row, crossing)) {
                    target++;
                }
                for (let r = at.row + 1; r < target; r++) {
                    used.add(`${r}:${at.col}`); // the red line's way down
                }
                place(id, target, at.col);
            });
        };
        place('', 0, 0);
        return {cells, lanes, rows, cols};
    }

    /** A tile's footprint on the canvas (square tiles; inner flows are boxes). */
    private stepSize(step: PlacedStep): {w: number; h: number} {
        if (!this.isInner(step)) {
            return {w: this.tileSize, h: this.tileSize};
        }
        const grid = this.innerGrid(step);
        return this.innerBoxSize(grid.cols, grid.rows);
    }

    /** The inner flow whose box contains the canvas point (px, py), skipping `except`. */
    private innerAt(px: number, py: number, except?: PlacedStep): PlacedStep | null {
        return this.steps.find(s => {
            if (!this.isInner(s) || s === except) {
                return false;
            }
            const {w, h} = this.stepSize(s);
            return px >= s.x && px <= s.x + w && py >= s.y && py <= s.y + h;
        }) || null;
    }

    /**
     * Where an element released at canvas (px, py) lands in an inner flow: the lane on that row
     * whose span (one slot past its end included) holds the point — else the row's nearest lane,
     * else the main row — and, in it, before/after the elements beside it (`moving` not counted).
     */
    private innerDropTarget(container: PlacedStep, px: number, py: number, moving?: PlacedStep): {lane: string; index: number} {
        const grid = this.innerGrid(container);
        const pad = this.innerPad();
        const pitch = this.tileSize + pad;
        const row = Math.min(grid.rows - 1, Math.max(0, Math.floor((py - container.y - this.innerTop() + pad / 2) / pitch)));
        const col = Math.floor((px - container.x - pad / 2) / pitch);
        const inRow = grid.lanes.filter(l => l.row === row);
        const distance = (l: {col: number; ids: string[]}): number => (col < l.col ? l.col - col : Math.max(0, col - (l.col + l.ids.length)));
        const lane = inRow.find(l => distance(l) === 0)
            || [...inRow].sort((a, b) => distance(a) - distance(b))[0]
            || grid.lanes[0];
        const index = lane.ids
            .filter(id => id !== moving?.id)
            .filter(id => {
                const step = this.stepById(id);
                return step !== null && step.x + this.tileSize / 2 < px;
            }).length;
        return {lane: lane.key, index};
    }

    /** Whether a lane lies in `choice`'s own false path (its lane, or one nested below it). */
    private laneWithin(container: PlacedStep, lane: string, choice: string): boolean {
        const lanes = this.innerLanes(container);
        const holder = (id: string): string | null => {
            for (const [key, ids] of lanes) {
                if (ids.includes(id)) {
                    return key;
                }
            }
            return null;
        };
        for (let key: string | null = lane, guard = 0; key !== null && key !== '' && guard < 256; guard++) {
            if (key === choice) {
                return true;
            }
            key = holder(key);
        }
        return false;
    }

    /**
     * Lays an inner flow out ({@see innerGrid}): the box sized to its grid, every element placed
     * in its cell, the automatic arrows redrawn.
     */
    private layoutInner(container: PlacedStep): void {
        const grid = this.innerGrid(container);
        const {w, h} = this.innerBoxSize(grid.cols, grid.rows);
        container.el.style.width = `${w}px`;
        container.el.style.height = `${h}px`;
        const pitch = this.tileSize + this.innerPad();
        grid.cells.forEach((cell, id) => {
            const child = this.stepById(id) as PlacedStep;
            child.x = container.x + this.innerPad() + cell.col * pitch;
            child.y = container.y + this.innerTop() + cell.row * pitch;
            child.el.style.left = `${child.x}px`;
            child.el.style.top = `${child.y}px`;
            child.el.classList.add('is-inner-child');
        });
        container.el.classList.toggle('is-empty', grid.cells.size === 0);
        this.drawInnerWires(container, grid);
    }

    /**
     * The automatic connections of an inner flow, drawn INSIDE its box (an svg over it): an entry
     * arrow into the main row's first element, element → next element along each lane (green
     * after a Choice: its match), and from every Choice a red line down into its FALSE lane — or
     * into the dashed slot waiting for one.
     */
    private drawInnerWires(container: PlacedStep, grid: ReturnType<typeof this.innerGrid>): void {
        const svg = container.el.querySelector('[data-role="inner-wires"]');
        if (!svg) {
            return;
        }
        while (svg.firstChild) {
            svg.removeChild(svg.firstChild);
        }
        const pad = this.innerPad();
        const tile = this.tileSize;
        const pitch = tile + pad;
        const x = (col: number): number => pad + col * pitch;
        const y = (row: number): number => this.innerTop() + row * pitch;
        const line = (d: string, branch: '' | 'matched' | 'not-matched', role = 'inner-wire'): void => {
            const path = document.createElementNS(SVG_NS, 'path');
            path.dataset.role = role;
            if (branch !== '') {
                path.dataset.branch = branch;
            }
            path.setAttribute('d', d);
            if (role === 'inner-wire') {
                path.setAttribute('marker-end', BRANCH_MARKER[branch]);
            }
            svg.appendChild(path);
        };
        grid.lanes.forEach(lane => {
            const rowY = y(lane.row) + tile / 2;
            if (lane.key === '' && lane.ids.length > 0) {
                line(`M ${Math.min(6, pad / 2)} ${rowY} L ${pad - 2} ${rowY}`, '');
            }
            if (lane.key !== '') {
                // The Choice's red line, straight down into its lane (or its empty slot).
                const from = grid.cells.get(lane.key) as {row: number; col: number};
                const lineX = x(from.col) + tile / 2;
                line(`M ${lineX} ${y(from.row) + tile} L ${lineX} ${y(lane.row) - 2}`, 'not-matched');
                if (lane.ids.length === 0) {
                    const slot = `M ${x(lane.col) + 4} ${y(lane.row)} h ${tile - 8} a 4 4 0 0 1 4 4 v ${tile - 8} a 4 4 0 0 1 -4 4 h ${-(tile - 8)} a 4 4 0 0 1 -4 -4 v ${-(tile - 8)} a 4 4 0 0 1 4 -4 z`;
                    line(slot, 'not-matched', 'inner-slot');
                }
            }
            lane.ids.forEach((id, i) => {
                if (i + 1 < lane.ids.length) {
                    const x1 = x(lane.col + i) + tile;
                    line(`M ${x1} ${rowY} L ${x1 + pad - 2} ${rowY}`, this.stepById(id)?.type === 'choice' ? 'matched' : '');
                }
            });
        });
    }

    /**
     * Puts `step` into an inner flow — into `target.lane` (the main row, or a Choice's false lane)
     * at `target.index` — moving it out of any other one first; a Choice moving WITHIN the same
     * inner flow keeps its false lane. Inside, it is wired AUTOMATICALLY — its own flow lines
     * (and a "Start here" marker) are dropped.
     */
    private attachToInner(container: PlacedStep, step: PlacedStep, target: {lane: string; index: number}): void {
        const previous = this.innerContainerOf(step);
        if (previous && previous !== container) {
            this.detachFromInner(step);
        }
        this.links = this.links.filter(l => l.from !== step.id && l.to !== step.id);
        if (this.startId === step.id) {
            this.startId = null;
        }
        const lanes = this.innerLanes(container);
        lanes.forEach((ids, key) => lanes.set(key, ids.filter(id => id !== step.id)));
        const ids = lanes.get(target.lane) || [];
        ids.splice(Math.max(0, Math.min(target.index, ids.length)), 0, step.id);
        lanes.set(target.lane, ids);
        this.writeInnerLanes(container, lanes);
        this.layoutInner(container);
        this.redrawLinks();
        this.syncDirty();
    }

    /**
     * Takes `step` out of its inner flow (it stays where it is, on the canvas, unconnected). A
     * Choice leaving takes nothing along: its false lane steps into the Choice's place.
     */
    private detachFromInner(step: PlacedStep): void {
        const container = this.innerContainerOf(step);
        step.el.classList.remove('is-inner-child');
        if (!container) {
            return;
        }
        const lanes = this.innerLanes(container);
        let holder = '';
        let at = 0;
        lanes.forEach((ids, key) => {
            if (ids.includes(step.id)) {
                holder = key;
                at = ids.indexOf(step.id);
            }
        });
        const own = lanes.get(step.id) || [];
        lanes.delete(step.id);
        const ids = (lanes.get(holder) || []).filter(id => id !== step.id);
        ids.splice(at, 0, ...own);
        lanes.set(holder, ids);
        this.writeInnerLanes(container, lanes);
        this.layoutInner(container);
    }

    /**
     * Brings a restored/pasted canvas in line with the inner-flow rules (the editor never stores
     * anything else, so this only matters for hand-edited designs): each element in at most one
     * lane of one inner flow and of a type that may be there, false lanes only under Choices that
     * are there, no flow lines touching inner flows or their elements, no "Start here" on them —
     * then lays every inner flow out.
     */
    private normalizeInnerFlows(): void {
        const claimed = new Set<string>();
        const containers = this.steps.filter(s => this.isInner(s));
        containers.forEach(box => {
            const stored = this.innerLanes(box);
            const kept = new Map<string, string[]>();
            const walk = (key: string): void => {
                const ids = (stored.get(key) || []).filter(id => {
                    const child = this.stepById(id);
                    const ok = child !== null && this.canJoinInner(child.type) && !claimed.has(id);
                    if (ok) {
                        claimed.add(id);
                    }
                    return ok;
                });
                kept.set(key, ids);
                ids.forEach(id => {
                    if (this.stepById(id)?.type === 'choice' && stored.has(id)) {
                        walk(id);
                    }
                });
            };
            walk('');
            const before = JSON.stringify({c: box.config?.children ?? null, b: box.config?.branches ?? null});
            const next = innerLanesConfig(box.config, kept);
            if (JSON.stringify({c: next.children ?? null, b: next.branches ?? null}) !== before && (box.config?.children !== undefined || kept.get('')?.length)) {
                box.config = next;
            }
        });
        const inside = new Set([...claimed, ...containers.map(c => c.id)]);
        this.links = this.links.filter(l => !inside.has(l.from) && !inside.has(l.to));
        if (this.startId && inside.has(this.startId)) {
            this.startId = null;
        }
        containers.forEach(box => this.layoutInner(box));
    }

    /** Whether a Call Subflow / Foreach Loop points at an inner flow that is not on this canvas. */
    private innerRefBroken(step: PlacedStep): boolean {
        const target = (step.type === 'sub_flow' || step.type === 'foreach') ? innerTargetOf(step.config) : null;
        return target !== null && !this.isInner(this.stepById(target));
    }

    /** Paints every step pointing at a vanished inner flow red (it cannot run until re-pointed). */
    private markBrokenInnerRefs(): void {
        this.steps.filter(s => this.innerRefBroken(s)).forEach(s => this.markStepInvalid(s, true));
    }

    /** The steps of this canvas invoking the given inner flow, name-sorted. */
    private innerCallers(container: PlacedStep): PlacedStep[] {
        return this.steps
            .filter(s => (s.type === 'sub_flow' || s.type === 'foreach') && innerTargetOf(s.config) === container.id)
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    /** Selects a step and scrolls it into view (the inner-flow navigation). */
    private revealStep(step: PlacedStep): void {
        this.select([step]);
        const viewport = this.canvasViewport();
        const {w, h} = this.stepSize(step);
        if (typeof (viewport as any).scrollTo === 'function') {
            viewport.scrollTo({
                left: Math.max(0, step.x + w / 2 - viewport.clientWidth / 2),
                top: Math.max(0, step.y + h / 2 - viewport.clientHeight / 2)
            });
        }
    }

    // --- Debug breakpoints ---------------------------------------------------------------

    /** localStorage key of the debug breakpoints: {"<flow id>": [step ids]} — a workspace preference. */
    private static readonly BREAKPOINT_STORE_KEY = 'aaxis.ontology.flowEditor.breakpoints';

    /**
     * Which steps can carry a breakpoint: anything the debugger stops BEFORE — not an inner flow's
     * box (its elements are what runs) — and the TRIGGER of a saved flow, when it is one whose real
     * runs can be caught: there the breakpoint catches the next real run (see syncTriggerArms).
     */
    private canBreak(step: PlacedStep): boolean {
        if (this.stepMeta[step.type]?.category === 'trigger') {
            return CATCHABLE_TRIGGERS.has(step.type) && Boolean((this.flow as any)?.id);
        }
        return !this.isInner(step);
    }

    /** The stored breakpoints of every saved flow. */
    private storedBreakpoints(): Record<string, string[]> {
        try {
            const stored = JSON.parse(window.localStorage.getItem(OntologyFlowEditorComponent.BREAKPOINT_STORE_KEY) || '{}');
            return plainObject(stored);
        } catch (e) {
            return {};
        }
    }

    private writeBreakpoints(flowId: number | string, ids: string[]): void {
        const all = this.storedBreakpoints();
        if (ids.length) {
            all[String(flowId)] = ids;
        } else {
            delete all[String(flowId)];
        }
        try {
            window.localStorage.setItem(OntologyFlowEditorComponent.BREAKPOINT_STORE_KEY, JSON.stringify(all));
        } catch (e) {
            // Storage unavailable (privacy mode): the breakpoints live as long as the page.
        }
    }

    /** Stores the active canvas's breakpoints (a never-saved flow keeps them in memory only). */
    private persistBreakpoints(): void {
        const id = (this.flow as any)?.id;
        if (id) {
            this.writeBreakpoints(id, [...this.breakpoints]);
        }
    }

    /** Loads the active canvas's breakpoints: the tab's own, else the flow's stored ones. */
    private restoreBreakpoints(saved?: string[]): void {
        const id = (this.flow as any)?.id;
        const ids = saved ?? (id ? this.storedBreakpoints()[String(id)] : null) ?? [];
        this.breakpoints = new Set((Array.isArray(ids) ? ids : []).filter(stepId => {
            const step = this.stepById(String(stepId));
            return step !== null && this.canBreak(step);
        }));
        this.paintBreakpoints();
        this.syncTriggerArms();
    }

    private paintBreakpoints(): void {
        this.steps.forEach(s => s.el.classList.toggle('has-breakpoint', this.breakpoints.has(s.id)));
    }

    /**
     * "Debug Breakpoint" (tile menu): the Debug mode pauses BEFORE this step — starting a debug
     * session, and Continue, run up to the next breakpoint instead of the end. Run Now and the
     * real triggers ignore breakpoints. They are the user's workspace state (localStorage per
     * flow, like the toolbox spot), never part of the flow: toggling one leaves the flow clean.
     */
    private toggleBreakpoint(step: PlacedStep): void {
        if (this.breakpoints.has(step.id)) {
            this.breakpoints.delete(step.id);
        } else if (this.canBreak(step)) {
            this.breakpoints.add(step.id);
            if (this.stepMeta[step.type]?.category === 'trigger') {
                messenger.notificationFlashMessage('info', __('aaxis.ontology.flow_editor.trigger_breakpoint_armed'));
            }
        }
        this.paintBreakpoints();
        this.persistBreakpoints();
        this.syncTriggerArms();
    }

    // --- Trigger breakpoints: catching the next REAL run ---------------------------------

    /**
     * The flows (open tabs) whose trigger carries a breakpoint: flow id → the trigger's step id.
     * None while a debug session is open — the arms pause, so a real run meanwhile just runs.
     */
    private armedFlows(): Map<number, string> {
        const armed = new Map<number, string>();
        if (this.debugSession) {
            return armed;
        }
        (this.tabs || []).forEach((tab, index) => {
            const active = index === this.activeTab;
            const flowId = Number((active ? this.flow : tab.flow)?.id || 0);
            if (!flowId) {
                return;
            }
            const ids = active ? [...this.breakpoints] : (tab.breakpoints ?? this.storedBreakpoints()[String(flowId)] ?? []);
            const steps: any[] = active ? this.steps : (tab.design?.steps || tab.flow?.design?.steps || []);
            const trigger = steps.find(st => CATCHABLE_TRIGGERS.has(st.type) && ids.includes(st.id));
            if (trigger) {
                armed.set(flowId, String(trigger.id));
            }
        });
        return armed;
    }

    /**
     * Keeps the server's arms in step with the trigger breakpoints: a flow whose trigger lost its
     * breakpoint (or whose tab closed) is disarmed at once, and while any is armed a heartbeat
     * every ARM_HEARTBEAT_MS keeps the arms alive — the server catches nothing for an editor it
     * has not heard from in a while (FlowDebugTrap::HEARTBEAT_SECONDS), so a closed page never
     * swallows real runs. Each heartbeat also asks whether a real run was caught.
     */
    private syncTriggerArms(): void {
        if (!this.armTokens) {
            return; // restoreBreakpoints before initialize() finished
        }
        const wanted = this.armedFlows();
        this.armTokens.forEach((token, flowId) => {
            if (!wanted.has(flowId)) {
                this.armTokens.delete(flowId);
                apiFetch(routing.generate('aaxis_ontology_flow_debug_disarm', {id: flowId}), 'POST', {token}).catch(() => undefined);
            }
        });
        if (wanted.size && this.armTimer === null) {
            this.armTimer = window.setInterval(() => this.armHeartbeat(), ARM_HEARTBEAT_MS);
            this.armHeartbeat();
        } else if (!wanted.size && this.armTimer !== null) {
            window.clearInterval(this.armTimer);
            this.armTimer = null;
        }
    }

    private armHeartbeat(): void {
        const wanted = this.armedFlows();
        if (this.armBusy || this.disposed || !wanted.size) {
            return;
        }
        this.armBusy = true;
        const beats = [...wanted.keys()].map(flowId => apiFetch(
            routing.generate('aaxis_ontology_flow_debug_arm', {id: flowId}),
            'POST',
            {token: this.armTokens.get(flowId) || null}
        ).then(res => {
            if (!res.ok || this.disposed) {
                return;
            }
            if (res.data?.captured) {
                this.armTokens.delete(flowId);
                this.debugCaughtRun({flowId, key: String(res.data.captured.key), trigger: String(res.data.captured.trigger || '')});
            } else if (res.data?.token && this.armedFlows().has(flowId)) {
                this.armTokens.set(flowId, String(res.data.token));
            }
        }).catch(() => undefined));
        void Promise.all(beats).then(() => {
            this.armBusy = false;
        });
    }

    /**
     * A real run the trigger breakpoint caught: the breakpoint goes (it stops ONCE), the flow's
     * tab comes to the front and a normal Debug session starts from the run's own input — kept
     * on the server, the session only names it (`captureKey`). While another session is open the
     * run waits for it to close.
     */
    private debugCaughtRun(caught: {flowId: number; key: string; trigger: string}): void {
        const index = (this.tabs || []).findIndex((tab, i) => Number((i === this.activeTab ? this.flow : tab.flow)?.id || 0) === caught.flowId);
        if (index < 0) {
            return;
        }
        this.clearTriggerBreakpoint(index);
        if (this.debugSession) {
            this.pendingCapture = caught;
            return;
        }
        this.switchTab(index);
        messenger.notificationFlashMessage('info', __('aaxis.ontology.flow_editor.trigger_breakpoint_caught', {
            flow: this.tabTitle(this.tabs[this.activeTab], true), trigger: caught.trigger
        }));
        this.startDebugSession('step', {captureKey: caught.key});
    }

    /** Takes the breakpoint off the trigger of a tab's flow (active or stashed). */
    private clearTriggerBreakpoint(index: number): void {
        if (index === this.activeTab) {
            this.steps.filter(st => CATCHABLE_TRIGGERS.has(st.type)).forEach(st => this.breakpoints.delete(st.id));
            this.paintBreakpoints();
            this.persistBreakpoints();
            return;
        }
        const tab = this.tabs[index];
        const flowId = Number(tab.flow?.id || 0);
        const steps: any[] = tab.design?.steps || tab.flow?.design?.steps || [];
        const triggers = new Set(steps.filter(st => CATCHABLE_TRIGGERS.has(st.type)).map(st => String(st.id)));
        const kept = (tab.breakpoints ?? this.storedBreakpoints()[String(flowId)] ?? []).filter(id => !triggers.has(id));
        tab.breakpoints = kept;
        if (flowId) {
            this.writeBreakpoints(flowId, kept);
        }
    }

    /**
     * The breakpoints a debug request carries, per canvas: 'root' = the debugged flow (and its
     * inner flows), plus every subflow it may reach (its Call Subflow / Foreach Loop targets,
     * transitively through the catalog) that has stored breakpoints.
     */
    private debugBreakpointMap(homeIndex: number): Record<string, string[]> {
        const home = this.tabs?.[homeIndex];
        const homeSteps = homeIndex === this.activeTab || !home
            ? this.steps
            : ((home.design?.steps || home.flow?.design?.steps || []) as any[]);
        // A TRIGGER's breakpoint catches a real run (syncTriggerArms) — it is no pause point.
        const triggerIds = new Set(homeSteps.filter((st: any) => CATCHABLE_TRIGGERS.has(st.type)).map((st: any) => String(st.id)));
        const homeIds = (homeIndex === this.activeTab || !home ? [...this.breakpoints] : (home.breakpoints ?? this.storedBreakpoints()[String((home.flow as any)?.id)] ?? []))
            .filter(id => !triggerIds.has(String(id)));
        const map: Record<string, string[]> = homeIds.length ? {root: homeIds} : {};
        const stored = this.storedBreakpoints();
        const records = new Map((this.catalogFlowRecords || []).map(f => [String(f.id), f]));
        const queue: string[] = [];
        // A subflow NAMED by an expression is known only at run time: it may be any of them.
        let computed = false;
        const follow = (steps: any[]): void => steps.forEach(st => {
            computed ||= (st?.type === 'sub_flow' || st?.type === 'foreach') && computedSubflow(st.config);
            const next = subflowTargetOf(st);
            if (next !== null) {
                queue.push(next);
            }
        });
        follow(homeSteps);
        const homeId = String((home?.flow as any)?.id ?? '');
        const seen = new Set<string>([homeId]);
        while (queue.length) {
            const id = queue.shift() as string;
            if (seen.has(id)) {
                continue;
            }
            seen.add(id);
            if (Array.isArray(stored[id]) && stored[id].length) {
                map[id] = stored[id];
            }
            follow((records.get(id)?.design?.steps || []) as any[]);
        }
        if (computed) {
            Object.entries(stored).forEach(([id, ids]) => {
                if (id !== homeId && Array.isArray(ids) && ids.length) {
                    map[id] = ids;
                }
            });
        }
        return map;
    }

    // --- Link geometry / rendering ------------------------------------------------

    /** Center of an output port, in canvas coordinates. */
    /** The side incoming links arrive at (user-configurable via the context menu). */
    private inSideOf(step: PlacedStep): AnchorSide {
        return step.inSide || 'west';
    }

    /** The side an output port leaves from (choice's red port defaults to south). */
    private outSideOf(step: PlacedStep, port: number): AnchorSide {
        return step.outSides?.[port] || (port === 1 ? 'south' : 'east');
    }

    /** Midpoint of one side of the tile, in canvas coordinates. */
    private anchorPoint(step: PlacedStep, side: AnchorSide): {x: number; y: number} {
        const half = this.tileSize / 2;
        switch (side) {
            case 'north': return {x: step.x + half, y: step.y};
            case 'south': return {x: step.x + half, y: step.y + this.tileSize};
            case 'west': return {x: step.x, y: step.y + half};
            default: return {x: step.x + this.tileSize, y: step.y + half};
        }
    }

    private outputPos(step: PlacedStep, port: number): {x: number; y: number} {
        return this.anchorPoint(step, this.outSideOf(step, port));
    }

    /** Where links arrive: 2px off the configured in-side, centered on it. */
    private inputPos(step: PlacedStep): {x: number; y: number} {
        const side = this.inSideOf(step);
        const v = SIDE_VECTOR[side];
        const a = this.anchorPoint(step, side);
        return {x: a.x + 2 * v.dx, y: a.y + 2 * v.dy};
    }

    /** Places a tile's "×" port handles on their configured sides (inline styles beat the CSS). */
    private positionPortsEl(el: HTMLElement, type: string, outSides: AnchorSide[]): void {
        el.querySelectorAll('[data-role="port"]').forEach(node => {
            const port = node as HTMLElement;
            const side = outSides[Number(port.dataset.port) || 0] || 'east';
            Object.assign(port.style, PORT_STYLE[side]);
        });
    }

    private positionPorts(step: PlacedStep): void {
        const sides: AnchorSide[] = [];
        for (let p = 0; p < portCount(step.type); p++) {
            sides.push(this.outSideOf(step, p));
        }
        this.positionPortsEl(step.el, step.type, sides);
    }

    /** The sides a tile's OTHER anchors occupy — what the submenu must offer as unavailable. */
    private usedAnchorSides(step: PlacedStep, except: 'in' | number): Set<AnchorSide> {
        const used = new Set<AnchorSide>();
        if (except !== 'in' && this.stepMeta[step.type].category !== 'trigger') {
            used.add(this.inSideOf(step));
        }
        for (let p = 0; p < portCount(step.type); p++) {
            if (except !== p) {
                used.add(this.outSideOf(step, p));
            }
        }
        return used;
    }

    /** Applies an anchor-side choice (guarded against a side another anchor already uses). */
    private setAnchorSide(step: PlacedStep, kind: 'in' | number, side: AnchorSide): void {
        if (this.usedAnchorSides(step, kind).has(side)) {
            return;
        }
        if (kind === 'in') {
            step.inSide = side;
        } else {
            const sides = step.outSides ? [...step.outSides] : [];
            sides[kind] = side;
            step.outSides = sides;
            this.positionPorts(step);
        }
        this.redrawLinks();
        this.syncDirty();
    }

    private wirePath(x1: number, y1: number, x2: number, y2: number): string {
        const dx = Math.max(24, Math.abs(x2 - x1) / 2);
        return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    }

    private stepById(id: string): PlacedStep | null {
        return this.steps.find(s => s.id === id) || null;
    }

    /** Coalesces the redraws fired on every pointermove of a tile drag into one per frame. */
    private scheduleRedraw(): void {
        if (this.redrawScheduled) {
            return;
        }
        this.redrawScheduled = true;
        requestAnimationFrame(() => {
            this.redrawScheduled = false;
            this.redrawLinks();
        });
    }

    private redrawLinks(): void {
        // Links define what executes — refresh the gray "won't run" marking with every redraw
        // (link add/remove, step removal, restore; step additions hook it in addStep).
        this.updateReachability();
        this.syncCanvasExtent();
        this.wires.querySelectorAll('[data-role="wire-group"], [data-role="start-group"]').forEach(el => el.remove());
        this.drawStartArrow();
        this.linkRoutes = [];
        this.refreshInvokeGlyphs();
        if (!this.links.length) {
            return;
        }

        const grid = this.buildObstacleGrid();
        const routes: {link: FlowLink; points: {x: number; y: number}[]}[] = [];
        for (const link of this.links) {
            const from = this.stepById(link.from);
            const to = this.stepById(link.to);
            if (from && to) {
                routes.push({link, points: this.routeLink(from, link.fromPort, to, grid)});
            }
        }
        const hops = this.computeHops(routes.map(r => r.points));
        this.linkRoutes = routes;

        routes.forEach((route, i) => {
            const d = this.pathWithHops(route.points, hops[i]);
            const group = document.createElementNS(SVG_NS, 'g');
            group.dataset.role = 'wire-group';
            group.dataset.from = route.link.from;
            group.dataset.fromPort = String(route.link.fromPort);
            group.dataset.to = route.link.to;
            // Choice branches paint green (matched) / red (not matched) — attribute-driven CSS.
            const branch = this.linkBranch(route.link);
            if (branch !== '') {
                group.dataset.branch = branch;
            }
            // Visible arrow + an invisible wide twin that makes the thin line right-clickable
            // (the svg layer itself keeps pointer-events: none).
            const path = document.createElementNS(SVG_NS, 'path');
            path.dataset.role = 'wire';
            path.setAttribute('d', d);
            path.setAttribute('marker-end', BRANCH_MARKER[branch]);
            const hit = document.createElementNS(SVG_NS, 'path');
            hit.dataset.role = 'wire-hit';
            hit.setAttribute('d', d);
            group.appendChild(path);
            group.appendChild(hit);

            // Grab handle over the arrow head: dragging it re-routes (or deletes) this link.
            const end = route.points[route.points.length - 1];
            if (end) {
                const grip = document.createElementNS(SVG_NS, 'circle');
                grip.dataset.role = 'wire-end';
                grip.setAttribute('cx', String(end.x));
                grip.setAttribute('cy', String(end.y));
                grip.setAttribute('r', '9');
                group.appendChild(grip);
            }

            this.wires.appendChild(group);
        });
    }

    /**
     * What a Call Subflow / Foreach Loop invokes, for the glyph after its name: the subflow (by the
     * flow catalog's name — none until the catalog loaded) or the inner flow box on this canvas.
     */
    private invokedTarget(step: PlacedStep): {name: string; icon: string; open: () => void} | null {
        if (step.type !== 'sub_flow' && step.type !== 'foreach') {
            return null;
        }
        const inner = innerTargetOf(step.config);
        if (inner !== null) {
            const box = this.stepById(inner);
            return box && this.isInner(box)
                ? {name: box.name, icon: this.stepMeta[INNER_FLOW]?.icon || 'fa-object-group', open: () => this.revealStep(box)}
                : null;
        }
        if (computedSubflow(step.config)) {
            return null; // known only at run time
        }
        const id = Number(step.config?.subflow || 0);
        const record = id > 0 ? this.catalogFlowRecords?.find(f => f.id === id) : undefined;
        return record
            ? {name: record.name || String(id), icon: this.stepMeta.sub_flow?.icon || 'fa-sitemap', open: () => this.focusFlowTab(id)}
            : null;
    }

    /**
     * The glyph after a Call Subflow / Foreach Loop tile's NAME: the subflow or inner-flow icon of
     * what it invokes (its name in the tooltip) — Cmd/Alt (or Ctrl)+click opens it. Text-less, so
     * the name label reads the same; refreshed with every redraw (targets, names, the catalog).
     */
    private refreshInvokeGlyph(step: PlacedStep): void {
        const label = step.el.querySelector('.aaxis-flow-editor__step-name');
        if (!label) {
            return;
        }
        label.querySelector('[data-role="step-link"]')?.remove();
        const target = this.invokedTarget(step);
        if (!target) {
            return;
        }
        const glyph = document.createElement('span');
        glyph.className = `fa ${target.icon} aaxis-flow-editor__step-link`;
        glyph.dataset.role = 'step-link';
        glyph.title = __('aaxis.ontology.flow_editor.step_link_title', {name: target.name});
        label.appendChild(glyph);
    }

    private refreshInvokeGlyphs(): void {
        this.steps.forEach(step => this.refreshInvokeGlyph(step));
    }

    /** The drawn line passing within `tolerance` px of a canvas point (the nearest), or null. */
    private linkAt(px: number, py: number, tolerance = 8, routes = this.linkRoutes): FlowLink | null {
        let best: FlowLink | null = null;
        let bestDistance = tolerance;
        routes.forEach(({link, points}) => {
            for (let i = 0; i + 1 < points.length; i++) {
                const distance = segmentDistance({x: px, y: py}, points[i], points[i + 1]);
                if (distance <= bestDistance) {
                    bestDistance = distance;
                    best = link;
                }
            }
        });
        return best;
    }

    /** Sets/clears the sub-flow entry marker and refreshes arrows, marking and buttons. */
    private setStart(id: string | null): void {
        this.startId = id;
        this.redrawLinks();
        this.syncDirty();
    }

    /** The "Start here" arrow: a short origin-less arrow into the started element's input. */
    private drawStartArrow(): void {
        const step = this.startId ? this.stepById(this.startId) : null;
        if (!step || this.findTrigger()) {
            return;
        }
        const tip = this.inputPos(step);
        const v = SIDE_VECTOR[this.inSideOf(step)];
        const originX = Math.max(2, tip.x + v.dx * 3 * this.spacing);
        const originY = Math.max(2, tip.y + v.dy * 3 * this.spacing);
        const d = `M ${originX} ${originY} L ${tip.x} ${tip.y}`;
        const group = document.createElementNS(SVG_NS, 'g');
        group.dataset.role = 'start-group';
        const path = document.createElementNS(SVG_NS, 'path');
        path.dataset.role = 'wire';
        path.setAttribute('d', d);
        path.setAttribute('marker-end', 'url(#aaxis-flow-arrow)');
        const hit = document.createElementNS(SVG_NS, 'path');
        hit.dataset.role = 'wire-hit';
        hit.setAttribute('d', d);
        group.appendChild(path);
        group.appendChild(hit);
        this.wires.appendChild(group);
    }

    // --- Orthogonal routing (lines never run over a tile) ---------------------------------

    /**
     * Obstacle grid over the canvas at dot-spacing resolution: every tile inflated by one cell of
     * clearance, so routed lines always deviate before reaching an element.
     */
    private buildObstacleGrid(): {cols: number; rows: number; blocked: Uint8Array} {
        const canvas = this.canvas();
        const cell = this.spacing;
        const cols = Math.max(2, Math.floor(canvas.clientWidth / cell) + 1);
        const rows = Math.max(2, Math.floor(canvas.clientHeight / cell) + 1);
        const blocked = new Uint8Array(cols * rows);
        for (const step of this.steps) {
            // An inner flow's box is one obstacle (its elements lie inside it).
            const {w, h} = this.stepSize(step);
            const c0 = Math.max(0, Math.floor(step.x / cell) - 1);
            const c1 = Math.min(cols - 1, Math.ceil((step.x + w) / cell) + 1);
            const r0 = Math.max(0, Math.floor(step.y / cell) - 1);
            const r1 = Math.min(rows - 1, Math.ceil((step.y + h) / cell) + 1);
            for (let r = r0; r <= r1; r++) {
                for (let c = c0; c <= c1; c++) {
                    blocked[r * cols + c] = 1;
                }
            }
        }
        return {cols, rows, blocked};
    }

    /**
     * Full polyline for one link: a horizontal stub out of the output port, an A*-found
     * orthogonal path between the clearance points, and a horizontal stub into the arrow tip.
     */
    private routeLink(from: PlacedStep, fromPort: number, to: PlacedStep, grid: {cols: number; rows: number; blocked: Uint8Array}): {x: number; y: number}[] {
        const cell = this.spacing;
        const a = this.outputPos(from, fromPort);
        const b = this.inputPos(to);
        // Both stubs leave/arrive along their anchor side's outward normal.
        const av = SIDE_VECTOR[this.outSideOf(from, fromPort)];
        const bv = SIDE_VECTOR[this.inSideOf(to)];

        const clampC = (v: number): number => Math.min(Math.max(v, 0), grid.cols - 1);
        const clampR = (v: number): number => Math.min(Math.max(v, 0), grid.rows - 1);
        const sc = clampC(Math.round(a.x / cell) + av.dx * 2);
        const sr = clampR(Math.round(a.y / cell) + av.dy * 2);
        const ec = clampC(Math.round(b.x / cell) + bv.dx * 2);
        const er = clampR(Math.round(b.y / cell) + bv.dy * 2);

        const cells = this.astar(grid, sc, sr, ec, er);
        const points: {x: number; y: number}[] = [{x: a.x, y: a.y}];
        const push = (x: number, y: number): void => {
            const last = points[points.length - 1];
            if (last.x !== x || last.y !== y) {
                points.push({x, y});
            }
        };

        // Stub away from the source tile, at the port's own height/column.
        if (av.dx !== 0) {
            push(sc * cell, a.y);
        } else {
            push(a.x, sr * cell);
        }
        if (cells) {
            for (const c of cells) {
                push(c.c * cell, c.r * cell);
            }
        } else {
            // No path (jammed canvas): plain 3-segment fallback, obstacle checks waived.
            const midX = Math.round(((sc + ec) / 2)) * cell;
            push(sc * cell, sr * cell);
            push(midX, sr * cell);
            push(midX, er * cell);
            push(ec * cell, er * cell);
        }
        // Approach segment aligned to the arrival anchor, then the stub into the arrow tip.
        if (bv.dx !== 0) {
            push(ec * cell, b.y);
        } else {
            push(b.x, er * cell);
        }
        push(b.x, b.y);
        return this.compressPolyline(points);
    }

    /** A* on the obstacle grid, 4-directional with a turn penalty so runs stay straight. */
    private astar(grid: {cols: number; rows: number; blocked: Uint8Array}, sc: number, sr: number, ec: number, er: number): {c: number; r: number}[] | null {
        const {cols, rows, blocked} = grid;
        const start = sr * cols + sc;
        const goal = er * cols + ec;
        // Endpoints may fall inside another tile's clearance ring — allow standing on them.
        const isFree = (idx: number): boolean => idx === start || idx === goal || !blocked[idx];

        const g = new Float64Array(cols * rows).fill(Infinity);
        const parent = new Int32Array(cols * rows).fill(-1);
        const h = (idx: number): number => Math.abs((idx % cols) - ec) + Math.abs(Math.floor(idx / cols) - er);

        // Tiny heap of [f, idx] pairs.
        const heap: number[][] = [[h(start), start]];
        g[start] = 0;
        let expansions = 0;
        while (heap.length && expansions < 20000) {
            const idx = popCheapest(heap);
            if (idx === goal) {
                return tracePath(parent, goal, cols);
            }
            expansions++;
            const pdir = parent[idx] === -1 ? -1 : idx - parent[idx];
            for (const nidx of gridNeighbours(idx, cols, rows).filter(isFree)) {
                const ng = g[idx] + 1 + turnCost(pdir, nidx - idx);
                if (ng < g[nidx]) {
                    g[nidx] = ng;
                    parent[nidx] = idx;
                    heap.push([ng + h(nidx), nidx]);
                }
            }
        }
        return null;
    }

    /** Drops collinear intermediate points so each polyline entry is a real corner. */
    private compressPolyline(points: {x: number; y: number}[]): {x: number; y: number}[] {
        const out = [points[0]];
        for (let i = 1; i < points.length - 1; i++) {
            const a = out[out.length - 1];
            const b = points[i];
            const c = points[i + 1];
            if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) {
                continue;
            }
            out.push(b);
        }
        out.push(points[points.length - 1]);
        return out;
    }

    // --- Crossing "jumps" -------------------------------------------------------------------

    /**
     * Where a horizontal run of one line properly crosses a vertical run of ANOTHER line, the
     * horizontal one jumps over it with a small arc. Returns, per route, a map of
     * segment-index → crossing xs.
     */
    private computeHops(routes: Point[][]): Record<number, number[]>[] {
        return routes.map((pts, i) => {
            const others = routes.filter((_route, j) => j !== i);
            const hops: Record<number, number[]> = {};
            for (let s = 0; s < pts.length - 1; s++) {
                const xs = horizontalCrossings(pts[s], pts[s + 1], others);
                if (xs.length) {
                    hops[s] = xs;
                }
            }
            return hops;
        });
    }

    /** Builds the SVG path of a polyline, replacing crossings with small semicircular jumps. */
    private pathWithHops(points: Point[], hops: Record<number, number[]>): string {
        const r = Math.min(6, Math.max(4, Math.round(this.spacing / 2)));
        let d = `M ${points[0].x} ${points[0].y}`;
        for (let s = 0; s < points.length - 1; s++) {
            const p = points[s];
            const q = points[s + 1];
            if (p.y === q.y) {
                d += hopArcs(p, q, hops[s] || [], r);
            }
            d += ` L ${q.x} ${q.y}`;
        }
        return d;
    }

    /** Collapses (or expands) one toolbox section, its +/- toggle following. */
    private setSectionCollapsed($section: any, collapsed: boolean): void {
        $section.toggleClass('is-collapsed', collapsed);
        $section.find('[data-role="toolbox-section-toggle"] .fa')
            .toggleClass('fa-minus', !collapsed)
            .toggleClass('fa-plus', collapsed);
    }

    /** The toolbox sections the configuration shows (one whose items are all hidden is hidden too). */
    private toolboxSections(): any {
        return this.$el.find('.aaxis-flow-editor__toolbox-section').not('[hidden]');
    }

    /**
     * Where a canvas starts in the toolbox: only TRIGGERS open while the flow has no trigger (a
     * new or empty flow needs one first), only OPERATIONS once it has one (editing a flow) — the
     * first visible section when that one is hidden. Left alone while the user keeps several
     * sections open (Expand all).
     */
    private openToolboxStartSection(): void {
        if (this.toolboxMultiOpen) {
            return;
        }
        const $sections = this.toolboxSections();
        const wanted = this.findTrigger() ? 'operations' : 'triggers';
        let $open = $sections.filter(`[data-section="${wanted}"]`);
        if (!$open.length) {
            $open = $sections.first();
        }
        $sections.each((_i: number, section: HTMLElement) => this.setSectionCollapsed($(section), section !== $open[0]));
        this.clampToolboxIntoView();
    }

    /** The toolbox header's expand-all / collapse-all: every section at once. */
    private collapseToolboxSections(collapsed: boolean): void {
        this.$el.find('.aaxis-flow-editor__toolbox-section').each((_i: number, section: HTMLElement) => {
            this.setSectionCollapsed($(section), collapsed);
        });
        this.clampToolboxIntoView(); // the content height changed
    }

    private setToolboxVisible(visible: boolean, persist = true): void {
        this.toolbox().hidden = !visible;
        if (visible) {
            // A position saved/dragged on a larger window can sit entirely off-canvas after a
            // resize — showing the toolbox always pulls it back into view.
            this.clampToolboxIntoView();
        }
        this.$el.find('[data-role="toolbox-toggle"]').toggleClass('is-active', visible);
        // Visibility is a workspace preference (NOT flow state) — shared across flows. Only USER
        // actions persist (persist=false for the init sync, which must not overwrite a stored
        // position that did not fit this window).
        if (persist) {
            this.saveToolboxState();
        }
    }

    /**
     * "Organize": lays every step out in EXECUTION order (BFS from the trigger — or the
     * "Start here" step in sub-flows; unreachable steps follow in reading order), left to right
     * with one-tile gaps like Align, wrapping to a new row before passing the viewport width.
     */
    private organizeSteps(): void {
        if (this.steps.length === 0) {
            return;
        }
        const byId = new Map(this.steps.map(s => [s.id, s]));
        const outgoing = new Map<string, FlowLink[]>();
        [...this.links].sort((a, b) => a.fromPort - b.fromPort).forEach(link => {
            const list = outgoing.get(link.from) || [];
            list.push(link);
            outgoing.set(link.from, list);
        });

        const ordered: PlacedStep[] = [];
        const visited = new Set<string>();
        const trigger = this.findTrigger();
        const rootId = trigger ? trigger.id : this.startId;
        if (rootId && byId.has(rootId)) {
            visited.add(rootId);
            const queue = [rootId];
            while (queue.length > 0) {
                const id = queue.shift() as string;
                ordered.push(byId.get(id) as PlacedStep);
                (outgoing.get(id) || []).forEach(link => {
                    if (byId.has(link.to) && !visited.has(link.to)) {
                        visited.add(link.to);
                        queue.push(link.to);
                    }
                });
            }
        }
        this.steps.filter(s => !visited.has(s.id))
            .sort((a, b) => (a.x - b.x) || (a.y - b.y))
            .forEach(s => ordered.push(s));

        const size = this.tileSize;
        const gap = size; // one-tile gaps, like Align
        const margin = Math.max(this.spacing, this.snap(size / 2));
        const usable = Math.max(this.canvasViewport().clientWidth, margin + 2 * size);
        let x = margin;
        let y = margin;
        let rowHeight = 0;
        // An inner flow's elements travel inside their box (laid out by it).
        for (const step of ordered.filter(s => !this.innerContainerOf(s))) {
            const box = this.stepSize(step);
            if (x > margin && x + box.w + margin > usable) { // row break before passing the width
                x = margin;
                y += rowHeight + gap;
                rowHeight = 0;
            }
            step.x = this.snap(x);
            step.y = this.snap(y);
            step.el.style.left = `${step.x}px`;
            step.el.style.top = `${step.y}px`;
            if (this.isInner(step)) {
                this.layoutInner(step);
            }
            x += box.w + gap;
            rowHeight = Math.max(rowHeight, box.h);
        }
        this.canvasViewport().scrollTo({left: 0, top: 0});
        this.redrawLinks();
        this.syncDirty();
    }

    /** Clamps the toolbox's explicit position into the current canvas (no-op at the CSS default spot). */
    private clampToolboxIntoView(): void {
        const el = this.toolbox();
        // Never taller than the working area (48 = the default spot's 24px top + bottom margins):
        // the section list scrolls inside __toolbox-body instead, or the user collapses sections.
        el.style.maxHeight = `${Math.max(120, this.canvasViewport().clientHeight - 48)}px`;
        if (el.hidden || el.style.left === '') {
            return; // hidden (not measurable) or never moved — the default top-right spot is visible
        }
        // Clamp into the VIEWPORT's sub-area of the wrap (the viewport starts right of the
        // debugger sidebar when that is open — offsetLeft carries that shift).
        const viewport = this.canvasViewport();
        const minLeft = viewport.offsetLeft;
        const minTop = viewport.offsetTop;
        const maxLeft = Math.max(minLeft, minLeft + viewport.clientWidth - el.offsetWidth);
        const maxTop = Math.max(minTop, minTop + viewport.clientHeight - el.offsetHeight);
        el.style.left = `${Math.min(Math.max(minLeft, Number.parseInt(el.style.left, 10) || 0), maxLeft)}px`;
        el.style.top = `${Math.min(Math.max(minTop, Number.parseInt(el.style.top, 10) || 0), maxTop)}px`;
    }

    /** localStorage key of the toolbox workspace preference — ONE spot shared by every flow. */
    private static readonly TOOLBOX_STORE_KEY = 'aaxis.ontology.flowEditor.toolbox';

    /** Persists the toolbox position/visibility as the user's workspace preference. */
    private saveToolboxState(): void {
        const el = this.toolbox();
        const state: Record<string, any> = {visible: !el.hidden};
        const x = Number.parseInt(el.style.left, 10);
        const y = Number.parseInt(el.style.top, 10);
        if (Number.isFinite(x) && Number.isFinite(y)) {
            state.x = x;
            state.y = y;
        }
        try {
            window.localStorage.setItem(OntologyFlowEditorComponent.TOOLBOX_STORE_KEY, JSON.stringify(state));
        } catch (e) {
            // Storage unavailable (privacy mode) — the toolbox just uses its defaults next time.
        }
    }

    /**
     * Applies the stored workspace preference: visibility always; the position only when the
     * stored spot still fits FULLY inside the current viewport — a spot saved on a bigger window
     * (or none at all) falls back to the default show/hide placement instead of being clipped.
     */
    private restoreToolboxState(): void {
        let state: any = null;
        try {
            state = JSON.parse(window.localStorage.getItem(OntologyFlowEditorComponent.TOOLBOX_STORE_KEY) || 'null');
        } catch (e) {
            state = null;
        }
        if (typeof state !== 'object' || state === null) {
            return;
        }
        if (state.visible === false) {
            // Hidden toolboxes keep no explicit spot — showing it again uses the default position.
            this.toolbox().hidden = true;
            return;
        }
        if (!Number.isFinite(state.x) || !Number.isFinite(state.y)) {
            return;
        }
        const el = this.toolbox();
        this.clampToolboxIntoView(); // sets the height cap first, so the fit check measures reality
        const viewport = this.canvasViewport();
        const minLeft = viewport.offsetLeft;
        const minTop = viewport.offsetTop;
        const fits = state.x >= minLeft && state.x <= minLeft + viewport.clientWidth - el.offsetWidth
            && state.y >= minTop && state.y <= minTop + viewport.clientHeight - el.offsetHeight;
        if (fits) {
            el.style.left = `${state.x}px`;
            el.style.top = `${state.y}px`;
            el.style.right = 'auto';
        }
    }

    // --- Persisted editor state (the `design` column) -----------------------------

    // --- Dirty tracking (Save enabled / Cancel↔Close) -----------------------------------

    /** Everything the save payload carries — the unit of "changes pending". */
    // (syncDirty below also refreshes the debug buttons: the trigger's enabled flag — the run
    // switch — changes through step edits/removals, all of which funnel through syncDirty.)
    private snapshot(): string {
        // The flow name lives on the trigger step, which the design already carries.
        return JSON.stringify({design: this.currentDesign()});
    }

    /** Records the current state as saved and refreshes the buttons. */
    private markSaved(): void {
        this.savedState = this.snapshot();
        this.syncDirty();
    }

    /** Re-syncs everything that follows the pending changes: tabs, Save / Save all, run buttons. */
    private syncDirty(): void {
        this.syncDebugButtons();
        this.syncFlowNameDisplay();
        this.syncTabActions();
        this.queueUndoCapture();
    }

    // --- Undo / redo (Ctrl/⌘+Z, Ctrl/⌘+Shift+Z or Ctrl+Y) --------------------------------

    /**
     * Every mutation path ends in syncDirty, so that is where history is recorded — but one user
     * action may call it several times (a splice adds a step, shifts others, rewires), so the
     * capture runs once, after the current task: one action = one undo step.
     */
    private queueUndoCapture(): void {
        if (this.undoCaptureQueued) {
            return;
        }
        this.undoCaptureQueued = true;
        queueMicrotask(() => this.captureUndo());
    }

    /** The live canvas as a history state (deep-copied: later edits never reach a stored one). */
    private undoEntry(): UndoEntry {
        const key = JSON.stringify(this.currentDesign());
        return {
            design: JSON.parse(key),
            key,
            invalidNames: this.steps.filter(s => s.invalid === true).map(s => s.name),
            fieldProblems: this.serverFieldProblems()
        };
    }

    /**
     * Records the canvas as the current state. A CHANGED design pushes the previous state onto
     * the undo stack and drops the redo stack; an unchanged one only refreshes the marks (a save
     * answer may repaint them).
     */
    private captureUndo(): void {
        this.undoCaptureQueued = false;
        if (this.disposed || !this.history) {
            return;
        }
        const entry = this.undoEntry();
        const current = this.history.current;
        if (current !== null && current.key !== entry.key) {
            this.history.undo.push(current);
            if (this.history.undo.length > UNDO_LIMIT) {
                this.history.undo.shift();
            }
            this.history.redo = [];
        }
        this.history.current = entry;
    }

    /**
     * Ctrl/⌘+Z (`undo`) / Ctrl/⌘+Shift+Z or Ctrl+Y (`redo`): swaps the canvas for the previous /
     * next recorded state. False when there is none.
     */
    private stepHistory(direction: 'undo' | 'redo'): boolean {
        if (this.undoCaptureQueued) {
            this.captureUndo(); // a change still waiting for its capture is part of the history
        }
        const from = direction === 'undo' ? this.history.undo : this.history.redo;
        const to = direction === 'undo' ? this.history.redo : this.history.undo;
        const target = from.pop();
        if (!target) {
            return false;
        }
        const now = this.history.current ?? this.undoEntry();
        if (!this.applyUndoEntry(target, now)) {
            return false;
        }
        to.push(now);
        return true;
    }

    /**
     * Rebuilds the canvas from a history state — design, red marks — keeping what is not flow
     * state: the scroll position and the breakpoints of steps that still exist. A state that does
     * not restore (should not happen: every one came from currentDesign) puts `fallback` back.
     */
    private applyUndoEntry(entry: UndoEntry, fallback: UndoEntry): boolean {
        const viewport = this.canvasViewport();
        const scroll = {left: viewport.scrollLeft, top: viewport.scrollTop};
        const breakpoints = [...this.breakpoints];
        this.resetCanvas();
        let applied = entry;
        if (!this.restoreFromDesign(JSON.parse(entry.key))) {
            this.restoreFromDesign(JSON.parse(fallback.key));
            applied = fallback;
        }
        this.applyInvalidStepNames(applied.invalidNames, applied.fieldProblems);
        this.restoreBreakpoints(breakpoints);
        viewport.scrollLeft = scroll.left;
        viewport.scrollTop = scroll.top;
        // What the canvas holds now: the capture queued by the rebuild finds nothing changed.
        this.history.current = this.undoEntry();
        this.syncDirty();
        return applied === entry;
    }

    /** The undo/redo shortcut of a keydown, or null when it is none (or not the editor's). */
    private historyShortcut(event: KeyboardEvent): 'undo' | 'redo' | null {
        const key = (event.key || '').toLowerCase();
        if (!(event.metaKey || event.ctrlKey) || event.altKey || (key !== 'z' && key !== 'y')
            || !this.ownsEditorShortcut(event)
        ) {
            return null;
        }
        return key === 'y' || event.shiftKey ? 'redo' : 'undo';
    }

    /** The ACTIVE tab mirrors the live canvas (title = trigger name, dirty dot) — re-rendered
     * through syncDirty so renames/edits show up as they happen. */
    private syncFlowNameDisplay(): void {
        this.renderTabs();
    }

    /** The title a tab shows: the trigger step's name — live for the active tab, stashed else. */
    private tabTitle(tab: EditorTab, active: boolean): string {
        if (active) {
            const trigger = this.findTrigger();
            return trigger?.name || this.flow?.name || __('aaxis.ontology.flow_editor.name_unset');
        }
        const steps = tab.design?.steps || tab.flow?.design?.steps || [];
        const trigger = (steps as any[]).find(st => this.isTriggerDef(st));
        return trigger?.name || tab.flow?.name || __('aaxis.ontology.flow_editor.name_unset');
    }

    /** Whether a stored step definition (design.steps entry, possibly malformed) is a trigger. */
    private isTriggerDef(st: any): boolean {
        return this.stepMeta[st?.type]?.category === 'trigger';
    }

    /** Whether a STASHED tab holds unsaved changes (the active tab asks the live snapshot). */
    private tabDirty(tab: EditorTab, active: boolean): boolean {
        if (active) {
            return this.snapshot() !== this.savedState;
        }
        return tab.design !== null && tab.savedState !== null
            && JSON.stringify({design: tab.design}) !== tab.savedState;
    }

    /**
     * The URL mirrors the WHOLE tab set: the path is the active tab (deep links keep working)
     * and `?tabs=` lists every open SAVED flow in tab order — so a refresh restores all tabs.
     * Unsaved (never-saved) tabs cannot travel through a URL and are simply not listed.
     */
    private syncTabsUrl(): void {
        const active = this.tabs[this.activeTab];
        const activeId = active?.flow ? (active.flow as any).id : null;
        const base = activeId
            ? routing.generate('aaxis_ontology_flow_editor', {id: activeId})
            : routing.generate('aaxis_ontology_flow_editor');
        const ids = this.tabs
            .filter(t => t.flow !== null && (t.flow as any).id)
            .map(t => (t.flow as any).id);
        // The param only appears when it adds information beyond the path itself.
        const url = ids.length > 1 || (ids.length === 1 && activeId === null)
            ? base + '?tabs=' + ids.join(',')
            : base;
        window.history.replaceState(null, '', url);
    }

    /** Reopens the tabs a previous session listed in `?tabs=` (parsed BEFORE the first URL sync). */
    private restoreTabsFromUrl(): void {
        const ids = this.pendingTabIds;
        this.pendingTabIds = [];
        const currentId = this.flow ? (this.flow as any).id : null;
        if (!ids.length || (ids.length === 1 && ids[0] === currentId)) {
            return;
        }
        this.flowCatalog().then((data: {records?: FlowRecord[]}) => {
            const byId: Record<number, FlowRecord> = {};
            (data.records || []).forEach(f => {
                if (f.type !== 'native') {
                    byId[f.id] = f;
                }
            });
            const activeTab = this.tabs[this.activeTab];
            const rebuilt: EditorTab[] = [];
            let activeIndex = -1;
            ids.forEach(id => {
                if (id === currentId) {
                    activeIndex = rebuilt.length;
                    rebuilt.push(activeTab);
                    return;
                }
                if (byId[id] && !rebuilt.some(t => t.flow !== null && (t.flow as any).id === id)) {
                    rebuilt.push({flow: byId[id], design: null, savedState: null, invalidNames: byId[id].invalidSteps || []});
                }
            });
            if (activeIndex < 0) {
                // The path's flow (or a brand-new tab) was not in the list — keep it, in front.
                rebuilt.unshift(activeTab);
                activeIndex = 0;
            }
            if (!rebuilt.length) {
                return;
            }
            this.tabs = rebuilt;
            this.activeTab = activeIndex;
            this.renderTabs();
        }).catch(() => undefined);
    }

    /** The browser tab's title: the active flow's name (as its editor tab shows it), then the page's. */
    private syncDocumentTitle(): void {
        const tab = this.tabs?.[this.activeTab];
        if (this.disposed || !tab) {
            return;
        }
        const name = this.tabTitle(tab, true);
        document.title = this.baseTitle ? `${name} - ${this.baseTitle}` : name;
    }

    private renderTabs(): void {
        const $tabsBar = this.$el.find('[data-role="tabs"]');
        if (!$tabsBar.length || !this.tabs) {
            return;
        }
        this.syncDocumentTitle();
        // Only the flow tabs re-render (on every change); the action groups at the bar's right
        // edge are the twig's, so their spinners/disabled states survive re-renders.
        let $bar = $tabsBar.find('[data-role="tab-list"]');
        if (!$bar.length) {
            $bar = $('<div/>', {'class': 'aaxis-flow-editor__tab-list', 'data-role': 'tab-list'}).prependTo($tabsBar);
        }
        $bar.empty();
        this.tabs.forEach((tab, index) => {
            const active = index === this.activeTab;
            const $tab = $('<button/>', {
                type: 'button',
                'class': 'aaxis-flow-editor__tab' + (active ? ' is-active' : ''),
                'data-role': 'tab',
                'data-tab-index': index
            });
            $tab.append($('<span/>', {'class': 'aaxis-flow-editor__tab-title', text: this.tabTitle(tab, active)}));
            if (this.tabDirty(tab, active)) {
                // A drawn dot (not a "•" glyph, whose height depends on the font) so it centres
                // on the title like the close ×. The tab's title attribute says it in words.
                $tab.append($('<span/>', {'class': 'aaxis-flow-editor__tab-dirty', 'aria-hidden': 'true'}));
                $tab.attr('title', __('aaxis.ontology.flow_editor.tab_unsaved'));
            }
            $tab.append($('<span/>', {
                'class': 'fa fa-times aaxis-flow-editor__tab-close', 'data-role': 'tab-close',
                title: __('aaxis.ontology.flow_editor.tab_close'), 'aria-label': __('aaxis.ontology.flow_editor.tab_close')
            }));
            // Drag to REORDER (flow tabs only): drop before/after by the pointer's half of the
            // target tab. The active tab travels by IDENTITY — indexes shift under it.
            $tab.attr('draggable', 'true');
            $tab.on('dragstart', (e: any) => {
                this.tabDragIndex = index;
                (e.originalEvent as DragEvent).dataTransfer?.setData('text/plain', String(index));
                (e.originalEvent as DragEvent).dataTransfer!.effectAllowed = 'move';
            });
            $tab.on('dragover', (e: any) => {
                if (this.tabDragIndex === null) {
                    return;
                }
                e.preventDefault(); // allow dropping here
                (e.originalEvent as DragEvent).dataTransfer!.dropEffect = 'move';
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                const after = (e.originalEvent as DragEvent).clientX > rect.left + rect.width / 2;
                $tab.toggleClass('is-drop-after', after).toggleClass('is-drop-before', !after);
            });
            $tab.on('dragleave', () => $tab.removeClass('is-drop-after is-drop-before'));
            $tab.on('drop', (e: any) => {
                e.preventDefault();
                $tab.removeClass('is-drop-after is-drop-before');
                const from = this.tabDragIndex;
                this.tabDragIndex = null;
                if (from === null || from === index) {
                    return;
                }
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                const after = (e.originalEvent as DragEvent).clientX > rect.left + rect.width / 2;
                let to = index + (after ? 1 : 0);
                if (from < to) {
                    to--; // removing the dragged tab first shifts the insertion point
                }
                const activeTab = this.tabs[this.activeTab];
                const [moved] = this.tabs.splice(from, 1);
                this.tabs.splice(to, 0, moved);
                this.activeTab = this.tabs.indexOf(activeTab);
                this.renderTabs();
                this.syncTabsUrl();
            });
            $tab.on('dragend', () => {
                this.tabDragIndex = null;
                $bar.find('.is-drop-after, .is-drop-before').removeClass('is-drop-after is-drop-before');
            });
            $bar.append($tab);
        });
        this.syncTabActions();
    }

    /**
     * Save follows the ACTIVE tab's changes. Save all is for the OTHER tabs: it becomes available
     * only while a tab that is not in focus holds changes (several changed flows always include
     * one) — with only the focused flow changed, Save alone is the action. The toolbox toggle
     * shows whether the toolbox is open.
     */
    private syncTabActions(): void {
        if (!this.tabs) {
            return;
        }
        const dirty = this.snapshot() !== this.savedState;
        const othersDirty = !this.discarding
            && this.tabs.some((tab, index) => index !== this.activeTab && this.tabDirty(tab, false));
        this.$el.find('[data-role="save"]').prop('disabled', this.saving || !dirty);
        this.$el.find('[data-role="save-all"]').prop('disabled', this.savingAll || !othersDirty);
        this.$el.find('[data-role="toolbox-toggle"]').toggleClass('is-active', !this.toolbox().hidden);
    }

    /**
     * The × at the end of the tab bar: closes every tab AND the editor, back to the flows list.
     * With unsaved work anywhere it asks first: Save (everything, then leave — when a flow could
     * not be saved the editor stays, keeping open only those flows, their errors flashed), Don't
     * save (discard and leave), or Cancel.
     */
    private closeEditor(): void {
        const leave = (): void => {
            // Explicit: whatever is still unsaved was the user's choice to drop — no guard prompts.
            this.discarding = true;
            window.location.href = this.listUrl;
        };
        if (!this.anyTabDirty()) {
            leave();
            return;
        }
        const dialog = new Dialog({title: __('aaxis.ontology.flow_editor.tab_close_all'), width: '480px'});
        const $content = dialog.open();
        const button = (labelKey: string, primary: boolean, onClick: () => void): any => $('<button/>', {
            type: 'button', 'class': primary ? 'btn btn-primary' : 'btn', text: __(`aaxis.ontology.flow_editor.${labelKey}`)
        }).on('click', () => {
            dialog.close();
            onClick();
        });
        const saveThenLeave = (): void => this.saveAll(() => {
            if (!this.anyTabDirty()) {
                leave();
                return;
            }
            // Some flows could not be saved: stay, with just those open.
            this.stashActiveTab();
            this.tabs = this.tabs.filter(tab => this.tabDirty(tab, false));
            this.activeTab = 0;
            this.loadTab(this.tabs[0]);
        });
        $content.append($('<div/>', {'class': 'aaxis-ontology-confirm'}).append(
            $('<p/>', {'class': 'aaxis-ontology-confirm__q', text: __('aaxis.ontology.flow_editor.tab_close_all_question')}),
            $('<div/>', {'class': 'aaxis-ontology-confirm__actions'}).append(
                button('dialog_cancel', false, () => undefined),
                button('dont_save', false, leave),
                button('save', true, saveThenLeave)
            )
        ));
    }

    /** Captures the live canvas into the active tab (before switching away). */
    private stashActiveTab(): void {
        const tab = this.tabs[this.activeTab];
        if (!tab) {
            return;
        }
        tab.flow = this.flow;
        tab.design = this.currentDesign();
        tab.savedState = this.savedState;
        tab.invalidNames = this.steps.filter(s => s.invalid === true).map(s => s.name);
        tab.fieldProblems = this.serverFieldProblems();
        tab.breakpoints = [...this.breakpoints];
        tab.history = this.history;
    }

    /** Clears the canvas completely (steps, links, marks, session) for the next tab's content. */
    private resetCanvas(): void {
        if (!this.debugVisiting) {
            this.closeDebugSession();
        }
        this.clearSelection();
        this.closeContextMenu();
        this.steps.forEach(s => s.el.remove());
        this.steps = [];
        this.links = [];
        this.startId = null;
        this.breakpoints = new Set();
        this.redrawLinks();
    }

    private switchTab(index: number): void {
        if (index === this.activeTab || !this.tabs[index]) {
            return;
        }
        this.stashActiveTab();
        this.activeTab = index;
        this.loadTab(this.tabs[index]);
    }

    private loadTab(tab: EditorTab): void {
        // The tab's own history: its current state is what restores below, so nothing is pushed.
        this.history = tab.history ?? {undo: [], redo: [], current: null};
        this.resetCanvas();
        this.flow = tab.flow;
        if (tab.design !== null) {
            // The tab was active before — its working state continues exactly where it was.
            this.restoreFromDesign(tab.design);
        } else {
            this.restore();
        }
        this.applyInvalidStepNames(tab.invalidNames, tab.fieldProblems ?? tab.flow?.invalidFields);
        this.restoreBreakpoints(tab.breakpoints);
        // A fresh baseline for a never-stashed tab; a stashed one keeps its dirty state.
        if (tab.savedState !== null) {
            this.savedState = tab.savedState;
        } else {
            this.markSaved();
        }
        // The URL follows the active tab AND lists every open saved tab (?tabs=), so a refresh
        // or bookmark restores the whole set with this flow on screen.
        this.syncTabsUrl();
        this.syncDirty();
        this.openToolboxStartSection();
    }

    /** Closes a tab (confirming when it holds unsaved changes); the editor always keeps one. */
    private closeTab(index: number, force = false): void {
        const tab = this.tabs[index];
        if (!tab) {
            return;
        }
        const dirty = !force && this.tabDirty(tab, index === this.activeTab);
        const doClose = (): void => {
            this.tabs.splice(index, 1);
            if (this.tabs.length === 0) {
                this.tabs.push({flow: null, design: null, savedState: null, invalidNames: []});
            }
            if (index === this.activeTab) {
                this.activeTab = Math.max(0, index - 1);
                this.loadTab(this.tabs[this.activeTab]);
            } else {
                if (index < this.activeTab) {
                    this.activeTab--;
                }
                this.renderTabs();
                this.syncTabsUrl();
            }
            this.syncTriggerArms();
        };
        if (dirty) {
            this.confirmDialog(
                __('aaxis.ontology.flow_editor.tab_close_title'),
                __('aaxis.ontology.flow_editor.tab_close_question'),
                __('aaxis.ontology.flow_editor.tab_close_confirm'),
                doClose
            );
        } else {
            doClose();
        }
    }

    /**
     * The "Open flows" popup ({@see FlowPickerDialog}): mark any existing (non-native) flows and
     * open them in tabs. It fetches the list afresh, so flows created elsewhere show up.
     */
    private openFlowPicker(): void {
        new FlowPickerDialog<FlowRecord>({
            load: () => fetch(routing.generate('aaxis_ontology_flow_list'), {credentials: 'same-origin'})
                .then(r => r.json())
                .then((data: {records?: FlowRecord[]}) => data.records || []),
            onOpen: flows => this.openFlowsInTabs(flows),
            onLoadError: () => messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error'))
        }).open();
    }

    /**
     * Opens each flow in a tab of its own (an already-open flow keeps its tab) and brings the
     * FIRST one to the front.
     */
    private openFlowsInTabs(flows: FlowRecord[]): void {
        let focus = -1;
        flows.forEach(flow => {
            let index = this.tabs.findIndex(t => t.flow !== null && t.flow.id === flow.id);
            if (index < 0) {
                this.tabs.push({flow, design: null, savedState: null, invalidNames: flow.invalidSteps || []});
                index = this.tabs.length - 1;
            }
            if (focus < 0) {
                focus = index;
            }
        });
        if (focus === this.activeTab) {
            // The front tab stays; only the new ones need drawing and listing in the URL.
            this.renderTabs();
            this.syncTabsUrl();
            return;
        }
        this.switchTab(focus);
    }

    /**
     * The flow as it is stored — ONE document: each step DEFINED once (id, type, name, config),
     * the links and start marker between ids, and the canvas `layout` keyed by step id (position
     * and changed anchor sides). Nothing about drawing lives in a definition.
     */
    private currentDesign(): any {
        // NOTE: the toolbox is deliberately NOT part of the design — its position/visibility are
        // the USER's workspace preference, shared across every flow via localStorage
        // ({@see saveToolboxState}).
        const layout: Record<string, any> = {};
        this.steps.forEach(s => {
            layout[s.id] = {
                x: s.x, y: s.y,
                // Anchor sides travel only when the user changed them (defaults stay implicit).
                ...(s.inSide ? {inSide: s.inSide} : {}),
                ...(s.outSides?.some(Boolean) ? {outSides: s.outSides} : {})
            };
        });
        return {
            version: DESIGN_VERSION,
            steps: this.steps.map(s => ({id: s.id, type: s.type, name: s.name, config: s.config || null})),
            links: this.links.map(l => ({from: l.from, fromPort: l.fromPort, to: l.to})),
            start: this.startId,
            layout
        };
    }

    /**
     * Rebuilds the canvas from the stored design (an unreadable or outdated one is reported as
     * corrupted and the editor starts empty); no design = an empty canvas.
     */
    private restore(): void {
        const design = this.flow ? this.flow.design : null;
        if (design !== null && design !== undefined && !this.restoreFromDesign(design)) {
            messenger.notificationFlashMessage('warning', __('aaxis.ontology.flow_editor.design_corrupted'));
        }
    }

    /**
     * Validates a stored step's optional anchor sides LENIENTLY (they are cosmetic): unknown
     * values or a collision between the resolved in/out sides just falls back to the defaults —
     * never "corrupted".
     */
    private sanitizeAnchors(step: any): {inSide?: AnchorSide; outSides?: AnchorSide[]} | undefined {
        const isSide = (v: any): v is AnchorSide => ANCHOR_SIDES.includes(v);
        const inSide = isSide(step.inSide) ? step.inSide : undefined;
        let outSides: AnchorSide[] | undefined;
        if (Array.isArray(step.outSides) && step.outSides.length <= portCount(step.type)
            && step.outSides.every((v: any) => v === undefined || v === null || isSide(v))
        ) {
            outSides = step.outSides.map((v: any) => (isSide(v) ? v : undefined)) as AnchorSide[];
        }
        // Resolve every anchor (stored or default) and require distinct sides.
        const resolved: string[] = [];
        const isTrigger = this.stepMeta[step.type]?.category === 'trigger';
        if (!isTrigger) {
            resolved.push(inSide || 'west');
        }
        for (let p = 0; p < portCount(step.type); p++) {
            resolved.push((outSides && outSides[p]) || (p === 1 ? 'south' : 'east'));
        }
        if (new Set(resolved).size !== resolved.length) {
            return undefined;
        }
        return inSide || outSides ? {inSide, outSides} : undefined;
    }

    /**
     * Strictly validates the stored design BEFORE applying anything; false = corrupted. A version-2
     * design (positions inside the steps) is upgraded first; every step needs a layout entry.
     */
    private restoreFromDesign(stored: any): boolean {
        const design = upgradeDesign(stored);
        if (typeof design !== 'object' || design === null || Array.isArray(design) || design.version !== DESIGN_VERSION) {
            return false;
        }
        // The definitions with their layout merged back in: the flat shape tiles are built from.
        const steps = placedSteps(design);
        if (steps === null) {
            return false;
        }
        this.registerBrokenTypes(steps);
        const ids = new Set<string>();
        const names = new Set<string>();
        const byId: Record<string, any> = {};
        for (const step of steps) {
            if (typeof step !== 'object' || step === null || !this.stepMeta[step.type]
                || typeof step.id !== 'string' || step.id === '' || ids.has(step.id)
                || typeof step.name !== 'string' || step.name.trim() === ''
                || names.has(step.name.trim().toLowerCase())
                || !Number.isFinite(step.x) || !Number.isFinite(step.y)
                || (step.config !== undefined && step.config !== null
                    && (typeof step.config !== 'object' || Array.isArray(step.config)))
            ) {
                return false;
            }
            ids.add(step.id);
            names.add(step.name.trim().toLowerCase());
            byId[step.id] = step;
        }
        const links = design.links === undefined ? [] : design.links;
        if (!Array.isArray(links)) {
            return false;
        }
        const usedPorts = new Set<string>();
        const usedInputs = new Set<string>();
        for (const link of links) {
            if (typeof link !== 'object' || link === null
                || !byId[link.from] || !byId[link.to] || link.from === link.to
                || !Number.isInteger(link.fromPort) || link.fromPort < 0
                || link.fromPort >= portCount(byId[link.from].type)
                || this.stepMeta[byId[link.to].type].category === 'trigger'
                || usedPorts.has(`${link.from}:${link.fromPort}`) || usedInputs.has(link.to)
            ) {
                return false;
            }
            usedPorts.add(`${link.from}:${link.fromPort}`);
            usedInputs.add(link.to);
        }
        // Optional sub-flow entry marker: must reference an existing non-trigger step with no
        // incoming link, and can only exist while the design holds no trigger at all.
        const start = design.start ?? null;
        if (start !== null && (typeof start !== 'string' || !byId[start]
            || usedInputs.has(start)
            || steps.some((s: any) => this.stepMeta[s.type].category === 'trigger'))
        ) {
            return false;
        }

        steps.forEach((step: any) => this.addStep(
            step.type, this.snap(step.x), this.snap(step.y), step.name, step.id, step.config || null,
            this.sanitizeAnchors(step)
        ));
        this.links = links.map((l: any) => ({from: l.from, fromPort: l.fromPort, to: l.to}));
        this.startId = start;
        this.normalizeInnerFlows();
        this.redrawLinks();
        // Old designs may carry a `toolbox` key — ignored: the toolbox is a per-user workspace
        // preference restored from localStorage ({@see restoreToolboxState}), not flow state.
        return true;
    }

    private snap(value: number): number {
        return Math.round(value / this.spacing) * this.spacing;
    }

    /**
     * Snaps a canvas-relative tile position; only the top-left is clamped — the canvas scrolls,
     * so placing a tile beyond the visible area just grows the scrollable plane.
     */
    private place(x: number, y: number): {x: number; y: number} {
        return {
            x: Math.max(0, this.snap(x)),
            y: Math.max(0, this.snap(y))
        };
    }

    // --- Step tiles ------------------------------------------------------------

    /**
     * First "<base>-<n>" not used by any step on the canvas (names are unique per flow). The base
     * is the toolbox LABEL, sanitized — so a relabeled type (cron shown as "Schedule") names its
     * steps after what the user sees ("schedule-1"), while every other label matches its type.
     */
    private defaultName(type: string): string {
        const label = this.stepMeta[type] ? this.stepMeta[type].label : type;
        const base = trimChar(label.toLowerCase().replace(/[^a-z0-9]+/g, '_'), '_') || type;
        for (let n = 1; ; n++) {
            const candidate = `${base}-${n}`;
            if (!this.nameTaken(candidate)) {
                return candidate;
            }
        }
    }

    private nameTaken(name: string, except?: PlacedStep): boolean {
        const needle = name.toLowerCase();
        return this.steps.some(s => s !== except && s.name.toLowerCase() === needle);
    }

    /**
     * A design may hold steps of a type the toolbox no longer offers (an element that was renamed
     * or removed, e.g. the old `ms_teams`): rather than refusing the whole design, each such type
     * gets a BROKEN meta — the tile shows a broken-link icon and the type, is red (it cannot run,
     * and the server refuses to save the flow until it is removed) and its popup says so.
     */
    private registerBrokenTypes(steps: any[]): void {
        steps.forEach(step => {
            const type = step && typeof step === 'object' ? step.type : null;
            if (typeof type === 'string' && type !== '' && !this.stepMeta[type]) {
                this.stepMeta[type] = {
                    category: 'operation',
                    icon: 'fa-chain-broken',
                    label: __('aaxis.ontology.flow_editor.broken_element_label', {type}),
                    broken: true
                };
            }
        });
    }

    private buildTile(type: string, name: string): HTMLElement {
        if (type === INNER_FLOW) {
            return this.buildInnerTile(name);
        }
        const meta = this.stepMeta[type];
        const el = document.createElement('div');
        el.className = 'aaxis-flow-editor__step' + (meta.broken ? ' is-broken' : '');
        el.dataset.role = 'step';
        el.dataset.stepType = type;
        el.title = `${name} (${meta.label})`;
        el.style.width = `${this.tileSize}px`;
        el.style.height = `${this.tileSize}px`;
        const icon = document.createElement('span');
        icon.className = `fa ${meta.icon} aaxis-flow-editor__step-icon`;
        icon.setAttribute('aria-hidden', 'true');
        icon.style.fontSize = `${Math.round(this.tileSize * 0.34)}px`;
        el.appendChild(icon);
        const label = document.createElement('span');
        label.className = 'aaxis-flow-editor__step-name';
        label.textContent = name;
        label.style.fontSize = `${Math.min(13, Math.max(9, Math.round(this.tileSize * 0.14)))}px`;
        el.appendChild(label);
        // Output port(s) on the right edge — the drag source for flow links ("×" handle). A
        // choice's two ports are its branches: green (port 0) when the expression matches, red
        // (port 1) when it does not.
        const ports = portCount(type);
        for (let p = 0; p < ports; p++) {
            const port = document.createElement('span');
            port.className = 'aaxis-flow-editor__port';
            port.dataset.role = 'port';
            port.dataset.port = String(p);
            if (ports === 2) {
                port.classList.add(p === 0 ? 'aaxis-flow-editor__port--a' : 'aaxis-flow-editor__port--b');
                port.setAttribute('title', __(p === 0
                    ? 'aaxis.ontology.flow_editor.choice_port_matched'
                    : 'aaxis.ontology.flow_editor.choice_port_not_matched'));
            }
            port.textContent = '×';
            el.appendChild(port);
        }
        return el;
    }

    /**
     * An inner flow's box: a header (icon + name) over the row its elements are laid out in, the
     * automatic arrows in an svg layer, and a hint while it is empty. No ports — an inner flow
     * takes no flow lines; Call Subflow / Foreach Loop invoke it. Sized by {@see layoutInner}.
     */
    private buildInnerTile(name: string): HTMLElement {
        const meta = this.stepMeta[INNER_FLOW];
        const el = document.createElement('div');
        el.className = 'aaxis-flow-editor__step aaxis-flow-editor__step--inner';
        el.dataset.role = 'step';
        el.dataset.stepType = INNER_FLOW;
        el.title = `${name} (${meta.label})`;
        const size = this.innerBoxSize(0, 1);
        el.style.width = `${size.w}px`;
        el.style.height = `${size.h}px`;
        const header = document.createElement('div');
        header.className = 'aaxis-flow-editor__inner-header';
        const icon = document.createElement('span');
        icon.className = `fa ${meta.icon} aaxis-flow-editor__step-icon`;
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'aaxis-flow-editor__step-name';
        label.textContent = name;
        header.append(icon, label);
        const wires = document.createElementNS(SVG_NS, 'svg');
        wires.setAttribute('class', 'aaxis-flow-editor__inner-wires');
        wires.dataset.role = 'inner-wires';
        const hint = document.createElement('span');
        hint.className = 'aaxis-flow-editor__inner-hint';
        hint.textContent = __('aaxis.ontology.flow_editor.inner_flow_drop_hint');
        el.append(header, wires, hint);
        return el;
    }

    /** "s" + 6 random alphanumerics, unique among the placed steps. */
    private newStepId(): string {
        const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
        for (;;) {
            let id = 's';
            for (let i = 0; i < 6; i++) {
                id += alphabet[Math.floor(Math.random() * alphabet.length)];
            }
            if (!this.stepById(id)) {
                return id;
            }
        }
    }

    private addStep(type: string, x: number, y: number, name?: string, id?: string, config?: Record<string, any> | null, anchors?: {inSide?: AnchorSide; outSides?: AnchorSide[]}): PlacedStep {
        const stepName = (name || '').trim() || this.defaultName(type);
        // A trigger IS the flow's enabled switch — a fresh one arms the flow right away (the old
        // top-bar switch defaulted ON too); without this, a just-dropped trigger reads as
        // disabled until the user happens to open its properties once.
        if (!config && this.stepMeta[type].category === 'trigger') {
            // Endpoint triggers also seed the Response example so the expected shape is visible
            // the first time the properties open (the validator treats enabled+response-only as
            // "not configured yet", so the fresh tile stays green).
            config = type === 'endpoint' ? {enabled: true, response: ENDPOINT_RESPONSE_EXAMPLE} : {enabled: true};
        }
        const pos = this.place(x, y);
        const el = this.buildTile(type, stepName);
        el.style.left = `${pos.x}px`;
        el.style.top = `${pos.y}px`;
        if (type === INNER_FLOW) {
            // Boxes go right above the wires layer, BELOW every tile — their elements (whenever
            // they were created) must paint on top of them.
            this.wires.after(el);
        } else {
            this.canvas().appendChild(el);
        }
        const step: PlacedStep = {id: id || this.newStepId(), type, name: stepName, x: pos.x, y: pos.y, config: config || null, el};
        if (anchors?.inSide) {
            step.inSide = anchors.inSide;
        }
        if (anchors?.outSides) {
            step.outSides = anchors.outSides;
        }
        this.steps.push(step);
        this.positionPorts(step);
        if (type === INNER_FLOW) {
            this.layoutInner(step);
        }
        if (this.stepMeta[type].broken) {
            this.markStepInvalid(step, true);
        }
        this.updateReachability();
        this.syncDirty();

        return step;
    }

    private renameStep(step: PlacedStep, name: string): void {
        step.name = name;
        step.el.title = `${name} (${this.stepMeta[step.type].label})`;
        const label = step.el.querySelector('.aaxis-flow-editor__step-name');
        if (label) {
            label.textContent = name;
            this.refreshInvokeGlyph(step); // (textContent dropped it)
        }
        this.syncDirty();
    }

    /**
     * "Flying" step settings: a panel positioned next to the tile, over a full-viewport backdrop
     * that swallows every outside click — the user must Confirm or Cancel. Title is
     * "<type label> - <name>". For now it only edits the step name (unique, non-empty; errors
     * shown inline); per-type configuration will move in here later.
     */
    private openStepSettings(step: PlacedStep): void {
        const meta = this.stepMeta[step.type];

        const $backdrop = $('<div/>', {'class': 'aaxis-flow-editor__settings-backdrop'});
        const $panel = $('<div/>', {'class': 'aaxis-flow-editor__settings', role: 'dialog', 'aria-modal': 'true'});
        const $title = $('<div/>', {
            'class': 'aaxis-flow-editor__settings-title',
            text: `${meta.label} - ${step.name}`
        });
        $panel.append($title);
        this.makeSettingsDraggable($panel, $title);

        // Layout: [$top: full-width fixed rows] over [$columns: left fields | right side column],
        // then one full-width feedback line and the actions. The panel is height-capped with the
        // middle area scrolling so Cancel/Confirm always stay reachable.
        const $top = $('<div/>', {'class': 'aaxis-flow-editor__settings-top', hidden: true});
        const $body = $('<div/>', {'class': 'aaxis-flow-editor__settings-body'});
        const $side = $('<div/>', {'class': 'aaxis-flow-editor__settings-side', hidden: true});
        const $columns = $('<div/>', {'class': 'aaxis-flow-editor__settings-columns'});
        const $input = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 64, value: step.name});
        const $error = $('<p/>', {'class': 'aaxis-flow-editor__settings-error aaxis-flow-editor__settings-feedback', text: ''});
        const reposition = (): void => this.positionSettings($panel[0], step.el);

        // Type-specific configuration blocks; each returns error() + merge() for the submit, and
        // optionally a `ready` promise while its catalog data (systems/connectors…) still loads.
        // Name-only types have none: their name input goes into the body instead of the first row.
        const typed = this.stepSettingsSections(step, $top, $body, $panel[0], $input, reposition);
        const sections: SettingsSection[] = typed ?? [];
        // Every non-trigger step gets the "Log event" switch on the actions row (left of the
        // buttons); triggers record their run's boundaries and have none.
        // An inner flow opens its runs like a subflow trigger does — no switch either. Nor does an
        // Event step: its log-message IS the event, and it never leaves a step row of its own.
        const logEvent = this.stepMeta[step.type].category === 'trigger' || this.isInner(step) || step.type === 'event'
            || this.stepMeta[step.type].broken === true
            ? null
            : this.logEventSwitch(step.config || {});
        if (logEvent) {
            sections.push(logEvent.section);
        }
        if (typed === null) {
            $body.append(
                $('<label/>', {'class': 'aaxis-flow-editor__settings-label', text: __('aaxis.ontology.flow_editor.step_name_label')}),
                $input
            );
        } else {
            $top.prop('hidden', false);
        }
        $columns.append($body, $side);
        $panel.append($top, $columns, $error);
        this.prefillDestinationFromName($panel, $input, step.config?.destination);

        // The actions row, set off from the fields by a full-width divider: the Log event switch
        // on the left, Cancel/Confirm on the right.
        const $actions = $('<div/>', {'class': 'aaxis-flow-editor__settings-actions'});
        const $cancel = $('<button/>', {type: 'button', 'class': 'btn', text: __('aaxis.ontology.flow_editor.cancel')});
        const $confirm = $('<button/>', {type: 'button', 'class': 'btn btn-primary', text: __('aaxis.ontology.flow_editor.confirm')});
        if (logEvent) {
            $actions.append(logEvent.$switch);
        }
        $actions.append($('<div/>', {'class': 'aaxis-flow-editor__settings-buttons'}).append($cancel, $confirm));
        $panel.append($actions);

        $(document.body).append($backdrop, $panel);
        this.positionSettings($panel[0], step.el);

        // A step that cannot run (red tile) shows WHERE: its wrong fields get a red border, kept
        // up to date while the user edits (a fixed field clears, a field emptied turns red).
        const showProblems = (): void => this.paintFieldProblems($panel, step, sections);
        const watchProblems = (): void => {
            if (step.invalid !== true) {
                return;
            }
            showProblems();
            $panel.on('input change focusout pointerdown pointerup', () => showProblems());
        };

        // While section catalogs load, a spinner overlay blocks every interaction in the panel
        // (buttons included); focus and submit unlock once all loads settle.
        const readies = sections.map(s => s.ready).filter(Boolean) as Promise<any>[];
        let loading = readies.length > 0;
        if (loading) {
            const $loading = $('<div/>', {'class': 'aaxis-flow-editor__settings-loading'})
                .append($('<span/>', {'class': 'fa fa-spinner fa-spin', 'aria-hidden': 'true'}));
            $panel.append($loading);
            Promise.allSettled(readies).then(() => {
                loading = false;
                $loading.remove();
                this.positionSettings($panel[0], step.el);
                $input.trigger('focus').trigger('select');
                watchProblems(); // the selects hold their values only now
            });
        } else {
            $input.trigger('focus').trigger('select');
            watchProblems();
        }

        const close = (): void => {
            $(document).off('keydown.aaxisFlowSettings');
            // Drop any in-flight drag listeners (the panel can be closed mid-drag via Escape).
            $(document).off('.aaxisFlowSettingsDrag');
            $backdrop.remove();
            $panel.remove();
        };
        // Escape anywhere = the Cancel button (works during the loading overlay too — closing
        // discards everything, so there is nothing half-loaded to protect).
        $(document).on('keydown.aaxisFlowSettings', (e: any) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
            }
        });
        const submit = (): void => {
            if (loading) {
                return;
            }
            const error = this.applyStepSettings(step, String($input.val() || ''), sections);
            $error.text(error);
            if (error === '') {
                close();
            }
        };

        $cancel.on('click', close);
        $confirm.on('click', submit);
        $input.on('keydown', (e: any) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        // Modal contract: outside clicks are absorbed, never acted on.
        $backdrop.on('pointerdown click', (e: any) => {
            e.preventDefault();
            e.stopPropagation();
        });
    }

    /**
     * Paints the popup's wrong fields with a red border (the problem in their tooltip): what the
     * sections find wrong in the controls right now, plus what only the server can judge (DWL
     * syntax, a cron expression) for keys whose value is still the one it judged.
     */
    private paintFieldProblems($panel: any, step: PlacedStep, sections: SettingsSection[]): void {
        const config = sections.reduce((acc, section) => section.merge(acc), {} as Record<string, any>);
        const fields: Record<string, any> = {};
        const problems: Record<string, string> = {};
        sections.forEach(section => {
            Object.assign(fields, section.fields || {});
            Object.entries(section.problems ? section.problems() : {}).forEach(([key, message]) => {
                problems[key] ??= message;
            });
        });
        Object.entries(step.serverProblems || {}).forEach(([key, message]) => {
            if (sameConfigValue(config[key], step.config?.[key])) {
                problems[key] ??= message;
            }
        });

        // Unmark everything first (restoring the tooltips the fields had), then mark the wrong ones.
        $panel.find('[data-field-problem]').each((_i: number, el: HTMLElement) => {
            const before = el.dataset.titleBefore || '';
            if (before === '') {
                el.removeAttribute('title');
            } else {
                el.setAttribute('title', before);
            }
            el.classList.remove('aaxis-flow-editor__field--invalid');
            delete el.dataset.fieldProblem;
            delete el.dataset.titleBefore;
        });
        Object.entries(problems).forEach(([key, message]) => {
            (fields[key]?.toArray?.() || []).forEach((el: HTMLElement) => {
                el.dataset.titleBefore = el.getAttribute('title') || '';
                el.dataset.fieldProblem = key;
                el.classList.add('aaxis-flow-editor__field--invalid');
                el.setAttribute('title', message);
            });
        });
    }

    /**
     * A settings popup's Confirm: validates the name — the only problems that block — and stores
     * the sections' merged config. Returns the error to show, '' once applied.
     */
    private applyStepSettings(step: PlacedStep, rawName: string, sections: SettingsSection[]): string {
        const name = rawName.trim();
        if (name === '') {
            return __('aaxis.ontology.flow_editor.step_name_required');
        }
        if (this.nameTaken(name, step)) {
            return __('aaxis.ontology.flow_editor.step_name_exists');
        }
        // Section problems (missing/incomplete fields) do NOT block the confirm anymore: the
        // config is stored as-is, the TILE turns red and the flow cannot run until fixed (the
        // server re-checks the same rules on every run attempt).
        const config = sections.reduce((acc, section) => section.merge(acc), {} as Record<string, any>);
        // What the server judged wrong (DWL syntax, a cron expression) still is for every key the
        // popup left unchanged — so a confirm does not turn such a tile green.
        const kept = Object.entries(step.serverProblems || {})
            .filter(([key]) => sameConfigValue(config[key], step.config?.[key]));
        step.serverProblems = kept.length ? Object.fromEntries(kept) : undefined;
        const incomplete = sections.some(section => section.error() !== '') || kept.length > 0;
        step.config = Object.keys(config).length ? config : null;
        this.renameStep(step, name);
        this.markStepInvalid(step, incomplete);
        // A new target (or name) changes the name glyphs and which inner flows run.
        this.redrawLinks();
        this.syncDirty();
        return '';
    }

    /**
     * The type-specific blocks of a step's settings popup: they fill `$top` (the full-width first
     * rows, the name input included) and `$body`. Null for the name-only types.
     */
    private stepSettingsSections(step: PlacedStep, $top: any, $body: any, panel: HTMLElement, $input: any, reposition: () => void): SettingsSection[] | null {
        const initial = step.config || {};
        switch (step.type) {
            case 'entity_read':
            case 'entity_write':
                return [this.entityIoSection(step.type === 'entity_read' ? 'reader' : 'writer', $top, $body, panel, initial, $input, reposition)];
            case 'invoke':
                return [this.httpRequestSection($top, $body, panel, initial, $input, reposition)];
            case 'sql_query':
                return [this.sqlQuerySection($top, $body, panel, initial, $input)];
            case 'sub_flow':
            case 'foreach':
                // Room for the Subflow field's DWL switch AND a readable expression beside it.
                panel.classList.add('is-medium');
                return [step.type === 'foreach'
                    ? this.foreachSection($top, initial, $input, step)
                    : this.subFlowSection($top, initial, $input, step)];
            case INNER_FLOW:
                return [this.innerFlowSection($top, $input, step)];
            case 'dwl_transform':
                return [this.dwlSection($top, $body, panel, initial, $input)];
            case 'choice':
                return [this.choiceSection($top, $body, panel, initial, $input)];
            case 'logger':
                return [this.loggerSection($top, $body, panel, initial, $input)];
            case 'event':
                return [this.eventSection($top, $body, panel, initial, $input)];
            case 'power_automate_webhook':
                return [this.powerAutomateWebhookSection($top, $body, initial, $input)];
            case 'invoke_php':
                return [this.invokePhpSection($top, $body, panel, initial, $input)];
            case 'queue_message':
                return [this.queueMessageSection($top, $body, panel, initial, $input)];
            case 'email':
                return [this.emailSection($top, $body, panel, initial, $input)];
            case 'entity_change':
                return this.entityChangeSection($top, $body, panel, initial, $input);
            case 'message_queue':
                return this.messageQueueSection($top, $body, panel, initial, $input);
            case 'cron':
                // Schedule owns the first row too (Enabled | Name | Mode).
                return [this.scheduleSection($top, $body, initial, $input)];
            case 'endpoint':
                return [this.endpointSection($top, $body, initial, $input)];
            default:
                return this.fallbackSettingsSections(step, $top, $body, panel, initial, $input);
        }
    }

    /** Settings of the types without a dedicated case: file operations, the other triggers, name-only steps (null). */
    private fallbackSettingsSections(step: PlacedStep, $top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $input: any): SettingsSection[] | null {
        if (step.type.startsWith('file_')) {
            return [this.fileOpSection(step.type, $top, $body, panel, initial, $input)];
        }
        if (this.stepMeta[step.type].broken) {
            // An element that no longer exists: only its name, and what to do about it.
            $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(this.settingsCol('step_name_label', $input)));
            $body.append($('<p/>', {
                'class': 'aaxis-flow-editor__settings-error',
                'data-role': 'broken-element',
                text: __('aaxis.ontology.flow_editor.broken_element_hint', {type: step.type})
            }));
            return [];
        }
        if (this.stepMeta[step.type].category !== 'trigger') {
            return null;
        }
        // Every trigger leads its first row with the Enabled switch — the one place the flow is
        // turned on/off (the server derives flows.enabled from it) — then the name.
        const enabled = this.enabledSwitch(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            enabled.$col,
            this.settingsCol('step_name_label', $input, 2)
        ));
        return [{error: () => '', merge: enabled.merge}];
    }

    // --- Step settings: per-type configuration sections ---------------------------------

    /** A step's Destination input (the context key its result is stored under; `payload` by default). */
    private destinationInput(initial: Record<string, any>): any {
        return $('<input/>', {
            type: 'text', 'class': 'form-control', maxlength: 128, 'data-role': 'destination',
            value: String(initial.destination || 'payload')
        });
    }

    /**
     * Facilitator: typing the step NAME pre-fills its Destination with the same text, spaces and
     * "-" turned into "_" ("Load orders" → "Load_orders"). Only while the destination holds no
     * value of its own: empty, the `payload` default of a step that never stored a destination,
     * or what this helper filled in itself. A stored or typed destination is never overwritten.
     * A disabled destination (async HTTP request) is left alone.
     */
    private prefillDestinationFromName($panel: any, $name: any, stored: unknown): void {
        const $destination = $panel.find('[data-role="destination"]');
        if (!$destination.length) {
            return;
        }
        // The value counted as "not the user's": the default for a step without a stored destination.
        let filled: string | null = typeof stored === 'string' && stored.trim() !== '' ? null : 'payload';
        $name.on('input', () => {
            const current = String($destination.val() || '');
            const derived = String($name.val() || '').trim().replace(/[\s-]+/g, '_');
            if ($destination.prop('disabled') || derived === '' || (current !== '' && current !== filled)) {
                return;
            }
            $destination.val(derived).trigger('input');
            filled = derived;
        });
    }

    private settingsLabel(key: string): any {
        return $('<label/>', {'class': 'aaxis-flow-editor__settings-label', text: __(`aaxis.ontology.flow_editor.${key}`)});
    }

    /**
     * The trigger's Enabled switch — the flow's ONE on/off control (the server derives
     * flows.enabled from it; a missing/unconfigured trigger reads as disabled). Defaults ON for a
     * fresh trigger so configuring it is what arms the flow.
     */
    /** The shared on/off switch control (Enabled, Public, …) — same markup everywhere. */
    private plainSwitch(on: boolean, titleKey: string): {$switch: any; isOn: () => boolean} {
        const $check = $('<input/>', {type: 'checkbox'});
        $check.prop('checked', on);
        const $switch = $('<label/>', {'class': 'aaxis-flow-editor__switch', title: __('aaxis.ontology.flow_editor.' + titleKey)}).append(
            $check,
            $('<span/>', {'class': 'aaxis-flow-editor__switch-track'}).append(
                $('<span/>', {'class': 'aaxis-flow-editor__switch-thumb'})
            )
        );

        return {$switch, isOn: () => $check.is(':checked')};
    }

    /**
     * The "Log event" switch of a non-trigger step (config `log_event`): on by default; when off
     * the run records none of the step's events (its step row, an Entity Write's data-upsert, the
     * start/finish of the subflow runs a Call Subflow / Foreach invokes). The key is stored only
     * when OFF, so steps left on keep their config — and their saved flows — unchanged.
     */
    private logEventSwitch(initial: Record<string, any>): {$switch: any; section: SettingsSection} {
        const control = this.plainSwitch(initial.log_event !== false, 'step_log_event_hint');
        control.$switch
            .addClass('aaxis-flow-editor__settings-log')
            .attr('data-role', 'log-event')
            .append($('<span/>', {'class': 'aaxis-flow-editor__switch-text', text: __('aaxis.ontology.flow_editor.step_log_event_label')}));

        return {
            $switch: control.$switch,
            section: {
                error: () => '',
                merge: config => {
                    const merged = {...config};
                    delete merged.log_event;
                    return control.isOn() ? merged : {...merged, log_event: false};
                }
            }
        };
    }

    /**
     * The trigger's Enabled flag as a FIRST-ROW column, shown before the name on every trigger —
     * the one place the flow is turned on/off (the server derives flows.enabled from it).
     */
    private enabledSwitch(initial: Record<string, any>): {$col: any; merge: (c: Record<string, any>) => Record<string, any>} {
        const control = this.plainSwitch(initial.enabled !== false, 'trigger_enabled_label');

        return {
            $col: this.settingsCol('trigger_enabled_label', control.$switch, 0.4),
            merge: config => ({...config, enabled: control.isOn()})
        };
    }

    /**
     * Schedule trigger (type `cron`): first row Name | Mode (Interval | Cron). Interval asks for
     * a value + unit; Cron asks for a linux cron expression whose textbox turns light red while
     * the value is invalid and shows, below it, symbol guidance for the cron FIELD the caret is
     * currently editing (updates as the input/caret changes). Legacy configs ({expression} only)
     * open in Cron mode.
     */
    /**
     * Foreach Loop — Name | Subflow on the first row (same searchable picker as Call Subflow),
     * Array variable | Flow variable on the second: the subflow runs once per element of the
     * array variable, seeing the element under the flow-variable name and its 0-based position
     * under `index` (both loop-scoped), over the SHARED context.
     */
    private foreachSection($top: any, initial: Record<string, any>, $nameInput: any, step: PlacedStep): SettingsSection {
        let keyByName: Record<string, string> = {};
        const combo = this.stringCombo('subflow_placeholder', () => undefined);
        // Subflows AND this canvas's inner flows (see invokeTargets), picked by their label. The
        // pick is kept by KEY across a refresh, so a renamed subflow stays picked.
        // Until a load succeeds, the stored target is the one to pick (a failed first load can be
        // retried with the refresh button).
        let selectedKey = invokeKeyOf(initial);
        let loaded = false;
        const load = (): Promise<void> => this.invokeTargets(step).then(targets => {
            if (loaded) {
                selectedKey = keyByName[combo.value()] ?? '';
            }
            loaded = true;
            keyByName = {};
            targets.forEach(t => {
                keyByName[t.name] = t.key;
            });
            const names = targets.map(t => t.name);
            combo.setOptions(names);
            combo.setEnabled(true);
            combo.setValue(names.find(n => keyByName[n] === selectedKey) ?? '');
        });
        const picker = this.invokeTargetPicker(combo.$combo, initial, load);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.1),
            this.settingsCol('subflow_label', picker.$el, 1.4)
        ));

        const $array = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 128, placeholder: 'payload'});
        $array.val(String(initial.array || ''));
        const $item = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 128, placeholder: 'item'});
        $item.val(String(initial.item || ''));
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('foreach_array_label', $array),
            this.settingsCol('foreach_item_label', $item)
        ));
        $top.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.foreach_hint')
        }));

        const RESERVED = new Set(['index', 'flowuuid', 'flow-uuid', 'choiceresults']);
        const $target = picker.$fields;
        return {
            ...ruled([
                ['subflow', () => this.invokeTargetError(picker.expression, combo.value() !== '' && keyByName[combo.value()] !== undefined)],
                ['array', () => (String($array.val() || '').trim() === '' ? __('aaxis.ontology.flow_editor.foreach_array_required') : '')],
                ['item', () => {
                    const item = String($item.val() || '').trim();
                    if (item === '') {
                        return __('aaxis.ontology.flow_editor.foreach_item_required');
                    }
                    return RESERVED.has(item.toLowerCase()) ? __('aaxis.ontology.flow_editor.foreach_item_reserved', {name: item}) : '';
                }]
            ]),
            fields: {subflow: $target, inner: $target, array: $array, item: $item},
            merge: config => ({
                ...config,
                ...this.invokeTargetConfig(picker.expression, keyByName[combo.value()] ?? ''),
                array: String($array.val() || '').trim(),
                item: String($item.val() || '').trim()
            }),
            ready: picker.ready
        };
    }

    /**
     * A type-ahead combobox over plain string options (the subflow picker's interaction:
     * pointerdown selection so the input's blur cannot swallow the click, typing reopens the
     * choice, blur restores the picked value).
     */
    private stringCombo(placeholderKey: string, onPick: (value: string) => void, opts: {pickShowsAll?: boolean} = {}): {$combo: any; setOptions: (o: string[]) => void; value: () => string; setValue: (v: string) => void; setEnabled: (on: boolean) => void} {
        let selected = '';
        let options: string[] = [];
        const $combo = $('<div/>', {'class': 'aaxis-flow-editor__combo'});
        const $filter = $('<input/>', {
            type: 'text', 'class': 'form-control', autocomplete: 'off', spellcheck: false,
            placeholder: __('aaxis.ontology.flow_editor.' + placeholderKey), disabled: true
        });
        const $list = $('<div/>', {'class': 'aaxis-flow-editor__combo-list', hidden: true});
        $combo.append($filter, $list);

        const renderList = (): void => {
            const typed = String($filter.val() || '');
            // `pickShowsAll`: the text showing the current pick is no filter (the connector
            // picker's behavior) — focusing a filled field lists every option.
            const query = opts.pickShowsAll && typed === selected ? '' : typed.trim().toLowerCase();
            $list.empty();
            const matches = options.filter(o => query === '' || o.toLowerCase().includes(query));
            if (!matches.length) {
                $list.append($('<div/>', {'class': 'aaxis-flow-editor__combo-empty', text: __('aaxis.ontology.flow_editor.combo_no_match')}));
            }
            matches.forEach(o => {
                const $option = $('<button/>', {
                    type: 'button',
                    'class': 'aaxis-flow-editor__combo-option' + (o === selected ? ' is-selected' : ''),
                    text: o
                });
                $option.on('pointerdown', (e: any) => {
                    e.preventDefault();
                    selected = o;
                    $filter.val(o);
                    $list.prop('hidden', true);
                    onPick(o);
                });
                $list.append($option);
            });
        };

        $filter.on('focus input', () => {
            if ($filter.is(':focus')) {
                if (String($filter.val() || '') !== selected) {
                    selected = '';
                }
                renderList();
                $list.prop('hidden', false);
            }
        });
        $filter.on('blur', () => {
            window.setTimeout(() => {
                $list.prop('hidden', true);
                $filter.val(selected);
            }, 120);
        });

        return {
            $combo,
            setOptions: o => {
                options = o;
            },
            value: () => selected,
            setValue: v => {
                selected = v;
                $filter.val(v);
            },
            setEnabled: on => {
                $filter.prop('disabled', !on);
            }
        };
    }

    /**
     * Invoke PHP — Name | Destination, then Class | Method (both type-ahead comboboxes: classes
     * are the app-namespace services collected by InvokableServicesPass, methods load after the
     * class is picked), then the always-DWL Parameters object. Picking a method PRE-FILLS the
     * parameters with a template of its REQUIRED parameters (one placeholder per declared type);
     * reopening a saved step keeps the stored expression untouched.
     */
    private invokePhpSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        const $destination = this.destinationInput(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.2),
            this.settingsCol('destination_label', $destination)
        ));

        let methodsByName: Record<string, {name: string; params: Array<{name: string; type: string; required: boolean}>}> = {};

        const params = createDwlField({
            label: __('aaxis.ontology.flow_editor.invoke_php_params_label'),
            value: String(initial.params || ''),
            dwl: true,
            fixed: true, // the parameters object IS DWL — no pure-text mode
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });

        // Picking a method replaces the parameters with its REQUIRED-parameters template.
        const applyTemplate = (methodName: string): void => {
            const spec = methodsByName[methodName];
            if (!spec) {
                return;
            }
            const placeholder = (type: string): string => {
                const base = type.replace(/^\?/, '');
                if (base === 'int') {
                    return '0';
                }
                if (base === 'float') {
                    return '0.0';
                }
                if (base === 'string') {
                    return "''";
                }
                if (base === 'bool') {
                    return 'false';
                }
                if (base === 'array' || base === 'iterable') {
                    return '[]';
                }
                return 'null';
            };
            const required = spec.params.filter(p => p.required);
            params.$textarea.val(required.length
                ? '{\n' + required.map(p => `    ${p.name}: ${placeholder(p.type)}`).join(',\n') + '\n}'
                : '');
        };

        const methodCombo = this.stringCombo('invoke_php_method_placeholder', m => applyTemplate(m));
        const loadMethods = (className: string, fromPick: boolean): Promise<void> => this.phpMethods(className)
            .then(methods => {
                methodsByName = {};
                methods.forEach(m => {
                    methodsByName[m.name] = m;
                });
                methodCombo.setOptions(methods.map(m => m.name));
                methodCombo.setEnabled(true);
                if (fromPick) {
                    // A new class invalidates the previous method choice and its template.
                    methodCombo.setValue('');
                    params.$textarea.val('');
                }
            });
        const classCombo = this.stringCombo('invoke_php_class_placeholder', c => {
            void loadMethods(c, true);
        });

        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('invoke_php_class_label', classCombo.$combo, 1.5),
            this.settingsCol('invoke_php_method_label', methodCombo.$combo)
        ));

        $body.append(params.$el);
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.invoke_php_hint')
        }));
        panel.classList.add('is-wide');

        const ready = this.phpClasses().then(classes => {
            classCombo.setOptions(classes);
            classCombo.setEnabled(true);
            if (initial.class) {
                classCombo.setValue(String(initial.class));
                return loadMethods(String(initial.class), false).then(() => {
                    if (initial.method) {
                        methodCombo.setValue(String(initial.method));
                    }
                });
            }
            return undefined;
        });

        return {
            ...ruled([
                ['destination', () => (String($destination.val() || '').trim() === '' ? __('aaxis.ontology.flow_editor.destination_required') : '')],
                ['class', () => (classCombo.value() === '' ? __('aaxis.ontology.flow_editor.invoke_php_class_required') : '')],
                ['method', () => (methodCombo.value() === '' ? __('aaxis.ontology.flow_editor.invoke_php_method_required') : '')]
            ]),
            fields: {
                destination: $destination,
                class: classCombo.$combo.find('input'),
                method: methodCombo.$combo.find('input'),
                params: params.$textarea
            },
            merge: config => ({
                ...config,
                destination: String($destination.val() || '').trim(),
                class: classCombo.value(),
                method: methodCombo.value(),
                params: params.value().trim()
            }),
            ready
        };
    }

    /**
     * Entity Change trigger: Enabled | Name, then the System | Entity it listens to (INTERNAL
     * systems only — the records are the Oro entity's own), then which operations fire it
     * (Create / Update / Delete) | the Variable the change lands in (default payload):
     * `{operation, before, after, changed}`, before/after read as the entity reads its records.
     */
    private entityChangeSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection[] {
        const enabled = this.enabledSwitch(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            enabled.$col,
            this.settingsCol('step_name_label', $nameInput, 2)
        ));
        panel.classList.add('is-medium');

        const pair = this.systemEntitySection($body, initial, true, undefined, {internalOnly: true});
        const stored: string[] = Array.isArray(initial.operations) && initial.operations.length ? initial.operations : ENTITY_OPERATIONS;
        const switches = ENTITY_OPERATIONS.map(op => {
            const control = this.plainSwitch(stored.includes(op), `entity_change_op_${op}`);
            control.$switch.attr('data-operation', op).append($('<span/>', {
                'class': 'aaxis-flow-editor__switch-text', text: __(`aaxis.ontology.flow_editor.entity_change_op_${op}`)
            }));
            return {op, control};
        });
        const $operations = $('<div/>', {'class': 'aaxis-flow-editor__operations', 'data-role': 'operations', tabindex: -1})
            .append(switches.map(sw => sw.control.$switch));
        const variable = this.triggerVariableInput(initial);
        $body.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('entity_change_operations_label', $operations, 1.6),
            this.settingsCol('trigger_variable_label', variable.$input)
        ));
        $body.append($('<p/>', {'class': 'aaxis-flow-editor__settings-hint', html: __('aaxis.ontology.flow_editor.entity_change_hint')}));

        const picked = (): string[] => switches.filter(sw => sw.control.isOn()).map(sw => sw.op);
        const rules: FieldRule[] = [
            ...pair.rules,
            ['operations', () => (picked().length ? '' : __('aaxis.ontology.flow_editor.entity_change_operations_required'))],
            ['destination', variable.problem]
        ];

        return [{error: () => '', merge: enabled.merge}, {
            ...ruled(rules),
            fields: {...pair.fields, operations: $operations, destination: variable.$input},
            merge: config => ({...pair.merge(config), operations: picked(), destination: variable.value()}),
            ready: pair.ready
        }];
    }

    /**
     * Message Queue trigger: Enabled | Name, then the Queue (any, or one of the application's) | the
     * Topic — the message key — watched, then the Variable the message body lands in (default
     * payload; JSON decoded, plain text otherwise).
     */
    private messageQueueSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection[] {
        const enabled = this.enabledSwitch(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            enabled.$col,
            this.settingsCol('step_name_label', $nameInput, 2)
        ));
        panel.classList.add('is-medium');

        const mq = this.mqFields(initial, 'message_queue_any');
        const variable = this.triggerVariableInput(initial);
        $body.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('mq_queue_label', mq.$queue),
            this.settingsCol('mq_topic_label', mq.$topic, 2)
        ));
        $body.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('trigger_variable_label', variable.$input)
        ));
        $body.append($('<p/>', {'class': 'aaxis-flow-editor__settings-hint', html: __('aaxis.ontology.flow_editor.message_queue_hint')}));

        return [{error: () => '', merge: enabled.merge}, {
            ...ruled([
                ['topic', () => (mq.topic() === '' ? __('aaxis.ontology.flow_editor.mq_topic_required') : '')],
                ['destination', variable.problem]
            ]),
            fields: {queue: mq.$queue, topic: mq.$topicInput, destination: variable.$input},
            merge: config => ({...config, queue: mq.queue(), topic: mq.topic(), destination: variable.value()}),
            ready: mq.ready
        }];
    }

    /**
     * Queue Message — Name, then Queue (where Oro routes the topic, or one of the application's) |
     * Topic (the message key), then the always-DWL Payload: its result is the message body (an
     * object or a list as JSON, anything else as text).
     */
    private queueMessageSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput)
        ));
        const mq = this.mqFields(initial, 'queue_message_queue_routed');
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('mq_queue_label', mq.$queue),
            this.settingsCol('mq_topic_label', mq.$topic, 2)
        ));
        const payload = createDwlField({
            label: __('aaxis.ontology.flow_editor.queue_message_payload_label'),
            value: String(initial.payload || ''),
            dwl: true,
            fixed: true, // the payload IS a DWL expression — no pure-text mode
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(payload.$el);
        $body.append($('<p/>', {'class': 'aaxis-flow-editor__settings-hint', html: __('aaxis.ontology.flow_editor.queue_message_hint')}));
        panel.classList.add('is-wide');

        return {
            ...ruled([
                ['topic', () => (mq.topic() === '' ? __('aaxis.ontology.flow_editor.mq_topic_required') : '')],
                ['payload', () => (payload.value().trim() === '' ? __('aaxis.ontology.flow_editor.queue_message_payload_required') : '')]
            ]),
            fields: {queue: mq.$queue, topic: mq.$topicInput, payload: payload.$textarea},
            merge: config => ({...config, queue: mq.queue(), topic: mq.topic(), payload: payload.value().trim()}),
            ready: mq.ready
        };
    }

    /**
     * Email — Name, then To, Cc | Bcc and Subject (each a one-line text or DWL), then the Body
     * (text or DWL): sent through OroCommerce's mailer from the email-notification sender. The
     * addresses are separated by commas or semicolons — as DWL, a list of them works too; a body
     * with HTML markup goes as HTML.
     */
    private emailSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput)
        ));
        const line = (key: string, labelKey: string, placeholderKey?: string): any => createDwlInput({
            value: String(initial[key] || ''),
            dwl: initial[`${key}_dwl`] === true,
            label: __(`aaxis.ontology.flow_editor.${labelKey}`),
            placeholder: placeholderKey ? __(`aaxis.ontology.flow_editor.${placeholderKey}`) : undefined,
            maxlength: 2048
        });
        const to = line('to', 'email_to_label', 'email_address_placeholder');
        const cc = line('cc', 'email_cc_label');
        const bcc = line('bcc', 'email_bcc_label');
        const subject = line('subject', 'email_subject_label');
        to.$input.attr('data-role', 'email-to');
        cc.$input.attr('data-role', 'email-cc');
        bcc.$input.attr('data-role', 'email-bcc');
        subject.$input.attr('data-role', 'email-subject');
        $body.append(
            $('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(this.settingsCol('email_to_label', to.$el)),
            $('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
                this.settingsCol('email_cc_label', cc.$el),
                this.settingsCol('email_bcc_label', bcc.$el)
            ),
            $('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(this.settingsCol('email_subject_label', subject.$el))
        );
        const message = createDwlField({
            label: __('aaxis.ontology.flow_editor.email_body_label'),
            value: String(initial.body || ''),
            dwl: initial.body_dwl === true,
            editorClass: 'aaxis-flow-editor__settings-textarea'
        });
        $body.append(message.$el);
        $body.append($('<p/>', {'class': 'aaxis-flow-editor__settings-hint', html: __('aaxis.ontology.flow_editor.email_hint')}));
        panel.classList.add('is-wide');

        return {
            ...ruled([
                ['to', () => (to.value().trim() === '' ? __('aaxis.ontology.flow_editor.email_to_required') : '')],
                ['subject', () => (subject.value().trim() === '' ? __('aaxis.ontology.flow_editor.email_subject_required') : '')]
            ]),
            fields: {to: to.$input, cc: cc.$input, bcc: bcc.$input, subject: subject.$input, body: message.$textarea},
            merge: config => ({
                ...config,
                to: to.value().trim(),
                to_dwl: to.isDwl(),
                cc: cc.value().trim(),
                cc_dwl: cc.isDwl(),
                bcc: bcc.value().trim(),
                bcc_dwl: bcc.isDwl(),
                subject: subject.value().trim(),
                subject_dwl: subject.isDwl(),
                body: message.value(),
                body_dwl: message.isDwl()
            })
        };
    }

    /**
     * The Queue select + Topic input of the Message Queue trigger and the Queue Message step. The queue's
     * first option ('' — `emptyKey`) is "any queue" / "where Oro routes the topic"; the others are
     * the application's queues. The topic suggests every topic Oro knows (a datalist — any other
     * name is fine too: outside systems need no registration). A stored value the catalog does not
     * list stays selectable.
     */
    private mqFields(initial: Record<string, any>, emptyKey: string): {$queue: any; $topic: any; $topicInput: any; queue: () => string; topic: () => string; ready: Promise<any>} {
        const storedQueue = String(initial.queue || '');
        const $queue = $('<select/>', {'class': 'form-control no-uniform', 'data-role': 'mq-queue'})
            .append($('<option/>', {value: '', text: __(`aaxis.ontology.flow_editor.${emptyKey}`)}));
        this.datalistSeq += 1;
        const listId = `aaxis-flow-mq-topics-${this.datalistSeq}`;
        const $topics = $('<datalist/>', {id: listId});
        const $topicInput = $('<input/>', {
            type: 'text', 'class': 'form-control', maxlength: 255, autocomplete: 'off', spellcheck: false,
            list: listId, 'data-role': 'mq-topic', placeholder: __('aaxis.ontology.flow_editor.mq_topic_placeholder'),
            value: String(initial.topic || '')
        });
        const addQueue = (name: string, text: string): void => {
            if (!$queue.find('option').filter((_i: number, o: HTMLOptionElement) => o.value === name).length) {
                $queue.append($('<option/>', {value: name, text}));
            }
        };
        if (storedQueue !== '') {
            addQueue(storedQueue, storedQueue);
            $queue.val(storedQueue);
        }
        const ready = this.mqCatalog()
            .then(catalog => {
                catalog.queues.forEach(q => {
                    // A stored queue added before the catalog came keeps its option: name it properly.
                    $queue.find('option').filter((_i: number, o: HTMLOptionElement) => o.value === q.name).remove();
                    addQueue(q.name, q.name === q.transport ? q.name : `${q.name} (${q.transport})`);
                });
                catalog.topics.forEach(t => $topics.append($('<option/>', {value: t.name, text: t.description || t.queues.join(', ')})));
            })
            .catch(() => messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error')))
            .then(() => {
                if (storedQueue !== '') {
                    addQueue(storedQueue, storedQueue);
                }
                $queue.val(storedQueue);
            });

        return {
            $queue,
            $topic: $('<div/>', {'class': 'aaxis-flow-editor__mq-topic'}).append($topicInput, $topics),
            $topicInput,
            queue: () => String($queue.val() || ''),
            topic: () => String($topicInput.val() || '').trim(),
            ready
        };
    }

    /**
     * The Variable of an Entity Change / Message Queue trigger: the context key its event lands in —
     * `payload` by default, a DWL identifier (the flow's steps read it by name) that is not a
     * reserved key.
     */
    private triggerVariableInput(initial: Record<string, any>): {$input: any; value: () => string; problem: () => string} {
        const $input = $('<input/>', {
            type: 'text', 'class': 'form-control', maxlength: 64, spellcheck: false,
            'data-role': 'trigger-variable', placeholder: 'payload', value: String(initial.destination || 'payload')
        });
        const value = (): string => String($input.val() || '').trim() || 'payload';
        const reserved = new Set(['flowuuid', 'choiceresults']);

        return {
            $input,
            value,
            problem: () => {
                const name = value();
                if (!/^[A-Za-z_]\w*$/.test(name)) {
                    return __('aaxis.ontology.flow_editor.trigger_variable_invalid');
                }
                return reserved.has(name.toLowerCase()) ? __('aaxis.ontology.flow_editor.trigger_variable_reserved', {name}) : '';
            }
        };
    }

    /**
     * Event — Name plus the Value (hardcoded text, or a DWL expression via its toggle): the
     * resolved value is queued as a log-message FLOW EVENT (aaxis_ontology_flow_events) and the
     * flow simply continues.
     */
    private eventSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput)
        ));

        const value = createDwlField({
            label: __('aaxis.ontology.flow_editor.event_value_label'),
            value: String(initial.value || ''),
            dwl: initial.value_dwl === true, // toggleable: hardcoded text, or a DWL expression
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(value.$el);
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.event_hint')
        }));
        panel.classList.add('is-wide');

        return {
            ...ruled([['value', () => (value.value().trim() === '' ? __('aaxis.ontology.flow_editor.event_value_required') : '')]]),
            fields: {value: value.$textarea},
            // `log_event` is dropped: an Event step has no switch (older configs may carry one).
            merge: ({log_event: _ignored, ...config}) => ({...config, value: value.value(), value_dwl: value.isDwl()})
        };
    }

    /**
     * Power Automate Webhook notification — Name | Message variable on the first row, the Power Automate
     * webhook URL (plain text, NOT DWL) below: the step sends the named context variable's value
     * as a Teams Adaptive Card message (stringified when not a string). Only well-formed
     * https:// URLs are accepted (any domain).
     */
    private powerAutomateWebhookSection($top: any, $body: any, initial: Record<string, any>, $nameInput: any): SettingsSection {
        // The context variable whose value becomes the message (stringified when not a string).
        const $message = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 128, placeholder: 'payload'});
        $message.val(String(initial.message || ''));
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.4),
            this.settingsCol('power_automate_message_label', $message)
        ));

        const $webhook = $('<textarea/>', {
            'class': 'form-control aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact',
            rows: 3, spellcheck: false,
            placeholder: 'https://…powerplatform.com/…/invoke?…'
        });
        $webhook.val(String(initial.webhook || ''));
        $body.append(
            this.settingsLabel('power_automate_webhook_label'),
            $webhook
        );
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.power_automate_hint')
        }));

        const httpsOk = (value: string): boolean => {
            try {
                return new URL(value).protocol === 'https:';
            } catch {
                return false;
            }
        };

        return {
            ...ruled([
                ['message', () => (String($message.val() || '').trim() === '' ? __('aaxis.ontology.flow_editor.power_automate_message_required') : '')],
                ['webhook', () => {
                    const webhook = String($webhook.val() || '').trim();
                    if (webhook === '') {
                        return __('aaxis.ontology.flow_editor.power_automate_webhook_required');
                    }
                    return httpsOk(webhook) ? '' : __('aaxis.ontology.flow_editor.power_automate_webhook_invalid');
                }]
            ]),
            fields: {message: $message, webhook: $webhook},
            merge: config => ({
                ...config,
                message: String($message.val() || '').trim(),
                webhook: String($webhook.val() || '').trim()
            })
        };
    }

    /**
     * Endpoint trigger: Enabled | Name | Public on the first row, Method | Path on the second,
     * and the optional Response binding (always-DWL) on the third. The path is matched under
     * /api/aaxis/ontology/flow/…; each {param} placeholder becomes a context variable when the
     * endpoint is called (body/headers arrive as `body`/`headers`), the Public switch decides
     * whether the call needs an authenticated API user (default), and the Response expression —
     * evaluated against the FINAL context — binds `{statusCode, body}` onto the HTTP response.
     */
    private endpointSection($top: any, $body: any, initial: Record<string, any>, $nameInput: any): SettingsSection {
        const enabled = this.enabledSwitch(initial);
        // Default is REQUIRE AUTH: public only when explicitly switched on.
        const pub = this.plainSwitch(initial.public === true, 'endpoint_public_label');
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            enabled.$col,
            this.settingsCol('step_name_label', $nameInput, 2),
            this.settingsCol('endpoint_public_label', pub.$switch, 0.4)
        ));

        const $method = $('<select/>', {'class': 'form-control'});
        ['GET', 'POST', 'PUT', 'QUERY', 'PATCH', 'DELETE'].forEach(m => {
            $method.append($('<option/>', {value: m, text: m, selected: String(initial.method || 'GET') === m}));
        });
        const $path = $('<input/>', {
            type: 'text', 'class': 'form-control', maxlength: 256,
            placeholder: __('aaxis.ontology.flow_editor.endpoint_path_placeholder')
        });
        $path.val(String(initial.path || ''));
        $body.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('endpoint_method_label', $method, 0.6),
            this.settingsCol('endpoint_path_label', $path, 2.4)
        ));

        const response = createDwlField({
            label: __('aaxis.ontology.flow_editor.endpoint_response_label'),
            value: String(initial.response || ''),
            dwl: true,
            fixed: true, // the response binding IS DWL — no pure-text mode
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(response.$el);
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.endpoint_hint')
        }));

        const RESERVED = new Set(['body', 'headers', 'queryparams', 'oauthapplication', 'flowuuid', 'flow-uuid', 'choiceresults', 'payload']);
        const pathError = (): string => {
            const path = trimChar(String($path.val() || '').trim(), '/');
            if (path === '') {
                return __('aaxis.ontology.flow_editor.endpoint_path_required');
            }
            for (const segment of path.split('/')) {
                const param = /^\{([a-zA-Z_]\w*)\}$/.exec(segment);
                if (param) {
                    if (RESERVED.has(param[1].toLowerCase())) {
                        return __('aaxis.ontology.flow_editor.endpoint_path_reserved', {name: param[1]});
                    }
                    continue;
                }
                if (!/^[A-Za-z0-9_.-]+$/.test(segment)) {
                    return __('aaxis.ontology.flow_editor.endpoint_path_invalid');
                }
            }
            return '';
        };

        return {
            ...ruled([['path', pathError]]),
            fields: {path: $path, response: response.$textarea},
            merge: config => enabled.merge({
                ...config,
                method: String($method.val()),
                path: String($path.val() || '').trim(),
                public: pub.isOn(),
                response: response.value().trim()
            })
        };
    }

    private scheduleSection($top: any, $body: any, initial: Record<string, any>, $nameInput: any): SettingsSection {
        const enabled = this.enabledSwitch(initial);
        const initialMode = initial.mode === 'interval' || (initial.mode === undefined && !initial.expression)
            ? 'interval' : 'cron';
        const $mode = $('<select/>', {'class': 'form-control'});
        $mode.append($('<option/>', {value: 'interval', text: __('aaxis.ontology.flow_editor.schedule_mode_interval'), selected: initialMode === 'interval'}));
        $mode.append($('<option/>', {value: 'cron', text: __('aaxis.ontology.flow_editor.schedule_mode_cron'), selected: initialMode === 'cron'}));
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            enabled.$col,
            this.settingsCol('step_name_label', $nameInput, 1.4),
            this.settingsCol('schedule_mode_label', $mode)
        ));

        // Interval: every <value> <unit>.
        const $value = $('<input/>', {type: 'number', 'class': 'form-control', min: 1, step: 1});
        $value.val(initialMode === 'interval' && initial.value ? String(initial.value) : '1');
        const $unit = $('<select/>', {'class': 'form-control'});
        ['minute', 'hour', 'day', 'week', 'month', 'year'].forEach(unit => {
            $unit.append($('<option/>', {
                value: unit, text: __(`aaxis.ontology.flow_editor.schedule_unit_${unit}`),
                selected: initialMode === 'interval' && initial.unit === unit
            }));
        });
        const $intervalRow = $('<div/>', {'class': 'aaxis-flow-editor__settings-row'})
            .append(this.settingsCol('schedule_value_label', $value), this.settingsCol('schedule_unit_label', $unit));

        // Cron: the expression + live validity tint + per-field symbol guidance.
        const $cron = $('<input/>', {
            type: 'text', 'class': 'form-control aaxis-flow-editor__cron-input', maxlength: 128,
            placeholder: __('aaxis.ontology.flow_editor.cron_expression_placeholder')
        });
        $cron.val(initialMode === 'cron' ? String(initial.expression || '') : '');
        const $hint = $('<div/>', {'class': 'aaxis-flow-editor__cron-hint'});
        const $cronBlock = $('<div/>').append(this.settingsLabel('cron_expression_label'), $cron, $hint);
        $body.append($intervalRow, $cronBlock);

        const FIELD_EXAMPLES = ['*  */15  0,30  10-20', '*  */2  8-18  0,12', '*  1  1,15  */2', '*  1-12  JAN,JUL  */3', '*  0-6  MON-FRI  SUN'];
        const syncCron = (): void => {
            const text = String($cron.val() || '');
            $cron.toggleClass('aaxis-flow-editor__cron-input--invalid', !isValidCron(text));
            if (text.trim().startsWith('@')) {
                $hint.text(__('aaxis.ontology.flow_editor.schedule_cron_macros'));
                return;
            }
            // Which of the 5 fields is being edited: whitespace groups fully before the caret.
            const caret = ($cron[0] as HTMLInputElement).selectionStart ?? text.length;
            const before = text.slice(0, caret);
            const tokens = before.trim() === '' ? [] : before.trim().split(/\s+/);
            const idx = Math.min(4, /\s$/.test(before) || tokens.length === 0 ? tokens.length : tokens.length - 1);
            const field = __(`aaxis.ontology.flow_editor.schedule_cron_field_${idx}`);
            $hint.text(`${field} — ${FIELD_EXAMPLES[idx]}`);
        };
        $cron.on('input keyup click focus', syncCron);
        syncCron();

        const syncMode = (): void => {
            const mode = String($mode.val());
            $intervalRow.toggle(mode === 'interval');
            $cronBlock.toggle(mode === 'cron');
        };
        $mode.on('change', syncMode);
        syncMode();

        const interval = (): boolean => String($mode.val()) === 'interval';
        return {
            ...ruled([
                ['value', () => {
                    const value = Number($value.val());
                    return !interval() || (Number.isInteger(value) && value >= 1) ? '' : __('aaxis.ontology.flow_editor.schedule_value_invalid');
                }],
                ['expression', () => (interval() || isValidCron(String($cron.val() || ''))
                    ? ''
                    : __('aaxis.ontology.flow_editor.cron_expression_invalid'))]
            ]),
            fields: {value: $value, expression: $cron},
            merge: config => enabled.merge(String($mode.val()) === 'interval'
                ? {...config, mode: 'interval', value: Number($value.val()), unit: String($unit.val())}
                : {...config, mode: 'cron', expression: String($cron.val() || '').trim()})
        };
    }

    /** One labeled control wrapped as a flex column for the settings rows. */
    private settingsCol(labelKey: string, $control: any, grow = 1): any {
        return $('<div/>', {'class': 'aaxis-flow-editor__settings-col', css: {flex: String(grow)}})
            .append(this.settingsLabel(labelKey), $control);
    }

    /**
     * A connector picker limited to `types`: a type-to-filter combobox (part of the name narrows
     * the list, Enter takes the first match) ending with "Add new connector…" when the user may
     * create one, plus a refresh button. The connector catalog is a page-load snapshot
     * ({@see connectorCatalog}), so a connector created or renamed in another tab only shows up
     * after the button DROPS the cache and re-fetches it — which also refreshes every panel opened
     * afterwards. "Add new connector…" opens the create page in a new tab and refreshes on coming
     * back, selecting the new connector when exactly one appeared. The current selection survives
     * a refresh while that connector still exists; a failed refresh keeps the options already
     * shown (and flashes the usual catalog error). `ready` settles once the first fill is done,
     * success or not. `$select` (hidden) holds the value.
     */
    private connectorPicker(types: string[], initialId: string): {$select: any; $el: any; ready: Promise<any>} {
        // The VALUE lives in a hidden <select> (what the sections read, validate and store — their
        // configs are unchanged); in front of it a type-to-filter combobox lists the connectors
        // and ends with "Add new connector…" when the user may create one.
        const $select = $('<select/>', {'class': 'form-control', 'data-role': 'connector-select', hidden: true, disabled: true});
        $select.append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.loading')}));
        const $filter = $('<input/>', {
            type: 'text', 'class': 'form-control', 'data-role': 'connector-filter', autocomplete: 'off', spellcheck: false,
            placeholder: __('aaxis.ontology.flow_editor.loading'), disabled: true,
            'aria-label': __('aaxis.ontology.flow_editor.connector_label')
        });
        const $list = $('<div/>', {'class': 'aaxis-flow-editor__combo-list', 'data-role': 'connector-list', hidden: true});
        const refreshLabel = __('aaxis.ontology.flow_editor.connector_refresh');
        const $refresh = $('<button/>', {
            type: 'button',
            'class': 'aaxis-flow-editor__connector-refresh',
            'data-role': 'connector-refresh',
            title: refreshLabel,
            'aria-label': refreshLabel,
            disabled: true
        }).append($('<i/>', {'class': 'fa fa-refresh', 'aria-hidden': 'true'}));
        let loaded = false;

        const choices = (): {value: string; label: string}[] => $select.find('option').toArray()
            .filter((o: HTMLOptionElement) => o.value !== '')
            .map((o: HTMLOptionElement) => ({value: o.value, label: o.text}));
        const selectedLabel = (): string => choices().find(c => c.value === String($select.val() || ''))?.label || '';
        const pick = (value: string): void => {
            $select.val(value).trigger('change');
            $list.prop('hidden', true);
        };
        const renderList = (): void => {
            const typed = String($filter.val() || '');
            // The text showing the current pick is not a filter: then the whole list opens.
            const query = typed === selectedLabel() ? '' : typed.trim().toLowerCase();
            const current = String($select.val() || '');
            const shown = choices().filter(c => query === '' || c.label.toLowerCase().includes(query));
            $list.empty();
            if (!shown.length) {
                $list.append($('<div/>', {'class': 'aaxis-flow-editor__combo-empty', text: __('aaxis.ontology.flow_editor.combo_no_match')}));
            }
            shown.forEach(c => $list.append($('<button/>', {
                type: 'button', 'class': 'aaxis-flow-editor__combo-option' + (c.value === current ? ' is-selected' : ''),
                'data-value': c.value, text: c.label
            }).on('pointerdown', (e: any) => {
                // pointerdown, not click: the input's blur hides the list before a click lands.
                e.preventDefault();
                pick(c.value);
            })));
            if (this.connectorCreateUrl) {
                $list.append($('<button/>', {
                    type: 'button', 'class': 'aaxis-flow-editor__combo-option aaxis-flow-editor__combo-option--add',
                    'data-role': 'connector-add'
                }).append(
                    $('<i/>', {'class': 'fa fa-plus', 'aria-hidden': 'true'}),
                    $('<span/>', {text: __('aaxis.ontology.flow_editor.connector_add')})
                ).on('pointerdown', (e: any) => {
                    e.preventDefault();
                    $list.prop('hidden', true);
                    addNew();
                }));
            }
        };

        const fill = (current: string, adoptNewFrom: Set<string> | null = null): Promise<any> => this.connectorCatalog()
            .then((data: {records?: {id: number; name: string; type: string; systemName?: string}[]}) => {
                $select.empty().append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.choose_placeholder')}));
                const records = (data.records || []).filter(c => types.includes(c.type));
                records.forEach(c => {
                    $select.append($('<option/>', {
                        value: String(c.id),
                        text: `${c.name} (${c.type}${c.systemName ? ' · ' + c.systemName : ''})`,
                        selected: String(c.id) === current
                    }));
                });
                // Back from "Add new connector…": exactly one connector that was not there before
                // is the one just created — take it.
                const fresh = adoptNewFrom ? records.filter(c => !adoptNewFrom.has(String(c.id))) : [];
                if (fresh.length === 1) {
                    $select.val(String(fresh[0].id)).trigger('change');
                }
                loaded = true;
            })
            .catch(() => messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error')))
            .finally(() => {
                $select.prop('disabled', !loaded);
                $filter.prop('disabled', !loaded)
                    .attr('placeholder', __(loaded ? 'aaxis.ontology.flow_editor.connector_filter_placeholder' : 'aaxis.ontology.flow_editor.loading'))
                    .val(selectedLabel());
                $refresh.prop('disabled', false).find('i').removeClass('fa-spin');
            });

        const refresh = (adoptNew: boolean): void => {
            // Before the first successful load the select holds only "Loading…" — keep the
            // step's stored connector as the one to reselect.
            const current = loaded ? String($select.val() || '') : initialId;
            const known = adoptNew ? new Set(choices().map(c => c.value)) : null;
            this.catalogConnectors = null;
            $select.prop('disabled', true);
            $filter.prop('disabled', true);
            $refresh.prop('disabled', true).find('i').addClass('fa-spin');
            fill(current, known);
        };
        // "Add new connector…": the create page opens in a new browser tab; coming back to this
        // one re-fetches the list (and picks the new connector when it is the only new one).
        const addNew = (): void => {
            window.open(String(this.connectorCreateUrl), '_blank');
            $(window).off('focus.aaxisFlowConnectorAdd').one('focus.aaxisFlowConnectorAdd', () => {
                if (document.body.contains($filter.get(0))) {
                    refresh(true);
                }
            });
        };

        $refresh.on('click', () => refresh(false));
        $select.on('change', () => $filter.val(selectedLabel()));
        $filter.on('focus input', () => {
            if ($filter.is(':focus')) {
                renderList();
                $list.prop('hidden', false);
            }
        });
        $filter.on('keydown', (e: any) => {
            if (e.key === 'Enter') {
                // The first option matching what was typed.
                e.preventDefault();
                const first = $list.find('[data-value]').first();
                if (first.length) {
                    pick(String(first.data('value')));
                }
                $filter.trigger('blur');
            }
        });
        $filter.on('blur', () => {
            window.setTimeout(() => {
                $list.prop('hidden', true);
                $filter.val(selectedLabel());
            }, 120);
        });

        return {
            $select,
            $el: $('<div/>', {'class': 'aaxis-flow-editor__connector-picker'}).append(
                $('<div/>', {'class': 'aaxis-flow-editor__combo aaxis-flow-editor__connector-combo'}).append($filter, $list),
                $select,
                $refresh
            ),
            ready: fill(initialId)
        };
    }

    /**
     * Entity Read / Write's System | Entity row. Each NAME is picked from the known ones (a
     * type-to-filter dropdown — the entities follow the chosen system) or, its DWL switch on, a
     * single-line expression yielding the name at run time, like the HTTP Request path (config
     * `system_dwl` / `entity_dwl`, stored only while on). `attributes()` = the picked entity's
     * readable attributes — null while either name is an expression (unknown until it runs).
     */
    private entityTargetSection($row: any, initial: Record<string, any>, onChange: () => void): SettingsSection & {ready: Promise<any>; rules: FieldRule[]; fields: Record<string, any>; attributes: () => {name: string}[] | null} {
        let entities: {name: string; systemName?: string; attributes?: {name: string}[]; readerAttributes?: string[]}[] = [];
        let loaded = false;
        const fillEntities = (systemChanged: boolean): void => {
            const names = system.isDwl()
                ? Array.from(new Set(entities.map(e => e.name))).sort((a, b) => a.localeCompare(b))
                : entities.filter(e => e.systemName === system.value()).map(e => e.name);
            entity.setOptions(names);
            // Another system: a picked entity it does not have is no longer a valid pick.
            if (systemChanged && loaded && !entity.isDwl() && entity.value() !== '' && !names.includes(entity.value())) {
                entity.setValue('');
            }
        };
        const system = this.entityNamePicker('config_system_label', String(initial.system || ''), initial.system_dwl === true, () => {
            fillEntities(true);
            onChange();
        });
        const entity = this.entityNamePicker('config_entity_label', String(initial.entity || ''), initial.entity_dwl === true, onChange);
        $row.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('config_system_label', system.$el),
            this.settingsCol('config_entity_label', entity.$el)
        ));

        const ready = this.entityCatalog()
            .then((data: {systems?: {name: string}[]; entities?: any[]}) => {
                entities = data.entities || [];
                system.setOptions((data.systems || []).map(s => s.name));
                system.setEnabled(true);
                entity.setEnabled(true);
                loaded = true;
                fillEntities(false);
                onChange();
            })
            .catch(() => messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error')));

        const required = (picker: {value: () => string}) => (): string => (picker.value() === ''
            ? __('aaxis.ontology.flow_editor.config_system_entity_required')
            : '');
        const rules: FieldRule[] = [['system', required(system)], ['entity', required(entity)]];
        return {
            ...ruled(rules),
            rules,
            fields: {system: system.$fields, entity: entity.$fields},
            merge: config => {
                const merged: Record<string, any> = {...config, system: system.value(), entity: entity.value()};
                delete merged.system_dwl;
                delete merged.entity_dwl;
                return {
                    ...merged,
                    ...(system.isDwl() ? {system_dwl: true} : {}),
                    ...(entity.isDwl() ? {entity_dwl: true} : {})
                };
            },
            ready,
            attributes: () => {
                if (system.isDwl() || entity.isDwl()) {
                    return null;
                }
                const match = entities.find(e => e.systemName === system.value() && e.name === entity.value());
                if (!match) {
                    return [];
                }
                return match.readerAttributes?.length ? match.readerAttributes.map(name => ({name})) : (match.attributes || []);
            }
        };
    }

    /**
     * One entity-name control: a type-to-filter dropdown of the known names, swapped — by the DWL
     * switch inside its left end (the HTTP Request path's switch) — for a single-line DWL input.
     * Both live in the same box, so the switch stays where it is whichever one shows.
     */
    private entityNamePicker(labelKey: string, initial: string, dwl: boolean, onChange: () => void): {$el: any; $fields: any; value: () => string; isDwl: () => boolean; setOptions: (o: string[]) => void; setValue: (v: string) => void; setEnabled: (on: boolean) => void} {
        const expression = createDwlInput({
            value: dwl ? initial : '',
            dwl,
            label: __(`aaxis.ontology.flow_editor.${labelKey}`),
            placeholder: __('aaxis.ontology.flow_editor.entity_name_dwl_placeholder'),
            maxlength: 1024
        });
        const combo = this.stringCombo('entity_name_placeholder', () => onChange(), {pickShowsAll: true});
        const $pick = combo.$combo.find('input').addClass('aaxis-dwl-input__input');
        combo.$combo.addClass('aaxis-flow-editor__entity-name');
        expression.$el.prepend(combo.$combo);
        if (!dwl) {
            combo.setValue(initial);
        }
        const sync = (): void => {
            expression.$input.toggle(expression.isDwl());
            combo.$combo.toggle(!expression.isDwl());
        };
        expression.$toggle.on('change', () => {
            sync();
            onChange();
        });
        sync();

        return {
            $el: expression.$el,
            $fields: expression.$input.add($pick),
            value: () => (expression.isDwl() ? expression.value().trim() : combo.value()),
            isDwl: expression.isDwl,
            setOptions: combo.setOptions,
            setValue: combo.setValue,
            setEnabled: combo.setEnabled
        };
    }

    /**
     * System + Entity pair (entity options follow the chosen system), fed by ONE
     * aaxis_ontology_entity_list fetch. Both values are required. `inline` renders the two
     * selects side by side on one row instead of stacked. `onChange` fires whenever the selected
     * entity may have changed (initial load included); `attributes()` exposes the currently
     * selected entity's attributes (e.g. for the reader's Order By options).
     */
    private systemEntitySection($body: any, initial: Record<string, any>, inline = false, onChange?: () => void, opts: {internalOnly?: boolean} = {}): SettingsSection & {ready: Promise<any>; rules: FieldRule[]; fields: Record<string, any>; attributes: () => {name: string}[]} {
        const $system = $('<select/>', {'class': 'form-control', disabled: true});
        const $entity = $('<select/>', {'class': 'form-control', disabled: true});
        const loadingOption = (): any => $('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.loading')});
        $system.append(loadingOption());
        $entity.append(loadingOption());
        if (inline) {
            $body.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'})
                .append(this.settingsCol('config_system_label', $system), this.settingsCol('config_entity_label', $entity)));
        } else {
            $body.append(this.settingsLabel('config_system_label'), $system, this.settingsLabel('config_entity_label'), $entity);
        }

        let entities: {name: string; displayName?: string; systemName?: string; attributes?: {name: string}[]; readerAttributes?: string[]}[] = [];
        const fillEntities = (): void => {
            const system = String($system.val() || '');
            const current = String(initial.entity || '');
            $entity.empty().append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.choose_placeholder')}));
            entities.filter(e => e.systemName === system).forEach(e => {
                $entity.append($('<option/>', {value: e.name, text: e.displayName || e.name, selected: e.name === current}));
            });
        };

        const ready = this.entityCatalog()
            .then((data: {systems?: {name: string; external?: boolean}[]; entities?: any[]}) => {
                // `internalOnly` (Entity Change): the systems whose records are Oro entities.
                const systems = (data.systems || []).filter(s => !opts.internalOnly || s.external === false);
                const names = new Set(systems.map(s => s.name));
                entities = (data.entities || []).filter((e: any) => names.has(e.systemName));
                $system.empty().append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.choose_placeholder')}));
                systems.forEach(s => {
                    $system.append($('<option/>', {value: s.name, text: s.name, selected: s.name === String(initial.system || '')}));
                });
                $system.prop('disabled', false);
                $entity.prop('disabled', false);
                fillEntities();
                if (onChange) {
                    onChange();
                }
            })
            .catch(() => messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error')));
        $system.on('change', () => {
            fillEntities();
            if (onChange) {
                onChange();
            }
        });
        if (onChange) {
            $entity.on('change', onChange);
        }

        // Both are required; either one missing reports the same message (and paints its select).
        const required = ($select: any) => (): string => (String($select.val() || '') === ''
            ? __('aaxis.ontology.flow_editor.config_system_entity_required')
            : '');
        const rules: FieldRule[] = [['system', required($system)], ['entity', required($entity)]];
        return {
            ...ruled(rules),
            rules,
            fields: {system: $system, entity: $entity},
            merge: config => ({...config, system: String($system.val()), entity: String($entity.val())}),
            ready,
            attributes: () => {
                const system = String($system.val() || '');
                const entity = String($entity.val() || '');
                const match = entities.find(e => e.systemName === system && e.name === entity);
                if (!match) {
                    return [];
                }
                // What a reader can address: internal entities list their readable Oro fields here
                // (all scalar columns when no attributes are configured); falls back to the
                // configured attributes for older catalog payloads.
                if (match.readerAttributes?.length) {
                    return match.readerAttributes.map(name => ({name: name}));
                }
                return match.attributes || [];
            }
        };
    }

    /**
     * DWL transform: fixed first row (Name | Destination) and a wide code textarea. The script
     * sees every key of the debug context (payload, prior destinations…) as a variable; its
     * result lands under the destination. Syntax is validated server-side on save.
     */
    private dwlSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        const $destination = this.destinationInput(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput),
            this.settingsCol('destination_label', $destination)
        ));

        const code = createDwlField({
            label: __('aaxis.ontology.flow_editor.dwl_code_label'),
            value: String(initial.code || ''),
            dwl: true,
            fixed: true, // the transform's code IS DWL — no pure-text mode, switch hidden
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--resizable'
        });
        $body.append(code.$el);
        // A code editor deserves the wide panel from the start — and grows with its textarea,
        // which resizes both ways.
        panel.classList.add('is-wide');
        this.panelFollowsTextarea(panel, code.$textarea[0]);

        return {
            ...ruled([
                ['code', () => (code.value().trim() === '' ? __('aaxis.ontology.flow_editor.dwl_code_required') : '')],
                ['destination', () => this.destinationError($destination)]
            ]),
            fields: {code: code.$textarea, destination: $destination},
            merge: config => ({
                ...config,
                code: code.value(),
                destination: String($destination.val() || '').trim()
            })
        };
    }

    /**
     * Choice ("if"): first row = Name, body = the success DWL expression. When the expression
     * evaluates truthy against the context the flow continues on the GREEN output; otherwise on
     * the RED one (optional — leaving it unconnected simply ends the flow there).
     */
    private choiceSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput)
        ));

        const expression = createDwlField({
            label: __('aaxis.ontology.flow_editor.choice_expression_label'),
            value: String(initial.expression || ''),
            dwl: true,
            fixed: true, // the condition IS DWL — no pure-text mode, switch hidden
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(expression.$el);
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.choice_hint')
        }));
        panel.classList.add('is-wide');

        return {
            ...ruled([['expression', () => (expression.value().trim() === '' ? __('aaxis.ontology.flow_editor.choice_expression_required') : '')]]),
            fields: {expression: expression.$textarea},
            merge: config => ({...config, expression: expression.value()})
        };
    }

    /**
     * Logger — name plus the (always-DWL) message: the resolved text is written to the PHP
     * application log as one "[Aaxis Flow - <flow name>] <message>" line.
     */
    private loggerSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput)
        ));

        const message = createDwlField({
            label: __('aaxis.ontology.flow_editor.logger_message_label'),
            value: String(initial.message || ''),
            dwl: initial.message_dwl === true, // toggleable: hardcoded text, or a DWL expression
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(message.$el);
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            html: __('aaxis.ontology.flow_editor.logger_hint')
        }));
        panel.classList.add('is-wide');

        return {
            ...ruled([['message', () => (message.value().trim() === '' ? __('aaxis.ontology.flow_editor.logger_message_required') : '')]]),
            fields: {message: message.$textarea},
            merge: config => ({...config, message: message.value(), message_dwl: message.isDwl()})
        };
    }

    /**
     * Entity Read / Entity Write — the typed successors of the generic reader/writer's ENTITY
     * variant: same fields and config keys, no type selector. First fixed row: Name | Destination;
     * then System | Entity; readers add the Load row (All / By id / By attribute + the "All"
     * extras), writers the Content field (context key, or a DWL expression via its toggle).
     */
    private entityIoSection(kind: 'reader' | 'writer', $top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any, reposition: () => void): SettingsSection {
        const $destination = this.destinationInput(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.2),
            this.settingsCol('destination_label', $destination)
        ));

        // The reader's Load row holds up to four selects (mode, order by, direction, limit) —
        // at the default width their values are cut, so the reader takes the medium panel; the
        // writer too, so both show their System | Entity names (and DWL switches) as wide.
        panel.classList.add('is-medium');

        let onEntityChange: () => void = () => undefined;
        // In the FIXED top rows: the middle of the panel scrolls and would clip the name dropdowns.
        const entityPair = this.entityTargetSection($top, initial, () => onEntityChange());

        // Reader: the Load row (mode + its per-mode fields). Same controls as the generic reader.
        // Attribute / Order by are selects over the picked entity's attributes — and free text
        // while the system or entity name is a DWL expression (its attributes are unknown then).
        const $mode = $('<select/>', {'class': 'form-control'});
        const $recordId = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 255, value: String(initial.record_id || '')});
        const $searchAttr = $('<select/>', {'class': 'form-control'});
        const $searchAttrText = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 255, value: String(initial.attribute || ''), 'data-role': 'attribute-text'});
        const $searchValue = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 255, value: String(initial.attr_value || '')});
        const $orderBy = $('<select/>', {'class': 'form-control'});
        const $orderByText = $('<input/>', {type: 'text', 'class': 'form-control', maxlength: 255, value: String(initial.order_by || ''), 'data-role': 'order-by-text'});
        const dynamicNames = (): boolean => entityPair.attributes() === null;
        const attributeValue = (): string => String((dynamicNames() ? $searchAttrText.val() : $searchAttr.val()) || '').trim();
        const orderByValue = (): string => String((dynamicNames() ? $orderByText.val() : $orderBy.val()) || '').trim();
        const $orderDir = $('<select/>', {'class': 'form-control'});
        const $limit = $('<select/>', {'class': 'form-control'});
        let $recordIdCol: any = null;
        let $searchAttrCol: any = null;
        let $searchValueCol: any = null;
        let $orderByCol: any = null;
        let $orderDirCol: any = null;
        let $limitCol: any = null;

        // Writer: the Content to write — a context key, or a DWL expression when its toggle is ON.
        const content = createDwlField({
            label: __('aaxis.ontology.flow_editor.writer_content_label'),
            value: String(initial.content || 'payload'),
            dwl: initial.content_dwl === true,
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });

        const syncModeRow = (): void => {
            const mode = String($mode.val());
            $recordIdCol.toggle(mode === 'by_id');
            $searchAttrCol.toggle(mode === 'by_attribute');
            $searchValueCol.toggle(mode === 'by_attribute');
            $orderByCol.toggle(mode === 'all');
            $orderDirCol.toggle(mode === 'all' && orderByValue() !== '');
            $limitCol.toggle(mode === 'all');
            reposition();
        };

        if (kind === 'reader') {
            [['all', 'reader_mode_all'], ['by_id', 'reader_mode_by_id'], ['by_attribute', 'reader_mode_by_attribute']]
                .forEach(([value, key]) => $mode.append($('<option/>', {
                    value, text: __(`aaxis.ontology.flow_editor.${key}`),
                    selected: String(initial.mode || 'all') === value
                })));
            ['asc', 'desc'].forEach(dir => $orderDir.append($('<option/>', {
                value: dir, text: dir.toUpperCase(), selected: String(initial.order_dir || 'asc') === dir
            })));
            const currentLimit = initial.limit ? String(initial.limit) : '';
            $limit.append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.reader_limit_none'), selected: currentLimit === ''}));
            ['1', '10', '100', '1000'].forEach(value => $limit.append($('<option/>', {value, text: value, selected: value === currentLimit})));

            $recordIdCol = this.settingsCol('reader_record_id_label', $recordId, 1.4);
            $searchAttrCol = this.settingsCol('reader_attribute_label', $searchAttr, 1.3).append($searchAttrText);
            $searchValueCol = this.settingsCol('reader_attr_value_label', $searchValue, 1.4);
            $orderByCol = this.settingsCol('reader_order_by_label', $orderBy, 1.3).append($orderByText);
            $orderDirCol = this.settingsCol('reader_order_dir_label', $orderDir, 0.8);
            $limitCol = this.settingsCol('reader_limit_label', $limit, 0.9);
            $body.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
                this.settingsCol('reader_mode_label', $mode, 0.9),
                $recordIdCol, $searchAttrCol, $searchValueCol, $orderByCol, $orderDirCol, $limitCol
            ));

            // Order By / search-attribute options follow the SELECTED entity; saved values survive
            // the first fill.
            let pendingOrderBy = String(initial.order_by || '');
            let pendingSearchAttr = String(initial.attribute || '');
            // Selects for a picked entity, free text for a computed one.
            const showAttributeInputs = (): void => {
                const dynamic = dynamicNames();
                $searchAttr.toggle(!dynamic);
                $orderBy.toggle(!dynamic);
                $searchAttrText.toggle(dynamic);
                $orderByText.toggle(dynamic);
            };
            onEntityChange = (): void => {
                showAttributeInputs();
                const attributes = entityPair.attributes();
                if (attributes === null) {
                    syncModeRow();
                    return;
                }
                const currentOrder = String($orderBy.val() || '') || pendingOrderBy;
                pendingOrderBy = '';
                $orderBy.empty().append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.reader_order_by_none')}));
                attributes.forEach(attribute => $orderBy.append($('<option/>', {
                    value: attribute.name, text: attribute.name, selected: attribute.name === currentOrder
                })));
                const currentAttr = String($searchAttr.val() || '') || pendingSearchAttr;
                pendingSearchAttr = '';
                $searchAttr.empty().append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.choose_placeholder')}));
                attributes.forEach(attribute => $searchAttr.append($('<option/>', {
                    value: attribute.name, text: attribute.name, selected: attribute.name === currentAttr
                })));
                syncModeRow();
            };
            $mode.on('change', syncModeRow);
            $orderBy.on('change', syncModeRow);
            $orderByText.on('input', syncModeRow);
            showAttributeInputs();
            syncModeRow();
        } else {
            $body.append(content.$el);
        }

        const readerMode = (mode: string): boolean => kind === 'reader' && String($mode.val()) === mode;
        return {
            ...ruled([
                ...entityPair.rules,
                ['record_id', () => (readerMode('by_id') && String($recordId.val() || '').trim() === ''
                    ? __('aaxis.ontology.flow_editor.reader_record_id_required')
                    : '')],
                ['attribute', () => (readerMode('by_attribute') && attributeValue() === ''
                    ? __('aaxis.ontology.flow_editor.reader_attribute_required')
                    : '')],
                ['attr_value', () => (readerMode('by_attribute') && String($searchValue.val() || '').trim() === ''
                    ? __('aaxis.ontology.flow_editor.reader_attr_value_required')
                    : '')],
                ['content', () => (kind === 'writer' && content.value().trim() === ''
                    ? __('aaxis.ontology.flow_editor.writer_content_required')
                    : '')],
                ['destination', () => this.destinationError($destination)]
            ]),
            fields: {
                ...entityPair.fields,
                destination: $destination,
                record_id: $recordId,
                attribute: $searchAttr.add($searchAttrText),
                order_by: $orderBy.add($orderByText),
                attr_value: $searchValue,
                content: content.$textarea
            },
            merge: config => {
                const withPair = entityPair.merge({...config, destination: String($destination.val() || '').trim()});
                if (kind === 'reader') {
                    withPair.mode = String($mode.val());
                    if (withPair.mode === 'by_id') {
                        withPair.record_id = String($recordId.val() || '').trim();
                    } else if (withPair.mode === 'by_attribute') {
                        withPair.attribute = attributeValue();
                        withPair.attr_value = String($searchValue.val() || '').trim();
                    } else {
                        const orderBy = orderByValue();
                        if (orderBy !== '') {
                            withPair.order_by = orderBy;
                            withPair.order_dir = String($orderDir.val());
                        }
                        const limit = String($limit.val() || '');
                        if (limit !== '') {
                            withPair.limit = Number(limit);
                        }
                    }
                } else {
                    withPair.content = content.value().trim();
                    withPair.content_dwl = content.isDwl();
                }
                return withPair;
            },
            ready: entityPair.ready
        };
    }

    /**
     * HTTP Request (type `invoke`): a rest_api connector call, the response stored under the
     * destination. Row 1: Name | Connector (rest_api only) | Destination | Async; row 2: Operation
     * | Path | Body; row 3: the Body content DWL field — always visible, enabled only while the
     * Body selection is not Empty. Async (`async: true`) = fire and forget: the request is queued
     * and the flow moves on without its response, so the Destination is emptied and disabled while
     * the switch is on (and left out of the config).
     */
    private httpRequestSection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any, reposition: () => void): SettingsSection {
        // rest_api connectors only — this step IS an HTTP call.
        const connectors = this.connectorPicker(['rest_api'], String(initial.connector || ''));
        const $connector = connectors.$select;
        const $destination = this.destinationInput(initial);
        const async = this.plainSwitch(initial.async === true, 'http_async_hint');
        // Rows: Name | Connector (50/50) · Operation | Body | Destination | Async (25/25/40/10) ·
        // Path alone (a request path or a DWL expression can be long).
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1),
            this.settingsCol('connector_label', connectors.$el, 1)
        ));

        // While Async is on the Destination is empty and inert; the name it held comes back when
        // the switch goes off again (or the `payload` default, for a step saved as async).
        let keptDestination = String(initial.destination || 'payload');
        const syncDestination = (): void => {
            const isAsync = async.isOn();
            if (isAsync) {
                const typed = String($destination.val() || '').trim();
                if (typed !== '') {
                    keptDestination = typed;
                }
                $destination.val('');
            } else if (String($destination.val() || '').trim() === '') {
                $destination.val(keptDestination);
            }
            $destination.prop('disabled', isAsync)
                .attr('placeholder', isAsync ? __('aaxis.ontology.flow_editor.http_async_destination_placeholder') : '');
        };
        async.$switch.find('input').on('change', syncDestination);
        syncDestination();

        const $operation = $('<select/>', {'class': 'form-control'});
        ['get', 'put', 'post', 'patch', 'delete'].forEach(op => $operation.append($('<option/>', {
            value: op, text: op.toUpperCase(), selected: initial.operation === op
        })));
        const $bodyType = $('<select/>', {'class': 'form-control'});
        ['empty', 'json', 'text', 'xml'].forEach(b => $bodyType.append($('<option/>', {
            value: b, text: __(`aaxis.ontology.flow_editor.body_${b}`), selected: initial.body === b
        })));
        // The path: literal text, or — DWL switch on — a single-line expression over the context
        // (e.g. "orders/" ++ payload.id), evaluated when the step runs.
        const path = createDwlInput({
            value: String(initial.path || ''),
            dwl: initial.path_dwl === true,
            label: __('aaxis.ontology.flow_editor.path_label'),
            maxlength: 1024
        });
        $body.append(
            $('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
                this.settingsCol('operation_label', $operation, 2.5),
                this.settingsCol('body_label', $bodyType, 2.5),
                this.settingsCol('destination_label', $destination, 4),
                this.settingsCol('http_async_label', async.$switch, 1)
            ),
            $('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(this.settingsCol('path_label', path.$el))
        );

        const bodyContent = createDwlField({
            label: __('aaxis.ontology.flow_editor.body_content_label'),
            value: String(initial.body_content || ''),
            dwl: initial.body_dwl === true,
            editorClass: 'aaxis-flow-editor__settings-textarea'
        });
        $body.append(bodyContent.$el);
        panel.classList.add('is-wide');

        // The Body content stays in place whatever the Body selection — it is merely disabled
        // (dimmed, textarea + DWL switch inert) while the request carries no body.
        const syncBodyContent = (): void => {
            const enabled = String($bodyType.val()) !== 'empty';
            bodyContent.$el.toggleClass('aaxis-dwl-field--disabled', !enabled);
            bodyContent.$textarea.prop('disabled', !enabled).trigger('aaxis:dwl-sync'); // (the format wand follows)
            bodyContent.$el.find('input[type="checkbox"]').prop('disabled', !enabled);
            reposition();
        };
        $bodyType.on('change', syncBodyContent);
        syncBodyContent();

        return {
            ...ruled([
                ['connector', () => (String($connector.val() || '') === '' ? __('aaxis.ontology.flow_editor.reader_connector_required') : '')],
                ['path', () => (path.value().trim() === '' ? __('aaxis.ontology.flow_editor.reader_path_required') : '')],
                ['destination', () => (async.isOn() ? '' : this.destinationError($destination))]
            ]),
            fields: {
                connector: this.connectorFilter(connectors.$el),
                path: path.$input,
                destination: $destination,
                body_content: bodyContent.$textarea
            },
            merge: config => {
                const merged: Record<string, any> = {
                    ...config,
                    connector: String($connector.val()),
                    operation: String($operation.val()),
                    path: path.value().trim(),
                    path_dwl: path.isDwl(),
                    body: String($bodyType.val())
                };
                if (async.isOn()) {
                    merged.async = true;
                } else {
                    merged.destination = String($destination.val() || '').trim();
                }
                if (merged.body !== 'empty') {
                    merged.body_content = bodyContent.value();
                    merged.body_dwl = bodyContent.isDwl();
                }
                return merged;
            },
            ready: connectors.ready
        };
    }

    /**
     * SQL Query (type `sql_query`): runs SQL against a DATABASE connector, the result under the
     * destination. Row 1: Name | Connector (database only) | Destination; row 2: the SQL — a DWL
     * field, so it can be a literal statement or an expression building one; `:name` placeholders
     * are bound from row 3's Bindings (a context key or DWL expression: an object = one run, an
     * ARRAY = the query runs once per element).
     */
    private sqlQuerySection($top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        // Database connectors only — this step IS a SQL call.
        const connectors = this.connectorPicker(['database'], String(initial.connector || ''));
        const $connector = connectors.$select;
        const $destination = this.destinationInput(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.2),
            this.settingsCol('connector_label', connectors.$el, 1.4),
            this.settingsCol('destination_label', $destination)
        ));

        const sql = createDwlField({
            label: __('aaxis.ontology.flow_editor.sql_label'),
            value: String(initial.sql || ''),
            dwl: initial.sql_dwl === true,
            editorClass: 'aaxis-flow-editor__settings-textarea'
        });
        $body.append(sql.$el);
        const binding = createDwlField({
            label: __('aaxis.ontology.flow_editor.sql_bindings_label'),
            value: String(initial.binding || ''),
            dwl: initial.binding_dwl === true,
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(binding.$el);
        $body.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            text: __('aaxis.ontology.flow_editor.sql_hint')
        }));
        panel.classList.add('is-wide');

        return {
            ...ruled([
                ['connector', () => (String($connector.val() || '') === '' ? __('aaxis.ontology.flow_editor.reader_connector_required') : '')],
                ['sql', () => (sql.value().trim() === '' ? __('aaxis.ontology.flow_editor.sql_required') : '')],
                ['destination', () => this.destinationError($destination)]
            ]),
            fields: {
                connector: this.connectorFilter(connectors.$el),
                sql: sql.$textarea,
                binding: binding.$textarea,
                destination: $destination
            },
            merge: config => {
                const merged: Record<string, any> = {
                    ...config,
                    connector: String($connector.val()),
                    sql: sql.value().trim(),
                    sql_dwl: sql.isDwl(),
                    destination: String($destination.val() || '').trim()
                };
                if (binding.value().trim() !== '') {
                    merged.binding = binding.value().trim();
                    merged.binding_dwl = binding.isDwl();
                }
                return merged;
            },
            ready: connectors.ready
        };
    }

    /**
     * Call Subflow (type `sub_flow`): just the Name and WHICH subflow to invoke — a searchable
     * combobox (name-ordered; typing filters until an item is picked; the current flow itself is
     * never offered). The config stores the subflow's id, so renames don't break the call. This
     * canvas's INNER FLOWS are offered too (listed first): picking one stores `inner` (its step id)
     * instead of `subflow`.
     */
    private subFlowSection($top: any, initial: Record<string, any>, $nameInput: any, step: PlacedStep): SettingsSection {
        let selectedKey: string = invokeKeyOf(initial);
        let options: Array<{key: string; name: string}> = [];

        const $combo = $('<div/>', {'class': 'aaxis-flow-editor__combo'});
        const $filter = $('<input/>', {
            type: 'text', 'class': 'form-control', autocomplete: 'off', spellcheck: false,
            placeholder: __('aaxis.ontology.flow_editor.subflow_placeholder'), disabled: true
        });
        const $list = $('<div/>', {'class': 'aaxis-flow-editor__combo-list', hidden: true});
        $combo.append($filter, $list);
        // The current pick survives a refresh while it still exists (keys, not names: a renamed
        // subflow stays picked under its new name).
        const load = (): Promise<void> => this.invokeTargets(step).then(targets => {
            options = targets;
            const current = options.find(o => o.key === selectedKey);
            if (!current) {
                selectedKey = '';
            }
            $filter.val(current ? current.name : '');
            $filter.prop('disabled', false);
        });
        const picker = this.invokeTargetPicker($combo, initial, load);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.1),
            this.settingsCol('subflow_label', picker.$el, 1.4)
        ));

        const renderList = (): void => {
            const query = String($filter.val() || '').trim().toLowerCase();
            $list.empty();
            const matches = options.filter(o => query === '' || o.name.toLowerCase().includes(query));
            if (!matches.length) {
                $list.append($('<div/>', {'class': 'aaxis-flow-editor__combo-empty', text: __('aaxis.ontology.flow_editor.subflow_none')}));
            }
            matches.forEach(o => {
                const $option = $('<button/>', {
                    type: 'button',
                    'class': 'aaxis-flow-editor__combo-option' + (o.key === selectedKey ? ' is-selected' : ''),
                    text: o.name
                });
                // pointerdown, not click: the input's blur would hide the list first.
                $option.on('pointerdown', (e: any) => {
                    e.preventDefault();
                    selectedKey = o.key;
                    $filter.val(o.name);
                    $list.prop('hidden', true);
                });
                $list.append($option);
            });
        };

        $filter.on('focus input', () => {
            // Typing again REOPENS the choice: nothing counts as selected until an item is picked.
            if ($filter.is(':focus')) {
                const typed = String($filter.val() || '');
                const current = options.find(o => o.key === selectedKey);
                if (current?.name !== typed) {
                    selectedKey = '';
                }
                renderList();
                $list.prop('hidden', false);
            }
        });
        $filter.on('blur', () => {
            window.setTimeout(() => {
                $list.prop('hidden', true);
                // Restore the picked name (or clear a half-typed non-selection).
                const current = options.find(o => o.key === selectedKey);
                $filter.val(current ? current.name : '');
            }, 120);
        });

        return {
            ...ruled([['subflow', () => this.invokeTargetError(picker.expression, selectedKey !== '')]]),
            fields: {subflow: picker.$fields, inner: picker.$fields},
            merge: config => ({...config, ...this.invokeTargetConfig(picker.expression, selectedKey)}),
            ready: picker.ready
        };
    }

    /**
     * A Call Subflow / Foreach Loop target combobox with its REFRESH button beside it. The flow
     * catalog is a page-load snapshot ({@see flowCatalog}), so a subflow created (or renamed,
     * enabled…) in another tab only shows up after the button DROPS the cache and re-reads it —
     * which also refreshes the name glyphs, "Navigate to subflow", "Called by" and every panel
     * opened afterwards. `load` (re)fills the combo from {@see invokeTargets}, keeping the current
     * pick while it still exists; inner flows are read from the canvas each time. A failed
     * refresh keeps the options already shown (and flashes the catalog error); the button also
     * retries a first load that failed. `ready` settles once the first fill is done, success or not.
     * The field also carries the DWL switch (`expression`): with it on, the dropdown and its refresh
     * button give way to an expression naming the subflow at run time (config `subflow_dwl`).
     */
    private invokeTargetPicker($combo: any, initial: Record<string, any>, load: () => Promise<void>): {$el: any; ready: Promise<void>; expression: DwlInput; $fields: any} {
        // The DWL switch lives INSIDE the field's left end (the HTTP Request path's switch): off =
        // the dropdown, on = a single-line expression yielding the subflow's NAME at run time.
        const computed = computedSubflow(initial);
        const expression = createDwlInput({
            value: computed ? String(initial.subflow || '') : '',
            dwl: computed,
            label: __('aaxis.ontology.flow_editor.subflow_label'),
            placeholder: __('aaxis.ontology.flow_editor.subflow_dwl_placeholder'),
            maxlength: 1024
        });
        const $pick = $combo.find('input').first().addClass('aaxis-dwl-input__input');
        $combo.addClass('aaxis-flow-editor__invoke-combo');
        expression.$el.addClass('aaxis-flow-editor__invoke-target').prepend($combo);
        const label = __('aaxis.ontology.flow_editor.subflow_refresh');
        const $refresh = $('<button/>', {
            type: 'button',
            'class': 'aaxis-flow-editor__picker-refresh',
            'data-role': 'subflow-refresh',
            title: label,
            'aria-label': label,
            disabled: true
        }).append($('<i/>', {'class': 'fa fa-refresh', 'aria-hidden': 'true'}));
        const settle = (): void => {
            $refresh.prop('disabled', false).find('i').removeClass('fa-spin');
        };

        $refresh.on('click', () => {
            $refresh.prop('disabled', true).find('i').addClass('fa-spin');
            this.catalogFlows = null;
            this.flowCatalog()
                .then(() => {
                    // Subflow names in the tiles' glyphs follow the fresh catalog.
                    this.scheduleRedraw();
                    return load();
                }, () => messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error')))
                .catch(() => undefined)
                .finally(settle);
        });

        // The refresh button belongs to the dropdown: it goes with it.
        const sync = (): void => {
            const on = expression.isDwl();
            expression.$input.toggle(on);
            $combo.toggle(!on);
            $refresh.toggle(!on);
        };
        expression.$toggle.on('change', sync);
        sync();

        return {
            $el: $('<div/>', {'class': 'aaxis-flow-editor__invoke-picker'}).append(expression.$el, $refresh),
            ready: load().catch(() => undefined).finally(settle),
            expression,
            $fields: $pick.add(expression.$input)
        };
    }

    /** The Subflow field's problem: an empty expression (DWL on) or nothing picked (off). */
    private invokeTargetError(expression: DwlInput, picked: boolean): string {
        if (expression.isDwl()) {
            return expression.value().trim() === '' ? __('aaxis.ontology.flow_editor.subflow_dwl_required') : '';
        }
        return picked ? '' : __('aaxis.ontology.flow_editor.subflow_required');
    }

    /**
     * What the Subflow field stores: the expression + `subflow_dwl: true` while its switch is on
     * (stored only then, so picked targets keep their old shape), else the picked key's config.
     */
    private invokeTargetConfig(expression: DwlInput, key: string): Record<string, any> {
        return expression.isDwl()
            ? {subflow: expression.value().trim(), subflow_dwl: true}
            : invokeConfig(key);
    }

    /**
     * What a Call Subflow / Foreach Loop can invoke, as picker options: this canvas's INNER FLOWS
     * first (by name — except the one holding the step itself, which would call itself), then
     * every catalog subflow but the flow being edited. Keys: `inner:<step id>` / `flow:<flow id>`
     * ({@see invokeConfig}). A failed catalog load still offers the inner flows — and rejects
     * (the picker stays disabled) when there are none.
     */
    private invokeTargets(step: PlacedStep): Promise<Array<{key: string; name: string}>> {
        const own = this.innerContainerOf(step);
        const inner = this.steps
            .filter(s => this.isInner(s) && s !== own)
            .map(s => ({key: `inner:${s.id}`, name: __('aaxis.ontology.flow_editor.inner_flow_option', {name: s.name})}))
            .sort((a, b) => a.name.localeCompare(b.name));
        return this.flowCatalog()
            .then((data: {records?: Array<{id: number; name: string | null; type: string}>}) => (data.records || [])
                .filter(f => f.type === 'subflow' && f.id !== this.flow?.id)
                .map(f => ({key: `flow:${f.id}`, name: f.name || String(f.id)}))
                .sort((a, b) => a.name.localeCompare(b.name)))
            .catch((error: unknown) => {
                messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.catalog_load_error'));
                if (!inner.length) {
                    throw error;
                }
                return [] as Array<{key: string; name: string}>;
            })
            .then(subflows => [...inner, ...subflows]);
    }

    /**
     * Inner Flow: its Name, plus how it works. The elements (`children`) are managed on the canvas
     * — the popup only carries them through.
     */
    private innerFlowSection($top: any, $nameInput: any, step: PlacedStep): SettingsSection {
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput)
        ));
        $top.append($('<p/>', {
            'class': 'aaxis-flow-editor__settings-hint',
            text: __('aaxis.ontology.flow_editor.inner_flow_hint')
        }));
        return {
            error: () => '',
            merge: config => {
                const branches = innerBranchIds(step.config);
                return {...config, children: innerChildIds(step.config), ...(Object.keys(branches).length ? {branches} : {})};
            }
        };
    }

    /**
     * File Operations (file_read / file_write / file_list / file_delete / file_rename): one
     * file-based connector (file_system/sftp/bucket), a DWL-capable Path, and per-type extras —
     * Read File adds the Content type | Reader options row, Write File the Content field, Rename
     * the New name. Row 1: Name | Connector | Destination; row 2 (read only): Content type |
     * Reader options; then the Path field; last (write/rename only): the extra field.
     */
    private fileOpSection(type: string, $top: any, $body: any, panel: HTMLElement, initial: Record<string, any>, $nameInput: any): SettingsSection {
        // File-based connectors only — these steps talk to a storage.
        const connectors = this.connectorPicker(['file_system', 'sftp', 'bucket'], String(initial.connector || ''));
        const $connector = connectors.$select;
        const $destination = this.destinationInput(initial);
        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('step_name_label', $nameInput, 1.2),
            this.settingsCol('connector_label', connectors.$el, 1.4),
            this.settingsCol('destination_label', $destination)
        ));
        const reader = type === 'file_read' ? this.fileReaderRow($top, initial) : null;

        const path = createDwlField({
            label: __('aaxis.ontology.flow_editor.file_path_label'),
            value: String(initial.path || ''),
            dwl: initial.path_dwl === true,
            editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
        });
        $body.append(path.$el);

        // Row 3: Write File carries the Content to write (context key or DWL, like every writer);
        // Rename the New name (bare name = same folder, with "/" = a full path, i.e. a move).
        let content: ReturnType<typeof createDwlField> | null = null;
        let newName: ReturnType<typeof createDwlField> | null = null;
        if (type === 'file_write') {
            content = createDwlField({
                label: __('aaxis.ontology.flow_editor.writer_content_label'),
                value: String(initial.content || 'payload'),
                dwl: initial.content_dwl === true,
                editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
            });
            $body.append(content.$el);
        } else if (type === 'file_rename') {
            newName = createDwlField({
                label: __('aaxis.ontology.flow_editor.file_new_name_label'),
                value: String(initial.new_name || ''),
                dwl: initial.new_name_dwl === true,
                editorClass: 'aaxis-flow-editor__settings-textarea aaxis-flow-editor__settings-textarea--compact'
            });
            $body.append(newName.$el);
        }
        panel.classList.add('is-wide');

        return {
            ...ruled([
                ['connector', () => (String($connector.val() || '') === '' ? __('aaxis.ontology.flow_editor.reader_connector_required') : '')],
                ['path', () => (path.value().trim() === '' ? __('aaxis.ontology.flow_editor.reader_path_required') : '')],
                ['content', () => (content?.value().trim() === '' ? __('aaxis.ontology.flow_editor.writer_content_required') : '')],
                ['new_name', () => (newName?.value().trim() === '' ? __('aaxis.ontology.flow_editor.file_new_name_required') : '')],
                ['destination', () => this.destinationError($destination)]
            ]),
            fields: {
                connector: this.connectorFilter(connectors.$el),
                path: path.$textarea,
                destination: $destination,
                ...(content ? {content: content.$textarea} : {}),
                ...(newName ? {new_name: newName.$textarea} : {}),
                ...(reader ? reader.fields : {})
            },
            merge: config => {
                const merged: Record<string, any> = {
                    ...config,
                    connector: String($connector.val()),
                    path: path.value().trim(),
                    path_dwl: path.isDwl(),
                    destination: String($destination.val() || '').trim()
                };
                if (content) {
                    merged.content = content.value().trim();
                    merged.content_dwl = content.isDwl();
                }
                if (newName) {
                    merged.new_name = newName.value().trim();
                    merged.new_name_dwl = newName.isDwl();
                }
                return reader ? reader.merge(merged) : merged;
            },
            ready: connectors.ready
        };
    }

    /**
     * Read File's second row: Content type (None = the raw text, as before) | Reader options (an
     * always-DWL object such as `{header: false}`). With a type the server parses the file like
     * `read(content, type, options)` before storing it; the options are disabled while the type is
     * None, and neither key is stored then. A type the list does not offer (an imported flow's
     * `text/csv`, say) is kept as an extra option rather than silently dropped.
     */
    private fileReaderRow($top: any, initial: Record<string, any>): {merge: (c: Record<string, any>) => Record<string, any>; fields: Record<string, any>} {
        const initialType = String(initial.content_type || '');
        const $type = $('<select/>', {
            'class': 'form-control no-uniform', 'data-role': 'file-content-type',
            title: __('aaxis.ontology.flow_editor.file_content_type_title')
        });
        $type.append($('<option/>', {value: '', text: __('aaxis.ontology.flow_editor.file_content_type_none')}));
        const types = FILE_READ_CONTENT_TYPES.includes(initialType) || initialType === ''
            ? FILE_READ_CONTENT_TYPES
            : [...FILE_READ_CONTENT_TYPES, initialType];
        types.forEach(contentType => $type.append($('<option/>', {value: contentType, text: contentType})));
        $type.val(initialType);

        const options = createDwlInput({
            value: String(initial.reader_options || ''),
            dwl: true,
            fixed: true,
            label: __('aaxis.ontology.flow_editor.file_reader_options_label'),
            placeholder: '{header: false}'
        });
        options.$input.attr({'data-role': 'file-reader-options', title: __('aaxis.ontology.flow_editor.file_reader_options_title')});
        const sync = (): void => {
            options.$input.prop('disabled', String($type.val() || '') === '');
        };
        $type.on('change', sync);
        sync();

        $top.append($('<div/>', {'class': 'aaxis-flow-editor__settings-row'}).append(
            this.settingsCol('file_content_type_label', $type, 1),
            this.settingsCol('file_reader_options_label', options.$el, 2)
        ));

        return {
            fields: {content_type: $type, reader_options: options.$input},
            merge: config => {
                const rest = {...config};
                delete rest.content_type;
                delete rest.reader_options;
                const contentType = String($type.val() || '');
                if (contentType === '') {
                    return rest;
                }
                const readerOptions = options.value().trim();
                return {...rest, content_type: contentType, ...(readerOptions === '' ? {} : {reader_options: readerOptions})};
            }
        };
    }

    /** The visible part of a connector picker (its filter input) — where a connector problem shows. */
    private connectorFilter($picker: any): any {
        return $picker.find('[data-role="connector-filter"]');
    }

    /**
     * Validates a destination input: required, and "flowUuid" is reserved (every execution seeds
     * its uuid into the context under that key; "choiceResults" too — choice steps record their
     * branch verdicts there; the legacy "flow-uuid" spelling stays rejected too). Returns '' when
     * valid.
     */
    private destinationError($destination: any): string {
        const value = String($destination.val() || '').trim();
        if (value === '') {
            return __('aaxis.ontology.flow_editor.destination_required');
        }
        if (['flowuuid', 'flow-uuid', 'choiceresults'].includes(value.toLowerCase())) {
            return __('aaxis.ontology.flow_editor.destination_reserved');
        }
        return '';
    }

    /** Places the settings panel next to the tile (right side preferred), clamped to the viewport. */
    /**
     * Lets the settings popup be dragged by its title bar. Once the user has moved it the panel is
     * PINNED — {@see positionSettings} stops re-anchoring it to the tile, so a late reposition (e.g.
     * when a section's catalog finishes loading and the panel grows) can't yank it back.
     */
    private makeSettingsDraggable($panel: any, $title: any): void {
        let from: {x: number; y: number} | null = null;

        const onMove = (event: any): void => {
            if (from === null) {
                return;
            }
            const width = $panel.outerWidth();
            // Always keep a grabbable strip of the panel (and its title) on screen.
            const left = Math.min(Math.max(event.clientX - from.x, 40 - width), window.innerWidth - 40);
            const top = Math.min(Math.max(event.clientY - from.y, 0), window.innerHeight - 32);
            $panel.css({left: `${left}px`, top: `${top}px`});
        };

        $title.on('mousedown', (event: any) => {
            event.preventDefault();
            const rect = $panel[0].getBoundingClientRect();
            from = {x: event.clientX - rect.left, y: event.clientY - rect.top};
            $panel[0].dataset.userMoved = '1';
            $(document).on('mousemove.aaxisFlowSettingsDrag', onMove);
            $(document).on('mouseup.aaxisFlowSettingsDrag', () => {
                from = null;
                $(document).off('.aaxisFlowSettingsDrag');
            });
        });
    }

    /**
     * Lets a textarea resized SIDEWAYS carry its settings popup along (a taller one already does:
     * the panel's height follows its content). Dragging the handle wider widens the panel by
     * what the textarea outgrew; narrower shrinks it back, down to the width it opened with (the
     * textarea's min-width — the handle cannot win against code resetting its size mid-drag), and
     * never past the window: the panel moves left when its right edge would leave the screen.
     */
    private panelFollowsTextarea(panel: HTMLElement, textarea: HTMLTextAreaElement): void {
        if (typeof ResizeObserver === 'undefined') {
            return;
        }
        let base: number | null = null;
        new ResizeObserver(() => {
            const host = textarea.parentElement;
            if (!panel.isConnected || !host) {
                return;
            }
            if (base === null) {
                base = panel.offsetWidth;
                // The browser's resize handle stops at min-width: never narrower than it opened.
                textarea.style.minWidth = `${host.clientWidth}px`;
            }
            // The panel width this textarea asks for: its own, plus what the panel adds around
            // the room it gives the textarea (paddings, borders, a scrollbar).
            const wanted = textarea.offsetWidth + panel.offsetWidth - host.clientWidth;
            const width = Math.round(Math.min(window.innerWidth - 16, Math.max(base, wanted)));
            if (width === panel.offsetWidth) {
                return;
            }
            panel.style.width = `${width}px`;
            const left = panel.getBoundingClientRect().left;
            if (left + width > window.innerWidth - 8) {
                panel.style.left = `${Math.max(8, window.innerWidth - 8 - width)}px`;
            }
        }).observe(textarea);
    }

    private positionSettings(panel: HTMLElement, tile: HTMLElement): void {
        // The user placed it deliberately — leave it where they put it.
        if (panel.dataset.userMoved === '1') {
            return;
        }
        const rect = tile.getBoundingClientRect();
        const panelW = panel.offsetWidth;
        const panelH = panel.offsetHeight;
        let left = rect.right + 12;
        if (left + panelW > window.innerWidth - 8) {
            left = rect.left - panelW - 12;
        }
        left = Math.max(8, left);
        const top = Math.max(8, Math.min(rect.top, window.innerHeight - panelH - 8));
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
    }

    private removeStep(step: PlacedStep): void {
        if (!this.steps.includes(step)) {
            return; // already gone (an inner flow removed with the selection took its elements)
        }
        if (this.isInner(step)) {
            // An inner flow goes with everything inside it.
            this.innerMembers(step).forEach(child => this.removeStep(child));
        } else {
            this.detachFromInner(step);
        }
        step.el.remove();
        this.steps = this.steps.filter(s => s !== step);
        this.links = this.links.filter(l => l.from !== step.id && l.to !== step.id);
        if (this.startId === step.id) {
            this.startId = null;
        }
        this.selection.delete(step);
        if (this.breakpoints.delete(step.id)) {
            this.persistBreakpoints();
        }
        if (this.isInner(step)) {
            this.markBrokenInnerRefs(); // its callers now point nowhere
        }
        this.redrawLinks();
        this.syncDirty();
    }

    private findTrigger(): PlacedStep | null {
        return this.steps.find(s => this.stepMeta[s.type]?.category === 'trigger') || null;
    }

    /**
     * Marks every step that would NOT execute: reachability is a BFS from the trigger along the
     * directed links, so without a trigger nothing is reachable and every tile grays out.
     * Re-run on every step/link mutation (hooked into addStep + redrawLinks).
     */
    private updateReachability(): void {
        // Execution enters at the trigger — or, in a sub-flow, at the "Start here" element.
        const trigger = this.findTrigger() || (this.startId ? this.stepById(this.startId) : null);
        const reachable = new Set<string>();
        if (trigger) {
            reachable.add(trigger.id);
            const queue = [trigger.id];
            while (queue.length) {
                const id = queue.shift() as string;
                for (const link of this.links) {
                    if (link.from === id && !reachable.has(link.to)) {
                        reachable.add(link.to);
                        queue.push(link.to);
                    }
                }
            }
        }
        // An inner flow runs when a reachable Call Subflow / Foreach Loop invokes it — and its
        // elements may invoke further inner flows.
        for (let grew = trigger !== null; grew;) {
            grew = false;
            for (const step of this.steps) {
                const target = reachable.has(step.id) && (step.type === 'sub_flow' || step.type === 'foreach')
                    ? innerTargetOf(step.config)
                    : null;
                const box = target ? this.stepById(target) : null;
                if (box && this.isInner(box) && !reachable.has(box.id)) {
                    reachable.add(box.id);
                    this.innerMembers(box).forEach(child => reachable.add(child.id));
                    grew = true;
                }
            }
        }
        this.steps.forEach(s => s.el.classList.toggle('is-unreachable', !reachable.has(s.id)));
        // Debug is only offered for flows that contain a REAL trigger (not a sub-flow start).
        this.$el.find('[data-role="run-split"]').prop('hidden', !this.findTrigger());
        if (!this.findTrigger()) {
            this.closeSplitMenu('run');
        }
        this.syncDebugButtons();
        // Organize (the toolbox caret's item) needs something to lay out.
        this.$el.find('[data-role="organize"]').prop('disabled', this.steps.length === 0);
    }

    /** Small confirm dialog (Cancel / <confirmLabel>) used by the trigger/start interplays. */
    private confirmDialog(title: string, question: string, confirmLabel: string, onConfirm: () => void): void {
        const dialog = new Dialog({title, width: '460px'});
        const $content = dialog.open();

        const $body = $('<div/>', {'class': 'aaxis-ontology-confirm'});
        $body.append($('<p/>', {'class': 'aaxis-ontology-confirm__q', text: question}));
        const $actions = $('<div/>', {'class': 'aaxis-ontology-confirm__actions'});
        const $cancel = $('<button/>', {type: 'button', 'class': 'btn', text: __('aaxis.ontology.flow_editor.dialog_cancel')});
        const $confirm = $('<button/>', {type: 'button', 'class': 'btn btn-primary', text: confirmLabel});
        $actions.append($cancel, $confirm);
        $body.append($actions);
        $content.append($body);

        $cancel.on('click', () => dialog.close());
        $confirm.on('click', () => {
            dialog.close();
            onConfirm();
        });
    }

    // --- Pointer drag state machine ---------------------------------------------

    private trackPointer(): void {
        window.addEventListener('pointermove', this.onPointerMove);
        window.addEventListener('pointerup', this.onPointerUp);
        window.addEventListener('pointercancel', this.onPointerCancel);
    }

    private untrackPointer(): void {
        if (!this.panelDrag && !this.ghostDrag && !this.stepDrag && !this.linkDrag && !this.marqueeDrag) {
            window.removeEventListener('pointermove', this.onPointerMove);
            window.removeEventListener('pointerup', this.onPointerUp);
            window.removeEventListener('pointercancel', this.onPointerCancel);
        }
    }

    /** The browser took the pointer away (touch scroll, a system gesture): a toolbox drag adds nothing. */
    private pointerCancel(e: PointerEvent): void {
        if (this.ghostDrag?.pointerId === e.pointerId) {
            this.cancelGhostDrag();
        }
    }

    private pointerMove(e: PointerEvent): void {
        if (this.panelDrag?.pointerId === e.pointerId) {
            this.movePanel(e);
        } else if (this.ghostDrag?.pointerId === e.pointerId) {
            this.moveGhost(e);
        } else if (this.stepDrag?.pointerId === e.pointerId) {
            this.moveStep(e);
        } else if (this.linkDrag?.pointerId === e.pointerId) {
            this.moveLinkDrag(e);
        } else if (this.marqueeDrag?.pointerId === e.pointerId) {
            this.moveMarquee(e);
        }
    }

    private pointerUp(e: PointerEvent): void {
        if (this.panelDrag?.pointerId === e.pointerId) {
            this.panelDrag = null;
            this.saveToolboxState(); // the settled spot becomes the shared workspace preference
        } else if (this.ghostDrag?.pointerId === e.pointerId) {
            this.dropGhost(e);
        } else if (this.stepDrag?.pointerId === e.pointerId) {
            this.endStepDrag(e);
        } else if (this.linkDrag?.pointerId === e.pointerId) {
            this.dropLink(e);
        } else if (this.marqueeDrag?.pointerId === e.pointerId) {
            this.endMarquee();
        }
        this.untrackPointer();
        // Ends of tile/toolbox/link drags are the moments positions and links settle.
        this.syncDirty();
    }

    // --- Toolbox panel dragging ---------------------------------------------------

    private startPanelDrag(e: PointerEvent): void {
        const toolbox = this.$el.find('[data-role="toolbox"]')[0];
        const rect = toolbox.getBoundingClientRect();
        this.panelDrag = {pointerId: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top};
        this.trackPointer();
        e.preventDefault();
    }

    private movePanel(e: PointerEvent): void {
        if (!this.panelDrag) {
            return;
        }
        // The toolbox is positioned within the WRAP (its offset parent) but must stay inside the
        // canvas VIEWPORT — which starts to the wrap's right of the debugger sidebar when that is
        // open, so the two origins differ and both must be respected.
        const toolbox = this.$el.find('[data-role="toolbox"]')[0];
        const viewport = this.canvasViewport();
        const wrapBounds = (viewport.parentElement as HTMLElement).getBoundingClientRect();
        const minLeft = viewport.offsetLeft;
        const minTop = viewport.offsetTop;

        let left = e.clientX - wrapBounds.left - this.panelDrag.dx;
        let top = e.clientY - wrapBounds.top - this.panelDrag.dy;
        left = Math.min(Math.max(minLeft, left), Math.max(minLeft, minLeft + viewport.clientWidth - toolbox.offsetWidth));
        top = Math.min(Math.max(minTop, top), Math.max(minTop, minTop + viewport.clientHeight - toolbox.offsetHeight));

        toolbox.style.left = `${left}px`;
        toolbox.style.top = `${top}px`;
        toolbox.style.right = 'auto';
    }

    // --- Dragging a NEW step out of the toolbox ------------------------------------

    /**
     * Arms a toolbox drag. The tile is NOT created here — only once the pointer has travelled far
     * enough ({@see moveGhost}), so clicking a toolbox item just selects nothing and adds nothing.
     */
    private startGhostDrag(e: PointerEvent, type: string): void {
        if (!this.stepMeta[type]) {
            return;
        }
        this.ghostDrag = {pointerId: e.pointerId, type, el: null, startX: e.clientX, startY: e.clientY};
        this.trackPointer();
        e.preventDefault();
    }

    private positionGhost(e: PointerEvent): void {
        if (!this.ghostDrag?.el) {
            return;
        }
        this.ghostDrag.el.style.left = `${e.clientX - this.tileSize / 2}px`;
        this.ghostDrag.el.style.top = `${e.clientY - this.tileSize / 2}px`;
    }

    private moveGhost(e: PointerEvent): void {
        if (!this.ghostDrag) {
            return;
        }
        // First real movement materialises the preview tile (the name is provisional — the final one
        // is assigned on drop, after a possible trigger swap).
        if (this.ghostDrag.el === null) {
            const travelled = Math.hypot(e.clientX - this.ghostDrag.startX, e.clientY - this.ghostDrag.startY);
            if (travelled < OntologyFlowEditorComponent.DRAG_THRESHOLD) {
                return;
            }
            const el = this.buildTile(this.ghostDrag.type, this.defaultName(this.ghostDrag.type));
            el.classList.add('is-ghost');
            document.body.appendChild(el);
            this.ghostDrag.el = el;
        }
        this.positionGhost(e);
        this.trackGhostLink(e);
    }

    private dropGhost(e: PointerEvent): void {
        if (!this.ghostDrag) {
            return;
        }
        // The line under the RELEASE (normally the one already previewed) — then the preview goes,
        // so the drop below works on the real layout and applies the same move for good.
        this.trackGhostLink(e);
        const {type, el} = this.ghostDrag;
        const line = this.ghostDrag.link ?? null;
        this.clearSplicePreview();
        this.ghostDrag = null;
        // No tile was ever materialised → this was a click, not a drag. Nothing to add.
        if (el === null) {
            return;
        }
        el.remove();

        // Released while still over the toolbox: the item was never dragged OUT, so it must not be
        // added — the toolbox floats above the canvas, which would otherwise count as a valid drop.
        if (this.overToolbox(e)) {
            return;
        }

        const bounds = this.canvas().getBoundingClientRect();
        const inCanvas = e.clientX >= bounds.left && e.clientX <= bounds.right
            && e.clientY >= bounds.top && e.clientY <= bounds.bottom;
        if (!inCanvas) {
            return;
        }

        const x = e.clientX - bounds.left - this.tileSize / 2;
        const y = e.clientY - bounds.top - this.tileSize / 2;

        // Released inside an inner flow's box: the element joins it, placed in the row before /
        // after the elements it was dropped next to (and wired automatically).
        const box = this.innerAt(e.clientX - bounds.left, e.clientY - bounds.top);
        if (box !== null) {
            this.dropIntoInner(type, box, e.clientX - bounds.left, e.clientY - bounds.top);
            return;
        }

        // Only one trigger per flow: dropping a second one asks to replace the existing trigger.
        if (this.stepMeta[type].category === 'trigger') {
            const existingTrigger = this.findTrigger();
            if (existingTrigger !== null) {
                this.confirmDialog(
                    __('aaxis.ontology.flow_editor.replace_trigger_title'),
                    __('aaxis.ontology.flow_editor.replace_trigger_question'),
                    __('aaxis.ontology.flow_editor.replace_trigger_confirm'),
                    () => {
                        // The replacement takes the OLD trigger's place — same spot, same
                        // out-anchor sides, same outgoing links (the drop position was just
                        // the gesture; a disconnected trigger helps nobody).
                        const spot = {x: existingTrigger.x, y: existingTrigger.y};
                        const outSides = existingTrigger.outSides ? [...existingTrigger.outSides] : undefined;
                        const outgoing = this.links
                            .filter(l => l.from === existingTrigger.id)
                            .map(l => ({...l}));
                        this.removeStep(existingTrigger);
                        const added = this.addStep(type, spot.x, spot.y, undefined, undefined, undefined, outSides ? {outSides} : undefined);
                        outgoing.forEach(l => this.links.push({...l, from: added.id}));
                        this.redrawLinks();
                        this.syncDirty();
                    }
                );
                return;
            }
            // A trigger displaces the sub-flow "Start here" marker — ask before overriding it.
            const startStep = this.startId ? this.stepById(this.startId) : null;
            if (startStep !== null) {
                this.confirmDialog(
                    __('aaxis.ontology.flow_editor.start_override_title'),
                    __('aaxis.ontology.flow_editor.start_override_question', {name: startStep.name}),
                    __('aaxis.ontology.flow_editor.start_override_confirm'),
                    () => {
                        this.setStart(null);
                        this.addStep(type, x, y);
                    }
                );
                return;
            }
        }

        this.addStepFromDrop(type, x, y, e.clientX - bounds.left, e.clientY - bounds.top, line);
    }

    /** Abandons a toolbox drag: nothing is added, and what its splice preview moved goes back. */
    private cancelGhostDrag(): void {
        if (!this.ghostDrag) {
            return;
        }
        this.clearSplicePreview();
        this.ghostDrag.el?.remove();
        this.ghostDrag = null;
        this.untrackPointer();
    }

    /** A toolbox drop inside an inner flow's box (triggers and inner flows cannot go there). */
    private dropIntoInner(type: string, box: PlacedStep, px: number, py: number): void {
        if (!this.canJoinInner(type)) {
            messenger.notificationFlashMessage('warning', __('aaxis.ontology.flow_editor.inner_flow_not_allowed'));
            return;
        }
        const target = this.innerDropTarget(box, px, py);
        const added = this.addStep(type, box.x, box.y);
        this.attachToInner(box, added, target);
        if (REQUIRES_CONFIG.has(type)) {
            this.markStepInvalid(added, true);
        }
        this.syncDirty();
    }

    /**
     * A toolbox drop: places the tile — CHAINED when released onto an existing element that still
     * has a free flow-out port (the drop makes it that element's NEXT step: positioned one
     * Align-gap away along that port's flow-out side and wired up immediately) — and marks it
     * broken (red) when its type needs configuration a fresh drop cannot have. `hovered` is the
     * line the drag showed as the splice target ({@see trackGhostLink}).
     */
    private addStepFromDrop(type: string, x: number, y: number, px: number, py: number, hovered: FlowLink | null): void {
        // Triggers accept no incoming line — they never chain.
        const target = this.stepMeta[type].category === 'trigger'
            ? null
            : this.steps.find(s => !this.isInner(s) && px >= s.x && px <= s.x + this.tileSize && py >= s.y && py <= s.y + this.tileSize) || null;
        const freePort = target === null ? -1 : this.firstFreePort(target);
        const line = target === null && this.canSpliceType(type) ? hovered : null;
        let added: PlacedStep;
        if (target !== null && freePort >= 0) {
            added = this.addChainedStep(type, target, freePort);
        } else if (line !== null) {
            added = this.spliceIntoLink(type, line, x, y);
        } else {
            added = this.addStep(type, x, y);
        }

        if (REQUIRES_CONFIG.has(type)) {
            this.markStepInvalid(added, true);
        }
        this.syncDirty();
    }

    /** Types a line can take in the middle: anything with an input and an output (no trigger, no inner flow). */
    private canSpliceType(type: string): boolean {
        return this.stepMeta[type]?.category !== 'trigger' && type !== INNER_FLOW;
    }

    /**
     * A toolbox drop ON a line: the line now runs through the new element — from → new (the
     * line's own port, so a Choice's branch stays its branch) and new → to (its first output; a
     * Choice continues on its green, matched branch).
     *
     * On a line leaving its element to the RIGHT (east) or DOWN (south) the chain stays aligned:
     * the new element takes the next Align spot after `from` and copies the line's anchors, and
     * `to` with everything after it moves the same way by just enough room for one Align-gap
     * ({@see splicePlan}). Any other line — leaving north/west, pointing back, or closing a
     * loop — keeps the plain drop: the element lands where it was released.
     */
    private spliceIntoLink(type: string, link: FlowLink, x: number, y: number): PlacedStep {
        const plan = this.splicePlan(link);
        if (plan) {
            this.moveSteps(plan.moved, plan.dx, plan.dy);
        }
        const added = plan
            ? this.addStep(type, plan.spot.x, plan.spot.y, undefined, undefined, undefined, this.spliceAnchors(type, plan.side, this.inSideOf(plan.to)))
            : this.addStep(type, x, y);
        this.links = this.links.filter(l => l !== link);
        this.links.push({from: link.from, fromPort: link.fromPort, to: added.id}, {from: added.id, fromPort: 0, to: link.to});
        this.redrawLinks();
        return added;
    }

    /**
     * How a splice into `link` keeps an east/south chain aligned, without changing anything: the
     * new element takes the Align spot after `from` along the line's side, and `to` plus every
     * step reachable from it shift along that side by just enough to sit one Align-gap past that
     * spot (`moved` is empty when there is room already). Null — a plain drop — for a line
     * leaving north/west, a `to` not ahead of `from` along the side, or steps after `to` that
     * lead back to `from` (a loop would drag the line's own start along).
     */
    private splicePlan(link: FlowLink): SplicePlan | null {
        const from = this.stepById(link.from);
        const to = this.stepById(link.to);
        const side = from ? this.outSideOf(from, link.fromPort) : null;
        if (!from || !to || (side !== 'east' && side !== 'south')) {
            return null;
        }
        const east = side === 'east';
        if (east ? to.x <= from.x : to.y <= from.y) {
            return null;
        }
        const after = this.stepsFrom(to);
        if (after.has(from)) {
            return null;
        }
        const stepGap = 2 * this.tileSize; // one tile + one tile-wide gap, same as Align
        const spot = this.place(from.x + (east ? stepGap : 0), from.y + (east ? 0 : stepGap));
        const shift = Math.max(0, east ? spot.x + stepGap - to.x : spot.y + stepGap - to.y);
        return {spot, side, to, moved: shift > 0 ? [...after] : [], dx: east ? shift : 0, dy: east ? 0 : shift};
    }

    private moveSteps(steps: PlacedStep[], dx: number, dy: number): void {
        steps.forEach(s => {
            s.x += dx;
            s.y += dy;
            s.el.style.left = `${s.x}px`;
            s.el.style.top = `${s.y}px`;
        });
    }

    /** `start` and every step its lines lead to, on any port (each step once). */
    private stepsFrom(start: PlacedStep): Set<PlacedStep> {
        const seen = new Set<PlacedStep>([start]);
        const queue = [start];
        while (queue.length) {
            const current = queue.shift() as PlacedStep;
            this.links.filter(l => l.from === current.id).forEach(l => {
                const next = this.stepById(l.to);
                if (next && !seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
            });
        }
        return seen;
    }

    /**
     * The anchors of an element spliced into a straight east/south line: the line keeps arriving
     * at the side it arrived at before (`to`'s in-side) and leaves along the same `side`; a
     * Choice's red port takes the first side still free. Only non-default sides are returned
     * (defaults stay implicit, as everywhere), and a collision keeps the defaults.
     */
    private spliceAnchors(type: string, side: AnchorSide, inSide: AnchorSide): {inSide?: AnchorSide; outSides?: AnchorSide[]} | undefined {
        const outs: AnchorSide[] = [side];
        if (portCount(type) > 1) {
            const free = (['south', 'east', 'west', 'north'] as AnchorSide[]).find(s => s !== side && s !== inSide);
            outs.push(free as AnchorSide);
        }
        if (outs.includes(inSide)) {
            return undefined;
        }
        const defaults: AnchorSide[] = ['east', 'south'];
        const changed = outs.some((s, port) => s !== defaults[port]);
        const anchors = {
            ...(inSide !== 'west' ? {inSide} : {}),
            ...(changed ? {outSides: outs} : {})
        };
        return Object.keys(anchors).length ? anchors : undefined;
    }

    /**
     * Follows the line a toolbox drop at this pointer position would splice into (none over a
     * tile or over the toolbox, where a release adds nothing) and PREVIEWS that splice: the line
     * is highlighted and the steps the drop would move are moved now, put back as soon as the
     * pointer leaves the line ({@see showSplicePreview}).
     */
    private trackGhostLink(e: PointerEvent): void {
        const drag = this.ghostDrag;
        if (!drag) {
            return;
        }
        const bounds = this.canvas().getBoundingClientRect();
        const link = drag.el && this.canSpliceType(drag.type) && !this.overToolbox(e)
            ? this.spliceLinkAt(e.clientX - bounds.left, e.clientY - bounds.top)
            : null;
        if (link === drag.link) {
            return;
        }
        this.clearSplicePreview();
        drag.link = link;
        if (link) {
            this.showSplicePreview(link);
        }
    }

    private overToolbox(e: PointerEvent): boolean {
        const toolbox = this.toolbox();
        if (toolbox.hidden) {
            return false;
        }
        const tb = toolbox.getBoundingClientRect();
        return e.clientX >= tb.left && e.clientX <= tb.right && e.clientY >= tb.top && e.clientY <= tb.bottom;
    }

    /**
     * The line under a canvas point, null over a tile — judged on the layout as it was before a
     * showing preview moved anything, which is the layout the drop will see.
     */
    private spliceLinkAt(px: number, py: number): FlowLink | null {
        const preview = this.ghostDrag?.preview;
        const overTile = this.steps.some(s => {
            const {x, y} = preview?.origin.get(s) ?? s;
            const size = this.stepSize(s);
            return px >= x && px <= x + size.w && py >= y && py <= y + size.h;
        });
        return overTile ? null : this.linkAt(px, py, 8, preview?.routes);
    }

    /**
     * Shows what dropping onto `link` will do before the release: the line is highlighted and, on
     * an east/south line ({@see splicePlan}), the steps after it move aside and a dashed outline
     * marks where the new element will land. Nothing is recorded: no dirty state, no undo step.
     */
    private showSplicePreview(link: FlowLink): void {
        const drag = this.ghostDrag;
        if (!drag) {
            return;
        }
        const plan = this.splicePlan(link);
        const preview: SplicePreview = {origin: new Map(), routes: this.linkRoutes, spot: null};
        drag.preview = preview;
        if (plan) {
            plan.moved.forEach(s => preview.origin.set(s, {x: s.x, y: s.y}));
            this.moveSteps(plan.moved, plan.dx, plan.dy);
            const spot = document.createElement('div');
            spot.className = 'aaxis-flow-editor__splice-spot';
            spot.dataset.role = 'splice-spot';
            spot.style.left = `${plan.spot.x}px`;
            spot.style.top = `${plan.spot.y}px`;
            spot.style.width = `${this.tileSize}px`;
            spot.style.height = `${this.tileSize}px`;
            this.wires.after(spot); // under the tiles, like the wires
            preview.spot = spot;
            if (plan.moved.length) {
                this.redrawLinks();
            }
        }
        this.wires.querySelectorAll('[data-role="wire-group"]').forEach(el => {
            const group = el as SVGGElement;
            if (this.wireGroupLink(group) === link) {
                group.classList.add('is-splice-target');
            }
        });
    }

    /** Takes a splice preview back: the moved steps return and the lines are drawn as before. */
    private clearSplicePreview(): void {
        this.wires.querySelectorAll('[data-role="wire-group"].is-splice-target').forEach(el => el.classList.remove('is-splice-target'));
        const drag = this.ghostDrag;
        const preview = drag?.preview;
        if (!drag || !preview) {
            return;
        }
        drag.preview = null;
        preview.spot?.remove();
        if (preview.origin.size) {
            preview.origin.forEach((pos, step) => {
                step.x = pos.x;
                step.y = pos.y;
                step.el.style.left = `${pos.x}px`;
                step.el.style.top = `${pos.y}px`;
            });
            this.redrawLinks();
        }
    }

    /** The first output port of `step` that drives no link yet (-1 = all taken). */
    private firstFreePort(step: PlacedStep): number {
        return [...new Array(portCount(step.type)).keys()]
            .find(p => !this.links.some(l => l.from === step.id && l.fromPort === p)) ?? -1;
    }

    /**
     * Adds a `type` step as `parent`'s next one on `port`: one Align-gap along that port's
     * flow-out side (the next free spot), facing its parent, and linked right away.
     */
    private addChainedStep(type: string, parent: PlacedStep, port: number): PlacedStep {
        const side = this.outSideOf(parent, port);
        const v = SIDE_VECTOR[side];
        const stepGap = 2 * this.tileSize; // one tile + one tile-wide gap, same as Align
        const occupied = new Set(this.steps.map(s => `${s.x},${s.y}`));
        const pos = this.freeSpot(parent.x + v.dx * stepGap, parent.y + v.dy * stepGap, v, occupied);
        // Face the parent: the input lands on the side the line arrives from — unless that side
        // is the fresh tile's own default flow-out (east; choice also south).
        const desiredIn = OPPOSITE_SIDE[side];
        const defaultOuts: AnchorSide[] = type === 'choice' ? ['east', 'south'] : ['east'];
        const anchors = desiredIn !== 'west' && !defaultOuts.includes(desiredIn) ? {inSide: desiredIn} : undefined;
        const added = this.addStep(type, pos.x, pos.y, undefined, undefined, undefined, anchors);
        this.links.push({from: parent.id, fromPort: port, to: added.id});
        this.redrawLinks();
        return added;
    }

    /**
     * The first snapped spot from (x, y) that is not `occupied`, advancing one Align-gap at a time
     * along `direction`. A spot clamped into a canvas wall (west/north at the edge) switches
     * PERMANENTLY to east scanning — flipping back would ping-pong against the wall forever.
     */
    private freeSpot(x: number, y: number, direction: {dx: number; dy: number}, occupied: Set<string>): {x: number; y: number} {
        const stepGap = 2 * this.tileSize;
        let {dx, dy} = direction;
        let pos = this.place(x, y);
        let guard = 0;
        while (occupied.has(`${pos.x},${pos.y}`) && guard++ < 128) {
            const next = this.place(pos.x + dx * stepGap, pos.y + dy * stepGap);
            if (next.x === pos.x && next.y === pos.y) {
                dx = 1;
                dy = 0;
                pos = this.place(pos.x + stepGap, pos.y);
            } else {
                pos = next;
            }
        }
        return pos;
    }

    /** Any unsaved work in ANY open tab (the active one asks the live canvas) — except while
     * leaving through the explicit Discard button, which silences every guard. */
    private anyTabDirty(): boolean {
        if (this.discarding) {
            return false;
        }
        // syncDirty runs during the INITIAL canvas restore too, before the tab bar exists
        // (restore() → addStep() → syncDirty() precedes the tabs assignment in initialize).
        if (!this.tabs) {
            return this.snapshot() !== this.savedState;
        }
        return this.tabs.some((tab, index) => this.tabDirty(tab, index === this.activeTab));
    }

    // --- Creating a flow link (drag from an output port onto another step) ------------

    /** Whether `target` can receive a link right now (source of the drop feedback messages). */
    private linkTargetError(from: PlacedStep, target: PlacedStep): string | null {
        if (target === from) {
            return null; // silent no-op, like dropping on empty canvas
        }
        if (this.stepMeta[target.type].category === 'trigger') {
            return __('aaxis.ontology.flow_editor.link_target_trigger');
        }
        // Inner flows are invoked (Call Subflow / Foreach Loop), never wired; their elements are
        // chained automatically.
        if (this.isInner(target)) {
            return __('aaxis.ontology.flow_editor.link_target_inner_flow');
        }
        if (this.innerContainerOf(target)) {
            return __('aaxis.ontology.flow_editor.link_target_inner_child');
        }
        // The "Start here" arrow counts as the element's one incoming line.
        if (this.links.some(l => l.to === target.id) || this.startId === target.id) {
            return __('aaxis.ontology.flow_editor.link_target_used');
        }
        return '';
    }

    private startLinkDrag(e: PointerEvent, from: PlacedStep, fromPort: number): void {
        if (this.innerContainerOf(from)) {
            return; // an inner flow's elements are chained automatically (their ports are hidden)
        }
        const path = document.createElementNS(SVG_NS, 'path');
        path.dataset.role = 'wire-temp';
        this.brandTempWire(path, from, fromPort);
        this.wires.appendChild(path);
        this.linkDrag = {pointerId: e.pointerId, from, fromPort, path, target: null, editing: null};
        this.moveLinkDrag(e);
        this.trackPointer();
        e.preventDefault();
    }

    /**
     * Grabbing an existing link's arrow head re-routes that link. The link is removed from the model
     * up front so the canvas shows what a release would leave behind, and so the "already has an
     * incoming line" rule doesn't count the very link being edited; {@see dropLink} puts it back
     * unless the drop actually changes something.
     */
    private startRelinkDrag(e: PointerEvent, link: FlowLink): void {
        const from = this.stepById(link.from);
        if (!from) {
            return;
        }
        this.links = this.links.filter(l => l !== link);
        this.redrawLinks();

        const path = document.createElementNS(SVG_NS, 'path');
        path.dataset.role = 'wire-temp';
        this.brandTempWire(path, from, link.fromPort);
        this.wires.appendChild(path);
        this.linkDrag = {
            pointerId: e.pointerId, from, fromPort: link.fromPort, path, target: null, editing: link
        };
        this.moveLinkDrag(e);
        this.trackPointer();
        e.preventDefault();
    }

    private moveLinkDrag(e: PointerEvent): void {
        if (!this.linkDrag) {
            return;
        }
        const bounds = this.canvas().getBoundingClientRect();
        const a = this.outputPos(this.linkDrag.from, this.linkDrag.fromPort);
        this.linkDrag.path.setAttribute(
            'd',
            this.wirePath(a.x, a.y, e.clientX - bounds.left, e.clientY - bounds.top)
        );

        // Live highlight of the step under the pointer when it is a valid target.
        const over = this.stepAt(e.clientX, e.clientY);
        const valid = over !== null && this.linkTargetError(this.linkDrag.from, over) === '';
        if (this.linkDrag.target && this.linkDrag.target !== over) {
            this.linkDrag.target.el.classList.remove('is-link-target');
        }
        this.linkDrag.target = valid ? over : null;
        if (this.linkDrag.target) {
            this.linkDrag.target.el.classList.add('is-link-target');
        }
    }

    private dropLink(e: PointerEvent): void {
        if (!this.linkDrag) {
            return;
        }
        const {from, fromPort, path, target, editing} = this.linkDrag;
        this.linkDrag = null;
        path.remove();
        if (target) {
            target.el.classList.remove('is-link-target');
        }

        const over = this.stepAt(e.clientX, e.clientY);
        if (editing !== null) {
            this.dropRelink(editing, from, over, e);
        } else if (over) {
            this.dropNewLink(from, fromPort, over, e);
        }
    }

    /** Releases a re-routed link's arrow head (the link is out of `links` while dragged). */
    private dropRelink(editing: FlowLink, from: PlacedStep, over: PlacedStep | null, e: PointerEvent): void {
        // Dropped back on the element the line STARTS from → delete it (the line is already out
        // of `links`; leaving it out is the deletion).
        if (over?.id === editing.from) {
            this.redrawLinks();
            this.syncDirty();
            return;
        }
        // Dropped where it already pointed → the line stays, but the RELEASE POINT may move the
        // target's flow-in anchor: dropping the arrow head on another side of the same tile is
        // the drag way of choosing where lines arrive.
        if (over?.id === editing.to) {
            this.links.push(editing);
            this.dropAnchor(over, 'in', e);
            this.redrawLinks();
            return;
        }
        // Background, or an element that can't take the line → no change.
        const error = over ? this.linkTargetError(from, over) : null;
        if (!over || error !== '') {
            if (error) {
                messenger.notificationFlashMessage('warning', error);
            }
            this.links.push(editing);
            this.redrawLinks();
            return;
        }
        this.links.push({from: editing.from, fromPort: editing.fromPort, to: over.id});
        this.redrawLinks();
        this.syncDirty();
    }

    /** Releases a wire dragged out of `from`'s output port over the step `over`. */
    private dropNewLink(from: PlacedStep, fromPort: number, over: PlacedStep, e: PointerEvent): void {
        // Released on its OWN tile: not a link — the gesture moves this port's flow-out anchor
        // (flow-true/flow-false on a choice) to the side nearest the release point.
        if (over === from) {
            this.dropAnchor(from, fromPort, e);
            return;
        }
        const error = this.linkTargetError(from, over);
        if (error !== '') {
            if (error) {
                messenger.notificationFlashMessage('warning', error);
            }
            return;
        }

        // Each output port drives exactly one link — re-dragging from a used port re-wires it.
        this.links = this.links.filter(l => !(l.from === from.id && l.fromPort === fromPort));
        this.links.push({from: from.id, fromPort, to: over.id});
        this.redrawLinks();
        this.syncDirty();
    }

    /** The tile side nearest to a viewport point — how a dropped line end picks its new anchor. */
    private nearestSide(step: PlacedStep, clientX: number, clientY: number): AnchorSide {
        const rect = step.el.getBoundingClientRect();
        const distances: Array<[AnchorSide, number]> = [
            ['north', Math.abs(clientY - rect.top)],
            ['south', Math.abs(rect.bottom - clientY)],
            ['west', Math.abs(clientX - rect.left)],
            ['east', Math.abs(rect.right - clientX)]
        ];
        distances.sort((a, b) => a[1] - b[1]);
        return distances[0][0];
    }

    /**
     * Re-anchors one side choice from a drag gesture: applies the side nearest the release point
     * when it is free and different — a side another anchor holds just leaves things as they are.
     */
    private dropAnchor(step: PlacedStep, kind: 'in' | number, e: PointerEvent): void {
        const side = this.nearestSide(step, e.clientX, e.clientY);
        const current = kind === 'in' ? this.inSideOf(step) : this.outSideOf(step, kind);
        if (side !== current && !this.usedAnchorSides(step, kind).has(side)) {
            this.setAnchorSide(step, kind, side);
        }
    }

    /** The placed step whose tile contains the given viewport point, if any. */
    private stepAt(clientX: number, clientY: number): PlacedStep | null {
        // Plain tiles first: an inner flow's box contains its elements' tiles.
        const ordered = [...this.steps.filter(s => !this.isInner(s)), ...this.steps.filter(s => this.isInner(s))];
        for (const step of ordered) {
            const rect = step.el.getBoundingClientRect();
            if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
                return step;
            }
        }
        return null;
    }

    // --- Selection (click / macOS-style rubber band) -----------------------------------

    private select(steps: PlacedStep[]): void {
        this.selection.forEach(s => s.el.classList.remove('is-selected'));
        this.selection = new Set(steps);
        this.selection.forEach(s => s.el.classList.add('is-selected'));
    }

    private clearSelection(): void {
        this.select([]);
    }

    /** Selection ordered by the horizontal sequence: X position, then Y for exact ties. */
    private orderedSelection(): PlacedStep[] {
        return Array.from(this.selection).sort((a, b) => a.x - b.x || a.y - b.y);
    }

    private startMarquee(e: PointerEvent): void {
        const bounds = this.canvas().getBoundingClientRect();
        const el = document.createElement('div');
        el.className = 'aaxis-flow-editor__marquee';
        this.canvas().appendChild(el);
        this.marqueeDrag = {
            pointerId: e.pointerId,
            x0: e.clientX - bounds.left,
            y0: e.clientY - bounds.top,
            el,
            moved: false
        };
        this.moveMarquee(e);
        this.trackPointer();
        e.preventDefault();
    }

    private moveMarquee(e: PointerEvent): void {
        if (!this.marqueeDrag) {
            return;
        }
        const bounds = this.canvas().getBoundingClientRect();
        const x1 = e.clientX - bounds.left;
        const y1 = e.clientY - bounds.top;
        const {x0, y0, el} = this.marqueeDrag;
        if (Math.abs(x1 - x0) > 3 || Math.abs(y1 - y0) > 3) {
            this.marqueeDrag.moved = true;
        }
        const left = Math.min(x0, x1);
        const top = Math.min(y0, y1);
        const width = Math.abs(x1 - x0);
        const height = Math.abs(y1 - y0);
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;

        // Live selection: every tile intersecting the rubber band.
        this.select(this.steps.filter(s => {
            const size = this.stepSize(s);
            return s.x < left + width && s.x + size.w > left && s.y < top + height && s.y + size.h > top;
        }));
    }

    private endMarquee(): void {
        if (!this.marqueeDrag) {
            return;
        }
        const {el, moved} = this.marqueeDrag;
        this.marqueeDrag = null;
        el.remove();
        if (!moved) {
            // A plain click on empty canvas: whatever was selected gets unselected.
            this.clearSelection();
        }
    }

    // --- Context menu (right-click on a tile) -------------------------------------------

    private closeContextMenu(): void {
        if (this.menuEl) {
            this.menuEl.remove();
            this.menuEl = null;
            document.removeEventListener('pointerdown', this.onDocPointerDown, true);
        }
    }

    /**
     * Whether the ordered selection can be chained by "Connect": every element after the first
     * must not already receive a line and must not be a trigger, and every element except the
     * last must not be a Choice (its two outputs make the chaining ambiguous).
     */
    private canConnectSelection(ordered: PlacedStep[]): boolean {
        if (ordered.length < 2 || ordered.some(s => this.isInner(s) || this.innerContainerOf(s))) {
            return false; // inner flows take no lines; their elements are chained automatically
        }
        for (let i = 0; i < ordered.length; i++) {
            const step = ordered[i];
            if (i > 0 && (this.links.some(l => l.to === step.id)
                || this.startId === step.id
                || this.stepMeta[step.type].category === 'trigger')) {
                return false;
            }
            if (i < ordered.length - 1 && step.type === 'choice') {
                return false;
            }
        }
        return true;
    }

    /** Shared context-menu shell: `populate` adds the items, the shell handles placement/closing. */
    private showMenuAt(e: PointerEvent, populate: (addItem: MenuAddItem, addSubmenu: MenuAddSubmenu) => void): void {
        this.closeContextMenu();
        const menu = document.createElement('div');
        menu.className = 'aaxis-flow-editor__menu';
        const buildItem = (label: string, icon: string, action: () => void, opts?: {disabled?: boolean; active?: boolean}): HTMLButtonElement => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'aaxis-flow-editor__menu-item'
                + (opts?.disabled ? ' aaxis-flow-editor__menu-item--disabled' : '')
                + (opts?.active ? ' aaxis-flow-editor__menu-item--active' : '');
            item.innerHTML = `<span class="fa ${icon}" aria-hidden="true"></span>`;
            item.appendChild(document.createTextNode(label));
            if (opts?.disabled) {
                item.disabled = true;
            } else {
                item.addEventListener('click', () => {
                    this.closeContextMenu();
                    action();
                });
            }
            return item;
        };
        const addItem = (label: string, icon: string, action: () => void, opts?: {disabled?: boolean; active?: boolean}): void => {
            menu.appendChild(buildItem(label, icon, action, opts));
        };
        // A nested submenu revealed on HOVER (pure CSS): the parent row carries a ▸ marker and the
        // child list opens flush to its right edge.
        const addSubmenu = (label: string, icon: string, children: MenuChild[]): void => {
            const wrap = document.createElement('div');
            wrap.className = 'aaxis-flow-editor__menu-sub';
            const parent = document.createElement('button');
            parent.type = 'button';
            parent.className = 'aaxis-flow-editor__menu-item aaxis-flow-editor__menu-item--parent';
            parent.innerHTML = `<span class="fa ${icon}" aria-hidden="true"></span>`;
            parent.appendChild(document.createTextNode(label));
            const caret = document.createElement('span');
            caret.className = 'fa fa-caret-right aaxis-flow-editor__menu-caret';
            caret.setAttribute('aria-hidden', 'true');
            parent.appendChild(caret);
            const sub = document.createElement('div');
            sub.className = 'aaxis-flow-editor__menu aaxis-flow-editor__menu--nested';
            children.forEach(child => sub.appendChild(
                buildItem(child.label, child.icon, child.action, {disabled: child.disabled, active: child.active})
            ));
            wrap.appendChild(parent);
            wrap.appendChild(sub);
            menu.appendChild(wrap);
        };
        populate(addItem, addSubmenu);

        document.body.appendChild(menu);
        const left = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
        const top = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
        menu.style.left = `${Math.max(8, left)}px`;
        menu.style.top = `${Math.max(8, top)}px`;
        this.menuEl = menu;
        document.addEventListener('pointerdown', this.onDocPointerDown, true);
    }

    private openContextMenu(e: PointerEvent, step: PlacedStep): void {
        // Right-clicking outside the current selection re-targets it to the clicked tile.
        if (!this.selection.has(step)) {
            this.select([step]);
        }
        const ordered = this.orderedSelection();

        this.showMenuAt(e, (addItem, addSubmenu) => {
            addItem(__('aaxis.ontology.flow_editor.menu_remove'), 'fa-trash-o', () => this.removeSelection());
            addItem(__('aaxis.ontology.flow_editor.menu_copy'), 'fa-files-o', () => this.copySelection());
            this.addSelectionMenuItems(step, ordered, addItem);
            if (ordered.length !== 1) {
                return;
            }
            this.addNavigateSubflowItem(step, addItem);
            if (step.type === 'subflow') {
                this.addCalledBySubmenu(addSubmenu);
            }
            if (this.isInner(step)) {
                this.addInnerCalledBySubmenu(step, addSubmenu);
            }
            if (this.canBreak(step)) {
                const on = this.breakpoints.has(step.id);
                addItem(__('aaxis.ontology.flow_editor.menu_breakpoint'), on ? 'fa-check-circle' : 'fa-circle-o',
                    () => this.toggleBreakpoint(step), {active: on});
            }
            // Inner flows and their elements have no flow lines to anchor.
            if (!this.isInner(step) && !this.innerContainerOf(step)) {
                this.addAnchorSubmenus(step, addSubmenu);
            }
        });
    }

    /** Align / Connect for a multi-selection; otherwise the sub-flow "Start here" marker toggles. */
    private addSelectionMenuItems(step: PlacedStep, ordered: PlacedStep[], addItem: MenuAddItem): void {
        if (ordered.length > 1) {
            addItem(__('aaxis.ontology.flow_editor.menu_align'), 'fa-arrows-h', () => this.alignSelection());
            if (this.canConnectSelection(ordered)) {
                addItem(__('aaxis.ontology.flow_editor.menu_connect'), 'fa-link', () => this.connectSelection());
            }
        } else if (this.startId === step.id) {
            addItem(__('aaxis.ontology.flow_editor.menu_remove_start'), 'fa-play', () => this.setStart(null));
        } else if (!this.findTrigger() && !this.links.some(l => l.to === step.id)
            && !this.isInner(step) && !this.innerContainerOf(step)
        ) {
            // Sub-flow entry point: only offered while no trigger exists and nothing arrives here.
            addItem(__('aaxis.ontology.flow_editor.menu_start_here'), 'fa-play', () => this.setStart(step.id));
        }
    }

    /**
     * "Navigate to subflow" on a Call Subflow / Foreach tile — shown only when its target is set
     * AND still a valid subflow in the catalog (sync copy; hidden until the catalog loaded).
     */
    private addNavigateSubflowItem(step: PlacedStep, addItem: MenuAddItem): void {
        if (step.type !== 'sub_flow' && step.type !== 'foreach') {
            return;
        }
        const inner = innerTargetOf(step.config);
        const box = inner ? this.stepById(inner) : null;
        if (box && this.isInner(box)) {
            // An inner flow lives on this very canvas: select it and bring it into view.
            addItem(__('aaxis.ontology.flow_editor.menu_navigate_inner_flow'), 'fa-crosshairs', () => this.revealStep(box));
            return;
        }
        const targetId = computedSubflow(step.config) ? 0 : Number(step.config?.subflow || 0);
        const record = targetId > 0
            ? this.catalogFlowRecords?.find(f => f.id === targetId && f.type === 'subflow')
            : undefined;
        if (record) {
            addItem(__('aaxis.ontology.flow_editor.menu_navigate_subflow'), 'fa-external-link', () => this.focusFlowTab(targetId));
        }
    }

    /**
     * "Called by" on a subflow trigger: one child per flow whose sub_flow/foreach steps point at
     * THIS subflow, navigating like "Navigate to subflow" does.
     */
    private addCalledBySubmenu(addSubmenu: MenuAddSubmenu): void {
        const callers = this.subflowCallers();
        addSubmenu(__('aaxis.ontology.flow_editor.menu_called_by'), 'fa-sitemap', callers.length
            ? callers.map(f => ({
                label: f.name || String(f.id),
                icon: 'fa-external-link',
                action: () => this.focusFlowTab(f.id)
            }))
            : [{
                label: __('aaxis.ontology.flow_editor.menu_called_by_none'),
                icon: 'fa-ban',
                action: () => undefined,
                disabled: true
            }]);
    }

    /**
     * "Called by" on an inner flow: the Call Subflow / Foreach Loop steps of this canvas pointing
     * at it — picking one selects it and brings it into view.
     */
    private addInnerCalledBySubmenu(box: PlacedStep, addSubmenu: MenuAddSubmenu): void {
        const callers = this.innerCallers(box);
        addSubmenu(__('aaxis.ontology.flow_editor.menu_called_by'), 'fa-sitemap', callers.length
            ? callers.map(s => ({label: s.name, icon: 'fa-crosshairs', action: () => this.revealStep(s)}))
            : [{
                label: __('aaxis.ontology.flow_editor.menu_inner_called_by_none'),
                icon: 'fa-ban',
                action: () => undefined,
                disabled: true
            }]);
    }

    /**
     * The catalog flows calling the flow being edited, name-sorted. Computed from the sync catalog
     * copy (fetched at editor load); an unsaved subflow has no id and therefore no callers.
     */
    private subflowCallers(): FlowRecord[] {
        const selfId = this.flow ? Number((this.flow as any).id || 0) : 0;
        if (selfId <= 0 || !this.catalogFlowRecords) {
            return [];
        }
        return this.catalogFlowRecords
            .filter(f => f.id !== selfId && (((f as any).steps || []) as any[]).some(st => invokesSubflow(st, selfId)))
            .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    }

    /**
     * Anchor sides: where flow lines arrive (flow-in; triggers accept none) and leave (flow-out; a
     * choice names its two outputs flow-true/flow-false). Hover reveals the side picker.
     */
    private addAnchorSubmenus(step: PlacedStep, addSubmenu: MenuAddSubmenu): void {
        if (this.stepMeta[step.type].category !== 'trigger') {
            addSubmenu(__('aaxis.ontology.flow_editor.menu_flow_in'), 'fa-sign-in', this.anchorSideChildren(step, 'in'));
        }
        if (step.type === 'choice') {
            addSubmenu(__('aaxis.ontology.flow_editor.menu_flow_true'), 'fa-sign-out', this.anchorSideChildren(step, 0));
            addSubmenu(__('aaxis.ontology.flow_editor.menu_flow_false'), 'fa-sign-out', this.anchorSideChildren(step, 1));
        } else {
            addSubmenu(__('aaxis.ontology.flow_editor.menu_flow_out'), 'fa-sign-out', this.anchorSideChildren(step, 0));
        }
    }

    /** Opens (or focuses) the tab of a catalog flow — plain navigation. */
    private focusFlowTab(flowId: number): void {
        void this.ensureFlowTab(flowId).then(index => {
            if (index !== null) {
                this.switchTab(index);
            }
        });
    }

    /**
     * The side-picker entries for one anchor (flow-in / an output port): the four compass sides,
     * the CURRENT one checked, sides used by the tile's OTHER anchors disabled — every anchor of
     * a tile keeps its own side.
     */
    private anchorSideChildren(step: PlacedStep, kind: 'in' | number): MenuChild[] {
        const current = kind === 'in' ? this.inSideOf(step) : this.outSideOf(step, kind);
        const used = this.usedAnchorSides(step, kind);
        const icons: Record<AnchorSide, string> = {north: 'fa-arrow-up', south: 'fa-arrow-down', west: 'fa-arrow-left', east: 'fa-arrow-right'};
        return ANCHOR_SIDES.map(side => ({
            label: __(`aaxis.ontology.flow_editor.side_${side}`),
            icon: side === current ? 'fa-check' : icons[side],
            action: () => this.setAnchorSide(step, kind, side),
            disabled: used.has(side),
            active: side === current
        }));
    }

    /** Right-click on a flow line: offers to delete that single connection. */
    private openLinkContextMenu(e: PointerEvent, link: FlowLink): void {
        this.showMenuAt(e, addItem => {
            addItem(__('aaxis.ontology.flow_editor.menu_remove'), 'fa-trash-o', () => {
                this.links = this.links.filter(l => l !== link);
                this.redrawLinks();
                this.syncDirty();
            });
        });
    }

    /**
     * Remove: the selection goes — after a confirmation when it holds an inner flow with elements
     * inside, since those go with it (an inner flow's own lines cannot be removed, and a
     * right-click on one lands on the box: its Remove must not wipe the box unasked).
     */
    private removeSelection(): void {
        const steps = this.orderedSelection();
        const boxes = steps.filter(step => this.isInner(step) && this.innerMembers(step).length > 0);
        if (!boxes.length) {
            this.removeSteps(steps);
            return;
        }
        const count = boxes.reduce((sum, box) => sum + this.innerMembers(box).length, 0);
        const question = boxes.length === 1
            ? __('aaxis.ontology.flow_editor.inner_flow_remove_confirm', {name: boxes[0].name, count})
            : __('aaxis.ontology.flow_editor.inner_flows_remove_confirm', {boxes: boxes.length, count});
        this.confirmDialog(
            __('aaxis.ontology.flow_editor.inner_flow_remove_title'),
            question,
            __('aaxis.ontology.flow_editor.menu_remove'),
            () => this.removeSteps(steps)
        );
    }

    private removeSteps(steps: PlacedStep[]): void {
        steps.forEach(step => this.removeStep(step));
        this.clearSelection();
    }

    // --- Copy / paste (system clipboard, see widgets/flow-clipboard) ---------------------------

    /** "Copy": the selection (and the links between its elements) as JSON on the clipboard. */
    /** The selection as a copy holds it: a selected inner flow brings everything inside it. */
    private copyableSelection(): PlacedStep[] {
        const steps = new Set(this.orderedSelection());
        Array.from(steps).filter(s => this.isInner(s)).forEach(box => this.innerMembers(box).forEach(c => steps.add(c)));
        return Array.from(steps).sort((a, b) => a.x - b.x || a.y - b.y);
    }

    private copySelection(): void {
        const steps = this.copyableSelection();
        if (!steps.length) {
            return;
        }
        const text = JSON.stringify(buildClipboardDoc(steps, this.links), null, 2);
        void writeClipboard(text).then(copied => {
            if (copied) {
                messenger.notificationFlashMessage('success', __('aaxis.ontology.flow_editor.copy_done', {count: steps.length}));
            } else {
                messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.copy_failed'));
            }
        });
    }

    /**
     * The menu's "Paste": reads the clipboard through the async API (a browser may refuse it — the
     * popup then points to Cmd/Ctrl+V, which needs no permission).
     */
    private pasteFromClipboard(at: {x: number; y: number}): void {
        void readClipboard().then(text => {
            if (text === null) {
                this.messageDialog(__('aaxis.ontology.flow_editor.menu_paste'), __('aaxis.ontology.flow_editor.paste_unreadable'));
                return;
            }
            this.pasteText(text, at);
        });
    }

    /** Pastes clipboard text; anything but a flow-elements copy gets an explanatory popup. */
    private pasteText(text: string, at: {x: number; y: number}): void {
        const doc = parseClipboardDoc(text, {
            known: type => Boolean(this.stepMeta[type]) && !this.stepMeta[type].broken,
            trigger: type => this.stepMeta[type]?.category === 'trigger',
            ports: portCount
        });
        if (doc === null) {
            this.messageDialog(__('aaxis.ontology.flow_editor.menu_paste'), __('aaxis.ontology.flow_editor.paste_invalid'));
            return;
        }
        this.pasteSteps(doc, at);
    }

    /**
     * Whether a document copy/paste or undo/redo key is the EDITOR's to handle: the page shows
     * this editor, focus is not in a text field (those keep their own clipboard and undo), and no
     * popup (step settings, a dialog, a form modal, an open menu) is in front of the canvas.
     */
    private ownsEditorShortcut(event: Event): boolean {
        const target = event.target as Element | null;
        const active = document.activeElement;
        const editable = (el: Element | null): boolean => el !== null
            && $(el).closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]').length > 0;
        return document.body.contains(this.$el.get(0))
            && !editable(target instanceof Element ? target : null)
            && !editable(active)
            && $('.aaxis-flow-editor__settings, .aaxis-dialog, .aaxis-rfm').length === 0;
    }

    /** A keyboard paste lands where the pointer last was over the canvas, else the visible top-left. */
    private keyboardPastePoint(): {x: number; y: number} {
        if (this.lastCanvasPoint) {
            return this.lastCanvasPoint;
        }
        const viewport = this.canvasViewport();
        const margin = this.tileSize / 2;

        return {x: viewport.scrollLeft + margin, y: viewport.scrollTop + margin};
    }

    /**
     * Places a parsed copy with its top-left corner at `at`: fresh ids, the copied links between
     * the pasted elements, names made unique ({@see pastedName}). The canvas holds ONE trigger,
     * so a copied trigger is left out (with a warning) when this canvas already has one. A pasted
     * trigger replaces the sub-flow "Start here" marker, which exists only while there is none.
     * The pasted group ends up selected, ready to be dragged into place.
     */
    private pasteSteps(doc: ClipboardDoc, at: {x: number; y: number}): void {
        const isTrigger = (type: string): boolean => this.stepMeta[type].category === 'trigger';
        const skipTrigger = this.findTrigger() !== null && doc.steps.some(s => isTrigger(s.type));
        const steps = skipTrigger ? doc.steps.filter(s => !isTrigger(s.type)) : doc.steps;
        if (skipTrigger) {
            messenger.notificationFlashMessage('warning', __('aaxis.ontology.flow_editor.paste_trigger_skipped'));
        }
        if (!steps.length) {
            return;
        }

        const taken = new Set(this.steps.map(s => s.name.toLowerCase()));
        // The flow is named after its trigger, so a pasted trigger must not take another flow's name.
        const selfId = Number((this.flow as any)?.id || 0);
        const flowNames = (this.catalogFlowRecords || [])
            .filter(f => f.id !== selfId && f.name)
            .map(f => String(f.name).toLowerCase());
        const ids: Record<string, string> = {};
        const pasted = steps.map(source => {
            const trigger = isTrigger(source.type);
            const name = pastedName(source.name, trigger, trigger ? new Set([...taken, ...flowNames]) : taken);
            taken.add(name.toLowerCase());
            const config = source.config ? JSON.parse(JSON.stringify(source.config)) : null;
            const step = this.addStep(source.type, at.x + source.x, at.y + source.y, name, undefined, config, this.sanitizeAnchors(source));
            ids[source.id] = step.id;
            if (source.invalid) {
                this.markStepInvalid(step, true);
            }
            return step;
        });
        doc.links
            .filter(l => ids[l.from] && ids[l.to])
            .forEach(l => this.links.push({from: ids[l.from], fromPort: l.fromPort, to: ids[l.to]}));
        this.remapPastedInner(pasted, ids);
        if (this.findTrigger()) {
            this.startId = null;
        }
        this.normalizeInnerFlows();
        this.redrawLinks();
        this.select(pasted.filter(s => this.steps.includes(s)));
        this.syncDirty();
    }

    /**
     * Re-points what a paste carries by id: a pasted inner flow holds its pasted elements (copied
     * elements of an inner flow that was not copied land as plain steps), and a pasted Call
     * Subflow / Foreach Loop follows its pasted inner flow — or keeps pointing at the original
     * when that is on this canvas; otherwise its target is cleared and it turns red.
     *
     * @param ids source id → pasted id
     */
    private remapPastedInner(pasted: PlacedStep[], ids: Record<string, string>): void {
        const pastedIds = new Set(Object.values(ids));
        pasted.filter(s => this.isInner(s)).forEach(box => {
            const lanes = new Map<string, string[]>();
            this.innerLanes(box).forEach((laneIds, key) => {
                if (key === '' || ids[key]) {
                    lanes.set(key === '' ? '' : ids[key], laneIds.map(id => ids[id]).filter(Boolean));
                }
            });
            this.writeInnerLanes(box, lanes);
        });
        pasted.forEach(step => {
            const target = (step.type === 'sub_flow' || step.type === 'foreach') ? innerTargetOf(step.config) : null;
            if (target === null) {
                return;
            }
            if (ids[target]) {
                step.config = {...step.config, inner: ids[target]};
            } else if (!this.isInner(this.stepById(target)) || pastedIds.has(target)) {
                const {inner, ...rest} = step.config || {};
                step.config = rest;
                this.markStepInvalid(step, true);
            }
        });
    }

    /** A one-message popup with a single OK button (e.g. an unusable clipboard on Paste). */
    private messageDialog(title: string, message: string): void {
        const dialog = new Dialog({title, width: '460px'});
        const $content = dialog.open();
        const $ok = $('<button/>', {type: 'button', 'class': 'btn btn-primary', text: __('aaxis.ontology.flow_editor.ok')});
        $ok.on('click', () => dialog.close());
        $content.append($('<div/>', {'class': 'aaxis-ontology-confirm'}).append(
            $('<p/>', {'class': 'aaxis-ontology-confirm__q', text: message}),
            $('<div/>', {'class': 'aaxis-ontology-confirm__actions'}).append($ok)
        ));
    }

    /**
     * Aligns the selection FOLLOWING THE FLOW LINES' anchor sides: each linked child is placed one
     * tile-gap away from its parent ALONG the parent's flow-out direction for that link (east =
     * to the right, south = below, …), aligned on the perpendicular axis — so a choice with a
     * green-east/red-south pair lays out as an L, and a fully-default flow reproduces the old
     * left-to-right row. Chains are walked breadth-first from their heads (heads by X; a pure
     * cycle enters at its leftmost tile); chain heads and unconnected steps start at the leftmost
     * selected tile\'s spot, sliding east past occupied cells. A spot already claimed keeps
     * advancing along the SAME direction until free (walls slide east so the walk always ends).
     */
    private alignSelection(): void {
        // Elements inside an inner flow are placed by their box, not aligned on their own.
        const selected = Array.from(this.selection).filter(s => !this.innerContainerOf(s));
        if (selected.length < 2) {
            return;
        }
        const byId = new Map(selected.map(s => [s.id, s]));
        const inner = this.links.filter(l => byId.has(l.from) && byId.has(l.to));
        const linked = new Set<string>();
        inner.forEach(l => {
            linked.add(l.from);
            linked.add(l.to);
        });
        const outgoing = new Map<string, FlowLink[]>();
        [...inner].sort((a, b) => a.fromPort - b.fromPort).forEach(l => {
            const list = outgoing.get(l.from) || [];
            list.push(l);
            outgoing.set(l.from, list);
        });
        const hasIncoming = new Set(inner.map(l => l.to));
        const byPosition = (a: PlacedStep, b: PlacedStep): number => a.x - b.x || a.y - b.y;
        const anchor = [...selected].sort(byPosition)[0];
        const anchorPos = this.place(anchor.x, anchor.y);

        const stepGap = 2 * this.tileSize; // one tile + one tile-wide gap
        const occupied = new Set<string>();
        /** Claims the first FREE snapped spot from (x, y) advancing along (dx, dy). */
        const claim = (step: PlacedStep, x: number, y: number, dx: number, dy: number): void => {
            const pos = this.freeSpot(x, y, {dx, dy}, occupied);
            occupied.add(`${pos.x},${pos.y}`);
            step.x = pos.x;
            step.y = pos.y;
            step.el.style.left = `${pos.x}px`;
            step.el.style.top = `${pos.y}px`;
        };

        const visited = new Set<string>();
        const walkFrom = (head: PlacedStep): void => {
            visited.add(head.id);
            claim(head, anchorPos.x, anchorPos.y, 1, 0);
            const queue: PlacedStep[] = [head];
            while (queue.length > 0) {
                const parent = queue.shift() as PlacedStep;
                for (const link of outgoing.get(parent.id) || []) {
                    if (visited.has(link.to)) {
                        continue;
                    }
                    visited.add(link.to);
                    const child = byId.get(link.to) as PlacedStep;
                    // The child sits along the parent\'s flow-out direction for THIS link.
                    const v = SIDE_VECTOR[this.outSideOf(parent, link.fromPort)];
                    claim(child, parent.x + v.dx * stepGap, parent.y + v.dy * stepGap, v.dx, v.dy);
                    queue.push(child);
                }
            }
        };

        // Chain heads: linked steps with no incoming selected link, leftmost chain first.
        selected.filter(s => linked.has(s.id) && !hasIncoming.has(s.id))
            .sort(byPosition).forEach(s => walkFrom(s));
        // A pure cycle has no head — enter it at its leftmost tile so nothing is dropped.
        selected.filter(s => linked.has(s.id) && !visited.has(s.id))
            .sort(byPosition).forEach(s => {
                if (!visited.has(s.id)) {
                    walkFrom(s);
                }
            });
        // Then everything without a selected connection — each takes the next free east slot.
        selected.filter(s => !linked.has(s.id)).sort(byPosition)
            .forEach(s => claim(s, anchorPos.x, anchorPos.y, 1, 0));
        selected.filter(s => this.isInner(s)).forEach(box => this.layoutInner(box));

        this.redrawLinks();
        this.syncDirty();
    }

    /** Chains the selection in its horizontal sequence: first → second → … → last. */
    private connectSelection(): void {
        const ordered = this.orderedSelection();
        if (!this.canConnectSelection(ordered)) {
            return;
        }
        for (let i = 0; i < ordered.length - 1; i++) {
            // Non-last elements are never Choice here, so port 0 is their single output.
            this.links = this.links.filter(l => !(l.from === ordered[i].id && l.fromPort === 0));
            this.links.push({from: ordered[i].id, fromPort: 0, to: ordered[i + 1].id});
        }
        this.redrawLinks();
        this.syncDirty();
    }

    // --- Moving a placed step (always snapped to the grid) ---------------------------

    private startStepDrag(e: PointerEvent, el: HTMLElement): void {
        const step = this.steps.find(s => s.el === el);
        if (!step) {
            return;
        }
        const rect = el.getBoundingClientRect();
        this.stepDrag = {
            pointerId: e.pointerId, step, dx: e.clientX - rect.left, dy: e.clientY - rect.top,
            group: this.dragGroup(step), origin: {x: step.x, y: step.y}, moved: false, dropBox: null
        };
        el.classList.add('is-moving');
        this.stepDrag.group.forEach(g => g.step.el.classList.add('is-moving'));
        this.trackPointer();
        e.preventDefault();
    }

    /**
     * What moves along with a dragged tile. An element INSIDE an inner flow always moves alone (the
     * drop decides where it goes — see {@see endStepDrag}). Otherwise a tile of a multi-selection
     * moves the whole selection with it, preserving the relative offsets (offsets stay
     * grid-multiples, so members stay snapped), and every moving inner flow carries its elements;
     * an element whose box stays behind does not move with a group.
     */
    private dragGroup(step: PlacedStep): {step: PlacedStep; offX: number; offY: number}[] {
        if (this.innerContainerOf(step)) {
            this.select([step]);
            return [];
        }
        const moving = new Set<PlacedStep>(this.selection.has(step) ? this.selection : []);
        moving.add(step);
        Array.from(moving).filter(s => this.isInner(s)).forEach(box => this.innerMembers(box).forEach(c => moving.add(c)));
        moving.delete(step);
        return Array.from(moving)
            .filter(s => {
                const box = this.innerContainerOf(s);
                return box === null || box === step || moving.has(box);
            })
            .map(s => ({step: s, offX: s.x - step.x, offY: s.y - step.y}));
    }

    /**
     * Ends a tile drag. A single element released INSIDE an inner flow's box joins that inner
     * flow at the spot it was dropped (before/after the elements next to it) — which also
     * re-orders an element moved within its own box; an element dragged OUT of a box stays on the
     * canvas where it was released, with no connection. Triggers and inner flows cannot go into a
     * box: released over one, they return to where they started.
     */
    private endStepDrag(e: PointerEvent): void {
        const drag = this.stepDrag;
        if (!drag) {
            return;
        }
        this.stepDrag = null;
        drag.step.el.classList.remove('is-moving');
        drag.group.forEach(g => g.step.el.classList.remove('is-moving'));
        drag.dropBox?.el.classList.remove('is-drop-target');
        if (!drag.moved) {
            return;
        }
        const {step, group} = drag;
        const bounds = this.canvas().getBoundingClientRect();
        const px = e.clientX - bounds.left;
        const py = e.clientY - bounds.top;
        const box = this.innerAt(px, py, step);
        const home = this.innerContainerOf(step);
        const single = group.every(g => this.innerContainerOf(g.step) === step);

        if (box !== null && single && !this.isInner(step) && this.canJoinInner(step.type)) {
            const target = this.innerDropTarget(box, px, py, step);
            if (box === home && this.laneWithin(box, target.lane, step.id)) {
                // A Choice dropped into its own false path: refused, back to where it was.
                messenger.notificationFlashMessage('warning', __('aaxis.ontology.flow_editor.inner_flow_branch_cycle'));
                this.layoutInner(box);
                this.redrawLinks();
                return;
            }
            this.attachToInner(box, step, target);
            return;
        }
        if (box !== null && single) {
            // A trigger or an inner flow over a box: refused, back to where it started.
            messenger.notificationFlashMessage('warning', __('aaxis.ontology.flow_editor.inner_flow_not_allowed'));
            this.moveDragged(drag, drag.origin.x, drag.origin.y);
            this.redrawLinks();
            return;
        }
        if (home !== null) {
            // Dragged out of its inner flow: a plain, unconnected element of this canvas now.
            this.detachFromInner(step);
            this.redrawLinks();
        }
    }

    /** Places a dragged tile (and the group moving with it) with the tile at (x, y). */
    private moveDragged(drag: NonNullable<typeof this.stepDrag>, x: number, y: number): void {
        const apply = (s: PlacedStep, sx: number, sy: number): void => {
            s.x = sx;
            s.y = sy;
            s.el.style.left = `${sx}px`;
            s.el.style.top = `${sy}px`;
        };
        apply(drag.step, x, y);
        drag.group.forEach(g => apply(g.step, x + g.offX, y + g.offY));
    }

    /** Highlights the inner flow a single dragged element would join if released now. */
    private trackDropBox(drag: NonNullable<typeof this.stepDrag>, e: PointerEvent): void {
        const bounds = this.canvas().getBoundingClientRect();
        const joinable = !this.isInner(drag.step) && this.canJoinInner(drag.step.type)
            && drag.group.length === 0;
        const box = joinable ? this.innerAt(e.clientX - bounds.left, e.clientY - bounds.top, drag.step) : null;
        if (box !== drag.dropBox) {
            drag.dropBox?.el.classList.remove('is-drop-target');
            box?.el.classList.add('is-drop-target');
            drag.dropBox = box;
        }
    }

    private moveStep(e: PointerEvent): void {
        if (!this.stepDrag) {
            return;
        }
        const {step, dx, dy, group} = this.stepDrag;
        const bounds = this.canvas().getBoundingClientRect();
        const desiredX = e.clientX - bounds.left - dx;
        const desiredY = e.clientY - bounds.top - dy;

        let pos: {x: number; y: number};
        if (!group.length) {
            pos = this.place(desiredX, desiredY);
        } else {
            // Clamp the LEADER so the whole group stays on the canvas (member = leader + offset).
            const maxX = Math.max(0, bounds.width - this.tileSize);
            const maxY = Math.max(0, bounds.height - this.tileSize);
            const offXs = group.map(g => g.offX).concat(0);
            const offYs = group.map(g => g.offY).concat(0);
            const grid = (v: number): number => Math.floor(v / this.spacing) * this.spacing;
            const loX = -Math.min(...offXs);
            const hiX = Math.max(loX, grid(maxX - Math.max(...offXs)));
            const loY = -Math.min(...offYs);
            const hiY = Math.max(loY, grid(maxY - Math.max(...offYs)));
            pos = {
                x: Math.min(Math.max(this.snap(desiredX), loX), hiX),
                y: Math.min(Math.max(this.snap(desiredY), loY), hiY)
            };
        }

        if (pos.x !== step.x || pos.y !== step.y) {
            this.stepDrag.moved = true;
        }
        this.moveDragged(this.stepDrag, pos.x, pos.y);
        this.trackDropBox(this.stepDrag, e);
        // Re-routing runs A* per link — coalesce to one redraw per animation frame while dragging.
        this.scheduleRedraw();
    }

    // --- Debug execution ---------------------------------------------------------

    /**
     * Gathers the trigger input and hands it to `run` — schedule/endpoint triggers execute right
     * away, Entity Change and Message first ask for their event (the change / the message body).
     * Shared by Run Now and the step-by-step Debug.
     */
    private collectDebugInput(run: (input: Record<string, any>) => void): void {
        const trigger = this.findTrigger();
        if (!trigger) {
            return;
        }
        if (trigger.type === 'entity_change' || trigger.type === 'message_queue') {
            this.openDebugInput(trigger, run);
        } else {
            run({});
        }
    }

    /**
     * The event a debug run of an Entity Change / Message Queue trigger starts from, loaded into the
     * trigger's variable like a real one: an Entity Change asks for system/entity (prefilled from
     * the trigger) and the change — prefilled with its shape, {operation, before, after,
     * changed}; a Message for the body (JSON, or plain text sent as it is).
     */
    private openDebugInput(trigger: PlacedStep, run: (input: Record<string, any>) => void): void {
        const isMessageQueue = trigger.type === 'message_queue';
        const dialog = new Dialog({title: __('aaxis.ontology.flow_editor.debug_input_title'), width: '560px'});
        const $content = dialog.open();

        const $form = $('<div/>', {'class': 'aaxis-flow-editor__settings-body'});
        const pair = isMessageQueue ? null : this.systemEntitySection($form, {
            system: trigger.config?.system || '',
            entity: trigger.config?.entity || ''
        }, true, undefined, {internalOnly: true});
        const $payload = $('<textarea/>', {
            'class': 'form-control aaxis-flow-editor__settings-textarea',
            rows: isMessageQueue ? 8 : 14,
            spellcheck: false,
            'data-role': 'debug-payload',
            placeholder: isMessageQueue ? __('aaxis.ontology.flow_editor.debug_message_placeholder') : '{ }'
        });
        if (!isMessageQueue) {
            $payload.val(JSON.stringify({
                operation: 'update',
                before: {id: 1},
                after: {id: 1},
                changed: []
            }, null, 2));
        }
        const $error = $('<p/>', {'class': 'aaxis-flow-editor__settings-error', text: ''});
        const variable = String(trigger.config?.destination || 'payload');
        $form.append(
            this.settingsLabel(isMessageQueue ? 'debug_message_label' : 'debug_change_label'),
            $payload,
            $('<p/>', {'class': 'aaxis-flow-editor__settings-hint', text: __('aaxis.ontology.flow_editor.debug_event_hint', {variable})}),
            $error
        );
        $content.append($form);

        const $actions = $('<div/>', {'class': 'aaxis-ontology-confirm__actions'});
        const $cancel = $('<button/>', {type: 'button', 'class': 'btn', text: __('aaxis.ontology.flow_editor.dialog_cancel')});
        const $run = $('<button/>', {type: 'button', 'class': 'btn btn-primary', text: __('aaxis.ontology.flow_editor.debug_run')});
        $actions.append($cancel, $run);
        $content.append($actions);

        $cancel.on('click', () => dialog.close());
        $run.on('click', () => {
            $error.text('');
            const pairError = pair ? pair.error() : '';
            if (pairError !== '') {
                $error.text(pairError);
                return;
            }
            let payload: any = null;
            const raw = String($payload.val() || '');
            if (raw.trim() !== '') {
                try {
                    payload = JSON.parse(raw);
                } catch {
                    if (!isMessageQueue) {
                        $error.text(__('aaxis.ontology.flow_editor.debug_payload_invalid'));
                        return;
                    }
                    payload = raw; // a message body need not be JSON
                }
            } else if (isMessageQueue) {
                payload = '';
            }
            const input = pair ? pair.merge({payload}) : {payload};
            dialog.close();
            run(input);
        });
    }

    /** The flow's effective enabled state: the trigger step's `enabled` config flag (see server). */
    private flowEnabled(): boolean {
        const trigger = this.findTrigger();
        return trigger?.config?.enabled === true;
    }

    /**
     * Run Now / Debug availability: hidden without a real trigger (synced in updateReachability),
     * DISABLED while a step is red or a debug session is already open. A DISABLED flow still runs
     * manually: the trigger's Enabled switch gates only the automatic runs (scheduler, endpoint).
     */
    private syncDebugButtons(): void {
        // A flow with red (incomplete/invalid) steps cannot run — the server enforces the same
        // gate on every entry point, this just keeps the buttons honest.
        const invalid = this.steps.some(s => s.invalid === true);
        const blocked = invalid || this.debugSession !== null;
        const $buttons = this.$el.find('[data-role="debug"], [data-role="debug-step"], [data-role="run-menu-toggle"]');
        $buttons.prop('disabled', blocked);
        $buttons.each((_i: number, el: HTMLElement) => {
            // The twig titles name the buttons (the only label in icon-only mode): keep them,
            // swapping in the reason while running is blocked by red steps.
            el.dataset.title ??= el.getAttribute('title') || '';
            el.setAttribute('title', invalid ? __('aaxis.ontology.flow_editor.invalid_steps_blocked') : el.dataset.title);
        });
        if (blocked) {
            this.closeSplitMenu('run');
        }
        // History compares against ARCHIVED revisions — meaningless until the flow is saved.
        this.$el.find('[data-role="flow-history"]').prop('disabled', !this.flow?.id);
    }

    /**
     * Opens a split control's sub-options (`toolbox` → Organize, `run` → Debug), closing the
     * other; an outside click or Escape closes it again.
     */
    private openSplitMenu(name: SplitMenu): void {
        this.closeSplitMenu();
        this.$el.find(`[data-role="${name}-menu"]`).prop('hidden', false);
        this.$el.find(`[data-role="${name}-menu-toggle"]`).attr('aria-expanded', 'true');
        $(document)
            .on('pointerdown.aaxisFlowSplitMenu', (e: any) => {
                if (!$(e.target).closest(`[data-role="${name}-split"]`).length) {
                    this.closeSplitMenu(name);
                }
            })
            .on('keydown.aaxisFlowSplitMenu', (e: any) => {
                if (e.key === 'Escape') {
                    this.closeSplitMenu(name);
                }
            });
    }

    /** Closes one split menu, or both; the outside-click/Escape handlers go once none is open. */
    private closeSplitMenu(name?: SplitMenu): void {
        const $root = this.$el;
        if ($root) {
            (name ? [name] : SPLIT_MENUS).forEach(menu => {
                $root.find(`[data-role="${menu}-menu"]`).prop('hidden', true);
                $root.find(`[data-role="${menu}-menu-toggle"]`).attr('aria-expanded', 'false');
            });
        }
        const anyOpen = $root !== undefined
            && SPLIT_MENUS.some(menu => $root.find(`[data-role="${menu}-menu"]`).prop('hidden') === false);
        if (!anyOpen) {
            $(document).off('.aaxisFlowSplitMenu');
        }
    }

    // --- View source / Flow history --------------------------------------------------------

    /** The current canvas serialized as the flow's JSON document (unsaved edits included). */
    private flowSourceDoc(): Record<string, any> {
        const trigger = this.findTrigger();
        return {
            id: this.flow ? this.flow.id : null,
            name: trigger?.name || (this.flow ? this.flow.name : null),
            type: this.flow ? this.flow.type : null,
            enabled: this.flowEnabled(),
            design: this.currentDesign()
        };
    }

    /** Toolbar row shared by the two JSON dialogs: extra controls left, Copy pinned right. */
    private jsonDialogBar(extra: any[], copyText: () => string): any {
        const $copy = $('<button/>', {type: 'button', 'class': 'btn', text: __('aaxis.ontology.flow_editor.copy')});
        $copy.on('click', () => {
            const text = copyText();
            const done = () => {
                $copy.text(__('aaxis.ontology.flow_editor.copied'));
                window.setTimeout(() => $copy.text(__('aaxis.ontology.flow_editor.copy')), 1200);
            };
            if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(text).then(done).catch(() => {});
            } else {
                const $ta = $('<textarea/>').val(text).appendTo(document.body);
                ($ta.get(0) as HTMLTextAreaElement).select();
                document.execCommand('copy');
                $ta.remove();
                done();
            }
        });
        return $('<div/>', {'class': 'aaxis-flow-json-bar'}).append(
            ...extra,
            $('<span/>', {'class': 'aaxis-flow-json-bar__spacer'}),
            $copy
        );
    }

    /** "View source": the current canvas as coloured, copyable JSON. */
    private openViewSource(): void {
        const doc = this.flowSourceDoc();
        const dialog = new Dialog({
            title: `${__('aaxis.ontology.flow_editor.source_title')} — ${doc.name || ''}`,
            width: '760px',
            bodyClass: 'aaxis-flow-json-host'
        });
        const $content = dialog.open();
        const plain = JSON.stringify(doc, null, 2);
        const $pre = $('<pre/>', {'class': 'aaxis-json-view'}).html(highlightJson(plain));
        $content.append(this.jsonDialogBar([], () => plain), $pre);
    }

    /**
     * "Flow history": diffs the CURRENT canvas against a selected archived revision
     * (aaxis_ontology_flow_history — written only when a save replaced an executed revision).
     * Changes since that revision are highlighted, removed parts struck through; "Diff only"
     * prunes to what differs, exactly like the Data View's version dialog.
     */
    private openFlowHistory(): void {
        if (!this.flow?.id) {
            return;
        }
        const dialog = new Dialog({
            title: `${__('aaxis.ontology.flow_editor.history_title')} — ${this.flow.name || ''}`,
            width: '860px',
            bodyClass: 'aaxis-flow-json-host'
        });
        const $content = dialog.open();
        $content.append($('<p/>', {'class': 'aaxis-json-note', text: __('aaxis.ontology.event_view.loading')}));

        fetch(routing.generate('aaxis_ontology_flow_history_list', {id: this.flow.id}), {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: {versions?: any[]}) => {
                $content.empty();
                const versions = data.versions || [];
                if (versions.length === 0) {
                    $content.append($('<p/>', {'class': 'aaxis-json-note', text: __('aaxis.ontology.flow_editor.history_empty')}));
                    return;
                }
                const source = this.flowSourceDoc();
                const currentDoc = {name: source.name, design: source.design};
                const docOf = (v: any): any => ({name: v.name, design: v.design});

                const $select = $('<select/>', {'class': 'aaxis-flow-json-bar__select'});
                versions.forEach((v: any, i: number) => {
                    $select.append($('<option/>', {value: String(i), text: `v${v.version} — ${formatDateTime(v.archivedAt)}`}));
                });
                const $diffToggle = $('<input/>', {type: 'checkbox', 'class': 'aaxis-json-mode__check'});
                const $diffLabel = $('<label/>', {
                    'class': 'aaxis-json-mode', title: __('aaxis.ontology.data_view.diff_only_hint')
                }).append(
                    $diffToggle,
                    $('<span/>', {'class': 'aaxis-json-mode__label', text: __('aaxis.ontology.data_view.diff_only')})
                );
                const $pre = $('<pre/>', {'class': 'aaxis-json-view'});
                let plain = '';
                const render = (): void => {
                    const versionDoc = docOf(versions[Number($select.val()) || 0]);
                    if ($diffToggle.is(':checked')) {
                        const pruned = pruneToDiff(currentDoc, versionDoc);
                        if (pruned === null) {
                            plain = '';
                            $pre.empty().append($('<span/>', {
                                'class': 'aaxis-json-note', text: __('aaxis.ontology.flow_editor.history_no_changes')
                            }));
                            return;
                        }
                        plain = JSON.stringify(pruned.sel, null, 2);
                        $pre.html(renderVersionDiffHtml(pruned.sel, pruned.prev));
                        return;
                    }
                    plain = JSON.stringify(currentDoc, null, 2);
                    $pre.html(renderVersionDiffHtml(currentDoc, versionDoc));
                };
                $select.on('change', render);
                $diffToggle.on('change', render);
                $content.append(this.jsonDialogBar([
                    $('<span/>', {'class': 'aaxis-flow-json-bar__label', text: __('aaxis.ontology.flow_editor.history_compare')}),
                    $select,
                    $diffLabel
                ], () => plain), $pre);
                render();
            })
            .catch(() => {
                $content.empty();
                $content.append($('<p/>', {'class': 'aaxis-json-note', text: __('aaxis.ontology.flow_editor.history_error')}));
            });
    }

    /** Marks/unmarks one tile as having an incomplete/invalid config (red border). */
    private markStepInvalid(step: PlacedStep, invalid: boolean): void {
        step.invalid = invalid;
        step.el.classList.toggle('is-config-invalid', invalid);
        this.syncDebugButtons();
    }

    /**
     * Applies the server-computed list of invalid step NAMES (page load and every save) and, per
     * step name, the field problems only the server can judge (painted in the settings popup).
     */
    private applyInvalidStepNames(names: string[], fields?: Record<string, Record<string, string>> | any[] | null): void {
        const set = new Set((names || []).map(String));
        const byName = fields && !Array.isArray(fields) ? fields : {};
        // The server cannot see inner-flow references (they are canvas step ids): a Call Subflow /
        // Foreach Loop pointing at a vanished inner flow is red from here.
        this.steps.forEach(s => {
            const problems = byName[s.name];
            s.serverProblems = problems && typeof problems === 'object' && Object.keys(problems).length ? {...problems} : undefined;
            this.markStepInvalid(s, set.has(s.name) || this.innerRefBroken(s) || this.stepMeta[s.type]?.broken === true);
        });
    }

    /** The server-judged field problems of the canvas, by step name (what a tab stashes). */
    private serverFieldProblems(): Record<string, Record<string, string>> {
        const byName: Record<string, Record<string, string>> = {};
        this.steps.filter(s => s.serverProblems).forEach(s => {
            byName[s.name] = {...s.serverProblems};
        });
        return byName;
    }

    /**
     * Opens the debugger sidebar (left of the design area) and starts the session. The canvas
     * definition is SNAPSHOTTED here — later canvas edits don't affect the running session.
     * mode 'step' walks one step per request (Next step / Run all buttons); mode 'run' executes
     * everything in one request and only shows the final result. Cancel/Close just closes —
     * writes already performed by executed writers cannot be undone.
     */
    private startDebugSession(mode: 'step' | 'run', input: Record<string, any>): void {
        this.clearDebugMarks(); // a fresh session starts from an unmarked canvas
        this.debugSession = {
            mode,
            input,
            steps: this.steps.map(s => ({id: s.id, type: s.type, name: s.name, config: s.config || null})),
            links: this.links.map(l => ({from: l.from, fromPort: l.fromPort, to: l.to})),
            context: null,
            truncated: {},
            contextKey: null,
            pending: false,
            index: -1,
            total: 0,
            done: false,
            busy: false,
            busyAction: null,
            error: null,
            statusLabel: '',
            marksByFlow: {},
            innerRuns: {},
            failedId: null,
            homeIndex: this.activeTab,
            next: null,
            nextKey: null,
            depth: 0,
            autoClose: null
        };
        this.syncDebugButtons();
        // The trigger breakpoints pause while a session is open (a real run meanwhile just runs).
        this.syncTriggerArms();
        if (mode === 'run') {
            // Run Now: the sidebar only appears when the run FINISHES (see runFullSession).
            this.runFullSession();
        } else {
            this.buildDebugger();
            // With breakpoints on the way, Debug runs straight to the first one (like Continue);
            // without, it pauses after the trigger as always.
            this.debugAdvance(Object.keys(this.debugBreakpointMap(this.activeTab)).length > 0, false);
        }
    }

    /** Builds the sidebar skeleton once per session (stable refs keep the evaluator's text). */
    private buildDebugger(): void {
        const session = this.debugSession;
        if (!session) {
            return;
        }
        const $panel = this.$el.find('[data-role="debugger"]');
        $panel.empty().prop('hidden', false);

        // One line: the mode in bold, the step/status right after it in regular weight.
        const $status = $('<span/>', {'class': 'aaxis-flow-editor__debugger-status'});
        const $title = $('<div/>', {'class': 'aaxis-flow-editor__debugger-title'}).append(
            $('<span/>', {
                'class': 'aaxis-flow-editor__debugger-mode',
                text: session.mode === 'step'
                    ? __('aaxis.ontology.flow_editor.debug_step_title')
                    : __('aaxis.ontology.flow_editor.run_now_title')
            }),
            $status
        );
        const $vars = $('<div/>', {'class': 'aaxis-flow-editor__debugger-vars'});

        // The DWL evaluator (just before the buttons): any expression, evaluated server-side
        // against the CURRENT variables; the result opens in a modal.
        const $evalRun = $('<button/>', {
            type: 'button', 'class': 'btn aaxis-flow-editor__debugger-eval-run',
            text: __('aaxis.ontology.flow_editor.debug_eval_run')
        });
        const evalField = createDwlField({
            label: __('aaxis.ontology.flow_editor.debug_eval_label'),
            value: '',
            dwl: true,
            fixed: true,
            editorClass: 'aaxis-flow-editor__debugger-eval-editor',
            $tools: $evalRun
        });
        $evalRun.on('click', () => this.evaluateDebugExpression());

        const $actions = $('<div/>', {'class': 'aaxis-flow-editor__debugger-actions'});

        $panel.append(
            $title,
            $('<div/>', {'class': 'aaxis-flow-editor__debugger-section', text: __('aaxis.ontology.flow_editor.debug_vars_label')}),
            $vars,
            evalField.$el,
            $actions
        );
        this.debugUi = {$status, $vars, $actions, evalField, $evalRun};
        this.updateDebugger();
        // The sidebar just shrank the canvas viewport — pull the toolbox back inside it.
        this.clampToolboxIntoView();
    }

    /** Refreshes the sidebar (status, variables tree, action buttons, evaluator availability). */
    private updateDebugger(): void {
        const session = this.debugSession;
        const ui = this.debugUi;
        if (!session || !ui) {
            return;
        }

        ui.$status.text(this.debugStatusText(session)).toggleClass('is-error', session.error !== null);

        ui.$vars.empty();
        if (session.context === null) {
            ui.$vars.append($('<div/>', {'class': 'aaxis-flow-editor__debugger-empty', text: __('aaxis.ontology.flow_editor.debug_not_started')}));
        } else {
            // One line per variable; objects/arrays start collapsed (count preview) and expand.
            ui.$vars.append(renderVariablesList(session.context, session.truncated));
        }

        ui.$evalRun.prop('disabled', !this.canEvaluateDebug());
        this.renderDebugActions(session, ui.$actions);
    }

    /** The status after the sidebar's mode title: failure, running, finished or the current step. */
    private debugStatusText(session: NonNullable<typeof this.debugSession>): string {
        if (session.error !== null) {
            return ` — ${__('aaxis.ontology.flow_editor.debug_failed')}: ${session.error}`;
        }
        if (session.busy) {
            return ` — ${__('aaxis.ontology.flow_editor.debug_running')}`;
        }
        if (session.done) {
            return ` — ${__('aaxis.ontology.flow_editor.debug_finished')}`;
        }
        return session.statusLabel === '' ? '' : ` — ${session.statusLabel}`;
    }

    /** The sidebar's DWL evaluator runs against a settled context only. */
    private canEvaluateDebug(): boolean {
        const session = this.debugSession;
        if (session === null) {
            return false;
        }
        return session.context !== null && !session.busy;
    }

    /**
     * The sidebar's action buttons. Run Now only has the stop button; Debug shows ALL FIVE in
     * FIXED positions (VSCode order: continue, step over, step into, step out, stop) —
     * availability is enable/disable only, never show/hide, so a button can never shift under
     * the cursor between clicks. A finished session counting down to its auto-dismiss adds the
     * countdown bar and disables every button.
     */
    private renderDebugActions(session: NonNullable<typeof this.debugSession>, $actions: any): void {
        $actions.empty();
        const finished = session.done || session.error !== null;
        const autoClosing = session.autoClose !== null;
        if (session.mode === 'step') {
            $actions.append(...this.debugStepButtons(session, !session.busy && !finished && !autoClosing));
        }
        const $stop = debugIconButton(finished ? 'close' : 'cancel', 'stop', autoClosing);
        $stop.on('click', () => this.closeDebugSession());
        $actions.append($stop);
        if (session.autoClose !== null) {
            $actions.append(debugAutoCloseBar(session.autoClose));
        }
    }

    /** Run all / Next step (step over) / Step into / Step out, in that order. */
    private debugStepButtons(session: NonNullable<typeof this.debugSession>, stepping: boolean): any[] {
        // Step into applies only when the NEXT step invokes a subflow (Next step then steps
        // OVER it: the invoker runs atomically); Step out only inside a subflow frame.
        const nextIsInvoker = session.next !== null && (session.next.type === 'sub_flow' || session.next.type === 'foreach');
        const buttons = {
            runAll: debugIconButton('debug_run_all', 'continue', !stepping),
            next: debugIconButton('debug_next_step', 'over', !stepping),
            into: debugIconButton('debug_step_into', 'into', !stepping || !nextIsInvoker),
            out: debugIconButton('debug_step_out', 'out', !stepping || session.depth === 0)
        };
        // The button that started the in-flight request swaps its glyph for a spinner.
        if (session.busy) {
            buttons[spinnerButtonOf(session.busyAction)].empty()
                .append($('<span/>', {'class': 'fa fa-spinner fa-spin', 'aria-hidden': 'true'}));
        }
        buttons.runAll.on('click', () => this.debugAdvance(true, false));
        buttons.next.on('click', () => this.debugAdvance(false, false));
        buttons.into.on('click', () => this.debugAdvance(false, true));
        buttons.out.on('click', () => this.debugAdvance(false, false, true));
        return [buttons.runAll, buttons.next, buttons.into, buttons.out];
    }

    /**
     * One debugger tick: the next step, the rest of the run (runAll) or a descend into the
     * upcoming subflow (stepInto). The server owns the cursor — a STACK of frames — and answers
     * with the executed step, the frame it belongs to and a `transition`:
     *  'entered'/'reentered' bring the subflow's tab to the front (re-enter WIPES its marks —
     *  a new foreach iteration starts white with only the trigger green);
     *  'returned' comes home to the caller's tab, whose invoker step is only now marked.
     */
    private debugAdvance(runAll: boolean, stepInto: boolean, stepOut = false): void {
        const session = this.debugSession;
        if (!session || session.busy || session.done) {
            return;
        }
        session.busy = true;
        session.busyAction = debugBusyAction(runAll, stepInto, stepOut);
        session.error = null;
        session.pending = true;
        this.updateDebugger();

        apiFetch(routing.generate('aaxis_ontology_flow_debug_step'), 'POST', {
            flowId: this.flow?.id || null,
            steps: session.steps,
            links: session.links,
            input: session.input,
            // Only the HANDLE travels — the walk state (context + frame stack) stays server-side.
            contextKey: session.contextKey,
            runAll,
            stepInto,
            stepOut,
            // Read per request: a breakpoint added mid-session counts for the next Continue.
            breakpoints: this.debugBreakpointMap(session.homeIndex)
        }).then(res => {
            session.pending = false;
            if (this.debugSession !== session) {
                // The session was closed while this tick ran: the walk it left open is stopped
                // now (closing could not — the key arrives with this answer).
                if (res.ok && res.data?.success && !res.data.done && res.data.contextKey) {
                    sendDebugStop(String(res.data.contextKey));
                }
                return;
            }
            if (!res.ok || !res.data?.success) {
                // A failed step paints the canvas too: everything that ran stays green, the
                // failing tile turns red (the sidebar shows the error text).
                this.markExecutedDebugSteps(res.data?.executedIds || []);
                if (res.data?.failedStepId) {
                    this.markFailedDebugStep(String(res.data.failedStepId));
                }
                if (res.data?.subflowTrails?.length) {
                    this.visitSubflowTrails(res.data.subflowTrails, session);
                }
                throw new Error(res.data?.message || __('aaxis.ontology.flow_editor.debug_error'));
            }
            session.context = res.data.context ?? {};
            session.truncated = plainObject(res.data.truncated);
            session.contextKey = res.data.contextKey || null;
            session.index = Number(res.data.index);
            session.total = Number(res.data.total);
            session.done = Boolean(res.data.done);
            session.next = res.data.next || null;
            session.depth = Number(res.data.frame?.depth || 0);
            session.nextKey = debugFrameKey(res.data.frame);
            const frameName = res.data.frame?.flowName && res.data.frame.depth > 0
                ? `${res.data.frame.flowName}: `
                : '';
            const iteration = res.data.iteration !== null && res.data.iteration !== undefined
                ? ` [${__('aaxis.ontology.flow_editor.debug_iteration')} ${Number(res.data.iteration) + 1}]`
                : '';
            const paused = res.data.breakpoint
                ? ` — ${__('aaxis.ontology.flow_editor.debug_paused_at', {name: res.data.breakpoint.name})}`
                : '';
            session.statusLabel = `${frameName}${res.data.step.name} (${session.index + 1}/${session.total})${iteration}${paused}`;
            this.applyDebugTick(session, res.data);
            this.maybeStartDebugAutoClose();
        }).catch((err: Error) => {
            session.pending = false;
            if (this.debugSession === session) {
                session.error = err.message || __('aaxis.ontology.flow_editor.debug_error');
                this.paintDebugNext();
            }
        }).finally(() => {
            // A running subflow visit owns the busy flag; its finish() releases it.
            if (this.debugSession === session && !this.debugVisiting) {
                session.busy = false;
                this.updateDebugger();
            }
        });
    }

    /**
     * A CLEANLY finished session dismisses itself after the configured seconds (0 = never) —
     * a decreasing bar under the buttons counts it down; every button is disabled meanwhile.
     * Failed sessions stay open for inspection.
     */
    private maybeStartDebugAutoClose(): void {
        const session = this.debugSession;
        if (!session || !session.done || session.error !== null || session.autoClose || this.debugAutoCloseSeconds <= 0) {
            return;
        }
        const duration = this.debugAutoCloseSeconds * 1000;
        const deadline = Date.now() + duration;
        session.autoClose = {
            deadline,
            duration,
            timer: window.setInterval(() => {
                if (this.debugSession !== session || !session.autoClose) {
                    return;
                }
                const remaining = session.autoClose.deadline - Date.now();
                if (remaining <= 0) {
                    this.closeDebugSession();
                    return;
                }
                // Only the bar moves — no full re-render per tick.
                this.debugUi?.$actions
                    .find('[data-role="debug-autoclose-bar"]')
                    .css('width', `${(remaining / session.autoClose.duration) * 100}%`);
            }, 100)
        };
        this.updateDebugger();
    }

    /** Applies one tick's canvas effects: tab focus per frame, mark wipes, green marks, the orange next step. */
    private applyDebugTick(session: NonNullable<typeof this.debugSession>, data: any): void {
        const frame = data.frame || {flowId: null, flowName: null, depth: 0};
        const frameKey = debugFrameKey(frame);
        const ids: string[] = (data.executedIds || [String(data.step.id || '')]).map(String);

        // A Continue that ended inside a subflow (a breakpoint there): what it ran on the debugged
        // flow's own canvas is remembered for when the walk comes home.
        if (frameKey !== 'root' && Array.isArray(data.rootExecutedIds) && data.rootExecutedIds.length) {
            session.marksByFlow.root = Array.from(new Set([...(session.marksByFlow.root || []), ...data.rootExecutedIds.map(String)]));
        }
        const paint = (): void => {
            if ((data.transition === 'reentered' || data.transition === 'entered') && frame.innerId) {
                // A fresh iteration of an INNER flow — or a fresh RUN of it (the same inner flow
                // called a second time): only its box starts white again (the rest of the canvas
                // is its caller's).
                const box = this.stepById(String(frame.innerId));
                const wiped = new Set(box ? [box.id, ...this.innerMembers(box).map(c => c.id)] : []);
                this.steps.filter(s => wiped.has(s.id))
                    .forEach(s => s.el.classList.remove('is-debug-executed', 'is-debug-next', 'is-debug-failed'));
                session.marksByFlow[frameKey] = (session.marksByFlow[frameKey] || []).filter(id => !wiped.has(id));
            } else if (data.transition === 'reentered') {
                // A fresh iteration: the subflow canvas starts white again.
                this.clearDebugMarks();
                session.marksByFlow[frameKey] = [];
            }
            this.trackInnerRuns(session, frameKey, frame, data, ids);
            const running = session.innerRuns[frameKey] || {};
            // A running inner flow's box is NOT done yet: it stays out of the green marks.
            const done = ids.filter(id => !running[id]);
            session.marksByFlow[frameKey] = Array.from(new Set([...(session.marksByFlow[frameKey] || []), ...done]));
            this.markExecutedDebugSteps(done);
            this.paintInnerRuns(frameKey);
            this.paintDebugNext();
        };

        const targetTab = frameKey === 'root'
            ? Promise.resolve(session.homeIndex)
            : this.ensureFlowTab(Number(frame.flowId));
        void targetTab.then(index => {
            if (this.debugSession !== session || index === null) {
                paint();
                return;
            }
            if (this.activeTab !== index) {
                // Session-preserving switch; the fresh render then gets this frame's marks back.
                this.debugVisiting = true;
                try {
                    this.switchTab(index);
                } finally {
                    this.debugVisiting = false;
                }
                this.markExecutedDebugSteps(session.marksByFlow[frameKey] || []);
                if (frameKey === 'root' && session.failedId) {
                    this.markFailedDebugStep(session.failedId);
                }
                this.paintInnerRuns(frameKey);
            }
            paint();
            if (data.subflowTrails?.length) {
                if (data.transition === null && !data.breakpoint) {
                    // A stepped-OVER invoker: show where the subflow(s) went, then come home.
                    this.visitSubflowTrails(data.subflowTrails, session);
                } else {
                    // Step out ('returned' with trails): remember the subflow marks silently —
                    // revisiting that tab shows everything that ran, no animation.
                    (data.subflowTrails as Array<{flowId: number; executedIds: string[]}>).forEach(t => {
                        const key = String(t.flowId);
                        session.marksByFlow[key] = Array.from(new Set([...(session.marksByFlow[key] || []), ...t.executedIds.map(String)]));
                    });
                }
            }
        });
    }

    /**
     * Keeps track of the INNER FLOWS a debug walk is inside: the box the current frame runs in is
     * RUNNING (with its Foreach position) from the tick that enters it until its invoker (Call
     * Subflow / Foreach Loop) completes — the 'returned' tick, or an invoker stepped over or run
     * through in one go; then the box is done and turns green. A second call of the same inner
     * flow starts it over (orange again).
     */
    private trackInnerRuns(session: NonNullable<typeof this.debugSession>, frameKey: string, frame: any, data: any, ids: string[]): void {
        const runs = session.innerRuns[frameKey] ?? (session.innerRuns[frameKey] = {});
        // Invokers that completed in this tick: their inner flow ran to the end.
        ids.forEach(id => {
            const invoker = this.stepById(id);
            const box = invoker && (invoker.type === 'foreach' || invoker.type === 'sub_flow') ? invoker.config?.inner : null;
            // …unless the walk is still INSIDE that box (a Continue paused at a breakpoint there).
            if (box && String(frame.innerId || '') !== String(box)) {
                delete runs[String(box)];
                session.marksByFlow[frameKey] = Array.from(new Set([...(session.marksByFlow[frameKey] || []), String(box)]));
                this.stepById(String(box))?.el.classList.add('is-debug-executed');
            }
        });
        if (frame.innerId && !data.done && data.transition !== 'returned') {
            runs[String(frame.innerId)] = {
                itemVar: frame.itemVar ?? null,
                iteration: data.iteration ?? null,
                iterations: frame.iterations ?? null
            };
        }
    }

    /**
     * Paints the canvas's running inner flows: light orange, and — for a Foreach Loop's — the
     * flow variable and the running index centred inside the box's bottom edge.
     */
    private paintInnerRuns(frameKey: string): void {
        const runs = this.debugSession?.innerRuns[frameKey] || {};
        this.steps.filter(st => st.type === INNER_FLOW).forEach(box => {
            const run = runs[box.id];
            box.el.classList.toggle('is-debug-running', Boolean(run));
            if (run) {
                box.el.classList.remove('is-debug-executed');
            }
            let label = box.el.querySelector<HTMLElement>('[data-role="inner-progress"]');
            const text = run && run.itemVar !== null && run.iteration !== null
                ? __('aaxis.ontology.flow_editor.debug_inner_progress', {
                    variable: run.itemVar, index: run.iteration, position: run.iteration + 1, count: run.iterations ?? '?'
                })
                : '';
            if (text === '') {
                label?.remove();
                return;
            }
            if (!label) {
                label = document.createElement('span');
                label.className = 'aaxis-flow-editor__inner-progress';
                label.dataset.role = 'inner-progress';
                box.el.appendChild(label);
            }
            label.textContent = text;
        });
    }

    /**
     * The debug SUBFLOW VISIT: for each subflow the just-executed step ran, bring its tab to the
     * front (opening it when needed), paint the steps that executed inside it, dwell a moment —
     * then return to the flow being debugged and repaint its session marks (the tab switch
     * re-rendered the canvas). Tab switches keep the session alive via `debugVisiting`.
     */
    private visitSubflowTrails(trails: Array<{flowId: number; flowName?: string; executedIds: string[]}>, session: NonNullable<typeof this.debugSession>): void {
        if (this.debugVisiting || !trails.length) {
            return;
        }
        const homeIndex = session.homeIndex;
        this.debugVisiting = true;
        session.busy = true;
        session.busyAction = 'visit';
        this.updateDebugger();

        const finish = (): void => {
            if (this.tabs[homeIndex] && this.activeTab !== homeIndex) {
                this.switchTab(homeIndex);
            }
            this.debugVisiting = false;
            if (this.debugSession === session) {
                // The re-render dropped the DOM classes — repaint the home canvas's marks.
                this.markExecutedDebugSteps(session.marksByFlow['root'] || []);
                this.paintInnerRuns('root');
                if (session.failedId) {
                    this.markFailedDebugStep(session.failedId);
                }
                this.paintDebugNext();
                session.busy = false;
                session.busyAction = null;
                this.updateDebugger();
            } else {
                this.clearDebugMarks();
            }
        };
        const visitOne = (i: number): void => {
            if (i >= trails.length || this.debugSession !== session) {
                finish();
                return;
            }
            this.ensureFlowTab(trails[i].flowId).then(index => {
                if (this.debugSession !== session || index === null) {
                    if (index === null) {
                        visitOne(i + 1);
                        return;
                    }
                    finish();
                    return;
                }
                if (this.activeTab !== index) {
                    this.switchTab(index);
                }
                this.markExecutedDebugSteps(trails[i].executedIds || []);
                window.setTimeout(() => visitOne(i + 1), 1600);
            }).catch(() => visitOne(i + 1));
        };
        visitOne(0);
    }

    /**
     * The tab index showing the given flow — reusing an open tab, otherwise opening a new one
     * from the flow catalog. Null when the flow is unknown (deleted, or not listed).
     */
    private ensureFlowTab(flowId: number): Promise<number | null> {
        const already = this.tabs.findIndex(t => t.flow !== null && (t.flow as any).id === flowId);
        if (already >= 0) {
            return Promise.resolve(already);
        }
        return this.flowCatalog().then((data: {records?: FlowRecord[]}) => {
            const flow = (data.records || []).find(f => f.id === flowId);
            if (!flow || flow.type === 'native') {
                return null;
            }
            this.tabs.push({flow, design: null, savedState: null, invalidNames: flow.invalidSteps || []});
            this.renderTabs();
            return this.tabs.length - 1;
        }).catch(() => null);
    }

    /**
     * Run Now: the whole flow in ONE request. While it runs only the button spinner shows —
     * the sidebar appears when the run FINISHES, holding the final context (or the failure).
     */
    private runFullSession(): void {
        const session = this.debugSession;
        if (!session) {
            return;
        }
        session.busy = true;
        const $button = this.$el.find('[data-role="debug"]');
        const $spinner = $('<span/>', {'class': 'fa fa-spinner fa-spin aaxis-flow-editor__save-spinner', 'aria-hidden': 'true'});
        $button.prepend($spinner);

        apiFetch(routing.generate('aaxis_ontology_flow_debug'), 'POST', {
            // Writers stamp their upserts with this flow (null = never saved -> Manual fallback).
            flowId: this.flow?.id || null,
            steps: session.steps,
            links: session.links,
            input: session.input
        }).then(res => {
            if (this.debugSession !== session) {
                return;
            }
            if (!res.ok || !res.data?.success) {
                this.markExecutedDebugSteps(res.data?.executedIds || []);
                if (res.data?.failedStepId) {
                    this.markFailedDebugStep(String(res.data.failedStepId));
                }
                throw new Error(res.data?.message || __('aaxis.ontology.flow_editor.debug_error'));
            }
            session.context = res.data.output ?? {};
            session.truncated = plainObject(res.data.truncated);
            session.contextKey = res.data.contextKey || null;
            session.done = true;
            this.markExecutedDebugSteps(res.data.executedIds || []);
        }).catch((err: Error) => {
            if (this.debugSession === session) {
                session.error = err.message || __('aaxis.ontology.flow_editor.debug_error');
            }
        }).finally(() => {
            $spinner.remove();
            if (this.debugSession === session) {
                session.busy = false;
                this.buildDebugger();
                this.maybeStartDebugAutoClose();
            }
        });
    }

    /**
     * Evaluates the sidebar's DWL expression against the session's current variables; the result
     * (or the engine's error) opens in a modal.
     */
    private evaluateDebugExpression(): void {
        const session = this.debugSession;
        const ui = this.debugUi;
        if (!session || !ui || session.context === null) {
            return;
        }
        const expression = ui.evalField.value().trim();
        if (expression === '') {
            return;
        }
        ui.$evalRun.prop('disabled', true);
        apiFetch(routing.generate('aaxis_ontology_flow_debug_eval'), 'POST', {
            expression,
            contextKey: session.contextKey
        }).then(res => {
            const dialog = new Dialog({title: __('aaxis.ontology.flow_editor.debug_eval_label'), width: '640px'});
            const $content = dialog.open();
            if (!res.ok || !res.data?.success) {
                $content.append($('<p/>', {
                    'class': 'aaxis-debug-eval-error',
                    text: res.data?.message || __('aaxis.ontology.flow_editor.debug_error')
                }));
                return;
            }
            $content.append(renderJsonTree(res.data.output ?? null));
        }).catch(() => {
            messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.debug_error'));
        }).finally(() => {
            if (this.debugUi === ui) {
                ui.$evalRun.prop('disabled', !this.canEvaluateDebug());
            }
        });
    }

    /** Marks tiles as EXECUTED (light green) — marks accumulate over the session, never move away. */
    private markExecutedDebugSteps(stepIds: string[]): void {
        stepIds.forEach(id => this.steps.find(s => s.id === String(id))?.el.classList.add('is-debug-executed'));
    }

    /**
     * Paints the step the NEXT tick will execute (light orange) — only on the canvas of the frame
     * it belongs to, and never while a subflow visit shows another canvas. Without an upcoming
     * step (finished, failed, or the next tick returns from a subflow) no tile is orange.
     */
    private paintDebugNext(): void {
        this.steps.forEach(s => s.el.classList.remove('is-debug-next'));
        const session = this.debugSession;
        if (!session?.next || session.done || session.error !== null || this.debugVisiting) {
            return;
        }
        const canvasKey = this.activeTab === session.homeIndex ? 'root' : String((this.flow as any)?.id ?? '');
        if (canvasKey !== session.nextKey) {
            return;
        }
        this.steps.find(s => s.id === String(session.next!.id))?.el.classList.add('is-debug-next');
    }

    /** Marks the tile whose step FAILED (light red) — the sidebar carries the error text itself. */
    private markFailedDebugStep(stepId: string): void {
        const step = this.steps.find(s => s.id === String(stepId));
        if (step) {
            step.el.classList.add('is-debug-failed');
        }
        if (this.debugSession && !this.debugVisiting) {
            this.debugSession.failedId = String(stepId);
        }
    }

    /** Clears every executed/next/failed mark (session start and close). */
    private clearDebugMarks(): void {
        this.steps.forEach(s => s.el.classList.remove('is-debug-executed', 'is-debug-next', 'is-debug-failed', 'is-debug-running'));
        this.$el.find('[data-role="inner-progress"]').remove();
    }

    private closeDebugSession(): void {
        if (this.debugSession?.autoClose) {
            window.clearInterval(this.debugSession.autoClose.timer);
        }
        this.stopDebugRun(false);
        this.clearDebugMarks();
        this.$el.find('[data-role="debugger"]').prop('hidden', true).empty();
        this.debugSession = null;
        this.debugUi = null;
        this.syncDebugButtons();
        // The viewport regained the sidebar's width — the clamp keeps the toolbox consistent.
        this.clampToolboxIntoView();
        // A run caught meanwhile is debugged now; otherwise the trigger breakpoints re-arm.
        const pending = this.pendingCapture;
        this.pendingCapture = null;
        if (pending && !this.disposed) {
            this.debugCaughtRun(pending);
        } else {
            this.syncTriggerArms();
        }
    }

    /**
     * Tells the server a step-debug session is over, so its run gets a "debug-stop" event instead
     * of staying "running" until the inactivity sweep. Only an OPEN walk is stopped (Run Now ended
     * with its request; a finished or failed walk already closed its run — the server re-checks).
     * While a tick is in flight its answer sends the stop (it carries the newest key); a page
     * that is going away cannot wait for it, so `leaving` sends the known key at once.
     */
    private stopDebugRun(leaving: boolean): void {
        const session = this.debugSession;
        if (!session || session.mode !== 'step' || session.done || session.contextKey === null) {
            return;
        }
        if (session.pending && !leaving) {
            return;
        }
        sendDebugStop(session.contextKey, leaving);
    }

    // --- Persistence -----------------------------------------------------------

    /**
     * Saves EVERY tab holding unsaved changes, sequentially (parallel saves could race the
     * unique-name check). The active tab is stashed first so all tabs save from their stashed
     * design; each success updates the tab's flow/baseline in place — the canvas never reloads.
     * Failures (missing trigger, name taken, …) are flashed per tab, the rest still save.
     */
    private saveAll(onDone?: () => void): void {
        if (this.savingAll) {
            return;
        }
        this.stashActiveTab();
        const dirty = this.tabs.filter(tab => tab.design !== null && this.tabDirty(tab, false));
        if (!dirty.length) {
            onDone?.();
            return;
        }
        this.savingAll = true;
        const $saveAll = this.$el.find('[data-role="save-all"]');
        const $spinner = $('<span/>', {'class': 'fa fa-spinner fa-spin aaxis-flow-editor__save-spinner', 'aria-hidden': 'true'});
        $saveAll.prepend($spinner);
        this.syncDirty();

        let saved = 0;
        const saveOne = (i: number): Promise<void> => {
            if (i >= dirty.length) {
                return Promise.resolve();
            }
            const tab = dirty[i];
            const design = tab.design as any;
            if (!(design.steps || []).some((st: any) => this.isTriggerDef(st))) {
                messenger.notificationFlashMessage('error', `${this.tabTitle(tab, false)}: ${__('aaxis.ontology.flow_editor.trigger_required')}`);
                return saveOne(i + 1);
            }
            const url = tab.flow === null
                ? routing.generate('aaxis_ontology_flow_api_create')
                : routing.generate('aaxis_ontology_flow_api_update', {id: (tab.flow as any).id});
            return apiFetch(url, tab.flow === null ? 'POST' : 'PUT', {design}).then(res => {
                if (!res.ok || !res.data?.success) {
                    throw new Error(res.data?.message || __('aaxis.ontology.flow_editor.save_error'));
                }
                tab.flow = res.data.flow as FlowRecord;
                // A flow saved for the first time takes its in-memory breakpoints to storage.
                if (tab.breakpoints?.length && tab.flow?.id) {
                    this.writeBreakpoints(tab.flow.id, tab.breakpoints);
                }
                tab.savedState = JSON.stringify({design: tab.design});
                tab.invalidNames = res.data.flow?.invalidSteps || [];
                tab.fieldProblems = res.data.flow?.invalidFields && !Array.isArray(res.data.flow.invalidFields)
                    ? res.data.flow.invalidFields
                    : {};
                saved++;
            }).catch((err: Error) => {
                messenger.notificationFlashMessage('error', `${this.tabTitle(tab, false)}: ${err.message || __('aaxis.ontology.flow_editor.save_error')}`);
            }).then(() => saveOne(i + 1));
        };

        void saveOne(0).finally(() => {
            // Bring the LIVE canvas in line with its (possibly just-saved) tab entry.
            const active = this.tabs[this.activeTab];
            if (active) {
                this.flow = active.flow;
                if (active.savedState !== null) {
                    this.savedState = active.savedState;
                }
                this.applyInvalidStepNames(active.invalidNames, active.fieldProblems);
            }
            this.savingAll = false;
            $spinner.remove();
            if (saved > 0) {
                messenger.notificationFlashMessage('success', __('aaxis.ontology.flow_editor.saved_all', {count: saved}));
            }
            this.renderTabs();
            this.syncTabsUrl();
            this.syncDirty();
            onDone?.();
        });
    }

    private save(): void {
        // The trigger IS the flow's identity (name + enabled) — nothing to save without one.
        if (!this.findTrigger()) {
            messenger.notificationFlashMessage('error', __('aaxis.ontology.flow_editor.trigger_required'));
            return;
        }
        const url = this.flow === null
            ? routing.generate('aaxis_ontology_flow_api_create')
            : routing.generate('aaxis_ontology_flow_api_update', {id: this.flow.id});

        // Activity indicator: spinner inside the (disabled) Save button until the request settles.
        const $save = this.$el.find('[data-role="save"]');
        this.saving = true;
        $save.prop('disabled', true);
        const $spinner = $('<span/>', {'class': 'fa fa-spinner fa-spin aaxis-flow-editor__save-spinner', 'aria-hidden': 'true'});
        $save.prepend($spinner);
        // The design is the flow's one document; name, enabled and type are derived from it.
        apiFetch(url, this.flow === null ? 'POST' : 'PUT', {design: this.currentDesign()}).then(res => {
            if (!res.ok || !res.data?.success) {
                throw new Error(res.data?.message || __('aaxis.ontology.flow_editor.save_error'));
            }
            const created = this.flow === null;
            this.flow = res.data.flow as FlowRecord;
            if (this.tabs[this.activeTab]) {
                this.tabs[this.activeTab].flow = this.flow; // the tab now points at the saved flow
            }
            this.applyInvalidStepNames(res.data.flow?.invalidSteps || [], res.data.flow?.invalidFields);
            if (created && this.flow?.id) {
                // Refreshing after the first save must reopen THIS flow (and the other tabs).
                this.syncTabsUrl();
                this.persistBreakpoints(); // they were kept in memory while the flow had no id
            }
            messenger.notificationFlashMessage('success', __('aaxis.ontology.flow_editor.saved'));
            // Stay in the editor: the state is clean now (Save disabled, the cancel button
            // reads Close) until the next change.
            this.markSaved();
        }).catch((err: Error) => {
            messenger.notificationFlashMessage('error', err.message || __('aaxis.ontology.flow_editor.save_error'));
            this.syncDirty();
        }).finally(() => {
            this.saving = false;
            $spinner.remove();
            this.syncTabActions();
        });
    }

    // --- Settings catalogs (fetched once, kept in memory) ------------------------

    /**
     * Systems + entities for the step settings panel. Cached for the editor session: the panel is
     * opened repeatedly and the data barely changes while a flow is being drawn.
     *
     * A FAILED request is not cached — the field is reset so the next open retries, instead of the
     * panel being permanently broken by one hiccup. The caller keeps its own `.catch` for the
     * user-facing message.
     */
    private entityCatalog(): Promise<any> {
        this.catalogEntities ??= fetch(routing.generate('aaxis_ontology_entity_list'), {credentials: 'same-origin'})
            .then(r => r.json())
            .catch((err: any) => {
                this.catalogEntities = null;
                throw err;
            });

        return this.catalogEntities;
    }

    /** Connectors for the reader/writer panel. Same caching contract as {@see entityCatalog}. */
    private connectorCatalog(): Promise<any> {
        this.catalogConnectors ??= fetch(routing.generate('aaxis_ontology_connector_list'), {credentials: 'same-origin'})
            .then(r => r.json())
            .catch((err: any) => {
                this.catalogConnectors = null;
                throw err;
            });

        return this.catalogConnectors;
    }

    /** Flows for the Call Subflow picker. Same caching contract as the other catalogs. */
    private flowCatalog(): Promise<any> {
        this.catalogFlows ??= fetch(routing.generate('aaxis_ontology_flow_list'), {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: any) => {
                // A synchronous copy for consumers that cannot await (context menus).
                this.catalogFlowRecords = data?.records || [];
                return data;
            })
            .catch((err: any) => {
                this.catalogFlows = null;
                throw err;
            });

        return this.catalogFlows;
    }

    /** The "Invoke PHP" class type-ahead: every app-namespace service class (cached). */
    private phpClasses(): Promise<string[]> {
        this.catalogPhpClasses ??= fetch(routing.generate('aaxis_ontology_flow_php_classes'), {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: {classes?: string[]}) => data.classes || [])
            .catch((err: any) => {
                this.catalogPhpClasses = null;
                throw err;
            });

        return this.catalogPhpClasses;
    }

    /** The queues + topics of the Message Queue trigger / Queue Message step. Same caching contract as {@see entityCatalog}. */
    private mqCatalog(): Promise<MqCatalog> {
        this.catalogMq ??= fetch(routing.generate('aaxis_ontology_flow_mq_catalog'), {credentials: 'same-origin'})
            .then(r => r.json())
            .then((data: Partial<MqCatalog>) => ({queues: data.queues || [], topics: data.topics || []}))
            .catch((err: any) => {
                this.catalogMq = null;
                throw err;
            });

        return this.catalogMq;
    }

    /** One class's public methods + parameter shapes (cached per class). */
    private phpMethods(className: string): Promise<Array<{name: string; params: Array<{name: string; type: string; required: boolean}>}>> {
        this.phpMethodsCache[className] ??= fetch(
            routing.generate('aaxis_ontology_flow_php_methods') + '?class=' + encodeURIComponent(className),
            {credentials: 'same-origin'}
        )
            .then(r => r.json())
            .then((data: {methods?: any[]}) => data.methods || [])
            .catch((err: any) => {
                delete this.phpMethodsCache[className];
                throw err;
            });

        return this.phpMethodsCache[className];
    }

    /**
     * Warms both catalogs right after the editor loads, so even the FIRST settings panel opens
     * without waiting on the network. Fire and forget: a failure here just leaves the cache empty
     * and the real error surfaces (and retries) when a panel is actually opened.
     */
    private prefetchCatalogs(): void {
        this.entityCatalog().catch(() => undefined);
        this.connectorCatalog().catch(() => undefined);
        // Subflow names arrive with the catalog: the name glyphs need them.
        this.flowCatalog().then(() => this.scheduleRedraw()).catch(() => undefined);
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        // Leaving the editor: its trigger breakpoints stop catching real runs.
        if (this.armTimer !== null) {
            window.clearInterval(this.armTimer);
            this.armTimer = null;
        }
        this.armTokens.forEach((token, flowId) => {
            apiFetch(routing.generate('aaxis_ontology_flow_debug_disarm', {id: flowId}), 'POST', {token}, true).catch(() => undefined);
        });
        this.armTokens.clear();
        this.$el.off('.aaxisFlowEditor');
        $(document).off('.aaxisFlowClipboard');
        if (this.ghostDrag) {
            // el is null while a toolbox drag is armed but has not passed the drag threshold.
            this.ghostDrag.el?.remove();
            this.ghostDrag.preview?.spot?.remove();
            this.ghostDrag = null;
        }
        if (this.linkDrag) {
            this.linkDrag.path.remove();
            this.linkDrag = null;
        }
        if (this.marqueeDrag) {
            this.marqueeDrag.el.remove();
            this.marqueeDrag = null;
        }
        this.closeContextMenu();
        this.closeSplitMenu();
        this.panelDrag = null;
        this.stepDrag = null;
        $(window).off('resize.aaxisFlowEditor');
        $(window).off('beforeunload.aaxisFlowEditor');
        $(window).off('pagehide.aaxisFlowEditor');
        // Leaving the editor in the app (navigation disposes it) ends an open debug session.
        this.stopDebugRun(true);
        pageStateChecker.removeChecker(this.dirtyChecker);
        mediator.off('openLink:before', this.onOpenLinkBefore);
        mediator.off('page:beforeRefresh', this.onBeforeRefresh);
        mediator.off('page:afterChange', this.onPageAfterChange);
        window.removeEventListener('pointermove', this.onPointerMove);
        window.removeEventListener('pointerup', this.onPointerUp);
        window.removeEventListener('pointercancel', this.onPointerCancel);
        super.dispose();
    }
}

export default OntologyFlowEditorComponent;
