//! Where the project index rebuild spends its time after one edit.
//!
//! `cargo run --release -p salp_bedrock --example index_rebuild_profile -- [files] [edits]`
//!
//! Builds a project of entities and functions in path order, then times each
//! fold `index_snapshot` reads, cold and after declaration and body edits to
//! one entity, and counts the Salsa queries each edit executes and validates.
//!
//! Set `DURABLE=1` to create the project with medium durability, so each
//! low-durability edit leaves every other file's memos shallowly valid.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use salp_bedrock::index_queries::{
    file_facts, file_inventory, index_snapshot, pack_roots_id, warm_index_stage, IndexDatabase,
    IndexWorkspace, SourceFile,
};
use salsa::{Database, Setter};

const STAGES: [&str; 7] = [
    "project_translations",
    "project_languages",
    "resolution_catalogs",
    "resolved_lightning",
    "project_components",
    "unreferenced_translations",
    "index_snapshot",
];

fn entity(i: usize, identifier: &str, health: u32) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{identifier}","is_spawnable":true,"properties":{{"demo:state_{i}":{{"type":"int","range":[0,3],"default":0}}}}}},"component_groups":{{"demo:baby_{i}":{{"minecraft:is_baby":{{}}}}}},"components":{{"minecraft:health":{{"value":{health}}},"minecraft:type_family":{{"family":["demo","mob"]}}}},"events":{{"demo:grow_{i}":{{"remove":{{"component_groups":["demo:baby_{i}"]}}}}}}}}}}"#
    )
}

/// Time every stage in order; the last one builds the index itself.
fn stages(db: &IndexDatabase, workspace: IndexWorkspace) -> [Duration; 7] {
    let mut times = [Duration::ZERO; 7];
    for (stage, time) in times.iter_mut().enumerate() {
        let started = Instant::now();
        warm_index_stage(db, workspace, stage);
        *time = started.elapsed();
    }
    times
}

fn print_stages(label: &str, times: &[Duration; 7]) {
    let total: Duration = times.iter().sum();
    println!("{label}: total {total:.2?}");
    for (name, time) in STAGES.iter().zip(times) {
        println!("  {name:<22} {time:>10.2?}");
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let count = args
        .next()
        .map_or(5_000, |n| n.parse().expect("file count"));
    let edits = args.next().map_or(20, |n| n.parse().expect("edit count"));
    let durability = if std::env::var_os("DURABLE").is_some() {
        salsa::Durability::MEDIUM
    } else {
        salsa::Durability::LOW
    };

    let executed = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&executed);
    let mut db = IndexDatabase::with_events(Box::new(move |event| match event.kind {
        salsa::EventKind::WillExecute { database_key } => {
            observed
                .lock()
                .unwrap()
                .push((true, database_key.ingredient_index()));
        }
        salsa::EventKind::DidValidateMemoizedValue { database_key } => {
            observed
                .lock()
                .unwrap()
                .push((false, database_key.ingredient_index()));
        }
        _ => {}
    }));
    let mut paths = (0..count)
        .map(|i| {
            let (path, source) = if i % 2 == 0 {
                (
                    format!("BP/entities/e_{i:05}.json"),
                    entity(i, &format!("e{i}"), 10),
                )
            } else {
                (
                    format!("BP/functions/f_{i:05}.mcfunction"),
                    format!("say {i}\n"),
                )
            };
            (path, source)
        })
        .collect::<Vec<_>>();
    // Projects list their files in path order.
    paths.sort();
    let files = paths
        .into_iter()
        .map(|(path, source)| {
            SourceFile::builder(path, source.into(), false)
                .durability(durability)
                .new(&db)
        })
        .collect::<Vec<_>>();
    let edited = files[0];
    let workspace = IndexWorkspace::builder(
        String::new(),
        None,
        None,
        Vec::new(),
        None,
        Default::default(),
        Some("BP".into()),
        Some("RP".into()),
        None,
        None,
        files,
    )
    .durability(durability)
    .new(&db);

    let cold = stages(&db, workspace);
    print_stages(&format!("cold, {count} files"), &cold);
    executed.lock().unwrap().clear();

    for (label, declaration) in [("declaration edit", true), ("body edit", false)] {
        let mut sums = [Duration::ZERO; 7];
        let mut counts = BTreeMap::<String, (usize, usize)>::new();
        let mut own = Duration::ZERO;
        for edit in 0..edits {
            let source = if declaration {
                entity(0, &format!("e0_{label}_{edit}").replace(' ', "_"), 10)
            } else {
                entity(0, "e0", 11 + edit as u32)
            };
            edited
                .set_revision(&mut db)
                .with_durability(salsa::Durability::LOW)
                .to(source.into());
            // The edited file's own facts, before any fold reads them.
            let started = Instant::now();
            let roots = *pack_roots_id(&db, workspace);
            file_facts(&db, edited, roots, *file_inventory(&db, workspace));
            own += started.elapsed();
            let times = stages(&db, workspace);
            for (sum, time) in sums.iter_mut().zip(times) {
                *sum += time;
            }
            for (execute, index) in executed.lock().unwrap().drain(..) {
                let count = counts
                    .entry(db.ingredient_debug_name(index).into_owned())
                    .or_default();
                if execute {
                    count.0 += 1;
                } else {
                    count.1 += 1;
                }
            }
        }
        let average = sums.map(|sum| sum / edits as u32);
        println!("{label}: edited file's facts {:.2?}", own / edits as u32);
        print_stages(
            &format!("{label}, then the folds, average of {edits}"),
            &average,
        );
        println!(
            "  per edit: {:<26} {:>9} {:>9}",
            "query", "executed", "validated"
        );
        let per_edit = |count: usize| count as f64 / edits as f64;
        for (name, (executed, validated)) in counts {
            println!(
                "    {name:<34} {:>9.1} {:>9.1}",
                per_edit(executed),
                per_edit(validated)
            );
        }
    }
    std::hint::black_box(index_snapshot(&db, workspace));
}
