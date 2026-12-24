<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Async;

use Aaxis\Bundle\OntologyBundle\Async\Topic\OntologyFlowTriggerTopic;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Aaxis\Bundle\OntologyBundle\Manager\FlowTriggerWatchList;
use Oro\Component\MessageQueue\Client\Config;
use Oro\Component\MessageQueue\Client\MessageProducerInterface;
use Oro\Component\MessageQueue\Consumption\AbstractExtension;
use Oro\Component\MessageQueue\Consumption\Context;
use Oro\Component\MessageQueue\Consumption\MessageProcessorInterface;

/**
 * The MESSAGE trigger: every message the consumers receive is checked against the enabled flows
 * whose Message Queue trigger watches its topic (the "message key", case-insensitive) and — when the
 * trigger names one — its queue (client name `default` or transport name `oro.default`). Each
 * such flow is queued to run ({@see OntologyFlowTriggerTopic}) with the message body in its
 * variable (default `payload`: JSON decoded, plain text otherwise).
 *
 * The message itself is only LOOKED AT — its own processor still gets it. A topic no processor
 * handles would go to Oro's no-op processor, which requeues it for ever in prod (and throws in
 * dev), so a watched message that nobody else claims is acknowledged here once its flows are
 * queued. A redelivered message (requeued by its processor) does not trigger again, and neither
 * does a flow already in the chain of what sent it ({@see FlowRunChain}).
 *
 * Runs after the processor router (priority 128), which names the no-op processor for an
 * unclaimed topic.
 */
class MessageQueueTriggerExtension extends AbstractExtension
{
    /** The processor Oro's router names for a message no processor subscribes to. */
    public const string NOOP_PROCESSOR = 'oro_message_queue.client.noop_message_processor';

    public function __construct(
        private readonly FlowTriggerWatchList $watchList,
        private readonly MessageProducerInterface $producer,
        private readonly Config $config,
    ) {
    }

    #[\Override]
    public function onPreReceived(Context $context): void
    {
        $message = $context->getMessage();
        if ($message === null || $message->isRedelivered()) {
            return;
        }
        $topic = strtolower(trim($message->getProperty(Config::PARAMETER_TOPIC_NAME)));
        if ($topic === '' || $topic === OntologyFlowTriggerTopic::NAME) {
            return;
        }
        $queue = strtolower(trim($message->getProperty(Config::PARAMETER_QUEUE_NAME) ?: (string) $context->getQueueName()));
        try {
            $flows = $this->matching($topic, $queue);
            if ($flows === []) {
                return;
            }
            $chain = FlowRunChain::parse($message->getProperty(FlowRunChain::PROPERTY));
            $payload = self::payload($message->getBody());
            foreach ($flows as $flowId) {
                if (FlowRunChain::allows($chain, $flowId)) {
                    $this->producer->send(OntologyFlowTriggerTopic::NAME, [
                        'flow_id' => $flowId,
                        'trigger' => 'message_queue',
                        'payload' => $payload,
                        'chain' => $chain,
                        'source' => ['topic' => $topic, 'queue' => $queue, 'messageId' => $message->getMessageId()],
                    ]);
                }
            }
            if ($context->getMessageProcessorName() === self::NOOP_PROCESSOR) {
                // Nobody else processes this topic: it was delivered to its flows.
                $context->setStatus(MessageProcessorInterface::ACK);
            }
        } catch (\Throwable $e) {
            $context->getLogger()->error('Aaxis Ontology: the Message Queue trigger could not queue its flows: ' . $e->getMessage(), ['exception' => $e]);
        }
    }

    /**
     * The ids of the flows watching this topic on this (transport) queue.
     *
     * @return list<int>
     */
    private function matching(string $topic, string $queue): array
    {
        $ids = [];
        foreach ($this->watchList->watching('message_queue') as $flow) {
            $config = $flow['config'];
            if (strtolower(trim((string) ($config['topic'] ?? ''))) !== $topic) {
                continue;
            }
            $watched = strtolower(trim((string) ($config['queue'] ?? '')));
            if ($watched !== '' && $watched !== $queue && $this->config->addTransportPrefix($watched) !== $queue) {
                continue;
            }
            $ids[] = $flow['flowId'];
        }

        return $ids;
    }

    /** The body as the flow sees it: decoded JSON, or the text itself. */
    public static function payload(mixed $body): mixed
    {
        if (!\is_string($body)) {
            return $body;
        }
        $trimmed = trim($body);
        if ($trimmed === '') {
            return '';
        }
        try {
            return json_decode($trimmed, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return $body;
        }
    }
}
