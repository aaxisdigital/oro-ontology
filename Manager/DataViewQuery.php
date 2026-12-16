<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

/**
 * One page request of the Data View grid (oro-common DataGrid's REMOTE mode: page, page size,
 * sort, column filters) and its semantics, in the two renderings the page needs:
 *
 *  - SQL over `aaxis_ontology_data d` (+ `aaxis_ontology_entity e` / `aaxis_ontology_system s`
 *    for the name columns): {@see condition()} and {@see orderBy()} — values are always BOUND,
 *    column expressions and operators come from whitelists, so request input never reaches the
 *    SQL text;
 *  - the same filters and order in PHP ({@see matches()}, {@see compare()}) over the serialized
 *    rows of BUCKET-backed entities, which have no table rows.
 *
 * The operators are the grid's own, with its client-side meaning: text compares ignore case
 * (contains / does not contain / starts with / ends with / equals / not empty), numbers compare
 * numerically (a value that is no number filters nothing out), and a datetime filter arrives as
 * the UTC interval of the minute or day the user picked in their own time zone ({@see parse()}).
 * Filters on unknown columns or with operators a column does not offer are dropped, as the grid
 * itself drops them from a URL.
 */
final class DataViewQuery
{
    public const int DEFAULT_PAGE_SIZE = 25;
    /** How `updated_at` holds time (UTC, no zone). */
    private const string SQL_TIME = 'Y-m-d H:i:s';
    public const int MAX_PAGE_SIZE = 200;

    /** The grid's columns and their filter types. */
    private const array COLUMN_TYPES = [
        'system' => 'text',
        'entity' => 'text',
        'uniqueId' => 'text',
        'uuid' => 'text',
        'version' => 'number',
        'updatedAt' => 'datetime',
    ];

    /** What each column is in SQL. The name columns need the entity / system joins. */
    private const array COLUMN_SQL = [
        'system' => 's.name',
        'entity' => 'e.name',
        'uniqueId' => 'd.unique_id',
        'uuid' => 'd.uuid',
        'version' => 'd.version',
        'updatedAt' => 'd.updated_at',
    ];

    /**
     * Text columns that can be NULL (the names, reached through LEFT JOINs). The record's own text
     * columns are NOT NULL and are compared bare, so `lower(d.unique_id)` matches the expression
     * index `aaxis_ontology_data_uid_lower_idx` (equals and the Unique Id sort use it).
     */
    private const array NULLABLE = ['system', 'entity'];

    /** Columns that belong to the ENTITY, not the record: filtered on the entity table first. */
    public const array ENTITY_COLUMNS = ['system', 'entity'];
    /** The record's own columns. */
    public const array RECORD_COLUMNS = ['uniqueId', 'uuid', 'version', 'updatedAt'];

    private const array OPERATORS = [
        'text' => ['contains', 'not_contains', 'starts_with', 'ends_with', 'equals', 'not_empty'],
        'number' => ['equals', 'gt', 'lt', 'not_empty'],
        'datetime' => ['equals', 'after', 'before', 'not_empty'],
    ];

    /**
     * Normalizes a request (the grid's {@see GridQuery}, decoded): page ≥ 1, page size 1..MAX,
     * a sort on a known column, the filters that make sense. Anything else falls back to the
     * defaults rather than failing — a stale bookmark must still open the page.
     *
     * @return array{
     *     page: int,
     *     pageSize: int,
     *     sort: array{key: string, dir: 'asc'|'desc'}|null,
     *     filters: list<array{key: string, type: string, operator: string, value: string, range?: array{start: string, end: string}|null}>
     * }
     */
    public static function parse(mixed $input): array
    {
        $input = \is_array($input) ? $input : [];
        $page = filter_var($input['page'] ?? null, FILTER_VALIDATE_INT);
        $size = filter_var($input['pageSize'] ?? null, FILTER_VALIDATE_INT);

        $sort = null;
        $rawSort = $input['sort'] ?? null;
        if (\is_array($rawSort) && \is_string($rawSort['key'] ?? null) && isset(self::COLUMN_TYPES[$rawSort['key']])) {
            $sort = ['key' => $rawSort['key'], 'dir' => ($rawSort['dir'] ?? 'asc') === 'desc' ? 'desc' : 'asc'];
        }

        $filters = [];
        foreach (\is_array($input['filters'] ?? null) ? $input['filters'] : [] as $raw) {
            $filter = self::parseFilter($raw);
            if ($filter !== null) {
                $filters[] = $filter;
            }
        }

        return [
            'page' => \is_int($page) && $page >= 1 ? $page : 1,
            'pageSize' => \is_int($size) && $size >= 1 ? min($size, self::MAX_PAGE_SIZE) : self::DEFAULT_PAGE_SIZE,
            'sort' => $sort,
            'filters' => $filters,
        ];
    }

