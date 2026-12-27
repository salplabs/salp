//! JSON string literals, shared by every language that embeds them: JSON
//! documents, JSON arguments in commands and Molang hosts.

/// The text of one quoted JSON string literal such as `"a\\nb"`: borrowed
/// when it has no escapes, `None` unless it is exactly one valid literal
/// (unescaped quotes or control bytes inside, bad escapes, unpaired
/// surrogates, missing quotes).
pub fn decode_string_literal(literal: &str) -> Option<std::borrow::Cow<'_, str>> {
    let body = literal.strip_prefix('"')?.strip_suffix('"')?;
    if literal.len() < 2 || body.bytes().any(|byte| byte < 0x20) {
        return None;
    }
    if !body.bytes().any(|byte| byte == b'\\' || byte == b'"') {
        return Some(std::borrow::Cow::Borrowed(body));
    }
    // A quote is allowed only when escaped; the decoder reads escapes in
    // pairs, so an odd backslash run before the end escapes the closing quote.
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return None,
            _ => i += 1,
        }
    }
    if i > bytes.len() {
        return None;
    }
    let mut decoded = String::new();
    decode_escaped(body, &mut decoded).then_some(std::borrow::Cow::Owned(decoded))
}

/// Decode the body of an escaped JSON string into `out`. Malformed escapes
/// and unpaired surrogates become U+FFFD; returns whether all were valid.
pub fn decode_escaped(raw: &str, out: &mut String) -> bool {
    out.reserve(raw.len());
    let bytes = raw.as_bytes();
    let mut valid = true;
    let mut copied = 0;
    let mut i = 0;
    while let Some(offset) = bytes[i..].iter().position(|&byte| byte == b'\\') {
        let at = i + offset;
        out.push_str(&raw[copied..at]);
        let Some(&escape) = bytes.get(at + 1) else {
            valid = false;
            copied = bytes.len();
            break;
        };
        i = at + 2;
        match escape {
            b'"' => out.push('"'),
            b'\\' => out.push('\\'),
            b'/' => out.push('/'),
            b'b' => out.push('\u{8}'),
            b'f' => out.push('\u{c}'),
            b'n' => out.push('\n'),
            b'r' => out.push('\r'),
            b't' => out.push('\t'),
            b'u' => match hex4(bytes, i) {
                Some(high @ 0xD800..=0xDBFF) => {
                    let low = (bytes.get(i + 4) == Some(&b'\\') && bytes.get(i + 5) == Some(&b'u'))
                        .then(|| hex4(bytes, i + 6))
                        .flatten()
                        .filter(|low| (0xDC00..=0xDFFF).contains(low));
                    if let Some(low) = low {
                        let code = 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00);
                        out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                        i += 10;
                    } else {
                        out.push('\u{FFFD}');
                        valid = false;
                        i += 4;
                    }
                }
                Some(code) => {
                    // Lone low surrogates have no `char`.
                    match char::from_u32(code) {
                        Some(ch) => out.push(ch),
                        None => {
                            out.push('\u{FFFD}');
                            valid = false;
                        }
                    }
                    i += 4;
                }
                None => {
                    out.push('\u{FFFD}');
                    valid = false;
                }
            },
            _ => {
                out.push('\u{FFFD}');
                valid = false;
                // Skip a whole escaped character, not one byte of it.
                while i < bytes.len() && !raw.is_char_boundary(i) {
                    i += 1;
                }
            }
        }
        copied = i;
    }
    out.push_str(&raw[copied.min(raw.len())..]);
    valid
}

fn hex4(bytes: &[u8], at: usize) -> Option<u32> {
    let digits = bytes.get(at..at + 4)?;
    digits.iter().try_fold(0, |code, &byte| {
        Some(code << 4 | (byte as char).to_digit(16)?)
    })
}
