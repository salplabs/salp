//! Where JavaScript's `JSON.parse` and `JSON.stringify` rewrite a document.

use super::{JsonDocument, JsonKind, DUPLICATES, ESCAPED, FLOAT, INCOMPLETE};

/// Where `JSON.stringify(JSON.parse(source))` differs from a document's
/// source, whitespace aside. Any subtree free of these nodes can be copied
/// from the source as JavaScript's own output.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct JsRewrites {
    /// Ascending ids of numbers JavaScript prints differently (`1.0`, `-0`,
    /// `1e3`, digits past double precision), and of strings and keys whose
    /// escapes it writes differently (`\/`, `\u0041`) or whose closing quote
    /// is missing.
    pub literals: Vec<u32>,
    /// What JavaScript writes for each of `literals`, concatenated.
    pub texts: String,
    /// End offset in `texts` of each literal's text, in UTF-16 units as
    /// JavaScript indexes strings (and as the document buffer's offsets are).
    pub text_ends: Vec<u32>,
    /// Ascending ids of objects whose members JavaScript reorders or merges
    /// (integer-like or duplicate keys), and of objects and arrays whose
    /// closing bracket is missing; copying them needs a full rewrite.
    pub objects: Vec<u32>,
}

impl JsonDocument {
    pub fn js_rewrites(&self) -> JsRewrites {
        assert!(
            !self.projected,
            "projected documents have no JSON source literals"
        );
        let mut number = String::new();
        let mut rewrites = JsRewrites::default();
        let mut units = 0u32;
        // Open objects as (id, subtree end), innermost last.
        let mut open: Vec<(u32, u32)> = Vec::new();
        for (id, &node) in (0u32..).zip(&self.nodes) {
            while open.last().is_some_and(|&(_, end)| end <= id) {
                open.pop();
            }
            let before = rewrites.texts.len();
            match node.kind() {
                JsonKind::Object => {
                    if node.has(DUPLICATES | INCOMPLETE) {
                        rewrites.objects.push(id);
                    }
                    open.push((id, node.data));
                }
                JsonKind::Array if node.has(INCOMPLETE) => rewrites.objects.push(id),
                JsonKind::Missing => rewrites.objects.push(id),
                JsonKind::Key
                    if (node.has(ESCAPED)
                        || self
                            .raw_text(node)
                            .starts_with(|first: char| first.is_ascii_digit()))
                        && is_array_index(self.text_of(node)) =>
                {
                    rewrites
                        .objects
                        .extend(open.last().map(|&(object, _)| object));
                    if self.rewrites_string(node) {
                        write_js_string(self.text_of(node), &mut rewrites.texts);
                    }
                }
                JsonKind::Key | JsonKind::String if self.rewrites_string(node) => {
                    write_js_string(self.text_of(node), &mut rewrites.texts);
                }
                JsonKind::Number => {
                    let text = &self.source[node.start as usize..node.end as usize];
                    if !js_number(text, node.has(FLOAT), &mut number) {
                        match trimmed_decimal(text) {
                            Some(trimmed) => rewrites.texts.push_str(trimmed),
                            None => {
                                let value = text.parse().unwrap_or(f64::NAN);
                                write_js_number(value, &mut rewrites.texts, &mut number);
                            }
                        }
                    }
                }
                _ => {}
            }
            if rewrites.texts.len() > before {
                let added = rewrites.texts[before..].encode_utf16().count();
                units += u32::try_from(added).expect("rewrites under 4 GiB");
                rewrites.literals.push(id);
                rewrites.text_ends.push(units);
            }
        }
        // An object is found again for each integer-like key, after objects
        // nested in its earlier members.
        rewrites.objects.sort_unstable();
        rewrites.objects.dedup();
        rewrites
    }

    /// Ids of all rewritten nodes, ascending.
    fn js_rewritten_nodes(&self) -> Vec<u32> {
        let JsRewrites {
            literals, objects, ..
        } = self.js_rewrites();
        let mut ids = literals;
        ids.extend(objects);
        ids.sort_unstable();
        ids
    }

