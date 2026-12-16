<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema;

use Doctrine\DBAL\Schema\Table;

/**
 * The indexes of aaxis_ontology_data that serve the Data View's paged listing
 * ({@see \Aaxis\Bundle\OntologyBundle\Manager\DataViewLister}) — shared by the installer and v1_22
 * so the two cannot drift.
 *
 * - `(updated_at, id)`: the default order, newest first with ties by id. Batch writes stamp
 *   thousands of records with the same second (`updated_at` is timestamp(0)), so the plain
 *   `(updated_at)` index it replaces left PostgreSQL sorting each such group by id — 53ms for one
 *   page of a 96k-record entity on braskem7, 0.05ms with this index.
 * - `(entity_id, updated_at, id)`: the same order inside one entity (the Entities page's "View
 *   data" link filters on it).
 * - `lower(unique_id)`: the Unique Id "equals" filter and the Unique Id sort, which both ignore
 *   case (97ms → 0.7ms for an exact Unique Id on braskem7). An EXPRESSION index, which Doctrine's
 *   schema API cannot describe — hence raw SQL, and no mapping on the entity.
 */
final class DataTableIndexes
{
    public const string TABLE = 'aaxis_ontology_data';
    /** The plain index v1_22 replaced with {@see UPDATED}. */
    public const string LEGACY_UPDATED = 'aaxis_ontology_data_updated_at_idx';
    public const string UPDATED = 'aaxis_ontology_data_updated_idx';
    public const string ENTITY_UPDATED = 'aaxis_ontology_data_entity_updated_idx';
    public const string UNIQUE_ID_LOWER = 'aaxis_ontology_data_uid_lower_idx';

    public const string UNIQUE_ID_LOWER_SQL = 'CREATE INDEX IF NOT EXISTS ' . self::UNIQUE_ID_LOWER
        . ' ON ' . self::TABLE . ' (lower(unique_id))';

    /** Adds the two column indexes the table does not have yet. */
    public static function add(Table $table): void
    {
        if (!$table->hasIndex(self::UPDATED)) {
            $table->addIndex(['updated_at', 'id'], self::UPDATED);
        }
        if (!$table->hasIndex(self::ENTITY_UPDATED)) {
            $table->addIndex(['entity_id', 'updated_at', 'id'], self::ENTITY_UPDATED);
        }
    }
}
