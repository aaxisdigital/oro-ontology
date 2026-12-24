<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Dwl\DwlTransformer;
use Aaxis\Bundle\OntologyBundle\Manager\FlowStepValidator;
use PHPUnit\Framework\TestCase;
use Symfony\Contracts\Translation\TranslatorInterface;

class FlowStepValidatorTest extends TestCase
{
    private FlowStepValidator $validator;

    protected function setUp(): void
    {
        $translator = $this->createMock(TranslatorInterface::class);
        $translator->method('trans')->willReturnCallback(
            static function (string $id, array $params, string $domain): string {
                self::assertSame('messages', $domain);
                $suffix = $params === [] ? '' : ' ' . json_encode($params, JSON_UNESCAPED_SLASHES);

                return str_replace('aaxis.ontology.flow_manager.', '', $id) . $suffix;
            }
        );
        $this->validator = new FlowStepValidator(new DwlTransformer(), $translator);
    }

    private static function step(string $type, ?array $config, string $name = 'S'): array
    {
        return ['type' => $type, 'name' => $name, 'x' => 0, 'y' => 0, 'config' => $config];
    }

    public function testNormalizeKeepsTheDefinitionOfEachStep(): void
    {
        self::assertSame([], $this->validator->normalize(null));
        self::assertSame(
            [
                ['type' => 'cron', 'name' => 'Nightly', 'config' => ['expression' => '* * * * *']],
                ['type' => 'logger', 'name' => 'Log', 'config' => null],
            ],
            // Ids, positions (a design keeps them in its layout) and anything else are not part of it.
            $this->validator->normalize([
                ['id' => 'a', 'type' => 'cron', 'name' => '  Nightly ', 'config' => ['expression' => '* * * * *'], 'extra' => 1],
                ['type' => 'logger', 'name' => 'Log', 'x' => 'left'],
            ])
        );
    }

    /**
     * @dataProvider malformedStepLists
     */
    public function testNormalizeRejectsMalformedLists(mixed $raw): void
    {
        self::assertNull($this->validator->normalize($raw));
    }

    public static function malformedStepLists(): array
    {
        $ok = ['type' => 'logger', 'name' => 'L', 'x' => 0, 'y' => 0];

        return [
            'not an array' => ['steps'],
            'not a list' => [['a' => $ok]],
            'not a step' => [[$ok, 'junk']],
            'unknown type' => [[['type' => 'teleport'] + $ok]],
            'blank name' => [[['name' => '  '] + $ok]],
            'non-string name' => [[['name' => 5] + $ok]],
            'overlong name' => [[['name' => str_repeat('é', 65)] + $ok]],
            'list config' => [[['config' => [1, 2]] + $ok]],
            'scalar config' => [[['config' => 'x'] + $ok]],
        ];
    }

    public function testNormalizeAcceptsASixtyFourCharacterName(): void
    {
        $name = str_repeat('é', 64);

        self::assertSame($name, $this->validator->normalize([['type' => 'logger', 'name' => $name, 'x' => 0, 'y' => 0]])[0]['name']);
    }

    public function testStructuralErrorsBlockDuplicateNamesAndMissingTriggers(): void
    {
        self::assertSame([], $this->validator->structuralErrors([self::step('cron', null, 'A'), self::step('logger', null, 'B')]));
        self::assertSame(
            ['step_names_unique', 'trigger_required'],
            $this->validator->structuralErrors([self::step('logger', null, 'Same'), self::step('event', null, 'sAME')])
        );
    }

    public function testValidateCombinesStructuralAndPerStepProblems(): void
    {
        self::assertSame(
            ['trigger_required', 'invalid_step_config {"{{ name }}":"Log"}'],
            $this->validator->validate([self::step('logger', [], 'Log')])
        );
        self::assertSame([], $this->validator->validate([self::step('subflow', null, 'Entry')]));
    }

