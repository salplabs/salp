//! Assembling a jigsaw structure for the next seed, as dragging the seed does.
use std::{collections::BTreeMap, hint::black_box, sync::Arc};

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use salp_bedrock::index_queries::{
    jigsaw_preview_sources, IndexDatabase, IndexWorkspace, JigsawPreviewSources, SourceFile,
};
use salp_bedrock_formats::structure::{McStructureBlock, McStructureDocument, McStructureSize};
use salp_bedrock_formats::{NbtCompound, NbtTag};
use serde_json::json;

const SOURCE: &str = "BP/worldgen/structures/village.json";
const SIZE: McStructureSize = McStructureSize {
    x: 16,
    y: 12,
    z: 16,
};

fn block(name: &str, states: &[(&str, i32)]) -> McStructureBlock {
    McStructureBlock {
        name: format!("minecraft:{name}"),
        states: states
            .iter()
            .map(|(key, value)| ((*key).to_owned(), NbtTag::Int(*value)))
            .collect::<NbtCompound>(),
        version: 18168865,
    }
}

/// A building with a connector on each side, all leading to `demo:pieces`.
fn building(variant: u32) -> Arc<[u8]> {
    let mut document = McStructureDocument::create(SIZE, McStructureBlock::air()).unwrap();
    let palette = (0..24)
        .map(|index| match index % 3 {
            0 => block(&format!("wood_{variant}_{index}"), &[]),
            1 => block("oak_stairs", &[("weirdo_direction", index / 3 % 4)]),
            _ => block("furnace", &[("facing_direction", 2 + index / 3 % 4)]),
        })
        .collect::<Vec<_>>();
    for x in 0..SIZE.x {
        for y in 0..SIZE.y {
            for z in 0..SIZE.z {
                if !(x + y + z + variant).is_multiple_of(3) {
                    let block = &palette[((x * 7 + y * 5 + z * 3) % 24) as usize];
                    document.set_block(x, y, z, block.clone()).unwrap();
                }
            }
        }
    }
    for (x, z, facing) in [(0, 8, 4), (15, 7, 5), (7, 0, 2), (8, 15, 3)] {
        document
            .set_block(x, 0, z, block("jigsaw", &[("facing_direction", facing)]))
            .unwrap();
        let connector = salp_protocol::JigsawConnectorData {
            name: "demo:side".into(),
            target: "demo:side".into(),
            target_pool: "demo:pieces".into(),
            final_state: "minecraft:grass_path".into(),
            joint: "rollable".into(),
            selection_priority: 0,
            placement_priority: 0,
        };
        document.set_jigsaw(x, 0, z, &connector).unwrap();
    }
    document.to_bytes().unwrap().into()
}

fn sources(processors: bool) -> JigsawPreviewSources {
    let db = IndexDatabase::default();
    let elements = (0..6)
        .map(|index| {
            let mut element = json!({"element_type": "minecraft:single_pool_element", "location": format!("demo/building_{index}")});
            if processors {
                element["processors"] = json!("demo:aging");
            }
            json!({"element": element, "weight": 1 + index % 3})
        })
        .collect::<Vec<_>>();
    let mut files = [
        (
            SOURCE,
            json!({"minecraft:jigsaw": {"description": {"identifier": "demo:village"}, "start_pool": "demo:pieces", "max_depth": 5, "max_distance_from_center": 80}}),
        ),
        (
            "BP/worldgen/template_pools/pieces.json",
            json!({"minecraft:template_pool": {"description": {"identifier": "demo:pieces"}, "elements": elements}}),
        ),
        (
            "BP/worldgen/processors/aging.json",
            json!({"minecraft:processor_list": {"description": {"identifier": "demo:aging"}, "processors": [{"processor_type": "minecraft:rule", "rules": [{"input_predicate": {"predicate_type": "minecraft:random_block_match", "block": "minecraft:furnace", "probability": 0.3}, "output_state": {"name": "minecraft:cobblestone"}}]}]}}),
        ),
    ]
    .map(|(path, value)| SourceFile::new(&db, path.into(), value.to_string().into(), false))
    .to_vec();
    files.extend((0..6).map(|index| {
        SourceFile::builder(
            format!("BP/structures/demo/building_{index}.mcstructure"),
            "".into(),
            false,
        )
        .bytes(Some(building(index)))
        .new(&db)
    }));
    let workspace = IndexWorkspace::new(
        &db,
        String::new(),
        None,
        None,
        Vec::new(),
        None,
        BTreeMap::new(),
        Some("BP".into()),
        None,
        None,
        None,
        files,
    );
    jigsaw_preview_sources(&db, workspace, SOURCE).unwrap()
}

fn benchmarks(c: &mut Criterion) {
    let mut group = c.benchmark_group("jigsaw_preview");
    group.sample_size(20);
    for (name, processors) in [("plain", false), ("processors", true)] {
        let sources = sources(processors);
        let pieces = sources.assemble(SOURCE, 1, None).unwrap().piece_count;
        assert!(pieces > 20, "{pieces} pieces");
        let mut seed = 0;
        group.bench_function(BenchmarkId::new(name, pieces), |b| {
            b.iter(|| {
                seed = seed % 16 + 1;
                black_box(sources.assemble(SOURCE, seed, None).unwrap())
            })
        });
    }
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
