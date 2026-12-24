<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntityAttribute;
use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\Mapping\ClassMetadata;
use Doctrine\Persistence\ManagerRegistry;
use Oro\Bundle\EntityBundle\Provider\EntityFieldProvider;

/**
 * What an OroCommerce entity class offers an INTERNAL-system ontology entity (whose `name` is that
 * class): its fields as Oro lists them (labels translated, Oro's exclusions applied), the ones a
 * record can actually carry, its unique fields and whether it keeps a modification time.
 *
 * "Readable" = what {@see OroEntityReader} can read: a mapped column, a to-one association with a
 * single join column (its related id) or a to-many one (the list of related ids). Serialized
 * extend fields (no column of their own) are listed by Oro but never reach a payload, so they
 * are left out of an entity's attributes.
 */
class OroEntityDefinition
{
    /** The field holding a record's last change, when the entity has one (most Oro entities do). */
    public const string MODIFIED_FIELD = 'updatedAt';

    public function __construct(
        private readonly ManagerRegistry $doctrine,
        private readonly EntityFieldProvider $fieldProvider,
    ) {
    }

    /**
     * Every field of the entity as Oro lists it, relations included: value = field name, label,
     * datatype = what the field holds in a record ({@see datatypeOf()}: from its Doctrine mapping
     * — a to-one relation `object`, a to-many one `array` — falling back to Oro's type name).
     * [] for a class Oro does not know.
     *
     * @return list<array{value: string, label: string, datatype: string}>
     */
    public function fieldOptions(string $class): array
    {
        try {
            $fields = $this->fieldProvider->getEntityFields(
                $class,
                EntityFieldProvider::OPTION_WITH_RELATIONS
                    | EntityFieldProvider::OPTION_APPLY_EXCLUSIONS
                    | EntityFieldProvider::OPTION_TRANSLATE
            );
        } catch (\Throwable) {
            return [];
        }

        $md = $this->metadata($class);
        $options = [];
        foreach ($fields as $field) {
            $name = (string) ($field['name'] ?? '');
            if ($name === '') {
                continue;
            }
            $options[] = [
                'value' => $name,
                'label' => (string) ($field['label'] ?? $name),
                'datatype' => ($md !== null ? $this->datatypeOf($md, $name) : null) ?? self::datatypeFor((string) ($field['type'] ?? '')),
            ];
        }

        return $options;
    }

    /**
     * What the field holds in a record, from its Doctrine mapping: a column by its type, a to-one
     * relation `object` (the related record), a to-many one `array` (the related records) — as
     * {@see OroEntityReader} reads them. Null when the mapping does not say (a serialized field).
     */
    private function datatypeOf(ClassMetadata $md, string $field): ?string
    {
        if ($md->hasField($field)) {
            return self::datatypeFor((string) $md->getTypeOfField($field));
        }
        if (!$md->hasAssociation($field)) {
            return null;
        }

        return $md->isCollectionValuedAssociation($field) ? OntologyEntityAttribute::TYPE_ARRAY : OntologyEntityAttribute::TYPE_OBJECT;
    }

    /**
     * The fields a record of the entity carries ({@see fieldOptions()} the reader can select), in
     * Oro's order — what a new internal entity's attribute list starts with.
     *
     * @return list<array{value: string, label: string, datatype: string}>
     */
    public function readableFields(string $class): array
    {
        $md = $this->metadata($class);
        if ($md === null) {
            return [];
        }

        return array_values(array_filter(
            $this->fieldOptions($class),
            static fn (array $field): bool => self::readable($md, $field['value'])
        ));
    }