    public function testStepErrorsReportTheFirstProblemPerStep(): void
    {
        $steps = [
            self::step('cron', ['mode' => 'cron', 'expression' => 'not a cron'], 'Bad cron'),
            self::step('dwl_transform', ['code' => '{', 'destination' => 'out'], 'Bad dwl'),
            self::step('dwl_transform', ['code' => '{', 'destination' => 'flowUuid'], 'Both'),
            self::step('dwl_transform', ['code' => 'payload', 'destination' => 'out'], 'Fine'),
        ];

        $errors = $this->validator->stepErrors($steps);

        self::assertSame(['Bad cron', 'Bad dwl', 'Both'], array_keys($errors));
        self::assertSame('invalid_cron {"{{ name }}":"Bad cron"}', $errors['Bad cron']);
        self::assertSame(
            'invalid_dwl {"{{ name }}":"Bad dwl","{{ error }}":"Expected RIGHT_BRACE but got EOF \'\' at line 1, column 2"}',
            $errors['Bad dwl']
        );
        self::assertSame('invalid_step_config {"{{ name }}":"Both"}', $errors['Both']);
        self::assertSame(['Bad cron', 'Bad dwl', 'Both'], $this->validator->invalidStepNames($steps));
    }

    public function testTheProblemReportNamesTheFieldsOnlyTheServerCanJudge(): void
    {
        $badDwl = 'invalid_dwl {"{{ name }}":"%s","{{ error }}":"Expected RIGHT_BRACE but got EOF \'\' at line 1, column 2"}';
        $report = $this->validator->problemReport([
            self::step('cron', ['mode' => 'cron', 'expression' => 'not a cron'], 'Bad cron'),
            // Every failing DWL field, by config key; a missing destination is the editor's to show.
            self::step('invoke', ['connector' => 1, 'path' => '{', 'path_dwl' => true, 'body_content' => '{', 'body_dwl' => true], 'Two'),
            // A DWL field whose toggle is off is plain text — never judged.
            self::step('logger', ['message' => '{', 'message_dwl' => false], 'Text'),
            self::step('dwl_transform', ['code' => 'payload'], 'Missing only'),
        ]);

        self::assertSame(['Bad cron', 'Two', 'Missing only'], array_keys($report['errors']));
        self::assertSame([
            'Bad cron' => ['expression' => 'invalid_cron {"{{ name }}":"Bad cron"}'],
            'Two' => ['body_content' => sprintf($badDwl, 'Two'), 'path' => sprintf($badDwl, 'Two')],
        ], $report['fields']);
        // The first problem stays the completeness one when the config is incomplete too.
        self::assertSame('invalid_step_config {"{{ name }}":"Two"}', $report['errors']['Two']);
    }

    public function testAnElementThatNoLongerExistsIsBroken(): void
    {
        $steps = [self::step('cron', ['enabled' => true], 'Tick'), self::step('ms_teams', ['message' => 'x', 'webhook' => 'https://a.b'], 'Teams')];

        $message = 'unknown_step_type {"{{ name }}":"Teams","{{ type }}":"ms_teams"}';
        self::assertSame(['Teams' => $message], $this->validator->stepErrors($steps));
        self::assertSame($message, $this->validator->unknownTypeError($steps));
        self::assertNull($this->validator->unknownTypeError([self::step('logger', null, 'Log')]));
        self::assertNull($this->validator->unknownTypeError('not a list'));
        // A stored design holding one is not even a step list to the strict normalizer.
        self::assertNull($this->validator->normalize($steps));
    }

    /**
     * @dataProvider configurations
     */
    public function testValidatesEachStepType(string $type, ?array $config, bool $valid): void
    {
        self::assertSame($valid ? [] : ['S'], $this->validator->invalidStepNames([self::step($type, $config)]));
    }