    /// `JSON.stringify(JSON.parse(source))` up to whitespace: what JavaScript
    /// writes for this document, with the source copied wherever it agrees.
    /// A view result whose copied source holds rewritten nodes is passed
    /// through this, so it matches the result of parsed input.
    pub fn to_js_json(&self) -> String {
        if self.projected {
            return self
                .root()
                .map_or_else(|| "null".into(), |root| root.to_value().to_string());
        }
        let rewritten = self.js_rewritten_nodes();
        let mut out = String::with_capacity(self.source.len());
        if !self.nodes.is_empty() {
            self.write_js(0, &rewritten, &mut out, &mut String::new());
        }
        out
    }

    fn write_js(&self, id: u32, rewritten: &[u32], out: &mut String, number: &mut String) {
        let node = self.nodes[id as usize];
        let end = self.subtree_end(id);
        let first = rewritten.partition_point(|&other| other < id);
        if rewritten.get(first).is_none_or(|&other| other >= end) {
            out.push_str(&self.source[node.start as usize..node.end as usize]);
            return;
        }
        match node.kind() {
            JsonKind::Null | JsonKind::Missing => out.push_str("null"),
            JsonKind::True => out.push_str("true"),
            JsonKind::False => out.push_str("false"),
            JsonKind::Number => {
                let text = &self.source[node.start as usize..node.end as usize];
                write_js_number(text.parse().unwrap_or(f64::NAN), out, number);
            }
            JsonKind::String | JsonKind::Key => write_js_string(self.text_of(node), out),
            JsonKind::Array => {
                out.push('[');
                let mut child = id + 1;
                while child < end {
                    if child > id + 1 {
                        out.push(',');
                    }
                    self.write_js(child, rewritten, out, number);
                    child = self.subtree_end(child);
                }
                out.push(']');
            }
            JsonKind::Object => {
                // Members as `JSON.parse` builds them: a repeated key keeps its
                // first position and last value, and integer-like keys come
                // first, ascending.
                let mut members: Vec<(u32, u32)> = Vec::new();
                let mut key = id + 1;
                while key < end {
                    let value = key + 1;
                    if self.nodes[value as usize].kind() != JsonKind::Missing {
                        let name = self.text_of(self.nodes[key as usize]);
                        let seen = node
                            .has(DUPLICATES)
                            .then(|| {
                                members.iter_mut().find(|(seen, _)| {
                                    self.text_of(self.nodes[*seen as usize]) == name
                                })
                            })
                            .flatten();
                        match seen {
                            Some(member) => member.1 = value,
                            None => members.push((key, value)),
                        }
                    }
                    key = self.subtree_end(value);
                }
                if rewritten[first] == id {
                    members.sort_by_key(|&(key, _)| {
                        let name = self.text_of(self.nodes[key as usize]);
                        match is_array_index(name) {
                            true => (0, name.parse::<u64>().unwrap_or_default()),
                            false => (1, 0),
                        }
                    });
                }
                out.push('{');
                for (at, (key, value)) in members.into_iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    self.write_js(key, rewritten, out, number);
                    out.push(':');
                    self.write_js(value, rewritten, out, number);
                }
                out.push('}');
            }
        }
    }

    /// Whether JavaScript's text for a string or key node is not its source.
    fn rewrites_string(&self, node: super::Node) -> bool {
        node.has(INCOMPLETE) || node.has(ESCAPED) && !js_escapes(self.raw_text(node))
    }

    /// Source text between a string or key node's quotes. The last one is
    /// missing if the string is open at the end of the source.
    fn raw_text(&self, node: super::Node) -> &str {
        let text = &self.source[node.start as usize + 1..node.end as usize];
        text.strip_suffix('"').unwrap_or(text)
    }
}

/// A key JavaScript orders before all others: a canonical index below 2³² − 1.
fn is_array_index(key: &str) -> bool {
    let bytes = key.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 10
        && bytes.iter().all(u8::is_ascii_digit)
        && (bytes[0] != b'0' || bytes.len() == 1)
        && key
            .parse::<u64>()
            .is_ok_and(|index| index < u64::from(u32::MAX))
}

