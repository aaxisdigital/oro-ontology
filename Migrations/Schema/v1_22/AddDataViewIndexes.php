<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_22;

use Aaxis\Bundle\OntologyBundle\Migrations\Schema\DataTableIndexes;
use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * The Data View's paged listing indexes ({@see DataTableIndexes}): `(updated_at, id)` replaces the
 * plain `(updated_at)` index, plus `(entity_id, updated_at, id)` and `lower(unique_id)`.
 * Building them reads the whole table once (~0.3s for braskem7's 264k records) and blocks writes
 * to it meanwhile — run it with the consumers stopped, as every platform update.
 */
class AddDataViewIndexes implements Migration
{
    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        $table = $schema->getTable(DataTableIndexes::TABLE);
        if ($table->hasIndex(DataTableIndexes::LEGACY_UPDATED)) {
            $table->dropIndex(DataTableIndexes::LEGACY_UPDATED);
        }
        DataTableIndexes::add($table);
        $queries->addPostQuery(DataTableIndexes::UNIQUE_ID_LOWER_SQL);
    }
}
