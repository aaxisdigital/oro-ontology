<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Doctrine\DBAL\Connection;

/**
 * Serves the Data View grid ONE PAGE at a time ({@see DataViewQuery}): the rows on that page and
 * how many match. Until 2026-12 the page shipped every record with its payload and paged in the
 * browser — on braskem7 (264k records) that was a 305 MB answer, 2.5 GB of PHP memory and ~9s
 * before the browser even started parsing.
 *
 * Table records are counted and paged in SQL: the filters on the system / entity NAMES are first
 * resolved to entity ids on the (small) entity table, so the record query is a plain
 * `entity_id IN (…)` over `aaxis_ontology_data` that the `(entity_id, updated_at, id)` /
 * `(updated_at, id)` indexes serve for the default newest-first order. Only the page's rows read
 * their payload, as PostgreSQL's own JSON text (numbers kept exactly — the Update form re-indents
 * it textually for the same reason).
 *
 * BUCKET-backed entities ({@see EntityStorage::bucketBacked}) have no table rows: their live
 * records are listed from the bucket (one GET per record — the expensive part, as before),
 * filtered in PHP and merged with the table's first `page × size` rows under one order. That order
 * compares text BY BYTE (SQL `COLLATE "C"` = PHP strcmp) so both sides agree on it; a table-only
 * listing sorts text by the database collation instead.
 */
final class DataViewLister
{
    private const string RECORD_COLUMNS_SQL = 'd.id, d.entity_id, d.unique_id, d.uuid, d.version, d.updated_at';
    private const string ENTITY_JOINS = 'LEFT JOIN aaxis_ontology_entity e ON e.id = d.entity_id '
        . 'LEFT JOIN aaxis_ontology_system s ON s.id = e.system_id';

    public function __construct(
        private readonly Connection $connection,
        private readonly BucketEntityDataStore $store,
    ) {
    }

    /**
     * @param array                $query    {@see DataViewQuery::parse()}
     * @param list<OntologyEntity> $entities every entity (names, systems, storage)
     *
     * @return array{rows: list<array<string, mixed>>, total: int, page: int}
     */
    public function page(array $query, array $entities): array
    {
        $byId = [];
        foreach ($entities as $entity) {
            if ($entity->getId() !== null) {
                $byId[$entity->getId()] = $entity;
            }
        }
        $passing = DataViewQuery::hasEntityFilters($query) ? $this->entityIdsMatching($query) : null;
        $bucketBacked = array_keys(array_filter(
            $byId,
            fn (OntologyEntity $entity): bool => EntityStorage::bucketBacked($entity, $this->store)
        ));
        $inBucket = $passing === null ? $bucketBacked : array_values(array_intersect($bucketBacked, $passing));
        // Null = no restriction at all; a list = only those entities' table rows.
        $inTable = $passing === null && $bucketBacked === []
            ? null
            : array_values(array_diff($passing ?? array_keys($byId), $bucketBacked));

        return $inBucket === []
            ? $this->tablePage($query, $inTable, $byId)
            : $this->mergedPage($query, $inTable ?? [], $inBucket, $byId);
    }

    /** Ids of the entities whose system / entity names pass the filters on those columns. */
    private function entityIdsMatching(array $query): array
    {
        $params = [];
        $where = DataViewQuery::condition($query, DataViewQuery::ENTITY_COLUMNS, $params);

        return array_map('intval', $this->connection->fetchFirstColumn(
            'SELECT e.id FROM aaxis_ontology_entity e LEFT JOIN aaxis_ontology_system s ON s.id = e.system_id WHERE ' . $where,
            $params
        ));
    }

    /**
     * @param list<int>|null                $entityIds
     * @param array<int, OntologyEntity>    $byId
     *
     * @return array{rows: list<array<string, mixed>>, total: int, page: int}
     */
    private function tablePage(array $query, ?array $entityIds, array $byId): array
    {
        if ($entityIds === []) {
            return ['rows' => [], 'total' => 0, 'page' => 1];
        }
        $params = [];
        $where = $this->recordWhere($query, $entityIds, $params);
        $total = (int) $this->connection->fetchOne('SELECT count(*) FROM aaxis_ontology_data d WHERE ' . $where, $params);
        [$page, $offset] = self::clampPage($query, $total);
        if ($total === 0) {
            return ['rows' => [], 'total' => 0, 'page' => 1];
        }
        // No payload here: PostgreSQL would compute it for every row the OFFSET skips or the sort
        // weighs (measured: a deep page 630ms instead of 20ms) — the page's rows read it after.
        $rows = $this->connection->fetchAllAssociative(sprintf(
            'SELECT %s FROM aaxis_ontology_data d %s WHERE %s ORDER BY %s LIMIT %d OFFSET %d',
            self::RECORD_COLUMNS_SQL,
            DataViewQuery::sortsByEntity($query) ? self::ENTITY_JOINS : '',
            $where,
            DataViewQuery::orderBy($query),
            $query['pageSize'],
            $offset
        ), $params);

        return [
            'rows' => $this->withTablePayloads(array_map(static fn (array $row): array => self::tableRow($row, $byId), $rows)),
            'total' => $total,
            'page' => $page,
        ];
    }

