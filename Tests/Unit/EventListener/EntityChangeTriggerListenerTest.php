<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\EventListener;

use Aaxis\Bundle\OntologyBundle\Async\Topic\OntologyFlowTriggerTopic;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\EventListener\EntityChangeTriggerListener;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Aaxis\Bundle\OntologyBundle\Manager\FlowTriggerWatchList;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityReader;
use Doctrine\Common\Collections\ArrayCollection;
use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\Event\OnFlushEventArgs;
use Doctrine\ORM\Event\PostFlushEventArgs;
use Doctrine\ORM\Mapping\ClassMetadata;
use Doctrine\ORM\PersistentCollection;
use Doctrine\ORM\UnitOfWork;
use Doctrine\Persistence\ManagerRegistry;
use Doctrine\Persistence\ObjectRepository;
use Oro\Component\MessageQueue\Client\MessageProducerInterface;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

class EntityChangeTriggerListenerTest extends TestCase
{
    /** @var list<array{flowId: int, config: array<string, mixed>}> */
    private array $watchers = [];

    /** @var array<string, list<object>> the unit of work's scheduled changes */
    private array $scheduled = ['insert' => [], 'update' => [], 'delete' => [], 'collections' => []];

    /** @var list<array<string, array<string, mixed>>> what the reader answers, call by call */
    private array $reads = [];

    /** @var list<array{0: OntologyEntity, 1: list<string>}> */
    private array $readCalls = [];

    /** @var list<array<string, mixed>> */
    private array $sent = [];

    private EntityManagerInterface&MockObject $em;
    private LoggerInterface&MockObject $logger;
    private FlowRunChain $chain;
    private EntityChangeTriggerListener $listener;

    protected function setUp(): void
    {
        $watchList = $this->createMock(FlowTriggerWatchList::class);
        $watchList->method('watching')->with('entity_change')->willReturnCallback(fn (): array => $this->watchers);

        $reader = $this->createMock(OroEntityReader::class);
        $reader->method('readByIdentifiers')->willReturnCallback(function (OntologyEntity $entity, array $ids): array {
            $this->readCalls[] = [$entity, $ids];

            return array_shift($this->reads) ?? [];
        });

        $producer = $this->createMock(MessageProducerInterface::class);
        $producer->method('send')->willReturnCallback(function (string $topic, array $body): void {
            self::assertSame(OntologyFlowTriggerTopic::NAME, $topic);
            $this->sent[] = $body;
        });

        $repository = $this->createMock(ObjectRepository::class);
        $repository->method('find')->willReturnCallback(
            static fn (int $id): OntologyEntity => (new OntologyEntity())->setName('entity-' . $id)
        );
        $doctrine = $this->createMock(ManagerRegistry::class);
        $doctrine->method('getRepository')->with(OntologyEntity::class)->willReturn($repository);

        $uow = $this->createMock(UnitOfWork::class);
        $uow->method('getScheduledEntityInsertions')->willReturnCallback(fn (): array => $this->scheduled['insert']);
        $uow->method('getScheduledEntityUpdates')->willReturnCallback(fn (): array => $this->scheduled['update']);
        $uow->method('getScheduledEntityDeletions')->willReturnCallback(fn (): array => $this->scheduled['delete']);
        $uow->method('getScheduledCollectionUpdates')->willReturnCallback(fn (): array => $this->scheduled['collections']);
        $uow->method('getScheduledCollectionDeletions')->willReturn([]);
        $uow->method('getEntityIdentifier')->willReturnCallback(static fn (object $o): array => $o->id === null ? [] : ['id' => $o->id]);

        $this->em = $this->createMock(EntityManagerInterface::class);
        $this->em->method('getUnitOfWork')->willReturn($uow);
        $this->em->method('getClassMetadata')->willReturnCallback(function (string $class): ClassMetadata {
            $metadata = $this->createMock(ClassMetadata::class);
            $metadata->method('getName')->willReturn($class);

            return $metadata;
        });

        $this->logger = $this->createMock(LoggerInterface::class);
        $this->chain = new FlowRunChain();
        $this->listener = new EntityChangeTriggerListener($watchList, $reader, $producer, $this->chain, $doctrine, $this->logger);
    }

