<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologySystem;
use Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore;
use Aaxis\Bundle\OntologyBundle\Manager\DataViewLister;
use Aaxis\Bundle\OntologyBundle\Manager\DataViewQuery;
use Doctrine\DBAL\Connection;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

class DataViewListerTest extends TestCase
{
    private Connection&MockObject $connection;
    private BucketEntityDataStore&MockObject $store;

    /** @var list<array{string, string, array<string, mixed>}> method, SQL, parameters */
    private array $statements = [];

    /** @var array<string, callable(string, array<string, mixed>): mixed> answers by connection method */
    private array $answers = [];

    private OntologySystem $erp;
    private OntologyEntity $orders;
    private OntologyEntity $invoices;

    protected function setUp(): void
    {
        $this->connection = $this->createMock(Connection::class);
        foreach (['fetchOne', 'fetchAllAssociative', 'fetchFirstColumn', 'fetchAllKeyValue'] as $method) {
            $this->connection->method($method)->willReturnCallback(function (string $sql, array $params = []) use ($method): mixed {
                $this->statements[] = [$method, $sql, $params];

                return ($this->answers[$method] ?? static fn (): mixed => $method === 'fetchOne' ? 0 : [])($sql, $params);
            });
        }
        $this->store = $this->createMock(BucketEntityDataStore::class);
        $this->store->method('isEnabled')->willReturn(false);
        $this->store->method('isConfigured')->willReturn(true);

        $this->erp = self::withId((new OntologySystem())->setName('ERP')->setExternal(true), 1);
        $this->orders = self::withId((new OntologyEntity())->setName('Order')->setSystem($this->erp), 10);
        $this->invoices = self::withId((new OntologyEntity())->setName('Invoice')->setSystem($this->erp), 11);
    }

    /**
     * @template T of object
     *
     * @param T $object
     *
     * @return T
     */
    private static function withId(object $object, int $id): object
    {
        (new \ReflectionProperty($object::class, 'id'))->setValue($object, $id);

        return $object;
    }

    /**
     * @return array<string, mixed>
     */
    private static function tableRow(int $id, int $entityId, string $uniqueId, string $updatedAt = '2026-03-04 05:06:07'): array
    {
        return ['id' => $id, 'entity_id' => $entityId, 'unique_id' => $uniqueId, 'uuid' => 'u-' . $id, 'version' => '2', 'updated_at' => $updatedAt];
    }

    private function page(array $input): array
    {
        return (new DataViewLister($this->connection, $this->store))->page(DataViewQuery::parse($input), [$this->invoices, $this->orders]);
    }

    /** @return list<string> the SQL of every statement run through the given method */
    private function sqlOf(string $method): array
    {
        return array_values(array_map(
            static fn (array $statement): string => $statement[1],
            array_filter($this->statements, static fn (array $statement): bool => $statement[0] === $method)
        ));
    }

    // --- table only -------------------------------------------------------------------------------

    public function testTheTableIsCountedThenPagedThenThePageReadsItsPayloads(): void
    {
        $this->answers['fetchOne'] = static fn (): int => 60;
        $this->answers['fetchAllAssociative'] = static fn (): array => [self::tableRow(7, 10, 'SO-7'), self::tableRow(8, 11, 'IN-8')];
        $this->answers['fetchAllKeyValue'] = static fn (): array => [7 => '{"qty": 2}'];

        $page = $this->page(['page' => 2, 'pageSize' => 25]);

        self::assertSame(['SELECT count(*) FROM aaxis_ontology_data d WHERE 1 = 1'], $this->sqlOf('fetchOne'));
        self::assertSame([
            'SELECT d.id, d.entity_id, d.unique_id, d.uuid, d.version, d.updated_at FROM aaxis_ontology_data d  WHERE 1 = 1 '
            . 'ORDER BY d.updated_at DESC, d.id DESC LIMIT 25 OFFSET 25',
        ], $this->sqlOf('fetchAllAssociative'));
        self::assertSame(['SELECT id, payload::text FROM aaxis_ontology_data WHERE id IN (7, 8)'], $this->sqlOf('fetchAllKeyValue'));
        self::assertSame([], $this->sqlOf('fetchFirstColumn'), 'no entity filter: the entity table is not asked');
        self::assertSame(60, $page['total']);
        self::assertSame(2, $page['page']);
        self::assertSame([
            'id' => 7, 'system' => 'ERP', 'entity' => 'Order', 'systemId' => 1, 'entityId' => 10, 'uniqueId' => 'SO-7',
            'uuid' => 'u-7', 'version' => 2, 'payload' => '{"qty": 2}', 'updatedAt' => '2026-03-04T05:06:07+00:00',
        ], $page['rows'][0]);
        self::assertSame('', $page['rows'][1]['payload'], 'a record without payload has an empty one');
        self::assertSame('Invoice', $page['rows'][1]['entity']);
    }

