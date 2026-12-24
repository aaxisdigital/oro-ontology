<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

use Aaxis\Bundle\OntologyBundle\Migrations\Schema\FlowDebugArmTable;
use Doctrine\DBAL\Connection;
use Doctrine\Persistence\ManagerRegistry;
use Psr\Cache\CacheItemPoolInterface;

/**
 * TRIGGER BREAKPOINTS: a Debug Breakpoint on a flow's trigger, in an open flow editor, hands the
 * flow's NEXT REAL run (schedule, endpoint call, entity change, message) to that editor's
 * debugger — once.
 *
 * The editor ARMS the flow and keeps the arm alive with a heartbeat while it is open
 * ({@see arm()}, every few seconds); an arm not heard from in {@see HEARTBEAT_SECONDS} catches
 * nothing, so a closed page never swallows real runs. A real run CLAIMS the arm
 * ({@see claim()}: one DELETE … RETURNING, so of two runs firing together exactly one is caught)
 * and does not execute: its trigger input is stored under the arm's token
 * ({@see CAPTURE_TTL}) and the editor, finding it on its next heartbeat, clears the breakpoint
 * and starts a normal Debug session from that input ({@see capture()}).
 */
class FlowDebugTrap
{
    /**
     * How long an arm keeps catching without a heartbeat. The editor beats every 4s, but a
     * browser throttles the timers of a background tab to about one a minute.
     */
    public const int HEARTBEAT_SECONDS = 90;

    /** How long a caught run's input waits for its debugger. */
    public const int CAPTURE_TTL = 3600;

    /** The runInfo triggers of REAL runs (Run Now / Debug and nested runs are never caught). */
    public const array REAL_TRIGGERS = ['schedule', 'endpoint', 'entity_change', 'message_queue'];

    private const string CAPTURE_KEY = 'aaxis_ontology_debug_capture.';

    public function __construct(
        private readonly ManagerRegistry $doctrine,
        private readonly CacheItemPoolInterface $cache,
    ) {
    }

    /**
     * Arms the flow for this editor — or keeps it armed (the heartbeat). A token the editor does
     * not have yet (null, or not one of ours) gets a new one. Another editor arming the same flow
     * takes the arm over.
     *
     * @return string the arm's token
     */
    public function arm(int $flowId, ?string $token, ?int $userId): string
    {
        $token = \is_string($token) && preg_match('/^[0-9a-f]{32}$/', $token) === 1 ? $token : bin2hex(random_bytes(16));
        $connection = $this->connection();
        // Arms nobody heard from in a long while are gone for good.
        $connection->executeStatement(
            sprintf('DELETE FROM %s WHERE heartbeat_at < timezone(\'UTC\', now()) - make_interval(secs => :secs)', FlowDebugArmTable::NAME),
            ['secs' => self::HEARTBEAT_SECONDS * 10]
        );
        $connection->executeStatement(
            sprintf(
                'INSERT INTO %1$s (flow_id, token, user_id, armed_at, heartbeat_at)'
                . ' VALUES (:flow, :token, :user, timezone(\'UTC\', now()), timezone(\'UTC\', now()))'
                . ' ON CONFLICT (flow_id) DO UPDATE SET token = EXCLUDED.token, user_id = EXCLUDED.user_id,'
                . ' heartbeat_at = EXCLUDED.heartbeat_at,'
                . ' armed_at = CASE WHEN %1$s.token = EXCLUDED.token THEN %1$s.armed_at ELSE EXCLUDED.armed_at END',
                FlowDebugArmTable::NAME
            ),
            ['flow' => $flowId, 'token' => $token, 'user' => $userId]
        );

        return $token;
    }

    /** The breakpoint is gone (removed, the editor closed): the flow runs normally again. */
    public function disarm(int $flowId, string $token): void
    {
        $this->connection()->executeStatement(
            sprintf('DELETE FROM %s WHERE flow_id = :flow AND token = :token', FlowDebugArmTable::NAME),
            ['flow' => $flowId, 'token' => $token]
        );
    }

    /**
     * Called by the executor as a real run starts: true when a live arm caught it — the run must
     * NOT execute, its input now waits for the editor under the arm's token.
     *
     * @param array<string, mixed> $input the run's trigger input, as the executor got it
     */
    public function claim(int $flowId, string $trigger, array $input): bool
    {
        if (!\in_array($trigger, self::REAL_TRIGGERS, true)) {
            return false;
        }
        $row = $this->connection()->fetchAssociative(
            sprintf(
                'DELETE FROM %s WHERE flow_id = :flow AND heartbeat_at >= timezone(\'UTC\', now()) - make_interval(secs => :secs) RETURNING token',
                FlowDebugArmTable::NAME
            ),
            ['flow' => $flowId, 'secs' => self::HEARTBEAT_SECONDS]
        );
        if ($row === false) {
            return false;
        }
        $item = $this->cache->getItem(self::CAPTURE_KEY . $row['token']);
        $item->set([
            'flowId' => $flowId,
            'trigger' => $trigger,
            'input' => $input,
            'capturedAt' => (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format(\DateTimeInterface::ATOM),
        ]);
        $item->expiresAfter(self::CAPTURE_TTL);
        $this->cache->save($item);

        return true;
    }

    /**
     * The run this arm caught: {flowId, trigger, input, capturedAt}, or null.
     *
     * @return array{flowId: int, trigger: string, input: array<string, mixed>, capturedAt: string}|null
     */
    public function capture(string $token): ?array
    {
        if (preg_match('/^[0-9a-f]{32}$/', $token) !== 1) {
            return null;
        }
        $item = $this->cache->getItem(self::CAPTURE_KEY . $token);
        $value = $item->isHit() ? $item->get() : null;

        return \is_array($value) && \is_int($value['flowId'] ?? null) ? $value : null;
    }

    private function connection(): Connection
    {
        $connection = $this->doctrine->getConnection();
        \assert($connection instanceof Connection);

        return $connection;
    }
}
