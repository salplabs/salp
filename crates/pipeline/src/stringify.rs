use std::io::{self, Write};

use salp_project_config::BuildMode;
use serde::ser::{Serialize, SerializeMap, Serializer};
use serde_json::ser::{Formatter, Serializer as JsonSerializer};
use serde_json::Value;

/// Stringify JSON for emit: compact in release, pretty (tabs) in development.
///
/// Release mode strips a top-level `$schema` key for Minecraft pack outputs
/// without cloning the value tree.
pub fn stringify_json(value: &Value, mode: BuildMode) -> String {
    match mode {
        BuildMode::Production => match to_vec_omit_schema(value) {
            Ok(bytes) => String::from_utf8(bytes).unwrap_or_else(|_| "null".into()),
            Err(_) => "null".into(),
        },
        BuildMode::Debug => stringify_json_raw(value, mode),
    }
}

/// TypeScript-compatible `JSON.stringify` formatting without `$schema` stripping.
///
/// Used by generator scripts so Collection encoding and direct-default writes
/// match `packages/std/format.ts` on main.
pub fn stringify_json_raw(value: &Value, mode: BuildMode) -> String {
    match mode {
        BuildMode::Production => serde_json::to_string(value).unwrap_or_else(|_| "null".into()),
        BuildMode::Debug => match to_vec_pretty_tabs(value) {
            Ok(bytes) => {
                let mut out = String::from_utf8(bytes).unwrap_or_else(|_| "null".into());
                if !out.ends_with('\n') {
                    out.push('\n');
                }
                out
            }
            Err(_) => "null\n".into(),
        },
    }
}

/// [`stringify_json_raw`] for JSON text as `JSON.stringify` writes it: kept
/// as is in release, written from a document in development.
pub fn stringify_json_text_raw(text: String, mode: BuildMode) -> String {
    match mode {
        BuildMode::Production => text,
        BuildMode::Debug => {
            let document = salp_json::JsonDocument::parse(text.as_str());
            let Some(root) = document.root().filter(|_| document.is_strict()) else {
                return text;
            };
            let mut out = root.to_json_string(salp_json::JsonWriteOptions {
                pretty: true,
                omit_root_schema: false,
            });
            out.push('\n');
            out
        }
    }
}

fn to_vec_omit_schema(value: &Value) -> Result<Vec<u8>, serde_json::Error> {
    let mut bytes = Vec::new();
    let mut ser = JsonSerializer::new(&mut bytes);
    OmitTopLevelSchema(value).serialize(&mut ser)?;
    Ok(bytes)
}

fn to_vec_pretty_tabs(value: &Value) -> Result<Vec<u8>, serde_json::Error> {
    let mut bytes = Vec::new();
    let mut ser = JsonSerializer::with_formatter(&mut bytes, TabPrettyFormatter::new());
    value.serialize(&mut ser)?;
    Ok(bytes)
}

/// Serializes a JSON value while omitting only a top-level `$schema` object key.
struct OmitTopLevelSchema<'a>(&'a Value);

impl Serialize for OmitTopLevelSchema<'_> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self.0 {
            Value::Object(map) => {
                let len = map
                    .len()
                    .saturating_sub(usize::from(map.contains_key("$schema")));
                let mut state = serializer.serialize_map(Some(len))?;
                for (key, value) in map {
                    if key == "$schema" {
                        continue;
                    }
                    state.serialize_entry(key, value)?;
                }
                state.end()
            }
            other => other.serialize(serializer),
        }
    }
}

/// Pretty formatter that emits one tab per indentation level.
struct TabPrettyFormatter {
    current_indent: usize,
    has_value: bool,
}

impl TabPrettyFormatter {
    fn new() -> Self {
        Self {
            current_indent: 0,
            has_value: false,
        }
    }

    fn indent<W>(&self, writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        for _ in 0..self.current_indent {
            writer.write_all(b"\t")?;
        }
        Ok(())
    }
}

impl Formatter for TabPrettyFormatter {
    #[inline]
    fn begin_array<W>(&mut self, writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        self.current_indent += 1;
        self.has_value = false;
        writer.write_all(b"[")
    }