    public function testAPagePastTheEndServesTheLastOne(): void
    {
        $this->answers['fetchOne'] = static fn (): int => 60;

        $page = $this->page(['page' => 99, 'pageSize' => 25]);

        self::assertSame(3, $page['page']);
        self::assertStringEndsWith('LIMIT 25 OFFSET 50', $this->sqlOf('fetchAllAssociative')[0]);
    }

    public function testNothingMatchingAsksForNoRows(): void
    {
        $page = $this->page(['page' => 4]);

        self::assertSame(['rows' => [], 'total' => 0, 'page' => 1], $page);
        self::assertSame([], $this->sqlOf('fetchAllAssociative'));
    }

    public function testRecordFiltersAreBoundAndAnEntitySortJoinsTheNames(): void
    {
        $this->answers['fetchOne'] = static fn (): int => 1;

        $this->page([
            'sort' => ['key' => 'system', 'dir' => 'asc'],
            'filters' => [['key' => 'uniqueId', 'operator' => 'contains', 'value' => 'SO']],
        ]);

        [, $countSql, $params] = $this->statements[0];
        self::assertSame('SELECT count(*) FROM aaxis_ontology_data d WHERE strpos(lower(d.unique_id), lower(:dv0)) > 0', $countSql);
        self::assertSame(['dv0' => 'SO'], $params);
        self::assertStringContainsString(
            'FROM aaxis_ontology_data d LEFT JOIN aaxis_ontology_entity e ON e.id = d.entity_id LEFT JOIN aaxis_ontology_system s ON s.id = e.system_id WHERE',
            $this->sqlOf('fetchAllAssociative')[0]
        );
        self::assertStringContainsString('ORDER BY lower(s.name) ASC, d.updated_at DESC, d.id DESC', $this->sqlOf('fetchAllAssociative')[0]);
    }

    public function testNameFiltersBecomeTheMatchingEntityIds(): void
    {
        $this->answers['fetchFirstColumn'] = static fn (): array => ['10'];
        $this->answers['fetchOne'] = static fn (): int => 0;

        $this->page(['filters' => [['key' => 'entity', 'operator' => 'equals', 'value' => 'order']]]);

        [, $entitySql, $params] = $this->statements[0];
        self::assertSame(
            "SELECT e.id FROM aaxis_ontology_entity e LEFT JOIN aaxis_ontology_system s ON s.id = e.system_id WHERE lower(COALESCE(e.name, '')) = lower(:dv0)",
            $entitySql
        );
        self::assertSame(['dv0' => 'order'], $params);
        self::assertSame(['SELECT count(*) FROM aaxis_ontology_data d WHERE 1 = 1 AND d.entity_id IN (10)'], $this->sqlOf('fetchOne'));
    }

    public function testNoEntityMatchingTheNameFiltersReadsNoRecords(): void
    {
        $page = $this->page(['filters' => [['key' => 'system', 'operator' => 'equals', 'value' => 'CRM']]]);

        self::assertSame(['rows' => [], 'total' => 0, 'page' => 1], $page);
        self::assertSame([], $this->sqlOf('fetchOne'));
    }

    // --- with bucket-backed entities --------------------------------------------------------------

