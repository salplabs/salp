//! Measure workspace symbol/navigation index construction after changing
//! one of 4096 functions, alongside 8192 unrelated project files.
use salp_analysis::queries::{
    function_workspace_index, ProjectWorkspaceInput, SalpDatabase, SourceFile,
};
use salsa::Setter;
use std::time::Instant;

#[path = "support/heap.rs"]
mod heap;

fn main() {
    let mut db = SalpDatabase::default();
    let files: Vec<_> = (0..12288)
        .map(|i| {
            let (path, text) = if i < 4096 {
                (
                    format!("BP/functions/f{i:04}.mcfunction"),
                    format!("function f{:04}\n", (i + 1) % 4096),
                )
            } else {
                (format!("BP/entities/e{i:04}.json"), "{}".to_owned())
            };
            SourceFile::new(&db, path, text.into(), false)
        })
        .collect();
    let edited = files[2048];
    let input = ProjectWorkspaceInput::new(
        &db,
        "file:///probe".into(),
        None,
        None,
        Vec::new(),
        None,
        Default::default(),
        Some("BP".into()),
        None,
        None,
        None,
        files,
    );
    for round in 0..=50 {
        let name = format!("f{:04}", (2049 + round) % 4096);
        let before = heap::sample();
        let start = Instant::now();
        if round != 0 {
            edited
                .set_revision(&mut db)
                .to(format!("function {name}\n").into());
        }
        let index = &function_workspace_index(&db, input).index;
        assert_eq!(index.file_count(), 4096);
        assert!(index
            .references(&name)
            .iter()
            .any(|r| r.path.ends_with("/f2048.mcfunction")));
        let elapsed = start.elapsed().as_micros();
        let after = heap::sample();
        println!(
            "{round} {elapsed} {} {} {} {}",
            after[0] - before[0],
            after[1] - before[1],
            after[2],
            after[3]
        );
    }
}
