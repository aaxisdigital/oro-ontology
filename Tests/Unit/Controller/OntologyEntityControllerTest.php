<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Controller;

use Aaxis\Bundle\OntologyBundle\Controller\OntologyEntityController;
use Aaxis\Bundle\OntologyBundle\Dwl\DwlTransformer;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyData;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntityAttribute;
use Aaxis\Bundle\OntologyBundle\Entity\OntologySystem;
use Aaxis\Bundle\OntologyBundle\Exception\OntologyApiException;
use Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore;
use Aaxis\Bundle\OntologyBundle\Manager\DwlOutputFormatter;
use Aaxis\Bundle\OntologyBundle\Manager\DwlScriptGuard;
use Aaxis\Bundle\OntologyBundle\Manager\EntityRecordEraser;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityReader;
use Aaxis\Bundle\OntologyBundle\Tests\Unit\Controller\Fixtures\ControllerKit;
use Oro\Bundle\EntityBundle\Provider\EntityFieldProvider;
use Oro\Bundle\EntityBundle\Provider\EntityProvider;
use Doctrine\ORM\Mapping\ClassMetadata;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

class OntologyEntityControllerTest extends TestCase
{
    private const string VIEW_DATA = 'VIEW|entity:Aaxis\\Bundle\\OntologyBundle\\Entity\\OntologyData';
    private const string DELETE_DATA = 'DELETE|entity:Aaxis\\Bundle\\OntologyBundle\\Entity\\OntologyData';

    private ControllerKit $kit;
    private BucketEntityDataStore&MockObject $store;
    private EntityProvider&MockObject $entityProvider;
    private EntityFieldProvider&MockObject $fieldProvider;
    private OroEntityReader&MockObject $reader;
    private EntityRecordEraser&MockObject $eraser;
    private DwlScriptGuard&MockObject $guard;
    private DwlOutputFormatter&MockObject $formatter;
    private DwlTransformer&MockObject $dwl;
    private OntologyEntityController $controller;

    protected function setUp(): void
    {
        $this->kit = new ControllerKit(fn (string $class) => $this->createMock($class));
        $this->store = $this->createMock(BucketEntityDataStore::class);
        $this->store->method('isEnabled')->willReturn(false);
        $this->entityProvider = $this->createMock(EntityProvider::class);
        $this->fieldProvider = $this->createMock(EntityFieldProvider::class);
        $this->reader = $this->createMock(OroEntityReader::class);
        $this->guard = $this->createMock(DwlScriptGuard::class);
        $this->formatter = $this->createMock(DwlOutputFormatter::class);
        $this->dwl = $this->createMock(DwlTransformer::class);
        $this->eraser = $this->createMock(EntityRecordEraser::class);
        foreach ([
            BucketEntityDataStore::class => $this->store,
            EntityProvider::class => $this->entityProvider,
            EntityFieldProvider::class => $this->fieldProvider,
            OroEntityReader::class => $this->reader,
            DwlScriptGuard::class => $this->guard,
            DwlOutputFormatter::class => $this->formatter,
            DwlTransformer::class => $this->dwl,
            EntityRecordEraser::class => $this->eraser,
        ] as $id => $service) {
            $this->kit->set($id, $service);
        }
        $this->controller = $this->kit->wire(new OntologyEntityController());
    }

    private static function withId(object $object, int $id): object
    {
        (new \ReflectionProperty($object::class, 'id'))->setValue($object, $id);

        return $object;
    }

    private static function system(int $id, string $name, bool $external = true): OntologySystem
    {
        return self::withId((new OntologySystem())->setName($name)->setExternal($external), $id);
    }

    /**
     * @param array<string, array{string, bool}|string> $attributes name => datatype | [datatype, required]
     */
    private static function entity(int $id, string $name, ?OntologySystem $system, array $attributes = [], bool $forceDb = false): OntologyEntity
    {
        $entity = self::withId(
            (new OntologyEntity())->setName($name)->setSystem($system)->setUniqueAttribute('id')->setStorageMode($forceDb ? OntologyEntity::STORAGE_DB : OntologyEntity::STORAGE_DEFAULT),
            $id
        );
        foreach ($attributes as $attributeName => $spec) {
            [$datatype, $required] = \is_array($spec) ? $spec : [$spec, false];
            $entity->addAttribute((new OntologyEntityAttribute())->setName((string) $attributeName)->setDatatype($datatype)->setRequired($required));
        }

        return $entity;
    }

    private static function post(mixed $payload, string $method = 'POST'): Request
    {
        return Request::create('/', $method, [], [], [], [], \is_string($payload) ? $payload : json_encode($payload, JSON_THROW_ON_ERROR));
    }

    public function testTheIndexPageHasNoData(): void
    {
        self::assertSame([], $this->controller->indexAction());
    }

    // --- list ---------------------------------------------------------------------------------

