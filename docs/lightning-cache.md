# Lightning cache

The lightning cache is Salp's index of a project: which entities exist, which textures they use, which functions they run. Suggestions, go-to-definition, previews and [PackSpider](pack-spider.md) all use it.

The JSON files in [`bedrock/lightningCache`](https://github.com/salplabs/data/tree/main/bedrock/lightningCache) of Salp's data say what to collect from each file type. A file type names its file in `lightningCache`.

```json
[
  {
    "cacheKey": "identifier",
    "path": "minecraft:entity/description/identifier"
  },
  {
    "cacheKey": "texturePath",
    "path": "minecraft:client_entity/description/textures/*",
    "transform": [
      { "op": "resolvePackPath", "pack": "resourcePack" },
      { "op": "withExtension", "extensions": [".tga", ".png", ".jpg", ".jpeg"], "fallback": ".png" }
    ]
  }
]
```

| Field | Meaning |
| --- | --- |
| `cacheKey` | The name to store the values under. Required |
| `source` | What to read. See below |
| `path` | Where the values are |
| `where` | Keep only values that match, such as `{ "value": { "startsWith": "textures/" } }`. Also: `equals`, `endsWith`, `contains`, `notStartsWith` |
| `filter` | Values to leave out |
| `transform` | [Steps](#transforms) that change the value |
| `select` | Which part of a match to store. `json` stores the whole value as JSON |
| `stringsOnly`, `scalarsOnly` | Skip numbers, or skip objects and arrays |
| `indexOf` | Another key of this file. These values pick one item of its list, as `texture_index` does for spawn eggs |

## Sources

| Source | Reads |
| --- | --- |
| `json.values` | JSON. The default |
| `nbt.values` | Binary NBT files such as `.mcstructure`, with the same paths |
| `lang.entries` | `.lang` files. `select` is `key` or `value` |
| `mcfunction.arguments` | Names in commands |
| `molang.variables` | Molang variables |
| `molang.redirectedVariables` | Molang variables of another entity, such as `c.owning_entity->v.x` |
| `script.query` | Scripts |

### Paths

`*` is any member and `**` is any depth. `$` is the root object. Lists are entered automatically. For an object, the values are the names of its members.

To repeat a path with different names, use a template:

```json
{
  "cacheKey": "eventReference",
  "path": {
    "templates": ["*/components/{component}/**/event"],
    "bindings": { "component": ["minecraft:timer", "minecraft:interact"] }
  }
}
```

### Commands

```json
{
  "cacheKey": "entityTag",
  "source": "mcfunction.arguments",
  "in": "embedded",
  "where": { "role": { "equals": "entityTag" }, "isDefinition": { "equals": "true" } }
}
```

`role` is `functionReference`, `entityTag`, `scoreboardObjective` or `structure`. `isDefinition` is `"true"` where a command creates the name, as in `tag … add`.

`in` says where the commands are:

| `in` | Reads |
| --- | --- |
| `file` | The whole file, for `.mcfunction` |
| `embedded` | Strings that the schema marks as commands, or that [the script file type](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md#commands-in-scripts) lists |
| `path` | Strings at the rule's `path` |

### Molang variables

`molang.variables` with `"in": "embedded"` collects the variables that a file's Molang uses. `isDefinition` is `"true"` where a variable is set.

A variable belongs to the entity that runs the Molang, not to the file. The `variables` setting of a [Molang profile](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md#molang) says how far a name reaches:

| `variables` | A name is shared by |
| --- | --- |
| not set | All files of the entities that use this file |
| `particle` | The effect and the `pre_effect_script`s that start it |
| `particleSetup` | A `pre_effect_script` and the effects it starts |
| `worldgen` | Only this file |

Variables that Minecraft sets itself, such as `variable.particle_age`, are listed in `crates/molang/data/molang_signatures.txt`. They can't be renamed.

### Scripts

```json
{
  "cacheKey": "itemCustomComponent",
  "source": "script.query",
  "match": {
    "type": "CallExpression",
    "callee": {
      "type": "MemberExpression",
      "property": "registerCustomComponent",
      "object": { "property": { "endsWith": "itemComponentRegistry" } }
    },
    "arguments": { "0": { "type": "Literal", "typeof": "string" } }
  },
  "select": "arguments.0.value"
}
```

`match` describes a piece of code. You can use `CallExpression`, `MemberExpression`, `Identifier`, `Literal`, `ImportDeclaration`, `ImportExpression`, `ExportFromDeclaration` and `ExportAllDeclaration`.

`select` is `arguments.<n>.value`, `arguments.<n>.<property>.value` for a member of an object, or `source.value` for the path of an import.

## Transforms

A step that finds nothing drops the value.

| `op` | What it does |
| --- | --- |
| `prefix`, `stripPrefix` | Add or remove text at the start |
| `ensureSuffix` | Add text at the end if it isn't there |
| `replace` | Replace `from` with `to` |
| `truncateAt`, `textAfter` | Keep the text before or after `value` |
| `defaultNamespace` | Add a namespace if there is none |
| `variableName` | Turn `v.speed` or `variable.speed` into `speed` |
| `typeEvent` | Get the event out of `demo:villager<demo:grow>` |
| `resolvePackPath` | Turn a path in a pack into a path in the project |
| `withExtension` | Find the file with one of these extensions, or use `fallback` |
| `resolveScriptImport` | Find the script that an import points to |
| `resolveRelativeToFile` | Find a file relative to this one |

## Add a rule

1. Add it to the JSON file, and make sure the file type links to that file.
2. Try it with [`salp data dev`](https://github.com/salplabs/data/blob/main/CONTRIBUTING.md#trying-a-change). It also checks the rules when you save.
3. Add a test to `crates/bedrock` that reads a small example file.
