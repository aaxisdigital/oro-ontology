<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologySystem;
use Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore;
use Aaxis\Bundle\OntologyBundle\Manager\EntityStorage;
use PHPUnit\Framework\TestCase;

class EntityStorageTest extends TestCase
{
    /**
     * @dataProvider cases
     */
    public function testTheStorageModeDecidesForExternalEntities(string $mode, bool $toggle, bool $configured, bool $expected): void
    {
        $store = $this->createMock(BucketEntityDataStore::class);
        // isEnabled = toggle AND a connection, as in OntologyBucketClient.
        $store->method('isEnabled')->willReturn($toggle && $configured);
        $store->method('isConfigured')->willReturn($configured);
        $entity = (new OntologyEntity())->setSystem((new OntologySystem())->setExternal(true))->setStorageMode($mode);

        self::assertSame($expected, EntityStorage::bucketBacked($entity, $store));
    }

    /**
     * @return iterable<string, array{string, bool, bool, bool}>
     */
    public static function cases(): iterable
    {
        yield 'default follows the toggle (on)' => ['default', true, true, true];
        yield 'default follows the toggle (off)' => ['default', false, true, false];
        yield 'default needs a connection' => ['default', true, false, false];
        yield 'always DB, toggle on' => ['db', true, true, false];
        yield 'always DB, toggle off' => ['db', false, true, false];
        yield 'always bucket, toggle on' => ['bucket', true, true, true];
        yield 'always bucket, toggle off' => ['bucket', false, true, true];
        yield 'always bucket without a connection stays in the DB' => ['bucket', false, false, false];
    }

    public function testInternalAndSystemLessEntitiesNeverUseTheBucket(): void
    {
        $store = $this->createMock(BucketEntityDataStore::class);
        $store->method('isEnabled')->willReturn(true);
        $store->method('isConfigured')->willReturn(true);

        $internal = (new OntologyEntity())->setSystem((new OntologySystem())->setExternal(false))->setStorageMode(OntologyEntity::STORAGE_BUCKET);
        self::assertFalse(EntityStorage::bucketBacked($internal, $store));
        self::assertFalse(EntityStorage::bucketBacked(new OntologyEntity(), $store));
    }

    public function testAnUnknownModeIsRefused(): void
    {
        $this->expectException(\InvalidArgumentException::class);

        (new OntologyEntity())->setStorageMode('cloud');
    }
}
