<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Controller;

use Aaxis\Bundle\OntologyBundle\Entity\OntologyData;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyDataHistory;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyFlow;
use Aaxis\Bundle\OntologyBundle\Entity\OntologySystem;
use Aaxis\Bundle\OntologyBundle\Exception\OntologyApiException;
use Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore;
use Aaxis\Bundle\OntologyBundle\Manager\EntityStorage;
use Aaxis\Bundle\OntologyBundle\Manager\OntologyDataApiManager;
use Doctrine\Persistence\ManagerRegistry;
use Oro\Bundle\SecurityBundle\Attribute\Acl;
use Oro\Bundle\SecurityBundle\Attribute\AclAncestor;
use Oro\Bundle\SecurityBundle\Attribute\CsrfProtection;
use Symfony\Bridge\Twig\Attribute\Template;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

/**
 * Consolidated view of the Ontology "Data" records, rendered by the reusable TypeScript
 * DataGrid widget (data-view-component) via the JSON endpoints below.
 */
class OntologyDataController extends AbstractController
{
    private const string RECORD_NOT_FOUND = 'Record not found.';

    // expose: the Entities grid links here (?entity=…) via routing.generate() in TypeScript.
    #[Route(path: '/data-view', name: 'aaxis_ontology_data_view', options: ['expose' => true])]
    #[Template('@AaxisOntology/Data/index.html.twig')]
    #[Acl(id: 'aaxis_ontology_data_view', type: 'entity', class: OntologyData::class, permission: 'VIEW')]
    public function indexAction(): array
    {
        return [];
    }

    #[Route(path: '/data-view/api/list', name: 'aaxis_ontology_data_list', options: ['expose' => true], methods: ['GET'])]
    #[AclAncestor('aaxis_ontology_data_view')]
    public function listAction(): JsonResponse
    {
        $registry = $this->container->get(ManagerRegistry::class);

        $systems = $registry->getRepository(OntologySystem::class)->findBy([], ['name' => 'ASC']);
        $entities = $registry->getRepository(OntologyEntity::class)->findBy([], ['name' => 'ASC']);

        // A bucket-backed entity's records come from the bucket store ({@see EntityStorage}: the
        // project toggle, or the entity's own storage mode) — its aaxis_ontology_data rows are a
        // different, inactive backend then. With none, everything is in the table as always.
        $store = $this->container->get(BucketEntityDataStore::class);
        $inBucket = array_values(array_filter(
            $entities,
            static fn (OntologyEntity $entity): bool => EntityStorage::bucketBacked($entity, $store)
        ));
        if ($inBucket !== []) {
            $rows = $this->bucketBackedRows($registry, $store, $entities, $inBucket);
        } else {
            /** @var OntologyData[] $records */
            $records = $registry->getRepository(OntologyData::class)->findBy([], ['updatedAt' => 'DESC']);
            $rows = array_map($this->serialize(...), $records);
        }

        return new JsonResponse([
            'records' => $rows,
            'systems' => array_map(
                static fn (OntologySystem $s) => ['id' => $s->getId(), 'name' => $s->getName()],
                $systems
            ),
            'entities' => array_map(
                static fn (OntologyEntity $e) => [
                    'id' => $e->getId(),
                    'name' => $e->getName(),
                    'systemId' => $e->getSystem()?->getId(),
                    'uniqueAttribute' => $e->getUniqueAttribute(),
                ],
                $entities
            ),
        ]);
    }

    /**
     * The grid rows while some entities are bucket-backed: their live records from the bucket,
     * every other entity's from the table, newest first.
     *
     * @param array<int, OntologyEntity> $entities
     * @param list<OntologyEntity>       $inBucket the bucket-backed ones among them
     *
     * @return array<int, array<string, mixed>>
     */
    private function bucketBackedRows(ManagerRegistry $registry, BucketEntityDataStore $store, array $entities, array $inBucket): array
    {
        $rows = [];
        $inDb = array_values(array_filter($entities, static fn (OntologyEntity $entity): bool => !\in_array($entity, $inBucket, true)));
        if ($inDb !== []) {
            foreach ($registry->getRepository(OntologyData::class)->findBy(['entity' => $inDb]) as $dbRecord) {
                $rows[] = $this->serialize($dbRecord);
            }
        }
        foreach ($inBucket as $entity) {
            foreach ($store->listLatest($entity) as $envelope) {
                $rows[] = $this->serializeBucketRecord($entity, $envelope);
            }
        }
        usort($rows, static fn (array $a, array $b): int => strcmp((string) $b['updatedAt'], (string) $a['updatedAt']));

        return $rows;
    }

