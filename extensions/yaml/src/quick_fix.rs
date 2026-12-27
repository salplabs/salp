use std::{collections::HashSet, ops::Range};

use salp_extension::{QuickFix, QuickFixKind, QuickFixRequest, Scalar};

use crate::{parse, INDENT_WIDTH};

pub(crate) fn fix(source: &str, request: QuickFixRequest<'_>) -> Option<QuickFix> {
    match request.kind {
        QuickFixKind::Syntax if request.message == parse::TAB_INDENT_ERROR => {
            fix_tab_indent(source, request.range)
        }
        QuickFixKind::ExpectedString => quote_plain_scalar(source, request.range),
        _ => None,
    }
}

fn fix_tab_indent(source: &str, range: Range<usize>) -> Option<QuickFix> {
    if source.get(range.clone())? != "\t" {
        return None;
    }
    let start = line_start(source, range.start);
    let end = source[range.end..]
        .find('\n')
        .map_or(source.len(), |at| range.end + at);
    let line = &source[start..end];
    let (whitespace, body) = split_indent(line);
    let default_indent = indent_columns(whitespace);
    if !is_structure(body) {
        return None;
    }

    let previous = source[..start].lines().rev().find_map(nonempty_line);
    let next = source[end..].lines().find_map(nonempty_line);
    let aligned = [previous, next]
        .into_iter()
        .flatten()
        .any(|(width, text)| width == default_indent && is_structure(text))
        || previous.is_some_and(|(width, text)| {
            width + INDENT_WIDTH == default_indent && (text.ends_with(':') || text == "-")
        });
    let parsed = parse::parse(source);
    let original_issues: HashSet<_> = parsed
        .issues
        .iter()
        .map(|issue| (issue.range.start, issue.message.as_str()))
        .collect();
    let tab_lines: HashSet<_> = parsed
        .issues
        .iter()
        .filter(|issue| issue.message == parse::TAB_INDENT_ERROR)
        .map(|issue| line_start(source, issue.range.start))
        .collect();
    let range = start..start + whitespace.len();
    let mut candidates = Vec::new();
    if aligned {
        candidates.push(default_indent);
    }
    // A space-indented sibling can establish a different indentation width
    // from our default tab stop. Only consider depths observed next to the edit.
    for (width, text) in [previous, next].into_iter().flatten() {
        if width > 0 && is_structure(text) && !candidates.contains(&width) {
            candidates.push(width);
        }
    }
    let mut repairs = candidates.into_iter().filter_map(|indent| {
        let text = " ".repeat(indent);
        let mut corrected = source.to_owned();
        corrected.replace_range(range.clone(), &text);
        let repaired = parse::parse(&corrected);
        let new_end = end - whitespace.len() + indent;
        let line = start..=new_end;
        let structurally_repaired = structural_line(&repaired.root, &line)
            && repaired.issues.iter().all(|issue| {
                if line.contains(&issue.range.start) {
                    return false;
                }
                let old_start = if issue.range.start > new_end {
                    issue.range.start - indent + whitespace.len()
                } else {
                    issue.range.start
                };
                // Allow diagnostics already present in the source. Recovery
                // can also move a structural error onto a still-tabbed line.
                let old_line = line_start(source, old_start);
                original_issues.contains(&(old_start, issue.message.as_str()))
                    || (tab_lines.contains(&old_line)
                        && source[old_line..old_start]
                            .bytes()
                            .all(|ch| ch == b' ' || ch == b'\t'))
            });
        structurally_repaired.then_some(text)
    });
    let text = repairs.next()?;
    // Competing structural interpretations need an author's decision.
    repairs.next().is_none().then_some(QuickFix {
        title: "Replace indentation tabs with spaces".into(),
        range,
        text,
    })
}

fn line_start(source: &str, offset: usize) -> usize {
    source[..offset].rfind('\n').map_or(0, |at| at + 1)
}

fn nonempty_line(line: &str) -> Option<(usize, &str)> {
    let text = parse::strip_comment(line).trim_end();
    let (indent, body) = split_indent(text);
    (!body.is_empty()).then(|| (indent_columns(indent), body))
}

