<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema;

use Doctrine\DBAL\Schema\Schema;

/**
 * aaxis_ontology_flow_debug_arm — the TRIGGER BREAKPOINTS that are live: one row per flow whose
 * trigger carries a Debug Breakpoint in an open flow editor ({@see \Aaxis\Bundle\OntologyBundle\Manager\FlowDebugTrap}).
 * The editor keeps `heartbeat_at` fresh while it is open; the next REAL run of the flow claims
 * the row (DELETE … RETURNING — exactly one run wins) and is handed to that editor's debugger.
 *
 * Shared by the installer and the v1_25 migration so the two cannot drift.
 */
final class FlowDebugArmTable
{
    public const string NAME = 'aaxis_ontology_flow_debug_arm';

    public static function create(Schema $schema): void
    {
        $table = $schema->createTable(self::NAME);
        $table->addColumn('flow_id', 'integer');
        // Which editor armed it: the token its heartbeats carry and its captured run is stored under.
        $table->addColumn('token', 'string', ['length' => 36]);
        $table->addColumn('user_id', 'integer', ['notnull' => false]);
        $table->addColumn('armed_at', 'datetime');
        $table->addColumn('heartbeat_at', 'datetime');
        $table->setPrimaryKey(['flow_id']);
        $table->addForeignKeyConstraint('aaxis_ontology_flow', ['flow_id'], ['id'], ['onDelete' => 'CASCADE']);
    }
}
