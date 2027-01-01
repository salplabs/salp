//! The extension languages one analysis knows: the bundled ones and those
//! the project's extensions contribute.

use std::borrow::Cow;
use std::sync::Arc;

use salp_extension_host::{ExtensionModule, LanguageDefinition};
use salp_fs::ProjectFs;
use salp_workspace::ExtensionManifests;

/// Extension languages, project languages before bundled ones so a project
/// can replace a bundled language.
#[derive(Clone)]
pub struct Languages {
    entries: Arc<[Arc<LanguageDefinition>]>,
    /// Why a manifest is invalid or a language failed to load. Each names its
    /// file, in the words of a build.
    errors: Arc<[String]>,
    /// Identifies the loaded guests, for caches of their results.
    fingerprint: u64,
    /// The ids of every installed extension, with or without a language.
    /// `None` until a project's extensions were listed.
    installed: Option<Arc<[String]>>,
    /// The check rules of extensions; see [`Languages::rules`].
    rules: Arc<[(String, Option<String>)]>,
}

impl Default for Languages {
    fn default() -> Self {
        Self::bundled()
    }
}

impl std::fmt::Debug for Languages {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list()
            .entries(
                self.entries
                    .iter()
                    .map(|language| &language.contribution.id),
            )
            .finish()
    }
}

/// Two registries are equal when they hold the same languages and know the
/// same installed extensions and rules, even when loaded again.
impl PartialEq for Languages {
    fn eq(&self, other: &Self) -> bool {
        self.same_languages(other) && self.installed == other.installed && self.rules == other.rules
    }
}

impl Eq for Languages {}

impl Languages {
    /// Whether both hold the same contributions and guest bytes.
    pub(crate) fn same_languages(&self, other: &Self) -> bool {
        self.entries.len() == other.entries.len()
            && self.entries.iter().zip(other.entries.iter()).all(|(a, b)| {
                Arc::ptr_eq(a, b)
                    || (a.extension == b.extension && a.contribution.id == b.contribution.id)
            })
            && self.errors == other.errors
            && self.fingerprint == other.fingerprint
    }

    /// The ids of every installed extension, if known.
    pub(crate) fn installed(&self) -> Option<&Arc<[String]>> {
        self.installed.as_ref()
    }

    /// The check rules that extensions have, sorted by their ids such as
    /// `todo/no-todo`, with their descriptions.
    pub(crate) fn rules(&self) -> &[(String, Option<String>)] {
        &self.rules
    }

