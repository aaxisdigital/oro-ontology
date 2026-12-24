<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntityAttribute;
use Aaxis\Bundle\OntologyBundle\Exception\OntologyApiException;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityReader;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures\InternalCategory;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures\InternalEntityWorld;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures\InternalOwner;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures\InternalProduct;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures\InternalStamped;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures\ProductStatus;
use Doctrine\DBAL\Driver\Exception as DriverExceptionInterface;
use Doctrine\DBAL\Exception\DriverException;
use PHPUnit\Framework\TestCase;

class OroEntityReaderTest extends TestCase
{
    private const string ALL_SELECTS = 'e.id AS id, e.sku AS sku, e.name AS name, e.price AS price, e.qty AS qty, e.active AS active, '
        . 'e.weight AS weight, e.createdAt AS createdAt, e.releaseDate AS releaseDate, e.openingTime AS openingTime, '
        . 'e.tags AS tags, e.meta AS meta';

    private InternalEntityWorld $world;
    private OroEntityReader $reader;

    protected function setUp(): void
    {
        $this->world = new InternalEntityWorld(fn (string $class) => $this->createMock($class));
        $this->reader = new OroEntityReader($this->world->registry);
    }

    /**
     * @param array<int, string> $attributes
     */
    private function entity(string $uniqueAttribute = 'sku', array $attributes = [], ?string $class = InternalProduct::class): OntologyEntity
    {
        $entity = (new OntologyEntity())->setName($class)->setUniqueAttribute($uniqueAttribute);
        foreach ($attributes as $name) {
            $entity->addAttribute((new OntologyEntityAttribute())->setName($name));
        }

        return $entity;
    }

    private function assertUnreadable(callable $call, string $reason): void
    {
        try {
            $call();
            self::fail('an OntologyApiException was expected');
        } catch (OntologyApiException $e) {
            self::assertSame(422, $e->getStatusCode());
            self::assertSame('internal_entity_unreadable', $e->getErrorCode());
            self::assertStringContainsString($reason, $e->getMessage());
        }
    }

    // --- readById -----------------------------------------------------------------------------

    public function testReadByIdSelectsEveryScalarColumnWhenNoAttributesAreConfigured(): void
    {
        $this->world->results = [[['id' => 7, 'sku' => 'A-1']]];

        $row = $this->reader->readById($this->entity(), 'A-1');

        self::assertSame(['id' => 7, 'sku' => 'A-1'], $row);
        self::assertSame(
            'SELECT ' . self::ALL_SELECTS . ' FROM ' . InternalProduct::class . ' e WHERE e.sku = :uid ORDER BY e.id ASC',
            $this->world->lastDql()
        );
        self::assertSame(['uid' => 'A-1'], $this->world->queries[0]['parameters']);
        self::assertSame(1, $this->world->queries[0]['maxResults']);
    }

    public function testReadByIdReturnsNullWhenNothingMatches(): void
    {
        $this->world->results = [[]];

        self::assertNull($this->reader->readById($this->entity(), 'nope'));
    }

    public function testConfiguredAttributesDriveTheSelectList(): void
    {
        $this->world->results = [[]];
        // 'ghost' does not exist: dropped; a to-one association becomes IDENTITY(); a to-many one is
        // read after, through the owner id selected for it; blank and duplicate names are ignored.
        $entity = $this->entity('sku', ['sku', ' name ', 'category', 'variants', 'ghost', '', 'name']);

        $this->reader->readById($entity, 'A');

        self::assertStringStartsWith(
            'SELECT e.sku AS sku, e.name AS name, IDENTITY(e.category) AS category, e.id AS aaxis_owner_id FROM ',
            $this->world->lastDql()
        );
    }

    public function testANonNumericIdAgainstAnIntegerColumnIsNotFoundWithoutQuerying(): void
    {
        self::assertNull($this->reader->readById($this->entity('id'), 'abc'));
        self::assertSame([], $this->world->queries);

        $this->world->results = [[['id' => 12]]];
        self::assertSame(['id' => 12], $this->reader->readById($this->entity('id'), '12'));
    }

    public function testTheUniqueAttributeMayBeAToOneAssociationComparedByTheRelatedId(): void
    {
        self::assertNull($this->reader->readById($this->entity('category'), 'abc'), 'the related id is an integer');
        self::assertSame([], $this->world->queries);

        $this->world->results = [[['category' => 3]]];
        $row = $this->reader->readById($this->entity('category'), '3');

        self::assertSame(['category' => 3], $row);
        self::assertStringContainsString('WHERE e.category = :uid', $this->world->lastDql());
    }