    private function watch(int $flowId, string $class = WatchedCustomer::class, int $entityId = 48, ?array $operations = null): void
    {
        $this->watchers[] = ['flowId' => $flowId, 'config' => array_filter([
            'className' => $class, 'entityId' => $entityId, 'operations' => $operations,
        ], static fn ($v) => $v !== null)];
    }

    private function flush(): void
    {
        $this->listener->onFlush(new OnFlushEventArgs($this->em));
        $this->listener->postFlush(new PostFlushEventArgs($this->em));
    }

    public function testAnUpdateSendsTheRecordBeforeAndAfterWithWhatChanged(): void
    {
        $this->watch(7);
        $this->scheduled['update'] = [new WatchedCustomer(5)];
        $this->reads = [
            ['5' => ['id' => 5, 'name' => 'Old', 'owner' => ['id' => 1]]],
            ['5' => ['id' => 5, 'name' => 'New', 'owner' => ['id' => 1]]],
        ];

        $this->flush();

        self::assertSame([[
            'flow_id' => 7,
            'trigger' => 'entity_change',
            'payload' => [
                'operation' => 'update',
                'before' => ['id' => 5, 'name' => 'Old', 'owner' => ['id' => 1]],
                'after' => ['id' => 5, 'name' => 'New', 'owner' => ['id' => 1]],
                'changed' => ['name'],
            ],
            'chain' => [],
            'source' => ['class' => WatchedCustomer::class, 'id' => '5', 'operation' => 'update'],
        ]], $this->sent);
        self::assertSame('entity-48', $this->readCalls[0][0]->getName());
        self::assertSame(['5'], $this->readCalls[0][1]);
    }

    public function testAnUpdateThatChangesNoneOfTheAttributesTriggersNothing(): void
    {
        $this->watch(7);
        $this->scheduled['update'] = [new WatchedCustomer(5)];
        $this->reads = [['5' => ['id' => 5, 'name' => 'Same']], ['5' => ['id' => 5, 'name' => 'Same']]];

        $this->flush();

        self::assertSame([], $this->sent);
    }

    public function testACreateReadsTheRecordOnceItHasItsId(): void
    {
        $this->watch(7);
        $customer = new WatchedCustomer(null);
        $this->scheduled['insert'] = [$customer];
        $this->listener->onFlush(new OnFlushEventArgs($this->em));
        $customer->id = 12; // inserted
        $this->reads = [['12' => ['id' => 12, 'name' => 'Fresh']]];

        $this->listener->postFlush(new PostFlushEventArgs($this->em));

        self::assertSame(['operation' => 'create', 'before' => null, 'after' => ['id' => 12, 'name' => 'Fresh'], 'changed' => ['id', 'name']], $this->sent[0]['payload']);
        self::assertSame([['12']], array_column($this->readCalls, 1));
    }

    public function testADeleteSendsTheRecordAsItWas(): void
    {
        $this->watch(7);
        $this->scheduled['delete'] = [new WatchedCustomer(5)];
        $this->reads = [['5' => ['id' => 5, 'name' => 'Gone']]];

        $this->flush();

        self::assertSame(['operation' => 'delete', 'before' => ['id' => 5, 'name' => 'Gone'], 'after' => null, 'changed' => ['id', 'name']], $this->sent[0]['payload']);
        self::assertCount(1, $this->readCalls); // nothing to read after a delete
    }

    public function testOnlyTheOperationsAFlowListensToAndOnlyItsEntityClass(): void
    {
        $this->watch(7, WatchedCustomer::class, 48, ['delete']);
        $this->scheduled['update'] = [new WatchedCustomer(5)];
        $this->scheduled['insert'] = [new UnwatchedThing()];

        $this->flush();

        self::assertSame([], $this->sent);
        self::assertSame([], $this->readCalls);
    }

    public function testASubclassOfTheWatchedClassCounts(): void
    {
        $this->watch(7);
        $this->scheduled['delete'] = [new SpecialCustomer(5)];
        $this->reads = [['5' => ['id' => 5]]];

        $this->flush();

        self::assertCount(1, $this->sent);
    }

