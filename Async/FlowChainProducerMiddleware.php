<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Async;

use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Oro\Component\MessageQueue\Client\Message;
use Oro\Component\MessageQueue\Client\MessageProducerMiddlewareInterface;

/**
 * Stamps every message sent while flows are running in this process with the flow chain
 * ({@see FlowRunChain::PROPERTY}), so a Message Queue trigger does not start one of those flows again —
 * a flow whose writes make Oro send the very message it watches runs once, not for ever.
 *
 * Messages are stamped when the producer really sends them: in the consumers, where event-
 * triggered runs execute, that is at once; a web request's buffered messages leave after the run
 * (unstamped), which is why the Queue Message step stamps its own message itself.
 */
class FlowChainProducerMiddleware implements MessageProducerMiddlewareInterface
{
    public function __construct(private readonly FlowRunChain $chain)
    {
    }

    #[\Override]
    public function handle(Message $message): void
    {
        $chain = $this->chain->current();
        if ($chain !== [] && $message->getProperty(FlowRunChain::PROPERTY) === null) {
            $message->setProperty(FlowRunChain::PROPERTY, FlowRunChain::format($chain));
        }
    }
}