    #[Route(path: '/data-view/api/{id}/versions', name: 'aaxis_ontology_data_versions', requirements: ['id' => '\d+'], options: ['expose' => true], methods: ['GET'])]
    #[AclAncestor('aaxis_ontology_data_view')]
    public function versionsAction(int $id): JsonResponse
    {
        $registry = $this->container->get(ManagerRegistry::class);

        /** @var OntologyData|null $record */
        $record = $registry->getRepository(OntologyData::class)->find($id);
        if ($record === null) {
            return new JsonResponse(['success' => false, 'message' => self::RECORD_NOT_FOUND], 404);
        }

        /** @var OntologyDataHistory[] $history */
        $history = $registry->getRepository(OntologyDataHistory::class)->findBy(
            ['entity' => $record->getEntity(), 'uniqueId' => $record->getUniqueId()],
            ['version' => 'DESC']
        );

        // The current record holds the full, latest payload. Each history row holds the PREVIOUS
        // values of the keys that changed when moving from that version to the next one (a null
        // marks a key that did not exist yet). Reconstruct every past snapshot by walking the
        // history from the newest to the oldest and reverting those changes one step at a time.
        $versions = [[
            'version' => $record->getVersion(),
            'uuid' => $record->getUuid(),
            'updatedAt' => $record->getUpdatedAt()?->format(\DateTimeInterface::ATOM),
            'current' => true,
            'payload' => $record->getPayload() ?? [],
        ]];

        $running = $record->getPayload() ?? [];
        foreach ($history as $row) {
            $running = $this->applyReverseDiff($running, $row->getPayload() ?? []);
            $versions[] = [
                'version' => $row->getVersion(),
                'uuid' => $row->getUuid(),
                'updatedAt' => $row->getUpdatedAt()?->format(\DateTimeInterface::ATOM),
                'current' => false,
                'payload' => $running,
            ];
        }

        return new JsonResponse(['versions' => $versions]);
    }

    /**
     * Reverts a single upsert step: given a snapshot and the "previous values" diff that was
     * archived for it, returns the snapshot as it was before that step. A null in the diff means
     * the key/element was newly added at the later version, so it is removed when reverting.
     *
     * @param array<int|string, mixed> $snapshot
     * @param array<int|string, mixed> $diff
     *
     * @return array<int|string, mixed>
     */
    private function applyReverseDiff(array $snapshot, array $diff): array
    {
        foreach ($diff as $key => $value) {
            if ($value === null) {
                unset($snapshot[$key]);

                continue;
            }

            $snapshot[$key] = $this->reverseValue($snapshot[$key] ?? null, $value);
        }

        return $snapshot;
    }

    /**
     * Reverts a single value against its archived diff node: an array patch (an object whose keys
     * are index tags like "__0_") is applied element by element, an object diff recurses, and
     * anything else is the previous value stored verbatim (scalar, whole array, or a type change).
     */
    private function reverseValue(mixed $current, mixed $diff): mixed
    {
        if ($this->isArrayPatch($diff)) {
            $list = \is_array($current) ? $current : [];

            return $this->applyReverseArray($list, $diff);
        }

        if ($this->isObject($diff) && $this->isObject($current)) {
            return $this->applyReverseDiff($current, $diff);
        }

        return $diff;
    }

    /**
     * Reverts an array given a positional patch keyed by index tags ("__<index>_" => element diff).
     * Null entries are elements that were added later (dropped when reverting); the remaining
     * entries restore or revert the element at that index.
     *
     * @param array<int, mixed>        $list
     * @param array<string, mixed>     $patch
     *
     * @return array<int, mixed>
     */
    private function applyReverseArray(array $list, array $patch): array
    {
        $map = $list;
        $remove = [];
        foreach ($patch as $tag => $diff) {
            $idx = (int) substr((string) $tag, 2, -1);
            if ($diff === null) {
                $remove[$idx] = true;

                continue;
            }

            $map[$idx] = $this->reverseValue($map[$idx] ?? null, $diff);
        }

        foreach (array_keys($remove) as $idx) {
            unset($map[$idx]);
        }

        ksort($map, SORT_NUMERIC);

        return array_values($map);
    }