    public function testAChangedToManyRelationIsAnUpdateOfItsOwner(): void
    {
        $this->watch(7);
        $owner = new WatchedCustomer(5);
        $collection = new PersistentCollection($this->em, $this->createMock(ClassMetadata::class), new ArrayCollection());
        $collection->setOwner($owner, ['inversedBy' => null, 'mappedBy' => 'customers']);
        $this->scheduled['update'] = [$owner];
        $this->scheduled['collections'] = [$collection];
        $this->reads = [['5' => ['tags' => []]], ['5' => ['tags' => [['id' => 1]]]]];

        $this->flush();

        self::assertCount(1, $this->sent); // captured once
        self::assertSame(['tags'], $this->sent[0]['payload']['changed']);
    }

    public function testEachOntologyEntityOverTheClassReadsTheRecordItsOwnWay(): void
    {
        $this->watch(7, WatchedCustomer::class, 48);
        $this->watch(8, WatchedCustomer::class, 49);
        $this->scheduled['delete'] = [new WatchedCustomer(5)];
        $this->reads = [['5' => ['name' => 'A']], ['5' => ['email' => 'a@x']]];

        $this->flush();

        self::assertSame(['entity-48', 'entity-49'], array_map(static fn (array $c): ?string => $c[0]->getName(), $this->readCalls));
        self::assertSame([7 => ['name' => 'A'], 8 => ['email' => 'a@x']], array_column(
            array_map(static fn (array $s): array => ['flow' => $s['flow_id'], 'before' => $s['payload']['before']], $this->sent),
            'before',
            'flow'
        ));
    }

    public function testAFlowInTheChainOfWhatMadeTheChangeIsNotStartedAgain(): void
    {
        $this->watch(7);
        $this->watch(8);
        $this->scheduled['delete'] = [new WatchedCustomer(5)];
        $this->reads = [['5' => ['id' => 5]]];
        $this->chain->enter(7);

        $this->flush();

        self::assertSame([8], array_column($this->sent, 'flow_id'));
        self::assertSame([7], $this->sent[0]['chain']);
    }

    public function testNothingWatchedLooksAtNothing(): void
    {
        $this->em->expects(self::never())->method('getUnitOfWork');

        $this->flush();

        self::assertSame([], $this->sent);
    }

    public function testAReaderFailureIsLoggedAndNeverBreaksTheFlush(): void
    {
        $this->watch(7);
        $this->scheduled['update'] = [new WatchedCustomer(5)];
        $reader = $this->createMock(OroEntityReader::class);
        $reader->method('readByIdentifiers')->willThrowException(new \RuntimeException('unreadable'));
        $this->logger->expects(self::atLeastOnce())->method('warning')->with(self::stringContains('unreadable'));
        $repository = $this->createMock(ObjectRepository::class);
        $repository->method('find')->willReturn(new OntologyEntity());
        $doctrine = $this->createMock(ManagerRegistry::class);
        $doctrine->method('getRepository')->willReturn($repository);
        $watchList = $this->createMock(FlowTriggerWatchList::class);
        $watchList->method('watching')->willReturn($this->watchers);
        $this->listener = new EntityChangeTriggerListener($watchList, $reader, $this->createMock(MessageProducerInterface::class), $this->chain, $doctrine, $this->logger);

        $this->flush();

        self::assertSame([], $this->sent);
    }

    /**
     * @dataProvider payloads
     */
    public function testChangePayload(string $operation, ?array $before, ?array $after, ?array $expected): void
    {
        self::assertSame($expected, EntityChangeTriggerListener::changePayload($operation, $before, $after));
    }

    public static function payloads(): array
    {
        return [
            'unreadable created record' => ['create', null, null, null],
            'unreadable deleted record' => ['delete', null, null, null],
            'update without before' => ['update', null, ['a' => 1], null],
            'attribute appeared' => ['update', ['a' => 1], ['a' => 1, 'b' => 2], ['operation' => 'update', 'before' => ['a' => 1], 'after' => ['a' => 1, 'b' => 2], 'changed' => ['b']]],
            'nested change' => ['update', ['o' => ['x' => 1]], ['o' => ['x' => 2]], ['operation' => 'update', 'before' => ['o' => ['x' => 1]], 'after' => ['o' => ['x' => 2]], 'changed' => ['o']]],
        ];
    }
}

class WatchedCustomer
{
    public function __construct(public ?int $id)
    {
    }
}

class SpecialCustomer extends WatchedCustomer
{
}

class UnwatchedThing
{
    public ?int $id = 1;
}
