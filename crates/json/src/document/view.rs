//! Copyable borrowed views over a [`JsonDocument`].
//!
//! Method names follow `serde_json::Value` so consumers migrate mechanically;
//! strings borrow from the document instead of being owned per value.

use salp_syntax::Span;

use super::{
    same_text, JsonDocument, JsonKind, NodeId, COUNT_SATURATED, DUPLICATES, ESCAPED, INCOMPLETE,
    INLINE, SHADOWED,
};
use crate::read::integer_matches_float;

#[derive(Clone, Copy)]
pub struct JsonNode<'d> {
    doc: &'d JsonDocument,
    id: NodeId,
}

impl std::fmt::Debug for JsonNode<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}@{:?}", self.kind(), self.span())
    }
}

impl PartialEq for JsonNode<'_> {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self.doc, other.doc) && self.id == other.id
    }
}
impl Eq for JsonNode<'_> {}

impl<'d> JsonNode<'d> {
    #[inline]
    pub(crate) fn new(doc: &'d JsonDocument, id: NodeId) -> Self {
        Self { doc, id }
    }

    #[inline]
    pub fn id(self) -> NodeId {
        self.id
    }

    #[inline]
    pub fn document(self) -> &'d JsonDocument {
        self.doc
    }

    #[inline]
    pub fn kind(self) -> JsonKind {
        self.doc.raw(self.id).kind()
    }

    /// Source span of the value; for containers, from opener to closer.
    #[inline]
    pub fn span(self) -> Span {
        self.doc.raw(self.id).span()
    }

    /// The value's exact source text.
    #[inline]
    pub fn source_text(self) -> &'d str {
        self.doc.revision().slice(self.span().range())
    }

    /// Pass [`Self::source_text`] to `visit`. An edited revision isn't joined
    /// for this, even if an edit split the value.
    #[inline]
    pub fn read_source<T>(self, visit: impl FnOnce(&str) -> T) -> T {
        self.doc
            .revision()
            .read(self.span().range(), visit)
            .expect("value in its document")
    }

    /// Pass the decoded text of a string or key to `visit`, like
    /// [`Self::read_source`].
    #[inline]
    pub fn read_text<T>(self, visit: impl FnOnce(&str) -> T) -> Option<T> {
        let node = self.doc.raw(self.id);
        if !matches!(node.kind(), JsonKind::String | JsonKind::Key) {
            return None;
        }
        if node.has(ESCAPED) {
            return Some(visit(self.doc.text_of(node)));
        }
        self.doc.revision().read(super::string_range(node), visit)
    }

    /// The container or string reached end of input unclosed.
    #[inline]
    pub fn is_incomplete(self) -> bool {
        self.doc.raw(self.id).has(INCOMPLETE)
    }

    #[inline]
    pub fn is_null(self) -> bool {
        self.kind() == JsonKind::Null
    }

    #[inline]
    pub fn is_boolean(self) -> bool {
        matches!(self.kind(), JsonKind::True | JsonKind::False)
    }

    #[inline]
    pub fn is_number(self) -> bool {
        self.kind() == JsonKind::Number
    }

    #[inline]
    pub fn is_string(self) -> bool {
        self.kind() == JsonKind::String
    }

    #[inline]
    pub fn is_object(self) -> bool {
        self.kind() == JsonKind::Object
    }

    #[inline]
    pub fn is_array(self) -> bool {
        self.kind() == JsonKind::Array
    }

    #[inline]
    pub fn as_bool(self) -> Option<bool> {
        match self.kind() {
            JsonKind::True => Some(true),
            JsonKind::False => Some(false),
            _ => None,
        }
    }

    /// Decoded string contents. Borrowed from the source unless escaped.
    #[inline]
    pub fn as_str(self) -> Option<&'d str> {
        let node = self.doc.raw(self.id);
        (node.kind() == JsonKind::String).then(|| self.doc.text_of(node))
    }

    /// Decoded contents of a string or an object key.
    #[inline]
    pub fn text(self) -> Option<&'d str> {
        let node = self.doc.raw(self.id);
        matches!(node.kind(), JsonKind::String | JsonKind::Key).then(|| self.doc.text_of(node))
    }

    /// Decoded text of a string or key; empty for other kinds.
    #[inline]
    pub(crate) fn decoded_text(self) -> &'d str {
        let node = self.doc.raw(self.id);
        match node.kind() {
            JsonKind::String | JsonKind::Key => self.doc.text_of(node),
            _ => "",
        }
    }

    /// The number's literal text, e.g. `1.50`.
    #[inline]
    pub fn number_text(self) -> Option<&'d str> {
        self.is_number().then(|| {
            if self.doc.projected {
                self.doc.text_of(self.doc.raw(self.id))
            } else {
                self.source_text()
            }
        })
    }

    /// Pass [`Self::number_text`] to `visit`, like [`Self::read_source`].
    fn read_number<T>(self, visit: impl FnOnce(&str) -> T) -> Option<T> {
        self.is_number().then(|| {
            if self.doc.projected {
                visit(self.doc.text_of(self.doc.raw(self.id)))
            } else {
                self.read_source(visit)
            }
        })
    }

    /// Whether the number is written without fraction or exponent.
    #[inline]
    pub fn is_integer_literal(self) -> bool {
        let node = self.doc.raw(self.id);
        node.kind() == JsonKind::Number && !node.has(super::FLOAT)
    }

    /// As `serde_json::Value::as_u64`: integer literals that fit a `u64`.
    #[inline]
    pub fn as_u64(self) -> Option<u64> {
        if let Some(value) = self.inline_integer() {
            return u64::try_from(value).ok();
        }
        if !self.is_integer_literal() {
            return None;
        }
        self.read_number(|text| text.parse().ok())?
    }

    /// As `serde_json::Value::as_i64`: integer literals that fit an `i64`.
    #[inline]
    pub fn as_i64(self) -> Option<i64> {
        if let Some(value) = self.inline_integer() {
            return Some(value.into());
        }
        if !self.is_integer_literal() {
            return None;
        }
        self.read_number(|text| text.parse().ok())?
    }

    /// As `serde_json::Value::is_u64`.
    #[inline]
    pub fn is_u64(self) -> bool {
        self.as_u64().is_some()
    }

    /// As `serde_json::Value::is_i64`.
    #[inline]
    pub(crate) fn is_i64(self) -> bool {
        self.as_i64().is_some()
    }

    /// As `serde_json::Value::is_f64`: a number that is not an integer in
    /// `u64`/`i64` range.
    #[inline]
    pub fn is_f64(self) -> bool {
        self.is_number() && !self.is_u64() && !self.is_i64()
    }

    #[inline]
    pub fn as_f64(self) -> Option<f64> {
        if let Some(value) = self.inline_integer() {
            return Some(value.into());
        }
        self.read_number(|text| text.parse().ok())?
    }

    /// The value the parser stored for a short integer literal. A projected
    /// number's flag instead marks its text in the escapes.
    #[inline]
    pub(super) fn inline_integer(self) -> Option<i32> {
        let node = self.doc.raw(self.id);
        (node.kind() == JsonKind::Number && node.has(INLINE) && !self.doc.projected)
            .then_some(node.data as i32)
    }

    #[inline]
    pub fn as_object(self) -> Option<JsonObject<'d>> {
        self.is_object().then_some(JsonObject(self))
    }

    #[inline]
    pub fn as_array(self) -> Option<JsonArray<'d>> {
        self.is_array().then_some(JsonArray(self))
    }

    /// An object member by key or an array element by position, like
    /// `serde_json::Value::get`.
    #[inline]
    pub fn get<I: JsonIndex>(self, index: I) -> Option<JsonNode<'d>> {
        index.index_into(self)
    }

    /// Array element by position.
    #[inline]
    pub fn at(self, index: usize) -> Option<JsonNode<'d>> {
        self.as_array()?.get(index)
    }

    /// Resolve an RFC 6901 JSON Pointer relative to this node.
    pub fn pointer(self, pointer: &str) -> Option<JsonNode<'d>> {
        if pointer.is_empty() {
            return Some(self);
        }
        let mut node = self;
        for segment in pointer.strip_prefix('/')?.split('/') {
            let decoded = crate::decode_pointer_segment_cow(segment);
            node = match node.kind() {
                JsonKind::Object => node.get(&decoded)?,
                JsonKind::Array => {
                    // RFC 6901: digits only, without leading zeros.
                    if !decoded.bytes().all(|byte| byte.is_ascii_digit())
                        || decoded.len() > 1 && decoded.starts_with('0')
                    {
                        return None;
                    }
                    node.at(decoded.parse().ok()?)?
                }
                _ => return None,
            };
        }
        Some(node)
    }

    /// The name of this value, if it is an object member. Its key is the node
    /// before it, and no value ends in a key.
    pub fn name(self) -> Option<JsonKey<'d>> {
        let node = JsonNode::new(self.doc, NodeId(self.id.0.checked_sub(1)?));
        (node.kind() == JsonKind::Key).then_some(JsonKey { node })
    }

    /// Nodes in this subtree, itself included. A subtree is contiguous: its
    /// nodes are `id..id + subtree_len`, laid out alike for identical text.
    #[inline]
    pub fn subtree_len(self) -> u32 {
        self.doc.subtree_end(self.id.0) - self.id.0
    }

    /// Materialize this value as an owned `serde_json::Value`.
    pub fn to_value(self) -> serde_json::Value {
        self.doc.to_value(self.id)
    }

    /// JSON equality: numbers compare mathematically, objects ignore member
    /// order, and spans, comments and escapes do not matter. Walks both trees
    /// without allocating for anything but large reordered objects.
    pub fn json_eq(self, other: JsonNode<'_>) -> bool {
        let mut pending = Vec::new();
        if !leaves_equal(self, other, &mut pending) {
            return false;
        }
        while let Some((left, right)) = pending.pop() {
            let equal = match (left.as_array(), right.as_array()) {
                (Some(a), Some(b)) => {
                    a.len() == b.len()
                        && a.iter()
                            .zip(b.iter())
                            .all(|(x, y)| leaves_equal(x, y, &mut pending))
                }
                _ => {
                    let (a, b) = (JsonObject(left), JsonObject(right));
                    a.len() == b.len() && same_members(a, b, &mut pending)
                }
            };
            if !equal {
                return false;
            }
        }
        true
    }

    /// JSON equality with a `serde_json` literal, such as a schema `const`;
    /// numbers compare mathematically. Walks without materializing.
    pub fn equals_value(self, expected: &serde_json::Value) -> bool {
        use serde_json::Value;
        // Schema `enum`s and `const`s are almost always scalars.
        match expected {
            Value::String(text) => return self.as_str() == Some(text.as_str()),
            Value::Bool(flag) => return self.as_bool() == Some(*flag),
            Value::Null => return self.is_null(),
            Value::Number(number) => return self.equals_number(number),
            _ => {}
        }
        let mut pending = vec![(self, expected)];
        while let Some((node, expected)) = pending.pop() {
            let equal = match expected {
                Value::Null => node.is_null(),
                Value::Bool(flag) => node.as_bool() == Some(*flag),
                Value::Number(number) => node.equals_number(number),
                Value::String(text) => node.as_str() == Some(text.as_str()),
                Value::Array(items) => node.as_array().is_some_and(|array| {
                    array.len() == items.len() && {
                        pending.extend(array.iter().zip(items));
                        true
                    }
                }),
                Value::Object(map) => node.as_object().is_some_and(|object| {
                    object.len() == map.len()
                        && object.members().all(|member| {
                            map.get(member.key.as_str()).is_some_and(|expected| {
                                pending.push((member.value, expected));
                                true
                            })
                        })
                }),
            };
            if !equal {
                return false;
            }
        }
        true
    }

    fn equals_number(self, number: &serde_json::Number) -> bool {
        if let Some(value) = self.inline_integer() {
            return number.as_i128().map_or_else(
                || number.as_f64() == Some(f64::from(value)),
                |integer| integer == i128::from(value),
            );
        }
        let Some(text) = self.number_text() else {
            return false;
        };
        if let Some(integer) = number.as_i128() {
            return if self.is_integer_literal() {
                text.parse() == Ok(integer)
            } else {
                Decimal::new(text).integer() == Some(integer)
            };
        }
        let Some(float) = number.as_f64() else {
            return false;
        };
        // Schema integers have the range i64::MIN..=u64::MAX. Keep that
        // precision even for a decimal spelling such as 9007199254740993.0.
        // Outside that range, number_value materializes both sides as f64.
        let integer = if self.is_integer_literal() {
            text.parse::<i128>().ok()
        } else {
            let decimal = Decimal::new(text);
            // Rounding can erase fractional digits or underflow to zero.
            let power = decimal.power();
            if power < 0 {
                return float.fract() != 0.0 && self.as_f64() == Some(float);
            }
            decimal.integer_at_power(power)
        };
        if let Some(integer) =
            integer.filter(|v| (i128::from(i64::MIN)..=i128::from(u64::MAX)).contains(v))
        {
            return integer_matches_float(integer, float);
        }
        self.as_f64() == Some(float)
    }

    /// Whether this number is an exact multiple of the divisor's JSON spelling.
    pub fn is_multiple_of(self, divisor: &serde_json::Number) -> bool {
        let Some(text) = self.number_text() else {
            return false;
        };
        let divisor = divisor.to_string();
        let denominator = Decimal::new(&divisor);
        // A serde number holds a 64-bit integer or a shortest f64 spelling.
        let Some(divisor) = denominator.integer_at_power(0).filter(|n| *n != 0) else {
            return false;
        };
        let numerator = Decimal::new(text);
        if numerator.digits == "0" {
            return true;
        }
        let zeros = numerator.power().saturating_sub(denominator.power());
        if zeros < 0 {
            // The final significant digit is nonzero.
            return false;
        }
        let divisor = divisor.unsigned_abs();
        let mut remainder = 0;
        for digit in numerator.significant() {
            remainder = (remainder * 10 + u128::from(digit - b'0')) % divisor;
        }
        // Extra powers of ten can only cancel factors of two and five.
        // A 64-bit divisor has fewer than 64 of either, even for 1e99999.
        for _ in 0..zeros.min(64) {
            if remainder == 0 {
                break;
            }
            remainder = remainder * 10 % divisor;
        }
        remainder == 0
    }

    pub(crate) fn is_integral_number(self) -> bool {
        self.is_integer_literal()
            || self
                .number_text()
                .is_some_and(|text| Decimal::new(text).power() >= 0)
    }

    /// Identity of this node, unique among the live nodes of all documents.
    #[inline]
    pub fn identity(self) -> (usize, u32) {
        (std::ptr::from_ref(self.doc) as usize, self.id.0)
    }
}