    public function testABucketBackedEntityIsListedFromTheBucketAndMergedWithTheTable(): void
    {
        $this->invoices->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->answers['fetchOne'] = static fn (): int => 2;
        $this->answers['fetchAllAssociative'] = static fn (): array => [
            self::tableRow(7, 10, 'SO-7', '2026-03-05 10:00:00'),
            self::tableRow(5, 10, 'SO-5', '2026-03-01 10:00:00'),
        ];
        $this->answers['fetchAllKeyValue'] = static fn (): array => [7 => '{"a": 1}', 5 => '{"b": 2}'];
        $this->store->expects(self::once())->method('listLatest')->with($this->invoices)->willReturn([
            ['uniqueId' => 'IN-1', 'version' => 4, 'uuid' => 'b-1', 'updatedAt' => '2026-03-03T10:00:00+00:00', 'payload' => ['n' => 1]],
            ['uniqueId' => 'XX-2', 'version' => 1, 'uuid' => 'b-2', 'updatedAt' => '2026-03-04T10:00:00+00:00', 'payload' => []],
        ]);

        $page = $this->page(['pageSize' => 2, 'filters' => [['key' => 'uniqueId', 'operator' => 'not_contains', 'value' => 'xx']]]);

        // Only the table's own entities are counted there, and it contributes its first page × size rows.
        self::assertSame(['SELECT count(*) FROM aaxis_ontology_data d WHERE NOT (strpos(lower(d.unique_id), lower(:dv0)) > 0) AND d.entity_id IN (10)'], $this->sqlOf('fetchOne'));
        self::assertStringEndsWith('ORDER BY d.updated_at DESC, d.id DESC LIMIT 2', $this->sqlOf('fetchAllAssociative')[0]);
        self::assertSame(3, $page['total'], 'two table rows plus the one bucket record the filter keeps');
        self::assertSame(['SO-7', 'IN-1'], array_column($page['rows'], 'uniqueId'), 'newest first across both');
        self::assertSame('{"a": 1}', $page['rows'][0]['payload']);
        self::assertSame([
            'id' => 'bucket:11:IN-1', 'bucket' => true, 'system' => 'ERP', 'entity' => 'Invoice', 'systemId' => 1, 'entityId' => 11,
            'uniqueId' => 'IN-1', 'uuid' => 'b-1', 'version' => 4, 'payload' => '{"n":1}', 'updatedAt' => '2026-03-03T10:00:00+00:00',
        ], $page['rows'][1]);
        self::assertSame(['SELECT id, payload::text FROM aaxis_ontology_data WHERE id IN (7)'], $this->sqlOf('fetchAllKeyValue'));
    }

    public function testTheMergeSortsLowercasedTextByByteOnBothSides(): void
    {
        $this->invoices->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->answers['fetchOne'] = static fn (): int => 1;
        $this->answers['fetchAllAssociative'] = static fn (): array => [self::tableRow(7, 10, 'b')];
        $this->store->method('listLatest')->willReturn([
            ['uniqueId' => 'C', 'version' => 1, 'uuid' => 'x', 'updatedAt' => '2026-03-03T10:00:00+00:00', 'payload' => []],
        ]);

        $page = $this->page(['page' => 5, 'sort' => ['key' => 'uniqueId', 'dir' => 'asc']]);

        self::assertStringContainsString('ORDER BY lower(d.unique_id) COLLATE "C" ASC', $this->sqlOf('fetchAllAssociative')[0]);
        self::assertStringEndsWith('LIMIT 1', $this->sqlOf('fetchAllAssociative')[0], 'never more than the table holds');
        self::assertSame(['b', 'C'], array_column($page['rows'], 'uniqueId'), 'case ignored');
        self::assertSame(1, $page['page'], 'page 5 of 2 records is the first');
    }

    public function testABucketOnlyListingNeverReadsTheTable(): void
    {
        $this->orders->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->invoices->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->store->method('listLatest')->willReturn([
            ['uniqueId' => 'A', 'version' => 1, 'uuid' => 'x', 'updatedAt' => '2026-03-03T10:00:00+00:00', 'payload' => []],
        ]);

        $page = $this->page([]);

        self::assertSame(2, $page['total']);
        self::assertSame([], $this->sqlOf('fetchOne'));
        self::assertSame([], $this->sqlOf('fetchAllKeyValue'), 'no table row on the page, no payload query');
    }

    public function testANameFilterKeepsTheBucketOutWhenItsEntityDoesNotMatch(): void
    {
        $this->invoices->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->answers['fetchFirstColumn'] = static fn (): array => [10];
        $this->store->expects(self::never())->method('listLatest');

        $this->page(['filters' => [['key' => 'entity', 'operator' => 'equals', 'value' => 'Order']]]);

        self::assertSame(['SELECT count(*) FROM aaxis_ontology_data d WHERE 1 = 1 AND d.entity_id IN (10)'], $this->sqlOf('fetchOne'));
    }

    public function testAnInternalSystemEntityIsNeverBucketBacked(): void
    {
        $this->erp->setExternal(false);
        $this->invoices->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->store->expects(self::never())->method('listLatest');

        $this->page([]);

        self::assertSame(['SELECT count(*) FROM aaxis_ontology_data d WHERE 1 = 1'], $this->sqlOf('fetchOne'));
    }
}
