<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Async;

use Aaxis\Bundle\OntologyBundle\Async\OntologyFlowTriggerProcessor;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyFlow;
use Aaxis\Bundle\OntologyBundle\Manager\FlowDebugExecutor;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Doctrine\Persistence\ManagerRegistry;
use Doctrine\Persistence\ObjectRepository;
use Oro\Component\MessageQueue\Consumption\MessageProcessorInterface;
use Oro\Component\MessageQueue\Transport\MessageInterface;
use Oro\Component\MessageQueue\Transport\SessionInterface;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

class OntologyFlowTriggerProcessorTest extends TestCase
{
    private FlowDebugExecutor&MockObject $executor;
    private LoggerInterface&MockObject $logger;
    private FlowRunChain $chain;
    private ?OntologyFlow $flow = null;
    private OntologyFlowTriggerProcessor $processor;

    protected function setUp(): void
    {
        $repository = $this->createMock(ObjectRepository::class);
        $repository->method('find')->willReturnCallback(fn (): ?OntologyFlow => $this->flow);
        $doctrine = $this->createMock(ManagerRegistry::class);
        $doctrine->method('getRepository')->with(OntologyFlow::class)->willReturn($repository);
        $this->executor = $this->createMock(FlowDebugExecutor::class);
        $this->logger = $this->createMock(LoggerInterface::class);
        $this->chain = new FlowRunChain();
        $this->processor = new OntologyFlowTriggerProcessor($doctrine, $this->executor, $this->chain, $this->logger);
    }

    private function flow(string $trigger = 'message_queue', bool $enabled = true): OntologyFlow
    {
        $design = ['steps' => [
            ['id' => 't', 'type' => $trigger, 'name' => 'inbox', 'config' => ['enabled' => $enabled, 'topic' => 'x']],
            ['id' => 'l', 'type' => 'logger', 'name' => 'log', 'config' => ['message' => 'hi']],
        ], 'links' => [['from' => 't', 'to' => 'l']]];
        $flow = (new OntologyFlow())->setName('F')->setType(OntologyFlow::TYPE_FLOW)->setEnabled($enabled)
            ->setTriggerType($trigger)->setDesign($design);
        (new \ReflectionProperty(OntologyFlow::class, 'id'))->setValue($flow, 9);

        return $this->flow = $flow;
    }

    private function process(mixed $body): string
    {
        $message = $this->createMock(MessageInterface::class);
        $message->method('getBody')->willReturn($body);

        return $this->processor->process($message, $this->createMock(SessionInterface::class));
    }

    public function testRunsTheFlowWithThePayloadAndTheChainItCameFrom(): void
    {
        $flow = $this->flow();
        $chainDuringRun = null;
        $this->executor->expects(self::once())->method('execute')
            ->with(
                self::callback(static fn (array $steps): bool => array_column($steps, 'id') === ['t', 'l']),
                [['from' => 't', 'fromPort' => 0, 'to' => 'l']],
                ['payload' => ['id' => 3]],
                $flow,
                null,
                null,
                ['trigger' => 'message_queue']
            )
            ->willReturnCallback(function () use (&$chainDuringRun): array {
                $chainDuringRun = $this->chain->current();

                return [];
            });

        self::assertSame(MessageProcessorInterface::ACK, $this->process(['flow_id' => 9, 'trigger' => 'message_queue', 'payload' => ['id' => 3], 'chain' => [2]]));
        self::assertSame([2], $chainDuringRun);
        self::assertSame([], $this->chain->current());
    }

    /**
     * @dataProvider stale
     */
    public function testAFlowThatNoLongerListensIsSkipped(?string $trigger, bool $enabled, string $sent): void
    {
        if ($trigger !== null) {
            $this->flow($trigger, $enabled);
        }
        $this->executor->expects(self::never())->method('execute');

        self::assertSame(MessageProcessorInterface::ACK, $this->process(['flow_id' => 9, 'trigger' => $sent]));
    }

    public static function stale(): array
    {
        return [
            'deleted' => [null, true, 'message_queue'],
            'switched off' => ['message_queue', false, 'message_queue'],
            'another trigger now' => ['entity_change', true, 'message_queue'],
        ];
    }

    public function testAFailedRunIsLoggedAndAcknowledged(): void
    {
        $this->flow('entity_change');
        $this->executor->method('execute')->willThrowException(new \RuntimeException('step broke'));
        $this->logger->expects(self::once())->method('error')->with(self::stringContains('step broke'));

        self::assertSame(MessageProcessorInterface::ACK, $this->process(['flow_id' => 9, 'trigger' => 'entity_change']));
        self::assertSame([], $this->chain->current());
    }

    public function testARunATriggerBreakpointCaughtIsAcknowledged(): void
    {
        $this->flow();
        $this->executor->method('execute')->willThrowException(new \Aaxis\Bundle\OntologyBundle\Exception\FlowDebugTrapped('F'));
        $this->logger->expects(self::never())->method('error');
        $this->logger->expects(self::once())->method('info')->with(self::stringContains('handed to the debugger'));

        self::assertSame(MessageProcessorInterface::ACK, $this->process(['flow_id' => 9, 'trigger' => 'message_queue']));
    }

    public function testAMalformedMessageIsRejected(): void
    {
        self::assertSame(MessageProcessorInterface::REJECT, $this->process(['trigger' => 'message_queue']));
        self::assertSame(MessageProcessorInterface::REJECT, $this->process('text'));
    }

    public function testADesignWithoutTheTriggerIsSkipped(): void
    {
        $this->flow()->setDesign(['steps' => [['id' => 'l', 'type' => 'logger']]]);
        $this->executor->expects(self::never())->method('execute');
        $this->logger->expects(self::once())->method('warning');

        self::assertSame(MessageProcessorInterface::ACK, $this->process(['flow_id' => 9, 'trigger' => 'message_queue']));
    }
}
