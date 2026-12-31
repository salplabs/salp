# Bedrock data policy

## What Salp bundles

Salp bundles its own description of Minecraft: schemas, commands and Molang queries. They live in [`salplabs/data`](https://github.com/salplabs/data) under the MIT license, except for descriptions from Microsoft's documentation, which are CC BY 4.0. `data.json` names [the commit that Salp uses](../CONTRIBUTING.md#data). Salp **never bundles Mojang's files**, such as textures, sounds or `blocks.json`. `apps/ide/build/vanillaAssets.mjs` fails the build if one slips in.

Users download Mojang's `bedrock-samples` in **Settings → Vanilla Packs**. Salp uses only the full download, because the small one lacks textures. Web pages can't download it from GitHub, so users of the web app pick the ZIP themselves.

Don't put Mojang's files into tests either. Tests that need them take a folder from an environment variable.

## Newer versions than Salp knows

A project may be made for a version that is newer than Salp's data. Salp then uses the newest data it has and doesn't warn about unknown members. For known versions, an unknown member is a warning, never an error: Mojang may have added it without telling anyone.

## Where Salp stores files

User data goes into one folder:

| System  | Folder                               |
| ------- | ------------------------------------ |
| macOS   | `~/Library/Application Support/salp` |
| Linux   | `$XDG_DATA_HOME/salp`                |
| Windows | `%LOCALAPPDATA%\Salp`                |

`SALP_DATA_HOME` changes it. Data of one project goes into `<project>/salp/.local`: `cache/`, `trash/` and `drafts/`.

Each kind of data has a `StorageArea` in `crates/protocol`. Get paths from there, and add a new area instead of making up a folder. Only put something in a `cache` folder if Salp can create it again.

## New Minecraft version

Work in a [checkout of the data](../CONTRIBUTING.md#data) that `data.local.json` names, because the commands below write to it.

1. Update the schemas, commands and Molang queries from Mojang's changelog and sample files. Note the version and source in the commit.
   If the data now covers a newer version, add it to `formatVersions.json` and set `stable` or `preview` in `minecraftVersions.json`. Everything else reads the latest versions from there: `latest_stable()` of `salp_project_config` in Rust, `currentStable` of the scaffold catalog in the IDE. `salp data test` checks that both files agree, and `cargo test -p salp_architecture` looks for other places that name a latest version.
2. Update the vanilla names:

   ```sh
   cargo bedrock-data
   cargo vanilla-names <bedrock-samples folder>…
   cargo bedrock-data
   ```

3. Check Mojang's own packs. Every error is a mistake in either our data or theirs, so look at each one:

   ```sh
   cargo run --release -p salp_bedrock_catalog --example validate_packs -- <behavior_pack> <resource_pack>
   ```

4. List [fields that hold a name but have no reference](#fields-without-a-reference), and fix each one:

   ```sh
   cargo vanilla-fields <bedrock-samples folder>…
   ```

5. Create a Salp project from the packs and run `salp check --category language` in it.
6. Run the tests:

   ```sh
   cargo test -p salp_json -p salp_bedrock -p salp_molang -p salp_mcfunction -p salp_lsp
   ```

7. Merge the data first, then [move the pin](../CONTRIBUTING.md#data).

Keep names that older versions still use. The [schema docs](https://github.com/salplabs/data/blob/main/docs/writing-schemas.md#adding-a-member) explain what counts as proof for a member or a version.

## Fields without a reference

A field that holds a name but is a plain string in the schema gets no check, completion or navigation. `cargo vanilla-fields` finds such fields in Mojang's packs. For each one it prints the place, the kinds of name, how many values matched and a few examples. Run it after schema changes too.

It only guesses: `stone` is a block, an item and a texture. Either give the field a [reference](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md), or add it to `plainFields.json` with a reason. Entries there go by file type (`*` for all) and place. In a place, `*` stands for one segment and `**` for any number. The command also lists entries that no longer match anything.

## Block shapes

`bedrock/studio/voxel/blockModels.json` holds the shapes of all vanilla blocks that aren't simple cubes. We write them ourselves. Never copy or convert a model from Minecraft Java or from Mojang's packs. The [format](https://github.com/salplabs/data/blob/main/bedrock/studio/README.md#block-shapes) is described next to the file.
