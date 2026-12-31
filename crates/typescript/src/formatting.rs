use miette::{LabeledSpan, NamedSource};
use oxc::{
    allocator::Allocator,
    ast::{ast::Statement, AstKind},
    ast_visit::{walk, Visit},
    span::{GetSpan, Span},
};
use oxc_formatter::{JsFormatOptions, Source};
use oxc_formatter_core::{IndentStyle, IndentWidth};

#[derive(Debug, thiserror::Error, miette::Diagnostic)]
#[error("{message}")]
#[diagnostic(code(salp::script::format))]
pub struct ScriptFormatError {
    message: String,
    #[source_code]
    src: NamedSource<String>,
    #[label(collection)]
    labels: Vec<LabeledSpan>,
    #[help]
    help: Option<String>,
}

/// Format one script without loading a TypeScript project or resolving imports.
pub fn format_script(
    path: &str,
    text: &str,
    tab_size: usize,
    insert_spaces: bool,
) -> Result<String, Box<ScriptFormatError>> {
    let arena = Allocator::default();
    let source = Source::from_str(text, crate::sources::script_type(path), &arena);
    let options = JsFormatOptions {
        indent_style: if insert_spaces {
            IndentStyle::Space
        } else {
            IndentStyle::Tab
        },
        indent_width: IndentWidth::try_from(tab_size.clamp(1, usize::from(IndentWidth::MAX)) as u8)
            .expect("width is in range"),
        ..Default::default()
    };
    let formatted = oxc_formatter::format(source, options);
    let failure = |message, labels, help| {
        Box::new(ScriptFormatError {
            message,
            src: NamedSource::new(path, text.to_owned()),
            labels,
            help,
        })
    };
    let document = formatted.result.map_err(|error| {
        let message = match error.labels.first() {
            Some(label) => {
                let prefix = text.bytes().take(label.offset() as usize);
                let line = prefix.filter(|b| *b == b'\n').count() + 1;
                format!("line {line}: {error}")
            }
            None => error.to_string(),
        };
        let labels = error
            .labels
            .iter()
            .map(|label| {
                let span = (label.offset() as usize, label.len() as usize);
                let name = label.label().map(str::to_owned);
                if label.primary() {
                    LabeledSpan::new_primary_with_span(name, span)
                } else {
                    LabeledSpan::new_with_span(name, span)
                }
            })
            .collect();
        failure(message, labels, error.help.as_deref().map(str::to_owned))
    })?;
    document
        .print()
        .map(|printed| printed.into_code())
        .map_err(|error| failure(error.to_string(), Vec::new(), None))
}

/// Protect the whole node targeted by an ignore comment, including nested
/// calls. The embedded pass runs before Oxfmt can print it verbatim.
pub fn ignored_script_ranges(path: &str, text: &str) -> Vec<std::ops::Range<usize>> {
    if !text.contains("oxfmt-ignore") && !text.contains("prettier-ignore") {
        return Vec::new();
    }
    let arena = Allocator::default();
    let source = Source::from_str(text, crate::sources::script_type(path), &arena);
    let parsed = oxc_formatter::parse_for_format(source);
    let program = &parsed.program;
    let mut ignored = Ignored::default();
    for comment in &program.comments {
        if oxc_formatter_core::spec::is_suppression_marker(
            comment.content_span().source_text(program.source_text),
        ) {
            if comment.is_leading() {
                ignored.starts.push(comment.attached_to);
            } else {
                ignored.ends.push(comment.attached_to);
            }
        }
    }
    if !ignored.starts.is_empty() || !ignored.ends.is_empty() {
        ignored.visit_program(program);
    }
    ignored.ranges
}

#[derive(Default)]
struct Ignored {
    starts: Vec<u32>,
    ends: Vec<u32>,
    ranges: Vec<std::ops::Range<usize>>,
}

impl Ignored {
    // Oxc inlines the walk for every node type. Share the two boundary
    // searches across those node types, passing just the resolved span.
    #[inline(never)]
    fn record(&mut self, Span { start, end, .. }: Span) {
        if self.starts.binary_search(&start).is_ok() || self.ends.binary_search(&end).is_ok() {
            self.ranges.push(start as usize..end as usize);
        }
    }
}

impl<'a> Visit<'a> for Ignored {
    fn visit_statement(&mut self, statement: &Statement<'a>) {
        // Most statements contain no suppression boundary. Skip their entire
        // subtree, including any nested expressions and type annotations.
        let span = statement.span();
        let overlaps = |positions: &[u32]| {
            let at = positions.partition_point(|&offset| offset < span.start);
            positions.get(at).is_some_and(|&offset| offset <= span.end)
        };
        if overlaps(&self.starts) || overlaps(&self.ends) {
            walk::walk_statement(self, statement);
        }
    }

    fn enter_node(&mut self, kind: AstKind<'a>) {
        if !matches!(kind, AstKind::Program(_)) {
            self.record(kind.span());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignore_ranges_follow_nested_script_nodes_and_types() {
        let source = r#"function run() {
    a("first");
    // prettier-ignore
    if (ok) { b("skip"); }
    c("last");
}
// oxfmt-ignore
type T = { value: "kept" };
type U = { value: "changed" };"#;
        let ranges = ignored_script_ranges("main.ts", source);
        for (text, expected) in [
            ("first", false),
            ("skip", true),
            ("last", false),
            ("kept", true),
            ("changed", false),
        ] {
            let at = source.find(text).unwrap();
            assert_eq!(
                ranges.iter().any(|range| range.contains(&at)),
                expected,
                "{text}"
            );
        }
    }

    #[test]
    fn clamps_editor_indent_and_formats_declarations() {
        let text = "declare interface Demo{count:number}";
        for (requested, width) in [(0, 1), (32, 24), (usize::MAX, 24)] {
            let pretty = format_script("demo.d.ts", text, requested, true).unwrap();
            assert_eq!(
                pretty.lines().nth(1).unwrap(),
                format!("{}count: number;", " ".repeat(width))
            );
        }
    }

    /// Oxfmt can also rewrite JSDoc. `vendor/markdown` leaves out the parser
    /// for that, so the option must stay off.
    #[test]
    fn keeps_the_text_of_doc_comments() {
        let text = "/**\n * *Runs*   it.\n *  1) one\n * @param {string}  a   - the `a`\n */\nfunction run(a){}\n";
        let pretty = format_script("run.js", text, 4, true).unwrap();
        assert_eq!(pretty, text.replace("run(a){}", "run(a) {}"));
    }
}
