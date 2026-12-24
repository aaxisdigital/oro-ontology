<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Exception;

/**
 * A real run that a TRIGGER BREAKPOINT caught: it did not execute — the flow editor that set the
 * breakpoint debugs it instead ({@see \Aaxis\Bundle\OntologyBundle\Manager\FlowDebugTrap}).
 * Not a failure: each runner answers it in its own way (the scheduler reports "debugging", an
 * Endpoint call 202, an event-triggered run is acknowledged).
 */
class FlowDebugTrapped extends \RuntimeException
{
    public function __construct(string $flowName)
    {
        parent::__construct(sprintf('The run of flow "%s" was handed to the debugger.', $flowName));
    }
}
