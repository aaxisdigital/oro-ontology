<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

/**
 * The LOOP GUARD of the event triggers (Entity Change, Message Queue): which flows led to what this
 * process is doing right now.
 *
 * A run started by an event carries the chain of flows that caused it (the trigger message's
 * `chain`), and the executor adds every flow it is running. Whatever the run then causes — an
 * entity it writes, a message it sends (the property {@see PROPERTY}, set by
 * {@see \Aaxis\Bundle\OntologyBundle\Async\FlowChainProducerMiddleware} and the Queue Message
 * step) — carries that chain on, and a flow already IN it is not triggered again: a flow that
 * writes the entity it listens to, or sends the message it watches, runs once per outside event
 * instead of forever. A chain {@see MAX_DEPTH} flows long triggers nothing more.
 */
final class FlowRunChain
{
    /** The message property carrying the chain ("12,7"). */
    public const string PROPERTY = 'aaxis_ontology.flow_chain';

    /** A chain this long triggers no further flow. */
    public const int MAX_DEPTH = 10;

    /** @var list<int> the chain the current event-triggered run was started with */
    private array $inherited = [];

    /** @var list<int> the flows the executor is running in this process, outermost first */
    private array $running = [];

    /**
     * The flows that led here: the inherited chain, then the running flows (each once).
     *
     * @return list<int>
     */
    public function current(): array
    {
        return array_values(array_unique([...$this->inherited, ...$this->running]));
    }

    public function enter(?int $flowId): void
    {
        if ($flowId !== null && $flowId > 0) {
            $this->running[] = $flowId;
        }
    }

    public function leave(?int $flowId): void
    {
        if ($flowId === null || $flowId <= 0) {
            return;
        }
        for ($i = \count($this->running) - 1; $i >= 0; $i--) {
            if ($this->running[$i] === $flowId) {
                array_splice($this->running, $i, 1);

                return;
            }
        }
    }

    /**
     * Runs `$run` as a run caused by `$chain` (a trigger message's chain).
     *
     * @template T
     *
     * @param list<int>      $chain
     * @param callable(): T  $run
     *
     * @return T
     */
    public function inherit(array $chain, callable $run): mixed
    {
        $previous = $this->inherited;
        $this->inherited = self::parse($chain);
        try {
            return $run();
        } finally {
            $this->inherited = $previous;
        }
    }

    /**
     * Whether `$flowId` may be triggered by an event caused by `$chain`.
     *
     * @param list<int> $chain
     */
    public static function allows(array $chain, int $flowId): bool
    {
        return \count($chain) < self::MAX_DEPTH && !\in_array($flowId, $chain, true);
    }

    /**
     * A chain from a message property ("12,7") or a list; anything else reads as no chain.
     *
     * @return list<int>
     */
    public static function parse(mixed $raw): array
    {
        if (\is_string($raw)) {
            $raw = explode(',', $raw);
        }
        if (!\is_array($raw)) {
            return [];
        }
        $ids = [];
        foreach ($raw as $id) {
            if ((\is_int($id) || (\is_string($id) && ctype_digit(trim($id)))) && (int) $id > 0) {
                $ids[] = (int) $id;
            }
        }

        return array_values(array_unique($ids));
    }

    /**
     * @param list<int> $chain
     */
    public static function format(array $chain): string
    {
        return implode(',', self::parse($chain));
    }
}
