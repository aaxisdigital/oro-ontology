<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

/**
 * The Email step: To / Cc / Bcc / Subject / Body, each text or DWL, handed to the sender.
 */
class FlowDebugExecutorEmailTest extends FlowDebugExecutorTestCase
{
    public function testSendsTheTextFieldsAsTheyAre(): void
    {
        $this->runStep('email', [
            'to' => 'ana@example.com; Bruno <bruno@example.com>,, ', 'cc' => 'c@example.com', 'bcc' => '',
            'subject' => 'Order shipped', 'body' => "Hello\nthere",
        ]);

        self::assertSame([[
            'to' => ['ana@example.com', 'Bruno <bruno@example.com>'],
            'cc' => ['c@example.com'],
            'bcc' => [],
            'subject' => 'Order shipped',
            'body' => "Hello\nthere",
        ]], $this->mailed);
    }

    public function testEveryFieldCanBeDwl(): void
    {
        $this->runStep('email', [
            'to' => 'payload.customers map $.email', 'to_dwl' => true,
            'cc' => 'payload.owner', 'cc_dwl' => true,
            'bcc' => '[null, "audit@example.com"]', 'bcc_dwl' => true,
            'subject' => '"Order " ++ (payload.id as String)', 'subject_dwl' => true,
            'body' => '{id: payload.id}', 'body_dwl' => true,
        ], ['id' => 7, 'owner' => 'o@example.com, p@example.com', 'customers' => [['email' => 'x@example.com'], ['email' => 'y@example.com']]]);

        self::assertSame([[
            'to' => ['x@example.com', 'y@example.com'],
            'cc' => ['o@example.com', 'p@example.com'],
            'bcc' => ['audit@example.com'],
            'subject' => 'Order 7',
            'body' => '{"id":7}',
        ]], $this->mailed);
    }

    public function testAnAddressFieldThatIsNotTextFailsTheStep(): void
    {
        $this->expectExceptionMessage('Step "Step": "To" must be email addresses, got int.');

        $this->runStep('email', ['to' => '[1]', 'to_dwl' => true, 'subject' => 's']);
    }

    public function testNoRecipientFailsTheStep(): void
    {
        $this->expectExceptionMessage('Step "Step": the email has no recipient ("To" is empty).');

        $this->runStep('email', ['to' => '[]', 'to_dwl' => true, 'subject' => 's']);
    }

    /**
     * @dataProvider unconfigured
     */
    public function testAnUnconfiguredEmailFailsTheStep(?array $config): void
    {
        $this->expectExceptionMessage('Step "Step" is not configured.');

        $this->runStep('email', $config);
    }

    public static function unconfigured(): array
    {
        return ['nothing' => [null], 'no recipient' => [['subject' => 's']], 'no subject' => [['to' => 'a@b.c', 'subject' => ' ']]];
    }

    public function testASendThatFailsFailsTheStepWithWhy(): void
    {
        $this->mailFailure = new \InvalidArgumentException('"nope" is not an email address.');

        $this->expectExceptionMessage('Step "Step": the email could not be sent: "nope" is not an email address.');

        $this->runStep('email', ['to' => 'nope', 'subject' => 's']);
    }
}
