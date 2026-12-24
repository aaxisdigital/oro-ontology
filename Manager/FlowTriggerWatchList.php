<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyFlow;
use Doctrine\DBAL\Connection;
use Doctrine\Persistence\ManagerRegistry;

/**
 * Which ENABLED flows an event trigger (Entity Change, Message Queue) has to serve: their ids and their
 * trigger's config.
 *
 * Asked on EVERY Doctrine flush and every consumed MQ message, so the answer is cached in the
 * PROCESS ({@see TTL_SECONDS} — a php-fpm worker or a consumer keeps it across requests and
 * messages): a flow switched on, off or edited is picked up within that time. Plain DBAL — the
 * Entity Change listener asks from inside a flush, where loading entities into the ORM would be
 * out of place. A trigger whose config cannot fire yet (no topic, no entity) is left out.
 *
 * For Entity Change the entity is also resolved: an ENABLED entity of an ENABLED INTERNAL system
 * (its name is the Oro entity class) — `entityId` and `className` are added to the config.
 */
class FlowTriggerWatchList
{
    public const int TTL_SECONDS = 10;

    /** @var array<string, array{at: float, flows: list<array{flowId: int, config: array<string, mixed>}>}> */
    private static array $cache = [];

    public function __construct(private readonly ManagerRegistry $doctrine)
    {
    }

    /**
     * @return list<array{flowId: int, config: array<string, mixed>}>
     */
    public function watching(string $triggerType): array
    {
        $now = microtime(true);
        $cached = self::$cache[$triggerType] ?? null;
        if ($cached !== null && $now - $cached['at'] < self::TTL_SECONDS) {
            return $cached['flows'];
        }
        try {
            $flows = $this->load($triggerType);
        } catch (\Throwable) {
            // No table yet (a fresh install mid-migration) or no database: nothing is watched.
            $flows = [];
        }
        self::$cache[$triggerType] = ['at' => $now, 'flows' => $flows];

        return $flows;
    }

    /** Forgets the cached answers (tests; a probe that must see a flow saved a moment ago). */
    public static function reset(): void
    {
        self::$cache = [];
    }

    /**
     * @return list<array{flowId: int, config: array<string, mixed>}>
     */
    private function load(string $triggerType): array
    {
        $connection = $this->connection();
        $rows = $connection->fetchAllAssociative(
            'SELECT id, design FROM aaxis_ontology_flow WHERE type = :type AND enabled = true AND trigger_type = :trigger ORDER BY id',
            ['type' => OntologyFlow::TYPE_FLOW, 'trigger' => $triggerType]
        );
        $flows = [];
        foreach ($rows as $row) {
            $config = self::triggerConfig($row['design'] ?? null, $triggerType);
            if ($config === null) {
                continue;
            }
            if ($triggerType === 'entity_change') {
                $config = $this->withEntity($connection, $config);
            } elseif (trim((string) ($config['topic'] ?? '')) === '') {
                $config = null;
            }
            if ($config !== null) {
                $flows[] = ['flowId' => (int) $row['id'], 'config' => $config];
            }
        }

        return $flows;
    }

    /**
     * The config of the design's first step of `$triggerType` ([] when it has none), or null when
     * the design has no such step.
     *
     * @return array<string, mixed>|null
     */
    private static function triggerConfig(mixed $design, string $triggerType): ?array
    {
        if (\is_string($design)) {
            $design = json_decode($design, true);
        }
        foreach (\is_array($design) && \is_array($design['steps'] ?? null) ? $design['steps'] : [] as $step) {
            if (\is_array($step) && ($step['type'] ?? null) === $triggerType) {
                return \is_array($step['config'] ?? null) ? $step['config'] : [];
            }
        }

        return null;
    }

    /**
     * Resolves an Entity Change trigger's system + entity names to the ontology entity: null when
     * they name nothing, an external system, or a disabled system/entity.
     *
     * @param array<string, mixed> $config
     *
     * @return array<string, mixed>|null
     */
    private function withEntity(Connection $connection, array $config): ?array
    {
        $system = trim((string) ($config['system'] ?? ''));
        $entity = trim((string) ($config['entity'] ?? ''));
        if ($system === '' || $entity === '') {
            return null;
        }
        $row = $connection->fetchAssociative(
            'SELECT e.id, e.name FROM aaxis_ontology_entity e JOIN aaxis_ontology_system s ON s.id = e.system_id'
            . ' WHERE s.name = :system AND e.name = :entity AND s.external = false AND s.enabled = true AND e.enabled = true',
            ['system' => $system, 'entity' => $entity]
        );
        if ($row === false) {
            return null;
        }

        return $config + ['entityId' => (int) $row['id'], 'className' => (string) $row['name']];
    }

    private function connection(): Connection
    {
        $connection = $this->doctrine->getConnection();
        \assert($connection instanceof Connection);

        return $connection;
    }
}
