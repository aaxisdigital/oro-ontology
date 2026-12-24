<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologySystem;
use Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore;
use Aaxis\Bundle\OntologyBundle\Manager\EntityRecordExporter;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityReader;
use Doctrine\DBAL\Connection;
use OpenSpout\Reader\XLSX\Reader;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

class EntityRecordExporterTest extends TestCase
{
    private Connection&MockObject $connection;
    private BucketEntityDataStore&MockObject $store;
    private OroEntityReader&MockObject $reader;
    private EntityRecordExporter $exporter;

    /** @var list<array{string, array<string, mixed>}> */
    private array $statements = [];

    protected function setUp(): void
    {
        $this->connection = $this->createMock(Connection::class);
        $this->store = $this->createMock(BucketEntityDataStore::class);
        $this->reader = $this->createMock(OroEntityReader::class);
        $this->exporter = new EntityRecordExporter($this->connection, $this->store, $this->reader);
    }

    private static function entity(bool $external = true, string $storage = OntologyEntity::STORAGE_DEFAULT): OntologyEntity
    {
        $entity = (new OntologyEntity())->setName('Order')->setUniqueAttribute('id')->setStorageMode($storage)
            ->setSystem((new OntologySystem())->setName('ERP')->setExternal($external));
        (new \ReflectionProperty(OntologyEntity::class, 'id'))->setValue($entity, 42);

        return $entity;
    }

    /**
     * Table rows newest first, `$count` of them, ids descending.
     *
     * @return list<array<string, mixed>>
     */
    private static function rows(int $from, int $count): array
    {
        return array_map(static fn (int $i): array => [
            'id' => $from - $i, 'updated_at' => '2026-12-10 10:00:00',
            'payload' => json_encode(['id' => 'R' . ($from - $i), 'qty' => $i, 'tags' => ['x']]),
        ], range(0, $count - 1));
    }

    /** @param list<list<array<string, mixed>>> $batches */
    private function serveBatches(array $batches): void
    {
        $this->connection->method('fetchAllAssociative')->willReturnCallback(function (string $sql, array $params) use (&$batches): array {
            $this->statements[] = [$sql, $params];

            return array_shift($batches) ?? [];
        });
    }

    /** @param array<string, mixed> $selection */
    private function export(OntologyEntity $entity, array $selection): string
    {
        $out = fopen('php://memory', 'w+');
        $this->exporter->write($entity, EntityRecordExporter::parseSelection($selection, 'id', ['id', 'qty', 'tags', 'name']), $out);
        rewind($out);

        return (string) stream_get_contents($out);
    }

    // --- parsing ----------------------------------------------------------------------------------

    public function testNoFilterValueMeansNoFilter(): void
    {
        self::assertSame(['limit' => null, 'since' => null], EntityRecordExporter::parseFilter(null, ' '));
        self::assertSame(['limit' => 5, 'since' => null], EntityRecordExporter::parseFilter(' 5 ', ''));
    }

    public function testSinceIsReadAsAnInstantInUtc(): void
    {
        $since = EntityRecordExporter::parseFilter(null, '2026-12-10T10:15:00-03:00')['since'];

        self::assertSame('2026-12-10 13:15:00 UTC', $since?->format('Y-m-d H:i:s e'));
    }

    /**
     * @dataProvider badFilters
     */
    public function testBadFiltersAreRefused(mixed $limit, mixed $since, string $message): void
    {
        $this->expectException(\InvalidArgumentException::class);
        $this->expectExceptionMessage($message);

        EntityRecordExporter::parseFilter($limit, $since);
    }

    /**
     * @return iterable<string, array{mixed, mixed, string}>
     */
    public static function badFilters(): iterable
    {
        yield 'both' => ['10', '2026-12-10', 'not both'];
        yield 'zero rows' => ['0', null, 'at least 1'];
        yield 'not a number' => ['many', null, 'whole number'];
        yield 'not a date' => [null, 'soon-ish', 'date and time'];
        yield 'not a string date' => [null, ['x'], 'date and time'];
    }

    public function testTheSelectionPutsTheUniqueAttributeFirstAndKeepsTheEntityOrder(): void
    {
        $selection = EntityRecordExporter::parseSelection(
            ['format' => 'csv', 'attributes' => ['name', ' qty ', 'id', 'qty', ''], 'limit' => 3],
            'id',
            ['id', 'qty', 'tags', 'name']
        );

        self::assertSame(['attributes' => ['id', 'qty', 'name'], 'format' => 'csv', 'limit' => 3, 'since' => null], $selection);
    }

