<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_23;

use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * Adds aaxis_ontology_entity.hidden_attributes: the Oro fields a user removed from an
 * INTERNAL-system entity's attribute list (which now mirrors the Oro entity), so the form's
 * Refresh does not add them back. Every existing entity starts with none.
 */
class AddEntityHiddenAttributesColumn implements Migration
{
    public const string DEFINITION = "JSONB DEFAULT '[]' NOT NULL";

    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        $table = $schema->getTable('aaxis_ontology_entity');
        if (!$table->hasColumn('hidden_attributes')) {
            $table->addColumn('hidden_attributes', 'json', ['columnDefinition' => self::DEFINITION]);
        }
    }
}
