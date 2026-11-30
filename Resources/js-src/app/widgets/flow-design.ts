/**
 * The stored flow document (`design`, version 3) — each step DEFINED once, its drawing kept apart:
 *
 *     {version: 3,
 *      steps:  [{id, type, name, config}],                    // what the flow IS
 *      links:  [{from, fromPort, to}],
 *      start:  <step id> | null,
 *      layout: {<step id>: {x, y, inSide?, outSides?}}}       // how it is DRAWN
 *
 * Mirrors Manager/FlowDesign.php (keep the two in step). Version 2 carried positions and anchor
 * sides INSIDE each step (and a separate `steps` copy beside the design); it is still read.
 */

/** What a version-2 step carried inline that now lives in `layout`. */
const LAYOUT_KEYS = ['x', 'y', 'inSide', 'outSides'];

const isObject = (value: any): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A version-2 design in the current shape (positions and anchor sides moved into `layout`; an
 * obsolete `toolbox` dropped). Anything else comes back untouched — the editor's own validation
 * decides whether it is readable.
 */
export function upgradeDesign(design: any): any {
    if (!isObject(design) || design.version !== 2 || !Array.isArray(design.steps)) {
        return design;
    }
    const layout: Record<string, any> = {};
    const steps = design.steps.map((step: any) => {
        if (!isObject(step)) {
            return step;
        }
        const definition: Record<string, any> = {};
        const place: Record<string, any> = {};
        Object.keys(step).forEach(key => {
            (LAYOUT_KEYS.includes(key) ? place : definition)[key] = step[key];
        });
        if (typeof step.id === 'string') {
            layout[step.id] = place;
        }
        return definition;
    });
    return {version: 3, steps, links: design.links ?? [], start: design.start ?? null, layout};
}

/**
 * The steps of a version-3 design with their layout merged back in — the flat shape the canvas
 * builds tiles from — or null when the layout is not an object (an empty JSON object may arrive
 * as []). A step without a layout entry comes back without x/y, for the caller to refuse.
 */
export function placedSteps(design: any): any[] | null {
    const layout = Array.isArray(design.layout) && design.layout.length === 0 ? {} : design.layout;
    if (!isObject(layout) || !Array.isArray(design.steps)) {
        return null;
    }
    return design.steps.map((step: any) => {
        const place = isObject(step) && typeof step.id === 'string' ? layout[step.id] : null;
        if (!isObject(place)) {
            return step;
        }
        // Only layout keys — a layout entry never overrides what the step IS.
        const merged = {...step};
        LAYOUT_KEYS.filter(key => key in place).forEach(key => {
            merged[key] = place[key];
        });
        return merged;
    });
}
