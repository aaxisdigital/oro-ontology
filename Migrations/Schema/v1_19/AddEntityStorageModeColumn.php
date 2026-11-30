<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_19;

use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * Adds aaxis_ontology_entity.storage_mode (default | db | bucket), the dropdown that replaced the
 * "Force DB storage" switch, and carries the switch over: force_db_storage = true becomes `db`.
 * v1_20 then drops force_db_storage.
 */
class AddEntityStorageModeColumn implements Migration
{
    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        $table = $schema->getTable('aaxis_ontology_entity');
        if (!$table->hasColumn('storage_mode')) {
            $table->addColumn('storage_mode', 'string', ['length' => 16, 'default' => 'default']);
        }
        if ($table->hasColumn('force_db_storage')) {
            $queries->addPostQuery(
                "UPDATE aaxis_ontology_entity SET storage_mode = 'db' WHERE force_db_storage = TRUE"
            );
        }
    }
}
