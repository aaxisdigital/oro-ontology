<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\DataViewQuery;
use PHPUnit\Framework\TestCase;

class DataViewQueryTest extends TestCase
{
    private const array RANGE = ['start' => '2026-03-04T13:15:00.000Z', 'end' => '2026-03-04T13:16:00.000Z'];

    /**
     * @param list<array<string, mixed>> $filters
     */
    private static function query(array $filters = [], ?array $sort = null): array
    {
        return DataViewQuery::parse(['filters' => $filters, 'sort' => $sort]);
    }

    /**
     * @return array{0: string, 1: array<string, scalar>}
     */
    private static function sql(array $filter, array $columns = DataViewQuery::RECORD_COLUMNS): array
    {
        $params = [];
        $sql = DataViewQuery::condition(self::query([$filter]), $columns, $params);

        return [$sql, $params];
    }

    /**
     * @param array<string, mixed> $overrides
     *
     * @return array<string, mixed>
     */
    private static function row(array $overrides = []): array
    {
        return array_merge([
            'id' => 1, 'system' => 'ERP', 'entity' => 'Order', 'uniqueId' => 'SO-100', 'uuid' => 'abc-1',
            'version' => 3, 'updatedAt' => '2026-03-04T13:15:30+00:00',
        ], $overrides);
    }

    // --- parse ------------------------------------------------------------------------------------

    public function testNothingUsableIsTheFirstPageInTheDefaultOrder(): void
    {
        $expected = ['page' => 1, 'pageSize' => 25, 'sort' => null, 'filters' => []];

        self::assertSame($expected, DataViewQuery::parse(null));
        self::assertSame($expected, DataViewQuery::parse('nope'));
        self::assertSame($expected, DataViewQuery::parse(['page' => 0, 'pageSize' => -5, 'sort' => 'x', 'filters' => 'x']));
        self::assertSame($expected, DataViewQuery::parse(['page' => 'two', 'pageSize' => 1.5]));
    }

    public function testThePageSizeIsCapped(): void
    {
        self::assertSame(['page' => 3, 'pageSize' => 200], array_slice(DataViewQuery::parse(['page' => 3, 'pageSize' => 5000]), 0, 2));
        self::assertSame(50, DataViewQuery::parse(['pageSize' => '50'])['pageSize']);
    }

    public function testTheSortNeedsAKnownColumnAndDefaultsToAscending(): void
    {
        self::assertSame(['key' => 'uniqueId', 'dir' => 'desc'], DataViewQuery::parse(['sort' => ['key' => 'uniqueId', 'dir' => 'desc']])['sort']);
        self::assertSame(['key' => 'version', 'dir' => 'asc'], DataViewQuery::parse(['sort' => ['key' => 'version', 'dir' => 'sideways']])['sort']);
        self::assertNull(DataViewQuery::parse(['sort' => ['key' => 'payload', 'dir' => 'asc']])['sort']);
        self::assertNull(DataViewQuery::parse(['sort' => ['dir' => 'asc']])['sort']);
    }

    public function testFiltersOnUnknownColumnsOrWithForeignOperatorsAreDropped(): void
    {
        $query = DataViewQuery::parse(['filters' => [
            ['key' => 'payload', 'operator' => 'contains', 'value' => 'x'],
            ['key' => 'version', 'operator' => 'contains', 'value' => '1'],
            ['key' => 'uniqueId', 'operator' => 'gt', 'value' => '1'],
            ['key' => 'uniqueId'],
            'junk',
            ['key' => 'uniqueId', 'operator' => 'contains', 'value' => 12],
            ['key' => 'uuid', 'operator' => 'equals', 'value' => ['array']],
        ]]);

        self::assertSame([
            ['key' => 'uniqueId', 'type' => 'text', 'operator' => 'contains', 'value' => '12'],
            ['key' => 'uuid', 'type' => 'text', 'operator' => 'equals', 'value' => ''],
        ], $query['filters']);
    }

