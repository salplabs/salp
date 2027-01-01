//! The project's function definitions and references, kept in pages.
use std::sync::Arc;

use salp_mcfunction::{FunctionDefinition, FunctionWorkspaceIndex, IndexedFunctionReference};
use salp_source::SourceFile;

use super::{ProjectWorkspaceInput, SalpDatabase};

/// Runs are in workspace order. A lookup visits only a binary search per
/// nonempty page. No reference rows or path strings are copied across pages.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct FunctionPages(Box<[Arc<FunctionWorkspaceIndex>]>);

impl FunctionPages {
    pub fn definition(&self, name: &str) -> Option<&FunctionDefinition> {
        self.0.iter().find_map(|page| page.definition(name))
    }

    pub fn definitions(&self) -> impl Iterator<Item = &FunctionDefinition> {
        // Only a workspace symbol search needs all definitions in name order.
        let mut rows: Vec<_> = self.0.iter().flat_map(|page| page.definitions()).collect();
        rows.sort_by(|a, b| a.name.cmp(&b.name));
        rows.dedup_by(|a, b| a.name == b.name);
        rows.into_iter()
    }

    pub fn references<'a>(&'a self, name: &'a str) -> FunctionReferences<'a> {
        FunctionReferences { pages: self, name }
    }

    pub fn file_count(&self) -> usize {
        self.0.iter().map(|page| page.file_count()).sum()
    }
}

pub struct FunctionReferences<'a> {
    pages: &'a FunctionPages,
    name: &'a str,
}

impl<'a> FunctionReferences<'a> {
    pub fn iter(&self) -> impl Iterator<Item = &'a IndexedFunctionReference> + 'a {
        let name = self.name;
        self.pages
            .0
            .iter()
            .flat_map(move |page| page.references(name))
    }
    pub fn len(&self) -> usize {
        self.pages
            .0
            .iter()
            .map(|page| page.references(self.name).len())
            .sum()
    }
    pub fn is_empty(&self) -> bool {
        self.iter().next().is_none()
    }
}

const PAGE_FILES: usize = 64;

/// The function index of one project. [`Self::update`] rebuilds the pages of
/// the files that changed since the last one and shares the others.
#[derive(Debug, Default)]
pub struct FunctionIndex {
    /// Which files the project had, and that none has another path since.
    membership: Option<(u64, u64)>,
    /// The database generation of the last update.
    seen: u64,
    /// The functions with their generations; every [`PAGE_FILES`] make a page.
    functions: Vec<(SourceFile, u64)>,
    pages: Arc<FunctionPages>,
}

impl FunctionIndex {
    /// Correct for any database: no two generations of a file are equal, not
    /// even on snapshots that went separate ways.
    pub fn update(
        &mut self,
        db: &SalpDatabase,
        workspace: ProjectWorkspaceInput,
    ) -> Arc<FunctionPages> {
        let membership = Some((workspace.membership_generation(db), db.path_generation()));
        if self.membership == membership {
            if self.seen != db.generation() {
                self.refresh(db);
            }
        } else {
            let functions = workspace
                .files(db)
                .iter()
                .filter(|file| salp_language_analysis::is_function_path(file.path(db)))
                .map(|&file| (file, file.generation(db)))
                .collect::<Vec<_>>();
            let pages = functions
                .chunks(PAGE_FILES)
                .enumerate()
                .map(|(page, files)| {
                    let start = page * PAGE_FILES;
                    let end = (start + PAGE_FILES).min(self.functions.len());
                    if self.functions.get(start..end) == Some(files) {
                        Arc::clone(&self.pages.0[page])
                    } else {
                        read_page(db, files)
                    }
                })
                .collect();
            self.functions = functions;
            self.pages = Arc::new(FunctionPages(pages));
            self.membership = membership;
        }
        self.seen = db.generation();
        Arc::clone(&self.pages)
    }

    /// Read the pages with changed files again. The members are the same.
    fn refresh(&mut self, db: &SalpDatabase) {
        for (page, files) in self.functions.chunks_mut(PAGE_FILES).enumerate() {
            let mut changed = false;
            for (file, held) in files.iter_mut() {
                let generation = file.generation(db);
                changed |= std::mem::replace(held, generation) != generation;
            }
            if changed {
                Arc::make_mut(&mut self.pages).0[page] = read_page(db, files);
            }
        }
    }
}

fn read_page(db: &SalpDatabase, files: &[(SourceFile, u64)]) -> Arc<FunctionWorkspaceIndex> {
    Arc::new(FunctionWorkspaceIndex::from_documents(files.iter().map(
        |&(file, _)| {
            (
                file.path(db).as_str(),
                salp_bedrock::index_queries::mcfunction_read(db, file),
            )
        },
    )))
}

#[cfg(test)]
mod tests {
    use super::super::{test_workspace, IndexInputs};
    use super::*;

    fn file(db: &mut IndexInputs, path: String, text: &str) -> SourceFile {
        SourceFile::new(db, path, text.into(), false)
    }

    fn summary(index: &FunctionPages, names: &[&str]) -> Vec<String> {
        names
            .iter()
            .map(|name| {
                let references = index
                    .references(name)
                    .iter()
                    .map(|reference| format!("{}@{:?}", reference.path, reference.range))
                    .collect::<Vec<_>>();
                format!(
                    "{name}: {:?} {references:?}",
                    index.definition(name).map(|definition| &definition.path)
                )
            })
            .collect()
    }

