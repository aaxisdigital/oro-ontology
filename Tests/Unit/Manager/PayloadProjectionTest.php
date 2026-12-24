<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\PayloadProjection;
use PHPUnit\Framework\TestCase;

class PayloadProjectionTest extends TestCase
{
    private const array ORDER = [
        'id' => 'SO-1',
        'total' => 12.5,
        'paid' => false,
        'address' => ['city' => 'Recife', 'zip' => '50000'],
        'lines' => [['sku' => 'A', 'qty' => 2], ['sku' => 'B', 'qty' => 1], 'loose'],
        'note' => null,
        'tags' => [],
    ];

    public function testTheTreeKeepsAWholeAncestorWhicheverComesFirst(): void
    {
        self::assertSame(['id' => true, 'address' => ['city' => true]], PayloadProjection::tree(['id', 'address.city']));
        self::assertSame(['address' => true], PayloadProjection::tree(['address', 'address.city']));
        self::assertSame(['address' => true], PayloadProjection::tree(['address.city', 'address']));
        self::assertSame(['a' => ['b' => ['c' => true, 'd' => true]]], PayloadProjection::tree(['a.b.c', 'a.b.d']));
    }

    public function testAProjectionKeepsTheChosenAttributesInTheirShapeAndOrder(): void
    {
        $tree = PayloadProjection::tree(['total', 'id', 'address.city', 'lines.sku', 'missing', 'note']);

        self::assertSame([
            'total' => 12.5,
            'id' => 'SO-1',
            'address' => ['city' => 'Recife'],
            // Through a list into each element; a scalar where an object was expected stays.
            'lines' => [['sku' => 'A'], ['sku' => 'B'], 'loose'],
            'note' => null,
        ], PayloadProjection::project(self::ORDER, $tree));
    }

    public function testAPathIntoAScalarKeepsTheScalar(): void
    {
        self::assertSame(['id' => 'SO-1'], PayloadProjection::project(self::ORDER, PayloadProjection::tree(['id.deeper'])));
    }

    /**
     * @dataProvider cells
     */
    public function testACellIsTheValueOrItsJsonText(string $path, string|int|float|bool|null $expected): void
    {
        self::assertSame($expected, PayloadProjection::cell(self::ORDER, $path));
    }

    /**
     * @return iterable<string, array{string, string|int|float|bool|null}>
     */
    public static function cells(): iterable
    {
        yield 'a string' => ['id', 'SO-1'];
        yield 'a number stays one' => ['total', 12.5];
        yield 'a boolean stays one' => ['paid', false];
        yield 'nested' => ['address.zip', '50000'];
        yield 'an object as JSON' => ['address', '{"city":"Recife","zip":"50000"}'];
        yield 'one value per list element' => ['lines.qty', '[2,1,null]'];
        yield 'missing' => ['nope', null];
        yield 'under a scalar' => ['id.x', null];
        yield 'null' => ['note', null];
        yield 'an empty list as JSON' => ['tags', '[]'];
    }

    public function testAnEmptyPayloadHasNoValues(): void
    {
        self::assertNull(PayloadProjection::cell([], 'id'));
        self::assertSame([], PayloadProjection::project([], PayloadProjection::tree(['id'])));
    }

    public function testJsonKeepsUnicodeSlashesAndFractions(): void
    {
        self::assertSame('{"name":"São Paulo/SP","price":1.0}', PayloadProjection::json(['name' => 'São Paulo/SP', 'price' => 1.0]));
    }
}
