/// Cache key an index sets on files a build may add names to, per
/// [`is_transformed`].
pub const TRANSFORMED_KEY: &str = "$transformed";

// A completion checks the entire buffer, usually with no '$' anywhere.
// Search for that byte first, and inspect only candidates after a quote.
fn dollar_names(source: &str) -> impl Iterator<Item = &str> {
    memchr::memchr_iter(b'$', source.as_bytes())
        .filter(|&i| i > 0 && source.as_bytes()[i - 1] == b'"')
        .map(|i| &source[i..])
}

/// Whether a build may add members to the JSON in `source`: it has transformer
/// statements (`@extend`), or a member a plugin replaces (`$component:…`).
pub fn is_transformed(source: &str) -> bool {
    dollar_names(source).any(|name| !name.starts_with("$schema\""))
        || salp_json::parse_top_level_comment(source)
            .map_or(true, |statements| !statements.is_empty())
}

/// Detect directives in a revision without joining the document. Only
/// a quote immediately before a dollar and the schema exception can
/// straddle a boundary. Both are ASCII, so an invalid end offset cannot
/// be the end of the exception.
pub fn is_transformed_revision(source: &salp_revision::Revision) -> bool {
    if let Some(text) = source.contiguous() {
        return is_transformed(text);
    }
    let mut offset = 0;
    let mut quoted = false;
    let mut found = false;
    source.for_each_chunk(|chunk| {
        if found {
            return;
        }
        let bytes = chunk.as_bytes();
        for i in memchr::memchr_iter(b'$', bytes) {
            if !(if i == 0 { quoted } else { bytes[i - 1] == b'"' }) {
                continue;
            }
            let schema = "$schema\"";
            let at = offset + i;
            if !chunk[i..].starts_with(schema)
                && (bytes.len() - i >= schema.len()
                    || source.read(at..at + schema.len(), |s| s == schema) != Some(true))
            {
                found = true;
                return;
            }
        }
        quoted = bytes.last() == Some(&b'"');
        offset += bytes.len();
    });
    found
        || salp_json::parse_revision_comment(source)
            .map_or(true, |statements| !statements.is_empty())
}

/// [`is_transformed`] for JSON UI, where `$name` members are variables: only
/// statements and members a plugin can replace (`$component:…`) count.
pub fn is_transformed_ui(source: &str) -> bool {
    dollar_names(source).any(|name| {
        let name = name.split('"').next().unwrap_or_default();
        name.contains(':') || name == "$component_definition"
    }) || salp_json::parse_top_level_comment(source)
        .map_or(true, |statements| !statements.is_empty())
}

#[test]
fn split_directives_match_contiguous_detection() {
    for input in [
        " // salp-ignore-file a/b\r\n/* @import(./雪) */ {}",
        "/* salp-ignore-file a/b */\r\n/* @omit */ {}",
        "/* @import(",
        r#"{"$schema":"é","雪":"😀$name"}"#,
        r#"{"$schema":"é","$name":"😀"}"#,
        r#"{"$schem雪":"é"}"#,
    ] {
        let text = format!("{input}{}", " ".repeat(8192));
        let original = salp_revision::Revision::from(text.as_str());
        for (at, ch) in input.char_indices() {
            let split = original
                .replace(at..at + ch.len_utf8(), &ch.to_string())
                .unwrap();
            assert_eq!(
                is_transformed_revision(&split),
                is_transformed(&text),
                "{input} at {at}"
            );
            assert!(split.contiguous().is_none());
        }
    }
}

#[test]
fn dollar_candidates_preserve_schema_and_ui_rules() {
    for (text, transformed, ui) in [
        (r#"{"$schema":"é","$schema":"雪"}"#, false, false),
        (r#"{"雪":"a$b"}"#, false, false),
        (r#"{"$schemaExtra":true}"#, true, false),
        (r#"{"$label":"text"}"#, true, false),
        (r#"{"$schema":"a","$component:demo":{}}"#, true, true),
        (r#"{"$component_definition":{}}"#, true, true),
    ] {
        assert_eq!(is_transformed(text), transformed, "{text}");
        assert_eq!(is_transformed_ui(text), ui, "{text}");
    }
}