    public function testADatetimeFilterCarriesItsIntervalInUtc(): void
    {
        $query = DataViewQuery::parse(['filters' => [
            ['key' => 'updatedAt', 'operator' => 'after', 'value' => '2026-03-04T10:15', 'range' => [
                'start' => '2026-03-04T10:15:00-03:00', 'end' => '2026-03-04T10:16:00-03:00',
            ]],
        ]]);

        self::assertSame(['start' => '2026-03-04 13:15:00', 'end' => '2026-03-04 13:16:00'], $query['filters'][0]['range']);
    }

    /**
     * @dataProvider unreadableRanges
     */
    public function testAnUnreadableIntervalMatchesNothing(mixed $range): void
    {
        $query = DataViewQuery::parse(['filters' => [['key' => 'updatedAt', 'operator' => 'equals', 'value' => 'x', 'range' => $range]]]);

        self::assertNull($query['filters'][0]['range']);
    }

    /**
     * @return iterable<string, array{mixed}>
     */
    public static function unreadableRanges(): iterable
    {
        yield 'missing' => [null];
        yield 'not a pair' => [['start' => '2026-03-04']];
        yield 'not dates' => [['start' => 'soon', 'end' => 'later']];
    }

    public function testNotEmptyOnADatetimeNeedsNoInterval(): void
    {
        $query = DataViewQuery::parse(['filters' => [['key' => 'updatedAt', 'operator' => 'not_empty', 'value' => '']]]);

        self::assertArrayNotHasKey('range', $query['filters'][0]);
    }

    public function testItTellsEntityFiltersAndEntitySortsApart(): void
    {
        self::assertTrue(DataViewQuery::hasEntityFilters(self::query([['key' => 'system', 'operator' => 'contains', 'value' => 'e']])));
        self::assertFalse(DataViewQuery::hasEntityFilters(self::query([['key' => 'uniqueId', 'operator' => 'contains', 'value' => 'e']])));
        self::assertTrue(DataViewQuery::sortsByEntity(self::query([], ['key' => 'entity', 'dir' => 'asc'])));
        self::assertFalse(DataViewQuery::sortsByEntity(self::query([], ['key' => 'uuid', 'dir' => 'asc'])));
        self::assertFalse(DataViewQuery::sortsByEntity(self::query()));
    }

    // --- SQL --------------------------------------------------------------------------------------

    public function testNoFilterIsAnAlwaysTrueCondition(): void
    {
        $params = [];

        self::assertSame('1 = 1', DataViewQuery::condition(self::query(), DataViewQuery::RECORD_COLUMNS, $params));
        self::assertSame([], $params);
    }

    /**
     * @dataProvider textFilters
     *
     * @param array<string, scalar> $params
     */
    public function testTextFiltersIgnoreCaseAndBindTheirValue(string $operator, string $value, string $sql, array $params): void
    {
        self::assertSame([$sql, $params], self::sql(['key' => 'uniqueId', 'operator' => $operator, 'value' => $value]));
    }

    /**
     * @return iterable<string, array{string, string, string, array<string, scalar>}>
     */
    public static function textFilters(): iterable
    {
        yield 'contains' => ['contains', 'Ab', 'strpos(lower(d.unique_id), lower(:dv0)) > 0', ['dv0' => 'Ab']];
        yield 'does not contain' => ['not_contains', 'Ab', 'NOT (strpos(lower(d.unique_id), lower(:dv0)) > 0)', ['dv0' => 'Ab']];
        yield 'starts with' => ['starts_with', 'A_b%', 'left(lower(d.unique_id), length(:dv0)) = lower(:dv0)', ['dv0' => 'A_b%']];
        yield 'ends with' => ['ends_with', 'Ab', 'right(lower(d.unique_id), length(:dv0)) = lower(:dv0)', ['dv0' => 'Ab']];
        yield 'equals' => ['equals', 'Ab', 'lower(d.unique_id) = lower(:dv0)', ['dv0' => 'Ab']];
        yield 'not empty' => ['not_empty', '', "btrim(COALESCE(d.unique_id, '')) <> ''", []];
    }