    public function testAStringKeyedAssociationAcceptsAnyValue(): void
    {
        $this->world->results = [[['owner' => 'ACME']]];

        self::assertSame(['owner' => 'ACME'], $this->reader->readById($this->entity('owner'), 'not-a-number'));
    }

    public function testAUniqueAttributeThatIsNotAFieldIsUnreadable(): void
    {
        $this->assertUnreadable(
            fn () => $this->reader->readById($this->entity('variants'), 'x'),
            'unique attribute "variants" is not one of its fields'
        );
    }

    /**
     * @dataProvider unmanagedEntityProvider
     */
    public function testAnEntityThatIsNotAManagedClassIsUnreadable(?string $class): void
    {
        $this->assertUnreadable(
            fn () => $this->reader->readById($this->entity('sku', [], $class), 'x'),
            'its name is not a managed OroCommerce entity class'
        );
    }

    /**
     * @return array<string, array{string|null}>
     */
    public static function unmanagedEntityProvider(): array
    {
        return ['unknown class' => ['App\\Nope'], 'blank name' => ['  '], 'no name' => [null]];
    }

    public function testAClassWhoseMetadataCannotBeLoadedIsUnreadable(): void
    {
        $this->world->metadataFails = true;

        $this->assertUnreadable(
            fn () => $this->reader->searchableFields($this->entity()),
            'its name is not a managed OroCommerce entity class'
        );
    }

    public function testAnAttributeSwitchedOffIsLeftOutOfReadsAndSearches(): void
    {
        $this->world->results = [[]];
        $entity = $this->entity('sku', ['sku', 'name', 'category', 'variants']);
        foreach ($entity->getAttributes() as $attribute) {
            $attribute->setEnabled(\in_array($attribute->getName(), ['sku', 'name'], true));
        }

        $this->reader->readById($entity, 'A');

        // The switched-off relations are neither selected nor looked up afterwards.
        self::assertStringStartsWith('SELECT e.sku AS sku, e.name AS name FROM ', $this->world->lastDql());
        self::assertCount(1, $this->world->queries);
        self::assertSame(['sku', 'name'], $this->reader->searchableFields($entity));
    }

    public function testAnEntityWhoseAttributesAreAllSwitchedOffReadsNothingRatherThanEveryColumn(): void
    {
        $entity = $this->entity('sku', ['sku', 'name']);
        foreach ($entity->getAttributes() as $attribute) {
            $attribute->setEnabled(false);
        }

        $this->assertUnreadable(fn () => $this->reader->readById($entity, 'x'), 'none of its attributes is a readable field');
    }

    public function testAnEntityWhoseAttributesAreAllStaleIsUnreadable(): void
    {
        $this->assertUnreadable(
            fn () => $this->reader->readById($this->entity('sku', ['ghost', '  ']), 'x'),
            'none of its attributes is a readable field'
        );
    }

    // --- normalization ------------------------------------------------------------------------

    public function testRowsAreMadeJsonSafe(): void
    {
        $when = new \DateTimeImmutable('2026-03-04 05:06:07', new \DateTimeZone('UTC'));
        $this->world->results = [[[
            'id' => 1,
            'createdAt' => $when,
            'releaseDate' => $when,
            'openingTime' => $when,
            'aliasDate' => $when,
            'status' => ProductStatus::Active,
            'label' => new class () implements \Stringable {
                public function __toString(): string
                {
                    return 'shown';
                }
            },
            'blob' => new \stdClass(),
            'tags' => ['a', 'b'],
            'price' => '1.50',
            'nothing' => null,
        ]]];

        $row = $this->reader->readById($this->entity(), 'x');

        self::assertSame([
            'id' => 1,
            'createdAt' => '2026-03-04T05:06:07+00:00',
            'releaseDate' => '2026-03-04',
            'openingTime' => '05:06:07',
            'aliasDate' => '2026-03-04T05:06:07+00:00',
            'status' => 'active',
            'label' => 'shown',
            'blob' => null,
            'tags' => ['a', 'b'],
            'price' => '1.50',
            'nothing' => null,
        ], $row);
    }

    // --- readByAttribute ----------------------------------------------------------------------

    public function testReadByAttributeReturnsEveryMatchingRecordOrderedByIdentifier(): void
    {
        $this->world->results = [[['id' => 1, 'name' => 'x'], ['id' => 2, 'name' => 'x']]];

        $rows = $this->reader->readByAttribute($this->entity(), ' name ', 'x');

        self::assertSame([['id' => 1, 'name' => 'x'], ['id' => 2, 'name' => 'x']], $rows);
        self::assertSame(
            'SELECT ' . self::ALL_SELECTS . ' FROM ' . InternalProduct::class . ' e WHERE e.name = :val ORDER BY e.id ASC',
            $this->world->lastDql()
        );
        self::assertSame(['val' => 'x'], $this->world->queries[0]['parameters']);
    }

