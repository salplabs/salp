//! Where the project index spends its time after one edit.
//!
//! `cargo run --release -p salp_bedrock --example index_rebuild_profile -- [files] [edits]`
//!
//! Builds a project of entities and functions in path order, then times each
//! stage of the index, cold and after declaration and body edits to one
//! entity. The edits run once on an unshared database and once while a reader
//! holds the snapshot before each edit, which makes the edit copy what it
//! changes. Also prints how many edits kept the same index.

use std::sync::Arc;
use std::time::{Duration, Instant};

use salp_bedrock::index_queries::{
    index_snapshot, pack_feature_groups, warm_index_stage, IndexDatabase, IndexWorkspace,
    IndexWorkspaceInputs, SourceFile,
};

const STAGES: [&str; 4] = [
    "facts",
    "schema_context",
    "index_snapshot",
    "feature_groups",
];
type Times = [Duration; STAGES.len()];

fn entity(i: usize, identifier: &str, health: u32) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{identifier}","is_spawnable":true,"properties":{{"demo:state_{i}":{{"type":"int","range":[0,3],"default":0}}}}}},"component_groups":{{"demo:baby_{i}":{{"minecraft:is_baby":{{}}}}}},"components":{{"minecraft:health":{{"value":{health}}},"minecraft:type_family":{{"family":["demo","mob"]}}}},"events":{{"demo:grow_{i}":{{"remove":{{"component_groups":["demo:baby_{i}"]}}}}}}}}}}"#
    )
}

/// Time every stage in order; each reads what the ones before it derived.
fn stages(db: &IndexDatabase, workspace: IndexWorkspace) -> Times {
    std::array::from_fn(|stage| {
        let started = Instant::now();
        if stage < STAGES.len() - 1 {
            warm_index_stage(db, workspace, stage);
        } else {
            std::hint::black_box(pack_feature_groups(db, workspace));
        }
        started.elapsed()
    })
}

fn print_stages(label: &str, times: &Times) {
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
    let edits: u32 = args.next().map_or(20, |n| n.parse().expect("edit count"));

    let mut db = IndexDatabase::default();
    let mut paths = (0..count)
        .map(|i| {
            if i % 2 == 0 {
                (
                    format!("BP/entities/e_{i:05}.json"),
                    entity(i, &format!("e{i}"), 10),
                )
            } else {
                (
                    format!("BP/functions/f_{i:05}.mcfunction"),
                    format!("say {i}\n"),
                )
            }
        })
        .collect::<Vec<_>>();
    // Projects list their files in path order.
    paths.sort();
    let files = paths
        .into_iter()
        .map(|(path, source)| SourceFile::new(db.write(), path, source.into(), false))
        .collect::<Vec<_>>();
    let edited = files[0];
    let workspace = IndexWorkspace::new(
        db.write(),
        IndexWorkspaceInputs {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            files,
            ..Default::default()
        },
    );

    print_stages(&format!("cold, {count} files"), &stages(&db, workspace));

    for shared in [false, true] {
        for (label, declaration) in [("declaration edit", true), ("body edit", false)] {
            let mut sums = Times::default();
            let mut write = Duration::ZERO;
            let mut kept = 0;
            for edit in 0..edits {
                let source = if declaration {
                    entity(0, &format!("e0_{edit}_{shared}"), 10)
                } else {
                    entity(0, "e0", 11 + edit)
                };
                let index = Arc::downgrade(&index_snapshot(&db, workspace).index);
                let reader = shared.then(|| db.clone());
                let started = Instant::now();
                edited.set_revision(db.write(), source.into());
                write += started.elapsed();
                let times = stages(&db, workspace);
                for (sum, time) in sums.iter_mut().zip(times) {
                    *sum += time;
                }
                let next = Arc::downgrade(&index_snapshot(&db, workspace).index);
                kept += u32::from(index.ptr_eq(&next));
                drop(reader);
            }
            let held = if shared {
                "under a snapshot"
            } else {
                "unshared"
            };
            println!(
                "{label}, {held}: write {:.2?}, same index after {kept} of {edits}",
                write / edits
            );
            print_stages(
                &format!("then the stages, average of {edits}"),
                &sums.map(|sum| sum / edits),
            );
        }
    }
}
