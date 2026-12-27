//! Cheap-to-compare project path keys.
//!
//! `camino::Utf8PathBuf` orders and compares by walking path components, which
//! costs tens of nanoseconds per comparison and dominates ordered-map lookups
//! in the build pipeline. Project paths are slash-normalized by convention, so
//! [`PathKey`] canonicalizes once at construction and then orders, compares and
//! hashes the raw bytes. `/` sorts below every other byte, which reproduces the
//! component order of `Utf8Path` for ordinary relative and absolute paths
//! (`a/b` < `a-b`, `a` < `a/b`).
//!
//! Canonical form: forward slashes, no empty or `.` segments outside Windows
//! prefixes, no trailing slash except at roots. Windows prefixes and drive roots
//! are preserved on every platform. `..` segments sort as ordinary names.

use std::borrow::{Borrow, Cow};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::hash::{Hash, Hasher};
use std::ops::Deref;

use camino::{Utf8Path, Utf8PathBuf};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Prefix boundary in slash-normalized text, independent of the host platform.
fn windows_prefix_len(path: &str) -> usize {
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return 2;
    }
    let (start, components) = if path.starts_with("//?/UNC/") {
        (8, 2)
    } else if path.starts_with("//?/") || path.starts_with("//./") {
        (4, 1)
    } else if path.starts_with("//") && !path.starts_with("///") {
        (2, 2)
    } else {
        return 0;
    };
    let mut end = start;
    for index in 0..components {
        let segment = path[end..].split('/').next().unwrap_or_default();
        if segment.is_empty() || segment == "." || segment == ".." {
            return 0;
        }
        end += segment.len();
        if index + 1 < components {
            if end == path.len() {
                return 0;
            }
            end += 1;
        }
    }
    end
}

pub(crate) fn is_canonical(path: &str) -> bool {
    // A prefix may contain repeated slashes or the device namespace's `.`.
    // Backslashes still need normalization, including those inside a prefix.
    let prefix_len = windows_prefix_len(path);
    if path[..prefix_len].contains('\\') {
        return false;
    }
    let bytes = &path.as_bytes()[prefix_len..];
    if bytes.len() <= 1 {
        // "", "/" and single-character names are canonical, and so is "."
        // without a prefix. `\\` is not.
        return bytes != b"\\" && (prefix_len == 0 || bytes != b".");
    }
    if bytes[bytes.len() - 1] == b'/' {
        return false;
    }
    let mut previous = 0u8;
    for (index, &byte) in bytes.iter().enumerate() {
        match byte {
            b'\\' => return false,
            b'/' if previous == b'/' => return false,
            // A `.` segment: preceded by a separator (or start) and followed by one (or end).
            b'.' if (index == 0 || previous == b'/')
                && (index + 1 == bytes.len() || bytes[index + 1] == b'/') =>
            {
                return false
            }
            _ => {}
        }
        previous = byte;
    }
    true
}

fn canonicalize(path: &str) -> String {
    let normalized = if path.contains('\\') {
        Cow::Owned(path.replace('\\', "/"))
    } else {
        Cow::Borrowed(path)
    };
    // `./C:/x` names the drive as well, so that a key's text gives the key again.
    let mut normalized = normalized.as_ref();
    while let Some(rest) = normalized.strip_prefix("./") {
        // A leading dot keeps repeated separators relative.
        normalized = rest.trim_start_matches('/');
    }
    let prefix_len = windows_prefix_len(normalized);
    let (prefix, rest) = normalized.split_at(prefix_len);
    let rooted = rest.starts_with('/');
    let mut out = String::with_capacity(path.len());
    out.push_str(prefix);
    if rooted {
        out.push('/');
    }
    for segment in rest.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if out.len() > prefix_len && !out.ends_with('/') {
            out.push('/');
        }
        out.push_str(segment);
    }
    if out.is_empty() && !path.is_empty() {
        out.push('.');
    }
    out
}

/// Canonical text for `path`, borrowing when it already is canonical.
pub fn canonical_path_str(path: &str) -> Cow<'_, str> {
    if is_canonical(path) {
        Cow::Borrowed(path)
    } else {
        Cow::Owned(canonicalize(path))
    }
}

