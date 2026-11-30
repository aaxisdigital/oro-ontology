<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_21;

use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * A flow is ONE document from now on: every flow's and every archived revision's `design` is
 * brought to v3 — step definitions without coordinates, plus a `layout` keyed by step id
 * ({@see \Aaxis\Bundle\OntologyBundle\Manager\FlowDesign}) — and the `steps` column that held a
 * second copy of the definitions is dropped from both tables. The conversion is a PRE query, so it
 * still reads `steps` (flows saved before designs existed are rebuilt from it) before the schema
 * change drops the column.
 */
class MergeFlowStepsIntoDesign implements Migration
{
    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        $tables = array_values(array_filter(
            ['aaxis_ontology_flow', 'aaxis_ontology_flow_history'],
            static fn (string $name): bool => $schema->hasTable($name) && $schema->getTable($name)->hasColumn('steps')
        ));
        if ($tables === []) {
            return;
        }
        $queries->addPreQuery(new ConvertFlowDesignsQuery($tables));
        foreach ($tables as $name) {
            $schema->getTable($name)->dropColumn('steps');
        }
    }
}