    public function testReadByAttributeRejectsAnAttributeThatIsNotAReadableField(): void
    {
        $this->assertUnreadable(
            fn () => $this->reader->readByAttribute($this->entity('sku', ['sku']), 'name', 'x'),
            '"name" is not one of its readable attributes'
        );
        $this->assertUnreadable(
            fn () => $this->reader->readByAttribute($this->entity(), 'name; DROP TABLE x', 'x'),
            'is not one of its readable attributes'
        );
        self::assertSame([], $this->world->queries, 'user input must never reach the DQL');
    }

    public function testAValueTheColumnCannotHoldMeansNoMatch(): void
    {
        $this->world->results = [$this->driverError('22P02')];

        self::assertSame([], $this->reader->readByAttribute($this->entity(), 'qty', 'letters'));
    }

    public function testOtherDatabaseErrorsPropagate(): void
    {
        $error = $this->driverError('42703');
        $this->world->results = [$error];

        $this->expectExceptionObject($error);
        $this->reader->readByAttribute($this->entity(), 'qty', '1');
    }

    private function driverError(string $sqlState): DriverException
    {
        return new DriverException(new class ($sqlState) extends \Exception implements DriverExceptionInterface {
            public function __construct(private readonly string $state)
            {
                parent::__construct('SQLSTATE ' . $state);
            }

            public function getSQLState(): string
            {
                return $this->state;
            }
        }, null);
    }

    // --- searchableFields + readAll -----------------------------------------------------------

    public function testSearchableFieldsAreTheReadablePayloadFields(): void
    {
        self::assertSame(
            ['id', 'sku', 'name', 'price', 'qty', 'active', 'weight', 'createdAt', 'releaseDate', 'openingTime', 'tags', 'meta'],
            $this->reader->searchableFields($this->entity())
        );
        self::assertSame(['sku', 'category', 'variants'], $this->reader->searchableFields($this->entity('sku', ['sku', 'category', 'variants', 'ghost'])));
    }

    public function testReadAllOrdersByAFieldWithAnIdentifierTiebreak(): void
    {
        $this->world->results = [[['id' => 2, 'sku' => 'b'], ['id' => 1, 'sku' => 'a']]];

        $rows = $this->reader->readAll($this->entity(), ' sku ', 'desc', 50);

        self::assertSame([['id' => 2, 'sku' => 'b'], ['id' => 1, 'sku' => 'a']], $rows);
        self::assertSame(
            'SELECT ' . self::ALL_SELECTS . ' FROM ' . InternalProduct::class . ' e ORDER BY e.sku DESC, e.id ASC',
            $this->world->lastDql()
        );
        self::assertSame(50, $this->world->queries[0]['maxResults']);
    }

    /**
     * @dataProvider readAllOrderProvider
     */
    public function testReadAllOrdering(?string $orderBy, string $direction, ?int $limit, string $expectedOrder, ?int $expectedLimit): void
    {
        $this->reader->readAll($this->entity(), $orderBy, $direction, $limit);

        self::assertStringEndsWith(' e ORDER BY ' . $expectedOrder, $this->world->lastDql());
        self::assertSame($expectedLimit, $this->world->queries[0]['maxResults']);
    }

    /**
     * @return array<string, array{string|null, string, int|null, string, int|null}>
     */
    public static function readAllOrderProvider(): array
    {
        return [
            'default' => [null, 'ASC', null, 'e.id ASC', null],
            'ascending field' => ['name', 'ASC', 10, 'e.name ASC, e.id ASC', 10],
            'unknown direction falls back to ASC' => ['name', 'sideways', null, 'e.name ASC, e.id ASC', null],
            'not a field is ignored' => ['ghost', 'DESC', 0, 'e.id ASC', null],
            'an association is not an order field' => ['category', 'DESC', -3, 'e.id ASC', null],
            'injection attempt is ignored' => ['name DESC; DROP', 'DESC', null, 'e.id ASC', null],
        ];
    }

    // --- readRecent / countRecent (Export…) -----------------------------------------------------

    /** The category, given an updatedAt: an entity that keeps when its records changed. */
    private function stamped(): OntologyEntity
    {
        $this->world->metadata[InternalStamped::class] = InternalEntityWorld::simpleMetadata(InternalStamped::class, 'id', 'integer', ['name' => 'string', 'updatedAt' => 'datetime']);

        return $this->entity('id', [], InternalStamped::class);
    }

