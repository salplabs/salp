//! Check the JSON passed through to the editor without compiling an editor lexer.
use serde_json::Value;

type Result<T> = std::result::Result<T, &'static str>;

fn fields(value: &Value, allowed: &[&str]) -> Result<()> {
    let object = value.as_object().ok_or("expected an object")?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("unknown field");
    }
    Ok(())
}

pub(super) fn validate(spec: &Value) -> Result<()> {
    fields(
        spec,
        &[
            "comments",
            "strings",
            "brackets",
            "pairs",
            "keywords",
            "constants",
            "types",
            "operators",
            "numbers",
            "caseInsensitive",
            "propertyStrings",
        ],
    )?;
    let mut states = 1;
    if let Some(c) = spec.get("comments") {
        fields(c, &["line", "block"])?;
        if let Some(line) = c.get("line") {
            states += match line.as_str() {
                Some("//" | "--") => 2,
                Some("#" | ";") => 1,
                _ => return Err("invalid line comment"),
            };
        }
        if let Some(block) = c.get("block") {
            if block != &serde_json::json!(["/*", "*/"]) {
                return Err("invalid block comment");
            }
            states += if c["line"] == "//" { 2 } else { 3 };
        }
    }
    let mut quotes = String::new();
    if let Some(strings) = spec.get("strings") {
        let strings = strings
            .as_array()
            .filter(|s| s.len() <= 3)
            .ok_or("expected at most three strings")?;
        for item in strings {
            fields(item, &["quote", "escape", "multiline"])?;
            let quote = item["quote"].as_str().ok_or("missing quote")?;
            if !matches!(quote, "'" | "\"" | "`") || quotes.contains(quote) {
                return Err("invalid or duplicate quote");
            }
            quotes.push_str(quote);
            if item.get("escape").is_some_and(|v| v != "\\")
                || item.get("multiline").is_some_and(|v| !v.is_boolean())
            {
                return Err("invalid string rule");
            }
            states += 1 + usize::from(item.get("escape").is_some());
        }
    }
    if states > 9 {
        return Err("more than nine states");
    }
    for key in ["numbers", "caseInsensitive", "propertyStrings"] {
        if spec.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err("expected a boolean");
        }
    }
    for key in ["keywords", "constants", "types"] {
        if let Some(list) = spec.get(key) {
            let list = list.as_str().ok_or("expected a word list")?;
            if list.len() > 4096
                || list.trim().is_empty()
                || list.split_whitespace().any(|word| {
                    word.len() > 64
                        || word.bytes().enumerate().any(|(i, b)| {
                            !b.is_ascii_alphabetic()
                                && !matches!(b, b'_' | b'$')
                                && !(i > 0 && b.is_ascii_digit())
                        })
                })
            {
                return Err("invalid word list");
            }
        }
    }
    for key in ["pairs", "brackets"] {
        if let Some(value) = spec.get(key) {
            let pairs = value.as_str().ok_or("expected pairs")?;
            if pairs.len() > 12 || !pairs.is_ascii() || pairs.len() % 2 != 0 {
                return Err("invalid pairs");
            }
            for at in (0..pairs.len()).step_by(2) {
                let pair = &pairs[at..at + 2];
                if pairs[..at].contains(pair)
                    || !(matches!(pair, "()" | "{}" | "[]")
                        || key == "pairs" && matches!(pair, "''" | "\"\"" | "``"))
                {
                    return Err("invalid or duplicate pair");
                }
            }
        }
    }
    if let Some(ops) = spec.get("operators") {
        let ops = ops.as_str().ok_or("expected operators")?;
        if ops.len() > 64
            || ops
                .bytes()
                .any(|c| !c.is_ascii_punctuation() || matches!(c, b'_' | b'$'))
        {
            return Err("invalid operators");
        }
    }
    Ok(())
}

#[test]
fn editor_only_language_needs_no_guest_and_cannot_supply_a_loader() {
    use super::ExtensionManifest;
    let mut manifest = serde_json::json!({"id":"shader","name":"Shader","version":"1","contributes":{"languages":[{"id":"shader","extensions":[".glsl"],"lexer":{"keywords":"uniform"}}]}});
    let parse = |value: &Value| ExtensionManifest::parse(&value.to_string(), "shader");
    assert!(parse(&manifest).is_ok());
    manifest["contributes"]["loaders"] = serde_json::json!([{"name":"shader","language":"shader"}]);
    assert!(parse(&manifest).is_err());
    manifest["contributes"]["loaders"] = serde_json::json!([]);
    manifest["contributes"]["languages"][0]["lexer"]["triggers"] = serde_json::json!({});
    assert!(parse(&manifest).unwrap_err().contains("lexer"));
}
