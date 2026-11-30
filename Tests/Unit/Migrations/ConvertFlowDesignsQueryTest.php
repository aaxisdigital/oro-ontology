<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Migrations;

use Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_21\ConvertFlowDesignsQuery;
use Aaxis\Bundle\OntologyBundle\Migrations\Schema\v1_21\MergeFlowStepsIntoDesign;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Schema\Schema;
use Oro\Bundle\MigrationBundle\Migration\QueryBag;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

class ConvertFlowDesignsQueryTest extends TestCase
{
    public function testEveryRowIsBroughtToTheCurrentShapeAndCurrentRowsAreLeftAlone(): void
    {
        $current = '{"version":3,"steps":[],"links":[],"start":null,"layout":[]}';
        $connection = $this->createMock(Connection::class);
        $connection->method('fetchAllAssociative')->willReturnCallback(static fn (string $sql): array => match (true) {
            str_contains($sql, 'FROM aaxis_ontology_flow_history') => [
                ['id' => 9, 'steps' => null, 'design' => '{"version":2,"steps":[{"id":"a","type":"cron","name":"N","x":5,"y":6}],"links":[]}'],
            ],
            default => [
                ['id' => 1, 'steps' => '[{"type":"cron","name":"Old","x":1,"y":2}]', 'design' => null],
                ['id' => 2, 'steps' => null, 'design' => $current],
                ['id' => 3, 'steps' => null, 'design' => null],
                ['id' => 4, 'steps' => '[{"type":"cron","name":"Kept"}]', 'design' => '{"version":1}'],
            ],
        });
        $updates = [];
        $connection->method('executeStatement')->willReturnCallback(static function (string $sql, array $params) use (&$updates): int {
            $updates[] = [$sql, $params['id'], json_decode($params['design'], true)];

            return 1;
        });
        $query = new ConvertFlowDesignsQuery(['aaxis_ontology_flow', 'aaxis_ontology_flow_history']);
        $query->setConnection($connection);
        $logger = $this->createMock(LoggerInterface::class);
        // An unreadable design is left alone, and the operator is told what goes with the column.
        $logger->expects(self::once())->method('warning')->with(self::stringContains('aaxis_ontology_flow #4: the design is unreadable'));

        $query->execute($logger);

        self::assertSame([
            ['UPDATE aaxis_ontology_flow SET design = :design WHERE id = :id', 1, [
                'version' => 3, 'steps' => [['id' => 'step-1', 'type' => 'cron', 'name' => 'Old']], 'links' => [], 'start' => null,
                'layout' => ['step-1' => ['x' => 1, 'y' => 2]],
            ]],
            ['UPDATE aaxis_ontology_flow_history SET design = :design WHERE id = :id', 9, [
                'version' => 3, 'steps' => [['id' => 'a', 'type' => 'cron', 'name' => 'N']], 'links' => [], 'start' => null,
                'layout' => ['a' => ['x' => 5, 'y' => 6]],
            ]],
        ], $updates);
    }

    public function testTheMigrationConvertsBeforeDroppingTheStepsColumns(): void
    {
        $schema = new Schema();
        foreach (['aaxis_ontology_flow', 'aaxis_ontology_flow_history'] as $name) {
            $table = $schema->createTable($name);
            $table->addColumn('id', 'integer');
            $table->addColumn('steps', 'json', ['notnull' => false]);
            $table->addColumn('design', 'json', ['notnull' => false]);
        }
        $queries = new QueryBag();

        (new MergeFlowStepsIntoDesign())->up($schema, $queries);

        self::assertCount(1, $queries->getPreQueries());
        self::assertInstanceOf(ConvertFlowDesignsQuery::class, $queries->getPreQueries()[0]);
        self::assertFalse($schema->getTable('aaxis_ontology_flow')->hasColumn('steps'));
        self::assertFalse($schema->getTable('aaxis_ontology_flow_history')->hasColumn('steps'));

        // Already migrated: nothing to do.
        $again = new QueryBag();
        (new MergeFlowStepsIntoDesign())->up($schema, $again);
        self::assertSame([], $again->getPreQueries());
    }
}
