<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\EventListener;

use Aaxis\Bundle\OntologyBundle\Async\Topic\OntologyFlowTriggerTopic;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Aaxis\Bundle\OntologyBundle\Manager\FlowStepConfigRules;
use Aaxis\Bundle\OntologyBundle\Manager\FlowTriggerWatchList;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityReader;
use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\Event\OnFlushEventArgs;
use Doctrine\ORM\Event\PostFlushEventArgs;
use Doctrine\ORM\PersistentCollection;
use Doctrine\Persistence\ManagerRegistry;
use Oro\Component\MessageQueue\Client\MessageProducerInterface;
use Psr\Log\LoggerInterface;

/**
 * The ENTITY CHANGE trigger: when a record of an entity an enabled flow listens to is created,
 * updated or deleted, that flow is queued to run ({@see OntologyFlowTriggerTopic}) with the change
 * in its variable (default `payload`):
 *
 *   {operation: "create" | "update" | "delete", before: {…} | null, after: {…} | null, changed: [names]}
 *
 * `before` / `after` are the record as the ontology entity reads it ({@see OroEntityReader}: its
 * attributes switched on, relations as related records) — `before` read in onFlush, while the
 * database still holds it, `after` in postFlush. `changed` lists the attributes whose value
 * differs; an update that changes none of them (only switched-off attributes, or nothing the
 * entity reads) triggers nothing. A change of a to-many relation counts as an update of its owner.
 *
 * Only flows whose trigger names an enabled entity of an enabled INTERNAL system are served
 * ({@see FlowTriggerWatchList}, cached per process for a few seconds), and a flow already in the
 * chain of what made the change is not started again ({@see FlowRunChain}). Nothing here may break
 * the flush that triggered it: every failure is logged and swallowed.
 */
class EntityChangeTriggerListener
{
    /**
     * The changes of the flush in progress, by object and ontology entity ("<object id>:<entity
     * id>" — two ontology entities over the same class read the record each their own way).
     *
     * @var array<string, array{operation: string, object: object, class: string, id: string|null, entityId: int, watchers: list<array<string, mixed>>, before: array<string, mixed>|null}>
     */
    private array $pending = [];

    /** @var array<int, OntologyEntity|null> */
    private array $entities = [];

    public function __construct(
        private readonly FlowTriggerWatchList $watchList,
        private readonly OroEntityReader $reader,
        private readonly MessageProducerInterface $producer,
        private readonly FlowRunChain $chain,
        private readonly ManagerRegistry $doctrine,
        private readonly LoggerInterface $logger,
    ) {
    }

    public function onFlush(OnFlushEventArgs $args): void
    {
        $this->pending = [];
        try {
            $watchers = $this->watchList->watching('entity_change');
            if ($watchers === []) {
                return;
            }
            $em = $args->getObjectManager();
            $uow = $em->getUnitOfWork();
            foreach ($uow->getScheduledEntityInsertions() as $object) {
                $this->capture($em, $object, 'create', $watchers);
            }
            foreach ($uow->getScheduledEntityUpdates() as $object) {
                $this->capture($em, $object, 'update', $watchers);
            }
            foreach ($uow->getScheduledEntityDeletions() as $object) {
                $this->capture($em, $object, 'delete', $watchers);
            }
            foreach ([...$uow->getScheduledCollectionUpdates(), ...$uow->getScheduledCollectionDeletions()] as $collection) {
                $owner = $collection instanceof PersistentCollection ? $collection->getOwner() : null;
                if ($owner !== null) {
                    $this->capture($em, $owner, 'update', $watchers);
                }
            }
            $this->readBefore();
        } catch (\Throwable $e) {
            $this->pending = [];
            $this->logger->error('Aaxis Ontology: the Entity Change trigger could not read the changes: ' . $e->getMessage(), ['exception' => $e]);
        }
    }

    public function postFlush(PostFlushEventArgs $args): void
    {
        $pending = $this->pending;
        $this->pending = [];
        if ($pending === []) {
            return;
        }
        try {
            $em = $args->getObjectManager();
            foreach ($pending as $key => $change) {
                if ($change['operation'] === 'create') {
                    $pending[$key]['id'] = self::identifier($em, $change['object']);
                }
            }
            $after = $this->readAfter($pending);
            $chain = $this->chain->current();
            foreach ($pending as $change) {
                $record = $change['operation'] === 'delete' ? null : ($after[$change['entityId']][(string) $change['id']] ?? null);
                $payload = self::changePayload($change['operation'], $change['before'], $record);
                if ($payload !== null) {
                    $this->dispatch($change, $payload, $chain);
                }
            }
        } catch (\Throwable $e) {
            $this->logger->error('Aaxis Ontology: the Entity Change trigger could not queue its flows: ' . $e->getMessage(), ['exception' => $e]);
        }
    }

    public function onClear(): void
    {
        $this->pending = [];
        $this->entities = [];
    }

    /**
     * The change payload, or null when there is nothing to report (a record the entity cannot
     * read, an update that changed none of its attributes).
     *
     * @param array<string, mixed>|null $before
     * @param array<string, mixed>|null $after
     *
     * @return array{operation: string, before: array<string, mixed>|null, after: array<string, mixed>|null, changed: list<string>}|null
     */
    public static function changePayload(string $operation, ?array $before, ?array $after): ?array
    {
        $changed = match ($operation) {
            'create' => $after === null ? null : array_keys($after),
            'delete' => $before === null ? null : array_keys($before),
            default => $before === null || $after === null ? null : self::changedKeys($before, $after),
        };
        if ($changed === null || ($operation === 'update' && $changed === [])) {
            return null;
        }

        return ['operation' => $operation, 'before' => $before, 'after' => $after, 'changed' => array_values(array_map('strval', $changed))];
    }

