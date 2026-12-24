<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Tests\Unit\Manager\Fixtures;

/** An internal entity that keeps when its records changed (`updatedAt`). */
class InternalStamped
{
    public ?int $id = null;
    public ?string $name = null;
    public ?\DateTimeInterface $updatedAt = null;
}
