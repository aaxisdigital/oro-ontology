<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Exception\OntologyApiException;
use Doctrine\DBAL\Exception\DriverException;
use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\Mapping\ClassMetadata;
use Doctrine\Persistence\ManagerRegistry;

/**
 * Reads records of an INTERNAL-system ontology entity from the OroCommerce entity itself.
 *
 * An internal system (external = false) has no rows in `aaxis_ontology_data` — its entity's `name`
 * is an Oro entity class and the data lives in that entity's own table. This reader produces the
 * same shape the external store would: one plain payload array per record.
 *
 * The payload carries the ontology entity's configured ATTRIBUTES (their names are Oro field names,
 * enforced by the entity form); an entity with no attributes falls back to every scalar column.
 * Values are selected directly (no entity hydration, so "all" can span a large table), date/time
 * values formatted per their Doctrine type so payloads stay JSON-safe. A RELATION attribute reads
 * as the related RECORD: a to-one association the related object (null when unset), a to-many one
 * (many-to-many / one-to-many) the LIST of related objects — one extra query per such attribute
 * for each batch read, chunked ({@see RELATED_CHUNK}). A related object carries the target's own
 * COLUMNS, one level deep (its relations are not followed), minus Oro's `serialized_data` and
 * anything named like a credential ({@see SENSITIVE}: a related User's password hash or salt must
 * not travel in a payload). To-many attributes are read only: they cannot be searched on.
 */
class OroEntityReader
{
    /** The owner's identifier, selected under this alias when to-many attributes need it. */
    private const string OWNER_ALIAS = 'aaxis_owner_id';
    /** The identifier of a by-identifier read, selected under this alias (and dropped). */
    private const string RECORD_ID_ALIAS = 'aaxis_record_id';
    /** Ids per related-records lookup: keeps the IN list well under PostgreSQL's parameter limit. */
    private const int RELATED_CHUNK = 1000;
    /** Columns a related object never carries. */
    private const string SENSITIVE = '/password|salt|secret|token|credential|api_?key|private_?key/i';

    public function __construct(private readonly ManagerRegistry $doctrine)
    {
    }

    /**
     * The record whose unique attribute equals $uniqueId, or null when there is none. A non-numeric
     * id against an integer column is simply "not found", never a database error.
     *
     * @return array<string, mixed>|null
     *
     * @throws OntologyApiException when the entity does not map to a readable Oro entity
     */
    public function readById(OntologyEntity $entity, string $uniqueId): ?array
    {
        [$em, $md, $selects, $toMany, $fields] = $this->prepare($entity);

        $uniqueAttr = trim((string) $entity->getUniqueAttribute());
        $comparedType = null;
        if ($md->hasField($uniqueAttr)) {
            $comparedType = (string) $md->getTypeOfField($uniqueAttr);
        } elseif ($md->hasAssociation($uniqueAttr) && $md->isAssociationWithSingleJoinColumn($uniqueAttr)) {
            // Unique attribute pointing at a to-one association: compare against the related id.
            $target = $em->getClassMetadata($md->getAssociationTargetClass($uniqueAttr));
            $comparedType = (string) $target->getTypeOfField($target->getSingleIdentifierFieldName());
        } else {
            throw $this->unreadable($entity, sprintf('unique attribute "%s" is not one of its fields', $uniqueAttr));
        }
        if (\in_array($comparedType, ['integer', 'smallint', 'bigint'], true) && !is_numeric($uniqueId)) {
            return null;
        }

        $rows = $em->createQuery(sprintf(
            'SELECT %s FROM %s e WHERE e.%s = :uid ORDER BY %s',
            implode(', ', $selects),
            $md->getName(),
            $uniqueAttr,
            $this->identifierOrder($md)
        ))
            ->setParameter('uid', $uniqueId)
            ->setMaxResults(1)
            ->getArrayResult();

        return $rows === [] ? null : $this->finish($em, $md, $rows, $toMany, $fields)[0];
    }

