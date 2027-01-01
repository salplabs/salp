use salp_syntax::FastHasher;
use std::collections::BTreeMap;
use std::hash::BuildHasherDefault;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

/// Runtime values used by the Molang interpreter.
#[derive(Debug, Clone, PartialEq)]
pub enum MolangValue {
    Number(f64),
    String(String),
    Array(Vec<MolangValue>),
    Object(BTreeMap<String, MolangValue>),
    Null,
}

impl MolangValue {
    #[inline]
    pub fn number(&self) -> f64 {
        match self {
            Self::Number(value) => *value,
            Self::String(value) => value.parse().unwrap_or(0.0),
            Self::Array(_) | Self::Object(_) | Self::Null => 0.0,
        }
    }

    #[inline]
    pub(crate) fn truthy(&self) -> bool {
        self.number() != 0.0
    }
}

impl From<f64> for MolangValue {
    fn from(value: f64) -> Self {
        Self::Number(value)
    }
}

impl From<&str> for MolangValue {
    fn from(value: &str) -> Self {
        Self::String(value.into())
    }
}

impl From<String> for MolangValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<BTreeMap<String, MolangValue>> for MolangValue {
    fn from(value: BTreeMap<String, MolangValue>) -> Self {
        Self::Object(value)
    }
}

/// Host storage and external functions used while evaluating an expression.
pub trait MolangHost {
    fn get(&mut self, path: &[&str]) -> MolangValue;
    fn set(&mut self, path: &[&str], value: MolangValue);
    fn call(&mut self, path: &[&str], args: &[MolangValue]) -> MolangValue;

    /// Evaluate an expression on another entity. Hosts without an entity
    /// model report unsupported redirection instead of reading the host actor.
    fn redirect(
        &mut self,
        subject: MolangValue,
        _expression: crate::MolangNode<'_>,
    ) -> Result<MolangValue, String> {
        if matches!(subject, MolangValue::Null) {
            Ok(0.0.into())
        } else {
            Err("host does not support entity redirection".into())
        }
    }

    /// Read a path with its canonical dotted spelling prepared once. Hosts
    /// can avoid rebuilding keys; the default preserves existing adapters.
    /// The hint is advisory and may come from another host or map version;
    /// validate the indexed key before using it.
    fn get_prepared(
        &mut self,
        path: crate::Path<'_>,
        _joined: &str,
        _hint: &AtomicU32,
    ) -> MolangValue {
        self.get(&path.iter().collect::<smallvec::SmallVec<[&str; 4]>>())
    }
    /// Store a value, returning an error when a host safety limit is exceeded.
    fn try_set(&mut self, path: &[&str], value: MolangValue) -> Result<(), String> {
        self.set(path, value);
        Ok(())
    }

    fn set_prepared(
        &mut self,
        path: crate::Path<'_>,
        _joined: &str,
        _hint: &AtomicU32,
        value: MolangValue,
    ) {
        self.set(
            &path.iter().collect::<smallvec::SmallVec<[&str; 4]>>(),
            value,
        );
    }

    /// Store a value using a prepared path, reporting host safety violations.
    fn try_set_prepared(
        &mut self,
        path: crate::Path<'_>,
        joined: &str,
        hint: &AtomicU32,
        value: MolangValue,
    ) -> Result<(), String> {
        self.set_prepared(path, joined, hint, value);
        Ok(())
    }
}

/// Maximum nesting depth of structs created in [`MapHost`].
pub const MAX_STRUCT_DEPTH: usize = 32;
/// Maximum number of fields in a single struct created in [`MapHost`].
pub const MAX_STRUCT_WIDTH: usize = 256;

/// The values of a [`MapHost`] by key, in insertion order.
pub type MolangValues = indexmap::IndexMap<String, MolangValue, BuildHasherDefault<FastHasher>>;

/// Convenient in-memory host for tests and simple tools.
#[derive(Debug, Default, Clone)]
pub struct MapHost {
    values: MolangValues,
    /// Whether an object was ever stored. Until then a path only finds its
    /// own dotted key, never a member of a value stored under its root.
    has_objects: bool,
}

/// Up to this many values, comparing keys beats hashing one.
const MAX_SCANNED_VALUES: usize = 8;

