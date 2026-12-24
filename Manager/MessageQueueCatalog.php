<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Oro\Component\MessageQueue\Client\Meta\DestinationMetaRegistry;
use Oro\Component\MessageQueue\Client\Meta\TopicMetaRegistry;
use Oro\Component\MessageQueue\Topic\TopicRegistry;

/**
 * What the flow editor offers in the Message Queue trigger's and the Queue Message step's Queue and
 * Topic fields: the application's queues (client name + transport name) and every topic Oro
 * knows — registered topics and topics a processor subscribes to — with the queues their
 * processors listen on and the topic's description. Both fields still take any value: a topic
 * an outside system sends needs no registration.
 */
class MessageQueueCatalog
{
    public function __construct(
        private readonly TopicRegistry $topics,
        private readonly TopicMetaRegistry $topicMeta,
        private readonly DestinationMetaRegistry $destinations,
    ) {
    }

    /**
     * @return array{queues: list<array{name: string, transport: string}>, topics: list<array{name: string, queues: list<string>, description: string}>}
     */
    public function catalog(): array
    {
        $queues = [];
        foreach ($this->destinations->getDestinationsMeta() as $destination) {
            $queues[$destination->getQueueName()] = ['name' => $destination->getQueueName(), 'transport' => $destination->getTransportQueueName()];
        }
        ksort($queues);

        $topics = [];
        foreach ($this->topicMeta->getTopicsMeta() as $meta) {
            $topics[$meta->getName()] = ['name' => $meta->getName(), 'queues' => array_values($meta->getQueueNames()), 'description' => ''];
        }
        foreach ($this->topics->getAll() as $topic) {
            $name = strtolower($topic::getName());
            $topics[$name] ??= ['name' => $name, 'queues' => [], 'description' => ''];
            $topics[$name]['description'] = (string) $topic::getDescription();
        }
        ksort($topics);

        return ['queues' => array_values($queues), 'topics' => array_values($topics)];
    }
}