    /**
     * Whether the value is an array patch: a non-empty object whose every key is an index tag of
     * the form "__<digits>_".
     */
    private function isArrayPatch(mixed $value): bool
    {
        if (!\is_array($value) || $value === []) {
            return false;
        }

        foreach (array_keys($value) as $key) {
            if (!\is_string($key) || preg_match('/^__\d+_$/', $key) !== 1) {
                return false;
            }
        }

        return true;
    }

    /**
     * Whether the value is a JSON "object" (an associative array), as opposed to a JSON list or a
     * scalar.
     */
    private function isObject(mixed $value): bool
    {
        return \is_array($value) && ($value === [] ? false : !array_is_list($value));
    }

    /**
     * The bucket-store twin of versionsAction: bucket records have no numeric row id, so the
     * client addresses them by entity id + unique id. Snapshots come back FULL (each history
     * object stores the complete payload of its version — no diff reconstruction on this backend).
     */
    #[Route(path: '/data-view/api/versions-by-key', name: 'aaxis_ontology_data_versions_by_key', options: ['expose' => true], methods: ['GET'])]
    #[AclAncestor('aaxis_ontology_data_view')]
    public function versionsByKeyAction(Request $request): JsonResponse
    {
        $entityId = (int) $request->query->get('entityId', 0);
        $uniqueId = (string) $request->query->get('uniqueId', '');
        $entity = $entityId > 0
            ? $this->container->get(ManagerRegistry::class)->getRepository(OntologyEntity::class)->find($entityId)
            : null;
        if ($entity === null || $uniqueId === '') {
            return new JsonResponse(['success' => false, 'message' => self::RECORD_NOT_FOUND], 404);
        }

        $versions = $this->container->get(BucketEntityDataStore::class)
            ->versions($entity, $uniqueId);
        if ($versions === []) {
            return new JsonResponse(['success' => false, 'message' => self::RECORD_NOT_FOUND], 404);
        }

        return new JsonResponse(['versions' => $versions]);
    }

    /**
     * A bucket-store record serialized in the grid's row shape. `id` is a synthetic string (the
     * store has no numeric row ids) and `bucket: true` routes the row's Versions action to the
     * by-key endpoint above.
     *
     * @param array<string, mixed> $envelope
     *
     * @return array<string, mixed>
     */
    private function serializeBucketRecord(OntologyEntity $entity, array $envelope): array
    {
        return [
            'id' => 'bucket:' . $entity->getId() . ':' . $envelope['uniqueId'],
            'bucket' => true,
            'system' => $entity->getSystem()?->getName(),
            'entity' => $entity->getName(),
            'systemId' => $entity->getSystem()?->getId(),
            'entityId' => $entity->getId(),
            'uniqueId' => $envelope['uniqueId'],
            'uuid' => $envelope['uuid'],
            'version' => $envelope['version'],
            'payload' => json_encode($envelope['payload']),
            'updatedAt' => $envelope['updatedAt'],
        ];
    }

    #[Route(path: '/data-view/api', name: 'aaxis_ontology_data_create', options: ['expose' => true], methods: ['POST'])]
    #[Acl(id: 'aaxis_ontology_data_create', type: 'entity', class: OntologyData::class, permission: 'CREATE')]
    #[CsrfProtection]
    public function createAction(Request $request): JsonResponse
    {
        $payload = json_decode($request->getContent(), true);
        $parsed = \is_array($payload)
            ? $this->parseCreateRequest($payload)
            : new JsonResponse(['success' => false, 'message' => 'Invalid payload.'], 400);
        if ($parsed instanceof JsonResponse) {
            return $parsed;
        }
        [$entity, $records] = $parsed;

        // Each record's unique id is inferred from its payload via the entity's unique attribute,
        // and the upsert is delegated to the shared manager (which validates and queues the message).
        try {
            $manager = $this->container->get(OntologyDataApiManager::class);
            $flow = $manager->requireEnabledFlow(OntologyFlow::NAME_MANUAL);
            $manager->upsertRecords($entity, $records, $flow);
        } catch (OntologyApiException $e) {
            return new JsonResponse(['success' => false, 'message' => $e->getMessage()], $e->getStatusCode());
        }

        return new JsonResponse(['success' => true]);
    }

