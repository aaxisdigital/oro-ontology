# CLAUDE.md — AaxisOntologyBundle

Guidance for working in this bundle. Read alongside `README.md` (user-facing) and
`../CommonBundle/CLAUDE.md` (the shared base this bundle depends on).

## What this bundle is

A back-office (admin) OroCommerce feature modelling a lightweight **data ontology**: systems,
their entities + typed attributes, connectors, flows, the events flows produce, and the versioned
data records themselves. Depends on `AaxisCommonBundle` (TS build pipeline, DataGrid widgets, the
top-level "Aaxis" menu group). Independent of the other feature bundles.

## Identity / naming conventions

| Thing | Value |
|-------|-------|
| PHP namespace | `Aaxis\Bundle\OntologyBundle` |
| Bundle class | `AaxisOntologyBundle` (auto-registered via `Resources/config/oro/bundles.yml`) |
| Config alias | `aaxis_ontology` |
| Back-office route prefix | `/admin/aaxis/ontology` · route names `aaxis_ontology_*` |
| Twig namespace | `@AaxisOntology/...` |
| Asset namespace | `aaxisontology` (`bundles/aaxisontology/...`, JS ids `aaxisontology/js/...`) |
| Translation root | `aaxis.ontology.*` |

## Entities (Entity/ → tables)

| Class | Table | Notes |
|-------|-------|-------|
| `OntologySystem` | `aaxis_ontology_system` | name (**unique**), enabled, optional logo (Oro attachment) |
| `OntologyEntity` | `aaxis_ontology_entity` | belongs to a system; **`(system_id, name)` unique**; owns attributes (1:N); `unique_attribute` (required) = name of the attribute used as `unique_id`. Deliberately a free-text string, NOT a dropdown of attributes — it's defined before attributes exist (and attributes are optional). |

