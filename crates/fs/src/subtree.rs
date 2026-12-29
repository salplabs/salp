//! Paths at or below a root, answered from [`PathKey`] order.
//!
//! Keys order bytewise with `/` lowest, so a root's descendants directly
//! follow the root and precede any name-prefixed sibling (`a/b` < `a-b`).
//! Whether an ordered collection holds anything under a root is then one
//! probe at the root's position, not a scan.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound;

use crate::path_key::{PathKey, PathStr};

/// Whether canonical `path` is `root` or lies below it. The empty root is the
/// project root and holds every path.
pub fn is_within(path: &str, root: &str) -> bool {
    root.is_empty()
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.is_empty() || root.ends_with('/') || rest.starts_with('/'))
}

/// Whether canonical `path` lies strictly below `root`.
pub fn is_below(path: &str, root: &str) -> bool {
    path != root && is_within(path, root)
}

/// Whether any of `sorted`, in [`PathKey`] order by `key`, is within `root`.
pub fn any_within_sorted<'a, T>(sorted: &[T], key: impl Fn(&T) -> &'a str, root: &str) -> bool {
    let start = sorted.partition_point(|item| PathStr::new(key(item)) < PathStr::new(root));
    sorted
        .get(start)
        .is_some_and(|item| is_within(key(item), root))
}

/// Remove a contiguous run in O(log n + removed) amortized time, without
/// allocating keys or walking the rest of the map. Count first so extraction
/// stops *before* the first sibling, even for volume roots and arbitrary names.
pub fn remove_subtree<V>(map: &mut BTreeMap<PathKey, V>, root: &PathKey) {
    if root.as_str().is_empty() {
        map.clear();
        return;
    }
    let bounds = (Bound::Included(root), Bound::Unbounded);
    let count = map
        .range::<PathKey, _>(bounds)
        .take_while(|(path, _)| is_within(path.as_str(), root.as_str()))
        .count();
    if count != 0 {
        map.extract_if(bounds, |_, _| true)
            .take(count)
            .for_each(drop);
    }
}

/// Subtree probes on ordered collections of [`PathKey`]s. Roots are canonical.
pub trait PathSubtreeExt {
    /// The first key at or after `root`, in a range that starts there.
    fn first_from(&self, root: &str, inclusive: bool) -> Option<&PathKey>;

    /// Whether any key is `root` or lies below it.
    fn any_within(&self, root: &str) -> bool {
        self.first_from(root, true)
            .is_some_and(|key| is_within(key.as_str(), root))
    }

    /// Whether any key lies strictly below `root`.
    fn any_below(&self, root: &str) -> bool {
        self.first_from(root, false)
            .is_some_and(|key| is_below(key.as_str(), root))
    }
}

fn from(root: &str, inclusive: bool) -> (Bound<&PathStr>, Bound<&PathStr>) {
    let root = PathStr::new(root);
    let start = if inclusive {
        Bound::Included(root)
    } else {
        Bound::Excluded(root)
    };
    (start, Bound::Unbounded)
}

impl<V> PathSubtreeExt for BTreeMap<PathKey, V> {
    fn first_from(&self, root: &str, inclusive: bool) -> Option<&PathKey> {
        self.range::<PathStr, _>(from(root, inclusive))
            .next()
            .map(|(key, _)| key)
    }
}

impl PathSubtreeExt for BTreeSet<PathKey> {
    fn first_from(&self, root: &str, inclusive: bool) -> Option<&PathKey> {
        self.range::<PathStr, _>(from(root, inclusive)).next()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removal_matches_component_filter_including_name_prefixed_siblings() {
        let paths = [
            "",
            "BP",
            "BP/a",
            "BP/a/b",
            "BP/a-b",
            "BP/a.b",
            "BP/A",
            "BP/ä",
            "BP/ä/🌍",
            "BP-old",
            "BPx",
            "/x",
            "C:/",
            "C:/p",
            "//server/share/a",
            "//server/share-b",
        ];
        let all = paths
            .into_iter()
            .map(|p| (PathKey::new(p), ()))
            .collect::<BTreeMap<_, _>>();
        for root in paths
            .into_iter()
            .chain(["none", "/", "//server/share/", "BP/./a/"])
        {
            let root = PathKey::new(root);
            let mut expected = all.clone();
            expected.retain(|p, _| !is_within(p.as_str(), root.as_str()));
            let mut actual = all.clone();
            remove_subtree(&mut actual, &root);
            assert_eq!(actual, expected, "{root}");
        }
    }

    #[test]
    fn roots_hold_themselves_and_their_descendants_only() {
        for (path, root, within, below) in [
            ("BP", "BP", true, false),
            ("BP/a.json", "BP", true, true),
            ("BP-old/a.json", "BP", false, false),
            ("BPx", "BP", false, false),
            ("RP/a.json", "BP", false, false),
            ("BP/a.json", "", true, true),
            ("", "", true, false),
        ] {
            assert_eq!(is_within(path, root), within, "{path} within {root}");
            assert_eq!(is_below(path, root), below, "{path} below {root}");
        }
    }

    #[test]
    fn volume_roots_include_descendants_without_an_extra_separator() {
        for root in ["/", "C:/", "//server/share/"] {
            let child = format!("{root}packs");
            assert!(is_within(&child, root), "{root}");
            assert!(is_below(&child, root));
            assert!(!is_below(root, root));
            let set = BTreeSet::from([PathKey::new(&child)]);
            assert!(set.any_within(root));
            assert!(set.any_below(root));
        }
    }

    #[test]
    fn ordered_probes_skip_name_prefixed_siblings() {
        let set = ["a-b/c", "a.json", "b"]
            .into_iter()
            .map(PathKey::from)
            .collect::<BTreeSet<_>>();
        assert!(!set.any_within("a"));
        assert!(set.any_within("a-b"));
        assert!(set.any_below("a-b"));
        assert!(set.any_within("b") && !set.any_below("b"));
        assert!(set.any_within("") && set.any_below(""));
        assert!(!BTreeSet::<PathKey>::new().any_within(""));

        let map = set
            .iter()
            .cloned()
            .map(|key| (key, ()))
            .collect::<BTreeMap<_, _>>();
        assert_eq!(map.any_within("a"), set.any_within("a"));
        assert_eq!(map.any_below("a-b"), set.any_below("a-b"));

        let sorted = set.iter().map(|key| key.as_str()).collect::<Vec<_>>();
        for root in ["a", "a-b", "b", "", "c"] {
            assert_eq!(
                any_within_sorted(&sorted, |path| *path, root),
                set.any_within(root),
                "{root}"
            );
        }
    }
}
