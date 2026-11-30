<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyFlow;

/**
 * The stored shape of a flow — ONE document (the `design` column), each step defined once:
 *
 *     {
 *       "version": 3,
 *       "steps":  [{"id", "type", "name", "config"}],         // what the flow IS
 *       "links":  [{"from", "fromPort", "to"}],                // step ids
 *       "start":  "<step id>" | null,                          // triggerless subflow entry
 *       "layout": {"<step id>": {"x", "y", "inSide"?, "outSides"?}}   // how it is DRAWN
 *     }
 *
 * Nothing about the canvas lives in a step definition, and nothing but the canvas lives in
 * `layout`, keyed by step id. Before v3 the definition was stored twice — the `steps` column
 * ([{type, name, x, y, config}]) and the design's steps (id, positions and anchor sides INLINE) —
 * and v1_21 converted every stored flow and history row ({@see upgrade}).
 *
 * Runners and the executor read `steps` + `links` exactly as before (ids, types, names, configs),
 * so they never cared about the change.
 */
final class FlowDesign
{
    public const int VERSION = OntologyFlow::DESIGN_VERSION;

    /** What a v2 step carried INLINE that now lives in `layout`. */
    private const array LAYOUT_KEYS = ['x', 'y', 'inSide', 'outSides'];

    /**
     * The design in the current shape:
     * - v2 (positions and anchor sides inside each step; maybe an obsolete `toolbox`) is split into
     *   definitions + layout;
     * - no design but a legacy step list ([{type, name, x, y, config}], flows saved before designs
     *   existed) is built from that list, with generated ids and no links;
     * - anything else is returned untouched — a v3 design, or something unreadable the editor
     *   reports as corrupted.
     */
    public static function upgrade(mixed $design, mixed $legacySteps = null): mixed
    {
        if ($design === null) {
            return \is_array($legacySteps) && $legacySteps !== [] ? self::fromLegacySteps($legacySteps) : null;
        }
        if (!\is_array($design) || ($design['version'] ?? null) !== 2 || !\is_array($design['steps'] ?? null)) {
            return $design;
        }

        $steps = [];
        $layout = [];
        foreach ($design['steps'] as $step) {
            if (!\is_array($step)) {
                $steps[] = $step; // malformed: kept, so the editor still refuses it
                continue;
            }
            $steps[] = array_diff_key($step, array_flip(self::LAYOUT_KEYS));
            if (\is_string($step['id'] ?? null)) {
                $layout[$step['id']] = array_intersect_key($step, array_flip(self::LAYOUT_KEYS));
            }
        }

        return [
            'version' => self::VERSION,
            'steps' => $steps,
            'links' => $design['links'] ?? [],
            'start' => $design['start'] ?? null,
            'layout' => $layout,
        ];
    }

    /**
     * The step definitions ([{id, type, name, config}]) — what the server reasons about: names,
     * types, configs (validation, the flow's type/trigger/enabled, its name). Null when there are
     * none.
     *
     * @return array<int, mixed>|null
     */
    public static function steps(mixed $design): ?array
    {
        $design = self::upgrade($design);
        if (!\is_array($design) || !\is_array($design['steps'] ?? null) || $design['steps'] === []) {
            return null;
        }

        return array_values($design['steps']);
    }

    /**
     * Why a design cannot be stored, or null when it can. Checks the SHAPE the editor needs to
     * open it again: version, unique step ids, links and the start marker pointing at steps, and
     * a position for every step. Step types, names and configs are the step validator's job.
     */
    public static function problem(mixed $design): ?string
    {
        if (!\is_array($design) || ($design['version'] ?? null) !== self::VERSION
            || !\is_array($design['steps'] ?? null) || !array_is_list($design['steps'])
        ) {
            return 'Invalid design.';
        }
        $ids = [];
        foreach ($design['steps'] as $step) {
            $id = \is_array($step) ? ($step['id'] ?? null) : null;
            if (!\is_string($id) || $id === '' || isset($ids[$id])) {
                return 'Invalid design: every step needs its own id.';
            }
            $ids[$id] = true;
        }

        return self::linksProblem($design, $ids) ?? self::layoutProblem($design['layout'] ?? null, $ids);
    }

    /**
     * @param array<string, mixed> $design
     * @param array<string, true>  $ids
     */
    private static function linksProblem(array $design, array $ids): ?string
    {
        $links = $design['links'] ?? [];
        if (!\is_array($links) || !array_is_list($links)) {
            return 'Invalid design: links.';
        }
        foreach ($links as $link) {
            if (!\is_array($link) || !isset($ids[$link['from'] ?? null], $ids[$link['to'] ?? null])
                || !\is_int($link['fromPort'] ?? null) || $link['fromPort'] < 0
            ) {
                return 'Invalid design: links.';
            }
        }
        $start = $design['start'] ?? null;

        return $start === null || (\is_string($start) && isset($ids[$start])) ? null : 'Invalid design: start.';
    }

    /**
     * @param array<string, true> $ids
     */
    private static function layoutProblem(mixed $layout, array $ids): ?string
    {
        // An empty JSON object decodes to [] — fine for a flow without steps.
        if (!\is_array($layout) || ($layout !== [] && array_is_list($layout))) {
            return 'Invalid design: layout.';
        }
        foreach (array_keys($ids) as $id) {
            $place = $layout[$id] ?? null;
            if (!\is_array($place) || !is_numeric($place['x'] ?? null) || !is_numeric($place['y'] ?? null)) {
                return 'Invalid design: every step needs a position.';
            }
        }

        return array_diff_key($layout, $ids) === [] ? null : 'Invalid design: layout of an unknown step.';
    }

    /**
     * @param array<int, mixed> $legacySteps
     *
     * @return array<string, mixed>
     */
    private static function fromLegacySteps(array $legacySteps): array
    {
        $steps = [];
        $layout = [];
        foreach (array_values($legacySteps) as $index => $step) {
            if (!\is_array($step)) {
                continue;
            }
            $id = 'step-' . ($index + 1);
            $steps[] = ['id' => $id] + array_diff_key($step, array_flip(self::LAYOUT_KEYS));
            $layout[$id] = ['x' => (int) ($step['x'] ?? 0), 'y' => (int) ($step['y'] ?? 0)];
        }

        return ['version' => self::VERSION, 'steps' => $steps, 'links' => [], 'start' => null, 'layout' => $layout];
    }
}