    /**
     * @dataProvider badSelections
     *
     * @param array<string, mixed> $input
     */
    public function testBadSelectionsAreRefused(array $input, string $message): void
    {
        $this->expectException(\InvalidArgumentException::class);
        $this->expectExceptionMessage($message);

        EntityRecordExporter::parseSelection($input, 'id', ['id', 'qty']);
    }

    /**
     * @return iterable<string, array{array<string, mixed>, string}>
     */
    public static function badSelections(): iterable
    {
        yield 'no format' => [['attributes' => ['qty']], 'export format'];
        yield 'unknown format' => [['format' => 'xls', 'attributes' => ['qty']], 'export format'];
        yield 'only the unique id' => [['format' => 'json', 'attributes' => ['id']], 'besides the unique id'];
        yield 'no attributes' => [['format' => 'json', 'attributes' => 'qty'], 'besides the unique id'];
        yield 'an unknown attribute' => [['format' => 'json', 'attributes' => ['qty', 'nope']], '"nope" is not an attribute'];
        yield 'a bad filter' => [['format' => 'json', 'attributes' => ['qty'], 'limit' => 'x'], 'whole number'];
    }

    // --- counting ---------------------------------------------------------------------------------

    public function testATableEntityIsCountedInSqlCappedByTheLimit(): void
    {
        $this->connection->method('fetchOne')->willReturnCallback(function (string $sql, array $params): int {
            $this->statements[] = [$sql, $params];

            return 30;
        });

        self::assertSame(30, $this->exporter->count(self::entity(), null, null));
        self::assertSame(10, $this->exporter->count(self::entity(), 10, new \DateTimeImmutable('2026-12-01 08:00:00', new \DateTimeZone('UTC'))));

        self::assertSame(['SELECT count(*) FROM aaxis_ontology_data d WHERE d.entity_id = :entity', ['entity' => 42]], $this->statements[0]);
        self::assertSame(
            ['SELECT count(*) FROM aaxis_ontology_data d WHERE d.entity_id = :entity AND d.updated_at > :since', ['entity' => 42, 'since' => '2026-12-01 08:00:00']],
            $this->statements[1]
        );
    }

    public function testAnInternalEntityIsCountedOnItsOroTable(): void
    {
        $since = new \DateTimeImmutable('2026-12-01');
        $this->reader->expects(self::once())->method('countRecent')->with(self::anything(), $since)->willReturn(7);

        self::assertSame(7, $this->exporter->count(self::entity(false), null, $since));
    }

    public function testABucketEntityCountsItsKeysOrTheRecordsChangedSince(): void
    {
        $this->store->method('isConfigured')->willReturn(true);
        $this->store->method('countLatest')->willReturn(3);
        $this->store->method('listLatest')->willReturn([
            ['updatedAt' => '2026-12-05T00:00:00+00:00', 'payload' => ['id' => 'a']],
            ['updatedAt' => '2026-11-01T00:00:00+00:00', 'payload' => ['id' => 'b']],
            ['updatedAt' => 'garbage', 'payload' => ['id' => 'c']],
        ]);
        $entity = self::entity(true, OntologyEntity::STORAGE_BUCKET);

        self::assertSame(3, $this->exporter->count($entity, null, null));
        self::assertSame(1, $this->exporter->count($entity, null, new \DateTimeImmutable('2026-12-01T00:00:00Z')));
    }

    // --- reading ----------------------------------------------------------------------------------

    public function testTableRecordsStreamInKeysetBatchesNewestFirst(): void
    {
        $this->serveBatches([self::rows(1000, 500), self::rows(500, 2)]);

        $payloads = iterator_to_array($this->exporter->records(self::entity(), null, null), false);

        self::assertCount(502, $payloads);
        self::assertSame(['id' => 'R1000', 'qty' => 0, 'tags' => ['x']], $payloads[0]);
        self::assertSame(
            'SELECT d.id, d.updated_at, d.payload::text AS payload FROM aaxis_ontology_data d WHERE d.entity_id = :entity ORDER BY d.updated_at DESC, d.id DESC LIMIT 500',
            $this->statements[0][0]
        );
        // The next batch starts just below the last row of this one.
        self::assertStringContainsString('AND (d.updated_at, d.id) < (:lastAt, :lastId) ORDER BY', $this->statements[1][0]);
        self::assertSame(['entity' => 42, 'lastAt' => '2026-12-10 10:00:00', 'lastId' => 501], $this->statements[1][1]);
        self::assertCount(2, $this->statements, 'a short batch is the last one');
    }

