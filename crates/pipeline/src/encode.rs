//! Shared encode helpers used by `salp_std` and `salp_project::queries` encoders.

use salp_fs::SharedSource;
use salp_project_config::BuildMode;

use crate::content::ModuleContent;

/// Encode module content to output bytes, which share the content's allocation
/// where they are the same.
pub fn encode_content_shared(content: &ModuleContent, mode: BuildMode) -> SharedSource {
    match content {
        ModuleContent::JavaScript(bytes) | ModuleContent::Bytes(bytes) => bytes.clone(),
        ModuleContent::Source {
            passthrough: true, ..
        }
        | ModuleContent::Document {
            passthrough: true, ..
        } => SharedSource::Text(
            content
                .json_text()
                .expect("unwritten JSON has text")
                .clone(),
        ),
        ModuleContent::Lang(text) if mode == BuildMode::Debug && text.segments().len() == 1 => {
            SharedSource::Text(text.segments()[0].clone())
        }
        other => SharedSource::Binary(encode_content(other, mode).into()),
    }
}

/// Encode module content to output bytes for writing.
///
/// JSON uses mode-aware stringify (release strips top-level `$schema`), lang
/// strips `#` comment lines in release, and other kinds emit their raw bytes.
pub fn encode_content(content: &ModuleContent, mode: BuildMode) -> Vec<u8> {
    encode_with_strings(content, mode, ())
}

/// Encode final JSON with host-selected string replacements in the same pass.
pub fn encode_with_strings(
    content: &ModuleContent,
    mode: BuildMode,
    strings: impl salp_json::StringWriter,
) -> Vec<u8> {
    match content {
        ModuleContent::Source {
            passthrough: false, ..
        } => encode_with_strings(&content.opened(), mode, strings),
        // Unwritten documents encode from the arena: literals verbatim.
        ModuleContent::Document {
            document,
            passthrough: false,
            ..
        } => match document.root() {
            Some(root) => {
                let release = mode == BuildMode::Production;
                let mut out = String::new();
                root.write_with_strings(
                    &mut out,
                    salp_json::JsonWriteOptions {
                        pretty: !release,
                        omit_root_schema: release,
                    },
                    strings,
                );
                if !release {
                    out.push('\n');
                }
                out.into_bytes()
            }
            None => b"null".to_vec(),
        },
        // Edited JSON: untouched subtrees encode from their arenas.
        ModuleContent::Edited(value) => {
            let release = mode == BuildMode::Production;
            let mut out = String::new();
            value.write_with_strings(
                &mut out,
                salp_json::JsonWriteOptions {
                    pretty: !release,
                    omit_root_schema: release,
                },
                strings,
            );
            if !release {
                out.push('\n');
            }
            out.into_bytes()
        }
        ModuleContent::Lang(s) => {
            let text = s.to_text();
            if mode == BuildMode::Production {
                encode_lang_release(&text)
            } else {
                text.as_bytes().to_vec()
            }
        }
        other => other.raw_bytes().into_owned(),
    }
}

fn encode_lang_release(source: &str) -> Vec<u8> {
    let mut out = String::with_capacity(source.len());
    let mut end = 0;
    for line in source.lines() {
        if line.starts_with('#') {
            continue;
        }
        let blank = line.trim_start().is_empty();
        if blank && out.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
        // Whitespace after '=' belongs to the translation, even on the last line.
        if !blank {
            end = out.len();
        }
    }
    out.truncate(end);
    out.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn encoded_javascript_shares_its_generated_bytes() {
        let code = ModuleContent::javascript("export default 1");
        let output = encode_content_shared(&code, BuildMode::Production);
        assert!(matches!(&output, SharedSource::Binary(_)));
        assert_eq!(output.bytes(), b"export default 1");
        assert!(std::ptr::eq(code.raw_bytes().as_ref(), output.bytes()));
    }

    #[test]
    fn production_strips_only_boundary_blank_lines() {
        assert_eq!(
            encode_lang_release("\t\ndemo.a=A  \n \ndemo.b=B  \n \n"),
            b"demo.a=A  \n \ndemo.b=B  "
        );
        assert!(encode_lang_release("  \n## comment\n\t\n").is_empty());
    }

    #[test]
    fn production_preserves_the_final_translation_spaces() {
        let path = camino::Utf8Path::new("RP/texts/en_US.lang");
        for (input, expected) in [
            ("demo.prefix=Hello  \n", "demo.prefix=Hello  "),
            (
                "## comment\r\ndemo.a=A\r\n\r\ndemo.b=  \r\n# end\r\n\r\n",
                "demo.a=A\n\ndemo.b=  ",
            ),
        ] {
            let loaded = crate::load_lang(path, input.as_bytes()).unwrap();
            let bytes = encode_content_shared(&loaded.content, BuildMode::Production);
            assert_eq!(bytes.bytes(), expected.as_bytes());
        }
    }

    #[test]
    fn release_lang_encode_strips_hash_comments_in_one_pass() {
        let content = ModuleContent::lang("## comment\ndemo.a=A\n# another\ndemo.b=B\n");
        let encoded = encode_content(&content, BuildMode::Production);
        assert_eq!(encoded, b"demo.a=A\ndemo.b=B");
    }

    /// JSON content a `serde_json` producer made encodes as `stringify_json`
    /// writes the value (what generators and `JSON.stringify` produce).
    #[test]
    fn produced_values_encode_as_stringify_writes_them() {
        let values = [
            json!({ "$schema": "x", "a": 1 }),
            json!({ "nested": { "$schema": "kept", "list": [1, 2.5, -0.0, 1e300, true, null] } }),
            json!({ "text": "quote \" slash / tab \t unicode é 😀 control \u{0001}" }),
            json!([{ "a": [] }, {}, [[]], ""]),
            json!(12),
            json!("top"),
            json!(null),
            json!({ "z": 1, "a": 2, "m": { "y": [], "b": {} } }),
        ];
        for value in values {
            for mode in [BuildMode::Production, BuildMode::Debug] {
                assert_eq!(
                    String::from_utf8(encode_content(&ModuleContent::json(value.clone()), mode))
                        .unwrap(),
                    crate::stringify::stringify_json(&value, mode),
                    "{value} {mode:?}"
                );
            }
        }
    }
}
