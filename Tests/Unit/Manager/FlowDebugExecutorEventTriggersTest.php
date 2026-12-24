<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Oro\Component\MessageQueue\Client\Config;
use Oro\Component\MessageQueue\Client\Message;

/**
 * The event triggers' side of the executor: Entity Change / Message Queue seed their variable with the
 * event, Queue Message puts one message on the queue, and every run is recorded in the flow chain
 * (the loop guard) while it lasts.
 */
class FlowDebugExecutorEventTriggersTest extends FlowDebugExecutorTestCase
{
    /**
     * @dataProvider eventTriggers
     */
    public function testAnEventTriggerLoadsItsEventIntoItsVariable(string $type, ?array $config, string $variable): void
    {
        $context = $this->executor->execute(
            [self::step('t', $type, $config), self::step('d', 'dwl_transform', ['code' => $variable . '.id', 'destination' => 'id'])],
            [self::link('t', 'd')],
            ['payload' => ['id' => 7]]
        );

        self::assertSame(['id' => 7], $context[$variable]);
        self::assertSame(7, $context['id']);
    }

    public static function eventTriggers(): array
    {
        return [
            'entity change, default variable' => ['entity_change', ['enabled' => true], 'payload'],
            'entity change, its own variable' => ['entity_change', ['destination' => ' change '], 'change'],
            'message queue, default variable' => ['message_queue', null, 'payload'],
            'message queue, blank variable' => ['message_queue', ['destination' => ''], 'payload'],
            'message queue, its own variable' => ['message_queue', ['topic' => 't', 'destination' => 'order'], 'order'],
        ];
    }

    public function testOtherTriggersIgnoreThePayloadInput(): void
    {
        $context = $this->executor->execute([self::step('t', 'cron')], [], ['payload' => ['id' => 7]]);

        self::assertArrayNotHasKey('payload', $context);
    }

    public function testQueueMessageGoesWhereOroRoutesTheTopicWithoutAQueue(): void
    {
        $this->runStep('queue_message', ['queue' => '', 'topic' => ' shop.order ', 'payload' => '{id: payload.id, tags: ["a"]}'], ['id' => 3]);

        self::assertCount(1, $this->queued);
        [$topic, $message] = $this->queued[0];
        self::assertSame('shop.order', $topic);
        self::assertInstanceOf(Message::class, $message);
        self::assertSame(['id' => 3, 'tags' => ['a']], $message->getBody());
        self::assertSame([], $this->driven);
    }

    /**
     * @dataProvider queueNames
     */
    public function testQueueMessagePutsTheMessageOnTheNamedQueue(string $queue, string $transport): void
    {
        $this->runStep('queue_message', ['queue' => $queue, 'topic' => 'shop.order', 'payload' => '"order " ++ payload.id'], ['id' => 3]);

        self::assertSame([], $this->queued);
        self::assertCount(1, $this->driven);
        [$queueName, $message] = $this->driven[0];
        self::assertSame($transport, $queueName);
        self::assertSame('order 3', $message->getBody());
        self::assertSame('text/plain', $message->getContentType());
        self::assertSame('shop.order', $message->getProperty(Config::PARAMETER_TOPIC_NAME));
        self::assertSame($transport, $message->getProperty(Config::PARAMETER_QUEUE_NAME));
        self::assertNotEmpty($message->getMessageId());
    }

    public static function queueNames(): array
    {
        return [
            'client name' => ['default', 'oro.default'],
            'transport name' => ['oro.index', 'oro.index'],
            'mixed case' => ['Default', 'oro.default'],
        ];
    }

    public function testAnObjectPayloadGoesAsJson(): void
    {
        $this->runStep('queue_message', ['queue' => 'default', 'topic' => 't', 'payload' => '{a: 1}']);

        self::assertSame(['a' => 1], $this->driven[0][1]->getBody());
        self::assertSame('application/json', $this->driven[0][1]->getContentType());
    }

    /**
     * @dataProvider scalarPayloads
     */
    public function testAScalarPayloadGoesAsText(string $expression, string $body): void
    {
        $this->runStep('queue_message', ['topic' => 't', 'payload' => $expression]);

        self::assertSame($body, $this->queued[0][1]->getBody());
    }

    public static function scalarPayloads(): array
    {
        return [
            'number' => ['42', '42'],
            'boolean' => ['true', 'true'],
            'null' => ['null', ''],
        ];
    }

    public function testTheMessageCarriesTheFlowChain(): void
    {
        $this->chain->inherit([4], fn () => $this->runStep('queue_message', ['topic' => 't', 'payload' => '1'], [], $this->savedFlow(9, 'F')));

        self::assertSame('4,9', $this->queued[0][1]->getProperty(FlowRunChain::PROPERTY));
        // Once the run is over the chain is back to nothing.
        self::assertSame([], $this->chain->current());
    }

    public function testAnUnsavedRunCarriesNoChain(): void
    {
        $this->runStep('queue_message', ['topic' => 't', 'payload' => '1']);

        self::assertNull($this->queued[0][1]->getProperty(FlowRunChain::PROPERTY));
    }

    public function testTheChainIsReleasedWhenARunFails(): void
    {
        try {
            $this->runStep('dwl_transform', ['code' => 'nope.x', 'destination' => 'o'], [], $this->savedFlow(9, 'F'));
            self::fail('the step should fail');
        } catch (\RuntimeException) {
        }

        self::assertSame([], $this->chain->current());
    }

    /**
     * @dataProvider unconfigured
     */
    public function testAnUnconfiguredQueueMessageFailsTheStep(?array $config): void
    {
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('Step "Step" is not configured.');

        $this->runStep('queue_message', $config);
    }

    public static function unconfigured(): array
    {
        return [
            'nothing' => [null],
            'no topic' => [['payload' => '1']],
            'no payload' => [['topic' => 't', 'payload' => ' ']],
        ];
    }

    public function testAPayloadThatFailsFailsTheStep(): void
    {
        $this->expectException(\RuntimeException::class);

        $this->runStep('queue_message', ['topic' => 't', 'payload' => 'missing.value']);
    }

    public function testASendThatFailsFailsTheStepWithWhy(): void
    {
        $this->queueFailure = new \RuntimeException('queue down');

        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('Step "Step": the message could not be sent: queue down');

        $this->runStep('queue_message', ['topic' => 't', 'payload' => '1']);
    }

    public function testWithoutAMessageQueueTheQueueMessageStepFails(): void
    {
        $executor = new \Aaxis\Bundle\OntologyBundle\Manager\FlowDebugExecutor(
            $this->dataApi,
            $this->doctrine,
            new \Symfony\Component\HttpClient\MockHttpClient(),
            new \Aaxis\Bundle\OntologyBundle\Dwl\DwlTransformer(),
            $this->files,
            $this->validator,
            $this->database,
            $this->logger,
            $this->php,
            $this->emitter,
            $this->createMock(\Aaxis\Bundle\OntologyBundle\Manager\RestConnectorClient::class),
            $this->producer
        );

        $this->expectExceptionMessage('the message queue is not available');

        $executor->execute([self::step('t', 'cron'), self::step('s', 'queue_message', ['topic' => 't', 'payload' => '1'], 'Step')], [self::link('t', 's')], []);
    }
}