    public function testTheListCarriesEveryEntityWithItsCountsLabelsAndTheDatatypeOptions(): void
    {
        $erp = self::system(1, 'ERP');
        $oro = self::system(2, 'OroCommerce', false);
        $order = self::entity(10, 'Order', $erp, ['id' => [OntologyEntityAttribute::TYPE_TEXT, true], 'qty' => OntologyEntityAttribute::TYPE_NUMBER, ' ' => 'text']);
        $product = self::entity(11, 'Oro\\Bundle\\ProductBundle\\Entity\\Product', $oro, ['sku' => 'text']);
        $ghost = self::entity(12, 'Oro\\Bundle\\Ghost', $oro);
        $this->kit->orm->repository(OntologyEntity::class)->method('findBy')->with([], ['name' => 'ASC'])->willReturn([$order, $product, $ghost]);
        $this->kit->orm->repository(OntologySystem::class)->method('findBy')->with([], ['name' => 'ASC'])->willReturn([$erp, $oro]);
        $this->kit->orm->queryResult = static function (string $dql): array|int {
            return match (true) {
                str_contains($dql, 'GROUP BY d.entity') => [['entityId' => '10', 'cnt' => '7']],
                str_contains($dql, 'SELECT COUNT(e) FROM Oro\\Bundle\\ProductBundle\\Entity\\Product') => 250,
                default => throw new \RuntimeException('not managed'),
            };
        };
        $this->entityProvider->method('getEntity')->willReturnCallback(static function (string $class): array {
            if ($class === 'Oro\\Bundle\\ProductBundle\\Entity\\Product') {
                return ['label' => 'Product'];
            }
            if ($class === 'Oro\\Bundle\\Ghost') {
                return ['label' => null];
            }
            throw new \RuntimeException('unknown');
        });
        $this->reader->method('searchableFields')->willReturnCallback(static function (OntologyEntity $entity): array {
            if ($entity->getName() === 'Oro\\Bundle\\Ghost') {
                throw new \RuntimeException('unreadable');
            }

            return ['id', 'sku', 'name'];
        });

        $body = ControllerKit::decode($this->controller->listAction());

        [$o, $p, $g] = $body['entities'];
        self::assertSame(
            [
                'id' => 10, 'name' => 'Order', 'displayName' => 'Order', 'uniqueAttribute' => 'id', 'enabled' => true, 'storageMode' => 'default',
                'hiddenAttributes' => [], 'canFilterModified' => true, 'systemId' => 1, 'systemName' => 'ERP', 'attributeCount' => 3,
                'attributes' => [
                    ['name' => 'id', 'datatype' => 'text', 'required' => true, 'enabled' => true],
                    ['name' => 'qty', 'datatype' => 'number', 'required' => false, 'enabled' => true],
                    ['name' => ' ', 'datatype' => 'text', 'required' => false, 'enabled' => true],
                ],
                'readerAttributes' => ['id', 'qty'],
                'recordCount' => 7, 'flowCount' => 0,
            ],
            $o
        );
        // An internal entity shows the Oro label, reads the Oro fields and counts its own table.
        self::assertSame(['Product', ['id', 'sku', 'name'], 250], [$p['displayName'], $p['readerAttributes'], $p['recordCount']]);
        // An unreadable/unlabelled one falls back to the class, the configured names and a zero count.
        self::assertSame(['Oro\\Bundle\\Ghost', [], 0], [$g['displayName'], $g['readerAttributes'], $g['recordCount']]);
        self::assertSame([['id' => 1, 'name' => 'ERP', 'external' => true], ['id' => 2, 'name' => 'OroCommerce', 'external' => false]], $body['systems']);
        self::assertSame(
            array_map(static fn (string $type): array => ['value' => $type, 'label' => 'aaxis.ontology.entity_attribute.datatype.' . $type], OntologyEntityAttribute::TYPES),
            $body['datatypes']
        );
    }

    public function testAnInternalEntityWhoseOroLabelCannotBeResolvedShowsItsClass(): void
    {
        $oro = self::system(2, 'OroCommerce', false);
        $this->kit->orm->repository(OntologyEntity::class)->method('findBy')->willReturn([self::entity(11, 'Oro\\Unknown', $oro)]);
        $this->kit->orm->repository(OntologySystem::class)->method('findBy')->willReturn([$oro]);
        $this->kit->orm->queryResult = static fn (string $dql): array|int => str_contains($dql, 'GROUP BY') ? [] : 0;
        $this->entityProvider->method('getEntity')->willThrowException(new \RuntimeException('Unknown entity'));
        $this->reader->method('searchableFields')->willReturn(['id']);

        self::assertSame('Oro\\Unknown', ControllerKit::decode($this->controller->listAction())['entities'][0]['displayName']);
    }

    public function testAnExternalEntityWithoutStoredRecordsCountsZero(): void
    {
        $erp = self::system(1, 'ERP');
        $this->kit->orm->repository(OntologyEntity::class)->method('findBy')->willReturn([self::entity(10, 'Order', $erp)]);
        $this->kit->orm->repository(OntologySystem::class)->method('findBy')->willReturn([$erp]);
        $this->kit->orm->queryResult = static fn (): array => [];

        self::assertSame(0, ControllerKit::decode($this->controller->listAction())['entities'][0]['recordCount']);
    }

    public function testBucketBackedEntitiesAreCountedByTheirKeyListing(): void
    {
        $store = $this->createMock(BucketEntityDataStore::class);
        $store->method('isEnabled')->willReturn(true);
        $store->method('countLatest')->willReturn(12);
        $this->kit->set(BucketEntityDataStore::class, $store);
        $erp = self::system(1, 'ERP');
        $this->kit->orm->repository(OntologyEntity::class)->method('findBy')->willReturn([
            self::entity(10, 'Order', $erp),
            self::entity(11, 'Legacy', $erp, [], true),
            self::entity(12, 'NoSystem', null),
        ]);
        $this->kit->orm->repository(OntologySystem::class)->method('findBy')->willReturn([$erp]);
        $this->kit->orm->queryResult = static fn (): array => [['entityId' => 11, 'cnt' => 3]];

        $entities = ControllerKit::decode($this->controller->listAction())['entities'];

        self::assertSame(12, $entities[0]['recordCount']);
        self::assertSame(3, $entities[1]['recordCount'], 'an entity that forces db storage keeps the table count');
        self::assertSame(0, $entities[2]['recordCount'], 'without a system it is neither internal nor bucket-backed');
        self::assertNull($entities[2]['systemId']);
    }

    // --- Oro entity pickers -------------------------------------------------------------------

    public function testTheOroEntityPickerListsClassesWithTheirLabels(): void
    {
        $this->entityProvider->expects(self::once())->method('getEntities')->with(false)->willReturn([
            ['name' => 'Oro\\A', 'label' => 'Alpha'],
            ['name' => 'Oro\\B', 'label' => 7],
        ]);

        self::assertSame(
            ['entities' => [['value' => 'Oro\\A', 'label' => 'Alpha'], ['value' => 'Oro\\B', 'label' => '7']]],
            ControllerKit::decode($this->controller->oroEntitiesAction())
        );
    }