    /**
     * The entity and the records of an Add Data request, or the error response to answer with.
     * Like the API: a single object is one record, a list (JSON array / CSV rows) is a batch.
     *
     * @param array<string, mixed> $payload
     *
     * @return array{0: OntologyEntity, 1: array<int, array<int|string, mixed>>}|JsonResponse
     */
    private function parseCreateRequest(array $payload): array|JsonResponse
    {
        $entityId = (int) ($payload['entityId'] ?? 0);
        $entity = $entityId > 0
            ? $this->container->get(ManagerRegistry::class)->getRepository(OntologyEntity::class)->find($entityId)
            : null;
        if ($entity === null) {
            return new JsonResponse(['success' => false, 'message' => 'A valid entity is required.'], 422);
        }

        try {
            $decoded = $this->decodePayload((string) ($payload['format'] ?? 'json'), (string) ($payload['payload'] ?? ''));
        } catch (\Throwable $e) {
            return new JsonResponse(['success' => false, 'message' => $e->getMessage()], 422);
        }

        return [$entity, array_is_list($decoded) ? $decoded : [$decoded]];
    }

    /**
     * Decodes the raw payload text into a structure suitable for the JSONB column, according to the
     * given format. Throws when the input is invalid.
     *
     * @return array<int|string, mixed>
     */
    private function decodePayload(string $format, string $raw): array
    {
        $raw = trim($raw);
        if ($raw === '') {
            return [];
        }

        return match ($format) {
            'json' => $this->decodeJson($raw),
            'csv' => $this->decodeCsv($raw),
            'xml' => $this->decodeXml($raw),
            default => throw new \InvalidArgumentException('Unsupported format.'),
        };
    }

    /**
     * @return array<int|string, mixed>
     */
    private function decodeJson(string $raw): array
    {
        $data = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);

        return \is_array($data) ? $data : ['value' => $data];
    }

    /**
     * @return array<int, array<string, string>>
     */
    private function decodeCsv(string $raw): array
    {
        $lines = preg_split('/\r\n|\r|\n/', $raw) ?: [];
        $lines = array_values(array_filter($lines, static fn ($l) => trim((string) $l) !== ''));
        if ($lines === []) {
            return [];
        }

        $headers = str_getcsv((string) array_shift($lines), ',', '"', '\\');
        $rows = [];
        foreach ($lines as $line) {
            $values = str_getcsv($line, ',', '"', '\\');
            $row = [];
            foreach ($headers as $i => $header) {
                $row[(string) $header] = $values[$i] ?? '';
            }
            $rows[] = $row;
        }

        return $rows;
    }

    /**
     * @return array<string, mixed>
     */
    private function decodeXml(string $raw): array
    {
        $previous = libxml_use_internal_errors(true);
        $xml = simplexml_load_string($raw);
        libxml_use_internal_errors($previous);
        if ($xml === false) {
            throw new \InvalidArgumentException('The XML payload is not valid.');
        }

        $json = json_encode($xml);

        return $json === false ? [] : (array) json_decode($json, true);
    }

    /**
     * @return array<string, mixed>
     */
    private function serialize(OntologyData $record): array
    {
        $payload = $record->getPayload();

        return [
            'id' => $record->getId(),
            'system' => $record->getSystem()?->getName(),
            'entity' => $record->getEntity()?->getName(),
            // Ids as well as names: the row's "Update" action reopens the Add Data form locked to
            // exactly this record's system/entity, and names alone are ambiguous across systems.
            'systemId' => $record->getSystem()?->getId(),
            'entityId' => $record->getEntity()?->getId(),
            'uniqueId' => $record->getUniqueId(),
            'uuid' => $record->getUuid(),
            'version' => $record->getVersion(),
            'payload' => $payload === null ? '' : json_encode($payload),
            'updatedAt' => $record->getUpdatedAt()?->format(\DateTimeInterface::ATOM),
        ];
    }

    #[\Override]
    public static function getSubscribedServices(): array
    {
        return array_merge(parent::getSubscribedServices(), [
            ManagerRegistry::class,
            OntologyDataApiManager::class,
            BucketEntityDataStore::class,
        ]);
    }
}
