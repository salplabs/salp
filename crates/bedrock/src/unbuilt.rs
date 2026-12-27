//! What a build may still add to a project, so that a check can tell a name
//! nothing has from one the index does not hold yet.

use std::collections::BTreeSet;

use salp_bedrock_catalog::{BedrockCatalog, BedrockSchemaContext};

/// What an index knows of a name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lookup {
    Found,
    /// Nothing has it, and no build adds it.
    Missing,
    /// The index does not hold it, but a build may add it.
    Unknown,
}

impl Lookup {
    pub(crate) fn new(found: bool, may_be_added: bool) -> Self {
        match (found, may_be_added) {
            (true, _) => Self::Found,
            (false, true) => Self::Unknown,
            (false, false) => Self::Missing,
        }
    }

    pub fn is_missing(self) -> bool {
        self == Self::Missing
    }
}

/// The files whose content is known only after a build. Empty once one that
/// read the project's current files finished.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub(crate) struct UnbuiltFiles {
    /// Generators and the like write files of any kind.
    all: bool,
    /// The files a build changes: those marked as transformed, and those the
    /// last build changed without a mark, as extension hooks can.
    paths: BTreeSet<String>,
    /// Their kinds.
    kinds: BTreeSet<String>,
    /// Kinds that Blockbench models make. Those files use nothing.
    made: BTreeSet<String>,
}

impl UnbuiltFiles {
    /// `marked` are `(path, file_type)` pairs of files carrying `TRANSFORMED_KEY`.
    /// `changed` are `(path, Option<file_type>)` pairs of files the last build changed.
    pub(crate) fn new<'a>(
        context: &BedrockSchemaContext,
        marked: impl IntoIterator<Item = (&'a str, &'a str)>,
        changed: impl IntoIterator<Item = (&'a str, Option<&'a str>)>,
    ) -> Self {
        let mut files = Self::default();
        if context.is_built() {
            return files;
        }
        if context.may_change("") {
            files.all = true;
            return files;
        }
        for (path, file_type) in marked {
            files.paths.insert(path.to_owned());
            files.kinds.insert(file_type.to_owned());
        }
        for (path, file_type) in changed {
            files.paths.insert(path.to_owned());
            if let Some(kind) = file_type {
                files.kinds.insert(kind.to_owned());
            }
        }
        files.made = ["geometry", "clientAnimation"]
            .into_iter()
            .filter(|kind| context.may_change(kind))
            .map(str::to_owned)
            .collect();
        files
    }

    /// Whether a build may add or change files of `kind`.
    pub(crate) fn has_kind(&self, kind: &str) -> bool {
        self.all || self.kinds.contains(kind) || self.made.contains(kind)
    }

    /// Whether a build may change what the file at `path` says. A generator
    /// may be what wrote it.
    pub(crate) fn has_file(&self, path: &str) -> bool {
        self.all || self.paths.contains(path)
    }

    /// Whether a build may add uses that index rules record under one of
    /// `keys`, or any use at all without keys.
    pub(crate) fn may_use(&self, keys: Option<&[&str]>) -> bool {
        if self.all || self.kinds.is_empty() {
            return self.all;
        }
        let Ok(catalog) = BedrockCatalog::bundled() else {
            return true;
        };
        self.kinds.iter().any(|kind| {
            // Without index rules, but its words name files and keys.
            if keys.is_none() && kind == "ui" {
                return true;
            }
            crate::project_index::compiled_lightning(&catalog, kind).is_some_and(|rules| {
                keys.is_none_or(|keys| keys.iter().any(|key| rules.collects(key)))
            })
        })
    }
}
