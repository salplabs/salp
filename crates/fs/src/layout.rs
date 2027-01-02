//! Where Salp keeps its own files inside a project.
//!
//! `salp/` holds files the user writes and commits, except `salp/.local/`, which
//! holds everything Salp generates. Caches live under `salp/.local/cache/<area>`
//! and may be deleted at any time; other areas (`salp/.local/trash`) hold state
//! Salp keeps for the user.
//!
//! Every filesystem backend writes [`IGNORE_FILE`] when it creates a directory
//! below `salp/.local`, so version control skips the folder without the project's
//! own `.gitignore` listing it.

/// The folder of everything a project keeps for Salp, [`INTERNAL_DIR`] included.
pub const PROJECT_DIR: &str = "salp";
/// The one project directory Salp writes on its own.
pub const INTERNAL_DIR: &str = "salp/.local";
/// Rebuildable project caches, one directory per area.
pub const CACHE_DIR: &str = salp_protocol::StorageArea::ProjectCache.path();
/// The [`CACHE_DIR`] area that also records which output packs Salp owns.
/// It is kept when caches are cleared: without it, builds into project
/// folders refuse to replace those packs until `--overwrite`.
pub const OWNERSHIP_CACHE: &str = "build";
/// Agent and user drafts, one directory each: changed files only.
pub const DRAFTS_DIR: &str = salp_protocol::StorageArea::ProjectDrafts.path();
/// Virtual mount for TypeScript libraries and acquired declarations; never on disk.
pub const TYPES_DIR: &str = "salp/.local/types";

/// Virtual mount for the manifests of installed extensions; never on disk.
pub const INSTALLED_DIR: &str = "salp/.local/extensions";

/// Keeps `salp/.local` (itself included) out of git.
pub const IGNORE_FILE: &str = "salp/.local/.gitignore";
/// The contents of [`IGNORE_FILE`].
pub const IGNORE_CONTENTS: &str = "# Salp generates this folder; git skips all of it.\n*\n";

/// The path inside the [`TYPES_DIR`] mount, for a project-relative path below it.
pub fn types_path(path: &str) -> Option<&str> {
    path.strip_prefix(TYPES_DIR)?.strip_prefix('/')
}

/// `true` for `salp/.local` itself and every project-relative path below it.
pub fn is_internal(path: &str) -> bool {
    path.strip_prefix(INTERNAL_DIR)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_paths_are_the_salp_directory_only() {
        assert!(is_internal("salp/.local"));
        assert!(is_internal("salp/.local/cache/db/lint.json"));
        assert!(is_internal("salp/.local/types/libs/lib.es5.d.ts"));
        assert!(!is_internal("salp"));
        assert!(!is_internal("salp/.localx/a"));
        assert!(!is_internal("salp/extensions/a.js"));
        assert!(!is_internal("BP/salp/.local/a"));
        assert_eq!(
            types_path("salp/.local/types/libs/a.d.ts"),
            Some("libs/a.d.ts")
        );
        assert_eq!(types_path("salp/.local/typesx/a.d.ts"), None);
    }
}