    public function testTheLimitStopsTheReadAndSinceFiltersIt(): void
    {
        $this->serveBatches([self::rows(10, 3)]);

        $payloads = iterator_to_array($this->exporter->records(self::entity(), 2, new \DateTimeImmutable('2026-12-01T00:00:00Z')), false);

        self::assertSame(['R10', 'R9'], array_column($payloads, 'id'));
        self::assertSame(['entity' => 42, 'since' => '2026-12-01 00:00:00'], $this->statements[0][1]);
        self::assertStringContainsString(' AND d.updated_at > :since ORDER BY', $this->statements[0][0]);
    }

    public function testARecordWithoutPayloadIsEmpty(): void
    {
        $this->serveBatches([[['id' => 1, 'updated_at' => '2026-12-10 10:00:00', 'payload' => null], ['id' => 2, 'updated_at' => '2026-12-10 10:00:00', 'payload' => '"x"']]]);

        self::assertSame([[], []], iterator_to_array($this->exporter->records(self::entity(), null, null), false));
    }

    public function testInternalRecordsArePagedUntilAShortPage(): void
    {
        $pages = [array_fill(0, 500, ['id' => 1]), [['id' => 2]]];
        $this->reader->expects(self::exactly(2))->method('readRecent')
            ->willReturnCallback(static function (OntologyEntity $entity, int $offset, int $size) use (&$pages): array {
                self::assertSame(500, $size);

                return array_shift($pages);
            });

        self::assertCount(501, iterator_to_array($this->exporter->records(self::entity(false), null, null), false));
    }

    public function testBucketRecordsComeMostRecentFirst(): void
    {
        $this->store->method('isConfigured')->willReturn(true);
        $this->store->method('listLatest')->willReturn([
            ['updatedAt' => '2026-12-01T00:00:00+00:00', 'payload' => ['id' => 'old']],
            ['updatedAt' => '2026-12-09T00:00:00+00:00', 'payload' => ['id' => 'new']],
            ['updatedAt' => null, 'payload' => 'not an object'],
        ]);

        $payloads = iterator_to_array($this->exporter->records(self::entity(true, OntologyEntity::STORAGE_BUCKET), null, null), false);

        self::assertSame([['id' => 'new'], ['id' => 'old'], []], $payloads);
    }

    // --- writing ----------------------------------------------------------------------------------

    public function testJsonIsAListWithOneProjectedRecordPerLine(): void
    {
        $this->serveBatches([self::rows(2, 2)]);

        self::assertSame(
            "[\n{\"id\":\"R2\",\"tags\":[\"x\"]},\n{\"id\":\"R1\",\"tags\":[\"x\"]}\n]\n",
            $this->export(self::entity(), ['format' => 'json', 'attributes' => ['tags']])
        );
    }

    public function testAnEmptyJsonExportIsAnEmptyList(): void
    {
        $this->serveBatches([]);

        self::assertSame("[]\n", $this->export(self::entity(), ['format' => 'json', 'attributes' => ['qty']]));
    }

    public function testCsvHasAHeaderAndOneCellPerAttribute(): void
    {
        $this->serveBatches([[
            ['id' => 2, 'updated_at' => '2026-12-10 10:00:00', 'payload' => json_encode(['id' => 'R2', 'qty' => 3, 'tags' => ['a', 'b'], 'name' => 'Say "hi"'])],
            ['id' => 1, 'updated_at' => '2026-12-10 10:00:00', 'payload' => json_encode(['id' => 'R1', 'name' => true])],
        ]]);

        self::assertSame(
            "id,qty,tags,name\nR2,3,\"[\"\"a\"\",\"\"b\"\"]\",\"Say \"\"hi\"\"\"\nR1,,,true\n",
            $this->export(self::entity(), ['format' => 'csv', 'attributes' => ['qty', 'tags', 'name']])
        );
    }

    public function testXlsxIsASpreadsheetWithABoldHeaderRow(): void
    {
        $this->serveBatches([[
            ['id' => 2, 'updated_at' => '2026-12-10 10:00:00', 'payload' => json_encode(['id' => 'R2', 'qty' => 3, 'name' => str_repeat('x', 40000)])],
        ]]);

        $bytes = $this->export(self::entity(), ['format' => 'xlsx', 'attributes' => ['qty', 'name']]);
        $file = tempnam(sys_get_temp_dir(), 'xlsx-test-');
        file_put_contents($file, $bytes);
        $reader = new Reader();
        $reader->open($file);
        $rows = [];
        foreach ($reader->getSheetIterator() as $sheet) {
            foreach ($sheet->getRowIterator() as $row) {
                $rows[] = $row->toArray();
            }
        }
        $reader->close();
        unlink($file);

        self::assertSame(['id', 'qty', 'name'], $rows[0]);
        self::assertSame(['R2', 3], \array_slice($rows[1], 0, 2));
        self::assertSame(32767, mb_strlen((string) $rows[1][2]), 'a cell longer than Excel holds is cut');
    }
}
