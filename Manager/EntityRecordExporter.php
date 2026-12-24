<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Doctrine\DBAL\Connection;
use OpenSpout\Common\Entity\Row;
use OpenSpout\Common\Entity\Style\Style;
use OpenSpout\Writer\XLSX\Writer as XlsxWriter;

/**
 * The Entities page's Export…: ONE entity's records — the chosen attributes only — as JSON, CSV
 * or a spreadsheet (XLSX), all of them or the `limit` most recently changed, or those changed
 * after `since`. Records are read MOST RECENTLY CHANGED first, wherever they live:
 * - INTERNAL-system entities from their Oro table ({@see OroEntityReader::readRecent()}, by its
 *   `updatedAt` — an entity without one cannot be filtered by time and is read newest id first);
 * - bucket-backed entities from the bucket (every live record is listed and read, as for the
 *   other bucket features — the expensive part);
 * - everything else from `aaxis_ontology_data`, in keyset batches over its
 *   `(entity_id, updated_at, id)` index, so a large entity streams in constant memory.
 *
 * Writing goes to a stream (the response): JSON one record per line inside a list, CSV with a
 * header row, XLSX through OpenSpout (rows spooled to temporary files, not held in memory).
 */
class EntityRecordExporter
{
    /** format => [mime type, file extension] */
    public const array FORMATS = [
        'json' => ['application/json', 'json'],
        'csv' => ['text/csv', 'csv'],
        'xlsx' => ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
    ];

    private const int BATCH = 500;
    /** Excel keeps at most this many characters in a cell. */
    private const int XLSX_CELL_MAX = 32767;
    private const string SQL_TIME = 'Y-m-d H:i:s';

    public function __construct(
        private readonly Connection $connection,
        private readonly BucketEntityDataStore $store,
        private readonly OroEntityReader $oroReader,
    ) {
    }

