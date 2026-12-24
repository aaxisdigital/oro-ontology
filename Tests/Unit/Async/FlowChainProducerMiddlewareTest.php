<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Async;

use Aaxis\Bundle\OntologyBundle\Async\FlowChainProducerMiddleware;
use Aaxis\Bundle\OntologyBundle\Manager\FlowRunChain;
use Oro\Component\MessageQueue\Client\Message;
use PHPUnit\Framework\TestCase;

class FlowChainProducerMiddlewareTest extends TestCase
{
    public function testStampsMessagesSentWhileFlowsRun(): void
    {
        $chain = new FlowRunChain();
        $middleware = new FlowChainProducerMiddleware($chain);

        $idle = new Message();
        $middleware->handle($idle);
        self::assertNull($idle->getProperty(FlowRunChain::PROPERTY));

        $chain->enter(4);
        $busy = new Message();
        $middleware->handle($busy);
        self::assertSame('4', $busy->getProperty(FlowRunChain::PROPERTY));

        $stamped = new Message();
        $stamped->setProperty(FlowRunChain::PROPERTY, '1,4');
        $middleware->handle($stamped);
        self::assertSame('1,4', $stamped->getProperty(FlowRunChain::PROPERTY));
    }
}