/// Compare two leaves. Two containers of one kind are queued in `pending`.
#[inline(always)]
fn leaves_equal<'a, 'b>(
    left: JsonNode<'a>,
    right: JsonNode<'b>,
    pending: &mut Vec<(JsonNode<'a>, JsonNode<'b>)>,
) -> bool {
    let (a, b) = (left.doc.raw(left.id), right.doc.raw(right.id));
    if a.kind() != b.kind() {
        return false;
    }
    match a.kind() {
        JsonKind::Number => numbers_equal(left, right),
        JsonKind::String => same_text(left.doc, a, right.doc, b),
        JsonKind::Object | JsonKind::Array => {
            pending.push((left, right));
            true
        }
        _ => true,
    }
}

/// Parse a numeric string only if writing it as JSON preserves the decimal
/// value. Check the original spelling before rounding any fractional input.
pub fn parse_exact_number(text: &str) -> Option<serde_json::Number> {
    if let Ok(value) = text.parse::<i128>() {
        return serde_json::Number::from_i128(value);
    }
    // Validate the syntax before passing it to the decimal reader, which
    // normally works on tokens already checked by the JSON lexer.
    let number = serde_json::Number::from_f64(text.parse().ok()?)?;
    let text = text.strip_prefix('+').unwrap_or(text);
    let decimal = Decimal::new(text);
    if decimal.power() >= 0 {
        return serde_json::Number::from_i128(decimal.integer()?);
    }
    decimals_equal(text, &number.to_string()).then_some(number)
}