    /**
     * @return array{key: string, type: string, operator: string, value: string, range?: array{start: string, end: string}|null}|null
     */
    private static function parseFilter(mixed $raw): ?array
    {
        if (!\is_array($raw) || !\is_string($raw['key'] ?? null) || !\is_string($raw['operator'] ?? null)) {
            return null;
        }
        $type = self::COLUMN_TYPES[$raw['key']] ?? null;
        if ($type === null || !\in_array($raw['operator'], self::OPERATORS[$type], true)) {
            return null;
        }
        $value = $raw['value'] ?? '';
        $filter = [
            'key' => $raw['key'],
            'type' => $type,
            'operator' => $raw['operator'],
            'value' => \is_scalar($value) ? (string) $value : '',
        ];
        if ($type === 'datetime' && $raw['operator'] !== 'not_empty') {
            $filter['range'] = self::parseRange($raw['range'] ?? null);
        }

        return $filter;
    }

    /**
     * The interval of a datetime filter, as the column stores time: UTC 'Y-m-d H:i:s'. Null (no
     * row matches) when it is missing or unreadable — the grid sends null for a value it cannot
     * read either.
     *
     * @return array{start: string, end: string}|null
     */
    private static function parseRange(mixed $range): ?array
    {
        if (!\is_array($range) || !\is_string($range['start'] ?? null) || !\is_string($range['end'] ?? null)) {
            return null;
        }
        $utc = new \DateTimeZone('UTC');
        try {
            $start = (new \DateTimeImmutable($range['start']))->setTimezone($utc);
            $end = (new \DateTimeImmutable($range['end']))->setTimezone($utc);
        } catch (\Exception) {
            return null;
        }

        return ['start' => $start->format(self::SQL_TIME), 'end' => $end->format(self::SQL_TIME)];
    }

    /** Whether any filter is on the entity's own columns (system / entity names). */
    public static function hasEntityFilters(array $query): bool
    {
        foreach ($query['filters'] as $filter) {
            if (\in_array($filter['key'], self::ENTITY_COLUMNS, true)) {
                return true;
            }
        }

        return false;
    }

    /**
     * The SQL condition of the filters on the given columns ('1 = 1' when none), every value
     * bound into `$params` under a fresh `dv<n>` name.
     *
     * @param list<string>          $columns which filters to render (entity or record columns)
     * @param array<string, scalar> $params
     */
    public static function condition(array $query, array $columns, array &$params): string
    {
        $parts = [];
        foreach ($query['filters'] as $filter) {
            if (\in_array($filter['key'], $columns, true)) {
                $sql = self::filterSql($filter, $params);
                if ($sql !== null) {
                    $parts[] = $sql;
                }
            }
        }

        return $parts === [] ? '1 = 1' : implode(' AND ', $parts);
    }

    /** One filter as SQL; null when it filters nothing out (a number filter without a number). */
    private static function filterSql(array $filter, array &$params): ?string
    {
        $expr = self::COLUMN_SQL[$filter['key']];
        $name = 'dv' . \count($params);
        if ($filter['operator'] === 'not_empty') {
            return $filter['type'] === 'text'
                ? sprintf("btrim(COALESCE(%s, '')) <> ''", $expr)
                : sprintf('%s IS NOT NULL', $expr);
        }

        return match ($filter['type']) {
            'number' => self::numberSql($expr, $filter, $name, $params),
            'datetime' => self::timeSql($expr, $filter, $name, $params),
            default => self::textSql($expr, $filter, $name, $params),
        };
    }

