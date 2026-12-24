<?php

declare(strict_types=1);

namespace Aaxis\Bundle\OntologyBundle\Manager;

/**
 * Keeps the chosen ATTRIBUTES of a record payload (the Entities page's Export…). An attribute is
 * a top-level key or a dotted path into nested objects (`address.city`, as the attribute
 * reconciler names them); a path crossing a LIST goes on into each of its elements
 * (`orders.headerData.VBAK_VBELN` is that value of every order).
 *
 * - {@see project()} keeps the payload's own shape — the JSON export, one object per record;
 * - {@see cell()} gives one value per attribute — the CSV / spreadsheet columns, where a value
 *   that is an object or a list is written as its JSON text.
 */
final class PayloadProjection
{
    private const int JSON_FLAGS = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION;

    /**
     * The attribute paths as a tree (a leaf is `true`); a path inside one already kept whole adds
     * nothing.
     *
     * @param list<string> $paths
     *
     * @return array<string, mixed>
     */
    public static function tree(array $paths): array
    {
        $tree = [];
        foreach ($paths as $path) {
            $node = &$tree;
            $segments = explode('.', $path);
            foreach ($segments as $i => $segment) {
                if (($node[$segment] ?? null) === true) {
                    break; // an ancestor is kept whole
                }
                if ($i === \count($segments) - 1) {
                    $node[$segment] = true;
                    break;
                }
                $node[$segment] ??= [];
                $node = &$node[$segment];
            }
            unset($node);
        }

        return $tree;
    }

    /**
     * The payload with only the attributes of `$tree` ({@see tree()}), in the tree's order;
     * attributes the record does not have are left out.
     *
     * @param array<mixed>         $payload
     * @param array<string, mixed> $tree
     *
     * @return array<string, mixed>
     */
    public static function project(array $payload, array $tree): array
    {
        $out = [];
        foreach ($tree as $key => $subtree) {
            if (\array_key_exists($key, $payload)) {
                $out[$key] = $subtree === true ? $payload[$key] : self::descend($payload[$key], $subtree);
            }
        }

        return $out;
    }

    /**
     * The value of one attribute, ready for a cell: scalars as they are, null when the record does
     * not have it, objects and lists (also one value per list element) as JSON text.
     *
     * @param array<mixed> $payload
     */
    public static function cell(array $payload, string $path): string|int|float|bool|null
    {
        $value = self::at($payload, explode('.', $path));

        return \is_array($value) ? (string) json_encode($value, self::JSON_FLAGS) : $value;
    }

    /** A record as the JSON export writes it. */
    public static function json(mixed $value): string
    {
        return (string) json_encode($value, self::JSON_FLAGS);
    }

    /** @param array<string, mixed> $tree */
    private static function descend(mixed $value, array $tree): mixed
    {
        if (!\is_array($value)) {
            return $value; // a scalar where an object was expected: kept as it is
        }
        if (array_is_list($value)) {
            return array_map(static fn (mixed $element): mixed => self::descend($element, $tree), $value);
        }

        return self::project($value, $tree);
    }

    /** @param list<string> $segments */
    private static function at(mixed $value, array $segments): mixed
    {
        if ($segments === []) {
            return $value;
        }
        if (!\is_array($value) || $value === []) {
            return null; // nothing there (an empty object decodes as [] too)
        }
        if (array_is_list($value)) {
            return array_map(static fn (mixed $element): mixed => self::at($element, $segments), $value);
        }

        return \array_key_exists($segments[0], $value) ? self::at($value[$segments[0]], \array_slice($segments, 1)) : null;
    }
}