/// Significant digits and their power of ten in an already lexed number.
/// Keep the decimal point in the borrowed slice to avoid allocating.
struct Decimal<'a> {
    negative: bool,
    digits: &'a str,
    exponent: &'a str,
    shift: i64,
}

impl<'a> Decimal<'a> {
    fn new(text: &'a str) -> Self {
        let negative = text.starts_with('-');
        let text = text.strip_prefix('-').unwrap_or(text);
        let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        let fraction = fraction.trim_end_matches('0');
        let (digits, shift) = if fraction.is_empty() {
            let digits = whole.trim_end_matches('0');
            (digits, (whole.len() - digits.len()) as i64)
        } else {
            (mantissa.trim_end_matches('0'), -(fraction.len() as i64))
        };
        let digits = digits.trim_start_matches(['0', '.']);
        if digits.is_empty() {
            Self {
                negative: false,
                digits: "0",
                exponent: "0",
                shift: 0,
            }
        } else {
            Self {
                negative,
                digits,
                exponent,
                shift,
            }
        }
    }

    fn significant(&self) -> impl Iterator<Item = u8> + '_ {
        self.digits.bytes().filter(|&b| b != b'.')
    }

    // Integer classification only needs the sign of a very large power.
    fn power(&self) -> i64 {
        self.exponent
            .parse::<i64>()
            .unwrap_or_else(|_| {
                if self.exponent.starts_with('-') {
                    i64::MIN
                } else {
                    i64::MAX
                }
            })
            .saturating_add(self.shift)
    }

    fn same_power(&self, other: &Self) -> bool {
        if self.exponent == other.exponent {
            return self.shift == other.shift;
        }
        // Even a valid, finite JSON number may have an arbitrarily large
        // negative exponent. Compare the difference one column at a time,
        // starting with the decimal-point shifts in the units column.
        fn digits(exponent: &str) -> impl Iterator<Item = i64> + '_ {
            let sign = if exponent.starts_with('-') { -1 } else { 1 };
            exponent
                .trim_start_matches(['+', '-'])
                .bytes()
                .rev()
                .map(move |d| sign * i64::from(d - b'0'))
        }
        let mut delta = self.shift - other.shift;
        let (mut a, mut b) = (digits(self.exponent), digits(other.exponent));
        loop {
            let (left, right) = (a.next(), b.next());
            if left.is_none() && right.is_none() {
                return delta == 0;
            }
            delta += left.unwrap_or(0) - right.unwrap_or(0);
            if delta % 10 != 0 {
                return false;
            }
            delta /= 10;
        }
    }

    fn integer(&self) -> Option<i128> {
        self.integer_at_power(self.power())
    }

    fn integer_at_power(&self, power: i64) -> Option<i128> {
        let factor = 10_i128.checked_pow(power.try_into().ok()?)?;
        let mut digits = 0_i128;
        for digit in self.significant() {
            let digit = i128::from(digit - b'0');
            digits =
                digits
                    .checked_mul(10)?
                    .checked_add(if self.negative { -digit } else { digit })?;
        }
        digits.checked_mul(factor)
    }
}