    private static function numberSql(string $expr, array $filter, string $name, array &$params): ?string
    {
        $number = self::number($filter['value']);
        if ($number === null) {
            return null;
        }
        $params[$name] = (string) $number;
        $op = ['equals' => '=', 'gt' => '>', 'lt' => '<'][$filter['operator']];

        return sprintf('%s %s CAST(:%s AS numeric)', $expr, $op, $name);
    }

    private static function timeSql(string $expr, array $filter, string $name, array &$params): string
    {
        if ($filter['range'] === null) {
            return '1 = 0';
        }
        $params[$name . 'a'] = $filter['range']['start'];
        $params[$name . 'b'] = $filter['range']['end'];

        return match ($filter['operator']) {
            'after' => sprintf('%s >= :%sb', $expr, $name),
            'before' => sprintf('%s < :%sa', $expr, $name),
            default => sprintf('(%s >= :%sa AND %s < :%sb)', $expr, $name, $expr, $name),
        };
    }

    private static function textSql(string $expr, array $filter, string $name, array &$params): string
    {
        $text = \in_array($filter['key'], self::NULLABLE, true) ? sprintf("lower(COALESCE(%s, ''))", $expr) : sprintf('lower(%s)', $expr);
        $params[$name] = $filter['value'];
        $needle = sprintf('lower(:%s)', $name);

        return match ($filter['operator']) {
            // strpos(x, '') is 1: an empty value is in every text, as includes('') is on the client.
            'contains' => sprintf('strpos(%s, %s) > 0', $text, $needle),
            'not_contains' => sprintf('NOT (strpos(%s, %s) > 0)', $text, $needle),
            'starts_with' => sprintf('left(%s, length(:%s)) = %s', $text, $name, $needle),
            'ends_with' => sprintf('right(%s, length(:%s)) = %s', $text, $name, $needle),
            default => sprintf('%s = %s', $text, $needle),
        };
    }

    /**
     * ORDER BY for the request: its column — the default being newest first — with the default
     * order as the tie-breaker, as the client's stable sort kept it. Text sorts IGNORE CASE, like
     * the client did (and so the order is the same on every database: a musl-based PostgreSQL,
     * e.g. the Alpine images, collates en_US like plain bytes — uppercase first). `$bytewise`
     * orders the lowercased text by byte value (COLLATE "C"), the order {@see compare()}
     * reproduces in PHP; without it, the database collation.
     */
    public static function orderBy(array $query, bool $bytewise = false): string
    {
        $sort = $query['sort'];
        if ($sort === null || $sort['key'] === 'updatedAt') {
            $dir = $sort === null || $sort['dir'] === 'desc' ? 'DESC' : 'ASC';

            return sprintf('d.updated_at %s, d.id %s', $dir, $dir);
        }
        $expr = self::COLUMN_SQL[$sort['key']];
        if (self::COLUMN_TYPES[$sort['key']] === 'text') {
            $expr = sprintf('lower(%s)', $expr) . ($bytewise ? ' COLLATE "C"' : '');
        }

        return sprintf('%s %s, d.updated_at DESC, d.id DESC', $expr, strtoupper($sort['dir']));
    }

    /** Whether the order needs the entity / system joins. */
    public static function sortsByEntity(array $query): bool
    {
        return $query['sort'] !== null && \in_array($query['sort']['key'], self::ENTITY_COLUMNS, true);
    }

    /**
     * Whether a serialized row passes the RECORD filters (uniqueId, uuid, version, updatedAt);
     * the entity columns are decided on the entity table before any row is read.
     *
     * @param array<string, mixed> $row
     */
    public static function matches(array $row, array $query): bool
    {
        foreach ($query['filters'] as $filter) {
            if (\in_array($filter['key'], self::RECORD_COLUMNS, true) && !self::filterMatches($row, $filter)) {
                return false;
            }
        }

        return true;
    }

