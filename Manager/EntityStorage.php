<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;

/**
 * The ONE answer to "do this entity's records live on the bucket?" — every reader, writer, eraser
 * and listing asks here, so they cannot disagree.
 *
 * Only EXTERNAL-system entities ever do (internal ones are Oro tables). Then the entity's storage
 * mode decides: "Use Default" follows the project's "Use Bucket for Entity Data" toggle (with a
 * usable connection), "Always DB" never, and "Always Bucket" whenever a bucket connection is
 * configured — the toggle is not needed, that is the point of choosing it; without a connection
 * there is no bucket to use and the records stay in the database.
 *
 * Static on purpose: tests mock BucketEntityDataStore, and a mocked instance method would answer
 * false for everything.
 */
final class EntityStorage
{
    public static function bucketBacked(OntologyEntity $entity, BucketEntityDataStore $store): bool
    {
        if (!($entity->getSystem()?->isExternal() ?? false)) {
            return false;
        }

        return match ($entity->getStorageMode()) {
            OntologyEntity::STORAGE_DB => false,
            OntologyEntity::STORAGE_BUCKET => $store->isConfigured(),
            default => $store->isEnabled(),
        };
    }
}