#[inline]
fn numbers_equal(left: JsonNode<'_>, right: JsonNode<'_>) -> bool {
    if let (Some(a), Some(b)) = (left.inline_integer(), right.inline_integer()) {
        return a == b;
    }
    let (Some(a), Some(b)) = (left.number_text(), right.number_text()) else {
        return false;
    };
    if a == b {
        return true;
    }
    // Integer literals have a unique spelling except for signed zero.
    fn integer<'a>(node: JsonNode<'_>, text: &'a str) -> Option<&'a str> {
        if node.is_integer_literal() {
            Some(text)
        } else {
            text.strip_suffix(".0")
        }
    }
    if let (Some(a), Some(b)) = (integer(left, a), integer(right, b)) {
        return a == b || matches!((a, b), ("-0", "0") | ("0", "-0"));
    }
    decimals_equal(a, b)
}

fn decimals_equal(a: &str, b: &str) -> bool {
    let (a, b) = (Decimal::new(a), Decimal::new(b));
    a.negative == b.negative && a.same_power(&b) && a.significant().eq(b.significant())
}

/// What [`JsonNode::get`] accepts: a key for objects, a position for arrays.
pub trait JsonIndex {
    fn index_into<'d>(self, node: JsonNode<'d>) -> Option<JsonNode<'d>>;
}

