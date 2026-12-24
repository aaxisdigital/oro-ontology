<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Async\Topic\OntologyFlowTriggerTopic;
use Aaxis\Bundle\OntologyBundle\Manager\MessageQueueCatalog;
use Oro\Component\MessageQueue\Client\Config;
use Oro\Component\MessageQueue\Client\Meta\DestinationMetaRegistry;
use Oro\Component\MessageQueue\Client\Meta\TopicMetaRegistry;
use Oro\Component\MessageQueue\Topic\TopicRegistry;
use PHPUnit\Framework\TestCase;
use Symfony\Component\DependencyInjection\ServiceLocator;

class MessageQueueCatalogTest extends TestCase
{
    public function testListsTheQueuesAndEveryKnownTopic(): void
    {
        $topics = new TopicRegistry(
            new ServiceLocator([OntologyFlowTriggerTopic::NAME => static fn () => new OntologyFlowTriggerTopic()]),
            new ServiceLocator([])
        );
        $topicMeta = new TopicMetaRegistry(
            ['shop.order' => ['default', 'index'], OntologyFlowTriggerTopic::NAME => ['default']],
            []
        );
        $destinations = new DestinationMetaRegistry(new Config('oro', 'default'), ['index' => ['p1'], 'default' => ['p2']]);

        $catalog = (new MessageQueueCatalog($topics, $topicMeta, $destinations))->catalog();

        self::assertSame([
            ['name' => 'default', 'transport' => 'oro.default'],
            ['name' => 'index', 'transport' => 'oro.index'],
        ], $catalog['queues']);
        self::assertSame([
            ['name' => OntologyFlowTriggerTopic::NAME, 'queues' => ['default'], 'description' => OntologyFlowTriggerTopic::getDescription()],
            ['name' => 'shop.order', 'queues' => ['default', 'index'], 'description' => ''],
        ], $catalog['topics']);
    }
}
