//! HTML to readable text for sources without Markdown (bedrock.dev).

use std::borrow::Cow;

/// Elements whose text is not part of a page, with everything in them.
const HIDDEN: [&str; 5] = ["nav", "header", "footer", "svg", "noscript"];

/// Title and readable text of a page: the `<main>` element when present, with
/// headings, list items and code blocks kept recognisable.
pub fn html_to_text(html: &str) -> (Option<String>, String) {
    let title = element(html, "title")
        .and_then(|inner| inner.split_once('>'))
        .map(|(_, text)| decode(text.trim()).into_owned())
        .filter(|title| !title.is_empty());
    let body = element(html, "main")
        .or_else(|| element(html, "body"))
        .unwrap_or(html);
    (title, render(body))
}

/// The first element `name` from its opening tag up to its closing one.
fn element<'a>(html: &'a str, name: &str) -> Option<&'a str> {
    let rest = &html[find_tag(html, "<", name)?..];
    Some(&rest[..find_tag(rest, "</", name)?])
}

/// Where the first tag starts that is `open` (`<` or `</`) and `name`, in any case.
fn find_tag(html: &str, open: &str, name: &str) -> Option<usize> {
    html.match_indices(open).map(|(at, _)| at).find(|at| {
        let tag = &html.as_bytes()[at + open.len()..];
        tag.get(..name.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(name.as_bytes()))
            && tag.get(name.len()).is_some_and(|&end| ends_name(end))
    })
}

fn ends_name(byte: u8) -> bool {
    matches!(byte, b'>' | b'/') || byte.is_ascii_whitespace()
}

/// A `<` that starts no tag or comment is text.
fn starts_markup(html: &str, at: usize) -> bool {
    matches!(
        html.as_bytes().get(at + 1),
        Some(b'/' | b'!' | b'?' | b'a'..=b'z' | b'A'..=b'Z')
    )
}

fn render(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let mut rest = html;
    // The hidden elements that are open, by their index, and how many of each.
    let mut hidden: Vec<usize> = Vec::new();
    let mut open = [0usize; HIDDEN.len()];
    let mut in_pre = false;
    let mut gap = false;
    loop {
        let start = rest
            .match_indices('<')
            .map(|(at, _)| at)
            .find(|&at| starts_markup(rest, at))
            .unwrap_or(rest.len());
        if hidden.is_empty() {
            push_text(&mut out, &rest[..start], in_pre, &mut gap);
        }
        rest = &rest[start..];
        if rest.starts_with("<!--") {
            // `<!-->` is a whole comment.
            rest = rest[2..].find("-->").map_or("", |end| &rest[2 + end + 3..]);
            continue;
        }
        let Some((tag, after)) = rest.split_once('>') else {
            break;
        };
        rest = after;
        let closing = tag.starts_with("</");
        let name = tag[1..].trim_start_matches('/');
        let end = name.bytes().position(ends_name).unwrap_or(name.len());
        let mut buffer = [0; 8];
        let name = lower_name(&name[..end], &mut buffer);
        if matches!(name, "script" | "style") && !closing {
            rest = find_tag(rest, "</", name)
                .and_then(|at| rest[at..].split_once('>'))
                .map_or("", |(_, after)| after);
        } else if let Some(element) = HIDDEN.iter().position(|hidden| *hidden == name) {
            if !closing {
                if name != "svg" || !tag.ends_with('/') {
                    open[element] += 1;
                    hidden.push(element);
                }
            } else if open[element] > 0 {
                // Closes the ones in it as well.
                while let Some(inner) = hidden.pop() {
                    open[inner] -= 1;
                    if inner == element {
                        break;
                    }
                }
            }
        } else if hidden.is_empty() {
            let length = out.len();
            push_tag(&mut out, name, closing);
            gap &= out.len() == length;
            if name == "pre" {
                in_pre = !closing;
            }
        }
    }
    tidy(&out)
}

/// `name` in lower case, or nothing if it is longer than all names that matter.
fn lower_name<'b>(name: &str, buffer: &'b mut [u8; 8]) -> &'b str {
    let Some(lower) = buffer.get_mut(..name.len()) else {
        return "";
    };
    lower.copy_from_slice(name.as_bytes());
    lower.make_ascii_lowercase();
    std::str::from_utf8(lower).unwrap_or("")
}

fn push_tag(out: &mut String, name: &str, closing: bool) {
    match name {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" if !closing => {
            out.push_str("\n\n");
            out.extend(std::iter::repeat_n(
                '#',
                usize::from(name.as_bytes()[1] - b'0'),
            ));
            out.push(' ');
        }
        "pre" => out.push_str(if closing { "\n```\n\n" } else { "\n\n```\n" }),
        "li" if !closing => out.push_str("\n- "),
        "p" | "div" | "section" | "article" | "table" | "ul" | "ol" | "h1" | "h2" | "h3" | "h4"
        | "h5" | "h6" => out.push_str("\n\n"),
        "br" | "tr" => out.push('\n'),
        "td" | "th" if !closing => out.push_str(" | "),
        _ => {}
    }
}

