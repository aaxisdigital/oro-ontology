<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Controller;

use Aaxis\Bundle\OntologyBundle\Dwl\DwlTransformer;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyData;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntity;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyEntityAttribute;
use Aaxis\Bundle\OntologyBundle\Entity\OntologySystem;
use Aaxis\Bundle\OntologyBundle\Exception\OntologyApiException;
use Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore;
use Aaxis\Bundle\OntologyBundle\Manager\DwlOutputFormatter;
use Aaxis\Bundle\OntologyBundle\Manager\DwlScriptGuard;
use Aaxis\Bundle\OntologyBundle\Manager\EntityPayloadReader;
use Aaxis\Bundle\OntologyBundle\Manager\EntityRecordEraser;
use Aaxis\Bundle\OntologyBundle\Manager\EntityRecordExporter;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityDefinition;
use Aaxis\Bundle\OntologyBundle\Manager\OroEntityReader;
use Aaxis\Bundle\OntologyBundle\Manager\RecordFilter;
use Doctrine\Persistence\ManagerRegistry;
use Oro\Bundle\EntityBundle\Provider\EntityFieldProvider;
use Oro\Bundle\EntityBundle\Provider\EntityProvider;
use Oro\Bundle\SecurityBundle\Attribute\Acl;
use Oro\Bundle\SecurityBundle\Attribute\AclAncestor;
use Oro\Bundle\SecurityBundle\Attribute\CsrfProtection;
use Symfony\Bridge\Twig\Attribute\Template;
use Symfony\Component\HttpFoundation\HeaderUtils;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Symfony\Component\Routing\Attribute\Route;
use Symfony\Contracts\Translation\TranslatorInterface;

/**
 * Controller for the Ontology "Entity".
 *
 * The page is a TypeScript-driven UI (entity-component) backed by the JSON endpoints below;
 * entities own a 1:N collection of attributes edited inline in the record form.
 */
class OntologyEntityController extends AbstractOntologyController
{
    private const string ACCESS_DENIED = 'Access denied.';

    // expose: the Systems grid links here (?system=…) via routing.generate() in TypeScript.
    #[Route(path: '/entities', name: 'aaxis_ontology_entities', options: ['expose' => true])]
    #[Template('@AaxisOntology/Entity/index.html.twig')]
    #[Acl(id: 'aaxis_ontology_entity_view', type: 'entity', class: OntologyEntity::class, permission: 'VIEW')]
    public function indexAction(): array
    {
        return [];
    }

    #[Route(path: '/entities/api/list', name: 'aaxis_ontology_entity_list', options: ['expose' => true], methods: ['GET'])]
    #[AclAncestor('aaxis_ontology_entity_view')]
    public function listAction(): JsonResponse
    {
        $entities = $this->registry()->getRepository(OntologyEntity::class)->findBy([], ['name' => 'ASC']);
        $systems = $this->registry()->getRepository(OntologySystem::class)->findBy([], ['name' => 'ASC']);

        // One grouped query for all external entities' record counts (internal ones are counted
        // against their own OroCommerce table, per entity, inside recordCount()).
        $externalCounts = $this->externalRecordCounts();

        return new JsonResponse([
            'entities' => array_map(
                fn (OntologyEntity $entity) => $this->serialize($entity, $this->recordCount($entity, $externalCounts)),
                $entities
            ),
            'systems' => array_map(
                static fn (OntologySystem $s) => [
                    'id' => $s->getId(),
                    'name' => $s->getName(),
                    'external' => $s->isExternal(),
                ],
                $systems
            ),
            'datatypes' => $this->datatypeOptions(),
        ]);
    }

    /**
     * Lists the OroCommerce entities (as at /admin/entity/config/) for the internal-system entity
     * picker. Value = entity class name; label = its human label.
     */
    #[Route(path: '/entities/api/oro-entities', name: 'aaxis_ontology_entity_oro_entities', options: ['expose' => true], methods: ['GET'])]
    #[AclAncestor('aaxis_ontology_entity_view')]
    public function oroEntitiesAction(): JsonResponse
    {
        $options = [];
        foreach ($this->entityProvider()->getEntities(false) as $entity) {
            $options[] = ['value' => $entity['name'], 'label' => (string) $entity['label']];
        }

        return new JsonResponse(['entities' => $options]);
    }

