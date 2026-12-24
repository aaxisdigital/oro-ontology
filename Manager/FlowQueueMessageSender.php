<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Oro\Component\MessageQueue\Client\Config;
use Oro\Component\MessageQueue\Client\DriverInterface;
use Oro\Component\MessageQueue\Client\Message;
use Oro\Component\MessageQueue\Client\MessageProducerInterface;

/**
 * The Queue Message step's transport: ONE message on the Oro message queue (ORO_MQ_DSN).
 *
 * Without a queue the message goes where Oro routes its topic — to the queue of the processors
 * subscribed to it, the default queue for a topic nobody handles — through the application's
 * producer, exactly like a message sent by Oro itself. With a queue it is put on THAT queue
 * (a client name like `default`, or the transport name `oro.default`) through the driver.
 *
 * The message carries the flow chain ({@see FlowRunChain::PROPERTY}), so a Message Queue trigger does
 * not start a flow that is already part of what sent it.
 */
class FlowQueueMessageSender
{
    public function __construct(
        private readonly MessageProducerInterface $producer,
        private readonly DriverInterface $driver,
        private readonly FlowRunChain $chain,
    ) {
    }

    /**
     * @param array<mixed>|string|int|float|bool|null $body an object or a list goes as JSON, a
     *                                                      scalar as text
     */
    public function send(string $queue, string $topic, mixed $body): void
    {
        $topic = trim($topic);
        if ($topic === '') {
            throw new \InvalidArgumentException('the message needs a topic.');
        }
        $message = new Message();
        $message->setBody(\is_array($body) ? $body : self::text($body));
        $chain = $this->chain->current();
        if ($chain !== []) {
            $message->setProperty(FlowRunChain::PROPERTY, FlowRunChain::format($chain));
        }

        $queue = trim($queue);
        if ($queue === '') {
            $this->producer->send($topic, $message);

            return;
        }

        $transportName = $this->transportName($queue);
        $message->setContentType(\is_array($body) ? 'application/json' : 'text/plain');
        $message->setMessageId(uniqid('oro.', true));
        $message->setTimestamp(time());
        $message->setProperty(Config::PARAMETER_TOPIC_NAME, $topic);
        $message->setProperty(Config::PARAMETER_QUEUE_NAME, $transportName);
        $this->driver->send($this->driver->createQueue($transportName), $message);
    }

    /** `default` → `oro.default`; a name already carrying the transport prefix stays as it is. */
    private function transportName(string $queue): string
    {
        $config = $this->driver->getConfig();
        $prefixed = $config->addTransportPrefix($queue);
        $prefix = $config->addTransportPrefix('');

        return $prefix !== '' && str_starts_with(strtolower($queue), $prefix . '.') ? strtolower($queue) : $prefixed;
    }

    private static function text(mixed $value): string
    {
        return match (true) {
            $value === null => '',
            \is_bool($value) => $value ? 'true' : 'false',
            default => (string) $value,
        };
    }
}
