//! Markdown cleanup for docs pulled from GitHub.

/// Split off YAML front matter. Returns its `title`, if any, and the remaining body.
pub fn strip_front_matter(markdown: &str) -> (Option<String>, String) {
    let text = markdown.trim_start_matches('\u{feff}');
    let Some(rest) = text.strip_prefix("---") else {
        return (first_heading(text), text.to_owned());
    };
    let Some(end) = rest.find("\n---") else {
        return (first_heading(text), text.to_owned());
    };
    let front = &rest[..end];
    // The line may have more dashes. A list behind it is part of the body.
    let body = rest[end + 4..]
        .trim_start_matches('-')
        .trim_start_matches(['\r', '\n'])
        .to_owned();
    let title = front
        .lines()
        .find_map(|line| line.trim().strip_prefix("title:"))
        .map(|value| unquote(value.trim()))
        .filter(|value| !value.is_empty())
        .or_else(|| first_heading(&body));
    (title, body)
}

/// The text of a YAML scalar, with the escapes that titles have.
fn unquote(value: &str) -> String {
    let inner = |quote| value.strip_prefix(quote)?.strip_suffix(quote);
    if let Some(inner) = inner('\'') {
        return inner.replace("''", "'");
    }
    let Some(inner) = inner('"') else {
        return value.to_owned();
    };
    let mut out = String::with_capacity(inner.len());
    let mut rest = inner;
    while let Some((before, after)) = rest.split_once('\\') {
        out.push_str(before);
        // The character behind it stays, also if it is a backslash.
        let end = usize::from(after.starts_with(['"', '\\']));
        out.push_str(if end == 0 { "\\" } else { &after[..end] });
        rest = &after[end..];
    }
    out + rest
}

fn first_heading(markdown: &str) -> Option<String> {
    markdown
        .lines()
        .find_map(|line| line.strip_prefix("# "))
        .map(|heading| heading.trim().to_owned())
}

/// Clip to `max` characters on a line boundary. Returns whether anything was cut.
pub fn clip(text: &str, max: usize) -> (String, bool) {
    let Some((end, _)) = text.char_indices().nth(max) else {
        return (text.to_owned(), false);
    };
    let cut = &text[..end];
    let end = cut
        .rfind('\n')
        .filter(|&line| cut[..line].chars().count() > max / 2)
        .unwrap_or(end);
    (format!("{}\n…[truncated]", &cut[..end]), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_titles_from_front_matter_or_headings() {
        let (title, body) =
            strip_front_matter("---\ntitle: 'Intro to Entities'\nauthor: x\n---\n\nBody");
        assert_eq!(title.as_deref(), Some("Intro to Entities"));
        assert_eq!(body, "Body");
        let (title, _) = strip_front_matter("# Rideable\n\ntext");
        assert_eq!(title.as_deref(), Some("Rideable"));
    }

    #[test]
    fn clips_on_line_boundaries() {
        let (text, cut) = clip("line one\nline two\nline three", 15);
        assert!(cut);
        assert!(text.starts_with("line one\n…"));
        assert_eq!(clip("short", 10), ("short".to_owned(), false));
    }

    #[test]
    fn keeps_what_belongs_to_the_body_or_title() {
        for (markdown, title, body) in [
            ("---\ntitle: a\n-----\n- item", "a", "- item"),
            ("---\ntitle: a\n---\r\n\r\n---\nb", "a", "---\nb"),
            ("---\ntitle: 'It''s'\n---\n", "It's", ""),
            (
                r#"---
title: "a \"b\" \\ \n"
---
"#,
                r#"a "b" \ \n"#,
                "",
            ),
            (
                "---\ntitle: The 'best' \"one\"\n---\n",
                "The 'best' \"one\"",
                "",
            ),
        ] {
            let read = strip_front_matter(markdown);
            assert_eq!(
                read,
                (Some(title.to_owned()), body.to_owned()),
                "{markdown}"
            );
        }
    }

    #[test]
    fn clips_by_characters() {
        // The line break is behind 4 of 10 characters, but 12 bytes.
        let text = "日本日本\n日本日本日本日本";
        assert_eq!(clip(text, 10).0, "日本日本\n日本日本日\n…[truncated]");
        assert_eq!(clip(text, 13), (text.to_owned(), false));
    }
}