    /**
     * What an OroCommerce entity (by class name, `?entity=`) offers an internal-system entity
     * ({@see OroEntityDefinition}): `fields` — every field (value = name, label, mapped datatype);
     * `readable` — the ones a record carries, which the attribute list mirrors; `unique` — the
     * fields the unique attribute may be; `modified` — whether records keep a modification time.
     */
    #[Route(path: '/entities/api/oro-fields', name: 'aaxis_ontology_entity_oro_fields', options: ['expose' => true], methods: ['GET'])]
    #[AclAncestor('aaxis_ontology_entity_view')]
    public function oroFieldsAction(Request $request): JsonResponse
    {
        $entityClass = trim((string) $request->query->get('entity', ''));
        if ($entityClass === '') {
            return new JsonResponse(['fields' => [], 'readable' => [], 'unique' => [], 'modified' => false]);
        }
        $definition = $this->definition();

        return new JsonResponse([
            'fields' => $definition->fieldOptions($entityClass),
            'readable' => $definition->readableFields($entityClass),
            'unique' => $definition->uniqueFields($entityClass),
            'modified' => $definition->hasModifiedField($entityClass),
        ]);
    }

    #[Route(path: '/entities/api', name: 'aaxis_ontology_entity_api_create', options: ['expose' => true], methods: ['POST'])]
    #[Acl(id: 'aaxis_ontology_entity_create', type: 'entity', class: OntologyEntity::class, permission: 'CREATE')]
    #[CsrfProtection]
    public function apiCreateAction(Request $request): JsonResponse
    {
        return $this->saveFromJson(new OntologyEntity(), $request);
    }