    public function testTheOroFieldPickerMapsFieldTypesToOntologyDatatypes(): void
    {
        $this->fieldProvider->expects(self::once())->method('getEntityFields')->with(
            'Oro\\A',
            EntityFieldProvider::OPTION_WITH_RELATIONS | EntityFieldProvider::OPTION_APPLY_EXCLUSIONS | EntityFieldProvider::OPTION_TRANSLATE
        )->willReturn([
            ['name' => 'active', 'label' => 'Active', 'type' => 'boolean'],
            ['name' => 'qty', 'label' => 'Quantity', 'type' => 'smallint'],
            ['name' => 'price', 'type' => 'money'],
            ['name' => 'title', 'label' => 'Title', 'type' => 'text'],
            ['name' => 'born', 'label' => 'Born', 'type' => 'date'],
            ['name' => 'opens', 'label' => 'Opens', 'type' => 'time'],
            ['name' => 'stamp', 'label' => 'Stamp', 'type' => 'datetimetz'],
            ['name' => 'meta', 'label' => 'Meta', 'type' => 'json_array'],
            ['name' => 'owner', 'label' => 'Owner', 'type' => 'ref-one'],
            ['name' => 'mystery'],
        ]);

        $fields = ControllerKit::decode($this->controller->oroFieldsAction(Request::create('/?entity=%20Oro%5CA%20')))['fields'];

        self::assertSame(
            ['boolean', 'number', 'number', 'text', 'date', 'time', 'datetime', 'object', 'undefined', 'undefined'],
            array_column($fields, 'datatype')
        );
        self::assertSame(['label' => 'price', 'value' => 'price', 'datatype' => 'number'], ['label' => $fields[2]['label'], 'value' => $fields[2]['value'], 'datatype' => $fields[2]['datatype']], 'a missing label falls back to the name');
    }

    public function testTheOroFieldPickerNeedsAnEntity(): void
    {
        $this->fieldProvider->expects(self::never())->method('getEntityFields');

        $none = ['fields' => [], 'readable' => [], 'unique' => [], 'modified' => false];
        self::assertSame($none, ControllerKit::decode($this->controller->oroFieldsAction(Request::create('/?entity=%20'))));
        self::assertSame($none, ControllerKit::decode($this->controller->oroFieldsAction(Request::create('/'))));
    }

    /** Oro\Product: id (identifier), sku (unique), name and updatedAt columns, units (to-many). */
    private function serveProductDefinition(): void
    {
        $md = new ClassMetadata('Oro\\Product');
        $md->mapField(['fieldName' => 'id', 'type' => 'integer', 'id' => true]);
        $md->mapField(['fieldName' => 'sku', 'type' => 'string', 'unique' => true]);
        $md->mapField(['fieldName' => 'name', 'type' => 'string']);
        $md->mapField(['fieldName' => 'updatedAt', 'type' => 'datetime']);
        $md->setIdentifier(['id']);
        $md->mapOneToMany(['fieldName' => 'units', 'targetEntity' => 'Oro\\Unit', 'mappedBy' => 'product']);
        $this->kit->orm->em->method('getClassMetadata')->willReturn($md);
        $this->fieldProvider->method('getEntityFields')->willReturnCallback(static fn (string $class): array => $class === 'Oro\\Product'
            ? [['name' => 'id', 'type' => 'integer'], ['name' => 'sku', 'type' => 'string', 'label' => 'SKU'], ['name' => 'name', 'type' => 'string'], ['name' => 'units', 'type' => 'oneToMany']]
            : []);
    }

    public function testTheOroFieldPickerAlsoTellsTheReadableAndUniqueFieldsAndTheModificationTime(): void
    {
        $this->serveProductDefinition();

        $body = ControllerKit::decode($this->controller->oroFieldsAction(Request::create('/?entity=Oro%5CProduct')));

        self::assertSame(['id', 'sku', 'name', 'units'], array_column($body['fields'], 'value'));
        self::assertSame([
            ['value' => 'id', 'label' => 'id', 'datatype' => 'number'],
            ['value' => 'sku', 'label' => 'SKU', 'datatype' => 'text'],
            ['value' => 'name', 'label' => 'name', 'datatype' => 'text'],
            ['value' => 'units', 'label' => 'units', 'datatype' => 'array'],
        ], $body['readable']);
        self::assertSame(['id', 'sku'], $body['unique']);
        self::assertTrue($body['modified']);
    }

    // --- save ---------------------------------------------------------------------------------

    private function serveLookups(?OntologySystem $system, ?OntologyEntity $existing = null): void
    {
        $this->kit->orm->repository(OntologySystem::class)->method('find')->willReturnCallback(fn (int $id): ?OntologySystem => $system !== null && $system->getId() === $id ? $system : null);
        $this->kit->orm->repository(OntologyEntity::class)->method('findOneBy')->willReturn($existing);
        $this->kit->orm->queryResult = static fn (): array => [];
    }

    public function testCreatingAnEntityWithItsAttributes(): void
    {
        $erp = self::system(1, 'ERP');
        $this->serveLookups($erp);

        $response = $this->controller->apiCreateAction(self::post([
            'name' => '  Order ',
            'systemId' => '1',
            'uniqueAttribute' => ' orderId ',
            'enabled' => false,
            'storageMode' => 'db',
            'attributes' => [
                ['name' => 'orderId', 'datatype' => 'text'],
                ['name' => ' qty ', 'datatype' => 'number', 'required' => true],
                ['name' => 'weird', 'datatype' => 'not-a-type'],
                ['name' => '  ', 'datatype' => 'text'],
                ['name' => 'plain'],
            ],
        ]));

        self::assertSame(200, $response->getStatusCode());
        $entity = ControllerKit::decode($response)['entity'];
        self::assertSame(['Order', 'orderId', false, 'db', 1], [$entity['name'], $entity['uniqueAttribute'], $entity['enabled'], $entity['storageMode'], $entity['systemId']]);
        self::assertSame([
            ['name' => 'orderId', 'datatype' => 'text', 'required' => true, 'enabled' => true],
            ['name' => 'qty', 'datatype' => 'number', 'required' => true, 'enabled' => true],
            ['name' => 'weird', 'datatype' => 'undefined', 'required' => false, 'enabled' => true],
            ['name' => 'plain', 'datatype' => 'undefined', 'required' => false, 'enabled' => true],
        ], $entity['attributes']);
        self::assertSame(1, $this->kit->orm->flushes);
        self::assertCount(1, $this->kit->orm->persisted);
    }