    #[inline]
    fn end_array<W>(&mut self, writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        self.current_indent = self.current_indent.saturating_sub(1);
        if self.has_value {
            writer.write_all(b"\n")?;
            self.indent(writer)?;
        }
        writer.write_all(b"]")
    }

    #[inline]
    fn begin_array_value<W>(&mut self, writer: &mut W, first: bool) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        if !first {
            writer.write_all(b",")?;
        }
        writer.write_all(b"\n")?;
        self.indent(writer)
    }

    /// Set after each value, not before it: an empty container inside
    /// resets the flag, and its parent still has a value to close after.
    #[inline]
    fn end_array_value<W>(&mut self, _writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        self.has_value = true;
        Ok(())
    }

    #[inline]
    fn begin_object<W>(&mut self, writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        self.current_indent += 1;
        self.has_value = false;
        writer.write_all(b"{")
    }

    #[inline]
    fn end_object<W>(&mut self, writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        self.current_indent = self.current_indent.saturating_sub(1);
        if self.has_value {
            writer.write_all(b"\n")?;
            self.indent(writer)?;
        }
        writer.write_all(b"}")
    }

    #[inline]
    fn begin_object_key<W>(&mut self, writer: &mut W, first: bool) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        if !first {
            writer.write_all(b",")?;
        }
        writer.write_all(b"\n")?;
        self.indent(writer)
    }

    #[inline]
    fn begin_object_value<W>(&mut self, writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        writer.write_all(b": ")
    }

    #[inline]
    fn end_object_value<W>(&mut self, _writer: &mut W) -> io::Result<()>
    where
        W: ?Sized + Write,
    {
        self.has_value = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// As `JSON.stringify(value, null, "\t")` writes it.
    #[test]
    fn development_closes_containers_after_empty_last_members() {
        let v = json!({ "a": { "b": [] }, "c": [{}, []] });
        assert_eq!(
            stringify_json(&v, BuildMode::Debug),
            "{\n\t\"a\": {\n\t\t\"b\": []\n\t},\n\t\"c\": [\n\t\t{},\n\t\t[]\n\t]\n}\n"
        );
    }

    #[test]
    fn release_strips_schema_and_compacts() {
        let v = json!({ "$schema": "x", "a": 1 });
        let s = stringify_json(&v, BuildMode::Production);
        assert_eq!(s, r#"{"a":1}"#);
    }

    #[test]
    fn release_preserves_nested_schema() {
        let v = json!({
            "$schema": "top",
            "nested": { "$schema": "inner", "a": 1 }
        });
        let s = stringify_json(&v, BuildMode::Production);
        assert_eq!(s, r#"{"nested":{"$schema":"inner","a":1}}"#);
    }

    #[test]
    fn release_preserves_key_order_without_schema() {
        let v = json!({ "z": 1, "$schema": "x", "a": 2 });
        let s = stringify_json(&v, BuildMode::Production);
        assert_eq!(s, r#"{"z":1,"a":2}"#);
    }

    #[test]
    fn release_empty_object_and_non_object() {
        assert_eq!(stringify_json(&json!({}), BuildMode::Production), "{}");
        assert_eq!(stringify_json(&json!([]), BuildMode::Production), "[]");
        assert_eq!(stringify_json(&json!(1), BuildMode::Production), "1");
    }

    #[test]
    fn development_preserves_schema_and_uses_tabs_with_trailing_newline() {
        let s = stringify_json(
            &json!({ "$schema": "x", "nested": { "a": 1 } }),
            BuildMode::Debug,
        );
        assert!(s.contains("\t\"a\": 1"));
        assert!(s.contains("$schema"));
        assert!(s.ends_with('\n'));
    }

    #[test]
    fn development_formats_arrays_with_tabs() {
        let s = stringify_json(&json!({"values": [1, 2]}), BuildMode::Debug);
        assert!(s.contains("\t\"values\": ["));
        assert!(s.contains("\t\t1"));
        assert!(s.ends_with('\n'));
    }
}
