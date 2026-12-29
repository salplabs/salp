use oxc::allocator::Allocator;
use oxc_formatter::{JsFormatOptions, Source};
use oxc_formatter_core::IndentStyle;

/// Format one script without loading a TypeScript project or resolving imports.
pub fn format_script(
    path: &str,
    text: &str,
    tab_size: usize,
    insert_spaces: bool,
) -> Result<String, String> {
    let arena = Allocator::default();
    let source = Source::from_str(text, crate::sources::script_type(path), &arena);
    let options = JsFormatOptions {
        indent_style: if insert_spaces {
            IndentStyle::Space
        } else {
            IndentStyle::Tab
        },
        indent_width: u8::try_from(tab_size.max(1))
            .ok()
            .and_then(|width| width.try_into().ok())
            .unwrap_or_default(),
        ..Default::default()
    };
    let formatted = oxc_formatter::format(source, options);
    let document = formatted.result.map_err(|error| {
        let Some(label) = error.labels.first() else {
            return error.to_string();
        };
        let prefix = formatted.source_text.bytes().take(label.offset() as usize);
        let line = prefix.filter(|b| *b == b'\n').count() + 1;
        format!("line {line}: {error}")
    })?;
    document
        .print()
        .map(|printed| printed.into_code())
        .map_err(|error| error.to_string())
}
