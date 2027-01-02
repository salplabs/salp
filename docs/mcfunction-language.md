# Command arguments

[`bedrock/language/mcfunction/main.json`](https://github.com/salplabs/data/blob/main/bedrock/language/mcfunction/main.json) in Salp's data lists all commands and their arguments. Suggestions, errors and hovers come from it. You can describe most new arguments there, without changing Rust code.

The options below go into the `additionalData` of an argument.

## Names from the project

```json
{
  "argumentName": "item",
  "type": "string",
  "additionalData": {
    "salpReference": { "kind": "item", "key": "identifier" }
  }
}
```

`salpReference` takes the options `kind`, `key`, `scope`, `prefix` and `transform` of [`x-salp-reference`](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md#x-salp-reference). To use a schema that already has the reference and the vanilla names, set `schemaReference` to its path. Prefer this if there is one.

## Selectors

Arguments such as `scores` in `@e[scores={kills=1..}]` are listed in `selectorArguments`:

| Option | Meaning |
| --- | --- |
| `multipleInstancesAllowed` | `never`, `always`, or `whenNegated` |
| `supportsNegation` | `!` is allowed in front of the value |
| `values`, `schemaReference` | The allowed values |
| `fields` | The fields of a value in braces, such as `hasitem={item=…}` |
| `allowArray` | A list of such values is allowed too |
| `keyReference`, `valueType` | For names that come from a schema, such as `scores`, and the type of their values |

## JSON

An argument of type `jsonData` gets the same help as a JSON file, using the schema in `schemaReference`. This also works when the command itself is a string in a JSON file.

## Block states

For custom blocks, Salp suggests the states and values that the block defines. For vanilla blocks it uses `bedrock/language/vanillaBlockStates.json` of the data, which has the states of each block by engine release. If the project defines the block, its definition wins. Salp suggests and checks nothing for blocks and releases that the table doesn't have. Without a `targetVersion` it uses the stable release. `true` and `"true"` are different values.