    /**
     * The records with these IDENTIFIERS (the Oro entity's own id, whatever the unique attribute
     * is), keyed by identifier — what the Entity Change trigger reads before and after a flush.
     * Ids with no record are left out; read in chunks of {@see RELATED_CHUNK}.
     *
     * @param list<int|string> $ids
     *
     * @return array<string, array<string, mixed>>
     *
     * @throws OntologyApiException when the entity does not map to a readable Oro entity (or
     *                              has a composite identifier)
     */
    public function readByIdentifiers(OntologyEntity $entity, array $ids): array
    {
        [$em, $md, $selects, $toMany, $fields] = $this->prepare($entity);
        if ($md->isIdentifierComposite) {
            throw $this->unreadable($entity, 'its identifier is composite');
        }
        $idField = $md->getSingleIdentifierFieldName();
        $records = [];
        foreach (array_chunk(array_values(array_unique(array_map('strval', $ids))), self::RELATED_CHUNK) as $chunk) {
            $rows = $em->createQuery(sprintf(
                'SELECT %s, e.%s AS %s FROM %s e WHERE e.%s IN (:ids)',
                implode(', ', $selects),
                $idField,
                self::RECORD_ID_ALIAS,
                $md->getName(),
                $idField
            ))->setParameter('ids', $chunk)->getArrayResult();
            $keys = [];
            foreach ($rows as $i => $row) {
                $keys[$i] = (string) $row[self::RECORD_ID_ALIAS];
                unset($rows[$i][self::RECORD_ID_ALIAS]);
            }
            foreach ($this->finish($em, $md, array_values($rows), $toMany, $fields) as $i => $payload) {
                $records[$keys[$i]] = $payload;
            }
        }

        return $records;
    }

    /**
     * Every record whose $attribute column equals $value, ordered by identifier — [] when nothing
     * matches. The attribute must be one of the payload fields ({@see searchableFields}). A value
     * the column type cannot hold (letters against an integer, garbage against a date) is simply
     * "no match", never a database error.
     *
     * @return array<int, array<string, mixed>>
     *
     * @throws OntologyApiException when the entity does not map to a readable Oro entity or the
     *                              attribute is not one of its readable fields
     */
    public function readByAttribute(OntologyEntity $entity, string $attribute, string $value): array
    {
        [$em, $md, $selects, $toMany, $fields] = $this->prepare($entity);

        $attribute = trim($attribute);
        if (!\in_array($attribute, $fields, true)) {
            throw $this->unreadable($entity, sprintf('"%s" is not one of its readable attributes', $attribute));
        }
        if (\in_array($attribute, $toMany, true)) {
            throw $this->unreadable($entity, sprintf('"%s" is a to-many relation, which cannot be searched on', $attribute));
        }

        $query = $em->createQuery(sprintf(
            'SELECT %s FROM %s e WHERE e.%s = :val ORDER BY %s',
            implode(', ', $selects),
            $md->getName(),
            $attribute,
            $this->identifierOrder($md)
        ))->setParameter('val', $value);

        try {
            $rows = $query->getArrayResult();
        } catch (DriverException $e) {
            // SQLSTATE class 22 = data exception: the value does not fit the column's type, which
            // for a search means "no record holds this value".
            if (str_starts_with((string) $e->getSQLState(), '22')) {
                return [];
            }
            throw $e;
        }

        return $this->finish($em, $md, $rows, $toMany, $fields);
    }

    /**
     * The field names a payload of this entity carries — what by-attribute searches and order-by
     * can address: the configured attributes (switched on) that are real fields or relations, or
     * every scalar column when no attributes are configured.
     *
     * @return array<int, string>
     *
     * @throws OntologyApiException when the entity does not map to a readable Oro entity
     */
    public function searchableFields(OntologyEntity $entity): array
    {
        [, $md] = $this->resolve($entity);

        return $this->payloadFields($entity, $md);
    }

    /**
     * Every record (optionally ordered by one field and capped), oldest first by identifier. An
     * order-by that is not a real field is ignored — same leniency as the external store, which
     * orders by a missing jsonb attribute without complaint.
     *
     * @return array<int, array<string, mixed>>
     *
     * @throws OntologyApiException when the entity does not map to a readable Oro entity
     */
    public function readAll(OntologyEntity $entity, ?string $orderBy = null, string $direction = 'ASC', ?int $limit = null): array
    {
        [$em, $md, $selects, $toMany, $fields] = $this->prepare($entity);

        $orderBy = trim((string) $orderBy);
        $sqlDirection = strtoupper($direction) === 'DESC' ? 'DESC' : 'ASC';
        $order = $md->hasField($orderBy)
            ? sprintf('e.%s %s, %s', $orderBy, $sqlDirection, $this->identifierOrder($md))
            : $this->identifierOrder($md);

        $query = $em->createQuery(sprintf(
            'SELECT %s FROM %s e ORDER BY %s',
            implode(', ', $selects),
            $md->getName(),
            $order
        ));
        if ($limit !== null && $limit > 0) {
            $query->setMaxResults($limit);
        }

        return $this->finish($em, $md, $query->getArrayResult(), $toMany, $fields);
    }

