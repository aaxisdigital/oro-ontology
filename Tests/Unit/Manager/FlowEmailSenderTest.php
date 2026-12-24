<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\FlowEmailSender;
use Oro\Bundle\ConfigBundle\Config\ConfigManager;
use Oro\Bundle\NotificationBundle\Model\NotificationSettings;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Mailer\Envelope;
use Symfony\Component\Mailer\MailerInterface;
use Symfony\Component\Mime\Email;
use Symfony\Component\Mime\RawMessage;

class FlowEmailSenderTest extends TestCase
{
    /** @var list<Email> */
    private array $sent = [];

    private function sender(string $senderEmail = 'shop@example.com'): FlowEmailSender
    {
        $config = $this->createMock(ConfigManager::class);
        $config->method('get')->willReturnMap([
            ['oro_notification.email_notification_sender_email', false, false, null, $senderEmail],
            ['oro_notification.email_notification_sender_name', false, false, null, 'The Shop'],
        ]);
        $mailer = new class ($this->sent) implements MailerInterface {
            public function __construct(private array &$sent)
            {
            }

            public function send(RawMessage $message, ?Envelope $envelope = null): void
            {
                $this->sent[] = $message;
            }
        };

        return new FlowEmailSender($mailer, new NotificationSettings($config));
    }

    public function testSendsFromTheNotificationSenderToEveryRecipient(): void
    {
        $this->sender()->send(['ana@example.com', 'Bruno <bruno@example.com>'], ['c@example.com'], ['d@example.com'], 'Hi', "Plain\ntext");

        $email = $this->sent[0];
        self::assertSame('"The Shop" <shop@example.com>', $email->getFrom()[0]->toString());
        self::assertSame(['ana@example.com', '"Bruno" <bruno@example.com>'], array_map(static fn ($a) => $a->toString(), $email->getTo()));
        self::assertSame('c@example.com', $email->getCc()[0]->getAddress());
        self::assertSame('d@example.com', $email->getBcc()[0]->getAddress());
        self::assertSame('Hi', $email->getSubject());
        self::assertSame("Plain\ntext", $email->getTextBody());
        self::assertNull($email->getHtmlBody());
    }

    public function testAnHtmlBodyGoesAsHtmlWithAPlainCopy(): void
    {
        $this->sender()->send(['a@example.com'], [], [], 'Hi', '<p>Order <b>7</b> &amp; more</p><p>shipped</p>');

        self::assertSame('<p>Order <b>7</b> &amp; more</p><p>shipped</p>', $this->sent[0]->getHtmlBody());
        self::assertSame("Order 7 & more\nshipped", $this->sent[0]->getTextBody());
        self::assertSame([], $this->sent[0]->getCc());
    }

    public function testRefusesAnAddressThatIsNotOne(): void
    {
        $this->expectExceptionMessage('"not an address" is not an email address.');

        $this->sender()->send(['not an address'], [], [], 'Hi', '');
    }

    public function testRefusesToSendWithoutASender(): void
    {
        $this->expectExceptionMessage('no email notification sender is configured');

        $this->sender('')->send(['a@example.com'], [], [], 'Hi', '');
    }

    /**
     * @dataProvider bodies
     */
    public function testIsHtml(string $body, bool $html): void
    {
        self::assertSame($html, FlowEmailSender::isHtml($body));
    }

    public static function bodies(): array
    {
        return [
            'paragraph' => ['<p>x</p>', true],
            'line break' => ['a<br/>b', true],
            'comparison' => ['a < b and c > d', false],
            'angle-bracket address' => ['write to <ana@example.com>', false],
            'plain' => ['hello', false],
        ];
    }
}
