<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager;

use Aaxis\Bundle\OntologyBundle\Manager\FlowDebugTrap;
use Doctrine\DBAL\Connection;
use Doctrine\Persistence\ManagerRegistry;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Cache\Adapter\ArrayAdapter;

class FlowDebugTrapTest extends TestCase
{
    private const string TOKEN = '0123456789abcdef0123456789abcdef';

    private Connection&MockObject $connection;
    private ArrayAdapter $cache;
    private FlowDebugTrap $trap;

    /** @var list<array{0: string, 1: array<string, mixed>}> */
    private array $statements = [];

    protected function setUp(): void
    {
        $this->connection = $this->createMock(Connection::class);
        $this->connection->method('executeStatement')->willReturnCallback(function (string $sql, array $params): int {
            $this->statements[] = [$sql, $params];

            return 1;
        });
        $doctrine = $this->createMock(ManagerRegistry::class);
        $doctrine->method('getConnection')->willReturn($this->connection);
        $this->cache = new ArrayAdapter();
        $this->trap = new FlowDebugTrap($doctrine, $this->cache);
    }

    public function testArmingKeepsTheEditorsTokenOrGivesANewOne(): void
    {
        self::assertSame(self::TOKEN, $this->trap->arm(5, self::TOKEN, 3));
        $fresh = $this->trap->arm(5, 'not-ours', null);

        self::assertMatchesRegularExpression('/^[0-9a-f]{32}$/', $fresh);
        self::assertNotSame(self::TOKEN, $fresh);
        // Each arm sweeps long-dead arms, then upserts its own row.
        self::assertStringStartsWith('DELETE FROM aaxis_ontology_flow_debug_arm WHERE heartbeat_at <', $this->statements[0][0]);
        self::assertStringContainsString('ON CONFLICT (flow_id) DO UPDATE', $this->statements[1][0]);
        self::assertSame(['flow' => 5, 'token' => self::TOKEN, 'user' => 3], $this->statements[1][1]);
    }

    public function testDisarmDeletesOnlyThatEditorsArm(): void
    {
        $this->trap->disarm(5, self::TOKEN);

        self::assertSame([['DELETE FROM aaxis_ontology_flow_debug_arm WHERE flow_id = :flow AND token = :token', ['flow' => 5, 'token' => self::TOKEN]]], $this->statements);
    }

    public function testALiveArmCatchesARealRunAndKeepsItsInputForTheEditor(): void
    {
        $this->connection->expects(self::once())->method('fetchAssociative')
            ->with(self::stringContains('RETURNING token'), ['flow' => 5, 'secs' => FlowDebugTrap::HEARTBEAT_SECONDS])
            ->willReturn(['token' => self::TOKEN]);

        self::assertTrue($this->trap->claim(5, 'endpoint', ['body' => ['id' => 1]]));

        $capture = $this->trap->capture(self::TOKEN);
        self::assertSame(5, $capture['flowId']);
        self::assertSame('endpoint', $capture['trigger']);
        self::assertSame(['body' => ['id' => 1]], $capture['input']);
        self::assertNotEmpty($capture['capturedAt']);
    }

    public function testWithoutALiveArmTheRunRuns(): void
    {
        $this->connection->method('fetchAssociative')->willReturn(false);

        self::assertFalse($this->trap->claim(5, 'schedule', []));
    }

    /**
     * @dataProvider notReal
     */
    public function testManualAndNestedRunsAreNeverCaught(string $trigger): void
    {
        $this->connection->expects(self::never())->method('fetchAssociative');

        self::assertFalse($this->trap->claim(5, $trigger, []));
    }

    public static function notReal(): array
    {
        return ['debug' => ['debug'], 'subflow' => ['subflow'], 'nothing' => ['']];
    }

    public function testCaptureIsNullForAnUnknownOrMalformedToken(): void
    {
        self::assertNull($this->trap->capture(self::TOKEN));
        self::assertNull($this->trap->capture('../x'));
    }
}