fn split_indent(line: &str) -> (&str, &str) {
    let body = line.trim_start_matches([' ', '\t']);
    (&line[..line.len() - body.len()], body)
}

fn indent_columns(whitespace: &str) -> usize {
    whitespace.bytes().fold(0, |column, byte| {
        if byte == b'\t' {
            column + INDENT_WIDTH - column % INDENT_WIDTH
        } else {
            column + 1
        }
    })
}

fn structural_line(node: &parse::Node, line: &std::ops::RangeInclusive<usize>) -> bool {
    match node {
        parse::Node::Object(members, _) => members
            .iter()
            .any(|(key, value)| line.contains(&key.range.start) || structural_line(value, line)),
        parse::Node::Array(items, range) => {
            line.contains(&range.start)
                || items
                    .iter()
                    .any(|item| line.contains(&item.range().start) || structural_line(item, line))
        }
        _ => false,
    }
}

fn is_structure(text: &str) -> bool {
    parse::key_of(text).is_some() || text == "-" || text.starts_with("- ")
}

fn quote_plain_scalar(source: &str, range: Range<usize>) -> Option<QuickFix> {
    let raw = source.get(range.clone())?;
    if raw.is_empty()
        || raw.trim() != raw
        || raw.contains(['\n', '\r'])
        || !matches!(
            parse::scalar(raw).ok()?,
            Scalar::Bool(_) | Scalar::Number(_) | Scalar::NumberLiteral(_) | Scalar::Null
        )
    {
        return None;
    }
    let parsed = parse::parse(source);
    if parsed
        .repeated
        .iter()
        .any(|anchor| anchor.start < range.end && range.start < anchor.end)
        || !matches!(
            parsed.root.scalar_at(&range)?,
            Scalar::Null | Scalar::Bool(_) | Scalar::Number(_) | Scalar::NumberLiteral(_)
        )
    {
        return None;
    }
    Some(QuickFix {
        title: "Quote as string".into(),
        range,
        text: format!("'{raw}'"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indentation_fixes_preserve_literal_contents_and_handle_other_errors() {
        for (source, spaces) in [
            (
                "parent:\n\tfirst: TRUE\nplain: yes\nother:\n\tsecond: TRUE\n",
                "  ",
            ),
            ("parent:\n\tchild: 1\n\tother: 2\n", "  "),
            ("parent:\n    sibling: foo\n\tchild: TRUE\n", "    "),
        ] {
            let tab = source.find('\t').unwrap();
            let repair = fix_tab_indent(source, tab..tab + 1).expect(source);
            assert_eq!(repair.text, spaces, "{source}");
        }
        let source = "label: |2\n  fake: value\n \tchild: true\ntail: 15\n";
        let tab = source.find('\t').unwrap();
        assert!(fix_tab_indent(source, tab..tab + 1).is_none());
    }

    #[test]
    fn an_indented_block_can_be_repaired_one_line_at_a_time() {
        let mut source = "parent:\n\tchild: 1\n\tother: 2\n".to_owned();
        while let Some(tab) = source.find('\t') {
            let fix = fix_tab_indent(&source, tab..tab + 1).unwrap();
            source.replace_range(fix.range, &fix.text);
        }
        assert_eq!(source, "parent:\n  child: 1\n  other: 2\n");
    }

    #[test]
    fn quote_fix_preserves_core_scalar_spelling() {
        for raw in ["TRUE", "0x1F", "+12", "~"] {
            let source = format!("name: {raw}");
            let result = quote_plain_scalar(&source, 6..source.len()).unwrap();
            assert_eq!(result.text, format!("'{raw}'"));
        }
    }

    #[test]
    fn quote_fix_leaves_aliases_reused_anchors_and_unsupported_tags() {
        let source = "name: &a TRUE\ncopy: *a\ntagged: !!bool TRUE";
        for (start, length) in [
            (source.find("TRUE").unwrap(), 4),
            (source.find("*a").unwrap(), 2),
            (source.rfind("TRUE").unwrap(), 4),
        ] {
            assert!(quote_plain_scalar(source, start..start + length).is_none());
        }
    }
}
