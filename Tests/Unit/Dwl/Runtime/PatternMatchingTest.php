<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Dwl\Runtime;

use Aaxis\Bundle\OntologyBundle\Dwl\DwlTransformer;
use Aaxis\Bundle\OntologyBundle\Dwl\Language\Exception\ParserException;
use PHPUnit\Framework\TestCase;

/**
 * DataWeave pattern matching — `value match { case … -> … else -> … }` — plus the regex/type
 * operators it builds on (`match /re/`, `matches`, `is`). Until 2026-12 the infix form never
 * parsed (the block was read as an object, `case` as its key), and even the AST it should have
 * produced was matched against null.
 *
 * The "unchanged" providers pin the behaviour scripts already relied on before the fix, so a
 * future engine change cannot silently alter what production flows compute.
 */
class PatternMatchingTest extends TestCase
{
    /** The DWL Transform script from the bug report, verbatim (body only, as the step holds it). */
    private const string UNIQUE_ID_SCRIPT = <<<'DWL'
        dt match {
          case 'orders' -> {uniqueid: content.orders.headerData.VBAK_VBELN[0]}
          case 'delivery' -> {uniqueid: content.itemDataDelivery.LIPS_VGBEL[0] ++ ':' ++ content.itemDataDelivery.LIPS_VGPOS[0] ++ ':' ++ content.itemDataDeliveryHeader.LIKP_VBELN [0] }
          else -> null
        }
        DWL;

    /**
     * @dataProvider uniqueIdInputs
     *
     * @param array<string, mixed> $bindings
     */
    public function testTheReportedUniqueIdScript(array $bindings, mixed $expected): void
    {
        $dwl = new DwlTransformer();

        // The step's save/run gate parse-checks first — this is where it failed.
        self::assertNull($dwl->validate(self::UNIQUE_ID_SCRIPT));
        self::assertSame($expected, $dwl->transform(self::UNIQUE_ID_SCRIPT, $bindings));
        // Same result with the full header, as in the MuleSoft playground.
        self::assertSame($expected, $dwl->transform("%dw 2.0\noutput application/json\n---\n" . self::UNIQUE_ID_SCRIPT, $bindings));
    }

    public static function uniqueIdInputs(): array
    {
        return [
            'orders' => [
                ['dt' => 'orders', 'content' => ['orders' => [
                    ['headerData' => ['VBAK_VBELN' => '0000012345']],
                    ['headerData' => ['VBAK_VBELN' => '0000099999']],
                ]]],
                ['uniqueid' => '0000012345'],
            ],
            'delivery' => [
                ['dt' => 'delivery', 'content' => [
                    'itemDataDelivery' => [['LIPS_VGBEL' => '0000012345', 'LIPS_VGPOS' => '000010'], ['LIPS_VGBEL' => 'x', 'LIPS_VGPOS' => 'y']],
                    'itemDataDeliveryHeader' => [['LIKP_VBELN' => '0080001234']],
                ]],
                ['uniqueid' => '0000012345:000010:0080001234'],
            ],
            'anything else' => [['dt' => 'invoice', 'content' => []], null],
            'no type at all' => [['dt' => null, 'content' => null], null],
        ];
    }

    /**
     * @dataProvider cases
     *
     * @param array<string, mixed> $bindings
     */
    public function testCaseForms(string $script, mixed $expected, array $bindings = []): void
    {
        self::assertSame($expected, (new DwlTransformer())->transform($script, $bindings));
    }