> Systems are referenced by **name**, and entities by **system name + entity name** — hence the
> uniqueness above. Both JSON controllers pre-check for duplicates and return a 422 (`*.name_unique`)
> so the DB unique index never surfaces as a raw 500. ORM mappings deliberately do NOT declare these
> indexes — the installer is the single source of truth for schema (matching the pre-existing
> `logo_id` unique index).
| `OntologyEntityAttribute` | `aaxis_ontology_entity_attribute` | name, datatype (`TYPES` const), required, `enabled` (v1_24, default true; installer at v1_24 — only an INTERNAL entity's attribute can be off, see "INTERNAL entities MIRROR their Oro entity") |
| `OntologyConnector` | `aaxis_ontology_connector` | belongs to a system; `type` ∈ sftp, rest_api, file_system, bucket, database — **all five now have a Configure popup and a Test** (`openUnsupportedPopup()` survives only as the safety net for a type added to `TYPES` before its form); JSON config authored via the per-type "Configure" popup; secret config values are masked on every read path (see "Connector config & secrets" below) |
| `OntologyFlow` | `aaxis_ontology_flow` | name, enabled, `type` (`native` = the two fixture-seeded built-ins, read-only in the UI — gates the grid's row-click-to-edit, the editor page and the update endpoint; user flows are `flow` when their steps contain a trigger, else `subflow` — recomputed from the steps on every save via `computeType()`, never taken from the payload), JSON `design` (the flow's ONE document since v1_21 — see "Stored flow format" below: step definitions `{id, type, name, config}` + links + start + a `layout` keyed by step id; types validated against `STEP_TYPES`, names non-empty ≤64 chars and unique per flow — 422 `flow_manager.step_names_unique`; `getSteps()` is DERIVED from it — the `steps` column that held a second copy was dropped; strictly validated by the editor on load: unreadable/outdated → "corrupted" flash + empty canvas), `last_executed` (datetime NULL — stamped by `FlowDebugExecutor::touchLastExecuted()` at the START of every run with a saved flow: Run Now, each Debug step call, and the future real triggers; failed runs count, unsaved flows don't), `last_modified` (datetime NOT NULL — creation date via the entity CONSTRUCTOR, bumped by every editor save; v1_7 backfilled existing rows with the migration time), `trigger_type` (string(16) NULL — the trigger step's type cron|endpoint|entity_change, denormalized from the steps on every save via `computeTriggerType()` so the SCHEDULER selects candidates with a plain WHERE; v1_8 backfilled from the steps jsonb — that migration still names the OLD `queue` trigger, deliberately: it is applied history, fresh installs skip it (installer ≥ v1_9), and no row ever used it), `last_finished` (datetime NULL — stamped by `FlowDebugExecutor::touchLastFinished()` when a run ENDS, from a `finally` so failures stamp too; v1_9 backfilled it from `last_executed` so pre-existing rows don't look permanently running; installer at v1_9). **`last_executed` + `last_finished` are the running-state pair** — see "Flow concurrency" below |
| `OntologyData` | `aaxis_ontology_data` | latest record; `(entity, unique_id)` unique; `payload` jsonb |
| `OntologyDataHistory` | `aaxis_ontology_data_history` | per-version diffs; `(entity, unique_id, version)` unique. **Version continuity** (v1_10): `aaxis_ontology_data_upsert` numbers records PAST whatever history survives for the unique id — insert starts at `max(history)+1`, update archives at `GREATEST(live, max(history)+1)` — because a re-created record restarting at version 1 used to CRASH this unique index on its first change (the pre-9582e03 purge deleted data but kept history; inside the async consumer that read as a logged error + a "no changes" event + a silently unchanged record). Never assume live version = history+1 |
| `OntologyFlowEvent` | `aaxis_ontology_flow_events` | (v1_12 — REPLACED `OntologyDataEvent`/`aaxis_ontology_data_events`, dropped WITH its data) one row per flow-execution EVENT: flow_id/flow_uuid/flow_name (plain copies, NO FK — records survive flow rename/delete), `event` ∈ flow-start/flow-finish/subflow-start/subflow-finish/inner-flow-start/inner-flow-finish/flow-exception/data-upsert/log-message/step (a new kind needs the CONSUMERS RESTARTED — stale ones reject it), `datetime` TIMESTAMP(6) (microseconds — parallel consumers make insertion ids useless for ordering; the emit-time stamp is the truth; the ENTITY maps it as a STRING because Oro's global UTCDateTimeType hydrates `datetime` columns with a STRICT 'Y-m-d H:i:s' parse that rejects fractional seconds — the controller date_create()s the raw value for display, and mapping changes here need the doctrine.metadata.cache pools cleared), jsonb `payload`. Written ASYNCHRONOUSLY (topic `aaxis_ontology_flow_event` → `Async/OntologyFlowEventProcessor`, plain DBAL insert) so logging never blocks a run |
| `OntologyDwlScript` | `aaxis_ontology_dwl_script` | (v1_16, reshaped by v1_17/v1_18 before release) a DWL Library script: owner (oro_user, CASCADE), name (unique PER OWNER), `script` text and the playground METADATA — `is_public`, `inputs` jsonb `[{entityId, name}]` (the default inputs; NOT foreign keys — gone entities are dropped by the page), `row_limit` (default MAX ROWS of the result, null = all — never a read limit). Schema in `Migrations/Schema/DwlScriptTable` (installer + v1_16) |
| *(no entity — DBAL only)* | `aaxis_ontology_flow_runs` | (v1_14) the RUN INDEX, see "Run index" below: one row per run (PK flow_uuid), folded by the event consumer; what the Events page and the stale-debug sweep read |
| *(no entity — DBAL only)* | `aaxis_ontology_flow_debug_arm` | (v1_25) the live TRIGGER BREAKPOINTS: one row per armed flow (PK flow_id, FK CASCADE), kept alive by the open editor's heartbeat and claimed by the next real run — see "TRIGGER BREAKPOINT" |

## Entities form: System picker (2026-11-24)

The Entities create/edit form's System is RecordFormModal's type-to-filter `picker` (see
oro-common's CLAUDE.md) — the flow editor's connector picker look: a filter box, "Add new
system…" when the user may create systems (twig option `systemCreateUrl` =
`path('aaxis_ontology_systems', {add: 1})` only when `is_granted('aaxis_ontology_system_create')`)
and a refresh button. Refresh re-reads the systems through `aaxis_ontology_entity_list` (the page's
own endpoint — no extra ACL) and keeps `this.systems`/`systemExternalById` in step for later
`rebuildFields`. "Add new system…" opens the Systems page in a NEW tab; `?add=1` there opens the
create form at once and is dropped from the URL (`openCreateFromUrl`, canCreate only). On this
window's next `focus` the picker refreshes and picks the new system when exactly one appeared
(the pick fires the field change, so internal/external re-shaping still applies).

## Data HTTP API (OAuth) — `Api/` + `Manager/OntologyDataApiManager`

OAuth-authenticated REST endpoints over `OntologyData`, addressed by **system name + entity name**.
**Requests and responses deal in the raw payload only** (no record envelope):
- `GET  /admin/api/aaxis/ontology/data/{systemName}/{entityName}/uid/{uniqueId}` — read; returns the
  record's **payload object** (`{}` if empty).
- `POST /admin/api/aaxis/ontology/data/{systemName}/{entityName}/upsert` — upsert; the **request body is
  the payload** (a single JSON object = one record, a JSON array = a batch). The unique id of each
  record is **inferred from the payload** via the entity's `unique_attribute` (no id in the URL); the
  API generates the uuid. Validates, then publishes one message to the existing
  `aaxis_ontology_data_upsert` topic (the processor does the real write); returns
  `202 {success, uuid, count}`.
- `POST /admin/api/aaxis/ontology/data/{systemName}/{entityName}/query?page=&page_size=` — query;
  body `{filter:[{attribute,compare:EQ|LIKE|<|>,value}], orderBy:"attr ASC|DESC"}`, returns
  `{items, page, page_size}` where **items is a list of payload objects** (default order `id ASC`).

The `/data/` segment was added when the FLOW-ENDPOINT API arrived — the two share the
`/admin/api/aaxis/ontology/` root: `data/` = the record API above, `flow/` = the Endpoint-trigger
API below. There is no legacy alias: the old un-segmented data paths 404.

## Flow-endpoint HTTP API — `Api/OntologyFlowApiController` + `Manager/EndpointFlowRunner`

`ANY /admin/api/aaxis/ontology/flow/{path}` (one catch-all route; methods GET/POST/PUT/QUERY/
PATCH/DELETE = `EndpointFlowRunner::METHODS`) runs the ENABLED flow whose **Endpoint trigger**
matches the request's method + path. `EndpointFlowRunner` mirrors `ScheduledFlowRunner` (same
design-rebuild via `parseDesign`, same executor — flowUuid, last_executed, event rows identical);
candidates come from the denormalized columns (`type=flow AND enabled AND trigger_type=endpoint`).
Trigger config `{enabled, method, path, public}`; the path is SEGMENT-matched — literal segments
verbatim, `{param}` matches any one segment and captures it — and when several flows match, MOST
LITERAL SEGMENTS wins (tie: lowest id), so `orders/latest` beats `orders/{id}`. Stored paths may carry a
leading "/" (kept as typed — matching and validation trim slashes on both sides). The flow sees the
request as context variables (seeded by `initialContext`'s endpoint arm): each captured `{param}`
under its own name, the body as `body` (JSON-decoded when parseable, raw text otherwise, null when
empty), the query string as `queryParams` (an object, {} when none), the headers as `headers`
(lowercased; authorization/cookie/php-auth-* STRIPPED so
credentials never enter contexts or event rows) and — on ANY AUTHENTICATED call, public
endpoints included — `OAuthApplication`: the NAME of the OAuth application behind the bearer
token (the OAuth2Token's `client` attribute; null when the caller authenticated another way,
e.g. a back-office session). Anonymous calls define no such variable. The trigger's optional RESPONSE binding
(`config.response`, always-DWL, `EndpointFlowRunner::respond()`) is evaluated against the FINAL
context and must produce `{statusCode, body}` — either element fixed or a variable, e.g.
`{statusCode: 200, body: payload}` or `{statusCode: code, body: 'the end'}`; statusCode defaults
to 200 when absent and must be 100–599, body is JSON-encoded as-is, a non-object result or a
failing expression = `422 flow_failed`. Responses without a binding: `200 {success, flowUuid,
context}`,
`404 endpoint_not_found`, `401 unauthenticated`, `403 forbidden` (authenticated but holding
neither `aaxis_ontology_api_access_flow` nor `aaxis_ontology_api_access_all` — the guard twin of
the data API's), `422 flow_failed` (+failedStepId). AUTH: the
bundle's `Resources/config/oro/app.yml` grants the prefix PUBLIC_ACCESS **under the `oro_security`
scope** (plain `security:` access_control in a bundle app.yml is rejected by OroPlatformExtension;
the rule lands before the `^/admin` catch-all and Oro prepends the backend prefix) — a bearer
token still authenticates when present, and the CONTROLLER 401s a non-public trigger without an
authenticated user. NOTE: Oro's API error renderer WRAPS non-2xx JSON responses under /api in its
problem format (our JSON body lands in `detail`); status codes stay correct. Controllers under
`Api/` must be registered in `controllers.yml` (setContainer + service_subscriber tag) and the
routing resource is the whole `@AaxisOntologyBundle/Api` DIRECTORY.

Key facts:
- **Reusable core** is `Manager/OntologyDataApiManager` (`read`/`upsert`/`query`) — call it directly
  from any PHP; it holds no HTTP/ACL concerns and throws `Exception/OntologyApiException` (which
  carries the HTTP status). `read` returns the payload (`?array`), `query` returns a list of payloads,
  `upsert(systemName, entityName, records)` resolves/auto-creates the entity then delegates to
  `upsertRecords(OntologyEntity, records)` (the shared core: infer uid from each payload, validate,
  queue one message), returning the batch uuid. The controller (`Api/OntologyDataApiController`) only
  enforces the config toggle + ACL, parses the request, and renders JSON.
- **INTERNAL-system entities** (system `external = false`; the ontology entity's `name` is an Oro
  entity class) have NO rows in `aaxis_ontology_data` — `read()`, `queryForFlow()` and
  `queryForFlowByAttribute()` branch to `Manager/OroEntityReader`, which selects from the Oro
  entity itself via DQL (no hydration).
  Payload = the entity's configured attributes that are switched ON (names are Oro field names,
  enforced by the entity form; an attribute switched OFF is left out of every read, search and
  write — all of them off reads nothing, never "every column"); NO attributes → every scalar column (`searchableFields()` exposes that resolved list —
  the entity_list serializer ships it as `readerAttributes`). RELATIONS read as the RELATED
  RECORDS (2026-12-23 — to-one used to be the bare id, to-many skipped): a to-one attribute the
  related object (null when unset; `{<id>: x}` when that record cannot be read), a to-many one
  (many-to-many / one-to-many, owner with a single identifier) the LIST of related objects
  (`[]` for none). `prepare()` keeps `IDENTITY(e.x)` for to-one and selects the owner id as
  `aaxis_owner_id` for to-many; `finish()` runs one lookup per relation attribute per read
  (`relatedRecords` by id IN / `relatedLists` by JOIN), chunked 1000 ids, then rebuilds each
  payload in the attributes' order. A related object = the target's own COLUMNS, identifier
  first, ONE level deep (its relations are not followed), minus `serialized_data` and
  credential-like names (`SENSITIVE`: password|salt|secret|token|credential|api_key|private_key —
  a Customer's owner is a User, whose hash and salt must not reach payloads). braskem7: 8,907
  customers with owner (User, 36 columns) + operation (CRMOperation) in 61ms. ⚠️ A flow / script
  that used a to-one attribute as a bare id must now read `.id`. The writer accepts the object
  back (it writes only its id); to-many attributes are READ-ONLY: `readByAttribute` refuses them,
  order-by falls back, the writer leaves them out. Date/datetime/time are formatted per Doctrine
  type (`Y-m-d` / ATOM / `H:i:s`). By-id compares the entity's `unique_attribute` column (a
  non-numeric id against an integer column is "not found", not a DB error); by-attribute
  (`readByAttribute`) compares any payload field's column and treats a value the column type
  cannot hold (SQLSTATE class 22) as "no match"; order_by must be a real field or it falls back
  to identifier order (same leniency as the jsonb path). A misconfigured entity (name not a
  managed class / no readable attribute / by-attribute on an unknown field) throws
  `internal_entity_unreadable` (422).
  WRITES: `upsertRecordsSync()` (flow writer steps) branches to `Manager/OroEntityWriter` —
  UPDATES of existing rows only (matched by the unique attribute; a missing/ambiguous row rejects
  the whole batch BEFORE anything is written; creating Oro entities generically is deliberately
  unsupported: required relations/ownership). A record writes payload keys ∩ the reader's field
  set minus identifier/unique columns — present keys written (null clears), absent left alone;
  to-one associations take the related id (`getReference`, numeric-cast); values coerced per
  Doctrine column type; ONE `flush()` per batch; only rows whose values actually differed count
  as changed (dates compare by value, scalars loosely). Events are recorded/closed exactly like
  the store path, and `prepareUpsertBatch(..., syncAttributes: false)` skips
  `syncFromRecords` — an 88-column payload must NOT materialize 88 configured attributes
  (`assertValid` still runs). The QUEUED path (`upsertRecords` — Add Data modal, REST API) throws
  `invalid_payload` for internal entities instead of silently storing rows nothing reads.
  Failures: `internal_entity_unwritable` (422).
  KNOWN GAPS: the paged `query()` endpoint and the Data View listing still read only
  `aaxis_ontology_data` (empty for internal entities). The DWL popup and the DWL Library read
  internal entities from the Oro table since 2026-11-24 (`Manager/EntityPayloadReader`).
- **The back-office "Add Data" modal reuses this**: `OntologyDataController::createAction` decodes the
  payload (JSON/CSV/XML), normalizes single-object-vs-array, and calls `upsertRecords()` — so the
  modal behaves exactly like the API (no Mode selector, no Unique Id field; the uid is inferred from
  the payload via the entity's `unique_attribute`). UI: `data-view-component.ts`. NOTE: for
  INTERNAL-system entities this queued path throws (see above) — only flow writer steps can write
  them.
- **The Data View's per-row "Update" action is the SAME modal**: `openAddData(record?)` — with a
  record it retitles to `update_title`, preloads system/entity from the row's `systemId`/`entityId`
  (added to `serialize()` for this; names alone are ambiguous across systems), replaces the entity
  options with just that entity, and sets `prop('disabled', true)` on both selects BEFORE Select2
  initialises (Select2 renders the disabled state from the source select; a disabled select still
  answers `.val()`, so the submit body is unaffected). The payload loads pretty-printed
  (`prettyJsonOrRaw`, format forced to json) and `addBaseline` holds that exact text: `updateAddState`
  keeps Submit disabled until the textarea DIFFERS from it, so reopening a record and closing cannot
  rewrite it. `disposeAddSelects()` clears the baseline so the next plain "+ Add Data" is ungated.
  Submitting is the ordinary upsert — the record gains a new version, and editing the unique id
  inside the payload writes a DIFFERENT record rather than renaming this one.
- **Attribute reconciliation + contract** (`Manager/OntologyAttributeReconciler`, called by
  `upsertRecords` before queueing, so it applies to both the API and the Add Data UI):
  - *Auto-create*: every attribute present in the written payloads but not yet defined on the entity
    is created as datatype `undefined`, not required. Nested object keys become dotted paths
    (`address.city`); scalars and JSON arrays are leaf attributes. An attribute **pre-declared as
    `object`** collapses its subtree — its nested keys are NOT created. (Done on the input payloads;
    cumulative over writes, so equivalent to scanning the merged stored payload. "unknown" =
    the existing `undefined` datatype.)
  - *Validation* (synchronous, 400 on failure): a record missing a **required** attribute is
    rejected; a value whose type differs from the attribute's declared datatype is rejected
    (datatype `undefined` accepts anything). Array-of-object fields validate **per element** (a path
    like `orders.headerData.VBAK_VKORG` resolves to one value per array element; required = present in
    ≥1 element). Type map: boolean→bool, number→int/float (strict — a numeric string is rejected),
    text/date/time/datetime→string, object→array.
- **Flow gating**: every entry point is gated on a named `OntologyFlow` via
  `OntologyDataApiManager::requireEnabledFlow()` — the REST API endpoints (read/upsert/query) use
  `OntologyFlow::NAME_REST_API` ("Ontology REST API"), the "Add Data" modal uses
  `OntologyFlow::NAME_MANUAL` ("Manual"). If that flow is **disabled**, the call fails (409
  `flow_disabled`); if it's missing entirely, 500 `flow_misconfigured`. Upserts stamp the flow's id
  on the queued message. The two flows are seeded by the data
  fixture `Migrations/Data/ORM/LoadOntologyFlows` (run `oro:migration:data:load`).
- **Auth**: routes are declared as `/api/...`; Oro's `RouteCollectionListener` prepends `/admin`, so
  they resolve under `/admin/api/...` and ride the **stateless OAuth `api_secured` firewall**
  (pattern `^/admin/api/(?!(rest|doc)…)`). `#[Acl]`/`isGranted` work as for a logged-in user; no CSRF.
  The API controller lives in `Api/` (NOT `Controller/`) so the back-office routing import
  (`prefix: /aaxis/ontology`) doesn't pick it up; it's registered via a no-prefix import in
  `routing.yml` and as a service in `controllers.yml`.
- **ACLs** (action capabilities, `acls.yml`): `aaxis_ontology_api_access_all` (read+upsert+query) and
  `aaxis_ontology_api_access_read` (read+query). Read/query need either; upsert needs `_all`.
  The flow-endpoint API adds `aaxis_ontology_api_access_flow`: a NON-PUBLIC Endpoint trigger needs
  `_flow` OR `_all` (public ones need nothing).
  Administrator gets `_all` via `Migrations/Data/ORM/LoadAaxisOntologyApiAdminPermissions`
  (run `oro:migration:data:load`).
- **Config** (System Config → Aaxis → Ontology → Data API; the bundle owns the `aaxis_ontology`
  "Ontology" level-2 menu group under CommonBundle's `aaxis` tab — pages Settings | Bucket |
  Flows | Data API | Flow API | Flow Elements, each a level-3 page whose fields sit in a
  `<page>_section` fieldset): per-endpoint enables
  (`api_read_enabled`/`api_upsert_enabled`/`api_query_enabled`, default off → disabled endpoint = 404),
  `api_auto_create` (upsert auto-creates unknown system/entity; read/query on unknown always error),
  `api_auto_create_unique_attribute` (default `id`), `api_query_max_page_size` (default 200).
- Disabled system/entity → error on every call. Query filters/orderBy are fully parameterized
  (attribute keys + values bound; operators/direction whitelisted) — never interpolate user input.

## System Configuration: retention + Bucket (CONFIG ONLY so far)

The Settings PAGE (Aaxis → Ontology → Settings; after Enabled) carries the retention settings.
`flow_execution_history_days` (30; empty/0 = 30) IS ENFORCED since 2026-11-18: it bounds the Events
page and drives the daily purge (see "Run index"). `flow_version_history_days` (365) and
`entity_version_history_days` (365) are still knobs awaiting their features. (The three archive booleans that briefly lived here —
flow/data "bucket archive after history days" and "allow UI view of archived data" — were REMOVED
by request before any logic consumed them.) Below them sits **DB Usage** — a read-only `ui_only` field (`Form/Type/DbUsageType`,
tagged form.type) listing `pg_total_relation_size` of aaxis_ontology_data/_data_history/_flow/
_flow_history/_flow_events/_flow_runs formatted kb/mb/gb ("flow execution history" = the flow EVENTS table;
missing tables render "—", never an error), plus each table's ROW estimate
(`pg_stat_user_tables.n_live_tup`, no scan). Both come from ONE live query per page render —
there is no cache. ⚠️ A DELETE never shrinks a PostgreSQL table: (auto)vacuum turns the space into
free space INSIDE the files, reused by new rows. So after a cleanup the rows drop while the size
stays; only "Compact tables" (VACUUM FULL, below) gives the space back to the disk. Its widget block lives in
`Resources/views/Form/fields.html.twig`, registered as a form theme via
`Resources/config/oro/twig.yml` (`bundles:` list — Oro's cumulative form-theme mechanism, same as
OroFormBundle's own; NOT app.yml, which has no precedent for twig config). A **Bucket** page
(priority 95, right after Settings) holds the S3-compatible connection for those features:
`use_bucket_for_entity_data` (bool, false — FIRST field: store entity data record content in the
bucket; replaced the short-lived `bucket_enabled`), `bucket_base_path` ('aaxis-ontology', the key
prefix bucket-stored data lands under — LAST field before the Test button, label key
`config.bucket.base_path.*`; it briefly lived on the Settings page), `bucket_endpoint_url` ('', a FULL scheme://host[:port]
URL like the DevTools Bucket Viewer's "Endpoint URL" — deliberately NOT the connector-style
server/port pair; the test action passes it as the tester's `server`, whose resolveHttpEndpoint
parses scheme/host/port and defaults the port from the scheme), `bucket_access_key`/`bucket_secret_key`
('', `OroEncodedPlaceholderPasswordType` with `resettable: true` — stored ENCRYPTED, so consumers
must decrypt via `SymmetricCrypterInterface` — service `oro_security.encoder.default`, the one
that form type encrypts with — unlike the connector configs' plain-text+mask scheme) and
`bucket_name` (''). The section ends with a **Test connection** button: a `ui_only`
`Form/Type/BucketTestType` field (constructor-less — Symfony's FormRegistry news up argument-free
types, no service registration) whose widget block mounts `bucket-config-test-component.ts`. The
component collects the section's CURRENT input values by config-form field name
(`[name$="[aaxis_ontology___bucket_<f>][value]"]` — unsaved edits are what gets tested) and POSTs
them to `Controller/OntologyConfigController::bucketTestAction`
(`aaxis_ontology_config_bucket_test`, exposed, CSRF, `AclAncestor('oro_config_system')`,
registered in controllers.yml with oro_config.global + oro_security.encoder.default subscriber
tags): untouched key inputs still hold the OroEncodedPlaceholderPasswordType placeholder (a run
of '*'), which the action resolves from the SAVED encrypted values before delegating to the SAME
`ConnectorTester` bucket arm as the connector popups (socket + SigV4 one-object list — the two
features share the tester so they cannot drift). Result lines reuse the connector view page's
`.aaxis-connector-test` styles. ⚠️ Pure-widget config fields (the test button, DB Usage) need
`resettable: false` in their options — without it the config FormFieldType wraps them in a
checked "Use Default" that DISABLES the widget (the button was unclickable until unchecked). Config-page labels/tooltips are `messages` domain
(`aaxis.ontology.config.general.*` / `.bucket.*`). The Bucket settings live on their own PAGE
(Aaxis → Ontology → Bucket) since the 2026-08 config restructure — the bucket-test component's
name-suffix selectors are unaffected (its fields render on that same page).

## Bucket flow-events backend (`use_bucket_for_flow_events`)

The events twin of the entity-data backend (toggle right after it on the Bucket page, default
OFF; same no-migration rule — DB rows stop being shown while it's on). Layout:
`{base_path}/flow-events/{yyyy}/{mm}/{dd}/{flow-id}-{run-uuid}/{YmdHis+micro}_{kind}_{rand}.json`
— DATE-FIRST so every listing is bounded to a day window and bucket browsing lands on "what ran
that day", one folder per RUN inside (a null flow id — bare consumer upserts — lands under `0-`).
THE FILENAME CARRIES THE EVENT'S MICRO-TIMESTAMP AND KIND on purpose: the one-row-per-run
aggregation (`BucketFlowEventStore::listRuns`) works from KEY LISTINGS ALONE — zero GETs. Since
v1_14 the Events page no longer calls it on every load: bucket runs are listed from the run index
(see "Run index"), and `listRuns` only feeds `aaxis:ontology:flow-runs:rebuild`. Object bodies (`{flowId, flowUuid, flowName, event, datetime, payload}`) are fetched only when
one run's popup opens (`runEvents`, scanning the run's started..finished day range since a
midnight-crossing run spans several day folders). Pieces: `Manager/BucketFlowEventStore` (client
gained `isConfigured()`/`isEnabledFor($toggle)`/`listPrefixes()`; `isEnabled()` stays the
entity-data toggle), the write branch in `Async/OntologyFlowEventProcessor` (constructor gained
the store — RESTART CONSUMERS), and the Events page: bucket rows of the index carry
`bucket: true` + `startedAtRaw`/`finishedAtRaw`, which runAction's `?bucket=1&flowId=&startedAt=&
finishedAt=` branch uses (event-component.ts sends it for bucket rows). The minutely
ABANDONED-DEBUG SWEEP reads the run index for both backends (the bucket's own key-listing sweep,
`staleDebugRuns`, was removed with v1_14). NOTE for probes: in CLI the BufferedMessageProducer has buffering DISABLED —
emits send straight to the DBAL queue (no kernel.terminate flush needed, and calling
flushBuffer() throws).

## Event triggers: Entity Change + Message Queue; Queue Message and Email (2026-12-24)

Two triggers start a flow from an EVENT instead of a schedule or a call, and a step puts messages
on the queue. Both triggers QUEUE the run (topic `aaxis_ontology_flow_trigger` →
`Async/OntologyFlowTriggerProcessor`, the same executor as Run Now; a flow switched off, deleted
or re-triggered since is skipped; a failed run is logged and ACKED — re-running half-written
changes could duplicate them; runs are NOT serialized, like Endpoint runs). Their trigger seeds
its VARIABLE (config `destination`, default `payload`; a DWL identifier, not flowUuid /
choiceResults — `FlowStepConfigRules::triggerVariableOk`) with the event: `initialContext()`'s
EVENT_TRIGGERS arm, also what Run Now / Debug type into their input dialog (Entity Change: the
change, prefilled with its shape; Message Queue: the body, JSON or plain text). Which flows each trigger
serves: `Manager/FlowTriggerWatchList` (DBAL: `type = flow AND enabled AND trigger_type = …`, the
trigger's config; Entity Change also resolved to an ENABLED entity of an ENABLED INTERNAL system →
`entityId` + `className`; a trigger without a topic / entity is left out), cached STATICALLY per
process for 10s (asked on every flush and every consumed message — a flow switched on is served
within that time; `reset()` for probes/tests).
- **Entity Change** (`entity_change`, `entityChangeSection`): Enabled | Name, System | Entity
  (INTERNAL systems only — `systemEntitySection(..., {internalOnly: true})`), On: Create / Update
  / Delete switches (`operations`, absent = all three, at least one) | Variable.
  `EventListener/EntityChangeTriggerListener` (doctrine onFlush/postFlush/onClear): onFlush
  captures the scheduled inserts / updates / deletes (a changed to-many collection = an update of
  its owner; subclasses of the watched class count) per object AND ontology entity, and reads
  `before` with `OroEntityReader::readByIdentifiers` (new — keyed by the entity's own identifier,
  chunked 1000) while the DB still holds it; postFlush reads `after` (inserts get their id there)
  and sends `{operation: create|update|delete, before, after, changed}` per listening flow —
  records as the entity reads them (switched-on attributes, relations as related records), null
  for a create's before / a delete's after, `changed` = the attributes whose JSON differs; an
  update that changes none of them sends NOTHING. Every failure is logged and swallowed: the
  user's flush must never break. A ROLLED-BACK flush triggers nothing — Oro's BufferedMessageProducer
  holds messages while a DB transaction is open (DbalTransactionWatcher) and drops them on
  rollback. Bulk writes of a watched entity read twice per flush and queue one run per change.
- **Message Queue** (`message_queue`, `messageQueueSection`; named "Message" / `message` until
  2026-12-24, before anything stored it): Enabled | Name, Queue (Any queue, or one of
  the app's) | Topic (= the message key; a datalist of every known topic, any text accepted) |
  Variable. `Async/MessageQueueTriggerExtension` (consumption extension, priority 100 — AFTER Oro's
  processor router at 128) looks at EVERY consumed message: topic (case-insensitive) + queue
  (client `default` or transport `oro.default`) → queues a run per watching flow with the body
  (JSON decoded, else the text). The message itself still goes to its own processor; one NOBODY
  processes is ACKED by the extension (Oro's router names `oro_message_queue.client.noop_message_processor`,
  whose status is REQUEUE for ever in prod and THROW in dev — `noop_status`). Redelivered
  messages do not trigger again. Oro still logs its "Message processor for … was not found"
  warning for such topics.
- **Queue Message** (`queue_message`, `queueMessageSection`, before Invoke PHP; "Send Message" / `send_message` until 2026-12-24): Name, Queue (default
  "Where Oro routes the topic") | Topic, the always-DWL Payload (DWL_FIELDS, no toggle).
  `Manager/FlowQueueMessageSender`: no queue → the app's producer (Oro routes the topic: its
  processors' queue, `default` for an unknown one); a queue → `DriverInterface::send` on that
  transport queue (`default` → `oro.default`, a name already carrying the prefix kept), with the
  topic + queue properties set like the router does. An object / list payload goes as JSON, a
  scalar as text. ⚠️ A topic nothing processes (and no Message Queue trigger watches) stays in the
  queue for ever in prod — Oro's own behaviour.
- **LOOP GUARD** (`Manager/FlowRunChain`, one shared service): the executor `enter()`s every
  non-inner run's flow id (and `leave()`s in its finally), the trigger processor `inherit()`s the
  chain the event came with; what a run causes carries `current()` on — the listener puts it in
  the trigger message, Queue Message stamps it as the message property `aaxis_ontology.flow_chain`,
  and `Async/FlowChainProducerMiddleware` (tag `oro_message_queue.middleware`) stamps every other
  message sent meanwhile (at send time: in the consumers at once, in a web request only when the
  buffer flushes — after the run, so those leave unstamped). A flow already in the chain is not
  triggered again, and a chain of 10 triggers nothing (`FlowRunChain::allows`). So a flow that
  writes the entity it listens to, or sends the message it watches, runs once per outside event.
- The editor's Queue / Topic suggestions: `aaxis_ontology_flow_mq_catalog` (GET, exposed,
  flow-view ACL; `Manager/MessageQueueCatalog` over Oro's TopicRegistry + TopicMetaRegistry +
  DestinationMetaRegistry) → `{queues: [{name, transport}], topics: [{name, queues,
  description}]}`, cached like the other catalogs (`mqCatalog()`).
- DEPLOY: new listener / extension / middleware / processor → container rebuild (dev does it on
  the next request) + `fos:js-routing:dump` + RESTART THE CONSUMERS. Verified on braskem7
  (2026-12-24): two temporary Message Queue flows on the live consumers — A ran once ("A got 1"), its
  re-send to its own topic did NOT start it again and was ACKED (nothing left in the queue), its
  message to queue `default` started B ("B got 1 from A"); Entity Change through a real flush of
  a temporary internal entity over `OntologyDwlScript` (rolled back): create / update (`changed:
  [name]`) / delete sent, an update of an unread field sent nothing, the owner arrived as the
  related User without password/salt, and the processor ran the flow on each.

## Flow concurrency (one instance at a time)

A flow's running state is **derived from two timestamps, not stored as a flag**:
`last_executed` is stamped when a run starts, `last_finished` when it ends — so
`OntologyFlow::isRunning()` is simply "started and `last_finished` hasn't caught up".

- **Both stamps go through `FlowDebugExecutor`** (`touchLastExecuted` / `touchLastFinished`), and the
  finish one lives in a **`finally`**: a run that throws must still release the state, or that flow
  would never be schedulable again. `debugWalk()` (the step debugger) stamps a finish on **every**
  call, not just the last step — nothing is executing server-side between debug steps, so a paused
  debug session must not look like a run in progress.
- **The guard is in `ScheduledFlowRunner`**: a due flow whose previous instance is still in flight is
  skipped with status `running`. That is the automatic path where overlap actually arises (the cron
  command fires every minute; a run that outlives its interval would otherwise be doubled up).
- ⚠️ **A dead run must not lock the flow forever.** A process killed mid-run (fatal, container
  restart, deploy) never stamps `last_finished`. `RUN_STALE_AFTER_SECONDS` (6h) is the cut-off after
  which the scheduler assumes the run died and proceeds. Any new caller that BLOCKS on `isRunning()`
  must apply the same cut-off — the entity method is deliberately raw state with no time policy.
- **Manual runs are deliberately NOT blocked** — Run Now / Debug from the editor are explicit user
  actions, and blocking them would make a stuck state undebuggable. If overlap must be prevented
  there too, that is a product decision, not an oversight.
- The Flows grid shows `Last finished`, rendering **"Running…"** while in flight (a blank cell would
  read as "never ran"). The `running` flag is computed in the controller's serializer, not stored.

## UI architecture (the part that trips people up)

Most pages (Systems, Entities, Flows, Events, Data View) are **NOT** standard Oro datagrids/forms.
They are TypeScript single-page components built on CommonBundle's reusable `DataGrid` +
`RecordFormModal` widgets, backed by **JSON endpoints** on the bundle's controllers. The Connector
page is the exception — it uses a normal Oro datagrid + server-side CRUD.

### Data View: deep link + version history dialog

- **No payload column** (removed 2026-11-18): the grid lists system, entity, unique id (+ hidden
  uuid/version) and updated; the record CONTENT is read through the per-row **Versions** action
  (full JSON, diff, search). The page's rows still carry `payload` — the Update action preloads
  it into the Add Data modal.
- **PAGED ON THE SERVER** (2026-12-16 — it was "super slow": the list shipped EVERY record with its
  payload and paged in the browser; on braskem7's 264k records that was a 305 MB answer, 2.5 GB
  of PHP memory and ~9s in the action alone, before the browser parsed it and re-sorted 264k
  rows on every page change). The grid runs in oro-common DataGrid's REMOTE mode (`source`):
  `fetchPage()` sends its `GridQuery` (page, page size, sort, filters; a datetime filter as the
  UTC interval of the local minute/day) as JSON in `GET /data-view/api/list?q=` and gets
  `{records, total, page, systems, entities}` — ONE page. Server: `Manager/DataViewQuery` (pure:
  `parse()` normalizes leniently — unknown columns/operators dropped, page size ≤ 200; `condition()`
  / `orderBy()` render bound SQL; `matches()` / `compare()` are the PHP mirror) and
  `Manager/DataViewLister` (runs it). Steps: system/entity NAME filters → entity ids on the small
  entity table, then `count(*)` and `ORDER BY … LIMIT/OFFSET` on `aaxis_ontology_data d` with
  `d.entity_id IN (…)` (joins only when SORTING by a name), then the page's payloads by id —
  never in the page query, or PostgreSQL computes `payload::text` for every row the OFFSET skips or
  the sort weighs (630ms → 20ms for a deep page). Payloads are PostgreSQL's own JSON text (exact
  numbers; the Update form re-indents textually). A page past the end serves the last one (the
  answer's `page`). Sort ties follow the default order (`updated_at DESC, id DESC`), as the
  client's stable sort did. Text sorts IGNORE CASE (`ORDER BY lower(…)`) like the client did —
  and so they look the same everywhere: braskem7's Alpine (musl) PostgreSQL collates en_US like
  plain bytes, which put "ListSummary" before "classification-of-batch" (the client's natural
  "item2 < item10" order is gone, though). Operators keep the client's meaning (text ignores
  case — `strpos` / `left()` / `right()`, no LIKE, so nothing to escape; a non-number number
  filter filters nothing; an unreadable date matches nothing). BUCKET-backed entities
  (`EntityStorage`) are listed from the bucket (GETs, as before), filtered in PHP and MERGED with
  the table's first page × size rows; that path orders the lowercased text BY BYTE
  (`COLLATE "C"` = strcmp of mb_strtolower) so both sides agree.
  INDEXES (v1_22, `Migrations/Schema/DataTableIndexes`, installer at v1_22): `(updated_at, id)`
  REPLACES `(updated_at)` — batch writes stamp thousands of records with the same SECOND, and
  sorting each such group by id cost 53ms per page of a big entity (0.05ms now) —
  `(entity_id, updated_at, id)` and the EXPRESSION index `lower(unique_id)` (raw SQL — Doctrine
  cannot describe it, and the mapping does not; serves Unique Id equals, 97ms → 0.7ms, and the
  Unique Id sort). Validated on braskem7: 30 query shapes gave the same totals, pages and row
  order as a full-table PHP pass, all under 200ms (most under 25ms); the action answers a page in
  30-70ms (73 MB peak, vs 9s / 2.5 GB / 305 MB before).
- **Cross-page deep links** follow one pattern: source grid action → `routing.generate(<page route>)`
  + a `?<key>=<name>` query → target page calls `grid.setFilter()` once after its first load
  (the server-paged Data View: before its grid mounts).
  Systems → Entities uses `?system=` (filters `systemName`); Entities → Data View uses `?entity=`;
  Flows → Events uses `?flow=<flow name>` (filters `flowName`, equals — the Flows grid's "View
  events" action, `fa-external-link` like the Events page's own "View flow"; 2026-11-25, which
  also EXPOSED the `aaxis_ontology_events` page route). Events also takes `?uuid=` (one run).
  **URL state** (2026-11-24): every list grid (Systems, Entities, Flows, Events, Data View) is built
  with DataGrid `urlState: true`, so its sort + filters live in the URL (`sort=`, `f.<column>=`) and
  survive a refresh. The deep-link parameter is therefore ONE-SHOT: `takeQueryParam()`
  (component-support) reads it and DROPS it from the URL before `setFilter()` writes the grid's own
  `f.<column>` — otherwise a refresh would re-apply a filter the user had cleared. (Connectors is
  an Oro datagrid, which keeps its own state.)
  ⚠️ Both target routes are **page** routes that now carry `options: ['expose' => true]` purely
  because TypeScript generates their URLs — page routes normally don't need it, which is exactly how
  this was missed the first time (runtime `The route "…" does not exist.`, nothing caught at build).
  Re-run `fos:js-routing:dump` after adding one.
- **Entities grid actions** (2026-11-25): AT MOST THREE icons per row — `data` (View data records,
  `fa-external-link` like the Events page's "View flow"), `edit` (canUpdate) and `more`, a ⋮
  dropdown (oro-common's `GridAction.menu`) holding `dwl` (badge), `purge` (labelled
  **Clean-up**, eraser, disabled with nothing stored) and `delete` (both canDelete). `onAction`
  receives the CHILD keys exactly as before. Test helper `FakeGrid.action(key)` searches menus.
- **Entities → Data View**: the Entities grid's `data` action (fa-external-link, the first icon)
  navigates to `aaxis_ontology_data_view?entity=<name>`, and the page turns that into the grid's
  `entity` column filter via the widget's `setFilter()`. It passes the entity **`name`**, not
  `displayName` or the id, because that is exactly what the Data View's `entity` column holds
  (`OntologyDataController` serializes `getEntity()?->getName()`); the filter is a plain `equals`, so
  the user can see and clear it. Set BEFORE the grid mounts (remote mode: the very first page
  request is already the filtered one); `takeQueryParam()` drops `?entity=`, so Refresh — and a
  page reload — won't re-impose a filter the user cleared.
- **Version dialog** (`renderVersions`): the picker is an **editable text box holding only the
  current selection**, not a `<select>` of every version — the option list would grow without bound
  with a record's history. Jumping is done by typing a version number (a leading `v` is tolerated) or
  a uuid (full, or a prefix that is unique) and pressing Enter; `findVersion()` resolves it, an
  unmatched query shows an inline error and blur restores the current label so a half-typed query is
  never left on screen. A `/ N` total sits next to the box. Below it a **range slider** — rendered
  only when there is more than one version — has one stop per version, **oldest on the left** (the
  `versions` array is newest-first, hence the `toIndex`/`toSlider` mirroring). It is a POSITION
  picker, not a progress bar: the track is one flat colour end to end (hence overriding
  `-moz-range-progress` and NOT using `accent-color`, both of which fill up to the thumb), with a
  tick per version drawn by a repeating gradient whose `--tick-gap` JS sets inline (`100% / steps`,
  since the count is per record). Box and slider are two views of one `selectedIndex` — everything
  goes through `select()`, so they can't drift.
  Search + prev/next live in the **bottom row next to Copy** (`.aaxis-json-footer--tools`), since
  both act on the JSON above them, preceded by a **Full view ⇄ Diff only** switch
  (`data-role="diff-only"`) and followed by a **Wrap lines** switch (`data-role="wrap-lines"`,
  2026-11-25): the pane gets `is-wrapped` (`white-space: pre-wrap` + `overflow-wrap: anywhere`,
  so an unbroken uuid/base64 breaks too) instead of the horizontal scrollbar. A VIEWING
  preference remembered in localStorage (`aaxis.ontology.dataView.wrapLines`, '1'/'0'; refused
  storage = off), default OFF; toggling re-scrolls the current search match into view.
- **Diff only** reuses the normal diff renderer on a PRUNED pair of snapshots (`pruneToDiff()`)
  rather than filtering the rendered lines — a changed object/array is wrapped in ONE highlight span
  covering many lines, so line filtering would emit unbalanced HTML. Objects prune key by key and
  ARRAYS element by element, both recursively (a change deep inside one element keeps only that
  element, pruned to its changed attributes; kept pairs stay index-aligned between the two sides
  so the renderer matches them up) — the trade-off being a diff-only array is COMPACTED, so
  element POSITIONS are only exact in the full view. Scalars/type-mismatches are kept whole. Copy
  follows what is on screen. The OLDEST version shows its complete payload in BOTH modes with no
  change markers (everything is "new" in v1 — highlighting the whole document would be noise); a
  no-change version shows a muted note instead of an empty pane.
- **Erase / "Clean-up"** (Entities grid ⋮ menu since 2026-11-25 — labelled Clean-up, dialog
  "Clean-up records"; the destructive button still says "Erase N records"; 2026-11-18 — it used to erase
  everything after a plain confirm) opens `widgets/erase-records.ts` (`EraseRecordsDialog`): ALL
  records, or those whose attribute matches ONE comparison. The attribute select lists the unique
  attribute first, then the configured attributes. The comparisons are = ≠ < ≤ > ≥, contains /
  does not contain, matches / does not match (wildcards) and is empty / is not empty. The
  selection is COUNTED on every change (a typed value after 350ms; stale answers dropped by a
  generation counter), the Erase button names the count, and **Show preview** pages through the
  selected records (10 per page; unique id, version, updated, one-line payload). While the
  preview is open, its request also carries the count. The action is disabled with no records
  AND for internal-system entities (their `recordCount` is the Oro table's size, and that table is
  never erased from here).
  - Semantics live in ONE pure class, `Manager/RecordFilter`: `parse()` validates (422 messages)
    and `sql()` renders a predicate over a jsonb column, binding the path (dotted, split in SQL by
    `string_to_array`, read with `#>>`) and the value. `matches()` is the PHP mirror for
    bucket-backed entities. Highlights:
    - ne / not_contains / not_matches are NEGATIONS, so they also select records WITHOUT the
      attribute;
    - < ≤ > ≥ are numeric when the value is a number (non-numeric records never match), otherwise
      byte-order text (`COLLATE "C"` ↔ strcmp);
    - contains / matches ignore case; matches covers the WHOLE text (`*` = any run, `?` = one),
      with LIKE's own `%`/`_`/`\` escaped first.
  - Validated on braskem7's real data (2.9k payloads): 32 filters covering every operator,
    nested and list-index paths, literal %/_ and missing attributes selected identical records in
    SQL and PHP. The filtered DELETE pair ran in a rolled-back transaction and removed exactly the
    matching records and their history.
  - `Manager/EntityRecordEraser` does count / preview / erase. A bucket-backed entity (external,
    per `EntityStorage::bucketBacked`) is counted, previewed and filter-erased on the BUCKET:
    `listLatest` + `RecordFilter::matches`, then `BucketEntityDataStore::eraseRecords` drops each
    live object and its whole history prefix. Every other entity uses `aaxis_ontology_data`; the
    filtered erase runs history first (`DELETE … USING aaxis_ontology_data d` on the matching
    live rows — the qualified `d.payload` matters, the history table has its own `payload`),
    then the rows, in one transaction. Erasing ALL keeps the old behaviour: both stores, the bucket
    whenever it is enabled (or backs the entity) even for Always DB entities.
  - Endpoints:
    - `GET /entities/api/{id}/erase/preview` (`aaxis_ontology_entity_erase_preview`): entity VIEW
      + `OntologyData` VIEW, because it shows content. Query `mode`, `attribute`, `operator`,
      `value`, plus `rows=1&page&pageSize` (≤ 50) for a page; without `rows` it is a count only.
    - `POST /entities/api/{id}/records/erase` (`aaxis_ontology_entity_erase_records`, CSRF):
      `OntologyData` DELETE on top of entity VIEW, since the entity survives this is a data delete.
      JSON body = the selection.
    - The old `DELETE /entities/api/{id}/records` route is gone. Run `fos:js-routing:dump`.
  - Flow execution events are deliberately NOT touched — they log what the flows did.
- **Entity form** (`RecordFormModal`, 840px): row 1 System | Name (50/50; Name turns into an
  Oro-entity combobox for internal systems, same row/width); row 2 Unique attribute | Enabled |
  Storage (50/15/35; a select, see "Bucket entity-data backend"; switches sit on the inputs'
  line — an oro-common behaviour); then the attributes collection with
  `fill: true`, so ONLY its rows scroll while the fields above, the "Attributes" title and the
  Add attribute button stay in view (oro-common ≥ the release carrying `FormField.fill`).
- **INTERNAL entities MIRROR their Oro entity** (2026-12-23): picking the Oro entity class loads
  EVERY readable field as an attribute (`mirrorOroEntity`; datatype mapped, required false — the
  server still forces the unique one) and the attribute list is READ-ONLY (oro-common collection
  `readonly`: text cells over hidden carriers, no Add, rows only removable) with a
  **Refresh from entity** button (collection `reload`) → `refreshAttributes()`: re-reads the Oro
  entity past the cache, keeps the rows whose field still exists (datatype as the entity says
  now), drops the vanished ones and appends the readable fields the form has NOT decided on yet.
  Refresh answers `{rows, message}` (oro-common `ReloadResult`): "N new attribute(s) found" or
  "No new attributes found" (+ "N … removed") shown beside the button, and the rows it added stay
  light green (`rowClass` → `aaxis-rfm__collection-row--new`, `formAdded`) until submit.
  Each row has an **Enabled** switch (2026-12-23 — relations read as whole records, and some are
  big: on braskem7's Customer, 50 records weigh 983 KB, `users` 433 KB of it, `salesRepresentatives`
  211 KB, `addresses` 159 KB): the column stays a real switch in the readonly list (oro-common
  `editable`), a row switched off is muted (`dimsRow`) and its attribute is left out of every
  read (`OroEntityReader::payloadFields`, so `readerAttributes`, the export checklist, the flow
  reader's pickers and the writer follow), yet stays listed — unlike Remove, which hides it. The
  unique attribute is always on: its switch is locked (`disabledWhen`), a new unique pick turns
  its row on, and the server forces it (and every external attribute) on. Saved as
  `OntologyEntityAttribute::enabled`; Refresh keeps each row's switch, new rows come in on.
  WAITS + REFUSALS (2026-12-23): the form OPENS AT ONCE — an internal entity's edit used to wait
  for the Oro entity list + its fields before opening — and says what it waits for with
  oro-common's `busy()` veil: `loading_entity` (opening), `loading_entities` (OroCommerce picked),
  `loading_attributes` (an entity picked), only when a request is actually needed
  (`internalDataPending`; the lists are cached). A failed read is told in the form's error box
  (`oro_entities_load_error` / `oro_fields_load_error`) and NOT cached — the old code quietly
  cached `[]` and showed an empty list. The Name list leaves out the Oro entities the system
  already has (`entityOptions(current, systemId)`; the edited entity's own one stays —
  `formEntityId`), and `save()` refuses a name the system already has before any request
  (`name_taken`; the server's 422 `name_unique` stays). Grid reloads show `setFetching`, the
  delete button spins while it waits.
  "Decided on" = `formKnown`: the entity's attributes + its `hiddenAttributes` (v1_23, JSONB list
  on `aaxis_ontology_entity`; `OntologyEntity::setHiddenAttributes` keeps distinct non-empty
  names) — set to the whole readable list on a fresh pick or a Refresh. Saving sends
  `hiddenAttributes = formKnown − rows`, so a removed field stays out across sessions while a
  field CREATED in Oro later comes in on the next Refresh (external entities always save `[]`).
  The Unique attribute is a select of the entity's UNIQUE fields (`OroEntityDefinition::
  uniqueFields`: identifier, `unique` column mappings, single-column unique constraints by
  column or field, unique one-to-one join columns), defaulting to the first (the identifier);
  the server refuses another (`unique_attribute_not_unique`) unless the entity already had that
  value (saved before the rule), and the form keeps showing such a value. Storage stays disabled
  (the records are the Oro table). Everything about the Oro class comes from
  `Manager/OroEntityDefinition` (built per call by the controller; `fieldOptions` / `readableFields`
  — what `OroEntityReader` can read: columns, single-join to-one links and to-many relations;
  serialized extend fields are left out; each field's DATATYPE comes from its Doctrine mapping
  (`datatypeOf`: a column by its type, a to-one relation `object`, a to-many one `array` — the new
  `OntologyEntityAttribute::TYPE_ARRAY`, a JSON list, validated with `array_is_list` and, like
  `object`, never expanded by the reconciler; Oro's type name only as the fallback — `undefined`
  was showing for every relation, `guid` and `money_value`) / `uniqueFields` /
  `hasModifiedField` = a datetime
  `updatedAt`), served together by `aaxis_ontology_entity_oro_fields` as `{fields, readable,
  unique, modified}`. Probed on braskem7: Product → 38 readable of 78 fields (before to-many counted), unique `id` (+ its
  one-to-one `primaryUnitPrecision`); User → `id`, `username`, `email`.
- **Export…** (2026-12-23, button before "+ Entity", shown with `aaxis_ontology_data_view`):
  `widgets/export-records.ts` (`ExportRecordsDialog`, over the page's loaded entities): System
  (optional, focused on open — the entity list opens only when ITS box gets the focus) | Entity
  (type-to-filter, picks on pointerdown, Enter takes the first match) on one row; selects get a
  drawn arrow inset from the border (`aaxis-select-arrow` mixin, also the playground's System); the entity's `readerAttributes` as a checklist — the unique attribute first, checked and
  locked — with Select all / none (Export needs ONE besides the unique id); format JSON / CSV /
  Excel (.xlsx) on the row BELOW the Records row (which gets the full width): all | max rows (the
  N most recently changed) | changed after (a LOCAL datetime-local sent as UTC ISO; disabled for
  an entity without `canFilterModified`, which the list serializes). The date APPLIES ON OK (or
  Enter) and reverts on Cancel (or Escape, which then does not close the dialog): `since` is the
  confirmed value the count and the export use; OK / Cancel show while the box differs, and
  Export stays disabled meanwhile (`since_pending`). The count line above Cancel / Export
  follows every change (`aaxis_ontology_entity_export_count`, typed values debounced 350ms,
  stale answers dropped by generation). Export: where `showSaveFilePicker` exists the save
  dialog opens ON THE CLICK (it needs the user gesture) and the answer is streamed chunk by
  chunk into the file; elsewhere it is collected into a Blob and downloaded under the name of
  the response's Content-Disposition; a progress line counts the bytes. Server:
  `POST /entities/api/{id}/export` (`aaxis_ontology_entity_export`, CSRF, entity VIEW +
  `OntologyData` VIEW) validates BEFORE streaming (422 `{message}`) and answers a
  `StreamedResponse` attachment `<entity | Oro short class>_<UTC Ymd-His>.<ext>` with
  `X-Accel-Buffering: no`. `Manager/EntityRecordExporter`: parse (attributes ⊂ the entity's
  readable ones, unique first then the entity's order; limit ≥ 1 XOR since), count, read MOST
  RECENTLY CHANGED first — table records in KEYSET batches of 500 over `(entity_id, updated_at,
  id)` (`(updated_at, id) < (:lastAt, :lastId)`), internal ones via `OroEntityReader::readRecent`
  / `countRecent` (`updatedAt DESC` then identifier DESC; `since` refused without updatedAt),
  bucket ones listed + filtered + sorted in PHP — and write JSON (a list, one record per line),
  CSV (header + `fputcsv`, booleans true/false) or XLSX (OpenSpout, spooled to a temp file then
  copied; cells over Excel's 32767 characters cut). `Manager/PayloadProjection` keeps the chosen
  attributes: dotted paths go through objects and INTO each element of a list; `project()` keeps
  the shape (JSON), `cell()` one value per column (objects/lists as JSON text). braskem7:
  digibee-orders (30k records, 5 attributes) → JSON 1.3s / 5.2 MB, CSV 0.8s, XLSX 1.7s.

### DWL Library page (2026-11-24; "Data Playground" until 2026-12-24)

Renamed 2026-12-24 — the page is meant to become a LIBRARY of DWL code that flows load later.
Renamed with it: route `aaxis_ontology_dwl_library` + path `/dwl-library` (was
`aaxis_ontology_data_playground`, `/data-playground`; no redirect), the API paths
`/dwl-library/api/…` (route names `aaxis_ontology_dwl_script_*` unchanged), the controller, the
twig folder, the component (`DwlLibraryComponent`, jsmodule `dwl-library-component`), the menu
and feature entries, the translation root `aaxis.ontology.dwl_library.*` and the CSS prefix
`aaxis-dwl-lib`. The data model was already named after scripts and is unchanged:
`OntologyDwlScript` / `aaxis_ontology_dwl_script` / ACLs `aaxis_ontology_dwl_script_*`. The
Entities grid's `dwl` popup (`widgets/dwl-playground.ts`, "DWL playground") is a different
feature and keeps its name.

`aaxis_ontology_dwl_library` (`/dwl-library`, menu after Data View, position 70) =
`DwlLibrary/index.html.twig` + `dwl-library-component.ts` + `Controller/
OntologyDwlLibraryController` + `Manager/DwlScriptManager` + `Manager/DwlInputs`. Saved scripts
left (~20%: filter, New, own + public ones — globe, owner name). Right:
- LIST rows: the API collection's PADLOCK before the name (oro-tools `api-collection`: red
  `fa-lock` = private, green `fa-unlock-alt is-public` = public; the open row follows the Public
  switch before it is saved — an indicator here, not a toggle), the unsaved dot, the owner of
  someone else's script, and a TRASH (`script-item-delete`) on the user's OWN saved scripts only
  (with delete permission; shown on hover / focus / the open row). Rows are `div[role=option]`
  (a button cannot hold the trash button): Enter/Space open them. Deleting the open script gives
  way to a new draft; deleting another leaves the open one alone.
- TOP ROW: Public switch · name · the INPUTS · Save (owner; a SPINNER `data-role=saving` +
  `aria-busy` while its request runs, also on "Save a copy") or "Save a copy" (others' public
  script; the "by <owner> — read-only" line sits under the row).
  Each input is a CHIP `variable ← entity · records` (red `is-invalid` while it cannot run). A
  chip — or "Add input" — opens its DROPDOWN (`input-menu`): the variable name, then a
  type-to-filter entity list grouped by system (pick on pointerdown, Enter takes the first match),
  plus Remove / Done. Escape, Done or an outside pointerdown close it; an input left WITHOUT an
  entity is dropped.
- the always-DWL code (`createDwlField` fixed);
- the RESULT ROW: status (`100 of 6,236 rows shown · orders: 6,236 records · …`) · Max rows
  (checkbox + number) · Run · **Save as…**, over the read-only result.
- ⚠️ MAX ROWS CUTS THE OUTPUT, NEVER THE READ (2026-11-24 — it first capped every input, so a
  10k-record entity reached the script as 100 records): every input is read IN FULL, and a LIST
  result keeps its first N rows (`cutRows()`; the rows CSV/XML would write). An object or a single
  value is a result of its own and is shown whole (`output: null`). The Entities `dwl` popup's
  "Limit rows" is different on purpose: there it SAMPLES the input.
There is NO format selector: the script's own `output` header decides it (server-side
`DwlOutputFormatter`, as in the Entities popup).
- The input dropdown (2026-12-23) has an optional **System** select (native, `no-uniform`)
  before the entity filter: "All systems" or one of the systems the entities belong to, which
  narrows the list; the choice is kept for the next input while the page is open
  (`menuSystem`).
- INPUTS (`DwlInputs`, shared by run and save): a list of ≤ 10 `{entityId, name}`. The name must
  be a DWL variable — `[A-Za-z_]\w*`, ≤ 64, NOT one of the lexer's keywords (case-insensitive;
  `DwlInputs::KEYWORDS` mirrors `Dwl/Language/Lexer::KEYWORDS`, and the page's `DWL_KEYWORDS`
  mirrors that — keep the three in step) — and unique; the same entity may be read twice under
  two names. Refusals: `inputs_invalid`, `input_name_invalid`, `input_name_duplicate`,
  `entity_missing`. Page naming: an input is named after its ENTITY (`inputNameFor`: an Oro class
  keeps its short name `…\\Entity\\Product` → `Product`, non-word → `_`, a leading digit gets `_`, a
  keyword gets a trailing `_`, unique `_2`…), and a page-chosen name follows a re-picked entity
  until the user types their own. A new script opens with the pass-through `output application/json
  --- payload`; while it is UNTOUCHED and there is exactly one input, it follows that input's name
  (`followPassThrough`) — the user's own code is never rewritten.
- VISIBILITY: private unless `is_public`; the list = own OR public (`DwlScriptManager::visibleTo`).
  Only the OWNER changes/deletes (`OntologyDwlScript::isOwnedBy`, 403 `not_owner`); somebody
  else's PRIVATE script answers 404 (existence not leaked). "Save a copy" = a create with
  `<name> (copy)` / `(copy N)`, private.
- METADATA: the inputs and max rows are saved with the script as DEFAULTS (they count as changes).
  The run itself takes the CURRENT picks:
  `POST /dwl-library/api/run {script, inputs?, limit?}` →
  `{success, result: <rendered text>, format, mime, extension, inputs: [{name, records}],
  output: {rows, shown, truncated} | null}`.
- RUN = the Entities `dwl` popup's rules: `Manager/EntityPayloadReader` (EXTRACTED from
  OntologyEntityController, which now builds one per call from its current services — so its
  tests, which swap the bucket store mid-test, did not change) reads/counts each input (bucket-backed
  entities from the bucket), `DwlScriptGuard` screens, inputs need `OntologyData` VIEW (403), each
  input is bound under its name (no inputs = no bindings), a refused input list is a 422
  `{success: false, error}`, script errors are `{success: false, error, inputs}` 200.
- SAVE AS…: the last result's text, named `<script name>.<extension>` (filename-unsafe characters →
  `_`). It uses `window.showSaveFilePicker` (File System Access API, Chromium) when present — a
  cancel (AbortError) is silent — else a Blob download.
- ACLs (entity, no ownership — None/System): `aaxis_ontology_dwl_script_view` (page, list, run),
  `_create`, `_update` (EDIT), `_delete`. Routes `aaxis_ontology_dwl_script_list|create|update|delete|
  run` (all exposed + in features.yml). The chips' record counts reuse `aaxis_ontology_entity_dwl_count`
  (cached per entity on the page).
- PAGE: `?script=<id>` follows the selection (read in initialize BEFORE the first draft renders —
  showing a draft rewrites the URL); unsaved changes are guarded (switch → discard dialog;
  beforeunload; `openLink:before`); a result older than script/inputs/max rows greys (`is-stale`;
  the output's background needs `.form-control[readonly]` specificity to beat Oro's grey);
  Ctrl/⌘+Enter runs, Ctrl/⌘+S saves.
- MIGRATIONS: v1_16 creates the table from `DwlScriptTable` (the FINAL shape). The first, never
  released shape (single `entity_id` FK + `render`) only ever existed on braskem7: v1_17 adds
  `inputs` and copies `entity_id` into `[{entityId, name: payload}]`, v1_18 drops `entity_id` (FK,
  index) and `render`. Both are no-ops on a table v1_16 created in the final shape.
- ⚠️ DEPLOY GOTCHA (hit here): after `oro:migration:load` the new entity had NO `oro_entity_config`
  row (the migration's config update ran on stale metadata) and then `oro:translation:load` failed
  with "Entity … OntologyDwlScript is not configurable". Fix: `oro:entity-config:update` +
  `oro:entity-config:cache:clear` (NOT cache:clear), then reload/dump the translations. Run the
  same two after any mapping change of this entity.

### DWL playground (Entities grid → `dwl` badge action)

A DataWeave scratchpad over one entity's stored records, modelled on the official DataWeave
playground. Pieces:

- **Action**: the first entry of the Entities grid's ⋮ menu, rendered as a text pill via the
  widget's `GridAction.badge` (see `../CommonBundle/CLAUDE.md`). It needs no
  extra ACL — the playground only evaluates, never writes, so entity VIEW (which the page already
  requires) is enough.
- **UI**: `Resources/js-src/app/widgets/dwl-playground.ts` — a plain class (NOT a page component, so
  it is **not** in `jsmodules.yml`; `entity-component.ts` imports it relatively and webpack bundles
  it). Two panes, script + read-only Result, in a `Dialog` opened with `movable: true` and a
  `bodyClass` the bundle's `.aaxis-dwl` SCSS turns into a flex column, so the dialog's resize handle
  grows the textareas instead of scrolling the body. Close is ✕ / Escape / backdrop (all from
  `Dialog`).
- **Row limit + total**: the limit box is followed by a `/ N total records` label, filled on open by
  `GET /entities/api/{id}/dwl/count` (`aaxis_ontology_entity_dwl_count`, exposed, same permission pair
  as the run) and refreshed from every run's `total`, so the cap can be judged against the real volume
  before running. Both endpoints go through `dwlPayloadTotal()` → `Manager/EntityPayloadReader`
  (shared with the DWL Library), which reads and counts like a flow's Entity Read: INTERNAL
  entities from the Oro table (`OroEntityReader::readAll`, `COUNT` on the class — they read nothing
  before 2026-11-24, the gap the user hit), bucket-backed ones from the bucket, the rest from
  `aaxis_ontology_data`. An internal entity whose name is no readable Oro class fails the RUN like a
  script error (200 `{success: false, error}`), never a 500. A failed count blanks the label and
  never blocks running.
- **Deliberately not live**: nothing runs until **Run** is pressed. The pane remembers the
  script+limit signature of the last run and greys the Result out (`.is-stale`, light grey) as soon
  as either drifts — so a shown result is never mistaken for the current script's output. The limit
  is part of the signature, not just the script: changing it invalidates the result for the same
  reason.
- **Endpoint**: `POST /entities/api/{id}/dwl` (`aaxis_ontology_entity_dwl`, exposed, CSRF, entity
  VIEW **plus an explicit `OntologyData` VIEW check** — the response carries record *content*, so
  metadata-only access must not be enough). Body `{script, limit}`; `limit` null/0 = the user opted
  out of the cap (default 100).
  Payloads are read with a **DQL projection of the payload column only** — no entity hydration, since
  an uncapped run can span the whole table. The script gets exactly **one** binding, `payload` (the
  list of record payloads); no extra variables, matching the request.
- **Script errors are results, not HTTP errors**: a parse/runtime failure returns `200` with
  `{success: false, error}` and the playground shows it in the Result pane (`.is-error`).
- **Output format**: `Manager/DwlOutputFormatter` reads the `output <mime>` directive from the
  script **header only** (text before `---`, so a `---` or the word "output" inside the body can't
  fool it) and renders json / xml / csv / text; anything unrecognised falls back to JSON, matching
  the engine's tolerance of header-less scripts. The server returns the resolved
  `format`/`mime`/`extension`, and **Export** saves the last run's text verbatim as a client-side
  Blob with that extension — so screen and file always agree. (`DwlTransformer` parses the header
  but returns plain PHP, which is why the directive is re-read here.)
- **Engine boundary**: the playground only calls `DwlTransformer::transform()/validate()`. Everything
  under `Dwl/` is the imported DataWeave engine — treat it as a dependency.

⚠️ **`dw::Runtime::props()` is an environment-disclosure sink.** The engine implements it as
`foreach (getenv() as ...)` (`Dwl/Runtime/StandardLibrary.php`), so a script typed in the playground
could return the whole process environment — and Export would save it. Deployments that pass secrets
as real env vars (compose `environment:`, k8s env, ECS task definitions) would leak a DB DSN /
`APP_SECRET` to anyone who can open the playground; braskem7 today loads secrets from `.env-app`
without `putenv()`, so only PHP build vars are visible there — **do not rely on that.**
`Manager/DwlScriptGuard` therefore screens every playground script and refuses `props`:
- It matches on the **parsed AST**, not the text — the parser normalizes `dw :: Runtime`,
  `dw::/*c*/Runtime` and a newline-split path all to `dw::Runtime`, so a regex would be bypassable.
  It rejects a `ModuleRef` of `dw::Runtime::props` and an `ImportDirective` from `dw::Runtime` that
  is `import *` or names `props`. `dw::Runtime::fail` stays usable; `props` as an object key or
  inside a string is untouched.
- An unparseable script passes the guard on purpose, so the user sees the engine's real parse error
  rather than a guard message about it.
- The refusal is returned as the endpoint's normal `{success: false, error}` 200, so it renders in the
  Result pane like any other script error.
- The rest of the standard library was audited and is pure data manipulation — `getenv()` is its only
  such sink, which is why denying one member is sufficient. **Re-audit if `Dwl/` gains modules.**
  `read(text)` (default application/dw) PARSES text but never evaluates it — non-literal input is
  refused (`Codec/DwCodec`) — so a `props()` call hidden in a string or a record cannot bypass the
  guard. Keep it that way.
- The flow-editor's DWL path is NOT screened: it sits behind an EDIT-level capability, a different
  trust level. Optional future hardening: give the playground its own action ACL (`acls.yml` +
  an admin-grant data migration + gating the badge in twig) so script execution is a capability
  distinct from reading data — a permissions-model decision, deliberately not taken unilaterally.

### Connector config & secrets

The connector's JSON config is **never typed by hand**: the form textarea is read-only (attr set in
`OntologyConnectorType`) and `connector-config-component.ts` (attached by a page-component div in
`Connector/update.html.twig`, options = the type/config field DOM ids) adds a **"Configure…"
button** that opens a type-specific `RecordFormModal` popup and writes the resulting JSON back into
the textarea. The component **hides the mapped textarea** (it still carries the submitted value)
and shows a display-only twin whose JSON is re-masked client-side — so a secret typed in the popup
never appears readable on the page either, even before saving. The client mirror of the secret-key
rules lives in the component (`SECRET_KEYS`/`SECRET_SUFFIXES`) — **keep it in sync with the PHP
service**. Per-type shapes (also in the entity docblock):

- `file_system` → `{base_path}` (required)
- `sftp` → `{server, port (default 22), user, auth: none|password|key, password?, key?}`
- `rest_api` → `{server, port?, headers{}, auth: none|headers|oauth, auth_headers{}?,
  oauth: {path, headers{}, body{}}?}` (headers are `{name: value}` objects, edited as key/value
  rows; the OAuth token path is a required textbox and the body/headers pair renders as two tabs —
  "OAuth body" first — via the widget's `tabGroup`)
- `bucket` → `{server, port?, access_key, secret_key, bucket_name}` — S3-compatible object storage
  (OCI Object Storage, AWS S3, MinIO). `server` is the endpoint HOST, not a bucket URL (OCI:
  `<namespace>.compat.objectstorage.<region>.oraclecloud.com`); `bucket_name` is what Cyberduck
  calls "Path". ⚠️ **BOTH keys are secrets** — `access_key` and `secret_key` end in `_key`, so the
  existing suffix rule masks them with no rule change, and both render as `password` fields. The
  access key being masked like a password is deliberate (asked for), at the cost of not being able
  to see WHICH key a saved connector uses. **No region field**: SigV4 needs one, and
  `S3RequestSigner::regionFromHost()` derives it from the hostname (OCI/AWS patterns, else
  `us-east-1`) — a provider that neither encodes the region in the host nor accepts `us-east-1`
  would need the field added.
- `database` → `{engine: postgresql, server, port, database, schema?, user, password}` —
  **PostgreSQL only for now**; `engine` is a select with a single option, stored anyway so adding
  a second engine needs no reshaping of saved configs (`ConnectorTester::ENGINE_POSTGRESQL` mirrors
  the TS constant, and an ABSENT engine is read as postgresql). `schema` is optional and omitted
  from the JSON when blank (= the server's `search_path`).

**Secrets round-trip** (`Manager/ConnectorConfigSecrets`): values are stored in clear in
`config` but never rendered. Every read path masks them to the `********` sentinel — the form's
model transformer (edit page), `viewAction`'s `maskedConfig` (view page). On submit the reverse
transformer calls `merge()`: a secret still holding the sentinel is restored from the stored config
at the same path (captured at `PRE_SET_DATA`); a sentinel with no stored counterpart becomes `''`.
A key is "secret" when it equals one of the known names (password, key, secret, token,
authorization, …) case-insensitively, or when its normalized form (`-`/` ` → `_`) ends in
`_key/_token/_secret/_password` — so `X-Api-Key`-style headers are masked too. In the popups,
stored secrets never enter the form: sftp password/key inputs start empty with a "value stored —
leave empty to keep" hint (and the submit re-emits the sentinel); REST header rows just show the
sentinel in the value cell, and leaving it untouched keeps the stored value.

**Type switches are guarded**: changing the Type select while a config exists opens a confirm
dialog (the config is type-specific); confirming clears the textarea, cancelling reverts the
select (programmatic revert is muted via a suppress flag so it doesn't re-trigger the handler).

**Popup layout specifics** (all three popups are `resizable: false`): sftp lays out
server/port as a 75/25 row and auth/user/password as a 24/38/38 row, with the key textarea
full-width below; the password/key controls are ALWAYS rendered — the auth select only toggles
their `disabled` state (per design feedback: control enablement, not visibility). Ports are
`min: 1, max: 65535` (validated by the widget). REST, bucket and database use the same 75/25
server/port row; bucket follows it with a 50/50 access-key / secret-key row (both `password`) and a
full-width "Bucket name" below, database with a 24/38/38 engine/database/schema row (the same
proportions as sftp's auth row) over a 50/50 user/password row. The
popups use the shared `RecordFormModal` `password` field type (show/hide toggle inside the input),
`hint` lines, `disabled` fields and number `min`/`max` — documented in `../CommonBundle/CLAUDE.md`.

**"Test" on the VIEW page**: the connector view page's title bar carries a Test button
(`data-role="connector-test-stored"` in view.html.twig's navButtons) probing the SAVED config via
`aaxis_ontology_connector_test_stored` (`POST /connectors/test-stored/{id}`, CSRF-protected,
plain VIEW ACL — no config travels in either direction, so unlike test-config there is nothing to
probe arbitrarily and no edit grant is needed). `connector-view-test-component.ts` (document-
delegated click: the button sits OUTSIDE the component element) renders the same overall +
per-step lines under the Configuration block (`.aaxis-connector-test` in ontology.scss — the
popup's `.aaxis-rfm__test-*` styles are scoped inside the fixed-overlay modal root and can't be
reused). Same `ConnectorTester` backend as the popup below.

**"Test" in the popups**: every Configure popup has a widget `testAction` (button on the LEFT of
Cancel/Submit) that POSTs the CURRENT popup values as `{type, config, id?}` to
`aaxis_ontology_connector_test` (`/connectors/test-config`, CSRF-protected, view ACL + a manual
create-OR-update grant check — deliberately NOT the shared `aaxis_common` connection-test
endpoint, which only tests SAVED config). The controller resolves `********` sentinels from the
persisted connector (same-type only) via `ConnectorConfigSecrets::merge()`, then delegates to
`Manager/ConnectorTester`: file_system = base path exists/is dir/readable; sftp = ① TCP socket
(reports the SSH banner) ② authenticate with the informed user/password-or-key; rest_api =
① TCP socket (port defaults from scheme; bare hosts assume https/443) ② `auth: oauth` only —
POST to the OAuth path with the informed headers + form-encoded body, success = HTTP < 400;
bucket = ① TCP socket ② `GET /<bucket_name>?list-type=2&max-keys=1` signed with AWS SigV4
(`Manager/S3RequestSigner`), so ONE call validates the credentials *and* the bucket's existence —
403 and 404 get their own messages. Path-style addressing is used (endpoint/bucket), which keeps
the signed host independent of the bucket name and works on every S3-compatible provider.
⚠️ **A just-created key legitimately 403s for a few minutes** (measured on OCI: >2.5 min), which is
why the 403 message says so — do not read an immediate 403 on a fresh key as a wrong secret.
`S3RequestSigner` signs **body-less requests only** (payload hash is hard-coded to the empty-string
SHA-256); an upload path must hash the real body. Its two subtleties: the signed `host` must equal
what the HTTP client actually sends (`hostHeader()` adds `:port` only for non-default ports), and
the region comes from the hostname (`regionFromHost()`), since bucket configs carry no region.
database = ① TCP socket (default port 5432) ② a real `PDO` connection with the informed
credentials, reporting the server version ③ **only when a schema is configured** — it exists AND
the user holds USAGE on it. Three things to keep in mind: credentials are passed as PDO
CONSTRUCTOR ARGUMENTS, never in the DSN (a driver message built from the DSN would carry them),
and `withoutSecret()` scrubs the password from any exception text on top of that; a `;` in the
server or database name is REFUSED because PDO splits the pgsql DSN on `;` before libpq sees it,
so such a value would inject a connection parameter and no quoting can prevent it; and the schema
check reads `pg_catalog.pg_namespace`, NOT `information_schema.schemata` — the latter lists only
schemas the user OWNS, so a readable schema would wrongly look missing.
SFTP auth prefers **phpseclib3** and falls back to **ext-ssh2** (password only); with neither
installed the auth step fails with an instructive message — the app must
`composer require phpseclib/phpseclib` to test SFTP credentials. Responses are
`{success, message, steps:[{label, success, message}]}` and messages never contain credentials.

⚠️ **Any route called from TypeScript needs `options: ['expose' => true]`** on its `#[Route]`, AND
the exposed-routes dump must be regenerated — `routing.generate()` reads only that dump
(`public/media/js/admin_routes.json`), not the live router. Miss either and the call fails at
runtime with `The route "<name>" does not exist.` while everything else looks healthy (PHP lints,
`tsc` compiles, `debug:router` lists the route). Every JSON endpoint in this bundle carries the
flag. After adding a route:

```bash
docker compose exec php php bin/console fos:js-routing:dump --env=dev   # → public/media/js/admin_routes.json
docker compose exec php sh -c 'grep -c <route_name> public/media/js/admin_routes.json'   # 1 = exposed
```

The **flow editor** (`aaxis_ontology_flow_editor`, `Flow/editor.html.twig` +
`flow-editor-component.ts`, styles in `ontology.scss` under `.aaxis-flow-editor`) is opened by
"Add Flow" and by CLICKING ANYWHERE ON A FLOWS-GRID ROW (`DataGrid.onRowClick` — there is no
separate edit action anymore, and enabling row click disables the grid's cell click-to-copy;
built-in `type = native` rows do nothing, enforced again by the editor page + update endpoint).
The grid's per-row pick checkboxes and the toolbar's "Open (N)" (2026-11-18) were REMOVED on
2026-11-24: a row click opens one flow, and several are opened from the editor's own **Open
flows** (folder button, `FlowPickerDialog`) — the editor's `?tabs=a,b,c` URL still restores them.
**Browser title**: the editor names the browser tab after the ACTIVE flow — `syncDocumentTitle()`
(every `renderTabs()`, and once on `page:afterChange` since a full page load may set Oro's title
after the component started) writes `<tab title> - <the page's own title>` (`baseTitle`, read at
initialize), the tab title being the trigger's name as the editor tab shows it. Never restored on
dispose: Oro's navigation sets the NEXT page's title before the old component is disposed.
The flows grid also carries a DELETE action
(trash, `variant: 'danger'`, disabled for native — enforced again by `deleteAction`, route
`aaxis_ontology_flow_delete`, ACL `aaxis_ontology_flow_delete`/DELETE): confirm dialog, then the
flow definition is removed permanently while its events/data stay (events reference `flow_id`
without an FK, so the Events page shows those rows with no flow name afterwards). GOTCHA fixed
once: the flow controller must extend `AbstractOntologyController` (that is where
`deleteEntity()` lives) — it extended the bare AbstractController for a while and `deleteAction`
fataled with "Call to undefined method deleteEntity()". It shows the flow name (new flows default to
`new_flow_<6 random alphanumerics>`), an enabled switch and cancel/save, over a dot-matrix canvas
whose spacing comes from `aaxis_ontology.flow_editor_grid_spacing` (System Configuration →
Aaxis Ontology → Flows, default 10px, exposed to CSS as the `--aaxis-flow-grid` custom property).
**ENABLED moved onto the TRIGGER**: there is no top-bar enabled switch anymore — every trigger's
properties popup LEADS ITS FIRST ROW with the Enabled switch, before the name (`enabledSwitch()`
returning a settingsCol built on the shared `plainSwitch()` markup — the old body-row
`triggerEnabledSection` is gone; config key `enabled`). Rows: cron `Enabled | Name | Mode`,
endpoint `Enabled | Name | Public` + `Method | Path` + the optional always-DWL Response binding,
entity_change/subflow `Enabled | Name`. A
freshly DROPPED trigger is SEEDED with `{enabled: true}` right in `addStep()` — without the seed
a new flow read as disabled until the user happened to open the trigger's properties once — and
the validator treats an enabled-only config as "not configured yet" (`$onlyEnabled`), so the
fresh tile stays green while cron/entity_change/endpoint wait for their real fields. The Endpoint
trigger (`endpointSection`) configures `{method: GET|POST|PUT|QUERY|PATCH|DELETE, path, public}` —
path segments literal or `{param}` (identifier, NOT a reserved context name: body/headers/
queryParams/OAuthApplication/flowUuid/choiceResults/payload — `FlowStepValidator::endpointPathOk` server-side, mirrored in the
section's error()); `public` defaults OFF (= requires auth); `response` optional always-DWL
(parse-checked via stepDwlSnippets), binding {statusCode, body} onto the HTTP answer at run end —
a fresh endpoint DROP seeds the example shape (`ENDPOINT_RESPONSE_EXAMPLE`), and `$onlyEnabled()`
ignores BOTH `enabled` and `response` so the seeded tile still counts as "not configured yet".
See "Flow-endpoint HTTP API". `flows.enabled` is
DERIVED on every save
(`OntologyFlow::computeEnabled()`: true only when a trigger exists AND carries `enabled: true` —
a missing/unconfigured trigger or a missing flag reads as DISABLED, so a broken entry point never
runs; the column stays synced for the grid and the scheduler's plain WHERE). The client mirror is
`flowEnabled()` (View source's `enabled`; it NO LONGER gates Run Now/Debug — since 2026-11-18 a
disabled flow still runs MANUALLY, the switch gating only automatic runs). v1_10's
`SeedTriggerEnabledFlags` seeded the flag into existing triggers from the old column so no flow
changed state; `FlowPortability::import()` forces the imported trigger's flag OFF (steps + design)
so the column and the config agree on "imported = disabled". `computeType()`: a REAL trigger
(cron/endpoint/entity_change) = `flow`; the Subflow trigger — or, legacy, no trigger — =
`subflow`. Since only ONE trigger may exist per canvas, flow-vs-subflow is mutually exclusive by
construction, and a subflow now anchors the executor's BFS like any trigger (subflows are
runnable/debuggable; the legacy "Start here" marker remains only for old triggerless designs).
CANVAS ARCHITECTURE: `__canvas-wrap` (non-scrolling anchor) > `__canvas` = the SCROLL VIEWPORT
(`data-role="canvas-viewport"`) > `__canvas-inner` = the content plane carrying the dots, steps
and wires — and, crucially, **`data-role="canvas"`**, so `canvas()` (all coordinate math measures
against ITS rect) stays scroll-correct without per-site fixes; `canvasViewport()` returns the
scroller. `syncCanvasExtent()` (called from every `redrawLinks`) sizes the plane to the step
extent + one tile, so content beyond the visible area produces SCROLLBARS (place() clamps only
top-left now — tiles may grow the plane). The toolbox lives in `__canvas-wrap`, OUTSIDE the
scroller, so it stays viewport-pinned; its drag/clamp math uses the viewport. The editor fills
the page via `fitEditorHeight()` (measured top → viewport bottom, refreshed on window resize —
the CSS `min-height` calc is only a fallback; the resize handler also re-clamps the toolbox).
**TABS**: the editor is multi-flow — one CANVAS, one tab per open flow (`EditorTab[]`: the
active tab mirrors the live canvas; switching STASHES the working state — `currentDesign()` +
dirty baseline + red-mark names — and restores the target's, reusing the design
serialize/restore machinery; the URL replaceState-follows the active tab AND carries every open
SAVED tab as `?tabs=<id,id,…>` in tab order — `syncTabsUrl()` on tab load/close/first-save,
`restoreTabsFromUrl()` at init reopens them from the flow catalog (parsed BEFORE anything rewrites
the URL; never-saved tabs cannot travel and are not listed). Tab title = the
TRIGGER STEP's name ("unnamed — add a trigger" until one exists — the flow is NAMED BY ITS
TRIGGER; there is no top-bar name display anymore), a drawn 7px dot (`__tab-dirty`, empty span —
a "•" glyph sat off the title/× line; the tab's title says `tab_unsaved`) marks unsaved changes,
× closes (confirm when dirty, its Cancel labelled `dialog_cancel`; the editor always keeps at
least one tab). THERE IS NO TOP BAR (removed 2026-11-18):
the tab bar is the editor's only chrome. Left, `[data-role="tab-list"]` — the one part that
SCROLLS sideways (`overflow-x: auto`; its -1px margin + 1px padding keep the active tab's
border-covering -1px inside the scroll box), re-rendered by `renderTabs()` on every syncDirty
(`renderTabs()` re-creates the list if the markup lacks it). Right, `[data-role="tab-actions"]` —
TWIG markup (Flow/editor.html.twig, labels in the `messages` domain), so spinners and disabled
states survive re-renders and the absolutely-positioned Run menu is never clipped. Keep template
logic OUT of a button's content (Save all has its own `{% if %}` branch around the whole button):
Sonar's Web:S7927 reads `{% … %}` inside a button as visible text missing from its aria-label. Every action is
an icon-only `__tab--action` (titles are the labels) in two `__tab-group`s, 14px apart:
- CANVAS tools (`canvas-actions`): two SPLIT controls (`.aaxis-flow-editor__split`: main button +
  caret + `__split-menu`, the context-menu look anchored under it):
  - `toolbox-split`: wrench = toolbox show/hide (`toolbox-toggle`, `is-active` while shown), and
    behind its caret (`toolbox-menu-toggle` → `toolbox-menu`) **Organize** (`organize`, a menu
    item DISABLED without steps);
  - `run-split`: Run Now, Debug behind its caret (see Debug / Run Now).

  `openSplitMenu(name)` / `closeSplitMenu(name?)` drive both (`SplitMenu` = 'toolbox' | 'run'):
  opening one closes the other, an outside pointerdown or Escape closes it (document handlers
  `.aaxisFlowSplitMenu`, dropped only once NO menu is open — closing the run menu because a red
  step blocked running must not strand an open toolbox menu without its handlers);
- DOCUMENT tools (`document-actions`), in order:
  - empty page (fa-file-o) = a new empty flow tab (`tab-add`);
  - folder = **Open flows** (`tab-open`): `widgets/flow-picker.ts` (`FlowPickerDialog`, fresh
    `aaxis_ontology_flow_list` fetch, natives left out; 2026-11-19). Top bar, one line: the name
    filter (takes the remaining width) and the Flows / Subflows toggles (`__kind`, counts follow
    the filter). SORTING is the COLUMN HEAD (2026-11-24 — the sort select is gone): Name, Status
    and Last modified are buttons (`picker-sort`, `data-sort`); a click on another column applies
    its FIRST order (`SORT_COLUMNS`: name A–Z, enabled first, newest first), a click on the active
    one flips it, and the active one carries `is-active` + an fa-caret and `aria-sort`. The orders
    are the pure `sortFlows()` (`PICKER_SORTS`; ties by name; no date = oldest). The toggles COMBINE — either or both kinds list — and clicking the only one still on
    does nothing. Rows (a grid shared with the column head): checkbox, name, enabled/disabled
    badge (always), last modified, and an Open button (`flow-open`) that opens THAT flow at once.
    A row click only MARKS (`picked`, marking order); marks survive filter/sort/toggles. Footer:
    Cancel + **Open selected** (`picker-open`, disabled with no marks, "Open selected (N)" from
    two). `openFlowsInTabs()` opens each in a tab (an already-open flow keeps its own) and fronts
    the FIRST picked; only the list scrolls, the popup is capped at ~60% of the window;
  - floppy = **Save** (`save`) — the ACTIVE tab, disabled while it is clean or `saving`;
  - two stacked floppies = **Save all** (`save-all`; FA 4 has no such glyph) — enabled ONLY while a
    tab OUT OF FOCUS holds changes (several changed tabs always include one): with just the focused
    flow changed, Save is the action. Disabled rather than hidden, so nothing shifts;
  - View source (`view-source`) and History (`flow-history`, disabled until saved);
  - plain × (fa-times, no box; `__tab--leave` sets it 14px apart, like a group of its own) = **Close the editor** (`tab-close-all`, `closeEditor()`): back to
    the flows list. With unsaved work anywhere it asks first (Cancel / Don't save / Save). Don't
    save sets `discarding` (silences the leave guards) and leaves; Save runs `saveAll(onDone)` and
    leaves when everything saved — otherwise it STAYS, keeping open only the tabs still dirty (their
    errors were flashed).

State sync is `syncTabActions()`. The old exit button (Discard/Close, `data-role="cancel"`) is
GONE with the top bar; a single tab is closed by its own ×.

FLOW tabs are
DRAG-REORDERABLE (HTML5 drag; drop lands before/after the target by pointer half, indicators
`is-drop-before/-after`; the active tab travels by identity and `syncTabsUrl()` persists the new
order). Switching tabs closes any debug session. A TRIGGER IS REQUIRED TO SAVE (`structuralErrors`: `trigger_required` — blocks
save, import and the run gate alike; client pre-checks with a flash; the step-less NATIVE flows
never pass through save). The save payload carries no name; the server
derives it (`deriveFlowName()`: trigger step name → stored name → generated `new_flow_<hex>`),
re-checking uniqueness against the derived value, and `FlowPortability::import()` derives it the
same way (document name only as the legacy triggerless fallback, re-checked for collisions).
**Organize** lays every step out in execution order — BFS from the trigger/"Start here",
unreachable steps appended in reading order — with one-tile gaps, wrapping rows before the
viewport width, then scrolls to top-left. The toolbox
title bar carries expand-all / collapse-all (`toolbox-expand-all` / `toolbox-collapse-all` →
`collapseToolboxSections()`) and a × that hides it — all three `__toolbox-tool` boxes (16px,
centered; the × glyph is lifted 1px because FA 4 draws it lower than the square glyphs). The
handle's drag guard skips ANY button inside it. ⚠️ Oro's reboot rings EVERY focused button,
mouse clicks included (`button:focus { outline: 5px auto }` — the "blue box left around a clicked
icon"): the toolbox tools and the tab-bar buttons reset it with `:focus:not(:focus-visible)`, so
the ring stays for keyboard focus only. Do the same for new icon buttons. The draggable toolbox
(Triggers: cron/endpoint/entity change/Subflow (`subflow` — the ENTRY POINT of a callable
subflow; a step TYPE, distinct from the flow TYPE 'subflow' and from the "Call Subflow" action
`sub_flow`) · Flow Control: Choice (an "if")/Call Subflow (`sub_flow`)/Foreach Loop
(`foreach`, IMPLEMENTED — see the step docs)/Inner Flow (`inner_flow`, a CONTAINER — see the
step docs) · Operations: DWL transform/Entity
Read/Entity Write/HTTP Request/Power Automate Webhook (`power_automate_webhook` — the "MS Teams"
notification, `ms_teams`, until 2026-12-24; stored `ms_teams` steps are NOT migrated: they show
as BROKEN elements, see below)/SQL Query/Queue Message (`queue_message`)/Invoke PHP
(`invoke_php`, IMPLEMENTED — see the step docs) · File Operations:
Read File/Write File/List Folder/Delete/Rename · Notification: Logger + Event + Email
(`logger`, `event`, `email` — all IMPLEMENTED, see the step docs; no placeholder
types are left)) is the step palette; the Triggers are Schedule / Endpoint / Entity change /
Message Queue / Subflow (see "Event triggers" below). Element VISIBILITY is System Configuration
(Aaxis Ontology → Flow Elements: one `flow_element_<type>` boolean per toolbox item — defaults
ALL ON except event; entity_change and email were off while they did nothing, until 2026-12-24). Hidden elements are still RENDERED with the `[hidden]` attribute (an explicit
`display: none !important` in ontology.scss — the attribute alone loses to the item's display
rule): the editor HARVESTS every type's category/icon/label from these nodes and stored flows may
carry hidden types, so removing them from the DOM would crash the canvas. A section whose items
are all hidden hides fully. Hiding only affects the palette — hidden types stay valid, editable
and runnable in existing flows. Each SECTION collapses with a click ANYWHERE on its title (the
label or the +/-; the delegated handler sits on `.aaxis-flow-editor__toolbox-section-title`, so
the +/- inside it toggles once) (`data-role="toolbox-section-toggle"` → `.is-collapsed` hides the
items; twig `data-section` = the section key). ACCORDION (2026-12-24, window state, in memory):
`openToolboxStartSection()` — at initialize and on every `loadTab` — opens ONLY Triggers while
the canvas has no trigger and ONLY Operations once it has one (the first visible section when
that one is hidden); opening a section collapses the others. Expand all sets
`toolboxMultiOpen` (several stay open, nothing is auto-collapsed, a tab switch leaves them
alone) until Collapse all — or until the user collapses all but one themselves.
BROKEN ELEMENTS (2026-12-24): a design step whose type the toolbox does not offer (a removed or
renamed element, e.g. `ms_teams`) no longer makes the design "corrupted": `registerBrokenTypes()`
gives it a `broken` StepMeta (fa-chain-broken, label "Unknown element (<type>)") — a dashed
`is-broken` tile, always red, whose popup only names it and says to remove it; paste refuses it.
Server: `FlowStepConfigRules`' default arm is now FALSE (every known type has an arm, so only
unknown types reach it — they were silently skipped no-ops before), `problemReport()` names it
(`flow_manager.unknown_step_type`), so it cannot run; and a save holding one is refused 422 with
that message (`FlowStepValidator::unknownTypeError()`, before `normalize`). The toolbox's position/visibility are a
WORKSPACE preference, NOT flow state: saved to localStorage (`aaxis.ontology.flowEditor.toolbox`,
one spot shared by every flow — `saveToolboxState()` on drag end / visibility toggle,
`restoreToolboxState()` at load) and deliberately ABSENT from `currentDesign()` (a stored spot
that no longer fits the current window falls back to the default top-right placement instead of
being clipped; the init visibility sync passes `persist=false` so it never overwrites the stored
spot). Old (v2) designs may still carry a `toolbox` key — the upgrade drops it. The toolbox is also HEIGHT-CAPPED to the working
area (`clampToolboxIntoView()` sets max-height = viewport - 48; the handle stays put and the
sections scroll inside `__toolbox-body`, or the user collapses sections). Icons: entity_read/entity_write carry the
classic fa-download/fa-upload (inherited from the removed generic reader/writer). Items are dragged onto the canvas as
square tiles of `flow_editor_step_size_factor` × grid-spacing px (config, default 8 → 80px tiles
on a 10px grid), can be moved freely afterwards and always snap to the grid. A step is added ONLY
by a real drag out of the toolbox: `startGhostDrag()` merely arms the gesture and the preview tile
is materialised on the first move past `DRAG_THRESHOLD` (5px), so a plain click adds nothing, and
`dropGhost()` additionally rejects a release still inside the toolbox — it floats **above** the
canvas, so its bounds would otherwise pass the in-canvas test. Consequence to keep in mind:
`ghostDrag.el` is nullable while a drag is armed. Drops land through `addStepFromDrop()`:
released ONTO an existing tile that still has a FREE flow-out port (first free port; triggers
never chain — they take no in-line), the new tile becomes that element's NEXT step — placed one
Align-gap (2×tileSize) along that port's flow-out side (occupied cells advance along the
direction, wall-clamps switch to east-scan, exactly like Align's `claim()`), linked immediately,
and its in-anchor faces the parent (opposite of the parent's out side, skipped when that would
collide with the fresh tile's own default out sides). Fresh drops of types needing configuration
START RED: the module-level `REQUIRES_CONFIG` set mirrors the server's isStepConfigValid arms
(triggers + parameterless placeholders excluded) — keep the two in sync when adding step types.
**Unsaved-changes guards** (ANY open tab dirty, `anyTabDirty()`): `beforeunload` (close /
reload / external URL — native browser prompt), mediator `openLink:before` (Oro's in-app
pushState navigation — same hook PageStateView uses for forms) and `page:beforeRefresh`
(deferred into the refresh queue), plus a `pageStateChecker.registerChecker()` registration so
grid inline-editing / config-form / hidden-redirect checks see the editor too; all use Oro's
`oro.ui.leave_page_with_unsaved_data_confirm` message and every hook is removed in dispose().
Leaving through the tab bar's × after choosing Don't save sets `discarding = true`, so the
guards stay quiet. **Save all**
(`data-role="save-all"`, see the tab bar for when it is enabled): stashes the active tab, then saves every
dirty tab SEQUENTIALLY from its stashed design (parallel saves would race the unique-name check),
updating each tab's flow/baseline in place — no canvas reload; per-tab failures (missing trigger,
name taken) flash with the tab's title and the rest still save; ends with an "N flows saved"
flash, renderTabs + syncTabsUrl (created flows gained ids). Each tile shows its
icon with the step **name** centered below (up to two rows, breaking only at word boundaries):
names default to `<type>-<n>` (first free n) and are unique per flow (client + server enforced).
⚠️ **Settings-panel catalogs are cached in memory** (`entityCatalog()` / `connectorCatalog()`, warmed
by `prefetchCatalogs()` at the end of `initialize()`). The reader/writer panel used to re-request
`aaxis_ontology_entity_list` + `aaxis_ontology_connector_list` on EVERY open, and in dev a round trip
is ~1.5s of kernel boot (measured; the queries themselves are trivial) — so opening step properties
took seconds, every time. Consequences to keep in mind: a **failed** fetch is deliberately NOT cached
(the field resets so the next open retries), and the catalogs are a **page-load snapshot** — an
entity created in another tab won't appear until the editor page is reloaded. SUBFLOWS have a
refresh button beside the Call Subflow / Foreach Loop picker (see sub_flow below). CONNECTORS
have an escape hatch: every connector picker (HTTP Request, SQL Query, File Operations) is built by
`connectorPicker(types, initialId)`. It is a TYPE-TO-FILTER COMBOBOX (`connector-filter` input +
`connector-list`, `.aaxis-flow-editor__combo` like the subflow picker; options pick on POINTERDOWN,
Enter takes the first match, blur restores the picked label; the text showing the current pick
is no filter, so focusing lists everything) in front of a HIDDEN `<select>` (`connector-select`)
that still holds the value — the sections read/validate/store it exactly as before, and the
`[hidden]` select needs an explicit `display: none` because Oro's `.form-control` display beats
the attribute. The list ends with **"Add new connector…"** (`connector-add`) when the editor got
`connectorCreateUrl` (twig: `path('aaxis_ontology_connector_create')` only when
`is_granted('aaxis_ontology_connector_create')` — the route is not exposed to JS): it opens the
create page in a NEW browser tab and, on the window's next `focus`, refreshes the list and
SELECTS the new connector when exactly one id of the allowed types appeared. Beside it a refresh
button (`data-role="connector-refresh"`, fa-refresh, `connector_refresh` jsmessage) nulls
`catalogConnectors` and re-fetches — so later panels get the fresh list too. The selection survives
the refresh while the connector still exists (before a first successful load, the step's stored id
is the one reselected); a failed refresh keeps the options already shown. Add new connector pickers
through `connectorPicker`, and new panel data sources through the same accessors rather than a
bare `fetch`.

**Flow links**: every tile has an "×" output port on its right edge (vertically centered; `choice`
has two, at 1/3 and 2/3 height — port 0 GREEN "when the expression matches", port 1 RED "when it
does not"; the ports, their wires, temp drag wires and arrow heads are tinted via `data-branch`
attributes + the `#aaxis-flow-arrow-green/-red` marker twins, since markers can't inherit stroke) —
drag from a port onto another tile to wire them. An existing wire
can be **re-routed by dragging its arrow head** (an invisible `wire-end` grip circle at the last
route point): the link is pulled out of `links` for the drag — so the canvas previews the result and
the "already has an incoming line" rule doesn't count the link being edited — then on release,
dropping it back on **the element the line STARTS from deletes it**, dropping on a valid free
element retargets it, and dropping on its current target / the background / an element that already
has an incoming line puts it back unchanged. Links are SVG
bezier arrows (marker `#aaxis-flow-arrow`) arriving at the target's left-center, 2px off the
border; each port drives exactly one link (re-drag re-wires), each element accepts at most ONE
incoming link, and triggers accept none (invalid drops flash why). Links live in the design as
`{from, fromPort, to}` referencing stable per-step ids, so renames don't touch them.
**Anchor sides**: which tile side a line arrives at / leaves from is user-configurable per tile
via the right-click menu — "flow-in" (hidden on triggers, which accept no incoming) and
"flow-out" (a choice shows "flow-true"/"flow-false" instead, one per port) are HOVER SUBMENUS
(`addSubmenu` in `showMenuAt`: a wrapper div + pure-CSS `:hover` reveal, child list overlapping
4px so the pointer never crosses a dead gap) listing North/South/West/East with the CURRENT side
checked and sides used by the tile's other anchors DISABLED (each anchor keeps its own side; a
choice occupies three of the four). DRAG gestures re-anchor too (`dropAnchor` + `nearestSide`):
dropping a relink-drag's arrow head back on its CURRENT target moves that tile's flow-in to the
side nearest the release point, and releasing a port drag on its OWN tile moves that port's
flow-out the same way — an occupied side leaves things unchanged.
Defaults: in = west, out = east, choice's false port = south. Model: `PlacedStep.inSide` /
`outSides[port]` (`AnchorSide`, `SIDE_VECTOR`), persisted in the step's `design.layout` entry as
optional `inSide`/`outSides` keys ONLY when changed (defaults stay implicit —
`sanitizeAnchors()` validates them LENIENTLY on restore: bad values or colliding resolved sides
just fall back to defaults, never "corrupted"). Geometry: `anchorPoint()` (side midpoints) feeds
`outputPos`/`inputPos`; the port "×" handles are placed by INLINE styles (`positionPortsEl`,
beating the CSS defaults); `routeLink()`'s stubs leave/arrive along each anchor side's outward
normal (`SIDE_VECTOR`, ±2 grid cells) with the A* core unchanged, and the "Start here" arrow
follows the in-side too.
Double-clicking a tile opens the **step settings** —
a "flying" panel positioned next to the tile over a click-absorbing backdrop (a true modal: the
user must Confirm/Cancel; Escape = Cancel via `keydown.aaxisFlowSettings`, active even under the
loading overlay), titled `<type label> - <name>`. It edits the name plus the step's
per-type `config` (an optional object persisted in the step's definition, `design.steps[]`):
**cron** (shown as **"Schedule"** — the TYPE stays `cron`; default step names derive
from the sanitized toolbox LABEL, so new ones are `schedule-n`) owns its first row `Name | Mode`
(`scheduleSection`) with two modes — `{mode: interval, value: int ≥ 1, unit: minute|hour|day|
week|month|year}` (a number + unit row) or `{mode: cron, expression}`; the cron expression input
tints light red while invalid (`__cron-input--invalid`, client validator `isValidCron`: @-macros
+ 5 fields with lists/ranges/steps/names) and a hint line under it shows the valid symbols for
the cron FIELD the caret is in (recomputed per input/caret move; @-start shows the macro list).
LEGACY configs (`{expression}` without mode) open/validate as cron mode. Server: `isStepConfigValid`
checks both shapes; a present expression still re-validates with `Cron\CronExpression`
(422 `flow_manager.invalid_cron`);
**entity_change** / **message_queue** / **queue_message** / **email**: see "Event triggers, Queue
Message and Email" above;
**entity_read / entity_write** ("Entity Read"/"Entity Write", `entityIoSection`; the READER's
popup is `is-medium` = 600px — measured as the narrowest width at which its Load row's four
selects (mode, order by, direction, limit) show their values; the default 420px cut all four): first row
`Name | Destination` (destination defaults to `payload`), then `System | Entity` (selects fed by
`aaxis_ontology_entity_list`, both referenced by NAME per the bundle's addressing), then for READS
the Load row `{mode: all|by_id|by_attribute, record_id (when by_id), attribute + attr_value (when
by_attribute)}` — in `all` mode the row also offers OPTIONAL `order_by` (picking one reveals
`order_dir` asc|desc) and `limit` (No limit | 1 | 10 | 100 | 1000); `by_attribute` shows an
Attribute select + a Value input instead — and for WRITES the Content DWL field (`content` +
`content_dwl`: a context key, or a DWL expression when the toggle is on). Both the Order By and
Attribute selects list the entity's `readerAttributes` from the entity_list payload (via
`systemEntitySection().attributes()`, which prefers `readerAttributes` over the configured
`attributes`): what a read can actually address — for INTERNAL entities the readable Oro fields
(`OroEntityReader::searchableFields()`, every scalar column when no attributes are configured),
for external ones the configured attribute names. Entity "all" reads go through
`OntologyDataApiManager::queryForFlow()` — NOT page-capped like the outside-facing `query()`
(flows get every record unless the step limits itself; ordering compares the jsonb value:
numbers numerically, strings lexically, id as tiebreaker); `by_attribute` reads go through
`queryForFlowByAttribute()` (external: `payload ->> attr = value` text equality; internal: the
Oro column compared, a value the column type can't hold = no match) and yield the LIST of
matches, [] when none. Validator: shared `$entityReadOk`/`$entityWriteOk` closures; executor:
the `readEntity`/`writeEntity` arms.
**COMPUTED ENTITY NAMES** (2026-11-24): System and Entity are each picked from the known names (a
type-to-filter dropdown — `stringCombo` with `pickShowsAll`, entities following the picked
system) OR, with the DWL switch inside the field's left end (the HTTP Request path's switch), a
single-line DWL expression yielding the name at run time: config `system_dwl` / `entity_dwl`
(stored only while ON, so existing configs are unchanged). Editor: `entityTargetSection()` +
`entityNamePicker()` (the dropdown lives INSIDE the `createDwlInput` box and swaps with its
input, so the switch stays put; the entity_change trigger keeps the old two selects —
`systemEntitySection`). While either name is computed the entity's attributes are unknown, so
the reader's Attribute / Order by become free-text inputs (`attribute-text` / `order-by-text`;
`attributes()` returns null). Server: `FlowStepConfigRules::entityTargetOk` (both names filled,
toggles bool), the four `[entity_read|entity_write, system|entity, <key>_dwl]` DWL_FIELDS
(parse-checked, red fields), `FlowDebugExecutor::entityNames()` → `resolveDwlText()` (must
yield non-empty text) in both arms, and `FlowPortability::entityRefs()` SKIPS a pair with a
computed name (it can only be resolved at run time — not exported in `entities`, not checked on
import).
**The LEGACY generic reader/writer types are REMOVED** (they were these steps plus a type
selector and a connector variant): v1_10's `ConvertLegacyReaderWriterSteps` migration rewrote
stored flows — reader/entity → entity_read, writer/entity → entity_write, connector variants →
invoke (rest_api) or file_read/file_write (file-based, gaining `path_dwl: false`), discriminator
keys dropped, in BOTH `steps` and `design.steps`. Old EXPORT files carrying those types are now
rejected by import (normalize fails on the unknown type).
**invoke** ("HTTP Request", `httpRequestSection`) is a rest_api connector call, the response under
the destination (executor: the `readConnector` arm, so operation/body/auth behave exactly like a
rest_api reader): row 1 `Name | Connector` (50/50; rest_api only — the catalog is filtered
client-side), row 2 `Operation | Body | Destination | Async` (25/25/40/10), row 3 the `Path`
alone (a single-line DWL input,
`widgets/dwl-input.ts`: config `path` + `path_dwl`, default off. While on, it is an expression over
the context, e.g. `"orders/" ++ payload.id`, resolved through `resolveDwlText()` in
`restRequest()`, so the async queue receives the RENDERED path. It must yield non-empty text and
is DWL-checked on save), then the Body-content DWL field ALWAYS visible but
disabled (`.aaxis-dwl-field--disabled` + textarea/switch inert) while Body = Empty. The TYPE key
stays `invoke` (only the label changed) so stored designs keep validating; validator arm:
`(async || destinationOk) && boolOk(async) && connectorOk`, body_content DWL-checked via `stepDwlSnippets`.
**ASYNC** (2026-11-17, for large batches): row 1 ends with an `Async` switch (`plainSwitch`, config
`async: true`). While it is on, the Destination is EMPTIED and DISABLED, and `merge()` leaves
`destination` out (a value typed before comes back if the switch goes off again). The validator
ignores a leftover destination on an async step. Executor: `isAsyncRequest()` routes the step
through `executeDestinationlessStep` → `queueRestRequest()`. That checks the connector (exists,
rest_api, has a server) and renders the DWL body against the CURRENT context, then sends ONE message
on topic `aaxis_ontology_http_request` (`{connector_id, method, path, body (rendered|null),
body_type, step, flow_id, flow_name, flow_uuid}`; the connector travels by ID, never its secrets)
and the flow continues. `Async/OntologyHttpRequestProcessor` loads the connector and sends the
request through the SAME `Manager/RestConnectorClient` as the sync path, then DISCARDS the response.
On failure it logs an error and emits a `log-message` event on the queuing run (`Step "<name>" (async
HTTP request): …`), then REJECTS the message with no retry (re-sending a POST could duplicate its
effect). OAuth tokens without `expires_in` stay scoped by the message's flow_uuid, so one consumer
process reuses them across a run's queued calls. New processor = RESTART THE CONSUMERS after
deploying.
**sql_query** ("SQL Query", `sqlQuerySection`) runs SQL against a DATABASE connector
(`Manager/DatabaseQueryRunner` — PostgreSQL via PDO, same connection rules as the connector Test;
executor arm `sqlQuery()`): row 1 `Name | Connector (database only) | Destination`, row 2 the SQL
(a DWL field: literal statement, or an expression BUILDING one), row 3 the optional Bindings
(context key or DWL, like a writer's Content). The SQL takes `:name` placeholders (PDO named
params — `::type` casts and quoted strings are NOT placeholders); the Bindings result feeds them:
an OBJECT = one run, a LIST = the same prepared statement run once per element with the
destination holding the per-run results in order. Resultset statements (SELECT / RETURNING) yield
rows as a list of objects, plain DML yields `{affected: n}`. Binding values must be scalars/null
(typed PDO binds); a missing key or a SQL failure aborts the step naming it. Validator arm:
connector + `sql` (+ `sql_dwl`/`binding`/`binding_dwl` shapes), both texts DWL-syntax-checked when
their toggle is on.
**invoke_php** ("Invoke PHP", `invokePhpSection`) calls ONE public method of an APP-NAMESPACE
SERVICE: settings `Name | Destination` + `Class | Method` (both `stringCombo` type-aheads — the
generic string flavor of the subflow picker; methods load after the class is picked and PICKING a
method pre-fills the Parameters with a template of its REQUIRED parameters, one per-type
placeholder each — reopening a saved step never overwrites the stored expression) + the always-DWL
Parameters object. The callable universe is TWO-LAYERED. Compile time
(`DependencyInjection/Compiler/InvokableServicesPass`, registered in `build()` at
TYPE_BEFORE_OPTIMIZATION priority -2048 — it must run LAST in its phase because other bundles
CREATE services in their passes, e.g. Oro's per-scope config managers like `oro_config.global`,
and collecting earlier reads references to them as dangling): EVERY service with a resolvable,
existing class goes into a class-name-keyed service locator (~12k classes here; private services
stay private), skipping dot-ids, abstract/synthetic defs, decorators (their ".inner" is unresolved
at this point), classes whose autoload fatals (broken vendor inheritance), and definitions with
dangling required references or AbstractArguments (prune-by-design framework services like
`translator.logging` / `name_based_uuid.factory` — keeping them alive fails compilation). A
SECOND pass (`InvokableServicesCleanupPass`, TYPE_AFTER_REMOVING priority -2048, handles the
locator both as a Reference and INLINED into the invoker's argument) strips entries whose services
other bundles' passes removed later (feature toggles) — without it the PhpDumper dies on the
dangling factory. RUNTIME: which of those classes flows may actually call is the System
Configuration setting `aaxis_ontology.invoke_php_namespaces` (Aaxis Ontology → Flows; textarea,
one namespace prefix per line, commas ok, leading backslashes normalized; DEFAULT `Aaxis\`) —
`PhpMethodInvoker::invokableClasses()/isInvokable()` filter `getProvidedServices()` by it, so
admins expose `Edge\` or one specific Oro bundle WITHOUT a container rebuild. The
`aaxis_ontology_flow_php_classes` / `_php_methods` endpoints (GET, exposed, flow-view ACL; the
methods endpoint returns each public method WITH its parameter shapes so the editor builds
templates without a third request) go through the invoker, so the type-ahead follows the setting
live.
`PhpMethodInvoker` binds the DWL object BY NAME with STRICT types (missing required / unknown
name / wrong type all fail with messages naming the parameter; int passes where float is
expected, numeric strings do NOT pass as numbers, null only into nullables, class-typed
parameters are never satisfiable from flow data), invokes on the service instance, wraps any
thrown exception as a step failure, and normalizes the return value through a JSON round trip
(objects with private state may come back empty) into the step's destination. Validator arm is
container-free (class/method/destination filled, params DWL-parse-checked via stepDwlSnippets).
**logger** ("Logger", `loggerSection`) writes ONE line into the PHP application log: settings are
`Name` plus the Message — a TOGGLEABLE text/DWL field like a file path (config keys `message` +
`message_dwl`; DWL-parse-checked via `stepDwlSnippets` only while the toggle is ON — plain mode
text may legally look like DWL). Executor arm (no destination — before the destination gate, like
sub_flow): plain mode logs the text verbatim, DWL mode resolves it against the context; emits
`[Aaxis Flow - <flow name>] <text>` (a null $flow — unsaved debug — logs as "unsaved"; string
results go verbatim, everything else JSON-encoded). It logs through its OWN monolog channel
(`aaxis_ontology.flow_logger`, channel name `aaxis_flow`, a manually-wired StreamHandler on the
application's `%log_path%` at info — the Oro skeleton's ORO_LOG_PATH: the env log file locally,
php://stderr on stdout-collector deployments, so flow lines follow the app's logs) — NOT
'@logger', because Oro's LoggerBundle
keeps the default handlers at ERROR unless the temporary "detailed logs" level is raised, which
would silently swallow the lines.
**power_automate_webhook** ("Power Automate Webhook", `powerAutomateWebhookSection`) posts a message into a Teams chat/channel through a
Power Automate webhook: settings `Name | Message variable` + the Webhook URL (a PLAIN textarea,
not DWL — validator arm: `message` filled + a `filter_var`-valid URL starting https://, domain
deliberately NOT restricted to powerplatform.com). Executor arm (`powerAutomateWebhookNotify`, no destination —
before the destination gate): reads the NAMED context variable (undefined = step failure),
stringifies non-strings (scalars via var_export, structures as pretty JSON) and POSTs the stock
Teams-workflow envelope — `{type: message, attachments: [adaptive card]}` with one wrapped
TextBlock — the shape the standard "post a card when a webhook request is received" Power
Automate template consumes (it answers 202 on accept); HTTP >= 400 or a transport error fails the
step, and the flow continues past it on success.
**email** ("Email", `emailSection`; 2026-12-24 — it was the last placeholder): To, Cc | Bcc,
Subject (one-line `createDwlInput`s — ⚠️ that widget's switch is placed by
`.aaxis-dwl-input .aaxis-dwl-input__switch`, TWO classes on purpose: 2026-12-23's
`.aaxis-flow-editor__switch { position: relative }` came later in the file and, with one class
each, dropped every one-line DWL switch below its input — Path, computed names, Email) and the Body (`createDwlField`), EACH text or DWL via its
own switch (config `to`/`to_dwl`, `cc`, `bcc`, `subject`, `body` + their `_dwl`). Validator: `to`
and `subject` filled (Cc, Bcc, Body optional), the five toggles bool; DWL_FIELDS parse each one
whose toggle is on. Executor arm (`sendEmail`, no destination): addresses are split on `,` `;`
or newlines — as DWL a field may also yield a LIST of such texts (nulls skipped; anything else
not text fails the step) — and a To with no address fails it ("has no recipient"); Subject / Body
DWL results go as text (non-strings JSON). Transport `Manager/FlowEmailSender`: a Symfony `Email`
through `@mailer` — Oro decorates it (`oro_email.mailer`) so it goes out through System
Configuration's SMTP settings, ORO_MAILER_DSN otherwise (braskem7: `smtp://mailcatcher:1025`,
UI on :1080) — FROM `oro_notification.model.notification_settings`' sender (General Setup →
Email Configuration; none configured = a step failure saying so). Names in addresses are fine
("Ana <a@x>", `Address::create`); a body with HTML tags (`FlowEmailSender::isHtml`) goes as
HTML + a tag-stripped plain copy, else plain text. Deliberately NOT `EmailModelSender`: that one
also stores the email as a user's EmailUser and needs a logged-in owner, which a consumer run has
not. Verified on braskem7 (2026-12-24) through the real executor: From "Braskem Bridge
<no-reply@bridge-stage…>", To from a DWL list, Cc, Bcc in the envelope only, HTML + plain parts.
**foreach** ("Foreach Loop", `foreachSection`) runs a SUBFLOW once per element of an array
variable: settings `Name | Subflow` (the same searchable picker as Call Subflow, `stringCombo`
over the flow catalog mapped name→id) + `Array variable | Flow variable` (config keys `subflow`,
`array`, `item`; the item name must not shadow the injected `index` or a reserved context name —
validator + section error()). Executor arm (`foreachSubflow`, no destination, before the
destination gate): the array variable must hold a LIST (empty = zero runs, flow continues);
target loading shares `resolveSubflowTarget()` with sub_flow (exists / TYPE_SUBFLOW / ENABLED /
has steps / circular via subflowStack / depth ≤ 10 — a disabled subflow fails the run). Runs are
SEQUENTIAL over the SHARED context — iteration N sees what N-1 wrote and everything persists for
the caller — with the current element under the item name and its 0-based position under `index`,
both LOOP-SCOPED (pre-existing values under those names are restored, otherwise removed, after
the loop). An iteration failure is wrapped `Step "<name>" (iteration N): …`. PORTABILITY: foreach
carries the target under the same `subflow` config KEY, so the subflow ⇄ subflowRef export
rewrite covers it with no extra code (the rewrite matches by key, not step type).
**sub_flow** ("Call Subflow", `subFlowSection`) invokes another flow of TYPE `subflow` inline:
settings are just `Name | Subflow` — the Subflow picker is a SEARCHABLE combobox
(`.aaxis-flow-editor__combo`: a text input filtering a dropdown of every `type === 'subflow'`
flow except the one being edited, alphabetized, fed by `flowCatalog()` — a cached
`aaxis_ontology_flow_list` fetch mirroring `connectorCatalog()`'s contract; options select on
POINTERDOWN because blur hides the list before click would land; typing clears the selection
until an option is picked, blur restores the picked name). Beside it (Call Subflow AND Foreach
Loop — both built through `invokeTargetPicker($combo, load)`) a REFRESH button
(`data-role="subflow-refresh"`, fa-refresh spinning while busy, jsmessage `subflow_refresh`;
2026-11-25) nulls `catalogFlows` and re-fetches the catalog, then re-runs the section's `load`
(`invokeTargets()` — inner flows come from the canvas each time), so a subflow saved in another
tab is pickable without reloading the page; the fresh catalog also feeds the name glyphs (a
redraw is scheduled), "Navigate to subflow", "Called by" and later panels. The pick is kept by
KEY (a renamed subflow stays picked under its new name; a deleted one is cleared), a failed
refresh keeps the options shown (catalog_load_error flash), and the button also retries a FIRST
load that failed (the stored target is reselected). COMPUTED TARGET (2026-11-25): the field
carries the DWL switch inside its left end (`createDwlInput`, the combo PREPENDED into it like
the Entity Read/Write name pickers; both popups are `is-medium` for the room). Switch on = the
dropdown and its refresh give way to a single-line expression yielding the subflow's NAME at run
time: config `{subflow: <expression>, subflow_dwl: true}` (the flag stored only while on — picked
targets keep their old shape; never an inner flow). Server: `FlowStepConfigRules::targetOk`
(filled expression, no `inner`; `subflow_dwl` bool), DWL_FIELDS `[sub_flow|foreach, subflow,
subflow_dwl]`, `FlowDebugExecutor::resolveSubflowTarget($stepName, $config, $context)` →
`resolveDwlText` + `findOneBy(['name' => …])` ("no subflow is named …"), then the usual
type/enabled/steps/circular guards. A FOREACH evaluates it ONCE, before the first element (the
loop variables are not bound yet — the debug walker re-enters the SAME frame per iteration);
per-element dispatch = a foreach over an inner flow holding a computed Call Subflow. Everything
that reads `subflow` as an id skips a computed one (`computedSubflow()` in the editor: name
glyph, Navigate to subflow, Called by, `subflowTargetOf`), the breakpoint map sends EVERY
stored subflow's breakpoints when a reachable step is computed (any subflow may run), and
`FlowPortability` neither rewrites it to `subflowRef` nor refuses it as a raw id on import.
Config stores `{subflow: <flow id>}`;
validator arm only checks the key is a non-empty scalar (existence/type/enabled are RUNTIME
checks — the target can change after save). Executor: `callSubflow()` loads the target and FAILS
the run when it is missing ("no longer exists"), not TYPE_SUBFLOW, DISABLED (the flow-level
derived flag, i.e. its `subflow` trigger's enabled switch — a disabled subflow is a FAILED
execution by requirement), or has no design steps; then re-enters `execute()` with the target's
design.steps/links, the SAME executionUuid and the CALLER'S CONTEXT as `$seedContext`
(`execute()`'s optional 5th param — seed wins over `initialContext()`), so subflow steps read
payload/vars the caller built and everything they write flows back (the arm ASSIGNS the returned
context, then the main flow continues at the next link). Guards: `$subflowStack` (flow ids)
rejects CIRCULAR call chains and caps nesting DEPTH at 10; `lastExecutedIds` is saved/restored
around the nested run (finally) so the caller's debug trail keeps CALLER step ids only, and
nested failures are re-wrapped `Step "<caller step>": <inner message>`. The nested run's inner
trigger step is a no-op (triggers are skipped as entry markers), and `touchLastExecuted/`
`touchLastFinished` stamp the SUBFLOW row too (it ran).
**inner_flow** ("Inner Flow", 2026-11-24) is a subflow DRAWN INSIDE the flow: a box with no ports
holding an ordered row of elements, invoked ONLY by sub_flow/foreach (their pickers list the
canvas's inner flows FIRST, label jsmessage `inner_flow_option`, via `invokeTargets()` — never the
box holding the step itself). MODEL: membership + order live in the CONTAINER's config,
`children: [step ids]` (config, not a design-only key, because every executor input — debug
payload, `FlowDesignParserTrait`, `normalizeDesignSteps` — keeps only {id, type, name, config});
the elements are ordinary steps in `steps`/`design.steps`; the chain between them is DERIVED,
never stored in `links`. A caller stores `inner: <container step id>` INSTEAD of `subflow`
(`FlowStepConfigRules::targetOk` = exactly one of the two; `invokeKeyOf`/`invokeConfig` map the
picker keys `inner:<id>`/`flow:<id>`). Ids, not names, so renames are free; the server's save does
not check what an `inner` target points at (step rules are per step), so the editor paints a caller red itself
(`innerRefBroken()`, folded into `applyInvalidStepNames()`, re-run when a box is removed), and the
EXECUTOR's run gate checks it (`innerFlowProblem()` in `assertRunnable`: target exists and is an
inner_flow; children exist, are not triggers/inner_flows, and no element sits in two boxes).
Portability needs nothing: ids travel inside the design, and `subflow` ⇄ `subflowRef` only
rewrites the `subflow` key. EDITOR: `portCount('inner_flow') = 0`; box = 2 tiles tall × max(2
tiles, pad + n·(tile+pad)) wide with pad = half a tile (`innerBoxSize`, `stepSize()` — use it
instead of `tileSize` wherever a FOOTPRINT matters: obstacles, canvas extent, marquee, Organize);
`layoutInner()` places the elements and draws the automatic arrows INSIDE the box's own svg
(`data-role="inner-wires"`, entry arrow + one per pair, green after a Choice — port 0); boxes are
inserted right AFTER the wires svg so every tile paints above them. **FALSE LANES**
(2026-11-24): every Choice in a box has a false lane — config `branches: {<choice id>: [ids]}`
(only non-empty lanes stored, so boxes without any keep `{children}`; `innerLanesConfig`), laid
out by `innerGrid()` as a cell grid: main row on row 0, each lane starting right BELOW its Choice
on the first row where it fits and the red line (`data-branch="not-matched"`) drops straight to
it; an EMPTY lane keeps one dashed slot (`data-role="inner-slot"`) as its drop target; Choices are
handled right to left (depth first) so a left lane always passes below the right ones (a hopeless
nesting crosses instead of looping). Box = 2 tiles tall + one tile+pad per extra row. Drops go
through `innerDropTarget()` (the row's lane whose span — one slot past its end — holds the point,
else the row's nearest, else the main row); a Choice moving within its box keeps its lane but can't
go into it (`laneWithin`, flash `inner_flow_branch_cycle`); a Choice LEAVING (drag out / remove)
leaves its lane in its place (`detachFromInner`). Server: `FlowStepConfigRules::childrenOk`
(lists, ids once across all lanes) and `FlowDebugExecutor::innerChain()` — the ONE place an inner
flow becomes steps + links (lanes chained on port 0, a lane hangs off its Choice's port 1; null =
unrunnable: element missing/trigger/inner_flow, held twice, or a lane nothing reaches), used by both
the run gate and `resolveInnerTarget`. Elements
get `is-inner-child` (ports hidden by CSS, link drags refused, no anchor/Start-here menus).
Gestures: a toolbox drop inside a box → `dropIntoInner()` at `innerInsertIndex()` (count of
elements whose center is left of the release x); a SINGLE dragged step released inside a box joins
it (`endStepDrag` → `attachToInner()`, dropping its own links + Start marker; a re-drop in its own
box re-orders; `moved` guards plain clicks), an element released outside its box is detached and
stays where it was dropped, unconnected; triggers/boxes released over a box go back to `origin`
(flash `inner_flow_not_allowed`). An element always drags ALONE; a dragged box carries its
elements (`dragGroup`). Remove on a box removes its elements — after a CONFIRMATION when it holds
any (`removeSelection` → `confirmDialog`, `inner_flow_remove_confirm` / `inner_flows_remove_confirm`;
an empty box goes unasked). The box's own arrows take no pointer events, so a right-click on one
opens the BOX's menu — its Remove used to wipe the box and its elements unasked. Copy brings them along
(`copyableSelection`); paste re-points children and `inner` refs (`remapPastedInner`: pasted box
→ new id, else the original box on this canvas, else cleared + red). `normalizeInnerFlows()`
(restore + paste) is LENIENT — it drops bad children, links touching boxes/elements and a Start
marker on them instead of reporting "corrupted". Reachability follows invocations (a reachable
sub_flow/foreach makes its box + elements reachable, transitively). Context menu: "Go to inner
flow" on callers, "Called by" (this canvas's callers) on boxes. EXECUTOR: `runInnerFlow` /
`foreachInnerFlow` re-enter `execute()` with [container, ...children] and the derived chain
(`resolveInnerTarget`; `indexSteps` falls back to a leading inner_flow as the BFS root) and
`runInfo.inner` = the box name — an inner run skips `assertRunnable` and the
last_executed/last_finished stamps (a nested last_finished would mark the flow idle mid-run),
emits **inner-flow-start/-finish** (2026-11-24; payload `{inner: <box name>}`, Events summary = the
box name — before that they were subflow-start/-finish with `inner` in the payload, and old rows
still read "subflow — <box>") under the SAME flow, both in `execute()` (`nestedEventKinds()`) and
in the debug walk (`frameEventKinds()` on the frame's `inner`), keeps the caller's canvas (`$canvasSteps`, `execute()`'s 8th param) so inner
flows can call sibling inner flows, and MERGES its executed ids into the caller's trail (same
canvas — no subflowTrails). Cycle guard: `innerKey()` = `inner:<owner flow id>:<box id>` on
`subflowStack`. A failing element surfaces as `InnerFlowFailure` → `failedStepId()` paints the
ELEMENT red, not the invoker. DEBUG: `openInnerFrame()` pushes a frame on the caller's flow with
`inner {key,id,name}`, `canvas` and `canvasDepth`; responses carry `frame.canvasDepth` + `innerId`
(flowName = the box name), `debugFrameKey()` keys marks by canvasDepth so inner frames paint the
SAME tab, `isRootCanvas()` decides rootExecuted vs trails, a stepped-OVER inner invoker returns
the inner ids in its own `executedIds`, and a 'reentered' inner tick wipes only that box's marks.
RUNNING BOXES (2026-12-24): an inner flow is light ORANGE (`is-debug-running`) from the tick that
enters it until its invoker completes, then green — `trackInnerRuns()` keeps
`session.innerRuns[<canvas key>][<box id>]` (added on every tick whose frame is inside the box;
removed when an invoker whose `config.inner` is that box appears in the executed ids while the
walk is no longer inside it: the 'returned' tick, or an invoker stepped over / run through),
and the box id stays out of the green marks while it runs (the 'entered' tick reports the box as
executed). An 'entered' tick wipes the box and its elements too, so the SAME inner flow called a
second time starts orange and white again. A Foreach Loop's box shows
`<item variable> · index <i> (<i+1> of <n>)` centred inside its bottom edge
(`.aaxis-flow-editor__inner-progress`, `debug_inner_progress`), fed by the frame's new `itemVar`
and `iterations` (`debugResponse`, each-kind frames only) and the tick's `iteration`.
`paintInnerRuns()` repaints after every tick and tab switch; `clearDebugMarks()` drops it all.
Verified against flow 57 on braskem7 (two Foreach Loops over one inner flow): entered → 3×
reentered → returned (foreach_loop-1), then entered again → … → returned (foreach_loop-2).
Every visibility
toggle calls `reposition()` and the panel is viewport-capped (`max-height` + scrolling middle) so
Cancel/Confirm always stay reachable. The modal blocks Confirm on missing
values; INCOMPLETE configs are CONFIRMABLE AND SAVEABLE — the popup's section errors no longer
block Confirm (only empty/duplicate NAMES do): the config is stored as-is and the tile turns RED
(`is-config-invalid`, `markStepInvalid()`), and a flow with any red tile CANNOT RUN — Run
Now/Debug are disabled client-side (`syncDebugButtons`, jsmessage `invalid_steps_blocked`) and the
EXECUTOR enforces the same bar on every entry point (`FlowDebugExecutor::assertRunnable()` at
execute()/debugWalk() start — UI, scheduler and future triggers all pass through it, throwing
the first problem BEFORE lastExecuted is stamped). The red set is server-computed
(`invalidStepNames()`, shipped as `invalidSteps` in the flow serialization — applied at editor
load and after every save) and locally updated on each popup Confirm. A NULL (never-confirmed)
config is NOT a free pass: `isStepConfigValid` swaps it for `[]` and runs the type's arm, so a
freshly-dropped dwl_transform/choice/file op/… is exactly as red and run-blocking as a
half-confirmed one (triggers pass via `$onlyEnabled()`, parameterless placeholders via the
default arm) — the editor pre-marks those drops red client-side via `REQUIRES_CONFIG`.
**RED FIELDS** (2026-11-24): opening the popup of a RED tile paints its wrong fields with a red
border (`aaxis-flow-editor__field--invalid`, the problem as the field's tooltip — the field's own
title is kept in `data-title-before` and restored), re-evaluated live on input/change/focusout/
pointer events (after the catalogs' `ready` — selects are empty before). Green tiles are never
painted. Two sources, merged by config KEY in `paintFieldProblems()`: (1) every section declares
its rules ONCE as ordered `[configKey, () => message]` pairs via `ruled()`, which yields both the
old `error()` (first message — unchanged semantics) and `problems()` (all failing keys), plus
`fields` (config key → the control: a DWL field's `$textarea`, a combo's input, the connector
picker's VISIBLE filter via `connectorFilter()`); (2) what only the SERVER can judge — DWL that
does not parse, an invalid cron expression — comes as `invalidFields` (per step NAME: key →
message; `FlowStepValidator::problemReport()` computes errors + fields in one pass, the serializer
ships both; `(object)` so an empty map is `{}`), lands on `PlacedStep.serverProblems`
(`applyInvalidStepNames(names, fields)`; stashed per tab as `fieldProblems`; refreshed from save
responses) and applies to a key only while its value is unchanged (`sameConfigValue`). A confirm
keeps the unchanged server keys and stays RED with them (it used to turn a tile with broken DWL
green until the next save). New section rules: add them to the section's `ruled([...])` list and
its control to `fields`, or the popup cannot point at them.
**Flow HISTORY** (`aaxis_ontology_flow_history`, v1_11 + installer): every editor save of an
EXISTING flow first hands the replaced definition to `Manager/FlowHistoryArchiver` (hooked in
OntologyFlowController::save() — the pre-payload name/steps/design are snapshotted at the top of
the method). Only EXECUTED revisions are archived: skipped when the flow never ran, when
steps+design are unchanged, or when the flow's raw `last_executed` EQUALS the latest history
row's `last_executed` (string-exact on the raw column values — no run since that archive means
the replaced revision never executed and is simply overwritten). Rows: (flow_id, version 1..N
unique per flow, name, steps, design, last_executed at archive time, archived_at UTC), FK CASCADE
with the flow. KNOWN LIMIT: `last_executed` has SECOND precision — a run in the same wall-clock
second as the previously archived one is indistinguishable from "not run since". UI: the editor
tab bar's **History** button (next to **View source** in the document tools; History is
enabled only for SAVED flows, synced in syncDebugButtons) opens `openFlowHistory()` — versions
from `aaxis_ontology_flow_history_list` (`GET /flows/api/{id}/history`, exposed, flow-view ACL,
design decoded — and UPGRADED to v3 — server-side), a version select + the Data-View-style "Diff
only" toggle, and a coloured JSON pane diffing the CURRENT CANVAS `{name, design}` against the
selected revision (changes since it highlighted, removed parts struck through). **View source**
opens `openViewSource()`: the current canvas as the full document `{id, name, type, enabled,
design}` (unsaved edits included), syntax-coloured, with Copy. Both dialogs use bodyClass
`aaxis-flow-json-host` (flex body — the JSON pane follows the dialog resize handle) and render
through **`widgets/json-diff.ts`**: the JSON colouring/diff machinery EXTRACTED from the Data
View's version dialog (highlightJson, renderVersionDiffHtml, pruneToDiff, escapeHtml,
isPlainObject as pure module functions; data-view-component keeps thin private wrappers so its
call sites didn't change). Change diff behavior THERE, not in either component.
**`Manager/FlowStepValidator` owns those step rules**, now split by consumer:
`structuralErrors()` (duplicate names — the only thing that BLOCKS the editor's `save()`),
`stepErrors()` (per-step map name → first problem: completeness `isStepConfigValid`, `Cron\\
CronExpression`, DWL parse), `invalidStepNames()` (its keys), and `validate()` = both (the FULL
bar — still gates `FlowPortability::import()` and every RUN). Never re-implement a step rule in a
caller: an imported flow has to be exactly as valid as a hand-built one, or it stores something
the editor/executor chokes on (e.g. `"limit": "100"` as a string passes a loose check and then
makes the flow permanently unsavable).
Other types configure only the name so far. **Selection**: click selects a tile, dragging on empty canvas
rubber-bands a multi-selection (macOS style, blue ring = selected), any outside click clears it;
dragging a tile that belongs to a multi-selection moves the WHOLE selection (relative offsets
preserved — the leader is clamped so the entire group stays on the canvas).
**Right-click** on a tile opens a context menu: Remove (deletes the selection + its links), Copy
(see COPY / PASTE below); with a multi-selection also Align (DIRECTION-AWARE since the anchor-sides feature: each linked child is
placed one tile-gap from its parent ALONG the parent's flow-out side for that link — east=right,
south=below, … — so a green-east/red-south choice lays out as an L and all-default flows
reproduce the old left-to-right row; chains walk BFS from their heads (heads by X, cycle fallback
enters at the leftmost), heads and unconnected steps start at the leftmost selected tile's spot
sliding east past occupied cells, and an occupied target keeps advancing along ITS direction —
`claim()`, which switches PERMANENTLY to east scanning when clamped into a canvas wall, or a
west/north walk would ping-pong forever and overlap; so a link-free
selection degrades to the old X ordering) and — only when every element after the first receives
no line, none after the first is a trigger and none except the last is a Choice — Connect (chains
the selection in sequence, port 0 re-wired if used). **COPY / PASTE** (2026-11-18, `widgets/flow-clipboard.ts` — pure helpers, the component only
places tiles; the system clipboard is read/written through `widgets/clipboard.ts`,
`readClipboard()`/`writeClipboard()`, shared with the Events page's copy buttons). Copy writes the selection to the SYSTEM clipboard as JSON:
`{format: 'aaxis-ontology-flow-steps', version: 1, steps, links}`. Steps carry positions relative
to the selection's top-left, deep-copied configs, anchor sides and `invalid`. Only links with
BOTH ends selected travel. So copies move between tabs, flows and browser windows.
Right-clicking the BARE canvas (`e.target === canvas()`; tiles and wires keep their own menus)
offers Paste: `navigator.clipboard.readText()` → `pasteText()` → `parseClipboardDoc()`. That
validation is STRICT, mirroring restoreFromDesign plus ≤1 trigger. Anything else opens a popup
(`messageDialog`, `paste_invalid`); an unreadable clipboard (the async API's permission refused /
missing) opens `paste_unreadable`, which points to Cmd/Ctrl+V.
**KEYBOARD** (2026-11-18 — Cmd/Ctrl+V used to do nothing, "paste not working"): document `copy` /
`paste` handlers (`.aaxisFlowClipboard`, removed in dispose) use the NATIVE clipboard events,
which carry the text WITHOUT the async API's permission prompt. Copy writes the selection's doc
into `clipboardData` (only with tiles selected and no text selected); paste lands at the last
pointer position over the canvas (`lastCanvasPoint`, tracked by pointermove on the viewport),
else the visible top-left. `ownsClipboardEvent()` leaves the browser's own copy/paste to text
fields (target or focus in input/textarea/select/contenteditable) and to open popups (settings
panel, `.aaxis-dialog`, `.aaxis-rfm`). Known limit: Safari may fire no `copy` without a page
selection.
**UNDO / REDO** (2026-11-30): Ctrl/⌘+Z / Ctrl/⌘+Shift+Z or Ctrl+Y (document `keydown`, same
`.aaxisFlowClipboard` namespace and `ownsEditorShortcut()` gate as copy/paste — renamed from
ownsClipboardEvent; also ignored mid-gesture and while a debug session is open, since a rebuild
would end it). History = `UndoHistory {undo, redo, current}` of `UndoEntry` (deep-copied design +
its JSON `key` + red marks: invalidNames, server fieldProblems), capped by `UNDO_LIMIT` (100), one
per TAB (`EditorTab.history`, stashed/restored with the tab). Recorded from `syncDirty()` — every
mutation path ends there — via `queueUndoCapture()`, a MICROTASK, so one user action that calls
syncDirty several times (a splice: add + shift + rewire) is ONE step; `captureUndo()` pushes the
previous state only when the design JSON changed (otherwise it refreshes the marks). Applying a
state = resetCanvas + restoreFromDesign + applyInvalidStepNames, keeping scroll and the
breakpoints of steps that still exist; dirty state follows from the snapshot as usual. A new
mutation path that skips syncDirty is invisible to undo (and to Save) — always end in syncDirty.
Pasted elements:
- land with their top-left at the click (or keyboard paste) point, get fresh ids and their inner
  links remapped, and end up SELECTED;
- keep their names while free; a taken name becomes `name (copy)`, then `(copy 2)`, … trimmed to
  64 characters (`pastedName`);
- a TRIGGER is ALWAYS suffixed, because the flow is named after its trigger. Its candidates are
  also checked against the catalog's other flow names.

The canvas holds ONE trigger, so a copied trigger is LEFT OUT (warning flash) when one exists.
A pasted trigger clears the "Start here" marker (restoreFromDesign rejects start + trigger).
Pasted tiles do not avoid overlapping existing ones.
**NAME GLYPH** (2026-11-24): a Call Subflow / Foreach Loop tile shows, right after its NAME, the
icon of what it invokes — the subflow (catalog name; there once `flowCatalog()` resolved,
`prefetchCatalogs` schedules a redraw) or the inner flow box (`invokedTarget()`) — with the
target named in its tooltip (`step_link_title`). It is a text-less `<span data-role="step-link">`
inside `.aaxis-flow-editor__step-name`, so the label's text stays the name; `refreshInvokeGlyphs()`
runs with every `redrawLinks()` (and `renameStep` re-adds it). Cmd/Alt (or Ctrl)+click opens the
target: `focusFlowTab` or `revealStep(box)`; a plain click is just a click on the tile. (A pill on
the outgoing LINE was tried first and dropped — it crowded the lines.) `applyStepSettings` calls
`redrawLinks()`, so a new target/name updates the glyph and inner-flow reachability at once.
**DROP ON A LINE** (2026-11-24): a toolbox drop within 8px of a drawn line (`linkAt`, segment
distance over `linkRoutes`, kept by `redrawLinks`) — and not on a tile, which keeps the chain-after behavior — SPLICES
the new element in (`spliceIntoLink`): from → new on the line's own port (a Choice branch stays
that branch), new → to on port 0; triggers and inner flows never splice (`canSpliceType`). While
the ghost hovers such a line its wire group gets `is-splice-target` (green, thick, dashed).
**MAKING ROOM** (2026-11-30): on a line whose flow-out side is EAST or SOUTH the new element takes
the next Align spot after `from` (2×tileSize) and copies the line's anchors (`spliceAnchors`: in =
`to`'s in-side, port 0 out = the line's side, a Choice's red port the first free side — only
non-defaults stored), and `splicePlan()` shifts `to` + everything reachable from it
(`stepsFrom`, any port) along that side by JUST enough to keep one Align-gap after the new spot
(nothing moves when there is room). North/west lines, a `to` not ahead of `from`, and a loop back
to `from` keep the old plain drop (element where released, nothing moves). Other steps that end
up overlapped are not pushed.
**LIVE PREVIEW** (2026-11-30): the move is SHOWN while the ghost hovers the line —
`trackGhostLink` → `showSplicePreview()` applies the same `splicePlan` to the steps (positions
kept in `ghostDrag.preview.origin`) and draws a dashed outline where the element will land
(`data-role="splice-spot"`, `__splice-spot`); `clearSplicePreview()` puts them back the moment the
pointer leaves the line, moves over the toolbox, or the drag ends. Escape and `pointercancel`
cancel the drag (`cancelGhostDrag`). Hovering is judged on the layout BEFORE the preview
(`spliceLinkAt`: original positions + the pre-preview `routes` snapshot), or a re-routed line
would flicker the preview off and on — and the release splices into exactly the line that was
shown (`dropGhost` re-tracks the release point, clears the preview, then passes `ghostDrag.link`
to `addStepFromDrop`, which applies the plan for real). A preview never calls `syncDirty`: no
dirty state, no undo step.
Right-clicking a flow LINE offers Remove for
that single connection (each wire ships an invisible 12px-wide hit twin — the only pointer-enabled
part of the SVG layer — and highlights on hover). **Wire routing**: links are orthogonal polylines
found by A* over the dot grid (cell = spacing, tiles inflated by one clearance cell are obstacles,
turn penalty keeps runs straight, ~20k-expansion cap with a 3-segment fallback), leaving the port
through a horizontal stub and arriving horizontally into the arrow tip — so a line never runs
over/under a tile and deviates before reaching one. Where a horizontal run of one line properly
crosses a vertical run of ANOTHER, the horizontal one draws a small semicircular "jump" arc
(radius ≈ spacing/2, skipped within 2r of corners). Tile drags re-route via a rAF-coalesced
redraw (`scheduleRedraw`). Only one **trigger** step is allowed — dropping a second one
asks to replace the existing trigger, and the replacement TAKES THE OLD ONE'S PLACE: same spot,
same out-anchor sides, the old trigger's outgoing links rewritten onto the new step (the drop
position was only the gesture) — fresh name/config as usual (`{enabled: true}` seed applies). **Reachability marking**: tiles not reachable from the
trigger via the directed links gray out (`is-unreachable`, BFS in `updateReachability()` — no
trigger = everything gray), refreshed on every step/link mutation via addStep + redrawLinks.
**Sub-flow "Start here"**: with no trigger on the canvas, right-clicking an element with no
incoming line offers Start here — it becomes the reachability root, drawn as a short origin-less
arrow into its input (right-click the arrow, or the tile's Remove start, to clear). The marker
counts as the element's one incoming line, persists as `design.start` (validated on restore:
non-trigger target, no incoming link, no trigger present), and dropping a trigger asks before
removing it ("This sub-flow starts at …"). Step metadata (category/icon/label per type) is harvested
from the toolbox items' `data-step-*` attributes, so the twig is the single source of truth for
the palette. Save sends ONLY `{design}` (the v3 document — "Stored flow format") via
`aaxis_ontology_flow_api_create` / `_update`; the server checks its shape (`FlowDesign::problem`),
re-validates step types/names on its definitions and derives name, enabled, type and trigger type
from them. **Dirty tracking**: the editor snapshots {name, enabled, design} — Save
is enabled only while the snapshot differs from the last-saved one, and the exit button swaps
between Cancel (dirty) and Close (clean). Saving stays ON the page (a first save adopts the new id
into the URL via `history.replaceState` so refresh reopens the same flow) and re-arms the clean
state; every mutation path (add/move/rename/remove steps, link changes, toolbox move/visibility,
name/switch inputs, drag ends) calls `syncDirty()`. On open the editor restores from `design` (a v2
one is upgraded; strictly validated; corrupted/outdated → warning flash + empty canvas; NULL → empty
canvas).
**Debug / Run Now**: ONE split control (`data-role="run-split"`) shown only while a REAL trigger
exists (synced in `updateReachability`): the Run Now button (`data-role="debug"`) plus a caret
(`run-menu-toggle`) opening a small menu (`run-menu`, styled like the canvas context menu, anchored
under Run Now) that holds **Debug** (`data-role="debug-step"`). The menu closes on an outside
pointerdown, on Escape, or when an item is picked (`openSplitMenu('run')` / `closeSplitMenu`,
shared with the toolbox split — see the tab bar). The buttons are DISABLED only while a step is red or a session is
already open (`syncDebugButtons()`). A DISABLED flow still runs manually: the trigger's Enabled
switch gates only the AUTOMATIC runs. The server never checked the root flow's flag on these
endpoints. A sub_flow/foreach that calls a DISABLED subflow still FAILS, which is the stated
subflow rule. The twig titles are preserved (swapped for the red-steps reason only while that
blocks). Tests: context-menu probes must target `body > .aaxis-flow-editor__menu` — the split
menus share the class. Both collect the trigger
input via `collectDebugInput()` (cron/endpoint run immediately, entity_change asks for its event
first) and then open the **debugger SIDEBAR** (`data-role="debugger"`, left of the design area in
`__canvas-wrap`) instead of popups — `startDebugSession(mode, input)` SNAPSHOTS the canvas
definition (steps+links) so mid-session edits can't desync the running session, and stale
responses are ignored via session-identity checks. The sidebar holds: ONE title line — the mode
name in bold (`__debugger-mode`) with the status right after it in regular weight
(` — <step> (i/N)` / Running… / Finished / Failed: err, inline, never flashes); the VARIABLES
section (`renderVariablesList()`: one line PER top-level context entry — objects/arrays start
COLLAPSED with the count preview and expand on click, primitives inline; refreshed after every
step); a DWL EVALUATOR just before the buttons (a `createDwlField` fixed instance whose Evaluate
button POSTs {expression, context} to the exposed `aaxis_ontology_flow_debug_eval` endpoint →
`DwlTransformer::transform` against the CURRENT variables, enabled once a context exists — the
result/engine error opens in a MODAL Dialog, class `aaxis-debug-eval-error` for failures, not
inline); and the action buttons — VSCode-style, ICON-ONLY: uniform 34px squares
(`aaxis-flow-editor__debug-btn`), inline-SVG glyphs from the `DEBUG_ICONS` map drawn with
currentColor (blue; the stop button's `--stop` modifier turns it red), labels only in the
title/aria-label tooltips. Hollow red square = discard/close, |▷ continue = Run all, arc-onto-dot
= Next step (STEP OVER: an invoker runs atomically with the visit animation after),
arrow-into-dot = **Step into** (ENABLED only when the NEXT step is a sub_flow/foreach),
arrow-out-of-dot = **Step out** (ENABLED only inside a subflow frame: runs the frame to
completion — remaining foreach iterations included — in one call, landing on the caller's
invoker step). ALL FIVE stay VISIBLE in fixed positions (VSCode order, stop last) — availability
is enable/disable only, never show/hide, so buttons cannot shift under the cursor. The busy button swaps
its glyph for a spinner. A CLEANLY finished pane AUTO-DISMISSES after
`aaxis_ontology.flow_debug_autoclose_seconds` (System Configuration → Flows, default 15, 0 =
never; shipped to the editor as the `debugAutoCloseSeconds` option): a full-width DECREASING bar
under the buttons counts it down (`__debug-autoclose`, the actions row is flex-WRAP so the bar
takes its own line; only the bar updates per 100ms tick, no re-render) and EVERY button — stop
included — is disabled meanwhile; any CLICK OUTSIDE the pane (the design space) during the
countdown dismisses it immediately, the click keeping its normal effect. Failed sessions stay
open for inspection; both stepwise and Run Now panes auto-close.
**Debug** (mode 'step', `data-role="debug-step"`) is a STEP-INTO walker: one tick per POST to
`aaxis_ontology_flow_debug_step` (`FlowDebugExecutor::debugWalk()` — executeFrom is GONE). The
server owns the whole cursor: the stored blob is `{context, frames, done}` where `frames` is a
CALL STACK (root flow at the bottom; a stepped-INTO sub_flow pushes a frame, a foreach pushes one
frame and RE-ENTERS it per iteration, loop vars seeded/restored like the atomic path). One tick
is one of: executing the current frame's next step (`transition: null`); ENTERING a subflow
('entered' — the target's TRIGGER is the returned step, nothing else ran); RE-ENTERING for the
next foreach iteration ('reentered' — the editor WIPES the subflow canvas so it starts white with
only the trigger green, `iteration` says which pass); RETURNING ('returned' — the caller's
invoker step completes only now). Responses carry `frame: {flowId, flowName, depth}` (the editor
switches tabs to follow — `applyDebugTick`, session-preserving via debugVisiting — and repaints
that canvas's marks from `session.marksByFlow`), `next` ({id,name,type} of the upcoming step —
what makes the Step-into button appear) and `subflowTrails` ONLY when meaningful: a stepped-OVER
invoker's own tick (transition null → the editor's visit animation) or a Step-out 'returned'
(merged silently into that canvas's marks). Plain in-frame ticks carry NO trails — attaching the
walk bookkeeping to them made the editor bounce home after every inner step. `stepOut: true` in
the request loops ticks (stepping OVER nested invokers) until the current frame pops. The blob
is held SERVER-SIDE between calls (the `aaxis_ontology.cache` pool, key aaxis_ontology_debug_ctx.<uuid>, TTL 1h.
⚠️ NOT `cache.app`: that is node-local files, so on OroCloud the next step — served by another
node behind the load balancer — answered "The debug session expired" (fixed 2026-11-17). The pool
is declared in `Resources/config/oro/app.yml` on `oro.cache.adapter.persistent` = Redis wherever
Oro's Redis config is active, files otherwise; the controller gets it through a
`container.service_subscriber` tag keyed `Psr\Cache\CacheItemPoolInterface`, and the scheduler's
stale-session sweep + OAuthTokenProvider use the same pool —
storeDebugContext/loadDebugContext; debug-eval unwraps `blob['context']`): the client round-trips
only `contextKey`, because shipping a large context in the request body blew past nginx's
client_max_body_size; an expired key 422s with 'restart the debug'; the full-run endpoint stores
its final context too, so the sidebar evaluator works after Run Now; `runAll: true` loops ticks
(stepping OVER invokers) to the end in one call — including from MID-STACK, unwinding frames.
**INACTIVITY TIMEOUT** (`aaxis_ontology.flow_debug_timeout_minutes`, default 10, 0 = off): each
tick stamps `lastTickAt` into the blob; a step arriving after the window emits a flow-exception
event with message `debug-timeout` for the run, marks the blob `terminated` and 422s ("terminated
by timeout — restart the debug"; every later step gets the same answer). Abandoned sessions
(window closed, never stepped again) are swept by the MINUTELY scheduler
(`ScheduledFlowRunner::sweepStaleDebugSessions`, runs before the due-flows pass): any run of the
run index with trigger `debug`, NO finish/exception, and no event newer than the window
(`FlowRunIndex::staleDebugRuns`, a partial index over exactly those rows) gets the same
debug-timeout exception event, and its cached walk blob is marked terminated too.
⚠️ That sweep runs only while Oro's cron can dispatch `aaxis:ontology:flows:run-due`: it is a
UNIQUE MQ job (`oro:cron:run_command:aaxis:ontology:flows:run-due`), and a row left in
`oro_message_queue_job_unique` whose job row is GONE (braskem7, 2026-11-23: the job table was
emptied, the unique table kept 27 rows) blocks every later dispatch FOREVER — Oro's
`time_before_stale` (1800s) can only stale a job row it finds. Symptom: no scheduled runs and no
debug-timeout events at all. Check: `oro_message_queue_job_unique` rows with no new/running job of
that name.
**TRIGGER BREAKPOINT** (2026-12-24): a Debug Breakpoint on the TRIGGER of a saved flow (only the
catchable ones, `CATCHABLE_TRIGGERS` = cron / endpoint / entity_change / message_queue; `canBreak`
— a Subflow entry is only ever called) catches the flow's NEXT REAL RUN for this editor, ONCE.
Server: `Manager/FlowDebugTrap` + the DBAL table `aaxis_ontology_flow_debug_arm` (v1_25,
`Migrations/Schema/FlowDebugArmTable`, installer at v1_25; one row per armed flow: token,
user, armed_at, heartbeat_at; FK CASCADE). The editor ARMS each open tab's flow whose trigger
carries the breakpoint (`armedFlows()` / `syncTriggerArms()` — on toggle, restore, tab close,
session start/end) and heartbeats every `ARM_HEARTBEAT_MS` (4s) through
`aaxis_ontology_flow_debug_arm` (`POST /flows/api/{id}/debug-arm {token?}` → `{armed, token}`,
or `{captured: {key, trigger, capturedAt}}` once a run was caught under the token);
`_debug_disarm` drops the arm (breakpoint removed, tab closed, dispose — keepalive). Both: flow
update ACL, CSRF, exposed (run `fos:js-routing:dump`). An arm not heard from in
`HEARTBEAT_SECONDS` (90 — browsers throttle a background tab's timers to about a minute) catches
nothing, so a closed page never swallows runs. CATCH: `FlowDebugExecutor::trapForDebugger()` at
the top of every non-inner `execute()` of a SAVED flow whose runInfo trigger is REAL
(`FlowDebugTrap::REAL_TRIGGERS` = schedule / endpoint / entity_change / message_queue — never
debug or subflow) calls `claim()`: ONE `DELETE … RETURNING` (two runs together: exactly one is
caught), the run's INPUT goes to the `aaxis_ontology.cache` pool under the token (1h), the flow
is stamped last_executed + last_finished (a schedule is not due again at once) and
`FlowDebugTrapped` is thrown before anything ran (no events): the scheduler reports `debugging`,
an Endpoint call answers 202 `{success, debugging: true, message}`, an event-triggered run is
ACKED (info log). The editor, finding the capture on its next heartbeat, clears the trigger
breakpoint (`clearTriggerBreakpoint` — also in storage), fronts the flow's tab and starts a NORMAL
Debug session with input `{captureKey}`: `parseDebugDefinition` swaps in the stored input (it must
belong to the debugged flowId, else 422 "no longer available"), so big bodies never travel. While
a session is open the arms PAUSE (disarmed; a run caught in the race waits in `pendingCapture`
until the session closes). A trigger id never enters the debug request's breakpoint map (it is no
pause point). Verified on braskem7: an armed public Endpoint flow answered the first call 202 with
its body/headers captured, and ran the second call normally.
**STOP** (2026-11-24): a session the user ENDS is closed at once instead of waiting for the sweep —
`aaxis_ontology_flow_debug_stop` (`POST /flows/api/debug-stop {contextKey}`, CSRF, flow update
ACL; run `fos:js-routing:dump`) emits flow-exception `{message: "debug-stop"}` on the root flow and
marks the blob `terminated: debug-stop` (later steps: "was stopped — restart the debug"), but only
for an OPEN walk: done, terminated, expired or Run Now's plain context answer `stopped: false`.
A failing tick marks the RESUMED blob `terminated: failed` (its flow-exception is already out), so
a later stop cannot close the run twice. Editor: `closeDebugSession()` → `stopDebugRun(false)`
(step mode, not done, has a key); while a tick is in flight (`session.pending`) the stop waits
for that answer — the stale-response branch of `debugAdvance` sends it with the key it brings
back; `pagehide` and `dispose()` send it AT ONCE with `keepalive` (`apiFetch`'s 4th arg) since the
page cannot wait. **Canvas marks** (colours since 2026-11-19; the SCSS declares them in this priority order, so
the later one wins on a tile carrying two):
- EXECUTED steps are LIGHT GREEN (`is-debug-executed`, was amber `is-debug-active`) for the whole
  session: marks accumulate and are cleared only on session start/close.
- The step the NEXT Debug tick will execute is LIGHT ORANGE (`is-debug-next`, the old amber
  look): `paintDebugNext()` paints the response's `next` on the canvas of the frame it belongs to
  (`session.nextKey`, from `debugFrameKey()` — the marksByFlow keys). It runs after every tick
  and after a subflow visit comes home, and paints nothing while a visit shows another canvas,
  once the run is done or failed, or when `next` is null (the next tick returns from a
  subflow). Run Now has no orange.
- A FAILED step is LIGHT RED (`is-debug-failed`), in Run Now and Debug alike, with the error text
  in the sidebar.

**VARIABLES PANE LIMIT** (2026-11-24): the pane shows at most 100 entries per object/array (at any
depth, the top level included) and then "… N more — use the DWL evaluator" (`debug_more_items`).
The server sends the pane only a PREVIEW: `Manager/DebugContextPreview::of()` cuts every array
over `LIMIT` (100) to its first entries and returns `truncated` = JSON Pointer → true size
(RFC 6901, "" = the whole context) beside `context` (debug-step) / `output` (Run Now); the FULL
context stays in the session blob, so the evaluator still sees everything. The editor
(`renderVariablesList(context, truncated)` → `jsonTreeNode(…, TreeLimit)`) shows the true
size in the collapsed preview, and cuts what it renders itself too. The evaluator's result dialog
(`renderJsonTree`) is NOT limited — that is where the user looks at something specific.
**DEBUG BREAKPOINTS** (2026-11-24): the tile menu's "Debug Breakpoint" (`menu_breakpoint`, a
toggle shown active while set; not on triggers or inner-flow boxes — `canBreak()`) puts a red
dot on the tile (`has-breakpoint` ::before). Breakpoints are a WORKSPACE preference like the
toolbox spot, never flow state: localStorage `aaxis.ontology.flowEditor.breakpoints` =
{"<flow id>": [step ids]}, in memory (`this.breakpoints`, stashed per tab) for a never-saved
flow until its first save (save / Save all then store them). Toggling never dirties the flow;
removing a step drops its breakpoint; restore drops stale ids. Only the Debug MODE honors
them: every debug-step request carries `breakpoints` = `debugBreakpointMap()`: 'root' (the
debugged flow and its inner flows) plus each subflow REACHABLE from it (sub_flow/foreach
`subflow` targets, transitively through the catalog records) that has stored ones — read per
request, so a breakpoint added mid-session counts. Starting Debug with a non-empty map runs
straight to the first breakpoint (runAll); Continue (runAll) stops BEFORE the next step carrying
one: `FlowDebugExecutor::breakpointAhead()` checks `upcomingStep()` against the map under the
top frame's canvas key ('root' via `isRootCanvas`, else the subflow id). While any breakpoint is
set, runAll steps INTO every invoker (frame by frame — slower, but a breakpoint inside a subflow
or inner flow is reachable); without breakpoints it still steps OVER atomically. The response
then carries `breakpoint` {id,name,type} (status "paused at breakpoint …", no visit animation —
trails are stored silently) and runAll responses now ACCUMULATE: `executedIds` = everything the
walk ran on the canvas of the frame it ended in (before 2026-11-24 only the LAST tick's ids came
back, so Run all painted just the final step), `rootExecutedIds` = the debugged flow's own (kept
in `marksByFlow.root` when the pause is inside a subflow). Entry steps consumed by enter/re-enter
ticks (a subflow's trigger, an inner box) are credited to their canvas (`creditEntry`). Step out
and single ticks ignore breakpoints; Run Now and the real triggers too.
Both debug endpoints return `executedIds` (this call's successful trail —
`FlowDebugExecutor::lastExecutedIds()`, reset per execute/tick) and, on a step failure,
`failedStepId` + `executedIds` via `Exception/FlowStepFailure`. EVERY step error is wrapped —
executeStepTracked, the debug tick and entering a subflow frame catch `\Throwable` — so a
TypeError, JsonException or a PHP warning turned into an ErrorException paints its tile red too
instead of escaping as a bare 500 (until 2026-11-19 only \RuntimeException was). Those non-runtime
errors get the `Step "<name>": ` prefix (`stepErrorMessage()`); runtime ones already carry it.
Callers catching plain \RuntimeException still work. **Run Now** (mode
'run', `data-role="debug"`) executes everything in ONE POST to `aaxis_ontology_flow_debug`
(`FlowDebugExecutor::execute()`) — while it runs only the button spinner shows; the sidebar
APPEARS WHEN THE RUN FINISHES with the final context (or the failure), and the canvas marks are
painted only THEN too (no intermediate updates by design: it is one request). Aborting cannot
undo writers that already ran. NOTE: new exposed routes need
`fos:js-routing:dump --format=json --target=public/media/js/admin_routes.json`.
Cron/queue triggers run immediately; entity_change first asks for system/entity (prefilled from
the trigger's config, reusing `systemEntitySection`) + a JSON payload seeded into the context as
`payload`. Every TOP-LEVEL execution mints ONE v4 uuid up front, seeded into the context as
**`flowUuid`** (first key of the output JSON): all writers of the run stamp their upserts with
it, so several write events group under a single identity in Events/Data View. Sub-flows never
mint their own — `execute()`'s `$executionUuid` param carries the CALLER's uuid down (sub-flow
invocation itself is still unimplemented; whoever builds it must pass the current uuid). DWL
scripts use `flowUuid` DIRECTLY (renamed from the old hyphenated `flow-uuid`, which was not a
valid DWL identifier; the transformer still binds the whole context as a `context` object for
OTHER non-identifier keys, e.g. hyphenated destinations). `flowUuid` is a RESERVED destination —
`choiceResults` and the legacy `flow-uuid` spelling too (rejected in `isStepConfigValid` + the TS
panels' `destinationError()` — jsmessage `destination_reserved`). **choice** steps evaluate their
`config.expression` (DWL, required; syntax-checked on save via `stepDwlSnippets`) against the
context: truthy continues on the GREEN port 0, falsy on the RED port 1 (optional — no link ends
the flow); the verdict lands in the context under `choiceResults` (step id => bool), which is what
`executionOrder(steps, links, choiceResults)` uses to follow only the taken branch — an
undecided choice ends the walk, so `execute()` and every debug tick RE-DERIVE the order after each
executed choice (the stepper's `total` grows as branches resolve; the prefix never reorders
because every port drives one link and every step accepts one incoming). Executed for real: **entity_read** (`all`
= EVERY record via `OntologyDataApiManager::queryForFlow()` — not page-capped, optional
order_by/order_dir/limit from the step's config — `by_id` = read(); a MISSING record yields null,
not an error; `by_attribute` = the LIST of records whose attribute equals the value via
`queryForFlowByAttribute()`, [] when none match; INTERNAL-system entities read from the
OroCommerce entity itself — see `Manager/OroEntityReader` under "Data HTTP API") and **invoke
("HTTP Request")** (URL = connector server[:port] + step path; connector headers; auth=headers
merges auth_headers; auth=oauth POSTs the token path — form-encoded oauth.body + oauth.headers —
and attaches `access_token` as a bearer — the transport lives in `Manager/RestConnectorClient`
(shared with the async consumer; it throws step-agnostic `ConnectorRequestFailure`s the executor
prefixes with the step name) — REUSING the token via `Manager/OAuthTokenProvider`
(before 2026-11-17 every call fetched a new one: a foreach doubled its HTTP calls and could trip
token-endpoint rate limits): a token with `expires_in` lives in the `aaxis_ontology.cache` pool under
`aaxis_ontology_oauth_token.<connector id>` until 10% of its lifetime (max 60s) before expiry,
shared by every run/process; a token WITHOUT `expires_in` is reused only within the run that
fetched it (memory, keyed by flowUuid). A fingerprint of server + oauth settings is stored WITH
the token (never in the key, which would derive from the secret), so editing the connector
retires it. A 401 to a REUSED token invalidates it and retries the call ONCE with a fresh token;
a fresh token's 401 is final. The connector Test button (`ConnectorTester`) deliberately bypasses
the cache — it exists to prove the credentials. The step's operation/body/body_content are honoured;
TLS verification off like the toolbox proxy; JSON responses decoded, others returned raw;
HTTP ≥ 400 aborts naming the step). **The File Operations steps run for real** via
`Manager/FileConnectorTransfer` (see "File-based connector transfers" below); **dwl_transform** steps execute their DWL script via `Dwl/DwlTransformer` with
the WHOLE current context bound as variables (payload, prior destinations…), result stored under
their destination; **entity_write** steps write the context value named by `config.content`
(a single object or an array of objects) into the configured system/entity **synchronously** via
`OntologyDataApiManager::upsertRecordsSync()` — external entities: same validation +
`aaxis_ontology_data_upsert` PG function as the async Data View "Add Data" path
(`upsertRecords()`, still queued); INTERNAL entities: `Manager/OroEntityWriter` updates the Oro
rows themselves (existing records only — see "Data HTTP API"). No queue either way:
uid inferred from the entity's unique_attribute, **stamped with the flow being debugged** (the
editor sends `flowId` in the debug POST; a never-saved flow falls back to
`requireEnabledFlow(Manual)`) **and with the run's `flowUuid`** (the optional uuid arg). The
receipt stored under the destination reports the REAL outcome — `{uuid, count, upsert:
<created+changed>, changedIds: [<the upserted ids>]}` (unchanged records excluded; an EMPTY
content — null / [] / "" — is NOT an error: the write is skipped, no event row, receipt
`{uuid: <run uuid>, count: 0, upsert: 0, changedIds: []}`) — and the
event row is recorded AND completed inline (unique_ids = seen, changed_ids = upserted,
finished_at set); PG validation errors throw, naming the step. **writer/connector** writes for real
through file_system/sftp/bucket (below); rest_api/database writers emit a `_debug` placeholder;
other step types are no-ops for now. Both writers resolve their content through the SAME
`resolveContent()` (context key, or the DWL expression when `content_dwl` is on), so the two cannot
drift on how a step's content is read. `prepareUpsertBatch()` (shared by both paths)
rejects a batch that REPEATS a unique id, naming both record numbers.
**FLOW EVENTS (v1_12)** — `Manager/OntologyFlowEventEmitter` queues ONE MQ message per event
(datetime stamped at EMIT time with microseconds; producer failures are logged and swallowed —
logging never breaks a run) and `Async/OntologyFlowEventProcessor` writes the rows. WHO EMITS
WHAT: `FlowDebugExecutor.execute()` emits flow-start — or SUBFLOW-start/-finish when the run is a
NESTED one (trigger 'subflow'; flow-exception keeps its name either way) — ({trigger:
debug|schedule|endpoint|subflow,
user?: {name, email} — set by the ENTRY POINTS via the new `$runInfo` param: the flow controller's
debug endpoints pass the acting back-office user, the flow-API controller the authenticated
caller, ScheduledFlowRunner 'schedule', nested sub_flow/foreach runs 'subflow'), then
flow-exception ({message}) on failure OR flow-finish ({}) on success; `executeStepTracked` emits
one `step` ({name, type: the step TYPE KEY}) per successfully executed step — the run's trail;
stepwise debug (`debugWalk`) emits flow-start at session init, per-tick step events, subflow-
start/-finish around frames and iterations, and flow-finish when the walk completes; a failing
tick emits flow-exception for the failing frame AND every enclosing one. The executor also COLLECTS `subflowTrails()` per top-level run
([{flowId, flowName, executedIds}], union-merged per flow — reset only when subflowStack is
empty, captured in callSubflow's finally and per foreach iteration): the debug endpoints ship
them (success AND FlowStepFailure responses) so the editor can visit the subflow tabs. GOTCHA
(hit twice now): changing the entity's EVENTS const or the processor requires `supervisorctl
restart oro_message_consumer:*` — stale consumers silently REJECT new event kinds. The **`event` notification step** (IMPLEMENTED — Name + a Value that is plain
text or DWL via its toggle, config `{value, value_dwl}`; `flow_element_event` now defaults ON)
emits log-message ({message: strings verbatim, anything else JSON-stringified}). `data-upsert`
({entity, uniqueIds, changedIds}) is emitted by `OntologyDataApiManager` on the sync write paths
(store + internal-writer arms, AFTER the write succeeds — failures surface as the run's
flow-exception instead, no per-write status anymore) and by the async upsert consumer (which
emits flow-exception itself on rejected batches/crashes since no executor wraps it).
`parseUpsertResponse()` moved to `OntologyDataApiManager` as a public static (failure payloads
recognised BY SHAPE — the whole payload being `{errors: [strings]}`). REMOVED: the
OntologyDataEvent entity, OntologyDataEventRecorder and the data_events table.
**"Log event" switch** (2026-11-18, quieter logs on stable flows). Every NON-TRIGGER settings popup
EXCEPT Event's (2026-11-30: its log-message IS the event, so `logsEvents()` never writes a `step`
row for it and its merge drops a stored `log_event`)
has the switch on the LEFT of its actions row; the row has a full-width divider above it
(`__settings-actions` border-top) and Cancel/Confirm sit in `__settings-buttons`
(margin-left: auto, so trigger popups keep them right without the switch). Config `log_event:
false` is stored ONLY while the switch is off (`logEventSwitch()`, a pseudo-section appended
LAST to the popup's sections). A step left on keeps its config byte-identical, and a name-only
step left on stays `config: null`. Validator: `boolOk(log_event)` for every type
(`FlowStepConfigRules::isValid`). Executor: `logsEvents($step, $quietRun)` /
`configLogsEvents($config)`. OFF drops:
- the step's `step` row (executeStepTracked and every debug-walk emit);
- an entity_write's `data-upsert` (`upsertRecordsSync(..., $recordEvent)` → `recordUpsert()`);
- for sub_flow/foreach, the invoked runs' subflow-start/-finish (inner-flow-start/-finish for an
  inner flow) AND their trigger's step row.
  The nested `execute()` gets `runInfo.quiet` via `nestedRunInfo()`, and debug frames carry
  `quiet`, read with `?? false` because blobs from older sessions lack it.

KEPT regardless: flow-exception, the root flow-start/flow-finish, the Event step's log-message
(its purpose) and async HTTP failure log-messages. Triggers have no switch; theirs follows the run.
⚠️ REMOVING AN ENTITY CLASS (learned here the hard way): stale references survive in THREE places
that each break `oro:entity-config:update`/migrations differently — the `oro_entity_config`(+
_field/_index_value) ROWS (delete them), composer's CLASSMAP (`composer dump-autoload`) and the
doctrine metadata CACHE POOLS (`cache:pool:clear doctrine.metadata.cache
doctrine.metadata.cache.config oro_security.entity_security_metadata_provider.cache`) — clear all
three before the migration run comes back green.
**DEBUG SUBFLOW VISIT** (editor): when a debugged step of type sub_flow/foreach returns
`subflowTrails`, `visitSubflowTrails()` brings each subflow's tab to the front (`ensureFlowTab`:
reuse the open tab or open one from the flow catalog), paints its executed steps green, dwells
~1.6s each, then returns to the debugged flow's tab and REPAINTS its session marks (the switch
re-rendered the canvas — the session now tracks `markedIds`/`failedId` for exactly this). Tab
switches during the visit keep the session alive via the `debugVisiting` flag (resetCanvas skips
closeDebugSession); the sidebar shows busyAction 'visit' meanwhile. RIGHT-CLICKING a sub_flow or
foreach tile offers **"Navigate to subflow"** (only when the configured id exists as a subflow in
the catalog — checked against `catalogFlowRecords`, the SYNC copy flowCatalog() maintains since
context menus cannot await; the flow catalog is prefetched at editor load): it opens/focuses the
subflow's tab like the debug visit does (plain navigation — closes any debug session).
RIGHT-CLICKING a **subflow TRIGGER** tile offers a **"Called by"** SUBMENU (anchor-submenu style):
one child per flow whose sub_flow/foreach steps reference this subflow (scanned from the catalog
records' `steps` by config KEY `subflow`, name-sorted), each navigating like Navigate-to-subflow;
a disabled "No flow calls this subflow." child when none (or when the subflow was never saved —
no id, no callers). The catalog copy is load-time — callers created in another window appear
after a reload, or after a subflow picker's refresh button re-read the catalog.
**Run index** (v1_14, 2026-11-18 — the Events page used to GROUP BY the WHOLE event table on every
load and Refresh, and the debug sweep did the same every minute; both grew with the entire,
never-pruned history). `aaxis_ontology_flow_runs` (`Migrations/Schema/FlowRunsTable`, shared by
the installer and v1_14) holds one row per run:
- identity: flow_id, flow_name, has_start, trigger, storage (db | bucket = where its events live);
- times: start_at, first_event_at, started_at (= start_at ?? first_event_at), last_event_at,
  finished_at, finish_event, elapsed_ms;
- counters: events, and updated_at (the DB clock, the refresh cursor).

`Manager/FlowRunIndex::record()` folds every stored event, table OR bucket, from the consumer, in
one ORDER-INDEPENDENT upsert: LEAST/GREATEST on the times, events+1, and the flow-start names the
run whenever it lands. It is BEST EFFORT: the event is already stored, so the message is ACKed
anyway. The FIRST failure calls `FlowRunMaintenance::markStale()`, which raises the OUT-OF-SYNC
flag: it writes the internal config value `flow_runs_index_stale_since` (a UTC time) and logs one
error. Later failures find the flag raised and do nothing — no config write and no log line per
event. A rebuild clears the flag only when the flag predates the rebuild's start.

VALIDATED against braskem7's 70k events / 4.2k runs. `FlowRunsTable::BACKFILL_SQL` equals the old
GROUP BY on every run, and replaying all events through `record()` in RANDOM order equals the
backfill. Measured: list 53 ms → 0.45 ms, sweep 62 ms → 0.01 ms, backfill 127 ms (one-time,
v1_14 post-query, table-stored runs only).

UPKEEP lives in ONE service, `Manager/FlowRunMaintenance`, so the button, both commands and the
consumer agree on backend, window and flag:
- `rebuild(?days)` re-derives the ACTIVE backend's index. A bucket rebuild covers the history days
  (or `days`); bucket names come from the flows table and the trigger stays unknown. It records
  `flow_runs_index_last_rebuild` (JSON `{at, storage, runs, days}`).
- `markStale()`, `staleSince()` and `lastRebuild()` read and write the out-of-sync state.
- `purge()` drops the events with `datetime` < cutoff (cutoff = now − history days), in 10k
  batches; the run rows whose `last_event_at` < cutoff (`FlowRunIndex::purgeBefore`); and, whenever
  a bucket connection is CONFIGURED (toggle on or off), the bucket's day folders before the cutoff
  day (`BucketFlowEventStore::purgeBefore`, which walks the year/month/day prefixes and skips newer
  years and months). Each store is attempted independently, and a failure is logged with that
  store's count reported as null. Then every table that actually LOST rows gets a plain
  `VACUUM (ANALYZE)` (`PURGED_TABLES`: flow events, run index) — a non-blocking lock, so the
  freed space is reusable at once instead of after autovacuum, and the statistics (DB Usage's row
  estimate) are current. The report and the record carry `vacuumed` (table names). It is skipped
  inside an open transaction (VACUUM cannot run in one) and a failure is logged like a store's.
- `compact()` ("Compact tables"): `VACUUM (FULL, ANALYZE)` of the same two tables ONLY — the
  only way to hand deleted rows' space back to the disk. It REWRITES each table under an ACCESS
  EXCLUSIVE lock, so event writes (consumers) and the Events page wait meanwhile (seconds at
  braskem7's size). It runs under `SET lock_timeout = '5s'` — always `RESET` afterwards, from a
  `finally`, because the consumer's connection is reused — so a busy table is GIVEN UP with its
  error recorded instead of queueing everything behind the waiting lock. Sizes before/after go
  into `flow_history_last_compact` (JSON `{at, tables: [{table, before, after, error?}]}`,
  `lastCompact()`). Validated on PostgreSQL: deleting 75% of a table and then a plain vacuum left
  it 5.1 → 4.8 MB; VACUUM FULL → 1.2 MB.

Entry points:
- **Settings page**, right after the history days: `aaxis_ontology.flow_history_purge` (`ui_only`,
  `Form/Type/FlowHistoryPurgeType`, twig block `aaxis_ontology_flow_history_purge_widget`) shows
  the LAST purge — daily job or button alike, `FlowRunMaintenance::purge()` records it in the
  internal `flow_history_last_purge` (JSON `{at, days, cutoff, events, runs, bucketConfigured,
  bucketObjects}`; a null count renders "failed (see the log)"; recording is best effort, logged
  as the "last purge record" store) — and its **Clean up now (older than N days)** button. After
  a confirmation naming the window it QUEUES topic `aaxis_ontology_flow_history_purge`
  (`OntologyConfigController::flowHistoryPurgeAction`, CSRF, `oro_config_system` →
  `Async/OntologyFlowHistoryPurgeProcessor`, which ACKs even when a store failed — the purge
  already logged and recorded it — and rejects only a crash). It purges by the SAVED days setting.
  Below it, as a SIBLING component (if nested, the purge button's delegated handler would catch its clicks),
  the last compaction (per table `before → after`, or why it was given up) and the **Compact
  tables** button: it confirms (naming the brief lock), then QUEUES topic
  `aaxis_ontology_flow_history_compact` (`OntologyConfigController::flowHistoryCompactAction` →
  `Async/OntologyFlowHistoryCompactProcessor`; ACK even when a table was given up).
- Then `aaxis_ontology.flow_runs_index` (`ui_only`, `Form/Type/FlowRunIndexStatusType`,
  twig block `aaxis_ontology_flow_runs_index_widget`) shows "In sync." or
  "Out of sync since …", plus the last rebuild. Its **Rebuild run index** button
  (`OntologyConfigController::flowRunsRebuildAction`, CSRF,
  `oro_config_system`) QUEUES topic `aaxis_ontology_flow_runs_rebuild`
  (`Async/OntologyFlowRunsRebuildProcessor`). It is async because a bucket rebuild lists days of
  keys. The page shows the outcome after a reload.
- Both buttons are `flow-history-maintenance-component.ts` (was flow-runs-index-component): one
  generic "queue a job" button whose widget passes `{route, queued, failed, confirm?}` as page
  component options; roles `maintenance-run` / `maintenance-result`.
- `aaxis:ontology:flow-runs:rebuild [--days=N]` does the same rebuild in the foreground.
- `aaxis:ontology:flow-history:purge` runs as an Oro cron job at `15 2 * * *` (register it with
  `oro:cron:definitions:load`). It exits FAILURE when a store failed.

A RUN WITHOUT A UUID is not indexed. The only possible source is a queued
`aaxis_ontology_data_upsert` message lacking `uuid`, and every producer sets one. braskem7 has no
such rows. The list endpoint:
- returns only the ACTIVE backend's runs started within `flow_execution_history_days` (30 when
  unset; the DB arm used to show the whole history — and the daily purge now removes the rest);
- answers `{records, cursor, incremental}`;
- with `?since=<cursor>` returns only the runs whose row changed after it. The cursor is the DB
  clock − 5 s, taken BEFORE the read, so in-flight writes are re-fetched.

event-component.ts keeps a uuid → run Map: the first load replaces it, Refresh sends the cursor
and merges, sorted by startedAt desc. NEW CONSUMER DEPENDENCY: restart the consumers after
deploying.

The Events page shows ONE ROW PER RUN (from the run index, `aaxis_ontology_event_list`):
columns Flow name | UUID | Started At (the flow-start event's time; falls back to the earliest
event for start-less runs like bare consumer upserts) | Finished At (the LAST flow-finish or
flow-exception) | Elapsed (server ships `elapsedMs`, the client humanizes; null = "Running") |
Events (count) — newest started first. Row actions: **view events** (a Dialog listing the run's
events datetime ASC via `aaxis_ontology_event_run` ?uuid=; the FULL timestamp shows only on the
flow-start/flow-finish/flow-exception boundary rows — every other row shows `+<delta>` since the
PREVIOUS event, computed from the endpoint's `ms` field (micro-precision epoch millis; the ATOM
`datetime` is second-precision and would render every step as +0s) — and instead of flow name +
raw payload JSON each row carries a per-kind summary (`summarizeEvent()`): flow/subflow-start =
trigger + user.name when present, inner-flow-start = the inner flow's name, data-upsert = entity + uniqueIds/changedIds counts, step =
name (type), flow-exception/log-message = the message, finishes = nothing. A summary is one line
with an ellipsis. When it is CUT (scrollWidth > clientWidth) or holds line breaks, the row gets
`has-overflow` and shows two glyph buttons (2026-11-18):
- expand (`summary-expand`, fa-expand ⇄ fa-compress) = `is-expanded`, the whole text pre-wrapped;
- copy (`summary-copy`, fa-files-o → fa-check) = the full summary to the clipboard.

`syncSummaryOverflow()` re-checks on a ResizeObserver over the list (disconnected in the dialog's
onClose); expanded rows keep their buttons; the dialog opens with
bodyClass `aaxis-event-run-host` — a flex-column body like the DWL playground's, so the list has
NO viewport-based max-height of its own: it fills the panel, scrolls when the panel hits the
dialog's 84vh cap, and GROWS when the user drags the resize handle) and **view flow**
(opens the editor; disabled when the flow is gone). `?uuid=`
(first load pre-filters the grid, same pattern as Entities' `?system=` and Data View's
`?entity=`; consumed from the URL, the grid's `f.flowUuid` keeps it) — it is what a cmd/ctrl+click on a row's uuid-filter icon opens in a new tab; plain
click filters in place. Grid actions that NAVIGATE (entity → Data View, system → Entities, flow →
editor, the Add Flow button) honor cmd/ctrl+click too, via the grid's `navigateTo` helper (see
oro-common's CLAUDE.md).
**AUTO-REFRESH** (2026-11-30): while the page stays open it calls `load()` (the incremental
`?since=<cursor>` Refresh) every `aaxis_ontology.events_auto_refresh_seconds` (System
Configuration → Ontology → Flows; default 60). `OntologyEventController::autoRefreshSeconds()`
turns the setting into the twig option `autoRefreshSeconds`: empty = 60, ≤ 0 = off, otherwise at
least `AUTO_REFRESH_MIN_SECONDS` (10). The component arms ONE `setTimeout` after every load
(manual Refresh included, so the countdown restarts) and clears it when a load starts — requests
never stack; a load in flight is not doubled (`loading`). A timer that comes due while the tab
is HIDDEN only sets `refreshWhenShown`, and the document `visibilitychange` handler
(`.aaxisOntologyEvent`, removed in dispose with the timer) refreshes once it is visible again. The
Refresh button's title/aria-label name the interval (`auto_refresh_title`). Only the grid BODY
re-renders (`DataGrid.setRows`), so open filters and the column menu are untouched; the run-events
popup is not refreshed.
GOTCHA: the queue consumers are LONG-RUNNING php processes — they keep executing the old code until
restarted, so a change here needs `oro:message-queue:consume` restarted (plus a cache clear for the
container, since the processor's constructor arguments changed).
**Single-line DWL input** — `widgets/dwl-input.ts`, `createDwlInput({value, dwl, label?,
placeholder?, maxlength?, inputClass?})` → `{$el, $input, $toggle, value(), isDwl()}`. It is the
one-line sibling of the field below: a text input with the small pure-text/DWL switch INSIDE its
LEFT end — moved there from the right by request, 2026-11-18 — (`.aaxis-dwl-input`, which reserves 82px of padding-left and ZEROES the input's margin:
Oro's form-control margin-bottom made the wrapper 42px for a 34px input, and the switch — centered
on the wrapper — sat 4px low). Code style applies while the switch is on. A plain switch used as a
`settingsCol`'s control (trigger Enabled, endpoint Public, HTTP Async) is given the inputs' 34px
height by `.aaxis-flow-editor__settings-col > .aaxis-flow-editor__switch`, so its track centers on
their line (it used to sit 5px high). The visible label stays the host's (e.g. a `settingsCol`), and the host stores the
`<key>` + `<key>_dwl` pair. Used by the HTTP Request path; reach for it wherever a one-line value
may be an expression.
**DWL-toggled fields** render through ONE shared widget — `widgets/dwl-field.ts`,
`createDwlField({label, value, dwl, fixed?, editorClass?, labelClass?, rowClass?, $tools?, format?})`
(local relative import; also exports `prettyPrintDwl` and `formatDwl`). The widget owns the title
row — label left; optional host `$tools`, the FORMAT WAND and the pure-text/DWL switch ALWAYS
right-aligned over the textarea. The wand (2026-11-24, `data-role="dwl-format"`, the Data View's
fa-magic glyph, `format: false` leaves it out) runs `formatDwl()` — object literals with several
entries one entry per line, lists too when long (> 60 chars) or holding objects, never inside
strings/comments/parentheses, existing line breaks kept (a line it splits keeps its original
column as padding, so the lines continuing it stay put relative to it), then `prettyPrintDwl`;
idempotent. It writes through `widgets/text-edit.ts` `replaceTextUndoably()` (2026-12-16): select
all + `execCommand('insertText')`, the one way into the browser's UNDO history — `.val()` bypassed
it, so after "paste, then wand" the first Cmd+Z undid the PASTE (verified in Chrome: Cmd+Z now
restores the pasted text, then the original; redo works). Falls back to setting the value (jsdom,
a refusing browser); the caret keeps its place in the code (same count of non-blank characters
before it) and the scroll position stays; `input` fires either way (live red-field repaint). The
Data View's Add Data format wand uses the same helper. It is disabled in plain-text mode and while the host
disables the textarea (hosts that do so trigger `aaxis:dwl-sync` on it, e.g. the HTTP Request body).
A `fixed` (always-DWL) field shows the switch too, ON and LOCKED (`.is-locked`, title
`dwl_fixed_title`), so every DWL textarea reads the same: wand, then switch
(`.aaxis-dwl-field__*` block; switch visuals reused from the flow editor's small switch) — the
textarea (each host brings its sizing via `editorClass`) and the behavior: whenever DWL mode is
active (toggle turned on, opening with it on, or `fixed`) the content is pretty-printed via
`prettyPrintDwl()` and shown with code styling (`__textarea--code`, spellcheck
off). `prettyPrintDwl` (2 spaces per level, only leading/trailing whitespace changes; reworked
2026-12-16 — it used to set EVERY line to its bracket depth, which flattened each `if … else`
branch onto its condition's level): where the STRUCTURE decides, it decides — an entry (the line
after an opener or a comma) sits one level inside the line holding the bracket, a line starting
with closers at that opener line's level, header directives and `---` at the margin (before the
`---` only); every OTHER line continues the expression above it (a branch, `else`, the value
after `var x =`, the next `map` of a chain) and keeps its indentation RELATIVE to the first line
of that expression, so pasted code re-bases without losing its layout. Strings (incl. backticks)
and `//` / `/* */` comments (across lines too) never count; comment-only lines leave the state
alone; a tab is one level. Users: the connector Body content, the writer's Content (compact settings textarea — ALWAYS
a textarea so toggling changes no visuals), the transform's code (`fixed`: always-DWL, switch
locked ON) and the Entities DWL playground's script pane (`fixed`, with the limit/Run tools passed
as `$tools`, so the script pretty-prints on open too). Config flags `body_dwl` / `content_dwl` (lenient-absent bools in
`isStepConfigValid`). ON = the field is evaluated as a DWL expression against the execution
context at run time: the body result is sent as-is when a string and JSON-encoded otherwise
(`renderDwl()`); the writer content result IS the record(s) to write (`content_dwl` off keeps the
literal context-key lookup). Both parse-validate on save via `stepDwlSnippets()` → the same 422
`flow_manager.invalid_dwl`.
**SYNTAX COLOURING** (2026-12-16): in DWL mode every such textarea is coloured — a layer UNDER it
(`data-role="dwl-highlight"`, the field's FIRST child, absolutely placed — `.aaxis-dwl-field` is
`position: relative`) holds the same text as spans from `widgets/dwl-highlight.ts`
(`tokenizeDwl` / `highlightDwl`, classes `aaxis-dwl-tok--<kind>`), while the textarea's own text
and background go transparent (`__textarea--highlighted`, !important over the hosts' editor
classes; caret, selection, border and the red-field marks stay its own). The tokenizer MIRRORS
`Dwl/Language/Lexer.php` (keywords, `%dw`, `---`, the three quotes, `//` + `/* */` comments, the
`/` regex-vs-divide context, `|date|` literals, `$`…`$$$`) — keep the two in step; checked
against the PHP lexer, which e.g. reads `x matches /ab/` as two Divides, and so does the
colouring. On top it flags (`--error`: red, wavy underline) brackets that do not pair up, the
opening quote of a string that never ends, and characters the lexer refuses (`;`, a pasted
non-breaking space…). The layer copies the textarea's text and box styles (`MIRRORED_STYLES`)
and takes its CLIENT size (so a scrollbar never shifts the wrapping), re-placed by a
ResizeObserver; scrolling translates its text. Values a host writes with `.val()` fire no event,
so the field hooks the element's `value` setter to re-colour. Measured in headless Chrome: layer
and textarea boxes identical, text heights equal, glyphs overlapping exactly (also the
playgrounds' no-wrap editors scrolled both ways). Only colours may differ between tokens — bold or
italics would move the text off the caret.
**RESIZING THE DWL TRANSFORM** (2026-12-16): its code textarea resizes BOTH ways
(`__settings-textarea--resizable`, `resize: both`), and `panelFollowsTextarea()` (a
ResizeObserver) widens the popup by what the textarea outgrew and shrinks it back with it — never
below the opening width (the textarea's `min-width`, set on the first callback: Chrome re-applies
its own size during a resize drag, so resetting the width from code mid-drag does not stick) nor
past the window (the panel moves left to stay on it). Taller already worked: the panel's height
follows its content.
**Destination from the name** (2026-11-18): every Destination input is built by
`destinationInput()` and carries `data-role="destination"`. `prefillDestinationFromName()` mirrors
the NAME input into it while the user types: trimmed, with runs of spaces/"-" turned into "_". It
does so only while the destination is not the user's own: empty, the `payload` default of a step
with no stored destination, or the value it filled itself. A stored or typed destination is never
touched, and neither is a disabled one (async HTTP).
**Settings loading**: sections doing catalog fetches (`systemEntitySection`, `entityIoSection`,
`httpRequestSection`, `fileOpSection`) return a
`ready` promise; `openStepSettings` overlays a spinner (`__settings-loading`) that blocks the whole
panel (buttons included, submit guarded) until every `ready` settles, then focuses the name input.
**Scheduled execution** (`Command/RunScheduledFlowsCommand` → `Manager/ScheduledFlowRunner`): the
`aaxis:ontology:flows:run-due` command implements `CronCommandScheduleDefinitionInterface` with
`* * * * *` (register via `oro:cron:definitions:load`; Oro's cron infra must be consuming — run it
by hand for a one-off sweep). Every minute it selects candidates by PLAIN COLUMNS
(`enabled + type=flow + trigger_type='cron'`), rebuilds each flow from its saved `design` (the only
persisted shape with step ids + links) and runs the DUE ones through the same
`FlowDebugExecutor::execute()` as Run Now — so flowUuid, last_executed stamping, sync writes and
event rows behave identically; one flow's failure logs and never blocks the rest. DUE rules:
interval mode = `value unit` elapsed since `last_executed ?? last_modified` (the creation date
until first edit; datetimes compared as UTC wall-clock regardless of PHP tz); cron mode (and the
legacy `{expression}` config) = the CURRENT minute matches the expression, with a same-minute
guard against double runs; broken/unconfigured schedules and unreadable designs report
skipped/not-due, never crash the sweep.
**DWL engine** (`Dwl/`): the Language+Runtime subset of the user's php-dw DataWeave port
(BSD-3-Clause, license copy in `Dwl/LICENSE`; origin `~/Github/dw-cli/php-dw`), namespaced
`Aaxis\Bundle\OntologyBundle\Dwl\`. Three import gotchas handled in `DwlTransformer`: the AST is
ONE file with 40 classes (upstream classmap) → `loadAst()` require_onces it since PSR-4 can't;
the php↔Value bridge is local (`toValue()`/`->toPhp()`); and `Value::toPhp()` renders DWL objects
as **stdClass** (upstream keeps `{}` vs `[]` apart) — invisible in the JSON debug dialog but fatal
for `is_array()` consumers like the writer ("Record #1 must be a JSON object") → `transform()`
flattens its result to plain assoc arrays via `toPlainPhp()`, matching what readers produce
(`json_decode` assoc). PERFORMANCE (2026-08-22, facade-only — nothing to mirror): `transform()`
converts ONLY the bindings the script references — it collects every Identifier name from the
parsed AST (`collectIdentifiers`, a deliberate superset; the walker descends into EVERY object,
since AST helpers like ObjectEntry don't extend Node) and skips the rest, and builds the `context`
object ONLY when the script mentions `context`, reusing already-converted Values. Before this it
converted the ENTIRE context TWICE per call (once for `context`, once per key) — flow contexts
accumulate every destination, so each DWL call cost ~0.5s on real data regardless of what the
script used. Parsed ASTs are cached per script hash (bounded 64 entries; AST nodes are readonly so
reuse is safe; validate() warms it, and under php-fpm the static cache survives across requests) —
foreach iterations, choice evaluations and debug ticks re-run the same scripts constantly. The
remaining per-call cost is converting what the script DOES reference, once. KNOWN ENGINE GAPS
(pre-existing, surfaced while testing this): the range SELECTOR `list[0 to 2]` silently yields
only the FIRST element (ranges as selectors are unimplemented) and `match/case` with guards fails
to parse. SHAPE fixes belong at this facade; engine FEATURES are added to the engine
files and always MIRRORED to the upstream repo (namespace swap only, `DataWeave\` ↔ this bundle;
run upstream's phpunit after) so the copies never diverge — done so far for min/max-over-arrays,
Value::compare, the COMPLETE `dw::core::Arrays` module (`import * from dw::core::Arrays` →
`getCoreArraysModule()`: slice (until-exclusive) · divideBy · take/drop · takeWhile/dropWhile ·
firstWith · indexOf/lastIndexOf/indexWhere · partition {success, failure} · splitAt/splitWhere
{l, r} · join/leftJoin/outerJoin ({l, r} rows, type-tagged match keys) · countBy/sumBy/every/some),
QUOTED-KEY selectors (`payload.'my key'` / `."k"` / `..'k'` / `.*'k'` — the Dot arms accept a
STRING token besides identifiers/keywords) and the `~=` SIMILARITY operator (lexed as SimilarTo
all along but had no evaluator arm: `isSimilar()` = equal ignoring type — strict equality, else
number-vs-numeric-string compare numerically so "1.0" ~= 1, else scalar string forms; structures
and null only equal themselves),
the `mod` operator (global env function; NOTE the parser gates infix names by the
`isInfixFunction()` WHITELIST — 2-arg functions must be listed there to be used infix, the
evaluator then resolves non-builtins from the env), the structural `-` operator (`object - "key"`
removes every pair of that key, `array - item` every equal item — before, `-` was numeric-only and
coerced objects to 0, breaking the DW replace-a-key idiom `obj - 'k' ++ {k: v}`; `-` binds tighter
than `++` so no parentheses needed) and the DATE SUPPORT: `|…|` literals (ISO dates/times and `|PT1S|` periods — the
lexer falls back to the `|` operator when the pipes don't wrap something date-shaped), temporal
Values (`Value::dateTime(dt, kind)` with kind date|time|localtime|local_datetime|datetime,
`Value::period()` keeping the ISO text; both leave the engine as ISO strings via toPhp/toString),
DateTime ± Period arithmetic (null temporal propagates null so `default` catches missing dates),
`as Date/Time/LocalTime/DateTime/LocalDateTime {format: …}` and `as String {format: …}` coercions
(Java-style patterns translated by `javaDateFormatToPhp()` — yyyy-MM-dd HH:mm:ss.SSSSSS →
Y-m-d H:i:s.u; parsing uses `!`-reset createFromFormat), fractional-second periods via
DateInterval->f, and `now()` returning a real DateTime. NULL passes through every coercion.
**`read()`/`write()`** (2026-11-17 — until then both were identity stubs, so
`read('{"a":1}', "application/json").a` silently selected on a String and gave null):
`Dwl/Runtime/DataFormats` dispatches on the content type to one codec per format under
`Dwl/Runtime/Codec/` — application/json (STRICT: `{key: 'v'}` is NOT JSON and errors with a hint),
application/xml (repeated elements = repeated keys, text stays String, `nullValueOn` reader prop,
attributes NOT read), application/csv (header row → keys, `header`/`separator`/`quote`/`escape`;
lone-CR line endings — Excel "CSV (Macintosh)" — are turned into LF first, because `fgetcsv` only
breaks on LF since PHP 8.1 and such a file read as ONE header row, i.e. `[]`; without a
`separator` property the READER sniffs it from the header line — the most frequent of `,` `;` TAB
`|` outside quotes, comma on a tie — because Excel pt-BR and SAP exports use `;` and a fixed comma
read them as one column keyed by the whole header (every `row.field` null); an explicit
`separator` is never overridden, and the WRITER still defaults to `,`),
text/plain, and application/dw — DataWeave's DEFAULT for both functions, LITERALS ONLY: the reader
parses the text and refuses any non-literal node instead of evaluating it, because evaluating data
would run code DwlScriptGuard never screened. `+json`/`+xml` suffixes and `;charset=` params are
accepted; unknown content types throw. The `%dw` header/`---` separator are
optional (bare expressions work). Scripts are parse-validated on SAVE
(422 `flow_manager.invalid_dwl` with the parser message). The Format/Cli parts of php-dw were
deliberately NOT imported — upstream's `Format/` layer serves its CLI's I/O; read()/write() use the
mirrored `Runtime/DataFormats` + `Runtime/Codec/` (also copied upstream). Errors (unconfigured step, unknown
system/entity, missing connector, failed request) abort with a 422 naming the step.
NATIVE `<select>`s in the bundle's popups (step settings, the Erase popup's filter, the Flow
History version picker) use the `aaxis-select-arrow` SCSS mixin (top of ontology.scss): the
browser's own arrow sits ~4px from the right border, so the mixin drops it (`appearance: none`)
and draws a chevron 14px in (declarations only: a nested `&` in a mixin is Sonar css:S8776, and
the default cursor matches Oro's own native selects). Give any new native select in a popup the mixin; Select2-upgraded
combos (RecordFormModal, the Add Data modal) draw their own arrow and need nothing.
Gotcha fixed here once: a textarea's initial value must be set via jQuery `.val()` — a `value`
key in the `$('<textarea/>', {...})` creation map is silently ignored.

A typical CRUD field (e.g. on the Entity page) therefore lives in **several places at once** — to
add/change one, touch all of them:
1. `Entity/<X>.php` — Doctrine column + getter/setter.
2. `Migrations/Schema/AaxisOntologyBundleInstaller.php` — the column (source of truth for fresh installs).
3. A new versioned migration (see below) — to alter already-deployed DBs.
4. `Controller/<X>Controller.php` — read/validate in `saveFromJson()` **and** expose in `serialize()`.
5. `Resources/js-src/app/components/<x>-component.ts` — the record type, the form field, the
   edit-load `values`, and the save payload.
6. `Resources/translations/messages.en.yml` — label + any validation/placeholder strings.

## File-based connector transfers (`Manager/FileConnectorTransfer`)

The read/write/delete/rename half of the **file_system, sftp and bucket** connectors, used by
the "File Operations" toolbox steps (`file_read` / `file_write` /
`file_list` / `file_delete` / `file_rename` — executor `fileOperation()`: row-1 connector limited
to the three file types, a DWL-capable Path — `path`+`path_dwl`, literal text when the toggle is
off, an expression that must yield non-empty text when on (`resolveDwlText()`) — file_write adds
Content with the WRITER semantics (context key or DWL), file_rename adds New name, same
DWL-capable shape; validator arm `$fileOpOk` + per-type extras). One class covers all three
storages so a flow behaves the same whichever it points at — `supports($type)` is the single place
that answers "is this connector file-based".

**Result contract** (what lands in the step's destination variable):

| Case | Value |
|------|-------|
| read a FOLDER | a LIST of `{name, path, type: file\|folder, size, modified}`, sorted by name |
| read a FILE | its content as a plain STRING — or, with Read File's **Content type** set, the PARSED value (see below) |
| write | `{isError: false, message, path, bytes}` — file_system writes add `absolutePath` (the resolved server-side target): they land on the APPLICATION container's filesystem, so without it people hunt for the file on the host/their machine |
| delete | `{isError: false, message, path}` — FILES only (a folder path is refused, recursing is worse); a missing path fails on every storage — object storage would happily "delete" a key that never existed, so `delete`/`rename` HEAD the object first |
| rename | `{isError: false, message, path: <new>, from: <old>}` — `new_name` without `/` renames within the source folder, with `/` it is a full path against the base (= move); an EXISTING target is a failure everywhere (no silent overwrite); buckets have no rename so it is a signed server-side copy (`x-amz-copy-source`, extra signed headers via `S3RequestSigner::headers(..., $extraHeaders)`) + delete of the source — beware the S3 quirk of a 200 carrying an `<Error>` body, which the copy checks for |
| I/O failure (any) | `{isError: true, message, exception: {class, message}}` — root cause when the storage threw, the transfer failure itself otherwise, so the key is always readable |

- ⚠️ **I/O failures are RETURNED, not thrown** — a missing path or refused permission is a result
  the flow can branch on, NOT a reason to abort the run. This is deliberately unlike the rest_api
  reader (which aborts on HTTP ≥ 400). What still aborts the step is a broken *definition*: no
  server/base path/bucket configured, no credentials, phpseclib missing. `Exception/ConnectorTransferFailure`
  is what separates the two — the transfer throws it internally for soft failures and converts it to
  the payload at the ONE public boundary; a plain `\RuntimeException` escapes and aborts.
- **Folder vs file**: file_system and sftp ask the storage (`is_dir`). Object storage has no
  folders, so a bucket path counts as a folder when EMPTY or ending in `/`, and as an object key
  otherwise — a bucket "folder" read is a prefix listing (delimiter `/`, `CommonPrefixes` reported
  as `type: folder`). Consequence: a listed folder's `path` KEEPS its trailing slash so it can be
  fed straight back into the next step; file_system/sftp tolerate the slash. A slash-less key
  that is NO object (404 NoSuchKey — not a missing bucket) is then probed as `<key>/`: keys under
  it (or just its zero-byte folder marker) make it that folder, listed like the slash form
  (2026-11-25 — List Folder on `'message-forward-prod/' ++ dt` answered "Object … does not
  exist" while local/sftp listed the directory). Nothing under it, or a failed probe, keeps the
  "Object … does not exist" isError. Asymmetry left on purpose: WITH the slash, a prefix holding
  nothing lists `[]` (object storage cannot tell an empty folder from a missing one).
- **File content is NOT JSON-decoded** (again unlike the rest_api reader): a file's type is not
  knowable from the transport, so the raw string is handed over and a DWL step parses it with
  `read(content, "application/json" | "application/csv" | "application/xml")` — **or the author
  says the type on the step itself**: Read File's second settings row is **Content type** (select:
  None = raw text | application/json | xml | csv | dw; config `content_type`, any type
  `DataFormats::supports()` knows is valid, so an imported `text/csv` survives as an extra option)
  | **Reader options** (config `reader_options`, an ALWAYS-DWL object expression evaluated against
  the context — `{header: false}`, `{separator: payload.sep}`; single-line `createDwlInput({fixed:
  true})`, disabled and NOT stored while the type is None). The executor
  (`readFileContent()`) then runs `read(content, contentType, readerOptions)` on the TEXT the
  transfer returned — a folder listing or an `isError` payload passes through unparsed. Options
  that are not an object, and content that does not parse, FAIL the step (`Step "X": read: …`):
  the author asked for that format, so garbage is surfaced, not returned as a branchable result.
  Validation: `FlowStepConfigRules::fileReaderOk()` (type supported, both strings) + the
  `reader_options` DWL syntax check in `FlowStepValidator::DWL_FIELDS`.
- ⚠️ **File TEXT always reaches the context as UTF-8** (`FileConnectorTransfer::utf8Text()`): the
  context is JSON (debugger responses, run events) and `json_encode` refuses non-UTF-8, so a
  Latin-1 file used to break the run before any step could parse it. Valid UTF-8 (BOM included —
  `read()` drops it) is untouched; a UTF-32/UTF-16 BOM decodes by it (Excel "Unicode text");
  content with a NUL byte is BINARY and passes through untouched; anything else is decoded as
  Windows-1252 (Excel's "CSV" on Western/Brazilian machines — every byte maps, nothing is lost).
  Consequence: a read → write copy of a Latin-1 text file writes UTF-8.
- ⚠️ **file_system reads/writes are confined to the connector's `base_path`** (`localTarget()`):
  a flow author types the path, so without the containment check a step could read `/etc/passwd`
  through a connector scoped to an import folder. Paths that do not exist yet (every write target)
  are checked LEXICALLY, since `realpath()` returns false for them.
- Local writes do **not** create missing folders — a typo would otherwise scatter directories
  instead of reporting the mistake.
- Bucket writes are `PUT` with a signed body: `S3RequestSigner::headers()` takes a `$payloadHash`
  for that (omit it and an empty body is signed). The URL is built with the signer's public
  `encodePath()`/`encodeQuery()`, because `http_build_query()` renders a space as `+` while SigV4
  demands `%20` — a mismatch there is an instant signature failure.
- SFTP needs **phpseclib3** (no ext-ssh2 fallback here, unlike `ConnectorTester`); without it the
  step aborts with an instructive message.

## Flow portability (export / import)

`Manager/FlowPortability` moves a flow between environments as a JSON document; the flows grid has a
per-row **Export** action and an **Import Flow** button (gated on `aaxis_ontology_flow_create`, so it
matches the endpoint). Endpoints: `GET /flows/api/{id}/export` (view ACL) and
`POST /flows/api/import` (create ACL + CSRF, 2 MB cap, outer+inner `json_decode` with
JSON_THROW_ON_ERROR and depth 64 — the client posts the file TEXT and the server decodes it, so a
malformed file fails the same way as any bad document).

WHY it is not just "dump the jsonb": a flow already names systems/entities rather than pointing at
ids, but connector steps hold the numeric `config.connector` and Call Subflow steps the numeric
`config.subflow` (the target flow's id) — both meaningless elsewhere. Export rewrites them to
`connectorRef: {name, type, system}` / `subflowRef: {name}` (flow names are unique, so the name IS
the identity) in BOTH `steps` and `design.steps` (each carries its own copy of every config) and
adds an `entities` manifest with each referenced entity's `uniqueAttribute` — the piece step
configs do NOT carry, and what requirement (d) checks. Import resolves the descriptors back to
local ids and drops the refs.

Document: `{format: 'aaxis-ontology-flow', version: 2, exportedAt, flow: {name, type, design},
entities: [{system, entity, uniqueAttribute}]}` (design = the v3 document; 2026-11-30 — version 1
carried `steps` + a v2 design and is STILL IMPORTED: the two must agree, then
`FlowDesign::upgrade($design, $steps)` brings it to v3, building the design from the steps when a
file has none). `flow.type` is informational — import always recomputes type/triggerType from the
design's steps.

Import refuses (collecting EVERY problem into `FlowImportException::getErrors()`, rendered as a list
in the dialog): wrong format/`version` (1 and 2 are read); a design that is not v3 after the v2 upgrade (≠ `OntologyFlow::DESIGN_VERSION`; **that
PHP constant mirrors DESIGN_VERSION in flow-editor-component.ts — keep them in step**; a mismatched
canvas would still be SCHEDULED and executed, since `ScheduledFlowRunner` reads `design.steps`, while
the editor calls it corrupted and opens empty = an uneditable running flow); a version-1 file whose
`steps` and `design.steps` describe different flows; a taken name; a leftover
RAW `config.connector` or `config.subflow` id (the exact cross-environment mis-binding this feature
exists to prevent); a connector ref missing name/type/system (a partial descriptor used to match
loosely) or a subflowRef without a name; an unmatched or ambiguous connector; a subflowRef whose
name matches NO flow here (**the referenced subflow must be imported FIRST — callers after their
subflows**) or matches a flow that is not TYPE_SUBFLOW; an entity missing here or keyed by a
different unique attribute; a malformed step element (never silently truncate a flow); and anything
`FlowStepValidator` rejects. Export refuses a `config.subflow` pointing at a missing or wrong-type
flow (like a missing connector: the flow is already broken). Imported flows are always created
**disabled** (requirement e).

KNOWN GAPS (deliberate, surfaced to the user): a referenced entity/system that exists here but is
DISABLED imports clean and 422s on the first run — reporting it needs a warnings channel the
response shape does not have yet; export does not detect ambiguity in the SOURCE environment
(connector names are not unique — no unique index on `(system_id, name, type)`); and subflow
references travel by NAME with no manifest, so a same-named-but-different subflow in the target
environment binds silently, there is no bulk import (subflows one file at a time, callers after),
and MUTUALLY-referencing subflows cannot be imported at all (each demands the other pre-exist).
(`invoke`'s `connector` id, `sub_flow`'s `subflow` id and entity_read/entity_write's system+entity
ARE covered: the connector ⇄ connectorRef and subflow ⇄ subflowRef rewrites and the entity
manifest match by config KEY, not by step type.)

## JS / TypeScript — NEVER hand-edit the compiled `.js`

⚠️ **No class-field initializers in `BaseComponent` subclasses.** Oro's `BaseComponent` constructor
calls `initialize()` — so TS field initializers (`private foo = {}`) run **after** `initialize()`
(fields are `undefined` during it, and the initializer then overwrites anything `initialize()`
assigned). Declare fields as `private foo!: T;` and assign them at the top of `initialize()`
(see `flow-editor-component.ts`). Plain classes (e.g. the DataGrid widget) are unaffected.

⚠️ **`tsc` does not catch a missing method on `this` in these components**: Oro's `BaseComponent`
is typed `any`, so every `this.whatever` type-checks. Hit once (2026-11-18): a docblock that lost
its closing `*/` swallowed a whole method into the comment, `tsc` stayed green, and only the
Vitest suite failed (`this.connectorPicker is not a function`). Run the tests, not just `tsc`.

`.ts` sources live in `Resources/js-src/`; the `.js` in `Resources/public/js/` is **generated** by
`tsc` (CommonBundle's `TypeScriptCompiler`, wired in `services.yml` and run on `oro:assets:build` via
`CompileTypeScriptOnAssetsBuildListener`). Edit only the `.ts`. **Only the `.ts` is committed** — the
emitted `.js` is git-ignored and rebuilt at asset-build time (the build fails loudly if `tsc` is
missing, and recompiles even under `vendor/aaxisdigital/oro*`).

**REQUIRED after ANY TypeScript change** — the browser loads from the webpack `public/build/`
output, NOT from `Resources/public/js`, so regenerating the `.js` alone is not enough:

```bash
docker compose exec php php bin/console oro:assets:build --env=dev   # compiles TS + webpack-bundles into public/build
```

(Don't pass `admin` as a theme — it's a reserved build name; the back-office is the `admin.oro`
theme and is built when you run with no theme arg.)

**REQUIRED after ANY change to `Resources/translations/*.yml`** — new/updated keys won't resolve
in the UI until loaded into the DB-backed translation store. Three gotchas:

- **Placeholders are `{{ name }}`** in BOTH domains — Oro's JS translator sets the placeholder
  prefix/suffix to `{{ ` / ` }}`, so a single-brace `{count}` renders LITERALLY. Four jsmessages
  keys had that bug until 2026-11-18 (saved_all, copy_done, foreach_item_reserved,
  endpoint_path_reserved). Literal braces that are not placeholders (`/orders/{id}`) are fine.
- **Domain split.** JS labels (`__()`) read the **`jsmessages`** domain → put them in
  `jsmessages.en.yml`. Server-side strings (PHP `$this->trans()`, Oro entity-config labels,
  datagrids) read **`messages`** → `messages.en.yml`. A label used in BOTH the TS grid/form and
  server-side must live in BOTH files. Symptom of the mistake: the UI shows the raw key + a `*`.
- **Stale catalogue cache.** `oro:translation:load` reads Symfony's cached catalogue, so a
  just-edited YAML can be silently skipped (it reports success but the key never lands in the DB).
  Drop the dev catalogue first (this is NOT the full `cache:clear`):

```bash
docker compose exec php sh -c 'rm -f var/cache/dev/translations/catalogue.en.*'
docker compose exec php php bin/console oro:translation:load --env=dev
```

Run these for the env you're testing in — the user tests in **dev** (`--env=dev`). Building/loading
under `--env=prod` warms prod's build + caches, not dev's, so dev won't reflect the change. Do **not**
run `cache:clear` automatically — the user clears the dev cache themselves when needed.

## Schema / migrations

Pre-production but **DDL has already been run on live DBs**, so this bundle uses versioned
migrations (unlike CommonBundle's edit-the-installer-only rule). For each schema change:
1. Update `Migrations/Schema/AaxisOntologyBundleInstaller.php` (keeps fresh installs correct).
2. Bump its `getMigrationVersion()` to the new `vN_M`.
3. Add `Migrations/Schema/vN_M/<Description>.php` implementing `Migration` (guard with
   `if (!$table->hasColumn(...))`). Oro skips this migration on fresh installs (version ≤ installer
   version) and runs it on existing DBs (version > their recorded version).

⚠️ Still pre-release: **breaking schema changes are OK but confirm with the user first.**

## Data upsert flow

`Migrations/Schema/OntologyDataFunctions.php` ships PostgreSQL functions (validation, diff/merge,
upsert) added as post-queries by the installer. The async path is
`Async/Topic/OntologyDataUpsertTopic` + `Async/OntologyDataUpsertProcessor` (message-queue).
Changing a function = edit it there + a `vN_M/ResyncDataFunctions` migration replaying `all()`
(v1_10, v1_15).

**`aaxis_ontology_data_upsert` is SET-BASED (v1_15, 2026-11-24).** After validation it writes
the whole batch in ONE statement: a MATERIALIZED `plan` CTE (each record joined to its live row
and to its highest surviving history version → action insert / same / update + the version),
then the inserts, the history archive and the updates as data-modifying CTEs over it, and the
response aggregated once (`jsonb_object_agg`). The old per-record loop grew its response with
`v_changes := v_changes || …`, which COPIES the whole object per record — O(N²): 4k records
took 26 s, and a flow writing a big SAP file pinned a Postgres CPU until the PHP container was
restarted. Now (PG 18, 31-key records): 50k inserts 1.4 s, 50k unchanged 0.6 s, 50k updates
3.4 s. Never accumulate into a jsonb/text variable inside a loop in these functions.
- RESPONSE: `{uuid, entity_id, payload: {<uid>: null | {uuid, version}}}` (null = unchanged).
  The record's payload/diff is NOT echoed anymore (it made the response as large as the batch);
  both callers only need changed-vs-unchanged (`OntologyDataApiManager::parseUpsertResponse`).
  `aaxis_ontology_jsonb_diff` is therefore no longer called by the upsert (kept, harmless).
- `aaxis_ontology_jsonb_diff_previous` iterates only the keys whose value differs, and
  `aaxis_ontology_jsonb_deep_merge` is `p_old || p_new` plus a recursive merge of the keys that are
  objects on both sides (it did a whole-object `jsonb_set` per key).
- Validated against the previous definitions in a throwaway postgres:18.3 container: the same
  17-batch sequence (inserts, re-runs, partial/nested/array updates, non-object payloads, history
  from an earlier generation, NULL payloads, every validation error, empty batch, two entities)
  left identical data + history rows and identical responses (old ones reduced to
  `{uuid, version}`), and the two helpers matched on all 625 pairs of a tricky-value grid.

## Stored flow format (design v3, 2026-11-30)

A flow is stored as ONE document, the `design` column (`Manager/FlowDesign.php` ⇄
`Resources/js-src/app/widgets/flow-design.ts` — keep them in step):

```
{version: 3,
 steps:  [{id, type, name, config}],               // what the flow IS — no coordinates
 links:  [{from, fromPort, to}],                   // step ids
 start:  <step id> | null,                         // triggerless subflow entry marker
 layout: {<step id>: {x, y, inSide?, outSides?}}}  // how it is DRAWN (anchor sides only when changed)
```

Before, the definitions were stored TWICE — the `steps` column (`[{type, name, x, y, config}]`) and
`design.steps` (v2: `{id, type, name, x, y, config, inSide?, outSides?}`) — with drawing data mixed
into both. v1_21 (`MergeFlowStepsIntoDesign`, a PRE query `ConvertFlowDesignsQuery` so it can still
read `steps`) upgraded every flow AND history row and dropped `steps` from both tables.
- Server: `OntologyFlow::getSteps()` is DERIVED (`FlowDesign::steps()`) — validator, computeType/
  Enabled/TriggerType, deriveFlowName, problemReport all read the definitions. The runners and the
  executor read `design.steps` + `links` as always (ids/types/names/configs only), so v2 and v3 run
  alike. `FlowDesign::upgrade()` (v2 → v3; null + legacy steps → v3 with ids `step-N`) runs on
  save, on the history endpoint and on import; `FlowDesign::problem()` checks the shape a save
  must have (unique ids, links/start pointing at steps, a numeric x/y for EVERY step, no layout of
  unknown ids) — 400 `Invalid design…`. `FlowStepValidator::normalize()` no longer wants x/y.
- Editor: `currentDesign()` writes v3; `restoreFromDesign()` upgrades v2 (`upgradeDesign`) and
  merges the layout back (`placedSteps` — ONLY layout keys, a layout entry never overrides a
  definition; a step without a position = corrupted). Save sends `{design}` only.
- The clipboard document (`aaxis-ontology-flow-steps`) is a separate transfer format and still
  carries relative positions inside its steps.

## Bucket entity-data backend (`use_bucket_for_entity_data`)

While the System-Configuration toggle **Use Bucket for Entity Data** is ON (and the Bucket page's
connection is complete), EXTERNAL entities' records live on the S3 bucket instead of
`aaxis_ontology_data`/`_history` — the two backends are INDEPENDENT stores: flipping the toggle
does NOT migrate rows either way (agreed scope; old DB rows simply stop being shown/served).
Internal entities are untouched (always the Oro tables). **Per-entity storage mode**
(2026-11-30, replaced the v1_13 `force_db_storage` flag — v1_19 adds `storage_mode` and maps
true → `db`, v1_20 drops the flag): the entity form's **Storage** dropdown (row 2, after Unique
attribute and Enabled; disabled for internal systems) = `OntologyEntity::STORAGE_MODES`:
`default` (Use Default — follows the toggle), `db` (Always DB — the escape hatch for hot entities
where the bucket's LIST+GET-per-record full reads are too slow) and `bucket` (Always Bucket — on
the bucket even while the toggle is OFF, as long as a connection is configured; without one it
stays in the DB). Always Bucket is OFFERED only while the toggle is on (twig option
`bucketForEntityData` = `oro_config_value(...)`) or when the entity already has it, and the save
endpoint refuses a NEW `bucket` while the store is off (422 `storage_mode_bucket_unavailable`;
unknown values `storage_mode_invalid`). EVERY routing decision goes through ONE static,
`Manager/EntityStorage::bucketBacked($entity, $store)` (static so mocked stores still work; it
asks the store's `isEnabled()` / new `isConfigured()`) — manager reads/writes, the async
consumer, the eraser, the payload reader (counts, playgrounds) and the Data View list, which is
now PER ENTITY: with no bucket-backed entity it reads the table as always, otherwise bucket rows
for those and ONE `findBy(['entity' => <the others>])` for the rest. Purge-all clears bucket
objects whenever the STORE is enabled or the entity is bucket-backed — even for Always DB
entities (stale objects from before the mode changed must go too).

Object layout (the entity segment is the entity ID — names are only unique PER SYSTEM and change
on rename; the uid segment is rawurlencoded so a "/" inside it can't fork keys):
- latest:  `{base_path}/entity-data/{entity-id}/{uid}.json`
- history: `{base_path}/entity-data-history/{entity-id}/{uid}/{yyyymmddhhmiss}/{version}/{uuid}.json`

⚠️ The LATEST key deviates from the originally-sketched `{uid}/{ts}/{version}/{uuid}.json` shape
ON PURPOSE: a fixed key makes a read ONE GET (no list-and-pick-newest), an upsert an overwrite
(no stale "latest" object to clean up), and `entity-data/{entity}/` list exactly the live record
set (count = key count). The per-version metadata rides inside the ENVELOPE every object stores:
`{entityId, entity (name, informational), uniqueId, version, uuid, updatedAt, payload}` — which is
also how ARCHIVING knows its key: the upsert GETs the current latest anyway (merge + unchanged
check), and that envelope supplies the date/version/uuid the history key is built from. History objects are FULL SNAPSHOTS of
their version — unlike the DB path's reverse-diffs — so retrieval needs no reconstruction.

Pieces:
- `Manager/OntologyBucketClient` — SigV4 get/put/delete/list (list-objects-v2 WITH continuation
  tokens) against the CONFIG bucket: endpoint URL parsed like the config test, keys decrypted via
  oro_security.encoder.default, path-style addressing, errors never carry credentials.
  `isEnabled()` = toggle AND endpoint+bucket+keys present.
- `Manager/BucketEntityDataStore` — the domain ops: readLatest / listLatest (one LIST + one GET
  per record — N+1 by design, fine for moderate volumes) / countLatest (keys only) / versions /
  purgeEntity (live + history) / upsertBatch. Upsert mirrors the PG function EXACTLY: incoming
  payloads DEEP-MERGE into the existing one (objects merge recursively, arrays/scalars replace —
  `deepMerge()`), a write that changes nothing is SKIPPED (merged-equality via `jsonEquals`,
  key-order-normalized), new records start at max(history)+1 and updates archive the previous
  snapshot at GREATEST(live, max(history)+1) — version continuity across delete/recreate included.
- Branch points, all guarded by "external entity + store enabled": `OntologyDataApiManager`
  (`isBucketBacked()`) — read / query (PHP mirror of the SQL filters: text-form compare,
  LIKE→regex, numeric </> when both sides numeric; same invalidQuery errors) / queryForFlow
  (jsonb-ish ordering via `compareJsonValues`) / queryForFlowByAttribute / upsertRecordsSync
  (same data-upsert EVENT + `{uuid, seen, changed}` receipt). The QUEUED path still queues —
  `Async/OntologyDataUpsertProcessor::bucketUpsert()` branches at consume time (constructor
  gained the store: RESTART THE CONSUMERS after deploying). `OntologyDataController::listAction`
  serves bucket rows (synthetic string id `bucket:{entityId}:{uid}` + `bucket: true`; the
  data-view component routes the Versions action to `aaxis_ontology_data_versions_by_key`
  ?entityId&uniqueId, since bucket rows have no numeric id) sorted updatedAt DESC across all
  external entities — one LIST per entity + one GET per record, the page's known cost.
  `OntologyEntityController`: recordCount / dwl count / playground payloads / purge (bucket purge
  PLUS the DB deletes, clearing pre-switch rows).
- Verified end-to-end against the real OCI bucket (probe 2026-08-22): insert/merge-update/
  unchanged-skip/read/order/filter/versions/purge all matching the DB path's behavior, keys
  landing exactly in the layout above.

## Verify after changes

This project runs in **Docker** — all PHP/console commands go through the `php` service
(local PHP is 8.4; the container is 8.5, which the app requires):

```bash
docker compose exec php php bin/console oro:migration:load --dry-run --show-queries   # preview DDL
docker compose exec php php bin/console oro:migration:load --force                    # apply
docker compose exec php php bin/console oro:assets:build --env=dev                   # after any .ts change
docker compose exec php php bin/console oro:translation:load --env=dev               # after any translations change
docker compose exec php php bin/console fos:js-routing:dump --env=dev                # after adding an expose'd route
docker compose exec php php bin/console debug:router | grep aaxis_ontology
```

`cache:clear` is intentionally omitted — the user runs it themselves when needed (dev mode).

## Tests

- **PHP** — `Tests/Unit`, PHPUnit **9.6** (the version the Oro 7.0 platform pins; write `@dataProvider` docblocks, no `withConsecutive`).
  From an Oro application that has this bundle installed:
  `php vendor/phpunit/phpunit/phpunit -c vendor/aaxisdigital/oro-ontology/phpunit.xml.dist` (add `--coverage-text` with pcov/xdebug loaded).
  `Tests/bootstrap.php` finds the app's autoloader (override with `AAXIS_AUTOLOAD`) and pins this bundle's namespace to the working copy, so it never tests a stale `vendor/` copy.
  CommonBundle is taken from the sibling `oro-common` checkout (`AAXIS_COMMON_DIR` overrides).
  `Tests/Unit/DependencyInjection/ServiceWiringTest` loads the real `services.yml` and fails if a service names a missing class or passes the wrong number of constructor arguments — keep it green when refactoring constructors.
- **TypeScript** — `Tests/js/**/*.test.ts` (kept outside `Resources/js-src`, so `tsc` never emits them), Vitest + jsdom: `npm install && npm test` (`npm run test:coverage`).
  `vitest.config.ts` aliases Oro's AMD modules (`orotranslation/js/translator`, `routing`, `oroui/js/messenger`, `oroui/js/modal`, …) to the stand-ins in `Tests/js/stubs/`; jQuery is the real one. Extend a stub additively when a test needs more of it.
- **Sonar coverage scope**: everything counts except `Migrations/**`, `*Bundle.php`, `Resources/js-src/types/**` (they need a live DB/container or are pure declarations). Do not add `@codeCoverageIgnore`/`v8 ignore` to reach a number.
- Several Sonar findings are **triaged on purpose** (FALSE-POSITIVE/WONTFIX with a written rationale in the SonarQube UI): the `/* @theme: admin.oro; */` directive at the top of each SCSS file is Oro's theme marker, not commented-out code — do not remove it.