impl<K: AsRef<str> + ?Sized> JsonIndex for &K {
    #[inline]
    fn index_into<'d>(self, node: JsonNode<'d>) -> Option<JsonNode<'d>> {
        node.as_object()?.get(self.as_ref())
    }
}

impl JsonIndex for usize {
    #[inline]
    fn index_into<'d>(self, node: JsonNode<'d>) -> Option<JsonNode<'d>> {
        node.as_array()?.get(self)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct JsonObject<'d>(JsonNode<'d>);

impl<'d> JsonObject<'d> {
    #[inline]
    pub fn node(self) -> JsonNode<'d> {
        self.0
    }

    /// Members with a value, counting a duplicated key once.
    #[inline]
    pub fn len(self) -> usize {
        let count = self.0.doc.raw(self.0.id).count();
        if count < COUNT_SATURATED {
            count as usize
        } else {
            self.members().count()
        }
    }

    #[inline]
    pub fn is_empty(self) -> bool {
        self.len() == 0
    }

    #[inline]
    pub fn members(self) -> JsonMembers<'d> {
        let doc = self.0.doc;
        JsonMembers {
            doc,
            next: self.0.id.0 + 1,
            end: doc.raw(self.0.id).data,
            written: false,
        }
    }

    /// Every member as written, also ones a later duplicate key shadows and
    /// names still missing a value: what a source position can fall into.
    #[inline]
    pub fn written_members(self) -> JsonMembers<'d> {
        JsonMembers {
            written: true,
            ..self.members()
        }
    }

    /// Members as `(key, value)` pairs, like iterating a `serde_json::Map`.
    #[inline]
    pub fn iter(self) -> impl Iterator<Item = (&'d str, JsonNode<'d>)> {
        self.members()
            .map(|member| (member.key.as_str(), member.value))
    }

    #[inline]
    pub fn keys(self) -> impl Iterator<Item = &'d str> {
        self.members().map(|member| member.key.as_str())
    }

    #[inline]
    pub fn values(self) -> impl Iterator<Item = JsonNode<'d>> {
        self.members().map(|member| member.value)
    }

    /// Value of `key`. Objects are small and contiguous, so a linear scan of
    /// key records beats hashing; unescaped keys compare source bytes.
    #[inline]
    pub fn get(self, key: &str) -> Option<JsonNode<'d>> {
        let doc = self.0.doc;
        if let Some(source) = doc.revision().contiguous() {
            return self.find_key(key, |range| &source.as_bytes()[range] == key.as_bytes());
        }
        self.find_split_key(key)
    }

    // Keys occur in source order. Take the directory once and advance only
    // when the next key is outside the current chunk.
    fn find_split_key(self, key: &str) -> Option<JsonNode<'d>> {
        let revision = self.0.doc.revision();
        revision.with_chunks(|chunks| {
            let mut chunk = "";
            let mut start = 0;
            self.find_key(key, |range| {
                while range.start >= start + chunk.len() {
                    start += chunk.len();
                    let Some(next) = chunks.next() else {
                        return key.is_empty();
                    };
                    chunk = next;
                }
                if range.end <= start + chunk.len() {
                    &chunk.as_bytes()[range.start - start..range.end - start] == key.as_bytes()
                } else {
                    revision.matches_at(range.start, key)
                }
            })
        })
    }

    fn find_key(
        self,
        key: &str,
        mut compare: impl FnMut(std::ops::Range<usize>) -> bool,
    ) -> Option<JsonNode<'d>> {
        let doc = self.0.doc;
        let mut next = self.0.id.0 + 1;
        let object = doc.raw(self.0.id);
        let end = object.data;
        let mut matches = |name: super::Node| {
            let name = name.shifted_key(doc.shift);
            if name.has(ESCAPED) {
                return doc.text_of(name) == key;
            }
            let range = super::string_range(name);
            range.len() == key.len() && compare(range)
        };
        // Two nodes per visible member proves there are no hidden names,
        // missing values or descendants. Scan at a fixed stride.
        if doc.is_flat(self.0.id.0) {
            let pairs = &doc.arena.nodes[next as usize..end as usize];
            let slot = pairs
                .as_chunks::<2>()
                .0
                .iter()
                .position(|pair| matches(pair[0]))?;
            return Some(JsonNode::new(doc, NodeId(next + 2 * slot as u32 + 1)));
        }
        while next < end {
            let (id, value) = (next as usize, next as usize + 1);
            next = doc.subtree_end(next + 1);
            let name = doc.arena.nodes[id];
            if matches(name)
                && !name.has(SHADOWED)
                && doc.arena.nodes[value].kind() != JsonKind::Missing
            {
                return Some(JsonNode::new(doc, NodeId(value as u32)));
            }
        }
        None
    }

    #[inline]
    pub fn contains_key(self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// Members in `JSON.parse` and `serde_json` order: a duplicated key keeps
    /// its first position and its last value. Equals [`Self::members`] for
    /// the (usual) objects without duplicates.
    pub fn entries(self) -> JsonEntries<'d> {
        if !self.0.doc.raw(self.0.id).has(DUPLICATES) {
            return JsonEntries(EntriesState::Members(self.members()));
        }
        JsonEntries(EntriesState::Ordered(
            self.0.doc,
            self.entry_ids().into_iter(),
        ))
    }

    /// The key of every member in one flat table, each at the first free slot
    /// from where its name falls. Zero is free: node 0 is the root, not a key.
    fn key_slots(self) -> Vec<u32> {
        let members = self.len();
        let mut slots = vec![0; (members + members / 2 + 1).next_power_of_two()];
        for member in self.members() {
            let mut slot = key_slot(member.key.as_str(), slots.len());
            while slots[slot] != 0 {
                slot = (slot + 1) & (slots.len() - 1);
            }
            slots[slot] = member.key.id().0;
        }
        slots
    }

    /// [`Self::get`] through the table of [`Self::key_slots`].
    fn find_slot(self, slots: &[u32], name: &str) -> Option<JsonNode<'d>> {
        let doc = self.0.doc;
        let mut slot = key_slot(name, slots.len());
        loop {
            let key = slots[slot];
            if key == 0 {
                return None;
            }
            if doc.text_of(doc.raw(NodeId(key))) == name {
                return Some(JsonNode::new(doc, NodeId(key + 1)));
            }
            slot = (slot + 1) & (slots.len() - 1);
        }
    }

    /// Only names still awaiting their last occurrence need a position.
    /// The common case of one duplicate in a huge object takes one slot.
    pub(super) fn entry_ids(self) -> Vec<(u32, u32)> {
        let mut ordered = Vec::with_capacity(self.len());
        let mut pending = std::collections::HashMap::new();
        for member in self.written_members() {
            if member.value.kind() == JsonKind::Missing {
                continue;
            }
            let key = member.key;
            let ids = (key.id().0, member.value.id().0);
            if self.0.doc.raw(key.id()).has(SHADOWED) {
                pending.entry(key.as_str()).or_insert_with(|| {
                    ordered.push(ids);
                    ordered.len() - 1
                });
            } else {
                if !pending.is_empty() {
                    if let Some(slot) = pending.remove(key.as_str()) {
                        ordered[slot].1 = ids.1;
                        continue;
                    }
                }
                ordered.push(ids);
            }
        }
        ordered
    }
}