    /**
     * One page of records, MOST RECENTLY CHANGED first when the entity keeps an `updatedAt`
     * (otherwise newest identifier first), optionally only those changed after `$since` — what
     * the Entities page's Export… reads, page by page.
     *
     * @return array<int, array<string, mixed>>
     *
     * @throws OntologyApiException when the entity is unreadable, or `$since` is given for an
     *                              entity that keeps no modification time
     */
    public function readRecent(OntologyEntity $entity, int $offset, int $size, ?\DateTimeImmutable $since = null): array
    {
        [$em, $md, $selects, $toMany, $fields] = $this->prepare($entity);
        [$where, $order] = $this->recency($entity, $md, $since);

        $query = $em->createQuery(sprintf('SELECT %s FROM %s e%s ORDER BY %s', implode(', ', $selects), $md->getName(), $where, $order))
            ->setFirstResult(max(0, $offset))
            ->setMaxResults(max(1, $size));
        if ($since !== null) {
            $query->setParameter('since', $since);
        }

        return $this->finish($em, $md, $query->getArrayResult(), $toMany, $fields);
    }

    /**
     * How many records there are — those changed after `$since` only, when given.
     *
     * @throws OntologyApiException as {@see readRecent()}
     */
    public function countRecent(OntologyEntity $entity, ?\DateTimeImmutable $since = null): int
    {
        [$em, $md] = $this->resolve($entity);
        [$where] = $this->recency($entity, $md, $since);

        $query = $em->createQuery(sprintf('SELECT COUNT(e) FROM %s e%s', $md->getName(), $where));
        if ($since !== null) {
            $query->setParameter('since', $since);
        }

        return (int) $query->getSingleScalarResult();
    }

    /**
     * The WHERE (`$since`) and ORDER BY of the "most recently changed first" reads.
     *
     * @return array{0: string, 1: string}
     *
     * @throws OntologyApiException
     */
    private function recency(OntologyEntity $entity, ClassMetadata $md, ?\DateTimeImmutable $since): array
    {
        $modified = $md->hasField(OroEntityDefinition::MODIFIED_FIELD);
        if ($since !== null && !$modified) {
            throw $this->unreadable($entity, 'it keeps no modification time to filter on');
        }
        $newestId = implode(', ', array_map(
            static fn (string $field): string => sprintf('e.%s DESC', $field),
            $md->getIdentifierFieldNames()
        ));

        return [
            $since !== null ? sprintf(' WHERE e.%s > :since', OroEntityDefinition::MODIFIED_FIELD) : '',
            $modified ? sprintf('e.%s DESC, %s', OroEntityDefinition::MODIFIED_FIELD, $newestId) : $newestId,
        ];
    }

    /**
     * Resolves the Oro entity class behind the ontology entity.
     *
     * @return array{0: EntityManagerInterface, 1: ClassMetadata}
     *
     * @throws OntologyApiException
     */
    private function resolve(OntologyEntity $entity): array
    {
        $class = trim((string) $entity->getName());
        $em = $class === '' ? null : $this->doctrine->getManagerForClass($class);
        if (!$em instanceof EntityManagerInterface) {
            throw $this->unreadable($entity, 'its name is not a managed OroCommerce entity class');
        }

        try {
            $md = $em->getClassMetadata($class);
        } catch (\Throwable) {
            throw $this->unreadable($entity, 'its name is not a managed OroCommerce entity class');
        }

        return [$em, $md];
    }

    /**
     * The validated payload field names: configured attributes that are real fields, to-one
     * associations or to-many ones ({@see isToMany()} — stale names are dropped), or every scalar
     * column when no attributes are configured. An attribute switched OFF is left out (it stays
     * configured, so an entity whose attributes are all off reads nothing rather than every column).
     *
     * @return array<int, string>
     *
     * @throws OntologyApiException when nothing is readable
     */
    private function payloadFields(OntologyEntity $entity, ClassMetadata $md): array
    {
        $names = [];
        $configured = false;
        foreach ($entity->getAttributes() as $attribute) {
            $name = trim((string) $attribute->getName());
            if ($name === '') {
                continue;
            }
            $configured = true;
            if ($attribute->isEnabled()) {
                $names[$name] = true;
            }
        }
        // No attributes configured: the payload is every scalar column of the entity.
        $names = $configured ? array_keys($names) : $md->getFieldNames();

        $valid = [];
        foreach ($names as $name) {
            if ($md->hasField($name) || ($md->hasAssociation($name) && $md->isAssociationWithSingleJoinColumn($name))
                || self::isToMany($md, $name)) {
                $valid[] = $name;
            }
        }
        if ($valid === []) {
            throw $this->unreadable($entity, 'none of its attributes is a readable field');
        }

        return $valid;
    }

