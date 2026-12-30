//! NaN and ±Infinity in script results.
//!
//! `JSON.stringify` writes them as `null`, so a result holding one would lose
//! it silently. The hosts check only a written text with a `null` in it, and
//! [`non_finite_error`] walks that text's tokens rather than the script value:
//! it reads from the value only the path to each `null`, so the cost follows
//! the nulls.

use salp_json::{JsonSourceIndex, JsonSourceTokenKind as Kind};

/// A step from a container to one of its children: an object key's quoted
/// literal, or an array index.
enum Segment<'t> {
    Key(&'t str),
    Index(u32),
}

/// A script value the walk reads along the text.
pub(crate) trait ResultValue: Sized {
    fn key(&self, key: &str) -> Option<Self>;
    fn index(&self, index: u32) -> Option<Self>;
    /// Whether the text was not written from this value's members: either
    /// `JSON.stringify` wrote what `toJSON` returned instead, or the host
    /// copied document source, which holds no non-finite number. The walk
    /// does not follow such a value.
    fn written_otherwise(&self) -> bool;
    fn as_number(&self) -> Option<f64>;
}

/// The error for the first `null` in `text`, a `JSON.stringify` of `root`, that
/// `root` holds as a number.
pub(crate) fn non_finite_error<V: ResultValue>(text: &str, root: V) -> Option<String> {
    let index = JsonSourceIndex::scan(text);
    // The segment of the current child in each open container.
    let mut path: Vec<Segment> = Vec::new();
    let mut expect_key = false;
    // The values at each prefix of `path` read so far; `None` where the text
    // stops following the value.
    let mut resolved = Vec::new();
    let mut root = Some(root);
    for token in index.tokens().iter() {
        let literal = &text[token.range.clone()];
        match token.kind {
            Kind::OpenObject => {
                path.push(Segment::Key(""));
                expect_key = true;
            }
            Kind::OpenArray => path.push(Segment::Index(0)),
            Kind::String if expect_key => {
                *path.last_mut()? = Segment::Key(literal);
                expect_key = false;
                resolved.truncate(path.len());
            }
            Kind::Comma => {
                match path.last_mut()? {
                    Segment::Index(index) => *index += 1,
                    Segment::Key(_) => expect_key = true,
                }
                resolved.truncate(path.len());
            }
            Kind::CloseObject | Kind::CloseArray => {
                path.pop();
                expect_key = false;
            }
            Kind::Keyword if literal == "null" => {
                // Only a null token justifies another read of the root's
                // toJSON property. The word can also occur in string data.
                if let Some(value) = root.take() {
                    resolved.push((!value.written_otherwise()).then_some(value));
                }
                while resolved.len() <= path.len() {
                    let at = resolved.len() - 1;
                    let child = match (resolved[at].as_ref(), &path[at]) {
                        (None, _) => break,
                        (Some(parent), Segment::Key(key)) => {
                            salp_json::decode_string_literal(key).and_then(|key| parent.key(&key))
                        }
                        (Some(parent), Segment::Index(index)) => parent.index(*index),
                    };
                    resolved.push(child.filter(|child| !child.written_otherwise()));
                }
                if let Some(number) = resolved
                    .get(path.len())
                    .and_then(Option::as_ref)
                    .and_then(ResultValue::as_number)
                {
                    return Some(error(number, &path));
                }
            }
            _ => {}
        }
    }
    None
}

fn error(number: f64, path: &[Segment]) -> String {
    let mut pointer = String::new();
    for segment in path {
        pointer.push('/');
        match segment {
            Segment::Key(key) => {
                let key = salp_json::decode_string_literal(key).unwrap_or_default();
                pointer.push_str(&salp_json::escape_pointer_segment_cow(&key));
            }
            Segment::Index(index) => pointer.push_str(&index.to_string()),
        }
    }
    // A finite number could not have been serialized as null. The getter
    // may have returned either null or a non-finite value on its first read.
    if number.is_finite() {
        return format!(
            "JavaScript value at {pointer} is not JSON-serializable or changes while it is read"
        );
    }
    let number = if number.is_nan() {
        "NaN"
    } else if number > 0.0 {
        "Infinity"
    } else {
        "-Infinity"
    };
    if pointer.is_empty() {
        format!("JavaScript number {number} is not JSON-serializable")
    } else {
        format!("JavaScript number {number} at {pointer} is not JSON-serializable")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A test value: `Number` is non-finite only by convention here.
    #[derive(Clone)]
    enum Test {
        Number(f64),
        Null,
        Array(Vec<Test>),
        Object(Vec<(&'static str, Test)>),
        WithToJson,
    }

    impl ResultValue for Test {
        fn key(&self, key: &str) -> Option<Self> {
            let Test::Object(members) = self else {
                return None;
            };
            members
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| value.clone())
        }
        fn index(&self, index: u32) -> Option<Self> {
            let Test::Array(items) = self else {
                return None;
            };
            items.get(index as usize).cloned()
        }
        fn written_otherwise(&self) -> bool {
            matches!(self, Test::WithToJson)
        }
        fn as_number(&self) -> Option<f64> {
            match self {
                Test::Number(number) => Some(*number),
                _ => None,
            }
        }
    }

    #[test]
    fn finds_the_number_behind_a_null() {
        let value = Test::Object(vec![
            ("a/b", Test::Array(vec![Test::Null, Test::Number(f64::NAN)])),
            ("ok", Test::Null),
        ]);
        assert_eq!(
            non_finite_error(r#"{"a\/b":[null,null],"ok":null}"#, value).as_deref(),
            Some("JavaScript number NaN at /a~1b/1 is not JSON-serializable")
        );
        let value = Test::Object(vec![
            (
                "x",
                Test::Object(vec![("y", Test::Array(vec![Test::Null]))]),
            ),
            ("z", Test::Number(f64::INFINITY)),
        ]);
        assert_eq!(
            non_finite_error(r#"{"x":{"y":[null]},"z":null}"#, value).as_deref(),
            Some("JavaScript number Infinity at /z is not JSON-serializable")
        );
        assert_eq!(
            non_finite_error("null", Test::Number(f64::NEG_INFINITY)).as_deref(),
            Some("JavaScript number -Infinity is not JSON-serializable")
        );
    }

    #[test]
    fn accepts_nulls_the_value_holds_or_a_to_json_wrote() {
        let value = Test::Object(vec![
            ("text", Test::Null),
            ("date", Test::WithToJson),
            ("list", Test::Array(vec![Test::Null])),
        ]);
        assert_eq!(
            non_finite_error(r#"{"text":"null","date":{"x":null},"list":[null]}"#, value),
            None
        );
    }
}