    public function testTheNameColumnsMayBeNull(): void
    {
        [$sql] = self::sql(['key' => 'system', 'operator' => 'equals', 'value' => 'ERP'], DataViewQuery::ENTITY_COLUMNS);

        self::assertSame("lower(COALESCE(s.name, '')) = lower(:dv0)", $sql);
    }

    /**
     * @dataProvider numberFilters
     *
     * @param array<string, scalar> $params
     */
    public function testNumberFiltersCompareNumerically(string $operator, string $value, string $sql, array $params): void
    {
        self::assertSame([$sql, $params], self::sql(['key' => 'version', 'operator' => $operator, 'value' => $value]));
    }

    /**
     * @return iterable<string, array{string, string, string, array<string, scalar>}>
     */
    public static function numberFilters(): iterable
    {
        yield 'equals' => ['equals', '3', 'd.version = CAST(:dv0 AS numeric)', ['dv0' => '3']];
        yield 'greater' => ['gt', ' 2.5 ', 'd.version > CAST(:dv0 AS numeric)', ['dv0' => '2.5']];
        yield 'less' => ['lt', '1e1', 'd.version < CAST(:dv0 AS numeric)', ['dv0' => '10']];
        yield 'blank reads as 0, like Number()' => ['equals', '', 'd.version = CAST(:dv0 AS numeric)', ['dv0' => '0']];
        yield 'not a number filters nothing out' => ['gt', 'abc', '1 = 1', []];
        yield 'not empty' => ['not_empty', '', 'd.version IS NOT NULL', []];
    }

    /**
     * @dataProvider timeFilters
     */
    public function testDatetimeFiltersCompareWithTheInterval(string $operator, string $sql): void
    {
        [$actual, $params] = self::sql(['key' => 'updatedAt', 'operator' => $operator, 'value' => 'x', 'range' => self::RANGE]);

        self::assertSame($sql, $actual);
        self::assertSame(['dv0a' => '2026-03-04 13:15:00', 'dv0b' => '2026-03-04 13:16:00'], $params);
    }

    /**
     * @return iterable<string, array{string, string}>
     */
    public static function timeFilters(): iterable
    {
        yield 'equals = inside' => ['equals', '(d.updated_at >= :dv0a AND d.updated_at < :dv0b)'];
        yield 'after = at or past the end' => ['after', 'd.updated_at >= :dv0b'];
        yield 'before = before the start' => ['before', 'd.updated_at < :dv0a'];
    }

    public function testDatetimeWithoutAnIntervalMatchesNothingAndNotEmptyNeedsNone(): void
    {
        self::assertSame(['1 = 0', []], self::sql(['key' => 'updatedAt', 'operator' => 'equals', 'value' => 'x']));
        self::assertSame(['d.updated_at IS NOT NULL', []], self::sql(['key' => 'updatedAt', 'operator' => 'not_empty', 'value' => '']));
    }

    public function testOnlyTheAskedColumnsAreRenderedEachWithItsOwnParameter(): void
    {
        $query = self::query([
            ['key' => 'entity', 'operator' => 'equals', 'value' => 'Order'],
            ['key' => 'uniqueId', 'operator' => 'contains', 'value' => '1'],
            ['key' => 'uuid', 'operator' => 'contains', 'value' => '2'],
        ]);
        $params = ['dv0' => 'taken'];

        $sql = DataViewQuery::condition($query, DataViewQuery::RECORD_COLUMNS, $params);

        self::assertSame('strpos(lower(d.unique_id), lower(:dv1)) > 0 AND strpos(lower(d.uuid), lower(:dv2)) > 0', $sql);
        self::assertSame(['dv0' => 'taken', 'dv1' => '1', 'dv2' => '2'], $params);
    }