    /**
     * Resolves the entity and builds the DQL select list for its payload fields (the to-many ones
     * are read afterwards, by {@see finish()}, which needs the owner's identifier selected). All
     * names are validated against the class metadata, so they are safe to interpolate.
     *
     * @return array{0: EntityManagerInterface, 1: ClassMetadata, 2: array<int, string>, 3: list<string>, 4: array<int, string>}
     *                                                                                               em, metadata, selects, to-many fields, all payload fields
     *
     * @throws OntologyApiException
     */
    private function prepare(OntologyEntity $entity): array
    {
        [$em, $md] = $this->resolve($entity);
        $fields = $this->payloadFields($entity, $md);
        $toMany = array_values(array_filter($fields, static fn (string $name): bool => self::isToMany($md, $name)));

        $selects = [];
        foreach ($fields as $name) {
            if ($md->hasField($name)) {
                $selects[] = sprintf('e.%s AS %s', $name, $name);
            } elseif (!\in_array($name, $toMany, true)) {
                $selects[] = sprintf('IDENTITY(e.%s) AS %s', $name, $name);
            }
        }
        if ($toMany !== []) {
            $selects[] = sprintf('e.%s AS %s', $md->getSingleIdentifierFieldName(), self::OWNER_ALIAS);
        }

        return [$em, $md, $selects, $toMany, $fields];
    }

    /**
     * A collection-valued association (many-to-many, one-to-many): carried as the list of related
     * identifiers, which needs ONE identifier field on the owning entity.
     */
    private static function isToMany(ClassMetadata $md, string $name): bool
    {
        return $md->hasAssociation($name) && $md->isCollectionValuedAssociation($name) && !$md->isIdentifierComposite;
    }

    /**
     * Turns selected rows into payloads: values normalized ({@see normalizeRow()}), every relation
     * attribute replaced by its related record(s), the keys in the attributes' order.
     *
     * @param array<int, array<string, mixed>> $rows
     * @param list<string>                     $toMany
     * @param array<int, string>               $fields
     *
     * @return array<int, array<string, mixed>>
     */
    private function finish(EntityManagerInterface $em, ClassMetadata $md, array $rows, array $toMany, array $fields): array
    {
        $rows = array_map(fn (array $row): array => $this->normalizeRow($row, $md), $rows);
        $toOne = array_values(array_filter($fields, static fn (string $name): bool => !$md->hasField($name) && !\in_array($name, $toMany, true)));
        if ($rows === [] || ($toOne === [] && $toMany === [])) {
            return $rows;
        }
        $related = [];
        foreach ($toOne as $field) {
            $ids = array_values(array_unique(array_filter(array_column($rows, $field), static fn (mixed $id): bool => $id !== null)));
            $related[$field] = $this->relatedRecords($em, (string) $md->getAssociationTargetClass($field), $ids);
        }
        if ($toMany !== []) {
            $owners = array_values(array_unique(array_column($rows, self::OWNER_ALIAS)));
            foreach ($toMany as $field) {
                $related[$field] = $this->relatedLists($em, $md, $field, $owners);
            }
        }

        return array_map(static function (array $row) use ($related, $toMany, $fields): array {
            $payload = [];
            foreach ($fields as $field) {
                if (\in_array($field, $toMany, true)) {
                    $payload[$field] = $related[$field][(string) $row[self::OWNER_ALIAS]] ?? [];
                } elseif (isset($related[$field])) {
                    // A to-one id: its record (a stub with the id when the record cannot be read).
                    $id = $row[$field] ?? null;
                    $payload[$field] = $id === null ? null : ($related[$field]['records'][(string) $id] ?? [$related[$field]['id'] => $id]);
                } elseif (\array_key_exists($field, $row)) {
                    $payload[$field] = $row[$field];
                }
            }

            return $payload;
        }, $rows);
    }

    /**
     * The columns a related object carries: the target's own fields, identifier first, minus
     * `serialized_data` and credential-like names ({@see SENSITIVE}).
     *
     * @return list<string>
     */
    private static function relatedFields(ClassMetadata $target): array
    {
        $ids = $target->getIdentifierFieldNames();
        $others = array_filter(
            $target->getFieldNames(),
            static fn (string $field): bool => !\in_array($field, $ids, true) && $field !== 'serialized_data'
                && preg_match(self::SENSITIVE, $field) !== 1
        );

        return array_values(array_merge($ids, $others));
    }