/// Whether `JSON.stringify` writes these escapes as they are: the short
/// forms, and `\u00xx` (lowercase) for other control characters.
fn js_escapes(raw: &str) -> bool {
    let mut bytes = raw.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            continue;
        }
        match bytes.next() {
            Some(b'"' | b'\\' | b'b' | b'f' | b'n' | b'r' | b't') => {}
            Some(b'u') => {
                let hex: [Option<u8>; 4] = std::array::from_fn(|_| bytes.next());
                let [Some(b'0'), Some(b'0'), Some(high @ (b'0' | b'1')), Some(low)] = hex else {
                    return false;
                };
                let low = match low {
                    b'0'..=b'9' => low - b'0',
                    b'a'..=b'f' => low - b'a' + 10,
                    _ => return false,
                };
                if matches!((high, low), (b'0', 8 | 9 | 10 | 12 | 13)) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

/// Whether JavaScript prints the number `text` as `text`. Integers of up to
/// 15 digits are exact; anything else is compared with JavaScript's form.
fn js_number(text: &str, float: bool, buffer: &mut String) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    if !float && digits.len() <= 15 {
        return text != "-0";
    }
    if let Some(kept) = plain_decimal_kept(digits) {
        return kept;
    }
    let mut written = String::new();
    write_js_number(text.parse().unwrap_or(f64::NAN), &mut written, buffer);
    written == text
}

/// Whether JavaScript keeps a decimal without exponent, or `None` to decide
/// by printing it. A decimal of at most 15 significant digits is the shortest
/// one for its double, so it is kept unless its fraction ends in zero or it
/// is below 1e-6, which JavaScript writes with an exponent.
fn plain_decimal_kept(digits: &str) -> Option<bool> {
    let (whole, fraction) = digits.split_once('.')?;
    if fraction.contains(['e', 'E']) {
        return None;
    }
    if fraction.ends_with('0') {
        return Some(false);
    }
    let significant = if whole == "0" {
        let zeros = fraction.len() - fraction.trim_start_matches('0').len();
        if zeros > 5 {
            return Some(false);
        }
        fraction.len() - zeros
    } else {
        whole.len() + fraction.len()
    };
    (significant <= 15).then_some(true)
}

/// What JavaScript writes for a decimal without exponent whose only excess is
/// trailing fraction zeros (`2.50`, `-1.0`), or `None` to print it.
fn trimmed_decimal(text: &str) -> Option<&str> {
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    let digits = trimmed.strip_prefix('-').unwrap_or(trimmed);
    if !text.contains('.') || digits == "0" || digits.is_empty() {
        return None;
    }
    if digits.contains('.') {
        plain_decimal_kept(digits)?.then_some(trimmed)
    } else {
        (!digits.starts_with('0') && digits.len() <= 15).then_some(trimmed)
    }
}

/// `Number.prototype.toString` as `JSON.stringify` uses it: the shortest
/// round-trip digits, in fixed notation from 1e-6 up to 1e21 and in
/// exponent notation (`1e+21`, `1.5e-7`) outside it.
fn write_js_number(value: f64, out: &mut String, buffer: &mut String) {
    use std::fmt::Write;

    if !value.is_finite() {
        out.push_str("null");
        return;
    }
    if value == 0.0 {
        out.push('0');
        return;
    }
    if value < 0.0 {
        out.push('-');
    }
    buffer.clear();
    let _ = write!(buffer, "{:e}", value.abs());
    tie_to_even(value.abs(), buffer);
    let (mantissa, exponent) = buffer.split_once('e').unwrap_or((buffer.as_str(), "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let digits = digits.as_str();
    // The value is 0.<digits> times 10 to the power `point`.
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let count = digits.len() as i32;
    if count <= point && point <= 21 {
        out.push_str(digits);
        out.extend(std::iter::repeat_n('0', (point - count) as usize));
    } else if 0 < point && point <= 21 {
        out.push_str(&digits[..point as usize]);
        out.push('.');
        out.push_str(&digits[point as usize..]);
    } else if -6 < point && point <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-point) as usize));
        out.push_str(digits);
    } else {
        out.push_str(&digits[..1]);
        if count > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let _ = write!(
            out,
            "e{}{}",
            if point > 0 { '+' } else { '-' },
            (point - 1).abs()
        );
    }
}

