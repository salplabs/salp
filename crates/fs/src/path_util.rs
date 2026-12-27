//! Lexical path operations. These do not perform filesystem confinement.

use camino::{Utf8Component, Utf8Path, Utf8PathBuf};

use crate::path_key::canonical_path_str;

/// Joining a rooted path or a Windows drive-relative name can displace
/// the base directory even when the path is not absolute.
pub fn has_root_or_prefix(path: &std::path::Path) -> bool {
    path.has_root()
        || matches!(
            path.components().next(),
            Some(std::path::Component::Prefix(_))
        )
}

/// Normalize backslashes to forward slashes.
pub fn normalize_slashes(path: &str) -> String {
    if path.contains('\\') {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

/// A configured path in the canonical form of [`PathKey`](crate::PathKey), so
/// `./BP/` and `.//BP` name the same folder as `BP`. `./` is the empty path.
pub fn normalize_pack_path(path: &str) -> String {
    match canonical_path_str(path) {
        canonical if canonical == "." && path != "." => String::new(),
        canonical => canonical.into_owned(),
    }
}

/// Collapse dot and parent components, discarding excess parents without removing roots or prefixes.
/// A path with a Windows drive or share keeps that system's separators.
/// Callers must validate whether a path is allowed before resolving filesystem I/O.
pub fn normalize_lexical_path(path: &Utf8Path) -> Utf8PathBuf {
    let mut components = Vec::new();
    for component in path.components() {
        match component {
            Utf8Component::CurDir => {}
            Utf8Component::ParentDir => {
                if matches!(components.last(), Some(Utf8Component::Normal(_))) {
                    components.pop();
                }
            }
            other => components.push(other),
        }
    }
    let absolute = matches!(components.first(), Some(Utf8Component::Prefix(_)));
    let path = components.into_iter().map(|part| part.as_str()).collect();
    if absolute {
        path
    } else {
        project_path(path)
    }
}

/// Convert an owned path to slash separators, retaining its allocation when possible.
pub fn normalize_path_separators(path: Utf8PathBuf) -> Utf8PathBuf {
    if path.as_str().contains('\\') {
        Utf8PathBuf::from(path.as_str().replace('\\', "/"))
    } else {
        path
    }
}

/// The project path of `name` in the project folder `parent`. `join` separates
/// with a backslash on Windows, while project paths are compared as text with
/// `/`. The project folder itself is `.` or the empty path.
pub fn project_child(parent: &Utf8Path, name: &str) -> Utf8PathBuf {
    match parent.as_str() {
        "" | "." => Utf8PathBuf::from(name),
        parent if parent.ends_with('/') => Utf8PathBuf::from(format!("{parent}{name}")),
        parent => Utf8PathBuf::from(format!("{parent}/{name}")),
    }
}

/// A project-relative path from `join` or the operating system, separated by
/// `/`. Only Windows separates with backslashes; elsewhere they belong to a
/// file name.
pub fn project_path(path: Utf8PathBuf) -> Utf8PathBuf {
    if cfg!(windows) {
        normalize_path_separators(path)
    } else {
        path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_children_are_separated_by_slashes() {
        for (parent, expected) in [
            ("", "x.json"),
            (".", "x.json"),
            ("BP", "BP/x.json"),
            ("BP/", "BP/x.json"),
            ("BP/entities", "BP/entities/x.json"),
        ] {
            assert_eq!(
                project_child(Utf8Path::new(parent), "x.json").as_str(),
                expected
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn lexical_resolution_preserves_windows_prefixes() {
        for (input, expected) in [
            (r"C:\..\x", r"C:\x"),
            (r"C:..\x", "C:x"),
            (r"\\server\share\..\x", r"\\server\share\x"),
        ] {
            assert_eq!(normalize_lexical_path(Utf8Path::new(input)), expected);
        }
    }

    #[test]
    fn lexical_resolution_preserves_existing_generator_semantics() {
        for (input, expected) in [
            ("BP/scripts/../entities/./cow.json", "BP/entities/cow.json"),
            ("../../cow.json", "cow.json"),
            ("", ""),
            ("/../x", "/x"),
            ("/a/../../x", "/x"),
            ("/a/..", "/"),
            ("/../../", "/"),
            ("/a/../b/./x", "/b/x"),
        ] {
            assert_eq!(normalize_lexical_path(Utf8Path::new(input)), expected);
        }
        assert_eq!(
            normalize_path_separators("BP\\entities\\cow.json".into()),
            "BP/entities/cow.json"
        );
    }
}