#[inline]
fn byte_rank(byte: u8) -> u16 {
    if byte == b'/' {
        0
    } else {
        u16::from(byte) + 1
    }
}

fn cmp_canonical(left: &[u8], right: &[u8]) -> Ordering {
    match first_mismatch(left, right) {
        Some(index) => byte_rank(left[index]).cmp(&byte_rank(right[index])),
        None => left.len().cmp(&right.len()),
    }
}

/// Index of the first differing byte within the shorter length. Keys in one
/// map share long directory prefixes, so equal 8-byte words are skipped whole.
#[inline]
fn first_mismatch(left: &[u8], right: &[u8]) -> Option<usize> {
    let shared = left.len().min(right.len());
    let mut index = 0;
    while index + 8 <= shared {
        let word =
            |bytes: &[u8]| u64::from_le_bytes(bytes[index..index + 8].try_into().expect("8 bytes"));
        let difference = word(left) ^ word(right);
        if difference != 0 {
            return Some(index + difference.trailing_zeros() as usize / 8);
        }
        index += 8;
    }
    (index..shared).find(|&index| left[index] != right[index])
}

/// Borrowed canonical path text; the lookup form of [`PathKey`].
#[repr(transparent)]
pub struct PathStr(str);

impl PathStr {
    /// `text` must already be canonical; see [`canonical_path_str`].
    pub fn new(text: &str) -> &Self {
        debug_assert!(is_canonical(text), "non-canonical path key {text:?}");
        Self::new_unchecked(text)
    }

    /// Borrow a string already known to be canonical (such as inside [`PathKey`]).
    #[inline]
    pub(crate) fn new_unchecked(text: &str) -> &Self {
        // SAFETY: `PathStr` is `repr(transparent)` over `str`.
        unsafe { &*(text as *const str as *const PathStr) }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl PartialEq for PathStr {
    fn eq(&self, other: &Self) -> bool {
        self.0 == other.0
    }
}
impl Eq for PathStr {}
impl PartialOrd for PathStr {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for PathStr {
    fn cmp(&self, other: &Self) -> Ordering {
        cmp_canonical(self.0.as_bytes(), other.0.as_bytes())
    }
}
impl Hash for PathStr {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.hash(state);
    }
}
impl fmt::Debug for PathStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.0, f)
    }
}

/// Owned canonical project path used as an ordered or hashed map key.
#[derive(Clone, Default)]
pub struct PathKey(Utf8PathBuf);

impl PathKey {
    pub fn new(path: impl AsRef<str>) -> Self {
        Self(Utf8PathBuf::from(
            canonical_path_str(path.as_ref()).into_owned(),
        ))
    }

    /// `path` must already be canonical, as text from a [`crate::PathTable`] is.
    pub(crate) fn from_canonical(path: &str) -> Self {
        debug_assert!(is_canonical(path), "{path}");
        Self(Utf8PathBuf::from(path))
    }

    #[inline]
    pub fn as_path_str(&self) -> &PathStr {
        PathStr::new_unchecked(self.0.as_str())
    }

    pub fn into_path_buf(self) -> Utf8PathBuf {
        self.0
    }
}

impl Deref for PathKey {
    type Target = Utf8PathBuf;
    fn deref(&self) -> &Utf8PathBuf {
        &self.0
    }
}

impl AsRef<Utf8Path> for PathKey {
    fn as_ref(&self) -> &Utf8Path {
        self.0.as_path()
    }
}

impl Borrow<PathStr> for PathKey {
    fn borrow(&self) -> &PathStr {
        self.as_path_str()
    }
}

impl From<Utf8PathBuf> for PathKey {
    fn from(path: Utf8PathBuf) -> Self {
        if is_canonical(path.as_str()) {
            Self(path)
        } else {
            Self(Utf8PathBuf::from(canonicalize(path.as_str())))
        }
    }
}
impl From<&Utf8Path> for PathKey {
    fn from(path: &Utf8Path) -> Self {
        Self::new(path.as_str())
    }
}
impl From<&Utf8PathBuf> for PathKey {
    fn from(path: &Utf8PathBuf) -> Self {
        Self::new(path.as_str())
    }
}
impl From<&str> for PathKey {
    fn from(path: &str) -> Self {
        Self::new(path)
    }
}
impl From<String> for PathKey {
    fn from(path: String) -> Self {
        Utf8PathBuf::from(path).into()
    }
}
impl From<PathKey> for Utf8PathBuf {
    fn from(key: PathKey) -> Self {
        key.0
    }
}