    /**
     * @param list<int>                  $tableIds  entities whose records are in the table
     * @param list<int>                  $bucketIds entities whose records are in the bucket
     * @param array<int, OntologyEntity> $byId
     *
     * @return array{rows: list<array<string, mixed>>, total: int, page: int}
     */
    private function mergedPage(array $query, array $tableIds, array $bucketIds, array $byId): array
    {
        $rows = [];
        $tableTotal = 0;
        if ($tableIds !== []) {
            $params = [];
            $where = $this->recordWhere($query, $tableIds, $params);
            $tableTotal = (int) $this->connection->fetchOne('SELECT count(*) FROM aaxis_ontology_data d WHERE ' . $where, $params);
            // The table can only contribute its first page × size rows to the merged page.
            $limit = min($tableTotal, $query['page'] * $query['pageSize']);
            if ($limit > 0) {
                foreach ($this->connection->fetchAllAssociative(sprintf(
                    'SELECT %s FROM aaxis_ontology_data d %s WHERE %s ORDER BY %s LIMIT %d',
                    self::RECORD_COLUMNS_SQL,
                    DataViewQuery::sortsByEntity($query) ? self::ENTITY_JOINS : '',
                    $where,
                    DataViewQuery::orderBy($query, true),
                    $limit
                ), $params) as $row) {
                    $rows[] = self::tableRow($row, $byId);
                }
            }
        }
        $inBucket = 0;
        foreach ($bucketIds as $id) {
            foreach ($this->store->listLatest($byId[$id]) as $envelope) {
                $row = self::bucketRow($byId[$id], $envelope);
                if (DataViewQuery::matches($row, $query)) {
                    $rows[] = $row;
                    ++$inBucket;
                }
            }
        }
        $total = $tableTotal + $inBucket;
        [$page, $offset] = self::clampPage($query, $total);
        usort($rows, static fn (array $a, array $b): int => DataViewQuery::compare($a, $b, $query));
        $pageRows = \array_slice($rows, $offset, $query['pageSize']);

        return ['rows' => $this->withTablePayloads($pageRows), 'total' => $total, 'page' => $page];
    }

    /**
     * Fills in the payload of the TABLE rows on the page (the page queries leave it out).
     *
     * @param list<array<string, mixed>> $rows
     *
     * @return list<array<string, mixed>>
     */
    private function withTablePayloads(array $rows): array
    {
        $ids = array_column(array_filter($rows, static fn (array $row): bool => !isset($row['bucket'])), 'id');
        if ($ids === []) {
            return $rows;
        }
        $payloads = $this->connection->fetchAllKeyValue(
            'SELECT id, payload::text FROM aaxis_ontology_data WHERE id IN (' . implode(', ', array_map('intval', $ids)) . ')'
        );

        return array_map(static function (array $row) use ($payloads): array {
            if (!isset($row['bucket'])) {
                $row['payload'] = (string) ($payloads[$row['id']] ?? '');
            }

            return $row;
        }, $rows);
    }

    /**
     * The record filters plus the entity restriction (ids come from the database, cast anyway).
     *
     * @param list<int>|null        $entityIds null = every entity
     * @param array<string, scalar> $params
     */
    private function recordWhere(array $query, ?array $entityIds, array &$params): string
    {
        $where = DataViewQuery::condition($query, DataViewQuery::RECORD_COLUMNS, $params);
        if ($entityIds !== null) {
            $where .= ' AND d.entity_id IN (' . implode(', ', array_map('intval', $entityIds)) . ')';
        }

        return $where;
    }

    /**
     * The page to serve — the last one when the asked page is past the end — and its offset.
     *
     * @return array{int, int}
     */
    private static function clampPage(array $query, int $total): array
    {
        $last = max(1, (int) ceil($total / $query['pageSize']));
        $page = min($query['page'], $last);

        return [$page, ($page - 1) * $query['pageSize']];
    }

    /**
     * A table row as the grid shows it. Names come from the entity list, not a join.
     *
     * @param array<string, mixed>       $row
     * @param array<int, OntologyEntity> $byId
     *
     * @return array<string, mixed>
     */
    private static function tableRow(array $row, array $byId): array
    {
        $entity = $byId[(int) $row['entity_id']] ?? null;
        $updatedAt = \DateTimeImmutable::createFromFormat('Y-m-d H:i:s', (string) $row['updated_at'], new \DateTimeZone('UTC'));

        return [
            'id' => (int) $row['id'],
            'system' => $entity?->getSystem()?->getName(),
            'entity' => $entity?->getName(),
            // Ids as well as names: the row's "Update" action reopens the Add Data form locked to
            // exactly this record's system/entity, and names alone are ambiguous across systems.
            'systemId' => $entity?->getSystem()?->getId(),
            'entityId' => (int) $row['entity_id'],
            'uniqueId' => $row['unique_id'],
            'uuid' => $row['uuid'],
            'version' => (int) $row['version'],
            'payload' => (string) ($row['payload'] ?? ''),
            'updatedAt' => $updatedAt === false ? null : $updatedAt->format(\DateTimeInterface::ATOM),
        ];
    }

    /**
     * A bucket record as the grid shows it. Its id is a string (the bucket has no row ids) and
     * `bucket: true` routes the row's Versions action to the by-key endpoint.
     *
     * @param array<string, mixed> $envelope
     *
     * @return array<string, mixed>
     */
    private static function bucketRow(OntologyEntity $entity, array $envelope): array
    {
        return [
            'id' => 'bucket:' . $entity->getId() . ':' . $envelope['uniqueId'],
            'bucket' => true,
            'system' => $entity->getSystem()?->getName(),
            'entity' => $entity->getName(),
            'systemId' => $entity->getSystem()?->getId(),
            'entityId' => $entity->getId(),
            'uniqueId' => $envelope['uniqueId'],
            'uuid' => $envelope['uuid'],
            'version' => $envelope['version'],
            'payload' => json_encode($envelope['payload']),
            'updatedAt' => $envelope['updatedAt'],
        ];
    }
}
