//! Applying lint fixes to project files.

use salp_syntax::Order as _;
use std::collections::{BTreeMap, BTreeSet};

use camino::Utf8Path;
use salp_fs::{ProjectFs, ProjectFsExt};
use salp_protocol::{LintCategory, LintDiagnostic, LintFix, LintFixMode, LintTextEdit};

use crate::{LintError, Sources};

/// Hash of the text each rule family analyzed. Only a missing file that
/// a project rule proposes creating has no hash.
pub(crate) type Originals = BTreeMap<(LintCategory, String), Option<String>>;

/// Diagnostics sharing the same replacement apply it once.
type FixIdentity<'a> = (&'a str, Vec<(u32, u32, &'a str, &'a str)>);

pub(crate) struct FixOutcome {
    /// Indices of diagnostics whose fix was applied.
    pub(crate) fixed: BTreeSet<usize>,
    pub(crate) files: Vec<String>,
}

/// The first fix of `diagnostic` that `mode` allows.
pub(crate) fn selected_fix(diagnostic: &LintDiagnostic, mode: LintFixMode) -> Option<&LintFix> {
    diagnostic.fixes.iter().find(|fix| match mode {
        LintFixMode::None => false,
        LintFixMode::Safe => fix.safe,
        LintFixMode::All => true,
    })
}

/// Apply one fix per diagnostic. A fix whose edits overlap an earlier one in
/// the same file is skipped and its diagnostic kept, so a later run can apply
/// it against the updated text. Overlay files are never written.
pub(crate) async fn apply(
    fs: &dyn ProjectFs,
    sources: &Sources,
    originals: &Originals,
    mode: LintFixMode,
    diagnostics: &[LintDiagnostic],
) -> Result<FixOutcome, LintError> {
    let mut accepted: BTreeMap<&str, Vec<&LintTextEdit>> = BTreeMap::new();
    let mut fixed = BTreeSet::new();
    let mut checked = BTreeMap::new();
    let mut seen_fixes: BTreeSet<FixIdentity> = BTreeSet::new();
    for (index, diagnostic) in diagnostics.iter().enumerate() {
        let Some(fix) = selected_fix(diagnostic, mode) else {
            continue;
        };
        if fix.edits.is_empty() || fix.edits.iter().any(|edit| sources.is_overlay(&edit.path)) {
            continue;
        }
        let mut changes_text = false;
        for edit in &fix.edits {
            let path = edit.path.as_str();
            let (original, hash) = match checked.entry(path) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    let text = current(fs, path).await?;
                    let hash = text.as_deref().map(crate::content_hash);
                    entry.insert((text, hash))
                }
            };
            if originals.get(&(diagnostic.category, edit.path.clone())) != Some(hash) {
                return Err(stale(path));
            }
            let range = edit.range.start.offset as usize..edit.range.end.offset as usize;
            changes_text |=
                original.as_deref().unwrap_or_default().get(range) != Some(edit.new_text.as_str());
        }
        if !changes_text {
            continue;
        }
        // Several diagnostics may share one fix (e.g. a whole-document edit).
        let identity = (
            fix.title.as_str(),
            fix.edits
                .iter()
                .map(|edit| {
                    (
                        edit.range.start.offset,
                        edit.range.end.offset,
                        edit.path.as_str(),
                        edit.new_text.as_str(),
                    )
                })
                .collect(),
        );
        if seen_fixes.contains(&identity) {
            fixed.insert(index);
            continue;
        }
        let conflicts = fix.edits.iter().any(|edit| {
            edit.range.start.offset > edit.range.end.offset
                || accepted
                    .get(edit.path.as_str())
                    .is_some_and(|edits| edits.iter().any(|other| overlaps(edit, other)))
        });
        if conflicts {
            continue;
        }
        for edit in &fix.edits {
            accepted.entry(edit.path.as_str()).or_default().push(edit);
        }
        seen_fixes.insert(identity);
        fixed.insert(index);
    }

    let mut files = Vec::new();
    for (path, mut edits) in accepted {
        let original = checked[path].0.as_deref().unwrap_or_default();
        edits.order_by_key(|edit| {
            std::cmp::Reverse((edit.range.start.offset, edit.range.end.offset))
        });
        let mut updated = original.to_owned();
        for edit in edits {
            let start = edit.range.start.offset as usize;
            let end = edit.range.end.offset as usize;
            if end > updated.len()
                || !updated.is_char_boundary(start)
                || !updated.is_char_boundary(end)
            {
                return Err(LintError::Write {
                    path: path.to_owned(),
                    message: "fix range no longer matches the file".into(),
                });
            }
            updated.replace_range(start..end, &edit.new_text);
        }
        if updated == original {
            continue;
        }
        if current(fs, path).await? != checked[path].0 {
            return Err(stale(path));
        }
        fs.write_string(Utf8Path::new(path), &updated)
            .await
            .map_err(|error| LintError::Write {
                path: path.to_owned(),
                message: error.to_string(),
            })?;
        files.push(path.to_owned());
    }
    fixed.retain(|&index| {
        selected_fix(&diagnostics[index], mode).is_some_and(|fix| {
            fix.edits
                .iter()
                .any(|edit| files.binary_search(&edit.path).is_ok())
        })
    });
    Ok(FixOutcome { fixed, files })
}

async fn current(fs: &dyn ProjectFs, path: &str) -> Result<Option<String>, LintError> {
    let file = Utf8Path::new(path);
    match fs.read_to_string(file).await {
        Ok(text) => Ok(Some(text)),
        Err(salp_fs::FsError::NotFound { .. }) if fs.is_free(file).await.unwrap_or(false) => {
            Ok(None)
        }
        Err(error) => Err(LintError::Write {
            path: path.to_owned(),
            message: error.to_string(),
        }),
    }
}

fn stale(path: &str) -> LintError {
    LintError::Write {
        path: path.to_owned(),
        message: "file changed since it was checked".into(),
    }
}

fn overlaps(left: &LintTextEdit, right: &LintTextEdit) -> bool {
    let (a, b) = (left.range.start.offset, left.range.end.offset);
    let (c, d) = (right.range.start.offset, right.range.end.offset);
    // Two insertions at the same point would interleave unpredictably.
    (a < d && c < b) || (a == b && c == d && a == c) || (a == c && (a == b || c == d))
}