    #[Route(
        path: '/entities/api/{id}',
        name: 'aaxis_ontology_entity_api_update',
        requirements: ['id' => '\d+'],
        options: ['expose' => true],
        methods: ['PUT', 'POST']
    )]
    #[Acl(id: 'aaxis_ontology_entity_update', type: 'entity', class: OntologyEntity::class, permission: 'EDIT')]
    #[CsrfProtection]
    public function apiUpdateAction(OntologyEntity $entity, Request $request): JsonResponse
    {
        return $this->saveFromJson($entity, $request);
    }

    #[Route(path: '/entities/delete/{id}', name: 'aaxis_ontology_entity_delete', requirements: ['id' => '\d+'], options: ['expose' => true], methods: ['DELETE'])]
    #[Acl(id: 'aaxis_ontology_entity_delete', type: 'entity', class: OntologyEntity::class, permission: 'DELETE')]
    #[CsrfProtection]
    public function deleteAction(OntologyEntity $entity): JsonResponse
    {
        return $this->deleteEntity($entity);
    }

    /**
     * DWL playground: evaluates a DataWeave script against the entity's stored records.
     *
     * Body `{script, limit}` — `limit` null/0 means "no limit" (the user opted out; can be slow on
     * large entities, which is why the UI defaults to 100). The script sees ONE binding, `payload`,
     * holding the list of record payloads, and its `output <mime>` header decides how the result is
     * rendered ({@see DwlOutputFormatter}) — so the on-screen Result and the exported file match.
     *
     * Script errors are NOT HTTP errors: they come back as `{success: false, error}` with a 200 so
     * the playground can show them in the Result area like any other outcome.
     *
     * Permissions: entity VIEW opens the page, but the response contains record CONTENT, so
     * `OntologyData` VIEW is required as well — otherwise entity-only metadata access would be
     * enough to read the data itself. Scripts are additionally screened by {@see DwlScriptGuard}
     * (the engine's `dw::Runtime::props()` would otherwise dump the process environment).
     */
    #[Route(
        path: '/entities/api/{id}/dwl',
        name: 'aaxis_ontology_entity_dwl',
        requirements: ['id' => '\d+'],
        options: ['expose' => true],
        methods: ['POST']
    )]
    #[AclAncestor('aaxis_ontology_entity_view')]
    #[CsrfProtection]
    public function dwlAction(OntologyEntity $entity, Request $request): JsonResponse
    {
        $body = json_decode($request->getContent(), true);
        $script = \is_array($body) ? (string) ($body['script'] ?? '') : '';
        $rejection = match (true) {
            !$this->canReadRecordContent() => new JsonResponse(['success' => false, 'error' => self::ACCESS_DENIED], 403),
            !\is_array($body) => new JsonResponse(['success' => false, 'error' => 'Invalid request body.'], 400),
            trim($script) === '' => new JsonResponse(['success' => false, 'error' => 'The script is empty.'], 400),
            default => $this->guardRefusal($script),
        };
        if ($rejection !== null) {
            return $rejection;
        }

        $rawLimit = $body['limit'] ?? null;
        $limit = is_numeric($rawLimit) && (int) $rawLimit > 0 ? (int) $rawLimit : null;

        $total = $this->dwlPayloadTotal($entity);
        $payload = [];

        $formatter = $this->container->get(DwlOutputFormatter::class);
        $output = $formatter->detect($script);

        try {
            // Inside the try: an internal entity whose class cannot be read fails like a script would.
            $payload = $this->loadEntityPayloads($entity, $limit);
            $result = $this->container->get(DwlTransformer::class)->transform($script, ['payload' => $payload]);
        } catch (\Throwable $e) {
            return new JsonResponse([
                'success' => false,
                'error' => $e->getMessage(),
                'rows' => \count($payload),
                'total' => $total,
            ]);
        }

        return new JsonResponse([
            'success' => true,
            'result' => $formatter->serialize($result, $output['format']),
            'format' => $output['format'],
            'mime' => $output['mime'],
            'extension' => $output['extension'],
            'rows' => \count($payload),
            'total' => $total,
            'truncated' => $limit !== null && $total > $limit,
        ]);
    }

    /**
     * The guard's refusal of a script as the endpoint's normal `{success: false, error}` 200 — a
     * refusal is a script-level outcome, so it renders in the Result pane like any error — or null
     * when the script may run.
     */
    private function guardRefusal(string $script): ?JsonResponse
    {
        $refusal = $this->container->get(DwlScriptGuard::class)->check($script);

        return $refusal !== null ? new JsonResponse(['success' => false, 'error' => $refusal]) : null;
    }

    /**
     * The Erase popup's selection: how many records it holds and, with `rows=1`, one page of them
     * (ordered by unique id). Query: `mode` = all | filter, plus `attribute`, `operator`, `value`
     * for a filter ({@see RecordFilter}), `page`, `pageSize` (≤ 50).
     *
     * Shows record CONTENT, so it needs `OntologyData` VIEW on top of the entity VIEW (like the
     * DWL playground). A selection that does not parse answers 422 with the reason.
     */
    #[Route(
        path: '/entities/api/{id}/erase/preview',
        name: 'aaxis_ontology_entity_erase_preview',
        requirements: ['id' => '\d+'],
        options: ['expose' => true],
        methods: ['GET']
    )]
    #[AclAncestor('aaxis_ontology_entity_view')]
    public function erasePreviewAction(OntologyEntity $entity, Request $request): JsonResponse
    {
        if (!$this->isGranted('VIEW', 'entity:' . OntologyData::class)) {
            return new JsonResponse(['success' => false, 'message' => self::ACCESS_DENIED], 403);
        }
        $eraser = $this->container->get(EntityRecordEraser::class);
        try {
            $filter = RecordFilter::parse($request->query->all());
            if ($request->query->getBoolean('rows')) {
                $page = max(1, $request->query->getInt('page', 1));
                $pageSize = max(1, min($request->query->getInt('pageSize', 10), EntityRecordEraser::MAX_PAGE_SIZE));
                $body = ['page' => $page, 'pageSize' => $pageSize] + $eraser->preview($entity, $filter, $page, $pageSize);
            } else {
                $body = ['total' => $eraser->count($entity, $filter)];
            }

            return new JsonResponse(['success' => true] + $body);
        } catch (\InvalidArgumentException $e) {
            return new JsonResponse(['success' => false, 'message' => $e->getMessage()], 422);
        }
    }

    /**
     * Erases the entity's stored records — ALL of them, or those matching one attribute condition
     * (JSON body: the same selection as {@see erasePreviewAction()}) — with their version history,
     * keeping the entity and its attributes. Irreversible: there is no soft delete.
     *
     * Permissions: the entity itself survives, so this is NOT an entity-delete — it is a data
     * delete, gated on `OntologyData` DELETE on top of the page's entity VIEW.
     *
     * Flow execution events are deliberately left alone: they are a log of what the flows DID,
     * not records of the entity.
     */
    #[Route(
        path: '/entities/api/{id}/records/erase',
        name: 'aaxis_ontology_entity_erase_records',
        requirements: ['id' => '\d+'],
        options: ['expose' => true],
        methods: ['POST']
    )]
    #[AclAncestor('aaxis_ontology_entity_view')]
    #[CsrfProtection]
    public function eraseRecordsAction(OntologyEntity $entity, Request $request): JsonResponse
    {
        if (!$this->isGranted('DELETE', 'entity:' . OntologyData::class)) {
            return new JsonResponse(['success' => false, 'message' => self::ACCESS_DENIED], 403);
        }
        $body = json_decode($request->getContent(), true);
        try {
            $filter = RecordFilter::parse(\is_array($body) ? $body : []);

            return new JsonResponse([
                'success' => true,
                'deleted' => $this->container->get(EntityRecordEraser::class)->erase($entity, $filter),
            ]);
        } catch (\InvalidArgumentException $e) {
            return new JsonResponse(['success' => false, 'message' => $e->getMessage()], 422);
        }
    }

    /**
     * How many records the playground would feed a script — shown next to its row limit so the user
     * can judge whether to lift the cap, before running anything.
     *
     * Deliberately NOT the grid's `recordCount` column: that one reports the OroCommerce table size
     * for internal-system entities ({@see recordCount()}), whereas the playground always reads
     * `OntologyData`. Serving the same count the run itself uses keeps the two from disagreeing.
     */
    #[Route(
        path: '/entities/api/{id}/dwl/count',
        name: 'aaxis_ontology_entity_dwl_count',
        requirements: ['id' => '\d+'],
        options: ['expose' => true],
        methods: ['GET']
    )]
    #[AclAncestor('aaxis_ontology_entity_view')]
    public function dwlCountAction(OntologyEntity $entity): JsonResponse
    {
        if (!$this->canReadRecordContent()) {
            return new JsonResponse(['success' => false, 'error' => self::ACCESS_DENIED], 403);
        }

        return new JsonResponse(['success' => true, 'total' => $this->dwlPayloadTotal($entity)]);
    }

    /**
     * The playground exposes record CONTENT, so entity VIEW (page access) is not sufficient on its
     * own — `OntologyData` VIEW is required too. Shared by the run and count endpoints.
     */
    private function canReadRecordContent(): bool
    {
        return $this->isGranted('VIEW', 'entity:' . OntologyData::class);
    }

    /**
     * Export…: how many records an export of this entity would write — all of them, the `limit`
     * most recently changed, or those changed after `since` (ISO date-time).
     */
    #[Route(
        path: '/entities/api/{id}/export/count',
        name: 'aaxis_ontology_entity_export_count',
        requirements: ['id' => '\\d+'],
        options: ['expose' => true],
        methods: ['GET']
    )]
    #[AclAncestor('aaxis_ontology_entity_view')]
    public function exportCountAction(OntologyEntity $entity, Request $request): JsonResponse
    {
        if (!$this->canReadRecordContent()) {
            return new JsonResponse(['success' => false, 'message' => self::ACCESS_DENIED], 403);
        }
        try {
            $filter = EntityRecordExporter::parseFilter($request->query->get('limit'), $request->query->get('since'));
            $total = $this->exporter()->count($entity, $filter['limit'], $filter['since']);
        } catch (\InvalidArgumentException|OntologyApiException $e) {
            return new JsonResponse(['success' => false, 'message' => $e->getMessage()], 422);
        }

        return new JsonResponse(['success' => true, 'total' => $total]);
    }

    /**
     * Export…: STREAMS the entity's records as a file ({@see EntityRecordExporter}). JSON body:
     * `{attributes: [names], format: json|csv|xlsx, limit?, since?}` — the unique attribute is
     * always written first, and at least one other attribute is needed. A refused selection
     * answers 422 before anything is streamed.
     */
    #[Route(
        path: '/entities/api/{id}/export',
        name: 'aaxis_ontology_entity_export',
        requirements: ['id' => '\\d+'],
        options: ['expose' => true],
        methods: ['POST']
    )]
    #[AclAncestor('aaxis_ontology_entity_view')]
    #[CsrfProtection]
    public function exportAction(OntologyEntity $entity, Request $request): Response
    {
        if (!$this->canReadRecordContent()) {
            return new JsonResponse(['success' => false, 'message' => self::ACCESS_DENIED], 403);
        }
        $input = json_decode($request->getContent(), true);
        try {
            $selection = EntityRecordExporter::parseSelection(
                \is_array($input) ? $input : [],
                (string) $entity->getUniqueAttribute(),
                $this->knownAttributes($entity)
            );
            if ($selection['since'] !== null && !$this->modifiable($entity)) {
                throw new \InvalidArgumentException('This entity keeps no modification time to filter on.');
            }
        } catch (\InvalidArgumentException|OntologyApiException $e) {
            return new JsonResponse(['success' => false, 'message' => $e->getMessage()], 422);
        }
        [$mime, $extension] = EntityRecordExporter::FORMATS[$selection['format']];
        $exporter = $this->exporter();
        $response = new StreamedResponse(static function () use ($exporter, $entity, $selection): void {
            set_time_limit(0);
            $out = fopen('php://output', 'wb');
            if ($out !== false) {
                $exporter->write($entity, $selection, $out);
                fclose($out);
            }
        });
        $response->headers->set('Content-Type', $mime);
        // The name is plain ASCII already (exportFileName), so it is its own fallback.
        $response->headers->set('Content-Disposition', HeaderUtils::makeDisposition(
            HeaderUtils::DISPOSITION_ATTACHMENT,
            $this->exportFileName($entity, $extension)
        ));
        $response->headers->set('Cache-Control', 'no-store');
        // Let nginx pass the file on as it is written instead of buffering all of it.
        $response->headers->set('X-Accel-Buffering', 'no');

        return $response;
    }

    /** `<entity>_<UTC time>.<ext>`: an Oro class by its short name, unsafe characters as `_`. */
    private function exportFileName(OntologyEntity $entity, string $extension): string
    {
        $name = (string) $entity->getName();
        $short = substr($name, (int) strrpos('\\' . $name, '\\'));
        $safe = trim((string) preg_replace('/[^A-Za-z0-9._-]+/', '_', $short), '_') ?: 'records';

        return sprintf('%s_%s.%s', $safe, gmdate('Ymd-His'), $extension);
    }

    /** What an export may write: what a read of the entity can address ({@see readerAttributes()}). */
    private function knownAttributes(OntologyEntity $entity): array
    {
        $attributes = array_map(
            static fn (OntologyEntityAttribute $attribute): array => ['name' => $attribute->getName(), 'datatype' => $attribute->getDatatype(), 'required' => $attribute->isRequired(), 'enabled' => $attribute->isEnabled()],
            $entity->getAttributes()->toArray()
        );

        return $this->readerAttributes($entity, $attributes);
    }

    /** Whether the entity's records can be filtered by when they last changed. */
    private function modifiable(OntologyEntity $entity): bool
    {
        $system = $entity->getSystem();

        return $system === null || $system->isExternal() || $this->definition()->hasModifiedField((string) $entity->getName());
    }

    private function exporter(): EntityRecordExporter
    {
        return new EntityRecordExporter(
            $this->registry()->getConnection(),
            $this->container->get(BucketEntityDataStore::class),
            $this->container->get(OroEntityReader::class)
        );
    }

    /** Number of records available to a playground run (single source of truth for both endpoints). */
    private function dwlPayloadTotal(OntologyEntity $entity): int
    {
        return $this->payloadReader()->total($entity);
    }

    /** Whether this entity's records live on the bucket ({@see EntityStorage}). */
    private function bucketBacked(OntologyEntity $entity): bool
    {
        return $this->payloadReader()->bucketBacked($entity);
    }

    /**
     * The entity's stored record payloads, oldest first ({@see EntityPayloadReader} — shared with
     * the Data Playground page).
     *
     * @return list<array<string, mixed>>
     */
    private function loadEntityPayloads(OntologyEntity $entity, ?int $limit): array
    {
        return $this->payloadReader()->payloads($entity, $limit);
    }

    /** Built per call from the CURRENT services (a test may swap the bucket store mid-way). */
    private function payloadReader(): EntityPayloadReader
    {
        return new EntityPayloadReader($this->registry(), $this->container->get(BucketEntityDataStore::class));
    }

    /**
     * Creates/updates an entity (and its 1:N attributes) from a JSON body.
     */
    private function saveFromJson(OntologyEntity $entity, Request $request): JsonResponse
    {
        $payload = json_decode($request->getContent(), true);
        $checked = \is_array($payload)
            ? $this->checkEntityPayload($entity, $payload)
            : new JsonResponse(['success' => false, 'message' => 'Invalid payload.'], 400);
        if ($checked instanceof JsonResponse) {
            return $checked;
        }
        [$system, $name, $uniqueAttribute, $attributeRows, $storageMode] = $checked;

        $entity->setName($name);
        $entity->setSystem($system);
        $entity->setUniqueAttribute($uniqueAttribute);
        $entity->setEnabled((bool) ($payload['enabled'] ?? true));
        $entity->setStorageMode($storageMode);
        // Only an internal entity's attribute list mirrors something fields can be hidden from.
        $entity->setHiddenAttributes(!$system->isExternal() && \is_array($payload['hiddenAttributes'] ?? null) ? $payload['hiddenAttributes'] : []);

        $this->syncAttributes($entity, $attributeRows);

        $em = $this->registry()->getManagerForClass(OntologyEntity::class);
        $em->persist($entity);
        $em->flush();

        return new JsonResponse(['success' => true, 'entity' => $this->serialize($entity)]);
    }

    /**
     * Validates a save request: the resolved system, name, unique attribute and attribute rows, or
     * the 422 to answer with.
     *
     * @param array<string, mixed> $payload
     *
     * @return array{0: OntologySystem, 1: string, 2: string, 3: array<int, array<string, mixed>>, 4: string}|JsonResponse
     */
    private function checkEntityPayload(OntologyEntity $entity, array $payload): array|JsonResponse
    {
        $name = trim((string) ($payload['name'] ?? ''));
        $systemId = (int) ($payload['systemId'] ?? 0);
        $system = $systemId > 0 ? $this->registry()->getRepository(OntologySystem::class)->find($systemId) : null;
        $uniqueAttribute = trim((string) ($payload['uniqueAttribute'] ?? ''));
        $attributeRows = \is_array($payload['attributes'] ?? null) ? $payload['attributes'] : [];
        $storageMode = $payload['storageMode'] ?? OntologyEntity::STORAGE_DEFAULT;

        $message = match (true) {
            $name === '' => $this->trans('aaxis.ontology.entity_manager.name_required'),
            $system === null => $this->trans('aaxis.ontology.entity_manager.system_required'),
            $uniqueAttribute === '' => $this->trans('aaxis.ontology.entity_manager.unique_attribute_required'),
            // The unique id is read with a flat top-level lookup ($record[$uniqueAttribute]) when
            // upserting, so a dotted/nested path (or an array path) can never resolve. Reject it
            // here rather than letting every upsert fail with "missing unique attribute".
            str_contains($uniqueAttribute, '.') => $this->trans('aaxis.ontology.entity_manager.unique_attribute_no_dots'),
            $this->nameTaken($entity, $system, $name) => $this->trans('aaxis.ontology.entity_manager.name_unique'),
            !\in_array($storageMode, OntologyEntity::STORAGE_MODES, true) => $this->trans('aaxis.ontology.entity_manager.storage_mode_invalid'),
            // "Always Bucket" is offered only while the project keeps entity data on the bucket
            // (the form hides it otherwise); an entity that already has it may keep it.
            $storageMode === OntologyEntity::STORAGE_BUCKET && $entity->getStorageMode() !== OntologyEntity::STORAGE_BUCKET
                && !$this->container->get(BucketEntityDataStore::class)->isEnabled()
                => $this->trans('aaxis.ontology.entity_manager.storage_mode_bucket_unavailable'),
            // Internal systems mirror the real OroCommerce model: the entity must be a known
            // OroCommerce entity (name = its class), every attribute one of its fields and the
            // unique attribute one of its unique fields.
            default => $system->isExternal() ? null : $this->validateInternalEntity($entity, $name, $uniqueAttribute, $attributeRows),
        };

        return $message !== null
            ? new JsonResponse(['success' => false, 'message' => $message], 422)
            : [$system, $name, $uniqueAttribute, $attributeRows, $storageMode];
    }

    /** Whether ANOTHER entity of the system already carries the name (names are unique per system). */
    private function nameTaken(OntologyEntity $entity, OntologySystem $system, string $name): bool
    {
        $existing = $this->registry()->getRepository(OntologyEntity::class)->findOneBy(['system' => $system, 'name' => $name]);

        return $existing !== null && $existing->getId() !== $entity->getId();
    }

    /**
     * Replaces the entity's attribute collection with the given rows (orphanRemoval deletes the
     * ones no longer present).
     *
     * @param array<int, array<string, mixed>> $rows
     */
    private function syncAttributes(OntologyEntity $entity, array $rows): void
    {
        foreach ($entity->getAttributes()->toArray() as $existing) {
            $entity->removeAttribute($existing);
        }

        $uniqueAttribute = (string) $entity->getUniqueAttribute();
        // Only an internal entity's attributes can be switched off (left out of its reads).
        $internal = $entity->getSystem() !== null && !$entity->getSystem()->isExternal();

        foreach ($rows as $row) {
            $name = trim((string) ($row['name'] ?? ''));
            if ($name === '') {
                continue;
            }
            $datatype = (string) ($row['datatype'] ?? OntologyEntityAttribute::TYPE_UNDEFINED);
            if (!\in_array($datatype, OntologyEntityAttribute::TYPES, true)) {
                $datatype = OntologyEntityAttribute::TYPE_UNDEFINED;
            }

            // The attribute used as the entity's unique id is always required; it cannot be unmarked.
            $required = (bool) ($row['required'] ?? false) || ($name === $uniqueAttribute);
            // ...and always read: a record without its unique id could not be addressed.
            $enabled = !$internal || $name === $uniqueAttribute || ($row['enabled'] ?? true) !== false;

            $attribute = new OntologyEntityAttribute();
            $attribute->setName($name);
            $attribute->setDatatype($datatype);
            $attribute->setRequired($required);
            $attribute->setEnabled($enabled);
            $entity->addAttribute($attribute);
        }
    }

    /**
     * @param int|null $recordCount Pre-resolved record count; computed on demand when null.
     *
     * @return array<string, mixed>
     */
    private function serialize(OntologyEntity $entity, ?int $recordCount = null): array
    {
        $attributes = [];
        foreach ($entity->getAttributes() as $attribute) {
            $attributes[] = [
                'name' => $attribute->getName(),
                'datatype' => $attribute->getDatatype(),
                'required' => $attribute->isRequired(),
                'enabled' => $attribute->isEnabled(),
            ];
        }

        // For internal-system entities, `name` is the OroCommerce entity class; show its human
        // label in the grid instead of the raw class.
        $system = $entity->getSystem();
        $displayName = (string) $entity->getName();
        if ($system !== null && !$system->isExternal()) {
            $displayName = $this->oroEntityLabel((string) $entity->getName()) ?? $displayName;
        }

        return [
            'id' => $entity->getId(),
            'name' => $entity->getName(),
            'displayName' => $displayName,
            'uniqueAttribute' => $entity->getUniqueAttribute(),
            'enabled' => $entity->isEnabled(),
            'storageMode' => $entity->getStorageMode(),
            // Internal entities: the Oro fields removed from the mirrored attribute list.
            'hiddenAttributes' => $entity->getHiddenAttributes(),
            // Whether records can be filtered by when they last changed (Export…): always for the
            // ontology's own records, only when the Oro entity keeps an updatedAt otherwise.
            'canFilterModified' => $this->modifiable($entity),
            'systemId' => $system?->getId(),
            'systemName' => $system?->getName(),
            'attributeCount' => \count($attributes),
            'attributes' => $attributes,
            // What a flow reader can address (order by / search by attribute): for INTERNAL
            // entities the actual readable Oro fields — which may be every scalar column when no
            // attributes are configured — for external ones the configured attribute names.
            // Separate from `attributes` so the grid's attributeCount keeps meaning "configured".
            'readerAttributes' => $this->readerAttributes($entity, $attributes),
            // Number of stored records (ontology data for external systems, the OroCommerce table
            // itself for internal systems).
            'recordCount' => $recordCount ?? $this->recordCount($entity),
            // How many flows reference this entity. Not implemented yet — hard-coded for now.
            'flowCount' => 0,
        ];
    }

    /**
     * @param array<int, array{name: ?string, datatype: ?string, required: bool, enabled: bool}> $attributes
     *
     * @return array<int, string>
     */
    private function readerAttributes(OntologyEntity $entity, array $attributes): array
    {
        $system = $entity->getSystem();
        if ($system !== null && !$system->isExternal()) {
            try {
                return $this->container->get(OroEntityReader::class)->searchableFields($entity);
            } catch (\Throwable) {
                // Unreadable internal entity (unknown class…): fall through to configured names.
            }
        }

        return array_values(array_filter(array_map(
            static fn (array $attribute): string => trim((string) $attribute['name']),
            $attributes
        ), static fn (string $name): bool => $name !== ''));
    }

    /**
     * @return array<int, array{value: string, label: string}>
     */
    private function datatypeOptions(): array
    {
        return array_map(
            fn (string $type) => [
                'value' => $type,
                'label' => $this->trans('aaxis.ontology.entity_attribute.datatype.' . $type),
            ],
            OntologyEntityAttribute::TYPES
        );
    }

    /**
     * Number of stored records for an entity: rows in the OroCommerce table for an internal-system
     * entity (name = its class), otherwise rows in `aaxis_ontology_data`. When $externalCounts is
     * supplied (the grouped map built by {@see externalRecordCounts}), the external lookup avoids a
     * per-entity query.
     *
     * @param array<int, int>|null $externalCounts
     */
    private function recordCount(OntologyEntity $entity, ?array $externalCounts = null): int
    {
        $system = $entity->getSystem();
        if ($system !== null && !$system->isExternal()) {
            return $this->oroEntityRecordCount((string) $entity->getName());
        }

        if ($this->bucketBacked($entity)) {
            // One LIST per entity; the grouped-query shortcut below only covers the DB backend.
            return $this->container->get(BucketEntityDataStore::class)->countLatest($entity);
        }

        return $externalCounts !== null
            ? (int) ($externalCounts[(int) $entity->getId()] ?? 0)
            : (int) $this->registry()->getRepository(OntologyData::class)->count(['entity' => $entity]);
    }

    /**
     * Counts ontology-data rows per entity in a single grouped query.
     *
     * @return array<int, int> entity id => record count
     */
    private function externalRecordCounts(): array
    {
        $rows = $this->registry()->getManagerForClass(OntologyData::class)
            ->createQuery(
                'SELECT IDENTITY(d.entity) AS entityId, COUNT(d.id) AS cnt'
                . ' FROM ' . OntologyData::class . ' d GROUP BY d.entity'
            )
            ->getArrayResult();

        $counts = [];
        foreach ($rows as $row) {
            $counts[(int) $row['entityId']] = (int) $row['cnt'];
        }

        return $counts;
    }

    /**
     * Validates an entity destined for an internal system. Returns an error message, or null when
     * valid: the name must be a known OroCommerce entity (class), every attribute one of that
     * entity's fields, and the unique attribute one of its UNIQUE fields — a value it already had
     * may stay (entities saved before that rule existed).
     *
     * @param array<int, array<string, mixed>> $attributeRows
     */
    private function validateInternalEntity(OntologyEntity $entity, string $entityClass, string $uniqueAttribute, array $attributeRows): ?string
    {
        $definition = $this->definition();
        $fieldOptions = $definition->fieldOptions($entityClass);
        if ($fieldOptions === []) {
            return $this->trans('aaxis.ontology.entity_manager.entity_not_oro');
        }

        $validNames = array_column($fieldOptions, 'value');
        foreach ($attributeRows as $row) {
            $attrName = trim((string) ($row['name'] ?? ''));
            if ($attrName === '' || \in_array($attrName, $validNames, true)) {
                continue;
            }

            return $this->trans('aaxis.ontology.entity_manager.attribute_not_oro_field', ['{{ name }}' => $attrName]);
        }

        $kept = $entity->getId() !== null && $entity->getName() === $entityClass && $entity->getUniqueAttribute() === $uniqueAttribute;
        if (!$kept && !\in_array($uniqueAttribute, $definition->uniqueFields($entityClass), true)) {
            return $this->trans('aaxis.ontology.entity_manager.unique_attribute_not_unique', ['{{ name }}' => $uniqueAttribute]);
        }

        return null;
    }

    private function oroEntityLabel(string $entityClass): ?string
    {
        try {
            $entity = $this->entityProvider()->getEntity($entityClass);
            $label = $entity['label'] ?? null;

            return $label !== null ? (string) $label : null;
        } catch (\Throwable) {
            return null;
        }
    }

    private function definition(): OroEntityDefinition
    {
        return new OroEntityDefinition($this->registry(), $this->entityFieldProvider());
    }

    private function entityProvider(): EntityProvider
    {
        return $this->container->get(EntityProvider::class);
    }

    private function entityFieldProvider(): EntityFieldProvider
    {
        return $this->container->get(EntityFieldProvider::class);
    }

    private function registry(): ManagerRegistry
    {
        return $this->container->get(ManagerRegistry::class);
    }

    /**
     * @param array<string, string> $params
     */
    private function trans(string $key, array $params = []): string
    {
        return $this->container->get(TranslatorInterface::class)->trans($key, $params);
    }

    #[\Override]
    public static function getSubscribedServices(): array
    {
        return array_merge(parent::getSubscribedServices(), [
            \Aaxis\Bundle\OntologyBundle\Manager\BucketEntityDataStore::class,
            EntityProvider::class,
            EntityFieldProvider::class,
            DwlTransformer::class,
            DwlOutputFormatter::class,
            DwlScriptGuard::class,
            OroEntityReader::class,
            EntityRecordEraser::class,
        ]);
    }
}
