<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Async;

use Aaxis\Bundle\OntologyBundle\Async\MessageQueueTriggerExtension;
use Aaxis\Bundle\OntologyBundle\Async\Topic\OntologyFlowTriggerTopic;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Aaxis\Bundle\OntologyBundle\Manager\FlowTriggerWatchList;
use Oro\Component\MessageQueue\Client\Config;
use Oro\Component\MessageQueue\Client\MessageProducerInterface;
use Oro\Component\MessageQueue\Consumption\Context;
use Oro\Component\MessageQueue\Consumption\MessageProcessorInterface;
use Oro\Component\MessageQueue\Transport\Message;
use Oro\Component\MessageQueue\Transport\SessionInterface;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

class MessageQueueTriggerExtensionTest extends TestCase
{
    private FlowTriggerWatchList&MockObject $watchList;

    /** @var array<int, array{0: string, 1: mixed}> */
    private array $sent = [];

    private MessageQueueTriggerExtension $extension;

    protected function setUp(): void
    {
        $this->watchList = $this->createMock(FlowTriggerWatchList::class);
        $this->watchList->method('watching')->with('message_queue')->willReturn([
            ['flowId' => 3, 'config' => ['topic' => 'Shop.Order']],
            ['flowId' => 4, 'config' => ['topic' => 'shop.order', 'queue' => 'default']],
            ['flowId' => 5, 'config' => ['topic' => 'shop.order', 'queue' => 'oro.index']],
            ['flowId' => 6, 'config' => ['topic' => 'other']],
        ]);
        $producer = $this->createMock(MessageProducerInterface::class);
        $producer->method('send')->willReturnCallback(function (string $topic, mixed $body): void {
            $this->sent[] = [$topic, $body];
        });
        $this->extension = new MessageQueueTriggerExtension($this->watchList, $producer, new Config('oro', 'default'));
    }

    private function context(string $topic, string $body = '{"id": 7}', string $processor = 'app.processor', array $properties = [], bool $redelivered = false): Context
    {
        $message = new Message();
        $message->setBody($body);
        $message->setMessageId('m-1');
        $message->setRedelivered($redelivered);
        $message->setProperties($properties + [Config::PARAMETER_TOPIC_NAME => $topic, Config::PARAMETER_QUEUE_NAME => 'oro.default']);
        $context = new Context($this->createMock(SessionInterface::class));
        $context->setMessage($message);
        $context->setMessageProcessorName($processor);
        $context->setLogger($this->createMock(LoggerInterface::class));

        return $context;
    }

    public function testQueuesARunForEveryFlowWatchingTheTopicOnThatQueue(): void
    {
        $context = $this->context('shop.order');
        $this->extension->onPreReceived($context);

        self::assertSame([3, 4], array_map(static fn (array $s): int => $s[1]['flow_id'], $this->sent));
        self::assertSame(OntologyFlowTriggerTopic::NAME, $this->sent[0][0]);
        self::assertSame([
            'flow_id' => 3, 'trigger' => 'message_queue', 'payload' => ['id' => 7], 'chain' => [],
            'source' => ['topic' => 'shop.order', 'queue' => 'oro.default', 'messageId' => 'm-1'],
        ], $this->sent[0][1]);
        // Its own processor still gets it.
        self::assertNull($context->getStatus());
    }

    public function testAWatchedMessageNobodyProcessesIsAcknowledged(): void
    {
        $context = $this->context('shop.order', 'plain text', MessageQueueTriggerExtension::NOOP_PROCESSOR);
        $this->extension->onPreReceived($context);

        self::assertSame('plain text', $this->sent[0][1]['payload']);
        self::assertSame(MessageProcessorInterface::ACK, $context->getStatus());
    }

    public function testAnUnwatchedMessageIsLeftAlone(): void
    {
        $context = $this->context('nobody.watches', '{}', MessageQueueTriggerExtension::NOOP_PROCESSOR);
        $this->extension->onPreReceived($context);

        self::assertSame([], $this->sent);
        self::assertNull($context->getStatus());
    }

    public function testARedeliveredMessageDoesNotTriggerAgain(): void
    {
        $this->extension->onPreReceived($this->context('shop.order', '{}', 'p', [], true));

        self::assertSame([], $this->sent);
    }

    public function testAFlowInTheChainOfWhatSentTheMessageIsNotStartedAgain(): void
    {
        $this->extension->onPreReceived($this->context('shop.order', '{}', 'p', [FlowRunChain::PROPERTY => '3,8']));

        self::assertSame([4], array_map(static fn (array $s): int => $s[1]['flow_id'], $this->sent));
        self::assertSame([3, 8], $this->sent[0][1]['chain']);
    }

    public function testTheTriggerRunsOwnMessagesAreNeverWatched(): void
    {
        $this->extension->onPreReceived($this->context(OntologyFlowTriggerTopic::NAME));

        self::assertSame([], $this->sent);
    }

    /**
     * @dataProvider bodies
     */
    public function testPayload(mixed $body, mixed $payload): void
    {
        self::assertSame($payload, MessageQueueTriggerExtension::payload($body));
    }

    public static function bodies(): array
    {
        return [
            'json object' => ['{"a": [1, 2]}', ['a' => [1, 2]]],
            'json number' => [' 42 ', 42],
            'text' => ['hello', 'hello'],
            'empty' => ['  ', ''],
            'already decoded' => [['a' => 1], ['a' => 1]],
        ];
    }
}