/// Where `name` falls in a table of `slots`. Hashes all of it, so long names
/// with equal ends spread too.
#[inline]
fn key_slot(name: &str, slots: usize) -> usize {
    let mut hasher = salp_syntax::FastHasher::default();
    std::hash::Hasher::write(&mut hasher, name.as_bytes());
    let hash = std::hash::Hasher::finish(&hasher);
    (((hash >> 32) * slots as u64) >> 32) as usize
}

/// Finds many members of one object. Names are usually asked for in the order
/// the object has them; once too many are not, a table of its keys answers.
pub(super) struct MemberLookup<'d> {
    object: JsonObject<'d>,
    /// The members behind the last one found.
    ahead: JsonMembers<'d>,
    searches: u32,
    slots: Vec<u32>,
}

impl<'d> MemberLookup<'d> {
    /// Searches through the whole object before a table of its keys pays off.
    const SEARCHES: u32 = 12;

    pub(super) fn new(object: JsonObject<'d>) -> Self {
        Self {
            object,
            ahead: object.members(),
            searches: 0,
            slots: Vec::new(),
        }
    }

    /// [`JsonObject::get`].
    pub(super) fn get(&mut self, key: &str) -> Option<JsonNode<'d>> {
        if self.searches < Self::SEARCHES {
            let start = self.ahead.next;
            if let Some(member) = self.ahead.next().filter(|next| next.key.as_str() == key) {
                return Some(member.value);
            }
            self.searches += 1;
            let found = self.object.get(key);
            self.ahead.next = match found {
                Some(value) => value.doc.subtree_end(value.id.0),
                None => start,
            };
            return found;
        }
        if self.slots.is_empty() {
            self.slots = self.object.key_slots();
        }
        self.object.find_slot(&self.slots, key)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct JsonKey<'d> {
    node: JsonNode<'d>,
}

