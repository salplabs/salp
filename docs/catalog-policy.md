# Bedrock data policy

## Bundled data

Salp bundles schemas, commands and Molang queries from [`salplabs/data`](https://github.com/salplabs/data). They are under the MIT license, except for descriptions from Microsoft's documentation (CC BY 4.0). `data.json` pins [the commit that Salp uses](../CONTRIBUTING.md#data).

**Don't bundle Mojang's files**, such as textures, sounds or `blocks.json`, and don't add them to tests. `apps/ide/build/vanillaAssets.mjs` fails the build if one is included. Tests that need them read a folder from an environment variable.

Users download Mojang's `bedrock-samples` in **Settings → Vanilla Packs**. Salp uses the full download, because the small one has no textures. Web pages can't download it from GitHub, so users of the web app select the ZIP.

## Unknown Minecraft versions

For projects that target a newer version than Salp's data, Salp uses its newest data and doesn't report unknown members. For known versions, unknown members are warnings instead of errors, because Mojang sometimes adds members without documenting them.

## Storage

User data is in one folder:

| System  | Folder                               |
| ------- | ------------------------------------ |
| macOS   | `~/Library/Application Support/salp` |
| Linux   | `$XDG_DATA_HOME/salp` or `~/.local/share/salp` |
| Windows | `%LOCALAPPDATA%\Salp`                |

An absolute path in `SALP_DATA_HOME` overrides it. Project data is in `<project>/salp/.local`: `cache/`, `trash/` and `drafts/`.

Each kind of data has a `StorageArea` in `crates/protocol`, which provides its path. Add an area for new kinds of data. `cache` folders may only contain data that Salp can recreate.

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

3. Update the states of vanilla blocks. Pass `metadata/vanilladata_modules/mojang-blocks.json` of every release the table should have, because the command replaces the table:

   ```sh
   cargo vanilla-block-states 1.26.60=<mojang-blocks.json> 1.27.0=<mojang-blocks.json>
   cargo bedrock-data
   ```

   If states changed, raise `ENGINE_VERSION` in `crates/lint/src/lib.rs`, so that `salp check` doesn't reuse old results.

4. Check Mojang's packs. Each error is a mistake in our data or in the packs:

   ```sh
   cargo run --release -p salp_bedrock_catalog --example validate_packs -- <behavior_pack> <resource_pack>
   ```

5. List [fields that hold a name but have no reference](#fields-without-a-reference), and fix each one:

   ```sh
   cargo vanilla-fields <bedrock-samples folder>…
   ```

6. Create a Salp project from the packs and run `salp check --category language` in it.
7. Run the tests:

   ```sh
   cargo test -p salp_json -p salp_bedrock -p salp_molang -p salp_mcfunction -p salp_lsp
   ```

8. Merge the data first, then [move the pin](../CONTRIBUTING.md#data).

Keep names that older versions still use. The [schema docs](https://github.com/salplabs/data/blob/main/docs/writing-schemas.md#adding-a-member) explain what counts as proof for a member or a version.

## Fields without a reference

A field that holds a name but is a plain string in the schema gets no check, completion or navigation. `cargo vanilla-fields` finds such fields in Mojang's packs. For each one it prints the place, the kinds of name, how many values matched and a few examples. Run it after schema changes too.

Matches are guesses, because a name such as `stone` can be a block, an item or a texture. Either give the field a [reference](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md), or add it to `plainFields.json` with a reason. Entries there have a file type (`*` for all) and a path, in which `*` matches one segment and `**` any number. The command also lists unused entries.

## Block shapes

`bedrock/studio/voxel/blockModels.json` contains the shapes of all vanilla blocks that aren't full cubes. They are our own work. Don't copy or convert models from Minecraft Java or Mojang's packs. The [format](https://github.com/salplabs/data/blob/main/bedrock/studio/README.md#block-shapes) is described next to the file.