impl MapHost {
    /// Store `value` under a dotted lowercase path, or an object under a root.
    pub fn insert(&mut self, key: impl Into<String>, value: impl Into<MolangValue>) {
        let value = self.noted(value.into());
        self.values.insert(key.into(), value);
    }
    /// The stored values by key, in insertion order.
    pub fn values(&self) -> &MolangValues {
        &self.values
    }
    /// Remove a value and keep the order of the others.
    pub fn remove(&mut self, key: &str) -> Option<MolangValue> {
        self.values.shift_remove(key)
    }

    /// Every value on its way into `values` passes here.
    fn noted(&mut self, value: MolangValue) -> MolangValue {
        self.has_objects |= matches!(value, MolangValue::Object(_));
        value
    }
    fn position(&self, key: &str) -> Option<usize> {
        if self.values.len() > MAX_SCANNED_VALUES {
            return self.values.get_index_of(key);
        }
        self.values.keys().position(|stored| stored == key)
    }
    /// Find the dotted key, trying the position it had before first.
    fn hinted(&self, joined: &str, hint: &AtomicU32) -> Option<usize> {
        let at = hint.load(Relaxed) as usize;
        if self
            .values
            .get_index(at)
            .is_some_and(|(key, _)| key == joined)
        {
            return Some(at);
        }
        let at = self.position(joined)?;
        hint.store(at as u32, Relaxed);
        Some(at)
    }
    /// Follow a path, which has no key of its own, through the object under
    /// its root.
    fn member<'a>(&self, mut segments: impl Iterator<Item = &'a str>) -> MolangValue {
        if !self.has_objects {
            return MolangValue::Null;
        }
        let Some(root) = segments.next().and_then(|root| self.position(root)) else {
            return MolangValue::Null;
        };
        let mut value = &self.values[root];
        for segment in segments {
            value = match value {
                MolangValue::Object(object) => match object.get(segment) {
                    Some(value) => value,
                    None => return MolangValue::Null,
                },
                _ => return MolangValue::Null,
            };
        }
        value.clone()
    }
    /// Create the objects a path without a key of its own leads through, so
    /// `v.created.value = 3` stores `v` -> `created` -> `value`.
    fn try_create(&mut self, path: &[&str], value: MolangValue) -> Result<(), String> {
        let Some((root, members)) = path.split_first() else {
            return Ok(());
        };
        let value_depth = object_depth(&value);
        if members.len().saturating_add(value_depth) > MAX_STRUCT_DEPTH {
            return Err(format!(
                "Molang struct exceeds maximum depth of {MAX_STRUCT_DEPTH}"
            ));
        }
        if members.is_empty() {
            self.insert(*root, value);
            return Ok(());
        }
        self.has_objects = true;
        let at = self.position(root).unwrap_or_else(|| {
            self.values
                .insert_full((*root).to_owned(), MolangValue::Object(BTreeMap::new()))
                .0
        });
        set_nested(&mut self.values[at], members, value)
    }
}

impl<K: Into<String>, V: Into<MolangValue>> FromIterator<(K, V)> for MapHost {
    fn from_iter<T: IntoIterator<Item = (K, V)>>(values: T) -> Self {
        let mut host = Self::default();
        for (key, value) in values {
            host.insert(key, value);
        }
        host
    }
}

impl MolangHost for MapHost {
    fn get(&mut self, path: &[&str]) -> MolangValue {
        match self.position(joined_path(path).as_str()) {
            Some(at) => self.values[at].clone(),
            None => self.member(path.iter().copied()),
        }
    }
    fn get_prepared(
        &mut self,
        path: crate::Path<'_>,
        joined: &str,
        hint: &AtomicU32,
    ) -> MolangValue {
        match self.hinted(joined, hint) {
            Some(at) => self.values[at].clone(),
            None => self.member(path.iter()),
        }
    }
    fn set(&mut self, path: &[&str], value: MolangValue) {
        let _ = self.try_set(path, value);
    }
    fn try_set(&mut self, path: &[&str], value: MolangValue) -> Result<(), String> {
        // A value under the full dotted key keeps being stored there.
        match self.position(joined_path(path).as_str()) {
            Some(at) => {
                if path
                    .len()
                    .saturating_sub(1)
                    .saturating_add(object_depth(&value))
                    > MAX_STRUCT_DEPTH
                {
                    return Err(format!(
                        "Molang struct exceeds maximum depth of {MAX_STRUCT_DEPTH}"
                    ));
                }
                self.values[at] = self.noted(value);
                Ok(())
            }
            None => self.try_create(path, value),
        }
    }
    fn set_prepared(
        &mut self,
        path: crate::Path<'_>,
        joined: &str,
        hint: &AtomicU32,
        value: MolangValue,
    ) {
        let _ = self.try_set_prepared(path, joined, hint, value);
    }
    fn try_set_prepared(
        &mut self,
        path: crate::Path<'_>,
        joined: &str,
        hint: &AtomicU32,
        value: MolangValue,
    ) -> Result<(), String> {
        match self.hinted(joined, hint) {
            Some(at) => {
                if path
                    .len()
                    .saturating_sub(1)
                    .saturating_add(object_depth(&value))
                    > MAX_STRUCT_DEPTH
                {
                    return Err(format!(
                        "Molang struct exceeds maximum depth of {MAX_STRUCT_DEPTH}"
                    ));
                }
                self.values[at] = self.noted(value);
                Ok(())
            }
            None => self.try_create(
                &path.iter().collect::<smallvec::SmallVec<[&str; 4]>>(),
                value,
            ),
        }
    }