    /**
     * @dataProvider orders
     */
    public function testTheOrderKeepsTheDefaultAsTieBreaker(?array $sort, bool $bytewise, string $sql): void
    {
        self::assertSame($sql, DataViewQuery::orderBy(self::query([], $sort), $bytewise));
    }

    /**
     * @return iterable<string, array{array<string, string>|null, bool, string}>
     */
    public static function orders(): iterable
    {
        yield 'default: newest first' => [null, false, 'd.updated_at DESC, d.id DESC'];
        yield 'oldest first' => [['key' => 'updatedAt', 'dir' => 'asc'], false, 'd.updated_at ASC, d.id ASC'];
        yield 'newest first, asked' => [['key' => 'updatedAt', 'dir' => 'desc'], false, 'd.updated_at DESC, d.id DESC'];
        yield 'text ignoring case, by collation' => [['key' => 'entity', 'dir' => 'asc'], false, 'lower(e.name) ASC, d.updated_at DESC, d.id DESC'];
        yield 'text ignoring case, by byte' => [['key' => 'uniqueId', 'dir' => 'desc'], true, 'lower(d.unique_id) COLLATE "C" DESC, d.updated_at DESC, d.id DESC'];
        yield 'numbers never collate' => [['key' => 'version', 'dir' => 'desc'], true, 'd.version DESC, d.updated_at DESC, d.id DESC'];
    }

    // --- PHP mirror -------------------------------------------------------------------------------

    /**
     * @dataProvider rowMatches
     *
     * @param array<string, mixed> $filter
     * @param array<string, mixed> $row
     */
    public function testRowsAreFilteredLikeTheSqlDoes(array $filter, array $row, bool $expected): void
    {
        self::assertSame($expected, DataViewQuery::matches(self::row($row), self::query([$filter])));
    }

    /**
     * @return iterable<string, array{array<string, mixed>, array<string, mixed>, bool}>
     */
    public static function rowMatches(): iterable
    {
        $text = static fn (string $op, string $value): array => ['key' => 'uniqueId', 'operator' => $op, 'value' => $value];
        yield 'contains, any case' => [$text('contains', 'so-1'), [], true];
        yield 'contains, absent' => [$text('contains', 'xyz'), [], false];
        yield 'does not contain' => [$text('not_contains', 'xyz'), [], true];
        yield 'does not contain the empty text' => [$text('not_contains', ''), [], false];
        yield 'starts with' => [$text('starts_with', 'SO'), [], true];
        yield 'starts with, wildcards are literal' => [$text('starts_with', 'S_'), [], false];
        yield 'ends with' => [$text('ends_with', '100'), [], true];
        yield 'equals' => [$text('equals', 'so-100'), [], true];
        yield 'equals, partial' => [$text('equals', 'so-10'), [], false];
        yield 'not empty' => [$text('not_empty', ''), [], true];
        yield 'not empty, blank' => [$text('not_empty', ''), ['uniqueId' => '  '], false];
        yield 'text on a missing value' => [$text('contains', 'a'), ['uniqueId' => null], false];

        $number = static fn (string $op, string $value): array => ['key' => 'version', 'operator' => $op, 'value' => $value];
        yield 'number equals' => [$number('equals', '3'), [], true];
        yield 'number greater' => [$number('gt', '3'), [], false];
        yield 'number less' => [$number('lt', '3.5'), [], true];
        yield 'not a number matches all' => [$number('gt', 'abc'), [], true];
        yield 'no number in the row' => [$number('equals', '3'), ['version' => null], false];
        yield 'number not empty' => [$number('not_empty', ''), [], true];
        yield 'number not empty, missing' => [$number('not_empty', ''), ['version' => null], false];

        $time = static fn (string $op, ?array $range = self::RANGE): array => ['key' => 'updatedAt', 'operator' => $op, 'value' => 'x', 'range' => $range];
        yield 'inside the minute' => [$time('equals'), [], true];
        yield 'inside the minute, other zone' => [$time('equals'), ['updatedAt' => '2026-03-04T10:15:59-03:00'], true];
        yield 'at the end is outside' => [$time('equals'), ['updatedAt' => '2026-03-04T13:16:00+00:00'], false];
        yield 'after' => [$time('after'), ['updatedAt' => '2026-03-04T13:16:00+00:00'], true];
        yield 'not after, same minute' => [$time('after'), [], false];
        yield 'before' => [$time('before'), ['updatedAt' => '2026-03-04T13:14:59+00:00'], true];
        yield 'unreadable interval' => [$time('equals', null), [], false];
        yield 'unreadable row time' => [$time('equals'), ['updatedAt' => 'soon'], false];
        yield 'no row time' => [$time('equals'), ['updatedAt' => null], false];
        yield 'time not empty' => [$time('not_empty'), [], true];
        yield 'time not empty, missing' => [$time('not_empty'), ['updatedAt' => null], false];
    }

