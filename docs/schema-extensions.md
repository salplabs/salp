# Schema keywords

Salp's schemas are normal JSON Schema files with a few keywords of their own. The keywords describe what plain JSON Schema can't, such as "the name of an entity in this project". Other tools ignore them.

| Keyword | Use it to |
| --- | --- |
| [`x-salp-index`](#collect-names) | Collect a name that others can refer to |
| [`x-salp-reference`](#refer-to-names-and-files) | Refer to a collected name or a file |
| [`x-salp-completion`](#suggest-values) | Suggest a value without checking it |
| [`x-salp-requires`](#requirements-and-format-versions) | Require a Minecraft version, a format version or an experiment |
| [`x-salp-version`](#the-format_version-field) | List the allowed format versions |
| [`x-salp-namespace`](#vanilla-names-with-a-namespace) | Allow `minecraft:` in front of a list of names |
| [`x-salp-removed`](#deprecated-and-removed) | Report something that Minecraft no longer accepts |
| [`x-salp-embedded-language`](#molang) | Set up Molang or commands inside a string |

Salp rejects keywords and options it doesn't know. After changing a schema, run:

```sh
cargo bedrock-data
cargo test -p salp_bedrock_catalog --test schema_references
```

## Collect names

```json
{ "type": "string", "x-salp-index": { "key": "identifier" } }
```

This stores the value under the key `identifier` of its file type. Set `kind` to store it for another file type. For names of properties, put it in `propertyNames`.

Most names are collected by the [lightning cache](lightning-cache.md) instead, which can read other languages too.

## Refer to names and files

```json
{ "type": "string", "x-salp-reference": { "kind": "entity", "key": "identifier" } }
```

This gives the field suggestions, go-to-definition, rename and hover. `kind` is a file type and `key` is a key that is collected from it. To allow several kinds, put several references in an `anyOf`.

| Option | Meaning |
| --- | --- |
| `scope` | Where to look: `project` (default), `document` for the open file, a pack such as `resourcePack`, or `pack` for the `texts` folder beside the file |
| `prefix` | Text to put in front of suggestions |
| `transform: "shortName"` | Suggest only the last part of the name |
| `output: "properties"` | Suggest the names as property names |
| `symbolKey` | The key under which this value itself is collected, so that rename treats both as one name |
| `provider` | Use names that Salp works out: `recipeKeys`, `entityProperties` or `customComponents` |
| `check` | Report a missing name. See below |

### Names that belong to an owner

An entity's event exists only in that entity. `owner` points to the field that names the entity, relative to this one:

```json
{ "x-salp-reference": { "kind": "entity", "key": "event", "owner": "1/entity_type" } }
```

The number says how many levels to go up, and `1` is the object around this field. The field can also be in a `description` there: `4/description/identifier`.

Some files don't say who uses them, such as animation controllers. `usedBy` finds the users instead:

```json
{
  "x-salp-reference": {
    "kind": "geometry",
    "key": "locator",
    "usedBy": {
      "kinds": ["clientEntity", "attachable"],
      "key": "animationIdentifier",
      "through": "geometryIdentifier"
    }
  }
}
```

Read it as: find the client entities and attachables that use this animation controller, then look for the locator in their geometries. Salp warns when some of the users don't have the name. It reports nothing if it doesn't know any user.

### Files

`path` refers to a file in a pack:

```json
{
  "x-salp-reference": {
    "path": {
      "pack": "resourcePack",
      "directory": "textures",
      "extensions": [".png", ".jpeg", ".jpg", ".tga"],
      "fallback": ".png",
      "stripExtension": true,
      "output": "packRelative"
    }
  }
}
```

`output` says how the file is written: `relative` to `directory` (default), `packRelative` with the directory, `name`, `structureIdentifier`, or `properties` for property names. Leave out `pack` to search all packs.

### Missing names

| `check` | A name that nothing defines |
| --- | --- |
| not set | is fine |
| `declared` | is a warning. Use it when a script, a player or another add-on could define the name |
| `exists` | is an error |

Schemas in extensions set `check` themselves. Salp's own schemas must not: see the next section.

Salp only reports a missing name when it knows all of them. In the editor, before a build, it stays quiet if a generator or another source could still add the name. Users can list names from elsewhere in `salp.check.definedElsewhere`.

### Names a bundled schema refers to

`referenceKinds.json` decides for each kind of name what a missing one means. `cargo bedrock-data` turns this into `check`:

| Setting | A missing name |
| --- | --- |
| `"report"` | is an error. The schema must also list the vanilla names |
| `{ "reportWithoutVanilla": "why" }` | is an error, although there is no list of vanilla names |
| `{ "undeclared": "why" }` | is a warning |
| `{ "unchecked": "why" }` | is fine for now. We would like to check it |
| `{ "never": "why" }` | is fine and always will be |

A single field can be less strict than its kind with `"unknown": { "never": "why" }` in its reference. Names that are checked must also be in one of the `declare` groups, which are the lists users can fill in `definedElsewhere`.

## Suggest values

```json
{
  "type": "string",
  "x-salp-completion": {
    "source": "template",
    "parts": [{ "context": "project.namespace" }, ":", { "context": "file.stem" }]
  }
}
```

This suggests a name from the project's namespace and the file name. Other sources are `uuid` and `formatVersions`. To suggest names or files from the project, use a reference.

## Requirements and format versions

```json
{
  "x-salp-requires": {
    "targetVersion": [">=", "1.26.60"],
    "experimentalGameplay": ["pointsOfInterest"]
  },
  "$ref": "./clouds.json"
}
```

A field whose requirements aren't met isn't suggested and is an error when used. The options are:

- `targetVersion`: the Minecraft version the project is made for.
- `experimentalGameplay`: experiments the project turned on.
- `bdsProject`: whether the project is for a dedicated server.
- `formatVersion`: the `format_version` of the file, with `minimum`, `maximum` or `exclusiveMaximum`. Use `"beta"` for `"format_version": "beta"`, or add `"includeBeta": true` to a range.

How to write it depends on the object:

- **The object allows only listed members** (`additionalProperties: false`): put the requirement on the member.
- **The object allows any member**, such as a list of components: use `if`. Otherwise the member is an error in older files that simply don't know it.

  ```json
  {
    "minecraft:kinetic_weapon": {
      "if": { "x-salp-requires": { "formatVersion": { "minimum": "1.21.130" } } },
      "then": { "$ref": "./kinetic_weapon.json" }
    }
  }
  ```

- **The member changed between versions:** add the older one in `else`. Start with the newest version.

To limit one value of a list, put it in its own `anyOf` branch with `const`.

### The `format_version` field

```json
{ "x-salp-version": { "minimum": "1.16.200", "maximum": "1.16.210" } }
```

This allows all known versions in the range. Add `"target": true` to leave out versions newer than the project's Minecraft version.

## Deprecated and removed

- `deprecationMessage` gives a warning. Minecraft still accepts the value.
- `"x-salp-removed": true` with a `deprecationMessage` gives an error. Combine it with the `formatVersion` from which Minecraft rejects the value.

Take that version from the server's content log ("this component was found in the input, but is not present in the Schema"), not from the changelog. Many things keep working long after they are deprecated.

## Unknown members

Salp warns about every member that no schema lists. A schema doesn't have to ask for it. The warning is off for an object that has `propertyNames`, `patternProperties`, an `additionalProperties` other than `false`, or a reference with `output: "properties"`. Names with a namespace other than `minecraft` are never reported.

When you add or limit a member:

- **Mojang's packs use it, but nobody documents it:** add it with `"doNotSuggest": true`.
- **Only Mojang's published JSON schemas list it:** do the same and leave out its type and version. Those schemas have been wrong before.
- **A Mojang file uses it below your `minimum`:** the limit is wrong. Remove it.
- **The changelog says which release added it:** use `targetVersion`. It says nothing about the format version.
- **It is in the wrong place:** set the member to `false`. If the version is the problem, use `x-salp-removed`, which gives a better message.

## Pattern messages

`patternErrorMessage` replaces the error for a `pattern`:

```json
{
  "propertyNames": {
    "pattern": "^animation\\..+$",
    "patternErrorMessage": "Start the name with `animation.`, such as `animation.player.walk`."
  }
}
```

Say what to write instead, in a full sentence. If different branches allow different patterns, name all allowed forms in the first branch's message.

Validation ignores keywords beside a `$ref`, so put both in an `allOf`. Lookaheads don't work, except at the start to exclude a fixed text: `^(?!minecraft:)`.

## Vanilla names with a namespace

```json
{
  "enum": ["set_count", "set_damage"],
  "x-salp-namespace": { "namespace": "minecraft", "optional": true }
}
```

This allows `set_count` and `minecraft:set_count`. Without `optional`, only the form with `minecraft:` is allowed.

## Molang

`"contentMediaType": "text/x-molang"` marks a string as Molang. Which queries work depends on where the string is. Use a profile from `schema/molang/contexts.json` with `$ref`, or add one there. The file type's `molangContext` is the default for its strings.

| Option | Meaning |
| --- | --- |
| `queries.allow`, `queries.deny` | Which queries can be used. `deny` wins, and `"*"` means all |
| `capabilities` | What is there when it runs, such as `client`, `actor` or `block`. Queries that need something else are errors |
| `arguments` | Which names to suggest inside a query, such as block tags for `tag`. Shared ones are in `schema/molang/arguments.json` |
| `variables` | Who owns the variables. See [Molang variables](lightning-cache.md#molang-variables) |
| `joinArray` | Read the strings of an array as one script, as in `pre_animation` |

The queries themselves are listed in `crates/molang/data/molang_signatures.txt`.

## Commands in scripts

Scripts have no schema. `fileDefinition/script.json` lists which strings hold commands:

```json
"embeddedLanguages": [
  {
    "contentMediaType": "text/x-mcfunction",
    "x-salp-embedded-language": { "leadingSlash": "forbidden" },
    "match": [
      {
        "type": "CallExpression",
        "callee": { "type": "MemberExpression", "property": "runCommand" },
        "arguments": { "0": { "type": "Literal", "typeof": "string" } }
      }
    ],
    "select": "arguments.0.value"
  }
]
```

`match` works as in the [lightning cache](lightning-cache.md#scripts). Template strings are not read.
