<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Oro\Bundle\NotificationBundle\Model\NotificationSettings;
use Symfony\Component\Mailer\MailerInterface;
use Symfony\Component\Mime\Address;
use Symfony\Component\Mime\Email;

/**
 * The Email step's transport: ONE message through the application's mailer — Oro's, so it goes
 * out through the SMTP settings of System Configuration (or the ORO_MAILER_DSN fallback), FROM
 * the email-notification sender every Oro notification uses (System Configuration → General Setup
 * → Email Configuration → Email notification sender).
 *
 * Addresses may carry a name ("Ana <ana@example.com>"). A body that contains HTML markup is sent
 * as HTML (with a plain-text copy), anything else as plain text.
 */
class FlowEmailSender
{
    /** A body is HTML when it carries one of these tags. */
    private const string HTML_TAG = '/<\/?(html|body|p|br|div|span|table|tr|td|a|b|strong|i|em|u|ul|ol|li|h[1-6]|img|hr|pre|code)\b[^<>]*>/i';

    public function __construct(
        private readonly MailerInterface $mailer,
        private readonly NotificationSettings $settings,
    ) {
    }

    /**
     * @param list<string> $to
     * @param list<string> $cc
     * @param list<string> $bcc
     *
     * @throws \InvalidArgumentException naming what is wrong (no sender, an address that is not one)
     * @throws \Symfony\Component\Mailer\Exception\TransportExceptionInterface when the mail server refuses it
     */
    public function send(array $to, array $cc, array $bcc, string $subject, string $body): void
    {
        try {
            $sender = $this->settings->getSender();
        } catch (\Throwable) {
            $sender = null;
        }
        if ($sender === null || trim($sender->getAddress()) === '') {
            throw new \InvalidArgumentException('no email notification sender is configured (System Configuration → General Setup → Email Configuration).');
        }
        $email = (new Email())
            ->from(new Address($sender->getAddress(), $sender->getName()))
            ->to(...self::addresses($to))
            ->subject($subject);
        if ($cc !== []) {
            $email->cc(...self::addresses($cc));
        }
        if ($bcc !== []) {
            $email->bcc(...self::addresses($bcc));
        }
        if (self::isHtml($body)) {
            $email->html($body)->text(trim(html_entity_decode(strip_tags(preg_replace('/<br\s*\/?>|<\/p>/i', "\n", $body) ?? $body))));
        } else {
            $email->text($body);
        }
        $this->mailer->send($email);
    }

    public static function isHtml(string $body): bool
    {
        return preg_match(self::HTML_TAG, $body) === 1;
    }

    /**
     * @param list<string> $values
     *
     * @return list<Address>
     */
    private static function addresses(array $values): array
    {
        $addresses = [];
        foreach ($values as $value) {
            try {
                $addresses[] = Address::create($value);
            } catch (\Throwable) {
                throw new \InvalidArgumentException(sprintf('"%s" is not an email address.', $value));
            }
        }

        return $addresses;
    }
}
