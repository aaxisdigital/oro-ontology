<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\FlowTriggerWatchList;
use Doctrine\DBAL\Connection;
use Doctrine\Persistence\ManagerRegistry;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

class FlowTriggerWatchListTest extends TestCase
{
    private Connection&MockObject $connection;
    private FlowTriggerWatchList $list;

    protected function setUp(): void
    {
        FlowTriggerWatchList::reset();
        $this->connection = $this->createMock(Connection::class);
        $doctrine = $this->createMock(ManagerRegistry::class);
        $doctrine->method('getConnection')->willReturn($this->connection);
        $this->list = new FlowTriggerWatchList($doctrine);
    }

    protected function tearDown(): void
    {
        FlowTriggerWatchList::reset();
    }

    private static function design(string $type, ?array $config): string
    {
        return (string) json_encode(['steps' => [['id' => 'a', 'type' => 'logger'], ['id' => 't', 'type' => $type, 'config' => $config]]]);
    }

    public function testMessageQueueTriggersNeedATopicAndAreCachedForTheProcess(): void
    {
        $this->connection->expects(self::once())->method('fetchAllAssociative')
            ->with(self::stringContains('trigger_type = :trigger'), ['type' => 'flow', 'trigger' => 'message_queue'])
            ->willReturn([
                ['id' => 3, 'design' => self::design('message_queue', ['enabled' => true, 'topic' => 'shop.order'])],
                ['id' => 4, 'design' => self::design('message_queue', ['enabled' => true, 'topic' => ' '])],
                ['id' => 5, 'design' => self::design('cron', [])],
                ['id' => 6, 'design' => 'not json'],
            ]);

        $expected = [['flowId' => 3, 'config' => ['enabled' => true, 'topic' => 'shop.order']]];
        self::assertSame($expected, $this->list->watching('message_queue'));
        self::assertSame($expected, $this->list->watching('message_queue')); // no second query
    }

    public function testEntityChangeTriggersResolveTheirInternalEntity(): void
    {
        $this->connection->method('fetchAllAssociative')->willReturn([
            ['id' => 1, 'design' => self::design('entity_change', ['system' => 'OroCommerce', 'entity' => 'Customer'])],
            ['id' => 2, 'design' => self::design('entity_change', ['system' => 'Erp', 'entity' => 'Order'])],
            ['id' => 3, 'design' => self::design('entity_change', ['enabled' => true])],
            ['id' => 4, 'design' => ['steps' => [['id' => 't', 'type' => 'entity_change', 'config' => null]]]],
        ]);
        $this->connection->method('fetchAssociative')->willReturnCallback(
            static fn (string $sql, array $params): array|false => $params['system'] === 'OroCommerce' ? ['id' => 48, 'name' => 'App\\Customer'] : false
        );

        self::assertSame([[
            'flowId' => 1,
            'config' => ['system' => 'OroCommerce', 'entity' => 'Customer', 'entityId' => 48, 'className' => 'App\\Customer'],
        ]], $this->list->watching('entity_change'));
    }

    public function testADatabaseFailureWatchesNothing(): void
    {
        $this->connection->method('fetchAllAssociative')->willThrowException(new \RuntimeException('no table'));

        self::assertSame([], $this->list->watching('message_queue'));
    }
}