/// Corrects `text`, the shortest decimal that Rust writes for `value`. If two
/// of them are equally close, Rust takes the larger one, JavaScript the even one.
pub(super) fn tie_to_even(value: f64, text: &mut String) {
    let mantissa = text.find('e').unwrap_or(text.len());
    let nonzero = |c: char| matches!(c, '1'..='9');
    let Some(last) = text[..mantissa].rfind(nonzero) else {
        return;
    };
    let digit = text.as_bytes()[last];
    // The value is between the two, so it has one digit more, a 5. At most 18
    // digits hold at most 25 factors of 5, and so at most 25 decimal places.
    if digit.is_multiple_of(2) || (value * f64::from(1 << 25)).fract() != 0.0 {
        return;
    }
    let digits = |text: &str| {
        let digits: String = text.chars().filter(char::is_ascii_digit).collect();
        digits.trim_matches('0').to_owned()
    };
    let exact = digits(&format!("{value:.25}"));
    let rounded = digits(&text[..mantissa]);
    if exact.len() != rounded.len() + 1 || !exact.ends_with('5') || exact > rounded {
        return;
    }
    let mut even = text.clone();
    even.replace_range(last..=last, char::from(digit - 1).encode_utf8(&mut [0; 4]));
    // Below a power of two, doubles are closer to each other.
    if even.parse() == Ok(value) {
        *text = even;
    }
}