impl PartialEq for PathKey {
    fn eq(&self, other: &Self) -> bool {
        self.0.as_str() == other.0.as_str()
    }
}
impl Eq for PathKey {}
impl PartialOrd for PathKey {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for PathKey {
    fn cmp(&self, other: &Self) -> Ordering {
        cmp_canonical(self.0.as_str().as_bytes(), other.0.as_str().as_bytes())
    }
}
impl Hash for PathKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        // Must match `PathStr::hash` for `Borrow` lookups.
        self.0.as_str().hash(state);
    }
}
impl fmt::Debug for PathKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.0, f)
    }
}
impl fmt::Display for PathKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.0, f)
    }
}
impl Serialize for PathKey {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.0.as_str())
    }
}
impl<'de> Deserialize<'de> for PathKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

/// Path-addressed lookups on `BTreeMap<PathKey, V>`.
pub trait PathMapExt<V> {
    fn get_path(&self, path: &Utf8Path) -> Option<&V>;
    fn get_path_mut(&mut self, path: &Utf8Path) -> Option<&mut V>;
    fn contains_path(&self, path: &Utf8Path) -> bool;
    fn remove_path(&mut self, path: &Utf8Path) -> Option<V>;
}

impl<V> PathMapExt<V> for BTreeMap<PathKey, V> {
    fn get_path(&self, path: &Utf8Path) -> Option<&V> {
        self.get(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn get_path_mut(&mut self, path: &Utf8Path) -> Option<&mut V> {
        self.get_mut(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn contains_path(&self, path: &Utf8Path) -> bool {
        self.contains_key(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn remove_path(&mut self, path: &Utf8Path) -> Option<V> {
        self.remove(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
}

impl<V> PathMapExt<V> for HashMap<PathKey, V> {
    fn get_path(&self, path: &Utf8Path) -> Option<&V> {
        self.get(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn get_path_mut(&mut self, path: &Utf8Path) -> Option<&mut V> {
        self.get_mut(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn contains_path(&self, path: &Utf8Path) -> bool {
        self.contains_key(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn remove_path(&mut self, path: &Utf8Path) -> Option<V> {
        self.remove(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
}

/// Path-addressed lookups on `BTreeSet<PathKey>`.
pub trait PathSetExt {
    fn contains_path(&self, path: &Utf8Path) -> bool;
    fn remove_path(&mut self, path: &Utf8Path) -> bool;
}

impl PathSetExt for BTreeSet<PathKey> {
    fn contains_path(&self, path: &Utf8Path) -> bool {
        self.contains(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
    fn remove_path(&mut self, path: &Utf8Path) -> bool {
        self.remove(PathStr::new_unchecked(&canonical_path_str(path.as_str())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lcg(seed: &mut u64) -> u64 {
        *seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        *seed >> 33
    }

    fn random_path(seed: &mut u64) -> String {
        const NAMES: [&str; 12] = [
            "a", "ab", "a-b", "a.b", "a_b", "b", "B", "BP", "entities", "e1", "e10", "x y",
        ];
        let depth = 1 + (lcg(seed) % 4) as usize;
        let mut path = String::new();
        if lcg(seed).is_multiple_of(6) {
            path.push('/');
        }
        for index in 0..depth {
            if index > 0 {
                path.push('/');
            }
            path.push_str(NAMES[(lcg(seed) % NAMES.len() as u64) as usize]);
        }
        path
    }

    #[test]
    fn mismatches_are_found_at_every_offset_around_word_boundaries() {
        let base = b"BP/entities/entity-0123456789/abcdef.json";
        for length in 0..=base.len() {
            let left = &base[..length];
            assert_eq!(first_mismatch(left, left), None);
            assert_eq!(first_mismatch(left, base), None);
            for index in 0..length {
                for replacement in *b"/-z" {
                    let mut right = left.to_vec();
                    if right[index] == replacement {
                        continue;
                    }
                    right[index] = replacement;
                    assert_eq!(first_mismatch(left, &right), Some(index));
                    assert_eq!(
                        cmp_canonical(left, &right),
                        byte_rank(left[index]).cmp(&byte_rank(replacement)),
                    );
                }
            }
        }
    }

    #[test]
    fn order_and_equality_match_component_semantics_for_ordinary_paths() {
        let mut seed = 0x5eed;
        let paths: Vec<String> = (0..400).map(|_| random_path(&mut seed)).collect();
        for left in &paths {
            for right in &paths {
                let expected = Utf8Path::new(left).cmp(Utf8Path::new(right));
                assert_eq!(
                    PathKey::new(left).cmp(&PathKey::new(right)),
                    expected,
                    "{left:?} vs {right:?}"
                );
                assert_eq!(
                    PathKey::new(left) == PathKey::new(right),
                    Utf8Path::new(left) == Utf8Path::new(right)
                );
            }
        }
    }

    #[test]
    fn canonicalization_is_idempotent_and_always_canonical() {
        let mut seed = 0xfeed;
        const PIECES: [&str; 11] = ["a", "b", ".", "..", "", "x.y", "\\", "//", "c d", "C:", "?"];
        for _ in 0..2000 {
            let mut path = String::new();
            for _ in 0..(1 + lcg(&mut seed) % 7) {
                path.push_str(PIECES[(lcg(&mut seed) % PIECES.len() as u64) as usize]);
                if lcg(&mut seed).is_multiple_of(2) {
                    path.push('/');
                }
            }
            let once = PathKey::new(&path);
            assert!(
                is_canonical(once.as_str()),
                "{path:?} -> {:?}",
                once.as_str()
            );
            assert_eq!(
                PathKey::new(once.as_str()).as_str(),
                once.as_str(),
                "{path:?}"
            );
        }
    }

    #[test]
    fn siblings_sort_like_components() {
        let mut keys: Vec<PathKey> = ["a-b", "a/b", "a.json", "a", "a/b/c", "ab"]
            .into_iter()
            .map(PathKey::new)
            .collect();
        keys.sort();
        let sorted: Vec<&str> = keys.iter().map(|k| k.as_str()).collect();
        let mut expected = vec!["a-b", "a/b", "a.json", "a", "a/b/c", "ab"];
        expected.sort_by(|l, r| Utf8Path::new(l).cmp(Utf8Path::new(r)));
        assert_eq!(sorted, expected);
    }

    #[test]
    fn construction_canonicalizes_equivalent_spellings() {
        for spelling in ["a/b", "a//b", "a/./b", "./a/b", "a/b/", "a\\b", "a\\.\\b\\"] {
            assert_eq!(PathKey::new(spelling).as_str(), "a/b", "{spelling:?}");
        }
        assert_eq!(PathKey::new("/a//b/").as_str(), "/a/b");
        assert_eq!(PathKey::new("/").as_str(), "/");
        assert_eq!(PathKey::new(".").as_str(), ".");
        assert_eq!(PathKey::new("./").as_str(), ".");
        assert_eq!(PathKey::new("").as_str(), "");
        assert_eq!(PathKey::new("a/../b").as_str(), "a/../b");
        assert!(matches!(canonical_path_str("a/b"), Cow::Borrowed(_)));
    }

    #[test]
    fn windows_prefixes_and_roots_survive_canonicalization() {
        for (input, expected) in [
            ("//server/share/BP/a.json", "//server/share/BP/a.json"),
            (r"\\server\share\BP\a.json", "//server/share/BP/a.json"),
            ("//server/share//BP/./a.json/", "//server/share/BP/a.json"),
            ("//server/share", "//server/share"),
            (r"\\server\share\", "//server/share/"),
            ("C:/", "C:/"),
            (r"C:\", "C:/"),
            ("C://./", "C:/"),
            ("C:/BP/./a.json/", "C:/BP/a.json"),
            ("C:", "C:"),
            ("C:BP/./a.json", "C:BP/a.json"),
            ("C:./BP/a.json", "C:BP/a.json"),
            ("C:.", "C:"),
            ("C:./", "C:"),
            ("./C:./x", "C:x"),
            (".//C:./x", "C:x"),
            (".///./C:./x", "C:x"),
            (".//BP/./x", "BP/x"),
            ("././C:/x/", "C:/x"),
            (r"\\?\C:\", "//?/C:/"),
            (
                r"\\?\UNC\server\share\BP\a.json",
                "//?/UNC/server/share/BP/a.json",
            ),
            (r"\\.\pipe\salp", "//./pipe/salp"),
        ] {
            let key = PathKey::new(input);
            assert_eq!(key.as_str(), expected, "{input:?}");
            assert_eq!(PathKey::from(Utf8PathBuf::from(input)), key);
            assert_eq!(key.clone().into_path_buf().as_str(), expected);
            assert!(matches!(canonical_path_str(expected), Cow::Borrowed(_)));
            assert_eq!(PathKey::new(key.as_str()), key);
            let encoded = serde_json::to_string(&key).unwrap();
            assert_eq!(serde_json::from_str::<PathKey>(&encoded).unwrap(), key);
        }
    }

    #[test]
    fn windows_paths_do_not_alias_local_or_drive_relative_paths() {
        let mut map = BTreeMap::from([
            (PathKey::new("//server/share/BP/a.json"), 1),
            (PathKey::new("/server/share/BP/a.json"), 2),
            (PathKey::new("C:/"), 3),
            (PathKey::new("C:"), 4),
        ]);
        assert_eq!(map.len(), 4);
        assert_eq!(
            map.get_path(Utf8Path::new(r"\\server\share\BP\a.json")),
            Some(&1)
        );
        assert_eq!(
            map.remove_path(Utf8Path::new("/server/share/BP/a.json")),
            Some(2)
        );
        assert_eq!(
            map.get_path(Utf8Path::new("//server/share/BP/a.json")),
            Some(&1)
        );
        assert_eq!(map.get_path(Utf8Path::new(r"C:\")), Some(&3));
        assert_eq!(map.get_path(Utf8Path::new("C:")), Some(&4));
    }

    #[cfg(windows)]
    #[test]
    fn windows_components_preserve_prefixes_and_absolute_paths() {
        for input in [
            r"C:\",
            r"C:\BP\a.json",
            r"C:BP\a.json",
            r"\\server\share\BP\a.json",
        ] {
            let original = Utf8Path::new(input);
            let key = PathKey::new(input);
            assert_eq!(key.is_absolute(), original.is_absolute(), "{input:?}");
            assert_eq!(
                key.components().collect::<Vec<_>>(),
                original.components().collect::<Vec<_>>(),
                "{input:?}"
            );
        }
    }

    #[test]
    fn map_lookups_accept_any_spelling_without_allocating_keys() {
        let mut map: BTreeMap<PathKey, u32> = BTreeMap::new();
        map.insert(PathKey::new("BP/entities/zombie.json"), 1);
        map.insert(PathKey::new("BP/entities-old/zombie.json"), 2);
        assert_eq!(
            map.get_path(Utf8Path::new("BP/entities/zombie.json")),
            Some(&1)
        );
        assert_eq!(
            map.get_path(Utf8Path::new("BP//entities/./zombie.json")),
            Some(&1)
        );
        assert!(map.contains_path(Utf8Path::new("BP/entities-old/zombie.json")));
        *map.get_path_mut(Utf8Path::new("BP/entities/zombie.json"))
            .unwrap() = 9;
        assert_eq!(
            map.remove_path(Utf8Path::new("BP/entities/zombie.json")),
            Some(9)
        );
        assert!(!map.contains_path(Utf8Path::new("BP/entities/zombie.json")));
        let mut set: BTreeSet<PathKey> = BTreeSet::new();
        set.insert("a/b".into());
        assert!(set.contains_path(Utf8Path::new("a//b")));
        assert!(set.remove_path(Utf8Path::new("a/b")));
    }

    #[test]
    fn serde_round_trips_as_a_plain_string() {
        let key = PathKey::new("BP/a.json");
        assert_eq!(serde_json::to_string(&key).unwrap(), "\"BP/a.json\"");
        let back: PathKey = serde_json::from_str("\"BP\\\\a.json\"").unwrap();
        assert_eq!(back, key);
    }

    #[test]
    fn hash_matches_between_key_and_borrowed_form() {
        use std::collections::HashMap;
        let mut map: HashMap<PathKey, u8> = HashMap::new();
        map.insert(PathKey::new("a/b"), 7);
        assert_eq!(map.get(PathStr::new("a/b")), Some(&7));
    }
}