    public function testUpdatingReplacesTheAttributeCollection(): void
    {
        $erp = self::system(1, 'ERP');
        $entity = self::entity(10, 'Order', $erp, ['old' => 'text', 'id' => 'text']);
        $this->serveLookups($erp, $entity);

        $response = $this->controller->apiUpdateAction($entity, self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id', 'attributes' => [['name' => 'fresh', 'datatype' => 'boolean']]], 'PUT'));

        $attributes = ControllerKit::decode($response)['entity']['attributes'];
        self::assertSame(['fresh'], array_column($attributes, 'name'));
        self::assertTrue(ControllerKit::decode($response)['entity']['enabled'], 'enabled defaults to true');
        self::assertSame('default', ControllerKit::decode($response)['entity']['storageMode']);
    }

    /**
     * @dataProvider rejectedSaveProvider
     *
     * @param array<string, mixed>|string $payload
     */
    public function testSaveRejections(array|string $payload, int $status, string $message): void
    {
        $erp = self::system(1, 'ERP');
        $this->serveLookups($erp, self::entity(99, 'Order', $erp));

        $response = $this->controller->apiCreateAction(self::post($payload));

        self::assertSame($status, $response->getStatusCode());
        self::assertSame(['success' => false, 'message' => $message], ControllerKit::decode($response));
        self::assertSame([], $this->kit->orm->persisted);
    }

    /**
     * @return array<string, array{array<string, mixed>|string, int, string}>
     */
    public static function rejectedSaveProvider(): array
    {
        $ok = ['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id'];

        return [
            'not json' => ['{oops', 400, 'Invalid payload.'],
            'no name' => [['name' => ' '] + $ok, 422, 'aaxis.ontology.entity_manager.name_required'],
            'no system' => [['systemId' => 0] + $ok, 422, 'aaxis.ontology.entity_manager.system_required'],
            'unknown system' => [['systemId' => 42] + $ok, 422, 'aaxis.ontology.entity_manager.system_required'],
            'no unique attribute' => [['uniqueAttribute' => '  '] + $ok, 422, 'aaxis.ontology.entity_manager.unique_attribute_required'],
            'dotted unique attribute' => [['uniqueAttribute' => 'a.b'] + $ok, 422, 'aaxis.ontology.entity_manager.unique_attribute_no_dots'],
            'name taken in that system' => [$ok, 422, 'aaxis.ontology.entity_manager.name_unique'],
        ];
    }

    /**
     * @dataProvider rejectedStorageModeProvider
     */
    public function testStorageModeRejections(mixed $mode, string $message): void
    {
        $this->serveLookups(self::system(1, 'ERP'));

        $response = $this->controller->apiCreateAction(self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id', 'storageMode' => $mode]));

        self::assertSame(422, $response->getStatusCode());
        self::assertSame(['success' => false, 'message' => $message], ControllerKit::decode($response));
        self::assertSame([], $this->kit->orm->persisted);
    }

    /**
     * @return array<string, array{mixed, string}>
     */
    public static function rejectedStorageModeProvider(): array
    {
        return [
            'unknown' => ['cloud', 'aaxis.ontology.entity_manager.storage_mode_invalid'],
            'not a string' => [true, 'aaxis.ontology.entity_manager.storage_mode_invalid'],
            'always bucket while the bucket is off' => ['bucket', 'aaxis.ontology.entity_manager.storage_mode_bucket_unavailable'],
        ];
    }

    public function testAlwaysBucketCanBeChosenWhileTheBucketIsOn(): void
    {
        $store = $this->createMock(BucketEntityDataStore::class);
        $store->method('isEnabled')->willReturn(true);
        $this->kit->set(BucketEntityDataStore::class, $store);
        $erp = self::system(1, 'ERP');
        $this->serveLookups($erp);

        $response = $this->controller->apiCreateAction(self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id', 'storageMode' => 'bucket']));

        self::assertSame('bucket', ControllerKit::decode($response)['entity']['storageMode']);
    }

    public function testAnAlwaysBucketEntityKeepsItsModeAfterTheBucketIsTurnedOff(): void
    {
        $erp = self::system(1, 'ERP');
        $entity = self::entity(10, 'Order', $erp);
        $entity->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        $this->serveLookups($erp, $entity);

        $response = $this->controller->apiUpdateAction($entity, self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id', 'storageMode' => 'bucket'], 'PUT'));

        self::assertSame(200, $response->getStatusCode());
        self::assertSame('bucket', ControllerKit::decode($response)['entity']['storageMode']);
    }

    public function testRenamingAnEntityToItsOwnNameIsNotADuplicate(): void
    {
        $erp = self::system(1, 'ERP');
        $entity = self::entity(10, 'Order', $erp);
        $this->serveLookups($erp, $entity);

        $response = $this->controller->apiUpdateAction($entity, self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id']));

        self::assertTrue(ControllerKit::decode($response)['success']);
    }

    public function testEntitiesOfAnInternalSystemMustBeRealOroEntitiesWithRealFields(): void
    {
        $oro = self::system(2, 'OroCommerce', false);
        $this->serveLookups($oro);
        $this->entityProvider->method('getEntity')->willReturn(['label' => 'Product']);
        $this->serveProductDefinition();
        $this->reader->method('searchableFields')->willReturn(['id', 'sku']);
        $base = ['systemId' => 2, 'uniqueAttribute' => 'id'];

        $notOro = $this->controller->apiCreateAction(self::post(['name' => 'Not\\An\\Entity'] + $base));
        self::assertSame(422, $notOro->getStatusCode());
        self::assertSame('aaxis.ontology.entity_manager.entity_not_oro', ControllerKit::decode($notOro)['message']);

        $badField = $this->controller->apiCreateAction(self::post(['name' => 'Oro\\Product', 'attributes' => [['name' => 'sku'], ['name' => ''], ['name' => 'nope']]] + $base));
        self::assertSame(422, $badField->getStatusCode());
        self::assertSame('aaxis.ontology.entity_manager.attribute_not_oro_field|{"{{ name }}":"nope"}', ControllerKit::decode($badField)['message']);

        $notUnique = $this->controller->apiCreateAction(self::post(['name' => 'Oro\\Product', 'attributes' => [['name' => 'sku']], 'uniqueAttribute' => 'name'] + $base));
        self::assertSame(422, $notUnique->getStatusCode());
        self::assertSame('aaxis.ontology.entity_manager.unique_attribute_not_unique|{"{{ name }}":"name"}', ControllerKit::decode($notUnique)['message']);

        $good = $this->controller->apiCreateAction(self::post(['name' => 'Oro\\Product', 'attributes' => [['name' => 'sku']], 'hiddenAttributes' => ['name', ' ', 'name', 'units']] + $base));
        self::assertSame(200, $good->getStatusCode());
        $entity = ControllerKit::decode($good)['entity'];
        self::assertSame(['Product', ['name', 'units'], true], [$entity['displayName'], $entity['hiddenAttributes'], $entity['canFilterModified']]);
    }

    public function testAnInternalEntityMayKeepAUniqueAttributeItHadBeforeTheRule(): void
    {
        $oro = self::system(2, 'OroCommerce', false);
        $legacy = self::entity(20, 'Oro\\Product', $oro, ['name' => 'text'])->setUniqueAttribute('name');
        $this->serveLookups($oro, $legacy);
        $this->serveProductDefinition();
        $this->reader->method('searchableFields')->willReturn(['name']);

        $kept = $this->controller->apiUpdateAction($legacy, self::post(['name' => 'Oro\\Product', 'systemId' => 2, 'uniqueAttribute' => 'name', 'attributes' => [['name' => 'name']]], 'PUT'));
        self::assertSame(200, $kept->getStatusCode());

        $legacy->setUniqueAttribute('name');
        $changed = $this->controller->apiUpdateAction($legacy, self::post(['name' => 'Oro\\Product', 'systemId' => 2, 'uniqueAttribute' => 'units', 'attributes' => []], 'PUT'));
        self::assertSame(422, $changed->getStatusCode());
    }

    public function testAnInternalEntitySavesItsAttributesSwitchesButAlwaysReadsTheUniqueOne(): void
    {
        $oro = self::system(2, 'OroCommerce', false);
        $this->serveLookups($oro);
        $this->serveProductDefinition();
        $this->reader->method('searchableFields')->willReturn(['id', 'sku']);

        $response = $this->controller->apiCreateAction(self::post(['name' => 'Oro\\Product', 'systemId' => 2, 'uniqueAttribute' => 'id', 'attributes' => [
            ['name' => 'id', 'enabled' => false], ['name' => 'sku', 'enabled' => true], ['name' => 'units', 'enabled' => false], ['name' => 'name'],
        ]]));

        self::assertSame(200, $response->getStatusCode());
        $attributes = ControllerKit::decode($response)['entity']['attributes'];
        self::assertSame(
            ['id' => true, 'sku' => true, 'units' => false, 'name' => true],
            array_column($attributes, 'enabled', 'name')
        );
    }

    public function testAnExternalEntitysAttributesAreAlwaysOn(): void
    {
        $erp = self::system(1, 'ERP');
        $this->serveLookups($erp);

        $response = $this->controller->apiCreateAction(self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id', 'attributes' => [['name' => 'total', 'enabled' => false]]]));

        self::assertSame([true], array_column(ControllerKit::decode($response)['entity']['attributes'], 'enabled'));
    }

    public function testAnExternalEntityHidesNothing(): void
    {
        $erp = self::system(1, 'ERP');
        $this->serveLookups($erp);

        $response = $this->controller->apiCreateAction(self::post(['name' => 'Order', 'systemId' => 1, 'uniqueAttribute' => 'id', 'hiddenAttributes' => ['x']]));

        self::assertSame([], ControllerKit::decode($response)['entity']['hiddenAttributes']);
    }

    public function testDeleteRemovesTheEntity(): void
    {
        $entity = self::entity(10, 'Order', self::system(1, 'ERP'));

        self::assertSame(['successful' => true], ControllerKit::decode($this->controller->deleteAction($entity)));
        self::assertSame([$entity], $this->kit->orm->removed);
    }

    // --- DWL playground -----------------------------------------------------------------------

    private function playgroundEntity(): OntologyEntity
    {
        return self::entity(10, 'Order', self::system(1, 'ERP'));
    }

    public function testThePlaygroundReadsAnInternalEntityFromItsOroTable(): void
    {
        $entity = self::entity(10, 'NotAClass', self::system(1, 'OroCommerce', false));
        $this->kit->granted = [self::VIEW_DATA];
        $this->kit->orm->managesClasses = false;
        $this->guard->method('check')->willReturn(null);
        $this->formatter->method('detect')->willReturn(['format' => 'json', 'mime' => 'application/json', 'extension' => 'json']);
        $this->dwl->expects(self::never())->method('transform');

        $body = ControllerKit::decode($this->controller->dwlAction($entity, self::post(['script' => 'payload'])));

        // Not a managed class: no Oro table to read — reported like a script error, not a 500.
        self::assertFalse($body['success']);
        self::assertStringContainsString('NotAClass', $body['error']);
        self::assertSame([0, 0], [$body['rows'], $body['total']]);
    }

    public function testThePlaygroundNeedsToReadTheRecordContentToo(): void
    {
        $this->guard->expects(self::never())->method('check');

        $response = $this->controller->dwlAction($this->playgroundEntity(), self::post(['script' => 'payload']));

        self::assertSame(403, $response->getStatusCode());
        self::assertSame(['success' => false, 'error' => 'Access denied.'], ControllerKit::decode($response));
    }

    /**
     * @dataProvider badPlaygroundBodyProvider
     */
    public function testThePlaygroundRejectsUnusableBodies(mixed $body, string $error): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $this->guard->expects(self::never())->method('check');

        $response = $this->controller->dwlAction($this->playgroundEntity(), self::post($body));

        self::assertSame(400, $response->getStatusCode());
        self::assertSame(['success' => false, 'error' => $error], ControllerKit::decode($response));
    }

    /**
     * @return array<string, array{mixed, string}>
     */
    public static function badPlaygroundBodyProvider(): array
    {
        return [
            'not json' => ['{oops', 'Invalid request body.'],
            'a scalar' => ['5', 'Invalid request body.'],
            'no script' => [['limit' => 5], 'The script is empty.'],
            'blank script' => [['script' => " \n "], 'The script is empty.'],
        ];
    }

    public function testAScriptTheGuardRefusesIsAScriptLevelResult(): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $this->guard->method('check')->with('payload map props()')->willReturn('dw::Runtime::props is not available here.');
        $this->dwl->expects(self::never())->method('transform');

        $response = $this->controller->dwlAction($this->playgroundEntity(), self::post(['script' => 'payload map props()']));

        self::assertSame(200, $response->getStatusCode());
        self::assertSame(['success' => false, 'error' => 'dw::Runtime::props is not available here.'], ControllerKit::decode($response));
    }

    public function testARunTransformsTheStoredPayloadsAndReportsTheOutputFormat(): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $entity = $this->playgroundEntity();
        $this->guard->method('check')->willReturn(null);
        $this->kit->orm->repository(OntologyData::class)->method('count')->with(['entity' => $entity])->willReturn(250);
        $this->kit->orm->queryResult = static fn (): array => [['payload' => ['a' => 1]], ['payload' => 'not an array'], []];
        $this->formatter->method('detect')->with('payload')->willReturn(['format' => 'json', 'mime' => 'application/json', 'extension' => 'json']);
        $this->dwl->expects(self::once())->method('transform')->with('payload', ['payload' => [['a' => 1], [], []]])->willReturn('the result');
        $this->formatter->expects(self::once())->method('serialize')->with('the result', 'json')->willReturn('"rendered"');

        $response = $this->controller->dwlAction($entity, self::post(['script' => 'payload', 'limit' => '100']));

        self::assertSame([
            'success' => true, 'result' => '"rendered"', 'format' => 'json', 'mime' => 'application/json', 'extension' => 'json',
            'rows' => 3, 'total' => 250, 'truncated' => true,
        ], ControllerKit::decode($response));
        self::assertSame(100, $this->kit->orm->queries[0]['maxResults']);
        self::assertSame(['entity' => $entity], $this->kit->orm->queries[0]['parameters']);
    }

    /**
     * @dataProvider limitProvider
     */
    public function testTheRowLimitIsAPositiveNumberOrNoLimit(mixed $limit, ?int $expectedMax, bool $truncated): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $this->guard->method('check')->willReturn(null);
        $this->kit->orm->repository(OntologyData::class)->method('count')->willReturn(50);
        $this->kit->orm->queryResult = static fn (): array => [];
        $this->formatter->method('detect')->willReturn(['format' => 'json', 'mime' => 'application/json', 'extension' => 'json']);
        $this->formatter->method('serialize')->willReturn('[]');
        $this->dwl->method('transform')->willReturn([]);

        $response = $this->controller->dwlAction($this->playgroundEntity(), self::post(['script' => 'payload', 'limit' => $limit]));

        self::assertSame($expectedMax, $this->kit->orm->queries[0]['maxResults']);
        self::assertSame($truncated, ControllerKit::decode($response)['truncated']);
    }

    /**
     * @return array<string, array{mixed, int|null, bool}>
     */
    public static function limitProvider(): array
    {
        return [
            'a cap below the total truncates' => [10, 10, true],
            'a cap at the total does not' => [50, 50, false],
            'null means no cap' => [null, null, false],
            'zero means no cap' => [0, null, false],
            'negative means no cap' => [-5, null, false],
            'not numeric means no cap' => ['lots', null, false],
        ];
    }

    public function testAScriptErrorComesBackAsAResultWithTheRowCounts(): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $this->guard->method('check')->willReturn(null);
        $this->kit->orm->repository(OntologyData::class)->method('count')->willReturn(9);
        $this->kit->orm->queryResult = static fn (): array => [['payload' => ['a' => 1]]];
        $this->formatter->method('detect')->willReturn(['format' => 'json', 'mime' => 'application/json', 'extension' => 'json']);
        $this->dwl->method('transform')->willThrowException(new \RuntimeException('Unexpected token at line 1'));

        $response = $this->controller->dwlAction($this->playgroundEntity(), self::post(['script' => 'bad']));

        self::assertSame(200, $response->getStatusCode());
        self::assertSame(['success' => false, 'error' => 'Unexpected token at line 1', 'rows' => 1, 'total' => 9], ControllerKit::decode($response));
    }

    public function testABucketBackedEntityFeedsThePlaygroundFromTheBucket(): void
    {
        $store = $this->createMock(BucketEntityDataStore::class);
        $store->method('isEnabled')->willReturn(true);
        $store->method('countLatest')->willReturn(3);
        $store->method('listLatest')->willReturn([
            ['payload' => ['n' => 1]], ['payload' => ['n' => 2]], ['payload' => 'junk'],
        ]);
        $this->kit->set(BucketEntityDataStore::class, $store);
        $this->kit->granted = [self::VIEW_DATA];
        $this->guard->method('check')->willReturn(null);
        $this->formatter->method('detect')->willReturn(['format' => 'json', 'mime' => 'application/json', 'extension' => 'json']);
        $this->formatter->method('serialize')->willReturn('x');
        $this->dwl->expects(self::exactly(2))->method('transform')->willReturn([]);

        $capped = ControllerKit::decode($this->controller->dwlAction($this->playgroundEntity(), self::post(['script' => 'payload', 'limit' => 2])));
        $uncapped = ControllerKit::decode($this->controller->dwlAction($this->playgroundEntity(), self::post(['script' => 'payload'])));

        self::assertSame([2, 3, true], [$capped['rows'], $capped['total'], $capped['truncated']]);
        self::assertSame([3, false], [$uncapped['rows'], $uncapped['truncated']]);
        self::assertSame([], $this->kit->orm->queries, 'the table is never queried for a bucket-backed entity');
    }

    public function testThePlaygroundCountFollowsTheSameRules(): void
    {
        $entity = $this->playgroundEntity();
        self::assertSame(403, $this->controller->dwlCountAction($entity)->getStatusCode());

        $this->kit->granted = [self::VIEW_DATA];
        $this->kit->orm->repository(OntologyData::class)->method('count')->with(['entity' => $entity])->willReturn(41);

        self::assertSame(['success' => true, 'total' => 41], ControllerKit::decode($this->controller->dwlCountAction($entity)));
    }

    // --- erase records ------------------------------------------------------------------------

    /**
     * @param array<string, mixed> $query
     */
    private static function get(array $query): Request
    {
        return Request::create('/', 'GET', $query);
    }

    public function testThePreviewNeedsToReadTheRecordContent(): void
    {
        $this->eraser->expects(self::never())->method(self::anything());

        $response = $this->controller->erasePreviewAction($this->playgroundEntity(), self::get(['mode' => 'all']));

        self::assertSame(403, $response->getStatusCode());
    }

    public function testThePreviewCountsTheSelectionByDefault(): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $entity = $this->playgroundEntity();
        $this->eraser->expects(self::once())->method('count')
            ->with($entity, ['attribute' => 'status', 'path' => ['status'], 'operator' => 'ne', 'value' => 'open'])
            ->willReturn(4);
        $this->eraser->expects(self::never())->method('preview');

        $response = $this->controller->erasePreviewAction($entity, self::get(['mode' => 'filter', 'attribute' => 'status', 'operator' => 'ne', 'value' => 'open']));

        self::assertSame(['success' => true, 'total' => 4], ControllerKit::decode($response));
    }

