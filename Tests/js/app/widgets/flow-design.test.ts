import {describe, expect, it} from 'vitest';
import {placedSteps, upgradeDesign} from '../../../../Resources/js-src/app/widgets/flow-design';

describe('flow-design', () => {
    it('moves a version-2 step\'s position and anchor sides into the layout, dropping the old toolbox', () => {
        expect(upgradeDesign({
            version: 2,
            steps: [{id: 'a', type: 'choice', name: 'Gate', x: 10, y: 20, config: null, inSide: 'north', outSides: ['south', 'east']}, 'junk'],
            links: [{from: 'a', fromPort: 0, to: 'a'}],
            toolbox: {x: 1}
        })).toEqual({
            version: 3,
            steps: [{id: 'a', type: 'choice', name: 'Gate', config: null}, 'junk'],
            links: [{from: 'a', fromPort: 0, to: 'a'}],
            start: null,
            layout: {a: {x: 10, y: 20, inSide: 'north', outSides: ['south', 'east']}}
        });
    });

    it('leaves current and unreadable designs alone', () => {
        const current = {version: 3, steps: [], links: [], start: null, layout: {}};
        expect(upgradeDesign(current)).toBe(current);
        expect(upgradeDesign({version: 2, steps: {}})).toEqual({version: 2, steps: {}});
        expect(upgradeDesign('x')).toBe('x');
        expect(upgradeDesign(null)).toBeNull();
    });

    it('merges only layout keys back into each step', () => {
        expect(placedSteps({
            steps: [{id: 'a', type: 'logger', name: 'L'}, {id: 'b', type: 'logger', name: 'M'}, null],
            layout: {a: {x: 1, y: 2, type: 'cron', inSide: 'north'}}
        })).toEqual([{id: 'a', type: 'logger', name: 'L', x: 1, y: 2, inSide: 'north'}, {id: 'b', type: 'logger', name: 'M'}, null]);
    });

    it('takes an empty JSON object that arrived as [] and refuses any other non-object layout', () => {
        expect(placedSteps({steps: [], layout: []})).toEqual([]);
        expect(placedSteps({steps: [], layout: [1]})).toBeNull();
        expect(placedSteps({steps: []})).toBeNull();
        expect(placedSteps({steps: 'x', layout: {}})).toBeNull();
    });
});