impl<'d> JsonKey<'d> {
    #[inline(always)]
    fn same_name(self, other: JsonKey<'_>) -> bool {
        let (a, b) = (self.node, other.node);
        same_text(a.doc, a.doc.raw(a.id), b.doc, b.doc.raw(b.id))
    }

    #[inline]
    pub fn as_str(self) -> &'d str {
        self.node.doc.text_of(self.node.doc.raw(self.node.id))
    }

    /// Pass the key to `visit`. An edited revision isn't joined for this, even
    /// if an edit split the key.
    #[inline]
    pub fn read<T>(self, visit: impl FnOnce(&str) -> T) -> T {
        self.node.read_text(visit).expect("key in its document")
    }

    /// Span of the quoted key, including quotes.
    #[inline]
    pub fn span(self) -> Span {
        self.node.span()
    }

    #[inline]
    pub fn id(self) -> NodeId {
        self.node.id
    }

    /// The key node itself, e.g. for its quoted source text.
    #[inline]
    pub fn node(self) -> JsonNode<'d> {
        self.node
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct JsonMember<'d> {
    pub key: JsonKey<'d>,
    pub value: JsonNode<'d>,
}

impl JsonMember<'_> {
    /// From the key's opening quote to the end of the value.
    pub fn span(&self) -> Span {
        let value = self.value.span();
        Span::new(self.key.span().start, value.end.max(self.key.span().end))
    }

    /// Whether this member is visible in the object (not shadowed and has a value).
    #[inline]
    pub(crate) fn is_visible(&self) -> bool {
        let key = self.key.node;
        !key.doc.raw(key.id).has(SHADOWED) && self.value.kind() != JsonKind::Missing
    }
}

#[derive(Clone)]
pub struct JsonMembers<'d> {
    doc: &'d JsonDocument,
    next: u32,
    end: u32,
    /// Also shadowed members and ones without a value.
    written: bool,
}

impl<'d> Iterator for JsonMembers<'d> {
    type Item = JsonMember<'d>;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        while self.next < self.end {
            let key = self.next;
            let value = key + 1;
            self.next = self.doc.subtree_end(value);
            let key_node = self.doc.arena.nodes[key as usize];
            let value_node = self.doc.arena.nodes[value as usize];
            if !self.written && (key_node.has(SHADOWED) || value_node.kind() == JsonKind::Missing) {
                continue;
            }
            return Some(JsonMember {
                key: JsonKey {
                    node: JsonNode::new(self.doc, NodeId(key)),
                },
                value: JsonNode::new(self.doc, NodeId(value)),
            });
        }
        None
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct JsonArray<'d>(JsonNode<'d>);

