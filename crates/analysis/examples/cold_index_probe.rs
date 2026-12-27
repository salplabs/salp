//! Time project install, the first project index and pack feature groups on a
//! real directory. With a jigsaw source path, also time its preview from the
//! retained index against rebuilding it from every jigsaw file and structure.
//!
//! `cargo run --release -p salp_analysis --example cold_index_probe -- <project> [jigsaw-source] [repeats]`
use salp_analysis::{Analysis, WorkspaceSnapshot};
use salp_bedrock::jigsaw_assembly::{
    assemble_project_jigsaw_preview, JigsawProjectFile, JigsawStructureFile,
};
use std::time::{Duration, Instant};

mod support;

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1e3
}

fn median(mut samples: Vec<Duration>) -> f64 {
    samples.sort();
    ms(samples[samples.len() / 2])
}

fn main() {
    let mut args = std::env::args().skip(1);
    let root = std::path::PathBuf::from(args.next().expect("project dir"));
    let jigsaw_source = args.next();
    let repeats: usize = args.next().map_or(20, |repeats| repeats.parse().unwrap());
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let config_source = std::fs::read_to_string(root.join("config.json")).unwrap();
    let mut files = Vec::new();
    support::Files {
        index_binaries: true,
        skip_git: false,
    }
    .collect(&root, &root, &mut files);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let count = files.len();
    let mut analysis = Analysis::try_new().unwrap();
    let start = Instant::now();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///probe".into(),
            config_source: config_source.clone(),
            files: files.clone(),
            revision: 1,
        })
        .unwrap();
    let installed = start.elapsed();
    let index = analysis.project_index().unwrap();
    let indexed = start.elapsed();
    let groups = analysis.pack_feature_groups();
    let grouped = start.elapsed();
    let members: usize = groups.iter().map(|group| group.members.len()).sum();
    print!(
        "{{\"files\":{count},\"install_ms\":{:.3},\"index_ms\":{:.3},\"groups_ms\":{:.3},\"total_ms\":{:.3},\"groups\":{},\"members\":{members},\"digest\":\"{:016x}\"",
        ms(installed),
        ms(indexed - installed),
        ms(grouped - indexed),
        ms(grouped),
        groups.len(),
        index.declarations_fingerprint()
    );
    if let Some(source) = jigsaw_source {
        let preview = || {
            let sources = analysis
                .jigsaw_preview_sources(&source)
                .unwrap()
                .expect("jigsaw view");
            sources.assemble(&source, 0, None).expect("preview")
        };
        let start = Instant::now();
        let first = preview();
        let cold = start.elapsed();
        let indexed = median(
            (0..repeats)
                .map(|_| {
                    let start = Instant::now();
                    std::hint::black_box(preview());
                    start.elapsed()
                })
                .collect(),
        );
        // What each preview rebuilt before: every jigsaw JSON file and every
        // structure's bytes, parsed and decoded from scratch.
        let snapshot = || {
            let mut jsons = Vec::new();
            let mut structures = Vec::new();
            for file in &files {
                if let Some(bytes) = &file.bytes {
                    structures.push(JigsawStructureFile {
                        path: file.path.clone(),
                        bytes: bytes.to_vec(),
                    });
                } else if file.path.contains("/worldgen/") && file.path.ends_with(".json") {
                    jsons.push(JigsawProjectFile {
                        path: file.path.clone(),
                        source: file.source.to_string(),
                    });
                }
            }
            (jsons, structures)
        };
        let rebuilt = median(
            (0..repeats)
                .map(|_| {
                    let (jsons, structures) = snapshot();
                    let start = Instant::now();
                    std::hint::black_box(
                        assemble_project_jigsaw_preview(
                            &config_source,
                            &source,
                            jsons,
                            structures,
                            0,
                            None,
                        )
                        .expect("snapshot preview"),
                    );
                    start.elapsed()
                })
                .collect(),
        );
        let (jsons, structures) = snapshot();
        let payload: usize = jsons.iter().map(|file| file.source.len()).sum::<usize>()
            + structures
                .iter()
                .map(|file| file.bytes.len())
                .sum::<usize>();
        print!(
            ",\"jigsaw\":{{\"pieces\":{},\"cold_ms\":{:.3},\"indexed_ms\":{indexed:.3},\"rebuilt_ms\":{rebuilt:.3},\"rebuilt_payload_bytes\":{payload}}}",
            first.piece_count,
            ms(cold),
        );
    }
    println!("}}");
}