    /**
     * The optional filter: `limit` (the N most recently changed, ≥ 1) or `since` (an ISO date-time:
     * changed after it) — not both. Blank values mean no filter.
     *
     * @return array{limit: ?int, since: ?\DateTimeImmutable}
     *
     * @throws \InvalidArgumentException
     */
    public static function parseFilter(mixed $limit, mixed $since): array
    {
        $limit = \is_string($limit) ? trim($limit) : $limit;
        $since = \is_string($since) ? trim($since) : $since;
        $hasLimit = $limit !== null && $limit !== '';
        $hasSince = $since !== null && $since !== '';
        if ($hasLimit && $hasSince) {
            throw new \InvalidArgumentException('Choose max rows OR a modification date, not both.');
        }
        $rows = null;
        if ($hasLimit) {
            $rows = filter_var($limit, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
            if ($rows === false) {
                throw new \InvalidArgumentException('Max rows must be a whole number of at least 1.');
            }
        }
        $after = null;
        if ($hasSince) {
            try {
                $after = \is_string($since) ? (new \DateTimeImmutable($since))->setTimezone(new \DateTimeZone('UTC')) : null;
            } catch (\Exception) {
                $after = null;
            }
            if ($after === null) {
                throw new \InvalidArgumentException('Enter the date and time the records changed after.');
            }
        }

        return ['limit' => $rows, 'since' => $after];
    }

    /**
     * A whole export request: the attributes (the unique attribute always first, then the chosen
     * ones in the entity's order — at least one besides it), the format and the filter.
     *
     * @param array<string, mixed> $input
     * @param list<string>         $known the attributes the entity offers
     *
     * @return array{attributes: list<string>, format: string, limit: ?int, since: ?\DateTimeImmutable}
     *
     * @throws \InvalidArgumentException
     */
    public static function parseSelection(array $input, string $uniqueAttribute, array $known): array
    {
        $format = $input['format'] ?? null;
        if (!\is_string($format) || !isset(self::FORMATS[$format])) {
            throw new \InvalidArgumentException('Choose the export format: JSON, CSV or Excel.');
        }
        $chosen = [];
        foreach (\is_array($input['attributes'] ?? null) ? $input['attributes'] : [] as $name) {
            $name = \is_scalar($name) ? trim((string) $name) : '';
            if ($name === '' || $name === $uniqueAttribute) {
                continue;
            }
            if (!\in_array($name, $known, true)) {
                throw new \InvalidArgumentException(sprintf('"%s" is not an attribute of this entity.', $name));
            }
            $chosen[$name] = true;
        }
        if ($chosen === []) {
            throw new \InvalidArgumentException('Choose at least one attribute besides the unique id.');
        }
        $ordered = array_values(array_filter($known, static fn (string $name): bool => isset($chosen[$name])));

        return ['attributes' => array_merge([$uniqueAttribute], $ordered), 'format' => $format]
            + self::parseFilter($input['limit'] ?? null, $input['since'] ?? null);
    }

    /** How many records the export would write. */
    public function count(OntologyEntity $entity, ?int $limit, ?\DateTimeImmutable $since): int
    {
        if (self::isInternal($entity)) {
            $total = $this->oroReader->countRecent($entity, $since);
        } elseif (EntityStorage::bucketBacked($entity, $this->store)) {
            $total = $since === null ? $this->store->countLatest($entity) : \count($this->bucketRecords($entity, $since));
        } else {
            $params = ['entity' => $entity->getId()];
            $total = (int) $this->connection->fetchOne(
                'SELECT count(*) FROM aaxis_ontology_data d WHERE d.entity_id = :entity' . self::sinceSql($since, $params),
                $params
            );
        }

        return $limit === null ? $total : min($limit, $total);
    }

    /**
     * The records' payloads, most recently changed first.
     *
     * @return \Generator<int, array<mixed>>
     */
    public function records(OntologyEntity $entity, ?int $limit, ?\DateTimeImmutable $since): \Generator
    {
        $source = match (true) {
            self::isInternal($entity) => $this->internalRecords($entity, $since),
            EntityStorage::bucketBacked($entity, $this->store) => $this->bucketRecords($entity, $since),
            default => $this->tableRecords($entity, $since),
        };
        $written = 0;
        foreach ($source as $payload) {
            if ($limit !== null && $written >= $limit) {
                return;
            }
            yield $payload;
            ++$written;
        }
    }

    /**
     * Writes the export to `$stream`; returns how many records it wrote.
     *
     * @param array{attributes: list<string>, format: string, limit: ?int, since: ?\DateTimeImmutable} $selection
     * @param resource                                                                              $stream
     */
    public function write(OntologyEntity $entity, array $selection, $stream): int
    {
        $records = $this->records($entity, $selection['limit'], $selection['since']);

        return match ($selection['format']) {
            'csv' => self::writeCsv($records, $selection['attributes'], $stream),
            'xlsx' => self::writeXlsx($records, $selection['attributes'], $stream),
            default => self::writeJson($records, $selection['attributes'], $stream),
        };
    }

    /**
     * @param iterable<array<mixed>> $records
     * @param list<string>           $attributes
     * @param resource               $stream
     */
    private static function writeJson(iterable $records, array $attributes, $stream): int
    {
        $tree = PayloadProjection::tree($attributes);
        $count = 0;
        fwrite($stream, '[');
        foreach ($records as $payload) {
            fwrite($stream, ($count === 0 ? "\n" : ",\n") . PayloadProjection::json(PayloadProjection::project($payload, $tree)));
            ++$count;
        }
        fwrite($stream, $count === 0 ? "]\n" : "\n]\n");

        return $count;
    }

    /**
     * @param iterable<array<mixed>> $records
     * @param list<string>           $attributes
     * @param resource               $stream
     */
    private static function writeCsv(iterable $records, array $attributes, $stream): int
    {
        fputcsv($stream, $attributes, ',', '"', '');
        $count = 0;
        foreach ($records as $payload) {
            $cells = array_map(static fn (string $path): mixed => self::csvValue(PayloadProjection::cell($payload, $path)), $attributes);
            fputcsv($stream, $cells, ',', '"', '');
            ++$count;
        }

        return $count;
    }

    /**
     * @param iterable<array<mixed>> $records
     * @param list<string>           $attributes
     * @param resource               $stream
     */
    private static function writeXlsx(iterable $records, array $attributes, $stream): int
    {
        // OpenSpout writes to a path: spool the workbook to a temporary file, then copy it out.
        $file = tempnam(sys_get_temp_dir(), 'aaxis-export-');
        if ($file === false) {
            throw new \RuntimeException('No temporary file for the spreadsheet.');
        }
        $count = 0;
        try {
            $writer = new XlsxWriter();
            $writer->openToFile($file);
            $writer->addRow(Row::fromValues($attributes, (new Style())->setFontBold()));
            foreach ($records as $payload) {
                $writer->addRow(Row::fromValues(array_map(
                    static fn (string $path): mixed => self::xlsxValue(PayloadProjection::cell($payload, $path)),
                    $attributes
                )));
                ++$count;
            }
            $writer->close();
            $in = fopen($file, 'rb');
            if ($in !== false) {
                stream_copy_to_stream($in, $stream);
                fclose($in);
            }
        } finally {
            @unlink($file);
        }

        return $count;
    }

    private static function csvValue(string|int|float|bool|null $value): string|int|float|null
    {
        return \is_bool($value) ? ($value ? 'true' : 'false') : $value;
    }

    private static function xlsxValue(string|int|float|bool|null $value): string|int|float|bool|null
    {
        return \is_string($value) && mb_strlen($value) > self::XLSX_CELL_MAX ? mb_substr($value, 0, self::XLSX_CELL_MAX) : $value;
    }

    /**
     * @return \Generator<int, array<mixed>>
     */
    private function internalRecords(OntologyEntity $entity, ?\DateTimeImmutable $since): \Generator
    {
        for ($offset = 0; ; $offset += self::BATCH) {
            $rows = $this->oroReader->readRecent($entity, $offset, self::BATCH, $since);
            yield from $rows;
            if (\count($rows) < self::BATCH) {
                return;
            }
        }
    }

    /**
     * Keyset batches, most recently changed first: each batch starts below the last row of the
     * one before, so no batch re-reads skipped rows (OFFSET would) and memory stays flat.
     *
     * @return \Generator<int, array<mixed>>
     */
    private function tableRecords(OntologyEntity $entity, ?\DateTimeImmutable $since): \Generator
    {
        $after = null;
        do {
            $params = ['entity' => $entity->getId()];
            $sql = 'SELECT d.id, d.updated_at, d.payload::text AS payload FROM aaxis_ontology_data d WHERE d.entity_id = :entity'
                . self::sinceSql($since, $params);
            if ($after !== null) {
                $sql .= ' AND (d.updated_at, d.id) < (:lastAt, :lastId)';
                $params['lastAt'] = $after[0];
                $params['lastId'] = $after[1];
            }
            $rows = $this->connection->fetchAllAssociative($sql . ' ORDER BY d.updated_at DESC, d.id DESC LIMIT ' . self::BATCH, $params);
            foreach ($rows as $row) {
                $payload = $row['payload'] === null ? null : json_decode((string) $row['payload'], true);
                yield \is_array($payload) ? $payload : [];
            }
            $last = end($rows);
            $after = $last === false ? null : [(string) $last['updated_at'], (int) $last['id']];
        } while (\count($rows) === self::BATCH);
    }

    /**
     * Every live record of a bucket-backed entity changed after `$since`, most recent first.
     *
     * @return list<array<mixed>>
     */
    private function bucketRecords(OntologyEntity $entity, ?\DateTimeImmutable $since): array
    {
        $envelopes = [];
        foreach ($this->store->listLatest($entity) as $envelope) {
            $at = self::instant($envelope['updatedAt'] ?? null);
            if ($since === null || ($at !== null && $at > $since)) {
                $envelopes[] = [$at?->getTimestamp() ?? 0, \is_array($envelope['payload'] ?? null) ? $envelope['payload'] : []];
            }
        }
        usort($envelopes, static fn (array $a, array $b): int => $b[0] <=> $a[0]);

        return array_column($envelopes, 1);
    }

    /** @param array<string, mixed> $params */
    private static function sinceSql(?\DateTimeImmutable $since, array &$params): string
    {
        if ($since === null) {
            return '';
        }
        $params['since'] = $since->format(self::SQL_TIME);

        return ' AND d.updated_at > :since';
    }

    private static function instant(mixed $value): ?\DateTimeImmutable
    {
        try {
            return \is_string($value) && $value !== '' ? new \DateTimeImmutable($value) : null;
        } catch (\Exception) {
            return null;
        }
    }

    private static function isInternal(OntologyEntity $entity): bool
    {
        $system = $entity->getSystem();

        return $system !== null && !$system->isExternal();
    }
}
