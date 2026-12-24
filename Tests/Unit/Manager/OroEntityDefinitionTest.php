<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\OroEntityDefinition;
use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\Mapping\ClassMetadata;
use Doctrine\Persistence\ManagerRegistry;
use Oro\Bundle\EntityBundle\Provider\EntityFieldProvider;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

class OroEntityDefinitionTest extends TestCase
{
    private const string PRODUCT = 'Oro\\Bundle\\ProductBundle\\Entity\\Product';

    private ManagerRegistry&MockObject $doctrine;
    private EntityFieldProvider&MockObject $fieldProvider;
    private OroEntityDefinition $definition;

    protected function setUp(): void
    {
        $this->doctrine = $this->createMock(ManagerRegistry::class);
        $this->fieldProvider = $this->createMock(EntityFieldProvider::class);
        $this->definition = new OroEntityDefinition($this->doctrine, $this->fieldProvider);
    }

    /**
     * A product: id, a unique-mapped sku, a code unique through a table constraint (columns), a
     * slug unique through one naming its field, a name, updatedAt, a unique one-to-one, a plain
     * many-to-one and a one-to-many — managed by an entity manager.
     */
    private function product(): ClassMetadata
    {
        $md = new ClassMetadata(self::PRODUCT);
        $md->mapField(['fieldName' => 'id', 'type' => 'integer', 'id' => true]);
        $md->mapField(['fieldName' => 'sku', 'type' => 'string', 'unique' => true]);
        $md->mapField(['fieldName' => 'code', 'type' => 'string', 'columnName' => 'code_col']);
        $md->mapField(['fieldName' => 'slug', 'type' => 'string']);
        $md->mapField(['fieldName' => 'name', 'type' => 'string']);
        $md->mapField(['fieldName' => 'updatedAt', 'type' => 'datetime']);
        $md->setIdentifier(['id']);
        $md->table['uniqueConstraints'] = [
            'code_uidx' => ['columns' => ['code_col']],
            'slug_uidx' => ['fields' => ['slug']],
            'pair_uidx' => ['columns' => ['name', 'code_col']],
            'ghost_uidx' => ['columns' => ['no_such_column']],
        ];
        $md->mapOneToOne(['fieldName' => 'image', 'targetEntity' => 'Oro\\Image', 'joinColumns' => [['name' => 'image_id', 'referencedColumnName' => 'id', 'unique' => true]]]);
        $md->mapManyToOne(['fieldName' => 'owner', 'targetEntity' => 'Oro\\User', 'joinColumns' => [['name' => 'owner_id', 'referencedColumnName' => 'id']]]);
        $md->mapOneToMany(['fieldName' => 'units', 'targetEntity' => 'Oro\\Unit', 'mappedBy' => 'product']);

        $em = $this->createMock(EntityManagerInterface::class);
        $em->method('getClassMetadata')->with(self::PRODUCT)->willReturn($md);
        $this->doctrine->method('getManagerForClass')->willReturnCallback(static fn (string $class): ?EntityManagerInterface => $class === self::PRODUCT ? $em : null);
        $this->fieldProvider->method('getEntityFields')->willReturn([
            ['name' => 'id', 'type' => 'integer', 'label' => 'ID'],
            ['name' => 'sku', 'type' => 'string', 'label' => 'SKU'],
            ['name' => 'name', 'type' => 'string'],
            ['name' => 'updatedAt', 'type' => 'datetime', 'label' => 'Updated At'],
            ['name' => 'owner', 'type' => 'manyToOne', 'label' => 'Owner'],
            ['name' => 'units', 'type' => 'oneToMany', 'label' => 'Units'],
            ['name' => 'serialized_extra', 'type' => 'string', 'label' => 'Extra'],
            ['name' => '', 'type' => 'string'],
        ]);

        return $md;
    }

