<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures;

/** An entity with a STRING identifier, to exercise associations whose id is not an integer. */
class InternalOwner
{
    public ?string $name = null;
    /** Credential-like columns: a related object must never carry them. */
    public ?string $password = null;
    public ?string $apiToken = null;
    /** @var array<string, mixed>|null Oro's extend storage, never part of a related object */
    public ?array $serialized_data = null;

    public function __construct(public ?string $code = null)
    {
    }
}