    public function testEntityFiltersAreLeftToTheEntityTable(): void
    {
        $query = self::query([['key' => 'entity', 'operator' => 'equals', 'value' => 'Invoice']]);

        self::assertTrue(DataViewQuery::matches(self::row(), $query));
    }

    public function testEveryRecordFilterMustPass(): void
    {
        $query = self::query([
            ['key' => 'uniqueId', 'operator' => 'starts_with', 'value' => 'SO'],
            ['key' => 'version', 'operator' => 'gt', 'value' => '5'],
        ]);

        self::assertFalse(DataViewQuery::matches(self::row(), $query));
        self::assertTrue(DataViewQuery::matches(self::row(['version' => 6]), $query));
    }

    /**
     * @dataProvider comparisons
     *
     * @param array<string, mixed> $a
     * @param array<string, mixed> $b
     */
    public function testRowsAreOrderedLikeTheBytewiseSql(?array $sort, array $a, array $b, int $expected): void
    {
        self::assertSame($expected, DataViewQuery::compare(self::row($a), self::row($b), self::query([], $sort)));
    }

    /**
     * @return iterable<string, array{array<string, string>|null, array<string, mixed>, array<string, mixed>, int}>
     */
    public static function comparisons(): iterable
    {
        $older = ['updatedAt' => '2026-03-04T13:00:00+00:00'];
        yield 'newest first' => [null, $older, [], 1];
        yield 'oldest first' => [['key' => 'updatedAt', 'dir' => 'asc'], $older, [], -1];
        yield 'same instant in another zone, then by id' => [null, ['updatedAt' => '2026-03-04T10:15:30-03:00', 'id' => 2], ['id' => 1], -1];
        yield 'newest first: a bucket row before a table row on a full tie' => [null, ['id' => 'bucket:1:x'], ['id' => 7], -1];
        yield 'oldest first: the table row first' => [['key' => 'updatedAt', 'dir' => 'asc'], ['id' => 'bucket:1:x'], ['id' => 7], 1];
        yield 'bucket rows by their id' => [null, ['id' => 'bucket:1:a'], ['id' => 'bucket:1:b'], 1];
        yield 'text ignoring case' => [['key' => 'uniqueId', 'dir' => 'asc'], ['uniqueId' => 'b'], ['uniqueId' => 'C'], -1];
        yield 'text by byte once lowercased' => [['key' => 'uniqueId', 'dir' => 'asc'], ['uniqueId' => 'a-2'], ['uniqueId' => 'A_1'], -1];
        yield 'text descending' => [['key' => 'uniqueId', 'dir' => 'desc'], ['uniqueId' => 'a'], ['uniqueId' => 'b'], 1];
        yield 'numbers numerically' => [['key' => 'version', 'dir' => 'asc'], ['version' => 10], ['version' => 9], 1];
        yield 'a tie falls back to newest first' => [['key' => 'system', 'dir' => 'asc'], $older, [], 1];
        yield 'a missing value sorts as empty' => [['key' => 'uuid', 'dir' => 'asc'], ['uuid' => null], [], -1];
    }
}
