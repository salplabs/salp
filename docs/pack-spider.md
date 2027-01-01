# PackSpider

PackSpider finds all files that belong to a feature, such as the behavior, models, textures and sounds of a mob. The app uses it for feature groups, connected files, previews and **Duplicate**.

Two files are connected if the schema of one has a [reference](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md#x-salp-reference) to the other, and the definition of its file type includes the other file type in the feature.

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
| `partOf` | File types that this one belongs to | A client biome belongs to its biome |
| `sameAs` | The counterpart in the other pack. Renaming changes both | A client entity and its entity |

Only add references that are part of the feature. An item in a loot table, for example, isn't.

Features start at file types with `"packSpiderSeed": true`, such as entities, items and blocks. Lower values of `packSpiderSeedPriority` come first.

File types that contain entries of many features, such as `blocks.json`, `sounds.json` and `.lang` files, need `"shared": true`. A feature then includes only its own entries.

## `duplicate`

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
| `owns` | Files that are renamed. `by` selects them by a value, here recipes whose result is the block |
| `nameKey`, `relatedNameKeys` | Translations to copy |
| `skip` | File types that aren't copied |

In shared files, only the entries are copied. The code is in `packages/ide-runtime/src/featureCopy.ts`.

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

A single file is shown with its `label`, several files in a folder with the `folderLabel`. File types with the same `group` share a folder and need the same labels. `showFileName` always shows the file name.

## Add a connection

1. Make sure the [lightning cache](lightning-cache.md) collects the value and the name it refers to.
2. Add `x-salp-reference` to the schema.
3. Add the file type to `parts`, `partOf` or `sameAs`.
4. Try it with [`salp data dev`](https://github.com/salplabs/data/blob/main/CONTRIBUTING.md#trying-a-change) and add a test to `crates/bedrock`.
