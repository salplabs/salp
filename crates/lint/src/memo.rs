//! Persisted per-file lint results in the `salp_cache` store.

use std::collections::BTreeMap;

#[cfg(feature = "language")]
use salp_analysis::SweepFingerprint;
use salp_cache::{CacheStore, PersistKey, DB_CACHE_FORMAT_VERSION, DB_CACHE_ROOT, LINT_MEMO_NAME};
use salp_fs::ProjectFs;
use salp_project_config::RuleSet;
use salp_protocol::LintDiagnostic;
use serde::{Deserialize, Serialize};

use crate::ENGINE_VERSION;

/// The memo is valid for one set of engine versions, rule table and plugins.
pub(crate) fn key(rules: &RuleSet, plugin_key: &str) -> String {
    // Standalone lint can reuse a saved sweep fingerprint without constructing
    // analysis, so the checker version must invalidate the outer memo as well.
    let engine_version = [
        ENGINE_VERSION,
        #[cfg(feature = "language")]
        salp_typescript::ENGINE_VERSION,
    ]
    .join(":");
    PersistKey::for_lint(&engine_version, &rules.cache_key(), plugin_key).input_hash
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LintMemo {
    // All setters below run on misses. Track changes without keeping a second
    // copy of the loaded paths, hashes and diagnostics for comparison.
    #[serde(skip)]
    pub(crate) changed: bool,
    /// Project content hash → language sweep fingerprints, so a standalone run
    /// over an unchanged project knows its fingerprint without analysis.
    #[serde(default)]
    #[cfg(feature = "language")]
    fingerprints: BTreeMap<String, SweepFingerprint>,
    #[serde(default)]
    language: BTreeMap<String, LanguageEntry>,
    #[serde(default)]
    plugin: BTreeMap<String, PluginEntry>,
    /// Project content hash → unused-file findings, which depend on every file.
    #[serde(default)]
    unused: BTreeMap<String, Vec<LintDiagnostic>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LanguageEntry {
    hash: String,
    fingerprint: u64,
    diagnostics: Vec<LintDiagnostic>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginEntry {
    hash: String,
    diagnostics: Vec<LintDiagnostic>,
}

/// Fingerprints of earlier project states kept for undo-style edits.
#[cfg(feature = "language")]
const FINGERPRINT_HISTORY: usize = 4;

impl LintMemo {
    #[cfg(feature = "language")]
    pub(crate) fn fingerprint_for(&self, project_hash: &str) -> Option<SweepFingerprint> {
        self.fingerprints.get(project_hash).copied()
    }

    #[cfg(feature = "language")]
    pub(crate) fn set_fingerprint(&mut self, project_hash: String, fingerprint: SweepFingerprint) {
        self.changed = true;
        if self.fingerprints.len() >= FINGERPRINT_HISTORY {
            self.fingerprints.clear();
        }
        self.fingerprints.insert(project_hash, fingerprint);
    }

    #[cfg(feature = "language")]
    pub(crate) fn unused(&self, project_hash: &str) -> Option<&[LintDiagnostic]> {
        self.unused.get(project_hash).map(Vec::as_slice)
    }

    #[cfg(feature = "language")]
    pub(crate) fn set_unused(&mut self, project_hash: String, diagnostics: Vec<LintDiagnostic>) {
        self.changed = true;
        if self.unused.len() >= FINGERPRINT_HISTORY {
            self.unused.clear();
        }
        self.unused.insert(project_hash, diagnostics);
    }

    #[cfg(feature = "language")]
    pub(crate) fn language(
        &self,
        path: &str,
        hash: &str,
        fingerprint: SweepFingerprint,
    ) -> Option<&[LintDiagnostic]> {
        self.language
            .get(path)
            .filter(|entry| entry.hash == hash && entry.fingerprint == fingerprint.of(path))
            .map(|entry| entry.diagnostics.as_slice())
    }

    #[cfg(feature = "language")]
    pub(crate) fn set_language(
        &mut self,
        path: &str,
        hash: String,
        fingerprint: SweepFingerprint,
        diagnostics: Vec<LintDiagnostic>,
    ) {
        self.changed = true;
        self.language.insert(
            path.to_owned(),
            LanguageEntry {
                hash,
                fingerprint: fingerprint.of(path),
                diagnostics,
            },
        );
    }

    #[cfg(feature = "plugins")]
    pub(crate) fn plugin(&self, path: &str, hash: &str) -> Option<&[LintDiagnostic]> {
        self.plugin
            .get(path)
            .filter(|entry| entry.hash == hash)
            .map(|entry| entry.diagnostics.as_slice())
    }

    #[cfg(feature = "plugins")]
    pub(crate) fn set_plugin(
        &mut self,
        path: &str,
        hash: String,
        diagnostics: Vec<LintDiagnostic>,
    ) {
        self.changed = true;
        self.plugin
            .insert(path.to_owned(), PluginEntry { hash, diagnostics });
    }
}

impl LintMemo {
    /// Drop entries for paths that are no longer project files.
    pub(crate) fn retain_paths(&mut self, live: &std::collections::BTreeSet<String>) {
        let before = self.language.len() + self.plugin.len();
        self.language.retain(|path, _| live.contains(path));
        self.plugin.retain(|path, _| live.contains(path));
        self.changed |= self.language.len() + self.plugin.len() != before;
    }
}

pub(crate) async fn load(fs: &dyn ProjectFs, key: &str) -> Option<LintMemo> {
    CacheStore::new(DB_CACHE_ROOT)
        .load_versioned(fs, LINT_MEMO_NAME, DB_CACHE_FORMAT_VERSION, key)
        .await
}

pub(crate) async fn save(fs: &dyn ProjectFs, key: &str, memo: &LintMemo) {
    // Best effort: a read-only project still lints.
    let _ = CacheStore::new(DB_CACHE_ROOT)
        .save_versioned(fs, LINT_MEMO_NAME, DB_CACHE_FORMAT_VERSION, key, memo)
        .await;
}