/// A string as `JSON.stringify` quotes it.
pub(super) fn write_js_string(text: &str, out: &mut String) {
    out.push('"');
    for character in text.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            control if control < ' ' => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", control as u32);
            }
            other => out.push(other),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rewritten(source: &str) -> Vec<u32> {
        JsonDocument::parse(source).js_rewritten_nodes()
    }

    #[test]
    fn canonical_literals_are_kept() {
        let source = r#"{ "a": [1, -2, 0.5, 0.00125, 123456789012345, true, null],
             "b": { "c\"d": "e\\f\n\u001f", "4294967295": "", "01": 0 } }"#;
        assert_eq!(rewritten(source), Vec::<u32>::new());
        for source in ["0", "1234567890123456", "0.000001", "100000000000000000000"] {
            assert_eq!(rewritten(source), Vec::<u32>::new(), "{source}");
        }
    }

    #[test]
    fn rewritten_literals_and_orders_are_listed() {
        for source in [
            "1.0",
            "-0",
            "1e3",
            "1E+3",
            "1.25e-3",
            "0.0000001",
            "1e21",
            "12345678901234567",
            "9007199254740993",
            r#""\/""#,
            r#""\u0041""#,
            r#""\u00e9""#,
            r#""\u001F""#,
            r#""\u0009""#,
            r#""\ud83d\ude00""#,
        ] {
            assert_eq!(rewritten(source), [0], "{source}");
        }
        // Objects are listed for their order, members for their spelling.
        assert_eq!(rewritten(r#"{"a": 1, "a": 2}"#), [0]);
        assert_eq!(rewritten(r#"{"b": 1, "1": 2}"#), [0]);
        // 0 {, 1 "k", 2 [, 3 1, 4 2.50, 5 "\u006b", 6 {, 7 "0", 8 null
        assert_eq!(
            rewritten(r#"{"k": [1, 2.50], "\u006b": {"0": null}}"#),
            [0, 4, 5, 6]
        );
    }

    #[test]
    fn writes_what_javascript_writes() {
        let cases = [
            (
                "{ \"b\": 1, \"10\": [2, 1.0], \"2\": {\"z\": -0, \"1\": 1e3} }",
                "{\"2\":{\"1\":1000,\"z\":0},\"10\":[2,1],\"b\":1}",
            ),
            ("{\"a\": 1, \"c\": 2, \"a\": 3}", "{\"a\":3,\"c\":2}"),
            (
                "[1e21, 1.5e-7, 0.000001, 123e-20, 18446744073709551615, 2.50, 1e999]",
                "[1e+21,1.5e-7,0.000001,1.23e-18,18446744073709552000,2.5,null]",
            ),
            (
                "[\"BSu0041BS/BSu00e9BSu001fBSu0008\", \"q\\\"BSBS\"]",
                "[\"A/\u{e9}BSu001fBSb\", \"q\\\"BSBS\"]",
            ),
        ];
        for (source, expected) in cases {
            let source = source.replace("BS", "\\");
            let expected = expected.replace("BS", "\\").replace("\", \"", "\",\"");
            assert_eq!(
                JsonDocument::parse(source.as_str()).to_js_json(),
                expected,
                "{source}"
            );
        }
    }

    #[test]
    fn plain_decimals_agree_with_printing() {
        let mut buffer = String::new();
        for text in [
            "0.5",
            "2.50",
            "0.000001",
            "0.0000001",
            "0.000012",
            "123.456",
            "1.0",
            "0.1",
            "99999999999999.9",
            "0.30000000000000004",
            "1234567890.12345",
            "123456789012.3456",
            "0.100",
            "7.0001",
        ] {
            let mut written = String::new();
            write_js_number(text.parse().unwrap(), &mut written, &mut buffer);
            if let Some(kept) = plain_decimal_kept(text) {
                assert_eq!(kept, written == text, "{text}");
            }
        }
    }

    #[test]
    fn literals_carry_what_javascript_writes() {
        let rewrites =
            JsonDocument::parse(r#"{"b": [2.50, 1, -0], "10": {"x": 1e21}}"#).js_rewrites();
        // 0 {, 1 "b", 2 [, 3 2.50, 4 1, 5 -0, 6 "10", 7 {, 8 "x", 9 1e21
        assert_eq!(rewrites.literals, [3, 5, 9]);
        assert_eq!(rewrites.texts, "2.501e+21");
        assert_eq!(rewrites.text_ends, [3, 4, 9]);
        assert_eq!(rewrites.objects, [0]);
    }

    #[test]
    fn trimmed_decimals_agree_with_printing() {
        let mut buffer = String::new();
        for text in [
            "2.50",
            "-1.0",
            "1.000",
            "0.0",
            "-0.0",
            "0.10",
            "0.00000010",
            "123456789012345.0",
            "1234567890123456.0",
        ] {
            let mut written = String::new();
            write_js_number(text.parse().unwrap(), &mut written, &mut buffer);
            if let Some(trimmed) = trimmed_decimal(text) {
                assert_eq!(trimmed, written, "{text}");
            }
        }
        assert_eq!(trimmed_decimal("2.50"), Some("2.5"));
        assert_eq!(trimmed_decimal("-1.0"), Some("-1"));
    }

    #[test]
    fn literal_ends_count_utf16_units() {
        let source = format!(r#"["{0}u00e9{0}ud83d{0}ude00", 1.0]"#, '\\');
        let rewrites = JsonDocument::parse(source.as_str()).js_rewrites();
        assert_eq!(rewrites.literals, [1, 2]);
        assert_eq!(rewrites.texts, "\"\u{e9}\u{1f600}\"1");
        assert_eq!(rewrites.text_ends, [5, 6]);
    }

    /// Cut at every place, a document is read without a panic.
    #[test]
    fn strings_may_be_open_at_the_end() {
        let source = r#"{"a\\é": ["\u0041é", "1\"", "\\"], "\u0031": "#;
        for end in (0..=source.len()).filter(|&end| source.is_char_boundary(end)) {
            JsonDocument::parse(&source[..end]).js_rewrites();
            JsonDocument::parse(&source[..end]).to_js_json();
        }
        assert_eq!(rewritten(r#""\u0041"#), [0]);
        for (source, expected) in [
            (r#""\u0041"#, r#""A""#),
            (r#""a"#, r#""a""#),
            (r#"""#, r#""""#),
            (r#""a\"b\""#, r#""a\"b\"""#),
            (r#"{"a": ["b", "c"#, r#"{"a":["b","c"]}"#),
            ("[1, 2", "[1,2]"),
            (r#"{"a": [{"b":1}, "#, r#"{"a":[{"b":1}]}"#),
            (r#"{"a": 1, "b""#, r#"{"a":1}"#),
            ("[\"a\n, 1]", r#"["a",1]"#),
        ] {
            let written = JsonDocument::parse(source).to_js_json();
            assert_eq!(written, expected, "{source}");
        }
        assert_eq!(rewritten(r#""a"#), [0]);
    }

    #[test]
    fn escaped_integers_are_ordered_as_well() {
        let source = r#"{"b": 1, "\u0031": 2}"#;
        assert_eq!(rewritten(source), [0, 3]);
        assert_eq!(JsonDocument::parse(source).to_js_json(), r#"{"1":2,"b":1}"#);
    }

    /// The expected texts are Node's.
    #[test]
    fn ties_between_two_decimals_get_the_even_digit() {
        for (text, expected) in [
            ("2037147245094021.25", "2037147245094021.2"),
            ("2037147245094021.75", "2037147245094021.8"),
            ("-1125899906842624.25", "-1125899906842624.2"),
            ("1125899906842624.75", "1125899906842624.8"),
            ("5.960464477539063e-8", "5.960464477539063e-8"),
            ("9007199254740993", "9007199254740992"),
        ] {
            assert_eq!(JsonDocument::parse(text).to_js_json(), expected);
        }
    }
}