    public static function cases(): array
    {
        return [
            // literal values
            'string literal' => ["'b' match { case 'a' -> 1 case 'b' -> 2 }", 2],
            'double-quoted literal' => ['"b" match { case "b" -> 2 }', 2],
            'number literal' => ['2 match { case 1 -> "one" case 2 -> "two" }', 'two'],
            'boolean literal' => ['true match { case false -> "f" case true -> "t" }', 't'],
            'null literal' => ['null match { case null -> "nil" else -> "x" }', 'nil'],
            'object literal' => ['{a: 1} match { case {a: 1} -> "same" else -> "diff" }', 'same'],
            'literal with binding' => ["'BR10' match { case org: 'BR10' -> 'org ' ++ org }", 'org BR10'],
            'literal compare is strict' => ["1 match { case '1' -> 'text' else -> 'number' }", 'number'],
            'pattern from an expression' => ["dt match { case wanted -> 'yes' else -> 'no' }", 'yes', ['dt' => 'a', 'wanted' => 'a']],
            // guards
            'guard' => ['15 match { case n if n > 10 -> "big " ++ n else -> "small" }', 'big 15'],
            'guard falls through' => ['5 match { case n if n > 10 -> "big" case n if n > 1 -> "mid" else -> "small" }', 'mid'],
            'guard reads the context' => ['5 match { case n if n > limit -> "over" else -> "under" }', 'over', ['limit' => 3]],
            // types
            'type without binding' => ['"x" match { case is Number -> "num" case is String -> "str" }', 'str'],
            'type with binding' => ['[1, 2] match { case a is Array -> sizeOf(a) }', 2],
            'object type' => ['{} match { case is Array -> "a" case is Object -> "o" }', 'o'],
            'null type' => ['null match { case is String -> "s" case is Null -> "n" }', 'n'],
            'boolean type' => ['false match { case is Boolean -> "b" }', 'b'],
            'date type' => ['|2024-01-31| match { case is DateTime -> "dt" case is Date -> "d" }', 'd'],
            'datetime type' => ['|2024-01-31T10:00:00Z| match { case is Date -> "d" case is DateTime -> "dt" }', 'dt'],
            'any type' => ['42 match { case is Any -> "any" }', 'any'],
            'unknown type never matches' => ['42 match { case is Banana -> "?" else -> "no" }', 'no'],
            // regex
            'regex without binding' => ['"A-12" match { case matches /[A-Z]-\d+/ -> "code" else -> "other" }', 'code'],
            'regex groups bound' => [
                '"+1 (555) 123-4567" match { case p matches /\+(\d+)\s\((\d+)\)\s(\d+-\d+)/ -> {country: p[1], area: p[2], number: p[3]} }',
                ['country' => '1', 'area' => '555', 'number' => '123-4567'],
            ],
            'regex must match the whole string' => ['"xA-12" match { case matches /[A-Z]-\d+/ -> "code" else -> "other" }', 'other'],
            'regex alternation stays anchored' => ['"ab" match { case matches /a|b/ -> "hit" else -> "miss" }', 'miss'],
            'regex never matches a non-string' => ['12 match { case matches /\d+/ -> "digits" else -> "number" }', 'number'],
            // flow of the match itself
            'first match wins' => ["'a' match { case 'a' -> 1 case 'a' -> 2 }", 1],
            'else wins where it stands' => ["'a' match { else -> 'default' case 'a' -> 'never' }", 'default'],
            'no match and no else is null' => ["'z' match { case 'a' -> 1 }", null],
            'commas between cases' => ["'b' match { case 'a' -> 1, case 'b' -> 2, else -> 3 }", 2],
            'match result feeds an expression' => ["('b' match { case 'b' -> 'B' }) ++ '!'", 'B!'],
            'match on a selector' => ["payload.type match { case 'x' -> payload.v }", 7, ['payload' => ['type' => 'x', 'v' => 7]]],
            'nested match' => ["'a' match { case 'a' -> (1 match { case 1 -> 'a1' }) }", 'a1'],
            'match inside map' => ["[1, 2, 3] map (\$ match { case 2 -> 'two' else -> \$ })", [1, 'two', 3]],
            'match in a function' => ["fun kind(v) = v match { case is String -> 's' else -> 'o' }\n---\n[kind('a'), kind(1)]", ['s', 'o']],
            'binding shadows only inside its case' => ["'in' match { case n if n == 'in' -> n } ++ ' / ' ++ n", 'in / out', ['n' => 'out']],
        ];
    }

    /**
     * @dataProvider operators
     *
     * @param array<string, mixed> $bindings
     */
    public function testRegexAndTypeOperators(string $script, mixed $expected, array $bindings = []): void
    {
        self::assertSame($expected, (new DwlTransformer())->transform($script, $bindings));
    }

    public static function operators(): array
    {
        return [
            'match with a regex literal' => ["'abc' match /(b)(c)/", ['bc', 'b', 'c']],
            'matches is a boolean' => ["'abc' matches /a.c/", true],
            'matches needs the whole string' => ["'xabc' matches /a.c/", false],
            'matches keeps an alternation anchored' => ["'ab' matches /a|b/", false],
            'matches in a condition' => ["if ('A-1' matches /[A-Z]-\\d/) 'ok' else 'ko'", 'ok'],
            'is String' => ["'a' is String", true],
            'is Number false' => ["'a' is Number", false],
            'is Null' => ['null is Null', true],
            'is in a filter' => ["[1, 'a', 2] filter (\$ is Number)", [1, 2]],
            // a slash after any OTHER word is still a division
            'division after an identifier' => ['total / 2', 5, ['total' => 10]],
            'division after a field named matches' => ['payload.matches / 2', 4, ['payload' => ['matches' => 8]]],
            'division after a word ending in match' => ['rematch / 2', 3, ['rematch' => 6]],
        ];
    }

    /**
     * Behaviour that existed before the fix and must not change.
     *
     * @dataProvider unchanged
     */
    public function testBehaviourKeptFromBeforeTheFix(string $script, mixed $expected): void
    {
        self::assertSame($expected, (new DwlTransformer())->transform($script, []));
    }

    public static function unchanged(): array
    {
        return [
            'standalone match compares against null' => ["match { case null -> 'nil' }", 'nil'],
            'standalone match without case keyword' => ["match { 1 -> 'one', else -> 'other' }", 'other'],
            'infix match with an object operand' => ['{a: 1} match {a: 2}', ['a' => 2]],
            'infix match with an empty object' => ['{a: 1} match {}', []],
            'infix match with a parenthesized regex' => ["'abc' match (/(b)(c)/)", ['bc', 'b', 'c']],
            'regex after an operator' => ["replace('abc', /b/, 'x')", 'axc'],
        ];
    }

    /**
     * @dataProvider malformed
     */
    public function testMalformedCasesFailToParse(string $script, string $message): void
    {
        $this->expectException(ParserException::class);
        $this->expectExceptionMessage($message);

        (new DwlTransformer())->transform($script, []);
    }

    public static function malformed(): array
    {
        return [
            'missing arrow' => ["'a' match { case 'a' 1 }", "Expected ARROW but got NUMBER '1'"],
            'missing else arrow' => ["'a' match { case 'a' -> 1 else 2 }", "Expected ARROW but got NUMBER '2'"],
            'unclosed block' => ["'a' match { case 'a' -> 1", "Expected RIGHT_BRACE but got EOF"],
            'type pattern without a type' => ["'a' match { case is -> 1 }", "Expected IDENTIFIER but got ARROW"],
        ];
    }
}
