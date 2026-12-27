# salp_extension

Extend [Salp](https://salp.app) in Rust: add a source language by
implementing `Language`, or build hooks by implementing `Loader`,
`Transformer`, or `Finalizer`. Compile the crate to WebAssembly and point an extension
manifest at the `.wasm` file. The web app, desktop app, CLI and language
server all load the same file.

```rust
use salp_extension::{export_language, Document, Language};

struct KeyValue;

impl Language for KeyValue {
    fn project(&self, source: &str, document: &mut Document) {
        document.object(0..source.len(), |document| {
            let mut offset = 0;
            for line in source.split_inclusive('\n') {
                let text = line.trim_end();
                if let Some((key, value)) = text.split_once('=') {
                    let value_start = offset + key.len() + 1;
                    document.key(key, offset..offset + key.len());
                    document.value(value, value_start..offset + text.len());
                } else if !text.is_empty() {
                    document.error("expected `key=value`", offset..offset + text.len());
                }
                offset += line.len();
            }
        });
    }
}

export_language!(KeyValue);
```

```toml
[lib]
crate-type = ["cdylib"]
```

```sh
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown
```

Export loaders, transformers, and finalizers, alone or next to a language, with
`export!`:

```rust
salp_extension::export! {
    language: KeyValue,
    loaders: { "notes" => Notes },
    transformers: { "stamp" => Stamp },
    finalizers: { "itemIndex" => ItemIndex },
}
```

See the [language support guide](https://salp.app/docs/extensions/language-support)
and [hooks in Rust](https://salp.app/docs/extensions/build-hooks#hooks-in-rust).
