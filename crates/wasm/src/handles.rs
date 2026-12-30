//! Invalidate File System Access handles by their spelling in the project.
use std::collections::BTreeMap;
use std::ops::Bound::{Included, Unbounded};

pub(super) fn forget_subtree<T>(handles: &mut BTreeMap<String, T>, path: &str) {
    handles.remove(path);
    if handles.is_empty() {
        return;
    }
    // A write usually has no descendants. Check the first candidate before
    // constructing the upper bound or visiting any unrelated handles.
    if handles
        .range::<str, _>((Included(path), Unbounded))
        .next()
        .is_some_and(|(key, _)| key.starts_with(path))
    {
        // '/' is immediately followed by '0' in UTF-8 byte order.
        handles
            .extract_if(format!("{path}/")..format!("{path}0"), |_, _| true)
            .for_each(drop);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_only_the_exact_path_and_its_descendants() {
        let paths = [
            "./BP", "BP", "BP!", "BP.json", "BP/a", "BP/a/b", "BP/雪", "BP0", "BPack", "雪/水",
        ];
        for path in ["BP", "./BP", "BP/a", "BP/a/b", "雪", "absent"] {
            let mut handles: BTreeMap<_, _> = paths.iter().map(|p| (p.to_string(), ())).collect();
            let mut expected = handles.clone();
            expected.retain(|key, _| key != path && !key.starts_with(&format!("{path}/")));
            forget_subtree(&mut handles, path);
            assert_eq!(handles, expected);
        }
    }
}
