<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_20;

use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * Drops aaxis_ontology_entity.force_db_storage, carried over into storage_mode by v1_19.
 */
class DropEntityForceDbStorageColumn implements Migration
{
    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        $table = $schema->getTable('aaxis_ontology_entity');
        if ($table->hasColumn('force_db_storage')) {
            $table->dropColumn('force_db_storage');
        }
    }
}