    public static function configurations(): array
    {
        $read = ['destination' => 'rows', 'system' => 'Erp', 'entity' => 'Order'];
        $file = ['destination' => 'f', 'connector' => '3', 'path' => '/in'];
        $http = ['destination' => 'r', 'connector' => 3, 'path' => '/api'];

        return [
            'cron unconfigured' => ['cron', null, true],
            'cron only enabled' => ['cron', ['enabled' => true], true],
            'cron enabled not bool' => ['cron', ['enabled' => 1], false],
            'cron interval' => ['cron', ['mode' => 'interval', 'value' => 5, 'unit' => 'hour'], true],
            'cron interval zero' => ['cron', ['mode' => 'interval', 'value' => 0, 'unit' => 'hour'], false],
            'cron interval string value' => ['cron', ['mode' => 'interval', 'value' => '5', 'unit' => 'hour'], false],
            'cron interval bad unit' => ['cron', ['mode' => 'interval', 'value' => 5, 'unit' => 'second'], false],
            'cron expression' => ['cron', ['mode' => 'cron', 'expression' => '*/5 * * * *'], true],
            'cron legacy expression' => ['cron', ['expression' => '0 1 * * *'], true],
            'cron blank expression' => ['cron', ['mode' => 'cron', 'expression' => ' '], false],
            'cron unknown mode' => ['cron', ['mode' => 'yearly'], false],
            'entity change only enabled' => ['entity_change', ['enabled' => false], true],
            'entity change' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order'], true],
            'entity change without entity' => ['entity_change', ['system' => 'Erp'], false],
            'entity change operations' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'operations' => ['update', 'delete'], 'destination' => 'change'], true],
            'entity change no operation' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'operations' => []], false],
            'entity change unknown operation' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'operations' => ['insert']], false],
            'entity change repeated operation' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'operations' => ['update', 'update']], false],
            'entity change operations not a list' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'operations' => 'update'], false],
            'entity change reserved variable' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'destination' => 'flowUuid'], false],
            'entity change variable not a name' => ['entity_change', ['system' => 'Erp', 'entity' => 'Order', 'destination' => 'my change'], false],
            'message queue only enabled' => ['message_queue', ['enabled' => true], true],
            'message queue' => ['message_queue', ['enabled' => true, 'queue' => 'default', 'topic' => 'shop.order', 'destination' => 'order'], true],
            'message queue any queue' => ['message_queue', ['topic' => 'shop.order', 'queue' => ''], true],
            'message queue without topic' => ['message_queue', ['queue' => 'default', 'destination' => 'payload'], false],
            'message queue queue not text' => ['message_queue', ['topic' => 'shop.order', 'queue' => 3], false],
            'message queue reserved variable' => ['message_queue', ['topic' => 'shop.order', 'destination' => 'choiceResults'], false],
            'message queue enabled not bool' => ['message_queue', ['enabled' => 'yes', 'topic' => 't'], false],
            'queue message' => ['queue_message', ['queue' => '', 'topic' => 'shop.order', 'payload' => '{id: 1}'], true],
            'queue message without queue key' => ['queue_message', ['topic' => 'shop.order', 'payload' => 'payload'], true],
            'queue message without topic' => ['queue_message', ['payload' => 'payload'], false],
            'queue message without payload' => ['queue_message', ['topic' => 'shop.order'], false],
            'queue message unconfigured' => ['queue_message', null, false],
            'queue message queue not text' => ['queue_message', ['topic' => 't', 'payload' => 'p', 'queue' => ['default']], false],
            'subflow' => ['subflow', ['enabled' => true], true],
            'subflow bad flag' => ['subflow', ['enabled' => 'yes'], false],
            'endpoint seeded' => ['endpoint', ['enabled' => true, 'response' => '{statusCode: 200}'], true],
            'endpoint' => ['endpoint', ['method' => 'POST', 'path' => '/orders/{id}/v1.2', 'public' => true, 'response' => 'x'], true],
            'endpoint without method' => ['endpoint', ['path' => 'a'], true],
            'endpoint bad method' => ['endpoint', ['method' => 'get', 'path' => 'a'], false],
            'endpoint public not bool' => ['endpoint', ['path' => 'a', 'public' => 'no'], false],
            'endpoint empty path' => ['endpoint', ['path' => ' / '], false],
            'endpoint reserved param' => ['endpoint', ['path' => 'a/{Body}'], false],
            'endpoint invalid param' => ['endpoint', ['path' => 'a/{1x}'], false],
            'endpoint invalid literal' => ['endpoint', ['path' => 'a/b c'], false],
            'endpoint response not text' => ['endpoint', ['path' => 'a', 'response' => ['x']], false],
            'choice' => ['choice', ['expression' => 'true'], true],
            'choice unconfigured' => ['choice', null, false],
            'dwl' => ['dwl_transform', ['code' => '1', 'destination' => 'out'], true],
            'dwl reserved destination' => ['dwl_transform', ['code' => '1', 'destination' => ' Flow-UUID '], false],
            'dwl choiceResults destination' => ['dwl_transform', ['code' => '1', 'destination' => 'choiceresults'], false],
            'dwl no destination' => ['dwl_transform', ['code' => '1'], false],
            'entity read all' => ['entity_read', $read + ['order_by' => 'id', 'order_dir' => 'desc', 'limit' => 100], true],
            'entity read by id' => ['entity_read', $read + ['mode' => 'by_id', 'record_id' => '7'], true],
            'entity read by id without id' => ['entity_read', $read + ['mode' => 'by_id'], false],
            'entity read by attribute' => ['entity_read', $read + ['mode' => 'by_attribute', 'attribute' => 'a', 'attr_value' => 'v'], true],
            'entity read by attribute without value' => ['entity_read', $read + ['mode' => 'by_attribute', 'attribute' => 'a'], false],
            'entity read bad mode' => ['entity_read', $read + ['mode' => 'some'], false],
            'entity read bad order' => ['entity_read', $read + ['order_by' => ['id']], false],
            'entity read bad direction' => ['entity_read', $read + ['order_dir' => 'DESC'], false],
            'entity read bad limit' => ['entity_read', $read + ['limit' => 5], false],
            'entity read without entity' => ['entity_read', ['destination' => 'x', 'system' => 'Erp'], false],
            'entity write' => ['entity_write', ['destination' => 'w', 'system' => 'Erp', 'entity' => 'Order', 'content' => 'rows', 'content_dwl' => false], true],
            'entity write bad toggle' => ['entity_write', ['destination' => 'w', 'system' => 'Erp', 'entity' => 'Order', 'content' => 'rows', 'content_dwl' => 'on'], false],
            'entity write without content' => ['entity_write', ['destination' => 'w', 'system' => 'Erp', 'entity' => 'Order'], false],
            'http request' => ['invoke', $http + ['operation' => 'post', 'body' => 'json', 'body_dwl' => true, 'body_content' => '{a: 1}'], true],
            'http request bad operation' => ['invoke', $http + ['operation' => 'POST'], false],
            'http request bad body' => ['invoke', $http + ['body' => 'form'], false],
            'http request bad toggle' => ['invoke', $http + ['body_dwl' => 1], false],
            'http request dwl path' => ['invoke', $http + ['path' => '"orders/" ++ payload.id', 'path_dwl' => true], true],
            'http request bad path toggle' => ['invoke', $http + ['path_dwl' => 'yes'], false],
            'http request without connector' => ['invoke', ['destination' => 'r', 'connector' => '', 'path' => 'x'], false],
            'http request structured connector' => ['invoke', ['destination' => 'r', 'connector' => [3], 'path' => 'x'], false],
            'http request without path' => ['invoke', ['destination' => 'r', 'connector' => 3], false],
            'async http request needs no destination' => ['invoke', ['async' => true, 'connector' => 3, 'path' => 'x'], true],
            'async http request ignores a leftover destination' => ['invoke', ['async' => true, 'destination' => 'flowUuid', 'connector' => 3, 'path' => 'x'], true],
            'sync http request still needs a destination' => ['invoke', ['async' => false, 'connector' => 3, 'path' => 'x'], false],
            'http request bad async flag' => ['invoke', $http + ['async' => 'yes'], false],
            'async http request without connector' => ['invoke', ['async' => true, 'path' => 'x'], false],
            'log event off' => ['logger', ['message' => 'x', 'log_event' => false], true],
            'log event on' => ['logger', ['message' => 'x', 'log_event' => true], true],
            'log event off on an empty inner flow' => ['inner_flow', ['log_event' => false], true],
            'email' => ['email', ['to' => 'a@b.c', 'to_dwl' => false, 'cc' => '', 'bcc' => '', 'subject' => 'Hi', 'body' => '', 'body_dwl' => true], true],
            'email without recipient' => ['email', ['subject' => 'Hi'], false],
            'email without subject' => ['email', ['to' => 'a@b.c'], false],
            'email unconfigured' => ['email', null, false],
            'email toggle not bool' => ['email', ['to' => 'a', 'subject' => 's', 'cc_dwl' => 'yes'], false],
            'email body not text' => ['email', ['to' => 'a', 'subject' => 's', 'body' => ['x']], false],
            'bad log event flag' => ['logger', ['message' => 'x', 'log_event' => 'no'], false],
            'file read' => ['file_read', $file, true],
            'file list' => ['file_list', $file + ['path_dwl' => false], true],
            'file delete bad toggle' => ['file_delete', $file + ['path_dwl' => 'x'], false],
            'file read without connector' => ['file_read', ['destination' => 'f', 'path' => 'x'], false],
            'file read as csv' => ['file_read', $file + ['content_type' => 'application/csv', 'reader_options' => '{header: false}'], true],
            'file read as a suffixed type' => ['file_read', $file + ['content_type' => 'application/vnd.api+json; charset=UTF-8'], true],
            'file read with no content type' => ['file_read', $file + ['content_type' => ''], true],
            'file read as an unknown type' => ['file_read', $file + ['content_type' => 'application/pdf'], false],
            'file read with a structured type' => ['file_read', $file + ['content_type' => ['application/csv']], false],
            'file read with structured options' => ['file_read', $file + ['content_type' => 'application/csv', 'reader_options' => ['header' => false]], false],
            'file write' => ['file_write', $file + ['content' => 'data'], true],
            'file write without content' => ['file_write', $file, false],
            'file write bad toggle' => ['file_write', $file + ['content' => 'data', 'content_dwl' => 0], false],
            'file rename' => ['file_rename', $file + ['new_name' => 'b.txt'], true],
            'file rename without name' => ['file_rename', $file, false],
            'file rename bad toggle' => ['file_rename', $file + ['new_name' => 'b', 'new_name_dwl' => 'y'], false],
            'call subflow' => ['sub_flow', ['subflow' => 4], true],
            'call subflow unset' => ['sub_flow', ['subflow' => ''], false],
            'foreach' => ['foreach', ['subflow' => '4', 'array' => 'rows', 'item' => 'row'], true],
            'foreach index item' => ['foreach', ['subflow' => '4', 'array' => 'rows', 'item' => ' Index '], false],
            'foreach reserved item' => ['foreach', ['subflow' => '4', 'array' => 'rows', 'item' => 'flowUuid'], false],
            'foreach without array' => ['foreach', ['subflow' => '4', 'item' => 'row'], false],
            'foreach without subflow' => ['foreach', ['array' => 'rows', 'item' => 'row'], false],
            // A subflow NAMED by a DWL expression (`subflow_dwl`): the expression is the target.
            'call computed subflow' => ['sub_flow', ['subflow' => "'handle-' ++ dt", 'subflow_dwl' => true], true],
            'foreach computed subflow' => ['foreach', ['subflow' => 'op', 'subflow_dwl' => true, 'array' => 'rows', 'item' => 'row'], true],
            'call computed subflow empty' => ['sub_flow', ['subflow' => ' ', 'subflow_dwl' => true], false],
            'call computed subflow and inner' => ['sub_flow', ['subflow' => 'op', 'subflow_dwl' => true, 'inner' => 'sabc123'], false],
            'call subflow switch not bool' => ['sub_flow', ['subflow' => 4, 'subflow_dwl' => 'no'], false],
            'call picked subflow switch off' => ['sub_flow', ['subflow' => 4, 'subflow_dwl' => false], true],
            // Entity Read / Write: names picked or computed (`<key>_dwl`, booleans only).
            'entity read computed names' => ['entity_read', ['destination' => 'x', 'system' => 'payload.s', 'system_dwl' => true, 'entity' => 'e', 'entity_dwl' => false], true],
            'entity write computed entity' => ['entity_write', ['destination' => 'x', 'system' => 's', 'entity' => 'payload.e', 'entity_dwl' => true, 'content' => 'payload'], true],
            'entity read name switch not bool' => ['entity_read', ['destination' => 'x', 'system' => 's', 'system_dwl' => 'yes', 'entity' => 'e'], false],
            'entity write empty computed system' => ['entity_write', ['destination' => 'x', 'system' => ' ', 'system_dwl' => true, 'entity' => 'e', 'content' => 'payload'], false],
            // Inner flows: invoked by step id (`inner`) instead of a flow id — exactly one target.
            'call inner flow' => ['sub_flow', ['inner' => 'sabc123'], true],
            'call inner flow and subflow' => ['sub_flow', ['inner' => 'sabc123', 'subflow' => 4], false],
            'foreach over inner flow' => ['foreach', ['inner' => 'sabc123', 'array' => 'rows', 'item' => 'row'], true],
            'inner flow empty' => ['inner_flow', [], true],
            'inner flow children' => ['inner_flow', ['children' => ['s1', 's2']], true],
            'inner flow children not a list' => ['inner_flow', ['children' => ['a' => 's1']], false],
            'inner flow blank child' => ['inner_flow', ['children' => ['s1', '']], false],
            'inner flow child twice' => ['inner_flow', ['children' => ['s1', 's1']], false],
            'inner flow log event not bool' => ['inner_flow', ['log_event' => 'no'], false],
            'inner flow false lanes' => ['inner_flow', ['children' => ['g', 'a'], 'branches' => ['g' => ['x', 'y']]], true],
            'inner flow false lanes as a list' => ['inner_flow', ['children' => ['g'], 'branches' => [['x']]], false],
            'inner flow false lane not a list' => ['inner_flow', ['children' => ['g'], 'branches' => ['g' => 'x']], false],
            'inner flow element in two lanes' => ['inner_flow', ['children' => ['g', 'x'], 'branches' => ['g' => ['x']]], false],
            'inner flow blank false-lane id' => ['inner_flow', ['children' => ['g'], 'branches' => ['g' => ['']]], false],
            'invoke php' => ['invoke_php', ['destination' => 'r', 'class' => 'A\\B', 'method' => 'm', 'params' => '{}'], true],
            'invoke php without params' => ['invoke_php', ['destination' => 'r', 'class' => 'A\\B', 'method' => 'm'], true],
            'invoke php structured params' => ['invoke_php', ['destination' => 'r', 'class' => 'A\\B', 'method' => 'm', 'params' => []], false],
            'invoke php without method' => ['invoke_php', ['destination' => 'r', 'class' => 'A\\B'], false],
            'logger' => ['logger', ['message' => 'hi', 'message_dwl' => false], true],
            'logger unconfigured' => ['logger', null, false],
            'event' => ['event', ['value' => 'v'], true],
            'event bad toggle' => ['event', ['value' => 'v', 'value_dwl' => 'no'], false],
            'ms teams' => ['power_automate_webhook', ['message' => 'msg', 'webhook' => ' https://prod.powerplatform.com/hook?sig=1 '], true],
            'ms teams plain http' => ['power_automate_webhook', ['message' => 'msg', 'webhook' => 'http://example.com/hook'], false],
            'ms teams not a url' => ['power_automate_webhook', ['message' => 'msg', 'webhook' => 'https://'], false],
            'ms teams structured webhook' => ['power_automate_webhook', ['message' => 'msg', 'webhook' => ['https://x.io']], false],
            'ms teams without message' => ['power_automate_webhook', ['webhook' => 'https://x.io'], false],
            'sql' => ['sql_query', ['destination' => 'q', 'connector' => 2, 'sql' => 'select 1', 'binding' => 'b', 'binding_dwl' => false], true],
            'sql structured binding' => ['sql_query', ['destination' => 'q', 'connector' => 2, 'sql' => 'select 1', 'binding' => []], false],
            'sql bad toggle' => ['sql_query', ['destination' => 'q', 'connector' => 2, 'sql' => 'select 1', 'sql_dwl' => 'y'], false],
            'sql bad binding toggle' => ['sql_query', ['destination' => 'q', 'connector' => 2, 'sql' => 'select 1', 'binding_dwl' => 'y'], false],
            'sql without sql' => ['sql_query', ['destination' => 'q', 'connector' => 2], false],
            'email address list' => ['email', ['to' => '{', 'to_dwl' => true, 'subject' => 's'], false],
            'email subject' => ['email', ['to' => 'a', 'subject' => '{', 'subject_dwl' => true], false],
            'email body' => ['email', ['to' => 'a', 'subject' => 's', 'body' => '{', 'body_dwl' => true], false],
            'email body as text' => ['email', ['to' => 'a', 'subject' => 's', 'body' => '{'], true],
            'email cc and bcc' => ['email', ['to' => 'a', 'subject' => 's', 'cc' => '[', 'cc_dwl' => true, 'bcc' => '["x@y.z"]', 'bcc_dwl' => true], false],
        ];
    }

    /**
     * @dataProvider dwlFields
     */
    public function testParsesEveryDwlField(string $type, array $config, bool $valid): void
    {
        self::assertSame($valid ? [] : ['S'], $this->validator->invalidStepNames([self::step($type, $config)]));
    }

    public static function dwlFields(): array
    {
        $broken = '{';
        $file = ['destination' => 'f', 'connector' => '3', 'path' => $broken, 'path_dwl' => true];

        return [
            'transform code' => ['dwl_transform', ['code' => $broken, 'destination' => 'o'], false],
            'http body' => ['invoke', ['destination' => 'r', 'connector' => 1, 'path' => 'p', 'body_dwl' => true, 'body_content' => $broken], false],
            'http body as text' => ['invoke', ['destination' => 'r', 'connector' => 1, 'path' => 'p', 'body_content' => $broken], true],
            'http path' => ['invoke', ['destination' => 'r', 'connector' => 1, 'path' => $broken, 'path_dwl' => true], false],
            'http path as text' => ['invoke', ['destination' => 'r', 'connector' => 1, 'path' => $broken, 'path_dwl' => false], true],
            'entity write content' => ['entity_write', ['destination' => 'w', 'system' => 's', 'entity' => 'e', 'content' => $broken, 'content_dwl' => true], false],
            'entity read computed system' => ['entity_read', ['destination' => 'r', 'system' => $broken, 'system_dwl' => true, 'entity' => 'e'], false],
            'entity write computed entity' => ['entity_write', ['destination' => 'w', 'system' => 's', 'entity' => $broken, 'entity_dwl' => true, 'content' => 'payload'], false],
            'entity read picked name' => ['entity_read', ['destination' => 'r', 'system' => $broken, 'entity' => 'e'], true],
            'file write content' => ['file_write', ['destination' => 'f', 'connector' => 1, 'path' => 'p', 'content' => $broken, 'content_dwl' => true], false],
            'file path' => ['file_read', $file, false],
            'file path as text' => ['file_read', ['path_dwl' => false] + $file, true],
            'file reader options' => ['file_read', ['destination' => 'f', 'connector' => 1, 'path' => 'p', 'content_type' => 'application/csv', 'reader_options' => $broken], false],
            'file reader options parse' => ['file_read', ['destination' => 'f', 'connector' => 1, 'path' => 'p', 'content_type' => 'application/csv', 'reader_options' => '{header: false}'], true],
            'file new name' => ['file_rename', ['destination' => 'f', 'connector' => 1, 'path' => 'p', 'new_name' => $broken, 'new_name_dwl' => true], false],
            'choice expression' => ['choice', ['expression' => $broken], false],
            'invoke php params' => ['invoke_php', ['destination' => 'r', 'class' => 'C', 'method' => 'm', 'params' => $broken], false],
            'queue message payload' => ['queue_message', ['topic' => 't', 'payload' => $broken], false],
            'queue message payload parses' => ['queue_message', ['topic' => 't', 'payload' => '{id: payload.id}'], true],
            'endpoint response' => ['endpoint', ['path' => 'a', 'response' => $broken], false],
            'event value' => ['event', ['value' => $broken, 'value_dwl' => true], false],
            'event value as text' => ['event', ['value' => $broken], true],
            'logger message' => ['logger', ['message' => $broken, 'message_dwl' => true], false],
            'sql text' => ['sql_query', ['destination' => 'q', 'connector' => 1, 'sql' => $broken, 'sql_dwl' => true], false],
            'sql binding' => ['sql_query', ['destination' => 'q', 'connector' => 1, 'sql' => 's', 'binding' => $broken, 'binding_dwl' => true], false],
            'sql as text' => ['sql_query', ['destination' => 'q', 'connector' => 1, 'sql' => $broken, 'binding' => $broken], true],
            'computed subflow' => ['sub_flow', ['subflow' => $broken, 'subflow_dwl' => true], false],
            'computed foreach subflow' => ['foreach', ['subflow' => $broken, 'subflow_dwl' => true, 'array' => 'rows', 'item' => 'row'], false],
        ];
    }
}
