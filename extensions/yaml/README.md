# YAML extension

Salp bundles this language for authoring pack files in YAML. It projects a single
document into JSON and offers Bedrock schema completion and diagnostics on the
YAML source. Mapping and sequence completions use block syntax.

In Salp's editor, Enter continues a block sequence and exits it on an
empty item. Shift+Enter inserts a regular newline. Salp's quick fixes can
replace indentation tabs when the surrounding lines establish the
intended indentation, or quote a plain value whose schema expects a string.
Quick fixes are also available through the Salp language server in VS Code.

To build the standalone guest from this checkout, run

```sh
cargo build --locked -p salp_extension_yaml --features guest --target wasm32-unknown-unknown --release
```

Install `manifest.json` and
`target/wasm32-unknown-unknown/release/salp_extension_yaml.wasm` together under
`salp/extensions/yaml/` in a project. Use a Salp host that supports the language
capabilities declared by this manifest.
