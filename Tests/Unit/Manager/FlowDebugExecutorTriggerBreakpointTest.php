<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Exception\FlowDebugTrapped;

/**
 * A trigger breakpoint: the next REAL run of an armed flow does not execute — it is handed to the
 * editor's debugger.
 */
class FlowDebugExecutorTriggerBreakpointTest extends FlowDebugExecutorTestCase
{
    private function runAs(string $trigger, array $input = [], ?\Aaxis\Bundle\OntologyBundle\Entity\OntologyFlow $flow = null): array
    {
        return $this->executor->execute(
            [self::step('t', 'cron'), self::step('d', 'dwl_transform', ['code' => '1', 'destination' => 'one'])],
            [self::link('t', 'd')],
            $input,
            $flow ?? $this->savedFlow(9, 'Nightly'),
            null,
            null,
            ['trigger' => $trigger]
        );
    }

    public function testACaughtRealRunDoesNotExecuteButCountsAsHavingRun(): void
    {
        $this->trapArmed = true;
        $flow = $this->savedFlow(9, 'Nightly');
        $this->em->expects(self::exactly(2))->method('flush');

        try {
            $this->runAs('endpoint', ['body' => ['id' => 1]], $flow);
            self::fail('the run should have been handed to the debugger');
        } catch (FlowDebugTrapped $e) {
            self::assertSame('The run of flow "Nightly" was handed to the debugger.', $e->getMessage());
        }

        self::assertSame([[9, 'endpoint', ['body' => ['id' => 1]]]], $this->trapClaims);
        self::assertSame([], $this->events); // nothing ran: no flow-start, no step
        self::assertNotNull($flow->getLastExecuted());
        self::assertNotNull($flow->getLastFinished());
        self::assertSame([], $this->chain->current());
    }

    public function testItStopsOnlyOnce(): void
    {
        $this->trapArmed = true;
        try {
            $this->runAs('schedule');
        } catch (FlowDebugTrapped) {
        }

        self::assertSame(1, $this->runAs('schedule')['one']);
    }

    public function testAnUnarmedFlowRunsAsAlways(): void
    {
        self::assertSame(1, $this->runAs('message_queue', ['payload' => []])['one']);
        self::assertSame([[9, 'message_queue', ['payload' => []]]], $this->trapClaims);
    }

    /**
     * @dataProvider uncaught
     */
    public function testDebugRunsSubflowsAndUnsavedFlowsAreNeverOfferedToTheTrap(string $trigger, bool $saved): void
    {
        $this->trapArmed = true;

        $this->executor->execute([self::step('t', 'cron')], [], [], $saved ? $this->savedFlow(9, 'F') : null, null, null, ['trigger' => $trigger]);

        self::assertSame([], $this->trapClaims);
        self::assertTrue($this->trapArmed); // still armed for a real run
    }

    public static function uncaught(): array
    {
        return [
            'a manual debug run' => ['debug', true],
            'an unsaved real run' => ['schedule', false],
        ];
    }
}