    /**
     * Fields whose value identifies ONE record: the identifier, columns mapped `unique`,
     * single-column unique constraints and unique one-to-one join columns — what an internal
     * entity's unique attribute may be.
     *
     * @return list<string>
     */
    public function uniqueFields(string $class): array
    {
        $md = $this->metadata($class);
        if ($md === null) {
            return [];
        }

        $unique = $md->getIdentifierFieldNames();
        foreach ($md->getFieldNames() as $field) {
            if (self::flag($md->getFieldMapping($field), 'unique')) {
                $unique[] = $field;
            }
        }
        foreach ($md->table['uniqueConstraints'] ?? [] as $constraint) {
            // A constraint names its columns, or (ORM ≥ 2.9) its fields.
            $fields = $constraint['fields'] ?? [];
            $columns = $constraint['columns'] ?? [];
            if (\count($fields) === 1) {
                $unique[] = (string) $fields[0];
            } elseif (\count($columns) === 1) {
                $field = self::fieldForColumn($md, (string) $columns[0]);
                if ($field !== null) {
                    $unique[] = $field;
                }
            }
        }
        foreach ($md->getAssociationNames() as $association) {
            if ($md->isAssociationWithSingleJoinColumn($association)) {
                $joinColumns = $md->getAssociationMapping($association)['joinColumns'] ?? [];
                if (self::flag($joinColumns[0] ?? [], 'unique')) {
                    $unique[] = $association;
                }
            }
        }

        return array_values(array_unique(array_filter(
            $unique,
            static fn (string $field): bool => self::readable($md, $field)
        )));
    }

    /** Whether the entity keeps when a record last changed ({@see MODIFIED_FIELD}, a date-time). */
    public function hasModifiedField(string $class): bool
    {
        $md = $this->metadata($class);

        return $md !== null && $md->hasField(self::MODIFIED_FIELD)
            && str_starts_with((string) $md->getTypeOfField(self::MODIFIED_FIELD), 'datetime');
    }

    /** Maps an OroCommerce / Doctrine field type to the closest ontology attribute datatype. */
    public static function datatypeFor(string $type): string
    {
        return match ($type) {
            'boolean' => OntologyEntityAttribute::TYPE_BOOLEAN,
            'integer', 'smallint', 'bigint', 'float', 'decimal', 'money', 'money_value', 'percent' => OntologyEntityAttribute::TYPE_NUMBER,
            'string', 'text', 'ascii_string', 'guid', 'crypted_string', 'crypted_text', 'html', 'wysiwyg', 'wysiwyg_style', 'currency', 'config_object'
                => OntologyEntityAttribute::TYPE_TEXT,
            'date', 'date_immutable' => OntologyEntityAttribute::TYPE_DATE,
            'time', 'time_immutable' => OntologyEntityAttribute::TYPE_TIME,
            'datetime', 'datetimetz', 'datetime_immutable', 'datetimetz_immutable' => OntologyEntityAttribute::TYPE_DATETIME,
            'simple_array', 'manyToMany', 'oneToMany', 'ref-many', 'multiFile', 'multiImage' => OntologyEntityAttribute::TYPE_ARRAY,
            'array', 'json', 'json_array', 'object', 'wysiwyg_properties' => OntologyEntityAttribute::TYPE_OBJECT,
            default => OntologyEntityAttribute::TYPE_UNDEFINED,
        };
    }

    private function metadata(string $class): ?ClassMetadata
    {
        $class = trim($class);
        try {
            $em = $class === '' ? null : $this->doctrine->getManagerForClass($class);

            return $em instanceof EntityManagerInterface ? $em->getClassMetadata($class) : null;
        } catch (\Throwable) {
            return null;
        }
    }

    /** What {@see OroEntityReader} can read: a column, a to-one association (its id), a to-many one (their ids). */
    private static function readable(ClassMetadata $md, string $field): bool
    {
        if ($md->hasField($field)) {
            return true;
        }

        return $md->hasAssociation($field) && ($md->isAssociationWithSingleJoinColumn($field)
            || ($md->isCollectionValuedAssociation($field) && !$md->isIdentifierComposite));
    }

    /** A boolean of a Doctrine mapping, an array (ORM 2) or an object (ORM 3). */
    private static function flag(mixed $mapping, string $key): bool
    {
        if (\is_array($mapping) || $mapping instanceof \ArrayAccess) {
            return !empty($mapping[$key]);
        }

        return \is_object($mapping) && !empty($mapping->{$key});
    }

    private static function fieldForColumn(ClassMetadata $md, string $column): ?string
    {
        try {
            return $md->getFieldForColumn($column);
        } catch (\Throwable) {
            return null;
        }
    }
}
