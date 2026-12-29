//! Immutable semantic inputs supplied by project indexes or other catalog consumers.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Debug,
    sync::Arc,
};
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BedrockProjectSettings {
    pub namespace: Option<String>,
    pub target_version: Option<String>,
    pub experimental_gameplay: BTreeMap<String, bool>,
    pub bds_project: Option<bool>,
    /// `salp.check.definedElsewhere`: names defined outside the project, by the list that
    /// holds them, as [`salp_project_config::keep::glob_matches`] patterns.
    pub declared: BTreeMap<String, BTreeSet<String>>,
}

/// Project-relative pack roots keyed by bridge pack type id.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PackRoots {
    pub behavior_pack: Option<String>,
    pub resource_pack: Option<String>,
    pub skin_pack: Option<String>,
    pub world_template: Option<String>,
}

impl PackRoots {
    /// A canonical pack-qualified path for catalog routing. Longest root wins;
    /// folder names inside a configured pack never override its ownership.
    /// Borrowed unless the path changes: a root at its default folder
    /// already names the path the catalog routes by.
    pub fn classification_path<'p>(&self, path: &'p str) -> Cow<'p, str> {
        self.classification_route(path).0
    }

    /// Keep ownership alongside the path. A default pack and a loose file
    /// can both keep their original spelling.
    pub(crate) fn classification_route<'p>(&self, path: &'p str) -> (Cow<'p, str>, bool) {
        Self::route_path(
            path,
            [
                ("behaviorPack", self.behavior_pack.as_deref()),
                ("resourcePack", self.resource_pack.as_deref()),
                ("skinPack", self.skin_pack.as_deref()),
                ("worldTemplate", self.world_template.as_deref()),
            ],
        )
    }

    pub fn project_path<'p>(path: &'p str, packs: &BTreeMap<String, String>) -> Cow<'p, str> {
        Self::route_path(
            path,
            packs
                .iter()
                .map(|(id, root)| (id.as_str(), Some(root.as_str()))),
        )
        .0
    }

    fn route_path<'p, 'r>(
        path: &'p str,
        roots: impl IntoIterator<Item = (&'r str, Option<&'r str>)>,
    ) -> (Cow<'p, str>, bool) {
        let path = without_dot_slash(forward_slashes(path));
        let owner = roots
            .into_iter()
            .filter_map(|(kind, root)| {
                let root = without_dot_slash(forward_slashes(root?));
                let root = root.trim_end_matches('/');
                let root = if root == "." { "" } else { root };
                let relative = if root.is_empty() {
                    &path
                } else {
                    path.strip_prefix(root)?.strip_prefix('/')?
                };
                let folder = salp_bedrock_data::default_pack_folder(kind)?;
                // `root/relative` is `folder/relative` exactly when they match.
                let routed = (root != folder).then(|| format!("{folder}/{relative}"));
                Some((root.len(), routed))
            })
            .max_by_key(|(length, _)| *length);
        match owner {
            Some((_, Some(routed))) => (Cow::Owned(routed), true),
            Some((_, None)) => (path, true),
            None => (path, false),
        }
    }

    /// The configured folder relative to the project. A pack at the
    /// project root has an empty prefix, distinct from an absent pack.
    pub fn configured_root(&self, pack_type: &str) -> Option<&str> {
        let root = match pack_type {
            "behaviorPack" => self.behavior_pack.as_deref(),
            "resourcePack" => self.resource_pack.as_deref(),
            "skinPack" => self.skin_pack.as_deref(),
            "worldTemplate" => self.world_template.as_deref(),
            _ => None,
        }?;
        let root = root.trim_end_matches('/');
        Some(if root == "." { "" } else { root })
    }

    pub fn resolve(&self, pack_type: &str, relative: &str) -> Option<String> {
        let mut path = String::new();
        self.resolve_into(pack_type, relative, &mut path)?;
        Some(path)
    }

    /// [`Self::resolve`] into a reused buffer; `None` leaves `path` unspecified.
    pub fn resolve_into(&self, pack_type: &str, relative: &str, path: &mut String) -> Option<()> {
        let root = self.configured_root(pack_type)?;
        path.clear();
        if !root.is_empty() {
            push_forward_slashes(path, root);
            path.push('/');
        }
        push_forward_slashes(path, relative.trim_start_matches('/'));
        Some(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SchemaIndexValue {
    /// Exact source bytes for plain-text extraction; JSON extraction uses `path`.
    pub range: Option<std::ops::Range<usize>>,
    pub cache_key: String,
    pub path: String,
    pub value: String,
}

/// Per-document reference values extracted by the owning index. An active
/// overlay replaces document-scoped values without changing project references.
#[derive(Debug, Clone, Default)]
pub struct SchemaDocumentReferences {
    pub kind: String,
    pub values: BTreeMap<String, Vec<String>>,
    /// Schema constraints copied beside an indexed name, keyed by cache key.
    pub schemas: BTreeMap<String, BTreeMap<String, Value>>,
}

/// A read-only, immutable reference snapshot. Implementations must retain their
/// data for the life of this value; callbacks into a mutable live index are invalid.
/// The catalog never owns indexing, invalidation, source parsing or scheduling.
pub trait SchemaReferenceSource: Debug + Send + Sync {
    /// The `key` values of the files of `kind` that define `identifier`, or
    /// `None` when no file does.
    fn owned_values(&self, kind: &str, identifier: &str, key: &str) -> Option<Vec<String>> {
        let _ = (kind, identifier, key);
        None
    }
    fn reference_values(&self, kind: &str, path: Option<&str>, key: &str) -> Vec<String>;
    /// Project-wide values for `kind` and `key`, sorted and deduplicated.
    /// Every document context of a snapshot asks for these, so sources may
    /// compute them once.
    fn project_values(&self, kind: &str, key: &str) -> Arc<Vec<String>> {
        let mut values = self.reference_values(kind, None, key);
        values.sort();
        values.dedup();
        Arc::new(values)
    }
    /// Values of `kind`/`key` stored on files inside `directory`.
    fn reference_values_within(&self, kind: &str, directory: &str, key: &str) -> Vec<String> {
        let _ = (kind, directory, key);
        Vec::new()
    }
    /// Defining project paths for each raw cache value of `kind`/`key`, in
    /// path order. One path means an identity; several means a membership
    /// (`family`, shared tags). Sources without provenance return empty.
    fn project_value_paths(&self, kind: &str, key: &str) -> Arc<BTreeMap<String, Vec<String>>> {
        let _ = (kind, key);
        Arc::new(BTreeMap::new())
    }
    fn block_state_domains(&self, block: &str) -> Option<BTreeMap<String, Vec<Value>>>;
}

/// Append `text` with `\\` separators as `/`.
fn push_forward_slashes(path: &mut String, text: &str) {
    for (index, part) in text.split('\\').enumerate() {
        if index > 0 {
            path.push('/');
        }
        path.push_str(part);
    }
}

/// `text` with `\\` separators as `/`, copied only when it has one.
pub(crate) fn forward_slashes(text: &str) -> Cow<'_, str> {
    if text.contains('\\') {
        Cow::Owned(text.replace('\\', "/"))
    } else {
        Cow::Borrowed(text)
    }
}

/// `path` without a leading `./`, copied only when it was already owned.
fn without_dot_slash(path: Cow<'_, str>) -> Cow<'_, str> {
    match path {
        Cow::Borrowed(path) => Cow::Borrowed(path.strip_prefix("./").unwrap_or(path)),
        Cow::Owned(path) => match path.strip_prefix("./") {
            Some(rest) => Cow::Owned(rest.to_owned()),
            None => Cow::Owned(path),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classification_paths_borrow_unless_they_change() {
        let roots = |behavior: &str| PackRoots {
            behavior_pack: Some(behavior.into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        };
        let borrowed = |path: Cow<'_, str>| matches!(path, Cow::Borrowed(_));
        // Roots at their default folders name the routed path already.
        let path = roots("BP").classification_path("BP/entities/a.json");
        assert_eq!(path, "BP/entities/a.json");
        assert!(borrowed(path));
        let path = roots("BP").classification_path("./RP/textures/a.png");
        assert_eq!(path, "RP/textures/a.png");
        assert!(borrowed(path));
        assert!(borrowed(roots("BP").classification_path("other/a.json")));
        // A custom root routes through its default folder.
        let path = roots("packs/behavior").classification_path("packs/behavior/items/a.json");
        assert_eq!(path, "BP/items/a.json");
        assert!(!borrowed(path));
        assert_eq!(
            roots("packs\\behavior/").classification_path("packs\\behavior\\items\\a.json"),
            "BP/items/a.json"
        );
        // The longest matching root owns the path.
        let nested = PackRoots {
            behavior_pack: Some("packs".into()),
            resource_pack: Some("packs/resources".into()),
            ..Default::default()
        };
        assert_eq!(
            nested.classification_path("packs/resources/textures/a.png"),
            "RP/textures/a.png"
        );
        assert_eq!(
            nested.classification_path("packs/items/a.json"),
            "BP/items/a.json"
        );
    }
}
