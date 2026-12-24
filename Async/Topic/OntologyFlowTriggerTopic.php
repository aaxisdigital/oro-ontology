<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Async\Topic;

use Oro\Component\MessageQueue\Topic\AbstractTopic;
use Symfony\Component\OptionsResolver\OptionsResolver;

/**
 * Topic carrying ONE run of an EVENT-triggered flow — an Entity Change (a record of an internal
 * entity was created/updated/deleted) or a Message Queue trigger (an Oro MQ message arrived) — for
 * {@see \Aaxis\Bundle\OntologyBundle\Async\OntologyFlowTriggerProcessor}.
 *
 * `payload` is what the trigger loads into its variable (the change `{operation, before, after,
 * changed}`, or the message body); `chain` the flows that caused the event (the loop guard,
 * {@see \Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain}).
 */
class OntologyFlowTriggerTopic extends AbstractTopic
{
    public const string NAME = 'aaxis_ontology_flow_trigger';

    #[\Override]
    public static function getName(): string
    {
        return self::NAME;
    }

    #[\Override]
    public static function getDescription(): string
    {
        return 'Runs one Ontology flow started by an Entity Change or a Message Queue trigger.';
    }

    #[\Override]
    public function configureMessageBody(OptionsResolver $resolver): void
    {
        $resolver
            ->setRequired(['flow_id', 'trigger'])
            ->setDefined(['payload', 'chain', 'source'])
            ->setDefaults(['payload' => null, 'chain' => [], 'source' => []])
            ->setAllowedTypes('flow_id', 'int')
            ->setAllowedValues('trigger', ['entity_change', 'message_queue'])
            ->setAllowedTypes('chain', 'int[]')
            ->setAllowedTypes('source', 'array');
    }
}
