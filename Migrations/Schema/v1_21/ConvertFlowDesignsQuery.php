<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_21;

use Aaxis\Bundle\OntologyBundle\Manager\FlowDesign;
use Oro\Bundle\MigrationBundle\Migration\ParametrizedMigrationQuery;
use Psr\Log\LoggerInterface;

/**
 * Rewrites each row's `design` in the current shape ({@see FlowDesign::upgrade()}, which also
 * rebuilds a missing design from the row's `steps`). Rows already current are left alone. A row
 * whose design is UNREADABLE (the editor already opens it as "corrupted") keeps it as it is, and
 * a warning names it: its `steps` copy goes with the column.
 */
class ConvertFlowDesignsQuery extends ParametrizedMigrationQuery
{
    /**
     * @param list<string> $tables tables holding `id`, `steps` and `design`
     */
    public function __construct(private readonly array $tables)
    {
    }

    #[\Override]
    public function getDescription(): string
    {
        return 'Move flow step positions into design.layout (design v3) in ' . implode(', ', $this->tables);
    }

    #[\Override]
    public function execute(LoggerInterface $logger): void
    {
        foreach ($this->tables as $table) {
            foreach ($this->connection->fetchAllAssociative(sprintf('SELECT id, steps, design FROM %s', $table)) as $row) {
                $raw = $row['design'] === null ? null : json_decode((string) $row['design'], true);
                $steps = $row['steps'] === null ? null : json_decode((string) $row['steps'], true);
                $design = FlowDesign::upgrade($raw, $steps);
                if (!\is_array($design) || ($design['version'] ?? null) !== FlowDesign::VERSION) {
                    if (\is_array($steps) && $steps !== []) {
                        $logger->warning(sprintf(
                            '%s #%d: the design is unreadable and stays as it is; its steps copy (%s) is dropped with the column.',
                            $table,
                            (int) $row['id'],
                            json_encode($steps)
                        ));
                    }
                    continue;
                }
                if ($design === $raw) {
                    continue;
                }
                $this->connection->executeStatement(
                    sprintf('UPDATE %s SET design = :design WHERE id = :id', $table),
                    ['design' => json_encode($design), 'id' => $row['id']]
                );
                $logger->info(sprintf('%s #%d: design upgraded to v%d.', $table, (int) $row['id'], FlowDesign::VERSION));
            }
        }
    }
}