    private static function filterMatches(array $row, array $filter): bool
    {
        $value = $row[$filter['key']] ?? null;

        return match ($filter['type']) {
            'number' => self::numberMatches($value, $filter),
            'datetime' => self::timeMatches($value, $filter),
            default => self::textMatches($value, $filter),
        };
    }

    private static function numberMatches(mixed $value, array $filter): bool
    {
        if ($filter['operator'] === 'not_empty') {
            return $value !== null;
        }
        $number = self::number($filter['value']);
        $actual = is_numeric($value) ? (float) $value : null;

        return $number === null || ($actual !== null && match ($filter['operator']) {
            'gt' => $actual > $number,
            'lt' => $actual < $number,
            default => $actual === $number,
        });
    }

    private static function timeMatches(mixed $value, array $filter): bool
    {
        $at = self::utc($value);
        if ($filter['operator'] === 'not_empty' || $at === null || $filter['range'] === null) {
            return $filter['operator'] === 'not_empty' && $at !== null;
        }

        return match ($filter['operator']) {
            'after' => $at >= $filter['range']['end'],
            'before' => $at < $filter['range']['start'],
            default => $at >= $filter['range']['start'] && $at < $filter['range']['end'],
        };
    }

    private static function textMatches(mixed $value, array $filter): bool
    {
        $text = mb_strtolower(\is_scalar($value) ? (string) $value : '');
        $needle = mb_strtolower($filter['value']);

        return match ($filter['operator']) {
            'not_empty' => trim($text) !== '',
            'contains' => str_contains($text, $needle),
            'not_contains' => !str_contains($text, $needle),
            'starts_with' => str_starts_with($text, $needle),
            'ends_with' => str_ends_with($text, $needle),
            default => $text === $needle,
        };
    }

    /**
     * The order of {@see orderBy()} with `$bytewise`, for serialized rows: lowercased text by byte value,
     * numbers numerically, time by instant, ties newest first and then by id in the same
     * direction (table rows by their numeric id; a numeric id ranks below a bucket row's).
     *
     * @param array<string, mixed> $a
     * @param array<string, mixed> $b
     */
    public static function compare(array $a, array $b, array $query): int
    {
        $sort = $query['sort'];
        if ($sort !== null && $sort['key'] !== 'updatedAt') {
            $key = $sort['key'];
            $result = self::COLUMN_TYPES[$key] === 'number'
                ? ((float) ($a[$key] ?? 0)) <=> ((float) ($b[$key] ?? 0))
                : strcmp(mb_strtolower((string) ($a[$key] ?? '')), mb_strtolower((string) ($b[$key] ?? ''))) <=> 0;
            if ($result !== 0) {
                return $sort['dir'] === 'desc' ? -$result : $result;
            }
            $sort = null; // the tie-breakers are the default order
        }
        $desc = $sort === null || $sort['dir'] === 'desc';
        $result = (string) self::utc($a['updatedAt'] ?? null) <=> (string) self::utc($b['updatedAt'] ?? null);
        if ($result === 0) {
            $result = self::compareIds($a['id'] ?? null, $b['id'] ?? null);
        }

        return $desc ? -$result : $result;
    }

    private static function compareIds(mixed $a, mixed $b): int
    {
        if (\is_int($a) && \is_int($b)) {
            return $a <=> $b;
        }
        if (\is_int($a) !== \is_int($b)) {
            return \is_int($a) ? -1 : 1;
        }

        return strcmp((string) $a, (string) $b) <=> 0;
    }

    /** A filter value as the client's Number() reads it (blank = 0); null when it is no number. */
    private static function number(string $value): ?float
    {
        $value = trim($value);
        if ($value === '') {
            return 0.0;
        }

        return is_numeric($value) ? (float) $value : null;
    }

    /** A row's time as the column stores it (UTC 'Y-m-d H:i:s'), null when unreadable. */
    private static function utc(mixed $value): ?string
    {
        if (!\is_string($value) || $value === '') {
            return null;
        }
        try {
            return (new \DateTimeImmutable($value))->setTimezone(new \DateTimeZone('UTC'))->format(self::SQL_TIME);
        } catch (\Exception) {
            return null;
        }
    }
}