/// `gap` is whether there was white space since the last text, which becomes
/// one space before the next one: `<b>two</b> <i>words</i>`.
fn push_text(out: &mut String, text: &str, in_pre: bool, gap: &mut bool) {
    let text = decode(text);
    if in_pre {
        out.push_str(&text);
        return;
    }
    let mut words = text.split_whitespace();
    let Some(first) = words.next() else {
        *gap |= !text.is_empty();
        return;
    };
    if (*gap || text.starts_with(char::is_whitespace)) && !out.ends_with([' ', '\n']) {
        out.push(' ');
    }
    *gap = false;
    out.push_str(first);
    for word in words {
        out.push(' ');
        out.push_str(word);
    }
    if text.ends_with(char::is_whitespace) {
        out.push(' ');
    }
}

fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank = 0;
    for line in text.lines().map(str::trim_end) {
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(line);
        out.push('\n');
    }
    out.trim().to_owned()
}

fn decode(text: &str) -> Cow<'_, str> {
    let Some(first) = text.find('&') else {
        return text.into();
    };
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut next = Some(first);
    while let Some(start) = next {
        out.push_str(&rest[..start]);
        rest = &rest[start + 1..];
        let end = rest
            .bytes()
            .take(LONGEST_ENTITY + 1)
            .position(|byte| byte == b';');
        match end.and_then(|end| Some((entity(&rest[..end])?, end))) {
            Some((character, end)) => {
                out.push(character);
                rest = &rest[end + 1..];
            }
            None => out.push('&'),
        }
        next = rest.find('&');
    }
    out.push_str(rest);
    out.into()
}

const LONGEST_ENTITY: usize = 9;

fn entity(name: &str) -> Option<char> {
    let number = |digits: &str, radix| {
        // `from_str_radix` takes a sign.
        if digits.starts_with('+') {
            return None;
        }
        char::from_u32(u32::from_str_radix(digits, radix).ok()?)
    };
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some(' '),
        _ => {
            let digits = name.strip_prefix('#')?;
            match digits.strip_prefix(['x', 'X']) {
                Some(digits) => number(digits, 16),
                None => number(digits, 10),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_structure_and_drops_chrome() {
        let html = r#"<html><head><title>Entities &amp; More</title><script>x()</script></head>
            <body><nav>menu</nav><main><h2>Rideable</h2><p>Seats  for <b>riders</b>.</p>
            <ul><li>one</li><li>two</li></ul><pre>{
  "a": 1
}</pre></main><footer>f</footer></body></html>"#;
        let (title, text) = html_to_text(html);
        assert_eq!(title.as_deref(), Some("Entities & More"));
        assert!(text.starts_with("## Rideable"));
        assert!(text.contains("Seats for riders."));
        assert!(text.contains("- one\n- two"));
        assert!(text.contains("```\n{\n  \"a\": 1\n}\n```"));
        assert!(!text.contains("menu") && !text.contains("x()"));
    }

    #[test]
    fn decodes_entities() {
        assert_eq!(
            decode("a &lt;b&gt; &#65;&#x42; &unknown; & c"),
            "a <b> AB &unknown; & c"
        );
    }

    #[test]
    fn numbers_of_entities_have_no_sign() {
        assert_eq!(
            decode("&#X41;&#39; &#+65;&#x+41; &&&amp;"),
            "A' &#+65;&#x+41; &&&"
        );
    }

    #[test]
    fn reads_markup_as_browsers_do() {
        for (html, text) in [
            ("<b>two</b> <i>words</i>", "two words"),
            ("a <!-- b > c --> d<!--> e", "a d e"),
            ("1 < 2, 4 > 3", "1 < 2, 4 > 3"),
            ("a <b", "a"),
            ("<nav-bar>kept</nav-bar> <NAV>x</NAV >b", "kept b"),
            ("a<nav>1<nav>2</nav>3</nav>b", "ab"),
            ("a<nav><svg></nav>b", "ab"),
            ("a<svg/>b</svg>c", "abc"),
            ("a<style>/* <script> */</style>b", "ab"),
            ("a<script>if (1 < 2) '</b>'</script >b", "ab"),
            ("a<script>b", "a"),
            ("<main-menu>x</main-menu><main>y</main>z", "y"),
        ] {
            assert_eq!(html_to_text(html).1, text, "{html}");
        }
    }
}
