<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use PHPUnit\Framework\TestCase;

class FlowRunChainTest extends TestCase
{
    public function testTheChainIsTheInheritedFlowsThenTheRunningOnesEachOnce(): void
    {
        $chain = new FlowRunChain();
        $chain->enter(5);

        $seen = $chain->inherit([3, 5], static function () use ($chain): array {
            $chain->enter(8);
            $current = $chain->current();
            $chain->leave(8);

            return $current;
        });

        self::assertSame([3, 5, 8], $seen);
        self::assertSame([5], $chain->current());
        $chain->leave(5);
        self::assertSame([], $chain->current());
    }

    public function testTheInheritedChainIsRestoredWhenTheRunThrows(): void
    {
        $chain = new FlowRunChain();
        try {
            $chain->inherit([1], static fn () => throw new \RuntimeException('x'));
        } catch (\RuntimeException) {
        }

        self::assertSame([], $chain->current());
    }

    public function testUnsavedFlowsAreNotRecordedAndLeaveDropsOneEntry(): void
    {
        $chain = new FlowRunChain();
        $chain->enter(null);
        $chain->enter(0);
        $chain->enter(4);
        $chain->enter(4);
        $chain->leave(null);
        $chain->leave(4);

        self::assertSame([4], $chain->current());
    }

    /**
     * @dataProvider raw
     */
    public function testParse(mixed $raw, array $ids): void
    {
        self::assertSame($ids, FlowRunChain::parse($raw));
    }

    public static function raw(): array
    {
        return [
            'property' => ['12, 7,12', [12, 7]],
            'list' => [[3, '4', 0, -1, 'x', 2.5], [3, 4]],
            'empty property' => ['', []],
            'nothing' => [null, []],
        ];
    }

    public function testFormatAndAllows(): void
    {
        self::assertSame('1,2', FlowRunChain::format([1, 2, 2]));
        self::assertTrue(FlowRunChain::allows([1, 2], 3));
        self::assertFalse(FlowRunChain::allows([1, 2], 2));
        self::assertFalse(FlowRunChain::allows(range(1, FlowRunChain::MAX_DEPTH), 99));
    }
}