    /**
     * The records of a to-one relation by id, one query per {@see RELATED_CHUNK} ids.
     *
     * @param list<mixed> $ids
     *
     * @return array{id: string, records: array<string, array<string, mixed>>}
     */
    private function relatedRecords(EntityManagerInterface $em, string $targetClass, array $ids): array
    {
        $target = $em->getClassMetadata($targetClass);
        $idField = $target->getIdentifierFieldNames()[0];
        $selects = implode(', ', array_map(static fn (string $field): string => sprintf('r.%s AS %s', $field, $field), self::relatedFields($target)));
        $records = [];
        foreach (array_chunk($ids, self::RELATED_CHUNK) as $chunk) {
            $rows = $em->createQuery(sprintf('SELECT %s FROM %s r WHERE r.%s IN (:ids)', $selects, $target->getName(), $idField))
                ->setParameter('ids', $chunk)
                ->getArrayResult();
            foreach ($rows as $row) {
                $records[(string) $row[$idField]] = $this->normalizeRow($row, $target);
            }
        }

        return ['id' => $idField, 'records' => $records];
    }

    /**
     * The records each owner is related to through a to-many association, in identifier order —
     * one query per {@see RELATED_CHUNK} owners. A target with a composite identifier gives none.
     *
     * @param list<mixed> $owners
     *
     * @return array<string, list<array<string, mixed>>> owner identifier => related records
     */
    private function relatedLists(EntityManagerInterface $em, ClassMetadata $md, string $field, array $owners): array
    {
        $target = $em->getClassMetadata($md->getAssociationTargetClass($field));
        if ($target->isIdentifierComposite) {
            return [];
        }
        $ownerId = $md->getSingleIdentifierFieldName();
        $selects = implode(', ', array_map(static fn (string $column): string => sprintf('r.%s AS %s', $column, $column), self::relatedFields($target)));
        $related = [];
        foreach (array_chunk($owners, self::RELATED_CHUNK) as $chunk) {
            $rows = $em->createQuery(sprintf(
                'SELECT e.%s AS %s, %s FROM %s e JOIN e.%s r WHERE e.%s IN (:owners) ORDER BY r.%s ASC',
                $ownerId,
                self::OWNER_ALIAS,
                $selects,
                $md->getName(),
                $field,
                $ownerId,
                $target->getSingleIdentifierFieldName()
            ))->setParameter('owners', $chunk)->getArrayResult();
            foreach ($rows as $row) {
                $owner = (string) $row[self::OWNER_ALIAS];
                unset($row[self::OWNER_ALIAS]);
                $related[$owner][] = $this->normalizeRow($row, $target);
            }
        }

        return $related;
    }

    /** Deterministic tiebreak/default ordering over the identifier field(s). */
    private function identifierOrder(ClassMetadata $md): string
    {
        return implode(', ', array_map(
            static fn (string $field): string => sprintf('e.%s ASC', $field),
            $md->getIdentifierFieldNames()
        ));
    }

    /**
     * Makes a selected row JSON-safe: date/time values formatted per their Doctrine type, enums to
     * their backing value, leftover objects to string or dropped. Scalars, arrays (json /
     * simple_array columns) and decimal strings pass through untouched.
     *
     * @param array<string, mixed> $row
     *
     * @return array<string, mixed>
     */
    private function normalizeRow(array $row, ClassMetadata $md): array
    {
        foreach ($row as $field => $value) {
            if ($value instanceof \DateTimeInterface) {
                $type = $md->hasField($field) ? (string) $md->getTypeOfField($field) : '';
                $row[$field] = match ($type) {
                    'date', 'date_immutable' => $value->format('Y-m-d'),
                    'time', 'time_immutable' => $value->format('H:i:s'),
                    default => $value->format(\DateTimeInterface::ATOM),
                };
            } elseif ($value instanceof \BackedEnum) {
                $row[$field] = $value->value;
            } elseif ($value instanceof \Stringable) {
                $row[$field] = (string) $value;
            } elseif (\is_object($value)) {
                $row[$field] = null;
            }
        }

        return $row;
    }

    private function unreadable(OntologyEntity $entity, string $reason): OntologyApiException
    {
        return OntologyApiException::internalEntityUnreadable((string) $entity->getName(), $reason);
    }
}