    public function testFieldOptionsListWhatOroListsWithMappedDatatypes(): void
    {
        $this->product();

        self::assertSame([
            ['value' => 'id', 'label' => 'ID', 'datatype' => 'number'],
            ['value' => 'sku', 'label' => 'SKU', 'datatype' => 'text'],
            ['value' => 'name', 'label' => 'name', 'datatype' => 'text'],
            ['value' => 'updatedAt', 'label' => 'Updated At', 'datatype' => 'datetime'],
            // From the mapping: a to-one relation reads as the related record, a to-many one as a list.
            ['value' => 'owner', 'label' => 'Owner', 'datatype' => 'object'],
            ['value' => 'units', 'label' => 'Units', 'datatype' => 'array'],
            ['value' => 'serialized_extra', 'label' => 'Extra', 'datatype' => 'text'],
        ], $this->definition->fieldOptions(self::PRODUCT));
    }

    public function testFieldOptionsAreEmptyWhenOroCannotListTheClass(): void
    {
        $this->fieldProvider->method('getEntityFields')->willThrowException(new \RuntimeException('unknown'));

        self::assertSame([], $this->definition->fieldOptions('Nope'));
    }

    public function testReadableFieldsAreColumnsAndLinksButNotSerializedFields(): void
    {
        $md = $this->product();

        // owner: to-one (its id); units: to-many (the list of ids); serialized_extra: no column.
        self::assertSame(['id', 'sku', 'name', 'updatedAt', 'owner', 'units'], array_column($this->definition->readableFields(self::PRODUCT), 'value'));
        self::assertSame([], $this->definition->readableFields('Not\\Managed'));

        $md->isIdentifierComposite = true; // a to-many needs one owner id to be read
        self::assertNotContains('units', array_column($this->definition->readableFields(self::PRODUCT), 'value'));
    }

    public function testUniqueFieldsComeFromTheIdentifierMappingsAndSingleColumnConstraints(): void
    {
        $this->product();

        self::assertSame(['id', 'sku', 'code', 'slug', 'image'], $this->definition->uniqueFields(self::PRODUCT));
        self::assertSame([], $this->definition->uniqueFields('Not\\Managed'));
        self::assertSame([], $this->definition->uniqueFields(' '));
    }

    public function testTheModifiedFieldMustBeADateTimeUpdatedAt(): void
    {
        $md = $this->product();
        self::assertTrue($this->definition->hasModifiedField(self::PRODUCT));

        $md->fieldMappings['updatedAt']['type'] = 'string';
        self::assertFalse($this->definition->hasModifiedField(self::PRODUCT));
        self::assertFalse($this->definition->hasModifiedField('Not\\Managed'));
    }

    public function testAClassWhoseMetadataFailsIsNotManaged(): void
    {
        $em = $this->createMock(EntityManagerInterface::class);
        $em->method('getClassMetadata')->willThrowException(new \RuntimeException('broken'));
        $this->doctrine->method('getManagerForClass')->willReturn($em);

        self::assertSame([], $this->definition->uniqueFields('Broken'));
    }

    /**
     * @dataProvider oroTypes
     */
    public function testOroTypesMapToOntologyDatatypes(string $type, string $datatype): void
    {
        self::assertSame($datatype, OroEntityDefinition::datatypeFor($type));
    }

    /**
     * @return iterable<string, array{string, string}>
     */
    public static function oroTypes(): iterable
    {
        yield 'boolean' => ['boolean', 'boolean'];
        yield 'money' => ['money', 'number'];
        yield 'text' => ['text', 'text'];
        yield 'date' => ['date', 'date'];
        yield 'time' => ['time', 'time'];
        yield 'datetimetz' => ['datetimetz', 'datetime'];
        yield 'json' => ['json', 'object'];
        yield 'guid' => ['guid', 'text'];
        yield 'money value' => ['money_value', 'number'];
        yield 'immutable dates' => ['datetime_immutable', 'datetime'];
        yield 'a list column' => ['simple_array', 'array'];
        yield 'Oro\'s to-many type name' => ['ref-many', 'array'];
        yield 'enum' => ['enum', 'undefined'];
    }
}
