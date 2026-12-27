# Bedrock data

What Salp knows about Minecraft Bedrock: JSON schemas, file types, commands and vanilla names. Parts of it come from [`bridge-core/editor-packages`](https://github.com/bridge-core/editor-packages) (MIT, base `10e360dc`, some files from `a1e052c1`). Salp's own additions go on top.

Run `cargo bedrock-data` after every change. It checks the files and packs them into `target/bedrock-data/salp-bedrock-<version>.bin`, which the CLI, the app and the web app load. Nothing is compiled into the programs themselves.

| Folder or file | Holds | More |
| --- | --- | --- |
| `minecraftVersions.json` | The latest stable and preview version the data covers. Compiled into the programs, unlike the rest | [New Minecraft version](../../../docs/catalog-policy.md#new-minecraft-version) |
| `formatVersions.json` | Every format version, oldest first, up to that preview | |
| `schema/` | JSON schemas | [Schema keywords](../../../docs/schema-extensions.md) |
| `schema/projectConfig/main.json` | Schema of `config.json`. Keep it the same as `crates/project_config` | |
| `schema/extensionManifest/main.json` | Schema of an extension's `manifest.json`, also published as `extension-manifest.v1.schema.json`. Keep it the same as `crates/project_config/src/extension.rs` | |
| `schema/general/vanilla/`, `vanillaDefinitions.json` | Vanilla names, written by `cargo vanilla-names` | [Data policy](../../../docs/catalog-policy.md#new-minecraft-version) |
| `fileDefinition/` | File types and how they belong together | [PackSpider](../../../docs/pack-spider.md) |
| `lightningCache/` | Which values Salp indexes | [Lightning cache](../../../docs/lightning-cache.md) |
| `referenceKinds.json` | What happens when a name isn't defined | [Names](../../../docs/schema-extensions.md#names-a-bundled-schema-refers-to) |
| `plainFields.json` | Fields `cargo vanilla-fields` leaves out, and why | [Data policy](../../../docs/catalog-policy.md#fields-without-a-reference) |
| `language/mcfunction/` | Commands | [Command arguments](../../../docs/mcfunction-language.md) |
| `vanillaMaterials.json` | Vanilla materials of 1.16.201 | [Material files](../../../docs/material-files.md) |
| `studio/` | Settings of Create Feature, and block shapes | |

After changing schemas, run `cargo test -p salp_bedrock_catalog --test schema_references`.