    public function testReadRecentReadsAPageMostRecentlyChangedFirst(): void
    {
        $since = new \DateTimeImmutable('2026-12-01 00:00:00', new \DateTimeZone('UTC'));
        $this->world->results = [[['id' => 3, 'name' => 'c', 'updatedAt' => new \DateTime('2026-12-02 10:00:00', new \DateTimeZone('UTC'))]]];

        $rows = $this->reader->readRecent($this->stamped(), 500, 250, $since);

        self::assertSame([['id' => 3, 'name' => 'c', 'updatedAt' => '2026-12-02T10:00:00+00:00']], $rows);
        self::assertSame(
            'SELECT e.id AS id, e.name AS name, e.updatedAt AS updatedAt FROM ' . InternalStamped::class
            . ' e WHERE e.updatedAt > :since ORDER BY e.updatedAt DESC, e.id DESC',
            $this->world->lastDql()
        );
        self::assertSame(['since' => $since], $this->world->queries[0]['parameters']);
        self::assertSame([500, 250], [$this->world->queries[0]['firstResult'], $this->world->queries[0]['maxResults']]);
    }

    public function testWithoutAModificationTimeTheNewestIdComesFirstAndSinceIsRefused(): void
    {
        $this->world->results = [[]];

        $this->reader->readRecent($this->entity('sku', ['sku']), -5, 0);

        self::assertStringEndsWith(' e ORDER BY e.id DESC', $this->world->lastDql());
        self::assertSame([0, 1], [$this->world->queries[0]['firstResult'], $this->world->queries[0]['maxResults']]);
        $this->assertUnreadable(
            fn () => $this->reader->countRecent($this->entity(), new \DateTimeImmutable()),
            'it keeps no modification time to filter on'
        );
    }

    public function testCountRecentCountsAllOrThoseChangedSince(): void
    {
        $this->world->results = [12, 4];
        $entity = $this->stamped();
        $since = new \DateTimeImmutable('2026-12-01', new \DateTimeZone('UTC'));

        self::assertSame(12, $this->reader->countRecent($entity));
        self::assertSame(4, $this->reader->countRecent($entity, $since));

        self::assertSame('SELECT COUNT(e) FROM ' . InternalStamped::class . ' e', $this->world->queries[0]['dql']);
        self::assertSame('SELECT COUNT(e) FROM ' . InternalStamped::class . ' e WHERE e.updatedAt > :since', $this->world->queries[1]['dql']);
        self::assertSame(['since' => $since], $this->world->queries[1]['parameters']);
    }

    // --- readByIdentifiers -------------------------------------------------------------------------

    public function testReadByIdentifiersKeysTheRecordsByTheEntitysOwnIdentifier(): void
    {
        $this->world->results = [[['sku' => 'A', 'aaxis_record_id' => 7], ['sku' => 'B', 'aaxis_record_id' => 9]]];

        $records = $this->reader->readByIdentifiers($this->entity('sku', ['sku']), [7, '9', 7, 12]);

        // The identifier is read under its own alias and left out of the payload; ids without a
        // record are simply absent.
        self::assertSame(['7' => ['sku' => 'A'], '9' => ['sku' => 'B']], $records);
        self::assertSame(
            'SELECT e.sku AS sku, e.id AS aaxis_record_id FROM ' . InternalProduct::class . ' e WHERE e.id IN (:ids)',
            $this->world->lastDql()
        );
        self::assertSame(['ids' => ['7', '9', '12']], $this->world->queries[0]['parameters']);
    }

    public function testReadByIdentifiersReadsRelationsLikeEveryOtherRead(): void
    {
        $this->world->results = [
            [['sku' => 'A', 'aaxis_owner_id' => 1, 'aaxis_record_id' => 1]],
            [['aaxis_owner_id' => 1, 'id' => 30, 'name' => 'red']],
        ];

        $records = $this->reader->readByIdentifiers($this->entity('sku', ['sku', 'variants']), [1]);

        self::assertSame(['1' => ['sku' => 'A', 'variants' => [['id' => 30, 'name' => 'red']]]], $records);
    }

    public function testReadByIdentifiersRefusesACompositeIdentifier(): void
    {
        $this->world->metadata[InternalProduct::class]->isIdentifierComposite = true;

        $this->assertUnreadable(fn () => $this->reader->readByIdentifiers($this->entity('sku', ['sku']), [1]), 'composite');
    }

    // --- to-many attributes -----------------------------------------------------------------------

