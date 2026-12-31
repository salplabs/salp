# PackSpider

A mob is many files: behavior, looks, models, textures, sounds and more. PackSpider finds all files that belong together. The app uses it for feature groups, connected files, previews and **Duplicate**.

It has no list of rules of its own. Two things make a connection:

1. The schema of a file says that a value [refers to](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md#x-salp-reference) another file.
2. The file type says that the other file belongs to the same feature.

## `feature`

In [`bedrock/fileDefinition`](https://github.com/salplabs/data/tree/main/bedrock/fileDefinition) of Salp's data:

```json
{
  "id": "clientEntity",
  "feature": {
    "parts": ["clientAnimation", "geometry", "texture"],
    "sameAs": ["entity"]
  }
}
```

| Field | Meaning | Example |
| --- | --- | --- |
| `parts` | File types that belong to this one | An entity's animations |
| `partOf` | File types that this one belongs to | A client biome is part of its biome |
| `sameAs` | The other half of the same thing. Rename changes both | A client entity and its entity |

Not every reference belongs in here. A loot table drops an item, but the item isn't part of the loot table.

Features start at file types with `"packSpiderSeed": true`, such as entities, items and blocks. A lower `packSpiderSeedPriority` comes first.

## Shared files

Many features add entries to files such as `blocks.json`, `sounds.json` or `.lang` files. Mark those file types with `"shared": true`. A feature then contains only its own entries of the file, not everything in it.

## `duplicate`

How to copy a feature:

```json
{
  "duplicate": {
    "label": "Block",
    "owns": ["block", { "kind": "recipe", "by": "resultIdentifier" }],
    "nameKey": "tile.{identifier}.name",
    "skip": ["craftingItemCatalog", "script"]
  }
}
```

| Field | Meaning |
| --- | --- |
| `label` | The name in the menu: **Duplicate Block** |
| `owns` | Files that get the new name. `by` picks the right ones: recipes that make this block, not those that use it |
| `nameKey`, `relatedNameKeys` | Translations to copy |
| `skip` | File types never to copy |

Shared files aren't copied. The copy gets its own entries in them. The code is in `packages/ide-runtime/src/featureCopy.ts`.

## `featureView`

How the app shows a file type in a feature:

```json
{
  "id": "clientAnimation",
  "featureView": {
    "category": "Client Animations",
    "label": "Animation",
    "folderLabel": "Animations",
    "group": "animation"
  }
}
```

One file shows its `label`. Several files go into a folder with the `folderLabel`. File types with the same `group` share a folder and need the same labels. Set `showFileName` to always show the file name.

## Add a connection

1. Make sure the [lightning cache](lightning-cache.md) collects the value, and the name it refers to.
2. Add the `x-salp-reference` to the schema.
3. Add the file type to `parts`, `partOf` or `sameAs`.
4. Try it with [`salp data dev`](https://github.com/salplabs/data/blob/main/CONTRIBUTING.md#trying-a-change), and add a test to `crates/bedrock`.
