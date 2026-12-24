<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_25;

use Aaxis\Bundle\OntologyBundle\Migrations\Schema\FlowDebugArmTable;
use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\Migration;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;

/**
 * Adds aaxis_ontology_flow_debug_arm: a Debug Breakpoint on a flow's TRIGGER hands the flow's
 * next real run to the flow editor that set it ({@see FlowDebugArmTable}).
 */
class AddFlowDebugArmTable implements Migration
{
    #[\Override]
    public function up(Schema $schema, QueryBag $queries): void
    {
        if (!$schema->hasTable(FlowDebugArmTable::NAME)) {
            FlowDebugArmTable::create($schema);
        }
    }
}