    public function testAToManyAttributeIsTheListOfRelatedRecordsInTheAttributesOrder(): void
    {
        $this->world->results = [
            [['variants' => null, 'sku' => 'A', 'aaxis_owner_id' => 1], ['sku' => 'B', 'aaxis_owner_id' => 2]],
            [['aaxis_owner_id' => 1, 'id' => 30, 'name' => 'red'], ['aaxis_owner_id' => 1, 'id' => 31, 'name' => 'blue']],
        ];

        $rows = $this->reader->readAll($this->entity('sku', ['variants', 'sku']));

        self::assertSame([
            ['variants' => [['id' => 30, 'name' => 'red'], ['id' => 31, 'name' => 'blue']], 'sku' => 'A'],
            ['variants' => [], 'sku' => 'B'],
        ], $rows);
        self::assertSame(
            'SELECT e.id AS aaxis_owner_id, r.id AS id, r.name AS name FROM ' . InternalProduct::class
            . ' e JOIN e.variants r WHERE e.id IN (:owners) ORDER BY r.id ASC',
            $this->world->lastDql()
        );
        self::assertSame(['owners' => [1, 2]], $this->world->queries[1]['parameters']);
    }

    public function testOwnersAreLookedUpAThousandAtATime(): void
    {
        $owners = array_map(static fn (int $i): array => ['aaxis_owner_id' => $i], range(1, 1001));
        $this->world->results = [$owners, [], [['aaxis_owner_id' => 1001, 'id' => 5, 'name' => 'x']]];

        $rows = $this->reader->readAll($this->entity('id', ['variants']));

        self::assertCount(3, $this->world->queries);
        self::assertCount(1000, $this->world->queries[1]['parameters']['owners']);
        self::assertSame([1001], $this->world->queries[2]['parameters']['owners']);
        self::assertSame(['variants' => [['id' => 5, 'name' => 'x']]], $rows[1000]);
        self::assertSame(['variants' => []], $rows[0]);
    }

    public function testAToOneAttributeIsTheRelatedRecordWithoutCredentials(): void
    {
        $this->world->metadata[InternalOwner::class] = InternalEntityWorld::simpleMetadata(
            InternalOwner::class,
            'code',
            'string',
            ['name' => 'string', 'password' => 'string', 'apiToken' => 'string', 'serialized_data' => 'json']
        );
        $this->world->results = [
            [['sku' => 'A', 'owner' => 'ACME'], ['sku' => 'B', 'owner' => null], ['sku' => 'C', 'owner' => 'GONE'], ['sku' => 'D', 'owner' => 'ACME']],
            [['code' => 'ACME', 'name' => 'Acme Inc.']],
        ];

        $rows = $this->reader->readAll($this->entity('sku', ['sku', 'owner']));

        self::assertSame([
            ['sku' => 'A', 'owner' => ['code' => 'ACME', 'name' => 'Acme Inc.']],
            ['sku' => 'B', 'owner' => null],
            // An id whose record cannot be read keeps just the id.
            ['sku' => 'C', 'owner' => ['code' => 'GONE']],
            ['sku' => 'D', 'owner' => ['code' => 'ACME', 'name' => 'Acme Inc.']],
        ], $rows);
        self::assertSame('SELECT r.code AS code, r.name AS name FROM ' . InternalOwner::class . ' r WHERE r.code IN (:ids)', $this->world->lastDql());
        self::assertSame(['ids' => ['ACME', 'GONE']], $this->world->queries[1]['parameters']);
    }

    public function testNoRelatedIdNeedsNoLookup(): void
    {
        $this->world->results = [[['sku' => 'A', 'category' => null]]];

        self::assertSame([['sku' => 'A', 'category' => null]], $this->reader->readAll($this->entity('sku', ['sku', 'category'])));
        self::assertCount(1, $this->world->queries);
    }

    public function testNoRowsNeedNoToManyLookup(): void
    {
        $this->world->results = [[]];

        self::assertSame([], $this->reader->readRecent($this->entity('sku', ['sku', 'variants']), 0, 10));
        self::assertCount(1, $this->world->queries);
    }

    public function testAToManyAttributeCannotBeSearchedOn(): void
    {
        $this->assertUnreadable(
            fn () => $this->reader->readByAttribute($this->entity('sku', ['sku', 'variants']), 'variants', '3'),
            '"variants" is a to-many relation, which cannot be searched on'
        );
    }

    public function testAnEntityWithACompositeIdentifierCarriesNoToMany(): void
    {
        $this->world->metadata[InternalProduct::class]->isIdentifierComposite = true;

        self::assertSame(['sku'], $this->reader->searchableFields($this->entity('sku', ['sku', 'variants'])));
    }
}