/// [`JsonObject::entries`]: members without the shadowed duplicates.
pub struct JsonEntries<'d>(EntriesState<'d>);

enum EntriesState<'d> {
    Members(JsonMembers<'d>),
    Ordered(&'d JsonDocument, std::vec::IntoIter<(u32, u32)>),
}

impl<'d> Iterator for JsonEntries<'d> {
    type Item = JsonMember<'d>;

    #[inline]
    fn next(&mut self) -> Option<JsonMember<'d>> {
        match &mut self.0 {
            EntriesState::Members(members) => members.next(),
            EntriesState::Ordered(doc, members) => members.next().map(|(key, value)| JsonMember {
                key: JsonKey {
                    node: JsonNode::new(doc, NodeId(key)),
                },
                value: JsonNode::new(doc, NodeId(value)),
            }),
        }
    }
}

impl<'d> JsonArray<'d> {
    #[inline]
    pub fn node(self) -> JsonNode<'d> {
        self.0
    }

    #[inline]
    pub fn len(self) -> usize {
        let count = self.0.doc.raw(self.0.id).count();
        if count < COUNT_SATURATED {
            count as usize
        } else {
            self.iter().count()
        }
    }

    #[inline]
    pub fn is_empty(self) -> bool {
        self.len() == 0
    }

    #[inline]
    pub fn iter(self) -> JsonElements<'d> {
        let doc = self.0.doc;
        JsonElements {
            doc,
            next: self.0.id.0 + 1,
            end: doc.raw(self.0.id).data,
        }
    }

    #[inline]
    pub fn get(self, index: usize) -> Option<JsonNode<'d>> {
        let root = self.0.doc.raw(self.0.id);
        let count = root.count();
        if count < COUNT_SATURATED {
            if index >= count as usize {
                return None;
            }
            // Every child takes at least one node. Equality proves there
            // are no descendants to skip, even with empty containers.
            let start = self.0.id.0 + 1;
            if root.data - start == count {
                return Some(JsonNode::new(self.0.doc, NodeId(start + index as u32)));
            }
        }
        self.iter().nth(index)
    }

    #[inline]
    pub fn first(self) -> Option<JsonNode<'d>> {
        self.iter().next()
    }

    #[inline]
    pub fn last(self) -> Option<JsonNode<'d>> {
        self.get(self.len().checked_sub(1)?)
    }
}

impl<'d> IntoIterator for JsonObject<'d> {
    type Item = (&'d str, JsonNode<'d>);
    type IntoIter = std::iter::Map<JsonMembers<'d>, fn(JsonMember<'d>) -> (&'d str, JsonNode<'d>)>;
    fn into_iter(self) -> Self::IntoIter {
        self.members()
            .map(|member| (member.key.as_str(), member.value))
    }
}

impl<'d> IntoIterator for JsonArray<'d> {
    type Item = JsonNode<'d>;
    type IntoIter = JsonElements<'d>;
    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

#[derive(Clone)]
pub struct JsonElements<'d> {
    doc: &'d JsonDocument,
    next: u32,
    end: u32,
}

impl<'d> Iterator for JsonElements<'d> {
    type Item = JsonNode<'d>;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        (self.next < self.end).then(|| {
            let id = self.next;
            self.next = self.doc.subtree_end(id);
            JsonNode::new(self.doc, NodeId(id))
        })
    }
}

/// Compare the members of two objects of equal length by name, queueing
/// containers. Objects usually list members in the same order (an edited
/// document keeps it), which pairs them in one pass; otherwise names are
/// looked up, through a sorted copy for large objects so this stays
/// `O(n log n)` instead of a scan per member.
fn same_members<'a, 'b>(
    a: JsonObject<'a>,
    b: JsonObject<'b>,
    pending: &mut Vec<(JsonNode<'a>, JsonNode<'b>)>,
) -> bool {
    let mut ours = a.members();
    let mut theirs = b.members();
    // Members before the first one out of order are paired for good: names of
    // visible members are distinct.
    let mut member = loop {
        let Some(x) = ours.next() else { return true };
        match theirs.next() {
            Some(y) if x.key.same_name(y.key) => {
                if !leaves_equal(x.value, y.value, pending) {
                    return false;
                }
            }
            _ => break x,
        }
    };
    let names = (b.len() > 16).then(|| b.key_slots());
    loop {
        let name = member.key.as_str();
        let value = match &names {
            Some(slots) => b.find_slot(slots, name),
            None => b.get(name),
        };
        if !value.is_some_and(|value| leaves_equal(member.value, value, pending)) {
            return false;
        }
        match ours.next() {
            Some(next) => member = next,
            None => return true,
        }
    }
}