    fn assert_rebuilt(db: &SalpDatabase, workspace: ProjectWorkspaceInput, held: &FunctionPages) {
        let names = ["f0", "f1", "f2", "f39", "new", "old"];
        let rebuilt = FunctionIndex::default().update(db, workspace);
        assert_eq!(summary(held, &names), summary(&rebuilt, &names));
        assert_eq!(held.file_count(), rebuilt.file_count());
    }

    #[test]
    fn edits_additions_removals_and_renames_match_a_rebuild() {
        let mut db = SalpDatabase::default();
        let mut index = FunctionIndex::default();
        let mut files = (0..200)
            .map(|index| {
                let text = format!("function f{}\n", (index + 1) % 200);
                file(
                    db.write(),
                    format!("BP/functions/f{index}.mcfunction"),
                    &text,
                )
            })
            .collect::<Vec<_>>();
        let workspace = test_workspace(db.write(), files.clone());
        let first = index.update(&db, workspace);
        assert_rebuilt(&db, workspace, &first);

        // Without a relevant change the same pages answer.
        let other = file(db.write(), "BP/other.json".into(), "{}");
        assert!(Arc::ptr_eq(&first, &index.update(&db, workspace)));

        files[1].set_revision(db.write(), "function new\nfunction f2\n".into());
        let edited = index.update(&db, workspace);
        assert_rebuilt(&db, workspace, &edited);
        assert_eq!(edited.references("new").len(), 1);
        assert!(!Arc::ptr_eq(&first.0[0], &edited.0[0]));
        for page in 1..4 {
            assert!(Arc::ptr_eq(&first.0[page], &edited.0[page]));
        }
        assert!(first.references("new").is_empty(), "an old answer is fixed");

        let added = file(
            db.write(),
            "BP/functions/new.mcfunction".into(),
            "function f0\n",
        );
        files.extend([other, added]);
        files.remove(39);
        workspace.set_files(db.write(), files.clone());
        let updated = index.update(&db, workspace);
        assert_rebuilt(&db, workspace, &updated);
        assert!(updated.definition("f39").is_none());
        assert!(updated.definition("new").is_some());

        // An input keeps its place in the list under another path.
        other.set_path(db.write(), "BP/functions/old.mcfunction".into());
        let renamed = index.update(&db, workspace);
        assert_rebuilt(&db, workspace, &renamed);
        assert!(renamed.definition("old").is_some());
        other.set_path(db.write(), "BP/other.json".into());
        let back = index.update(&db, workspace);
        assert_rebuilt(&db, workspace, &back);
        assert!(back.definition("old").is_none());
    }

    #[test]
    fn snapshots_that_went_separate_ways_match_a_rebuild() {
        let mut db = SalpDatabase::default();
        let files = (0..70)
            .map(|index| {
                let text = format!("function f{}\n", index + 1);
                file(
                    db.write(),
                    format!("BP/functions/f{index}.mcfunction"),
                    &text,
                )
            })
            .collect::<Vec<_>>();
        let workspace = test_workspace(db.write(), files.clone());
        let mut index = FunctionIndex::default();
        index.update(&db, workspace);
        let mut branch = db.clone();
        files[0].set_revision(branch.write(), "function new\n".into());
        files[1].set_revision(db.write(), "function f39\n".into());
        let mut fewer = db.clone();
        workspace.set_files(fewer.write(), files[2..].to_vec());
        // Later and earlier generations, in turn.
        for db in [&branch, &db, &fewer, &branch, &fewer, &db] {
            let pages = index.update(db, workspace);
            assert_rebuilt(db, workspace, &pages);
        }
    }

    #[test]
    fn pages_preserve_precedence_and_order() {
        let mut db = SalpDatabase::default();
        let mut index = FunctionIndex::default();
        let mut files: Vec<_> = (0..=PAGE_FILES)
            .map(|i| {
                let path = match i {
                    0 => "BP/functions/same.mcfunction".to_owned(),
                    PAGE_FILES => "RP/functions/same.mcfunction".to_owned(),
                    _ => format!("BP/functions/other/{i}.mcfunction"),
                };
                let text = if i % PAGE_FILES == 0 {
                    "function same"
                } else {
                    "say"
                };
                file(db.write(), path, text)
            })
            .collect();
        let workspace = test_workspace(db.write(), files.clone());
        let before = index.update(&db, workspace);
        let winner = |index: &FunctionPages| Arc::clone(&index.definition("same").unwrap().path);
        let same = before
            .definitions()
            .filter(|row| row.name.as_ref() == "same");
        assert_eq!(same.count(), 1);
        assert_eq!(winner(&before).as_ref(), "BP/functions/same.mcfunction");
        assert_eq!(
            before
                .references("same")
                .iter()
                .map(|row| row.path.as_ref())
                .collect::<Vec<_>>(),
            [
                "BP/functions/same.mcfunction",
                "RP/functions/same.mcfunction"
            ]
        );
        files.remove(0);
        workspace.set_files(db.write(), files);
        let updated = index.update(&db, workspace);
        assert_eq!(winner(&updated).as_ref(), "RP/functions/same.mcfunction");
        assert_eq!(updated.references("same").len(), 1);
        assert_eq!(before.references("same").len(), 2);
    }
}