    /**
     * @param array<string, mixed> $before
     * @param array<string, mixed> $after
     *
     * @return list<string>
     */
    private static function changedKeys(array $before, array $after): array
    {
        $changed = [];
        foreach (array_unique([...array_keys($before), ...array_keys($after)]) as $key) {
            if (json_encode($before[$key] ?? null) !== json_encode($after[$key] ?? null)) {
                $changed[] = (string) $key;
            }
        }

        return $changed;
    }

    /**
     * @param list<array{flowId: int, config: array<string, mixed>}> $watchers
     */
    private function capture(EntityManagerInterface $em, object $object, string $operation, array $watchers): void
    {
        $class = $em->getClassMetadata($object::class)->getName();
        $byEntity = [];
        foreach ($watchers as $watcher) {
            if (is_a($class, (string) $watcher['config']['className'], true)
                && \in_array($operation, self::operations($watcher['config']), true)) {
                $byEntity[(int) $watcher['config']['entityId']][] = $watcher;
            }
        }
        foreach ($byEntity as $entityId => $listening) {
            $key = spl_object_id($object) . ':' . $entityId;
            if (isset($this->pending[$key])) {
                continue; // already captured (an update of its fields AND of a collection)
            }
            $this->pending[$key] = [
                'operation' => $operation,
                'object' => $object,
                'class' => $class,
                'id' => $operation === 'create' ? null : self::identifier($em, $object),
                'entityId' => $entityId,
                'watchers' => $listening,
                'before' => null,
            ];
        }
    }

    /**
     * @param array<string, mixed> $config
     *
     * @return list<string>
     */
    private static function operations(array $config): array
    {
        $operations = $config['operations'] ?? null;

        return \is_array($operations) && $operations !== [] ? array_values($operations) : FlowStepConfigRules::ENTITY_OPERATIONS;
    }

    private static function identifier(EntityManagerInterface $em, object $object): ?string
    {
        $ids = $em->getUnitOfWork()->getEntityIdentifier($object);

        return \count($ids) === 1 && is_scalar(reset($ids)) ? (string) reset($ids) : null;
    }

    /** Reads the updated / deleted records while the database still holds them. */
    private function readBefore(): void
    {
        $ids = [];
        foreach ($this->pending as $change) {
            if ($change['operation'] !== 'create' && $change['id'] !== null) {
                $ids[$change['entityId']][] = $change['id'];
            }
        }
        $records = $this->readRecords($ids);
        foreach ($this->pending as $key => $change) {
            if ($change['operation'] !== 'create') {
                $this->pending[$key]['before'] = $records[$change['entityId']][(string) $change['id']] ?? null;
            }
        }
    }

    /**
     * @param array<string, array<string, mixed>> $pending
     *
     * @return array<int, array<string, array<string, mixed>>> ontology entity id → identifier → record
     */
    private function readAfter(array $pending): array
    {
        $ids = [];
        foreach ($pending as $change) {
            if ($change['operation'] !== 'delete' && $change['id'] !== null) {
                $ids[$change['entityId']][] = $change['id'];
            }
        }

        return $this->readRecords($ids);
    }

    /**
     * @param array<int, list<string>> $idsByEntity
     *
     * @return array<int, array<string, array<string, mixed>>>
     */
    private function readRecords(array $idsByEntity): array
    {
        $records = [];
        foreach ($idsByEntity as $entityId => $ids) {
            $entity = $this->ontologyEntity((int) $entityId);
            if ($entity === null) {
                continue;
            }
            try {
                $records[$entityId] = $this->reader->readByIdentifiers($entity, $ids);
            } catch (\Throwable $e) {
                $this->logger->warning(sprintf('Aaxis Ontology: the Entity Change trigger cannot read "%s": %s', (string) $entity->getName(), $e->getMessage()));
            }
        }

        return $records;
    }

    private function ontologyEntity(int $id): ?OntologyEntity
    {
        if (!\array_key_exists($id, $this->entities)) {
            $entity = $this->doctrine->getRepository(OntologyEntity::class)->find($id);
            $this->entities[$id] = $entity instanceof OntologyEntity ? $entity : null;
        }

        return $this->entities[$id];
    }

    /**
     * @param array{operation: string, class: string, id: string|null, watchers: list<array<string, mixed>>} $change
     * @param array<string, mixed>                                                                           $payload
     * @param list<int>                                                                                      $chain
     */
    private function dispatch(array $change, array $payload, array $chain): void
    {
        foreach ($change['watchers'] as $watcher) {
            $flowId = (int) $watcher['flowId'];
            if (!FlowRunChain::allows($chain, $flowId)) {
                continue;
            }
            $this->producer->send(OntologyFlowTriggerTopic::NAME, [
                'flow_id' => $flowId,
                'trigger' => 'entity_change',
                'payload' => $payload,
                'chain' => $chain,
                'source' => ['class' => $change['class'], 'id' => $change['id'], 'operation' => $change['operation']],
            ]);
        }
    }
}