    /// What `rule`, a rule id or a group, reports, if it is known.
    pub(crate) fn rule_description(&self, rule: &str) -> Option<Cow<'_, str>> {
        let index = self.rules.binary_search_by(|(id, _)| id.as_str().cmp(rule));
        let own = index.ok().and_then(|index| self.rules[index].1.as_deref());
        match own.filter(|description| !description.trim().is_empty()) {
            Some(description) => Some(description.into()),
            None => crate::rules::rule_description(rule, self.installed.as_deref()),
        }
    }

    pub fn bundled() -> Self {
        Self {
            entries: salp_bundled_extensions::languages()
                .iter()
                .cloned()
                .collect(),
            errors: Arc::from([]),
            fingerprint: 0,
            installed: None,
            rules: Arc::from([]),
        }
    }

    /// The bundled languages and those of the project's extensions. Guests
    /// compile through the user cache; a language that fails to load is
    /// recorded in [`Languages::errors`] and left out.
    pub async fn load(fs: &dyn ProjectFs) -> Self {
        Self::load_reporting(fs, &mut |extension| {
            salp_extension_host::notify_compiling(extension)
        })
        .await
    }

    /// [`Languages::load`], calling `compiling` with an extension's id before
    /// its guest compiles instead of the process-wide observer.
    pub(crate) async fn load_reporting(
        fs: &dyn ProjectFs,
        compiling: &mut (dyn FnMut(&str) + Send),
    ) -> Self {
        let manifests = ExtensionManifests::load(fs).await;
        Self::load_captured(fs, &manifests, compiling).await
    }

    /// Load guest modules for a captured set of manifests.
    pub async fn load_captured(
        fs: &(impl ProjectFs + ?Sized),
        manifests: &ExtensionManifests,
        compiling: &mut (dyn FnMut(&str) + Send),
    ) -> Self {
        use std::hash::{Hash, Hasher};

        let mut entries = Vec::new();
        let mut errors = Vec::new();
        let mut fingerprint = std::collections::hash_map::DefaultHasher::new();
        for captured in &manifests.entries {
            let manifest = match &captured.manifest {
                Ok(Some(manifest)) => manifest,
                Ok(None) => continue,
                Err(error) => {
                    errors.push(error.clone());
                    continue;
                }
            };
            for (contribution, path) in captured.languages() {
                let id = &manifest.id;
                match ExtensionModule::load_file(fs, id, &path, || compiling(id)).await {
                    Ok((module, bytes)) => {
                        let declared = serde_json::to_string(contribution).unwrap_or_default();
                        (id, &declared, &bytes).hash(&mut fingerprint);
                        entries.push(Arc::new(LanguageDefinition {
                            extension: id.clone(),
                            contribution: contribution.clone(),
                            module,
                        }));
                    }
                    Err(error) => errors.push(error),
                }
            }
        }
        // Only the bundled languages: the same registry as `bundled()`.
        let fingerprint = if entries.is_empty() && errors.is_empty() {
            0
        } else {
            fingerprint.finish()
        };
        entries.extend(salp_bundled_extensions::languages().iter().cloned());
        Self {
            entries: entries.into(),
            errors: errors.into(),
            fingerprint,
            installed: manifests.installed().map(Into::into),
            rules: manifests.rules().into(),
        }
    }

    /// Whether analysis reads files at `path`: a built-in or extension language.
    pub fn supports(&self, path: &str) -> bool {
        crate::Language::detect(path, "").is_supported() || self.detect(path, "").is_some()
    }

    /// The language for an LSP language id, or else the one reading `uri`.
    pub fn detect(&self, uri: &str, language_id: &str) -> Option<&Arc<LanguageDefinition>> {
        let path = uri.split('?').next().unwrap_or(uri);
        self.entries
            .iter()
            .find(|language| language.contribution.id.eq_ignore_ascii_case(language_id))
            .or_else(|| {
                self.entries
                    .iter()
                    .find(|language| language.contribution.matches(path))
            })
    }

    pub fn iter(&self) -> impl Iterator<Item = &Arc<LanguageDefinition>> {
        self.entries.iter()
    }

    pub fn fingerprint(&self) -> u64 {
        self.fingerprint
    }

    pub fn errors(&self) -> &[String] {
        &self.errors
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A project without extension languages loads the bundled ones, so
    /// installing them keeps every document's analysis.
    #[tokio::test]
    async fn a_project_without_languages_loads_the_bundled_registry() {
        let fs = salp_fs::MemFs::with_files([("config.json", b"{}".as_slice())]);
        let loaded = Languages::load(&fs).await;
        assert!(loaded.same_languages(&Languages::bundled()));
        assert!(loaded.installed().unwrap().contains(&"yaml".to_owned()));
        assert_eq!(loaded, Languages::load(&fs).await);
    }

    /// Findings cached under the old fingerprint are the old guest's.
    #[test]
    fn a_rebuilt_guest_changes_the_fingerprint_of_findings() {
        let mut analysis = crate::Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///salp/project".into(),
                config_source: "{}".into(),
                files: Vec::new(),
                revision: 0,
            })
            .unwrap();
        let mut fingerprint = |guest| {
            analysis.set_languages(Languages {
                fingerprint: guest,
                ..Languages::bundled()
            });
            analysis.project_sweep_fingerprint().unwrap()
        };
        let old = fingerprint(1);
        assert_ne!(old, fingerprint(2));
        assert_eq!(old, fingerprint(1));
    }
}
