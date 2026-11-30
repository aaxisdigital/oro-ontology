<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\FlowDesign;
use PHPUnit\Framework\TestCase;

class FlowDesignTest extends TestCase
{
    public function testAVersionTwoDesignIsSplitIntoDefinitionsAndLayout(): void
    {
        $upgraded = FlowDesign::upgrade([
            'version' => 2,
            'steps' => [
                ['id' => 'a', 'type' => 'choice', 'name' => 'Gate', 'x' => 10, 'y' => 20, 'config' => ['expression' => 'x'], 'inSide' => 'north', 'outSides' => ['south', 'east']],
                ['id' => 'b', 'type' => 'logger', 'name' => 'Log', 'x' => 170, 'y' => 20, 'config' => null],
                'junk',
            ],
            'links' => [['from' => 'a', 'fromPort' => 0, 'to' => 'b']],
            'toolbox' => ['x' => 1, 'y' => 2, 'visible' => true],
        ]);

        self::assertSame([
            'version' => 3,
            'steps' => [
                ['id' => 'a', 'type' => 'choice', 'name' => 'Gate', 'config' => ['expression' => 'x']],
                ['id' => 'b', 'type' => 'logger', 'name' => 'Log', 'config' => null],
                'junk',
            ],
            'links' => [['from' => 'a', 'fromPort' => 0, 'to' => 'b']],
            'start' => null,
            'layout' => [
                'a' => ['x' => 10, 'y' => 20, 'inSide' => 'north', 'outSides' => ['south', 'east']],
                'b' => ['x' => 170, 'y' => 20],
            ],
        ], $upgraded);
    }

    public function testAMissingDesignIsBuiltFromLegacySteps(): void
    {
        self::assertSame([
            'version' => 3,
            'steps' => [['id' => 'step-1', 'type' => 'cron', 'name' => 'N', 'config' => null], ['id' => 'step-3', 'type' => 'logger', 'name' => 'L']],
            'links' => [],
            'start' => null,
            'layout' => ['step-1' => ['x' => 40, 'y' => 0], 'step-3' => ['x' => 0, 'y' => 0]],
        ], FlowDesign::upgrade(null, [['type' => 'cron', 'name' => 'N', 'x' => 40, 'y' => 0, 'config' => null], 'junk', ['type' => 'logger', 'name' => 'L']]));
        self::assertNull(FlowDesign::upgrade(null));
        self::assertNull(FlowDesign::upgrade(null, []));
    }

    public function testCurrentAndUnreadableDesignsAreLeftAlone(): void
    {
        $current = ['version' => 3, 'steps' => [], 'links' => [], 'start' => null, 'layout' => []];

        self::assertSame($current, FlowDesign::upgrade($current));
        self::assertSame(['version' => 2], FlowDesign::upgrade(['version' => 2]));
        self::assertSame('canvas', FlowDesign::upgrade('canvas'));
    }

    public function testStepsAreTheDefinitionsOfAnyReadableDesign(): void
    {
        self::assertSame([['id' => 'a', 'type' => 'cron', 'name' => 'N']], FlowDesign::steps([
            'version' => 2, 'steps' => [['id' => 'a', 'type' => 'cron', 'name' => 'N', 'x' => 0, 'y' => 0]],
        ]));
        self::assertNull(FlowDesign::steps(['version' => 3, 'steps' => [], 'layout' => []]));
        self::assertNull(FlowDesign::steps(null));
        self::assertNull(FlowDesign::steps('x'));
    }

    /**
     * @dataProvider problems
     */
    public function testProblemsWithTheStoredShape(mixed $design, ?string $problem): void
    {
        self::assertSame($problem, FlowDesign::problem($design));
    }

    public static function problems(): array
    {
        $ok = [
            'version' => 3,
            'steps' => [['id' => 'a', 'type' => 'cron', 'name' => 'N'], ['id' => 'b', 'type' => 'logger', 'name' => 'L']],
            'links' => [['from' => 'a', 'fromPort' => 0, 'to' => 'b']],
            'start' => null,
            'layout' => ['a' => ['x' => 0, 'y' => 0], 'b' => ['x' => 160, 'y' => '0']],
        ];

        return [
            'valid' => [$ok, null],
            'empty' => [['version' => 3, 'steps' => [], 'layout' => []], null],
            'start at a step' => [['start' => 'b'] + $ok, null],
            'not an object' => ['x', 'Invalid design.'],
            'old version' => [['version' => 2] + $ok, 'Invalid design.'],
            'steps not a list' => [['steps' => ['a' => []]] + $ok, 'Invalid design.'],
            'a step without an id' => [['steps' => [['type' => 'cron']]] + $ok, 'Invalid design: every step needs its own id.'],
            'a repeated id' => [['steps' => [['id' => 'a'], ['id' => 'a']]] + $ok, 'Invalid design: every step needs its own id.'],
            'a link to nowhere' => [['links' => [['from' => 'a', 'fromPort' => 0, 'to' => 'z']]] + $ok, 'Invalid design: links.'],
            'a link port that is not an int' => [['links' => [['from' => 'a', 'fromPort' => '0', 'to' => 'b']]] + $ok, 'Invalid design: links.'],
            'links not a list' => [['links' => 'x'] + $ok, 'Invalid design: links.'],
            'start at nothing' => [['start' => 'z'] + $ok, 'Invalid design: start.'],
            'no layout' => [['layout' => null] + $ok, 'Invalid design: layout.'],
            'layout as a list' => [['layout' => [['x' => 0, 'y' => 0]]] + $ok, 'Invalid design: layout.'],
            'a step without a position' => [['layout' => ['a' => ['x' => 0, 'y' => 0]]] + $ok, 'Invalid design: every step needs a position.'],
            'a position that is not a number' => [['layout' => ['a' => ['x' => 'left', 'y' => 0], 'b' => ['x' => 0, 'y' => 0]]] + $ok, 'Invalid design: every step needs a position.'],
            'the layout of an unknown step' => [['layout' => $ok['layout'] + ['z' => ['x' => 0, 'y' => 0]]] + $ok, 'Invalid design: layout of an unknown step.'],
        ];
    }
}
