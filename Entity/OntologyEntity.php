<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Entity;

use Doctrine\Common\Collections\ArrayCollection;
use Doctrine\Common\Collections\Collection;
use Doctrine\DBAL\Types\Types;
use Doctrine\ORM\Mapping as ORM;
use Oro\Bundle\EntityConfigBundle\Metadata\Attribute\Config;

/**
 * Ontology "Entity": a named data entity belonging to a {@see OntologySystem}.
 */
#[ORM\Entity]
#[ORM\Table(name: 'aaxis_ontology_entity')]
#[Config(
    routeName: 'aaxis_ontology_entities',
    defaultValues: [
        'entity' => ['icon' => 'fa-cubes'],
        'security' => ['type' => 'ACL', 'group_name' => ''],
    ]
)]
class OntologyEntity
{
    /** Storage modes ({@see $storageMode}). */
    public const string STORAGE_DEFAULT = 'default';
    public const string STORAGE_DB = 'db';
    public const string STORAGE_BUCKET = 'bucket';
    public const array STORAGE_MODES = [self::STORAGE_DEFAULT, self::STORAGE_DB, self::STORAGE_BUCKET];

    #[ORM\Id]
    #[ORM\Column(name: 'id', type: Types::INTEGER)]
    #[ORM\GeneratedValue(strategy: 'AUTO')]
    private ?int $id = null;

    #[ORM\ManyToOne(targetEntity: OntologySystem::class)]
    #[ORM\JoinColumn(name: 'system_id', referencedColumnName: 'id', nullable: false, onDelete: 'CASCADE')]
    private ?OntologySystem $system = null;

    #[ORM\Column(name: 'name', type: Types::STRING, length: 128)]
    private ?string $name = null;

    /**
     * Name of the attribute (from {@see $attributes}) whose value identifies a record of this
     * entity, i.e. the attribute used as the unique_id in data operations.
     */
    #[ORM\Column(name: 'unique_attribute', type: Types::STRING, length: 100)]
    private ?string $uniqueAttribute = null;

    #[ORM\Column(name: 'enabled', type: Types::BOOLEAN, options: ['default' => true])]
    private bool $enabled = true;

    /**
     * Where an EXTERNAL entity's records live ({@see \Aaxis\Bundle\OntologyBundle\Manager\EntityStorage}):
     * {@see STORAGE_DEFAULT} follows the project's "Use Bucket for Entity Data" toggle,
     * {@see STORAGE_DB} keeps them in the database even while it is on (hot entities, where the
     * bucket's LIST+GET-per-record reads are too slow), {@see STORAGE_BUCKET} keeps them on the
     * bucket even while it is off (needs a configured bucket connection). Replaced the
     * force_db_storage flag in v1_19 (true → db).
     */
    #[ORM\Column(name: 'storage_mode', type: Types::STRING, length: 16, options: ['default' => self::STORAGE_DEFAULT])]
    private string $storageMode = self::STORAGE_DEFAULT;

    /**
     * INTERNAL-system entities only (v1_23): the Oro fields the user REMOVED from the attribute
     * list, which mirrors the Oro entity — remembered so the form's Refresh adds the fields that
     * are new to the entity without bringing these back.
     *
     * @var list<string>
     */
    #[ORM\Column(name: 'hidden_attributes', type: Types::JSON, options: ['jsonb' => true])]
    private array $hiddenAttributes = [];

    /**
     * @var Collection<int, OntologyEntityAttribute>
     */
    #[ORM\OneToMany(
        mappedBy: 'entity',
        targetEntity: OntologyEntityAttribute::class,
        cascade: ['persist', 'remove'],
        orphanRemoval: true
    )]
    #[ORM\OrderBy(['id' => 'ASC'])]
    private Collection $attributes;

    public function __construct()
    {
        $this->attributes = new ArrayCollection();
    }

    public function getId(): ?int
    {
        return $this->id;
    }

    public function getSystem(): ?OntologySystem
    {
        return $this->system;
    }

    public function setSystem(?OntologySystem $system): self
    {
        $this->system = $system;

        return $this;
    }

    public function getName(): ?string
    {
        return $this->name;
    }

    public function setName(?string $name): self
    {
        $this->name = $name;

        return $this;
    }

    public function getUniqueAttribute(): ?string
    {
        return $this->uniqueAttribute;
    }

    public function setUniqueAttribute(?string $uniqueAttribute): self
    {
        $this->uniqueAttribute = $uniqueAttribute;

        return $this;
    }

    public function isEnabled(): bool
    {
        return $this->enabled;
    }

    public function getStorageMode(): string
    {
        return $this->storageMode;
    }

    /** @throws \InvalidArgumentException for a value outside {@see STORAGE_MODES} */
    public function setStorageMode(string $storageMode): self
    {
        if (!\in_array($storageMode, self::STORAGE_MODES, true)) {
            throw new \InvalidArgumentException(sprintf('Unknown storage mode "%s".', $storageMode));
        }
        $this->storageMode = $storageMode;

        return $this;
    }

    /** @return list<string> */
    public function getHiddenAttributes(): array
    {
        return $this->hiddenAttributes;
    }

    /**
     * Keeps the distinct non-empty names, in order.
     *
     * @param array<int, mixed> $names
     */
    public function setHiddenAttributes(array $names): self
    {
        $clean = [];
        foreach ($names as $name) {
            $name = \is_scalar($name) ? trim((string) $name) : '';
            if ($name !== '' && !\in_array($name, $clean, true)) {
                $clean[] = $name;
            }
        }
        $this->hiddenAttributes = $clean;

        return $this;
    }

    public function setEnabled(bool $enabled): self
    {
        $this->enabled = $enabled;

        return $this;
    }

    /**
     * @return Collection<int, OntologyEntityAttribute>
     */
    public function getAttributes(): Collection
    {
        return $this->attributes;
    }

    public function addAttribute(OntologyEntityAttribute $attribute): self
    {
        if (!$this->attributes->contains($attribute)) {
            $this->attributes->add($attribute);
            $attribute->setEntity($this);
        }

        return $this;
    }

    public function removeAttribute(OntologyEntityAttribute $attribute): self
    {
        if ($this->attributes->removeElement($attribute) && $attribute->getEntity() === $this) {
            $attribute->setEntity(null);
        }

        return $this;
    }

    public function __toString(): string
    {
        return (string) $this->name;
    }
}
