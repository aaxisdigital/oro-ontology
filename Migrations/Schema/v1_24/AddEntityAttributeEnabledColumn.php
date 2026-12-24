<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_24;

use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * Adds aaxis_ontology_entity_attribute.enabled: an INTERNAL-system entity's attribute can be
 * switched off — kept in its list but left out of every read (a relation that now reads as
 * whole related records can be too big to carry). Every existing attribute stays enabled.
 */
class AddEntityAttributeEnabledColumn implements Migration
{
    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        $table = $schema->getTable('aaxis_ontology_entity_attribute');
        if (!$table->hasColumn('enabled')) {
            $table->addColumn('enabled', 'boolean', ['default' => true]);
        }
    }
}