    public function testThePreviewServesAPageWhenAskedForRows(): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $entity = $this->playgroundEntity();
        $this->eraser->expects(self::once())->method('preview')->with($entity, null, 2, 50)
            ->willReturn(['total' => 61, 'records' => [['uniqueId' => 'A']]]);

        $response = $this->controller->erasePreviewAction($entity, self::get(['mode' => 'all', 'rows' => '1', 'page' => '2', 'pageSize' => '500']));

        self::assertSame(
            ['success' => true, 'page' => 2, 'pageSize' => 50, 'total' => 61, 'records' => [['uniqueId' => 'A']]],
            ControllerKit::decode($response)
        );
    }

    public function testAnInvalidSelectionIsAnswered422WithTheReason(): void
    {
        $this->kit->granted = [self::VIEW_DATA];

        $response = $this->controller->erasePreviewAction($this->playgroundEntity(), self::get(['mode' => 'filter', 'attribute' => 'a', 'operator' => 'eq']));

        self::assertSame(422, $response->getStatusCode());
        self::assertSame(['success' => false, 'message' => 'Enter the value to compare with.'], ControllerKit::decode($response));
    }

    public function testAnInternalEntityIsAnswered422(): void
    {
        $this->kit->granted = [self::VIEW_DATA, self::DELETE_DATA];
        $this->eraser->method('count')->willThrowException(new \InvalidArgumentException('not here'));
        $this->eraser->method('erase')->willThrowException(new \InvalidArgumentException('not here'));
        $internal = self::entity(11, 'Oro\\X', self::system(2, 'OroCommerce', false));

        self::assertSame(422, $this->controller->erasePreviewAction($internal, self::get(['mode' => 'all']))->getStatusCode());
        self::assertSame(['success' => false, 'message' => 'not here'], ControllerKit::decode($this->controller->eraseRecordsAction($internal, self::post(['mode' => 'all']))));
    }

    public function testErasingNeedsTheDataDeletePermissionOnTopOfTheEntityOne(): void
    {
        $this->kit->granted = [self::VIEW_DATA];
        $this->eraser->expects(self::never())->method('erase');

        $response = $this->controller->eraseRecordsAction($this->playgroundEntity(), self::post(['mode' => 'all']));

        self::assertSame(403, $response->getStatusCode());
        self::assertSame(['success' => false, 'message' => 'Access denied.'], ControllerKit::decode($response));
    }

    public function testErasingTheSelection(): void
    {
        $this->kit->granted = [self::DELETE_DATA];
        $entity = $this->playgroundEntity();
        $this->eraser->expects(self::once())->method('erase')
            ->with($entity, ['attribute' => 'qty', 'path' => ['qty'], 'operator' => 'lt', 'value' => '3'])
            ->willReturn(12);

        $response = $this->controller->eraseRecordsAction($entity, self::post(['mode' => 'filter', 'attribute' => 'qty', 'operator' => 'lt', 'value' => 3]));

        self::assertSame(['success' => true, 'deleted' => 12], ControllerKit::decode($response));
    }

    public function testErasingWithABrokenBodyIsRefused(): void
    {
        $this->kit->granted = [self::DELETE_DATA];
        $this->eraser->expects(self::never())->method('erase');

        $response = $this->controller->eraseRecordsAction($this->playgroundEntity(), self::post('{oops'));

        self::assertSame(422, $response->getStatusCode());
        self::assertSame(['success' => false, 'message' => 'Choose "All records" or a filter.'], ControllerKit::decode($response));
    }

    // --- export -------------------------------------------------------------------------------

    public function testExportingNeedsToReadTheRecordContent(): void
    {
        $order = self::entity(10, 'Order', self::system(1, 'ERP'));

        self::assertSame(403, $this->controller->exportCountAction($order, Request::create('/'))->getStatusCode());
        self::assertSame(403, $this->controller->exportAction($order, self::post(['format' => 'json', 'attributes' => ['qty']]))->getStatusCode());
    }

    public function testTheExportCountFollowsTheFilter(): void
    {
        $this->kit->granted[] = self::VIEW_DATA;
        $order = self::entity(10, 'Order', self::system(1, 'ERP'));
        $this->kit->orm->connection->method('fetchOne')->willReturn(40);

        self::assertSame(['success' => true, 'total' => 5], ControllerKit::decode($this->controller->exportCountAction($order, Request::create('/?limit=5'))));
        $refused = $this->controller->exportCountAction($order, Request::create('/?limit=0'));
        self::assertSame(422, $refused->getStatusCode());
        self::assertStringContainsString('at least 1', ControllerKit::decode($refused)['message']);
    }

    public function testAnInternalEntityWithoutUpdatedAtCannotBeCountedSinceADate(): void
    {
        $this->kit->granted[] = self::VIEW_DATA;
        $product = self::entity(11, 'Oro\\Product', self::system(2, 'OroCommerce', false));
        $this->reader->method('countRecent')->willThrowException(new OntologyApiException('no modification time', 422, 'internal_entity_unreadable'));

        $response = $this->controller->exportCountAction($product, Request::create('/?since=2026-12-01T00:00:00Z'));

        self::assertSame(422, $response->getStatusCode());
    }

    public function testAnExportStreamsTheChosenAttributesAsAnAttachment(): void
    {
        $this->kit->granted[] = self::VIEW_DATA;
        $order = self::entity(10, 'Order', self::system(1, 'ERP'), ['id' => 'text', 'qty' => 'number', 'note' => 'text']);
        $this->kit->orm->connection->method('fetchAllAssociative')->willReturnOnConsecutiveCalls(
            [['id' => 1, 'updated_at' => '2026-12-10 10:00:00', 'payload' => '{"id": "A", "qty": 2, "note": "n"}']],
            []
        );

        $response = $this->controller->exportAction($order, self::post(['format' => 'csv', 'attributes' => ['qty']]));
        ob_start();
        $response->sendContent();
        $body = (string) ob_get_clean();

        self::assertSame(200, $response->getStatusCode());
        self::assertSame("id,qty\nA,2\n", $body);
        self::assertSame('text/csv', $response->headers->get('Content-Type'));
        self::assertMatchesRegularExpression('/^attachment; filename=Order_\d{8}-\d{6}\.csv$/', (string) $response->headers->get('Content-Disposition'));
        self::assertSame('no', $response->headers->get('X-Accel-Buffering'));
    }

    public function testAnExportFileOfAnOroEntityIsNamedAfterItsShortClassName(): void
    {
        $this->kit->granted[] = self::VIEW_DATA;
        $this->serveProductDefinition();
        $product = self::entity(11, 'Oro\\Product', self::system(2, 'OroCommerce', false));
        $this->reader->method('searchableFields')->willReturn(['id', 'sku']);

        $response = $this->controller->exportAction($product, self::post(['format' => 'xlsx', 'attributes' => ['sku'], 'since' => '2026-12-01T00:00:00Z']));

        self::assertSame('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', $response->headers->get('Content-Type'));
        self::assertMatchesRegularExpression('/filename=Product_\d{8}-\d{6}\.xlsx$/', (string) $response->headers->get('Content-Disposition'));
    }

    /**
     * @dataProvider refusedExports
     *
     * @param array<string, mixed>|string $body
     */
    public function testARefusedExportAnswers422BeforeStreaming(array|string $body, string $message): void
    {
        $this->kit->granted[] = self::VIEW_DATA;
        $order = self::entity(10, 'Order', self::system(1, 'ERP'), ['id' => 'text', 'qty' => 'number']);

        $response = $this->controller->exportAction($order, self::post($body));

        self::assertSame(422, $response->getStatusCode());
        self::assertStringContainsString($message, ControllerKit::decode($response)['message']);
    }

    /**
     * @return iterable<string, array{array<string, mixed>|string, string}>
     */
    public static function refusedExports(): iterable
    {
        yield 'not JSON' => ['{', 'export format'];
        yield 'only the unique id' => [['format' => 'json', 'attributes' => ['id']], 'besides the unique id'];
        yield 'an attribute it lacks' => [['format' => 'json', 'attributes' => ['ghost']], '"ghost" is not an attribute'];
    }

    public function testAnOroEntityWithoutUpdatedAtRefusesADateFilter(): void
    {
        $this->kit->granted[] = self::VIEW_DATA;
        $md = new ClassMetadata('Oro\\Plain');
        $md->mapField(['fieldName' => 'id', 'type' => 'integer', 'id' => true]);
        $this->kit->orm->em->method('getClassMetadata')->willReturn($md);
        $plain = self::entity(12, 'Oro\\Plain', self::system(2, 'OroCommerce', false));
        $this->reader->method('searchableFields')->willReturn(['id', 'code']);

        $response = $this->controller->exportAction($plain, self::post(['format' => 'json', 'attributes' => ['code'], 'since' => '2026-12-01T00:00:00Z']));

        self::assertSame(422, $response->getStatusCode());
        self::assertStringContainsString('no modification time', ControllerKit::decode($response)['message']);
    }

    public function testItSubscribesToTheServicesItUses(): void
    {
        $services = OntologyEntityController::getSubscribedServices();

        foreach ([BucketEntityDataStore::class, EntityProvider::class, EntityFieldProvider::class, DwlTransformer::class, DwlOutputFormatter::class, DwlScriptGuard::class, OroEntityReader::class, EntityRecordEraser::class] as $service) {
            self::assertContains($service, $services);
        }
    }
}
