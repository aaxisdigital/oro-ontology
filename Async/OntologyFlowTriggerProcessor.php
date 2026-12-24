<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Async;

use Aaxis\Bundle\OntologyBundle\Async\Topic\OntologyFlowTriggerTopic;
use Aaxis\Bundle\OntologyBundle\Entity\OntologyFlow;
use Aaxis\Bundle\OntologyBundle\Exception\FlowDebugTrapped;
use Aaxis\Bundle\OntologyBundle\Manager\FlowDebugExecutor;
use Aaxis\Bundle\OntologyBundle\Manager\FlowDesignParserTrait;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Doctrine\Persistence\ManagerRegistry;
use Oro\Component\MessageQueue\Client\TopicSubscriberInterface;
use Oro\Component\MessageQueue\Consumption\MessageProcessorInterface;
use Oro\Component\MessageQueue\Transport\MessageInterface;
use Oro\Component\MessageQueue\Transport\SessionInterface;
use Psr\Log\LoggerInterface;

/**
 * Runs the flows started by EVENT triggers — Entity Change and Message Queue — one queued run per
 * message ({@see OntologyFlowTriggerTopic}), through the SAME executor as Run Now and the
 * scheduler: flowUuid, last_executed / last_finished and the event rows behave identically, and
 * the trigger seeds its variable (default `payload`) with the message's payload.
 *
 * A flow switched off, deleted or re-triggered since the event was queued is skipped. A failing
 * run is recorded by the executor (flow-exception event) and logged; the message is ACKED either
 * way — re-running a flow that already wrote half its changes could duplicate them. Runs are NOT
 * serialized: like Endpoint runs, events arriving together run side by side.
 */
class OntologyFlowTriggerProcessor implements MessageProcessorInterface, TopicSubscriberInterface
{
    use FlowDesignParserTrait;

    public function __construct(
        private readonly ManagerRegistry $doctrine,
        private readonly FlowDebugExecutor $executor,
        private readonly FlowRunChain $chain,
        private readonly LoggerInterface $logger,
    ) {
    }

    #[\Override]
    public static function getSubscribedTopics(): array
    {
        return [OntologyFlowTriggerTopic::getName()];
    }

    #[\Override]
    public function process(MessageInterface $message, SessionInterface $session): string
    {
        $body = $message->getBody();
        if (!\is_array($body) || !\is_int($body['flow_id'] ?? null) || !\is_string($body['trigger'] ?? null)) {
            $this->logger->error('aaxis_ontology_flow_trigger: malformed message.');

            return self::REJECT;
        }
        $trigger = $body['trigger'];
        $flow = $this->doctrine->getRepository(OntologyFlow::class)->find($body['flow_id']);
        if (!$flow instanceof OntologyFlow || !$flow->isEnabled() || $flow->getType() !== OntologyFlow::TYPE_FLOW
            || $flow->getTriggerType() !== $trigger) {
            // Switched off, deleted or given another trigger since the event was queued.
            return self::ACK;
        }
        $parsed = $this->parseDesign($flow->getDesign(), $trigger);
        if ($parsed === null) {
            $this->logger->warning(sprintf('Aaxis Ontology: flow "%s" has no readable %s trigger.', (string) $flow->getName(), $trigger));

            return self::ACK;
        }
        [$steps, $links] = $parsed;
        try {
            $this->chain->inherit(FlowRunChain::parse($body['chain'] ?? []), fn () => $this->executor->execute(
                $steps,
                $links,
                ['payload' => $body['payload'] ?? null],
                $flow,
                null,
                null,
                ['trigger' => $trigger]
            ));
        } catch (FlowDebugTrapped $e) {
            // A trigger breakpoint caught it: the flow editor that set it debugs this run.
            $this->logger->info('Aaxis Ontology: ' . $e->getMessage());
        } catch (\Throwable $e) {
            // The run's own events already say what failed (flow-exception).
            $this->logger->error(sprintf('Aaxis Ontology: the %s run of flow "%s" failed: %s', $trigger, (string) $flow->getName(), $e->getMessage()));
        }

        return self::ACK;
    }
}