    fn call(&mut self, _path: &[&str], _args: &[MolangValue]) -> MolangValue {
        MolangValue::Null
    }
}

fn object_depth(value: &MolangValue) -> usize {
    let MolangValue::Object(root) = value else {
        return 0;
    };
    let mut max_depth = 1usize;
    let mut stack: smallvec::SmallVec<[(&BTreeMap<String, MolangValue>, usize); 8]> =
        smallvec::smallvec![(root, 1)];
    while let Some((object, depth)) = stack.pop() {
        for child in object.values() {
            if let MolangValue::Object(nested) = child {
                let next = depth + 1;
                if next > max_depth {
                    max_depth = next;
                }
                if next > MAX_STRUCT_DEPTH {
                    return next;
                }
                stack.push((nested, next));
            }
        }
    }
    max_depth
}

fn set_nested(
    mut current: &mut MolangValue,
    path: &[&str],
    value: MolangValue,
) -> Result<(), String> {
    for segment in path {
        if !matches!(current, MolangValue::Object(_)) {
            *current = MolangValue::Object(BTreeMap::new());
        }
        let MolangValue::Object(object) = current else {
            unreachable!()
        };
        if !object.contains_key(*segment) && object.len() >= MAX_STRUCT_WIDTH {
            return Err(format!(
                "Molang struct exceeds maximum width of {MAX_STRUCT_WIDTH} fields"
            ));
        }
        current = object
            .entry((*segment).to_owned())
            .or_insert_with(|| MolangValue::Object(BTreeMap::new()));
    }
    *current = value;
    Ok(())
}

/// A path's dotted spelling, borrowed or built without the heap when short.
pub(crate) enum JoinedPath<'a> {
    Source(&'a str),
    Inline(smallvec::SmallVec<[u8; 64]>),
    Heap(String),
}
impl JoinedPath<'_> {
    pub(crate) fn as_str(&self) -> &str {
        match self {
            Self::Source(text) => text,
            Self::Inline(bytes) => {
                // SAFETY: joined_path only concatenates valid str segments
                // and ASCII dots; it never truncates a segment.
                unsafe { std::str::from_utf8_unchecked(bytes) }
            }
            Self::Heap(text) => text,
        }
    }
}
impl<'a> crate::Path<'a> {
    pub(crate) fn dotted(self) -> JoinedPath<'a> {
        self.dotted_source().map_or_else(
            || joined_path(&self.iter().collect::<smallvec::SmallVec<[&str; 4]>>()),
            JoinedPath::Source,
        )
    }
}
pub(crate) fn joined_path(path: &[&str]) -> JoinedPath<'static> {
    let length = path.iter().map(|part| part.len()).sum::<usize>() + path.len().saturating_sub(1);
    // Preserve the standard library's single-allocation join for long paths.
    if length > 64 {
        return JoinedPath::Heap(path.join("."));
    }
    let mut bytes = smallvec::SmallVec::new();
    for (index, segment) in path.iter().enumerate() {
        if index != 0 {
            bytes.push(b'.');
        }
        bytes.extend_from_slice(segment.as_bytes());
    }
    JoinedPath::Inline(bytes)
}

/// Format a decimal index into `buf` without heap allocation.
pub(crate) fn write_usize_key(index: usize, buf: &mut [u8; 20]) -> &str {
    let mut n = index;
    let mut end = buf.len();
    loop {
        end -= 1;
        buf[end] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    std::str::from_utf8(&buf[end..]).expect("ascii digits")
}
