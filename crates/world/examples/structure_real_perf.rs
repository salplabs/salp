//! Open, mesh, edit and save timings for a real `.mcstructure` file, or for a
//! noisy synthetic structure when given `XxYxZ` instead of a path.
//!
//! `cargo run --profile fast-release -p salp_world --example structure_real_perf -- <file|256x64x256> [repeats] [save-input-to]`
//!
//! Iterate with `fast-release`; take the numbers you report from `--release`.
use salp_bedrock_formats::{
    encode_structure_scene_patch, encode_structure_scene_snapshot, McStructureBlock,
    McStructureDocument, McStructureSession, McStructureSize, StructureEdit, StructureLayer,
};
use std::hint::black_box;
use std::time::Instant;

fn block(name: &str) -> McStructureBlock {
    McStructureBlock {
        name: name.into(),
        states: Default::default(),
        version: 1,
    }
}

fn synthetic(size: McStructureSize) -> Vec<u8> {
    let mut document = McStructureDocument::create(size, McStructureBlock::air()).unwrap();
    let names = [
        "minecraft:stone",
        "minecraft:dirt",
        "minecraft:glass",
        "minecraft:oak_planks",
    ];
    let mut edits = Vec::new();
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    for x in 0..size.x {
        for y in 0..size.y {
            for z in 0..size.z {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                // Solid ground with a noisy surface, like a built area.
                if y < size.y / 2 || state.is_multiple_of(4) {
                    edits.push(StructureEdit {
                        x,
                        y,
                        z,
                        palette_index: -1,
                        layer: StructureLayer::Primary,
                        block: Some(block(names[(state >> 8) as usize % names.len()])),
                        voxel_data: None,
                    });
                }
            }
        }
    }
    document.apply_edits(&edits).unwrap();
    document.to_bytes().unwrap()
}

fn digest(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(0xcbf2_9ce4_8422_2325u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x100_0000_01b3)
        })
        .to_string()
}

fn median(mut samples: Vec<f64>) -> f64 {
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let input = args
        .get(1)
        .expect("usage: structure_real_perf <file|XxYxZ> [repeats] [save-input-to]");
    let repeats: usize = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(10);
    let bytes = match input
        .split('x')
        .map(str::parse)
        .collect::<Result<Vec<u32>, _>>()
    {
        Ok(axes) if axes.len() == 3 => synthetic(McStructureSize {
            x: axes[0],
            y: axes[1],
            z: axes[2],
        }),
        _ => std::fs::read(input).unwrap(),
    };
    // A third argument saves the input, so memory can be measured from a file.
    if let Some(path) = args.get(3) {
        std::fs::write(path, &bytes).unwrap();
    }
    let ms = |start: Instant| start.elapsed().as_secs_f64() * 1e3;
    let (mut open, mut scene, mut edit, mut save) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut saved = Vec::new();
    let (mut scene_digest, mut patch_digest) = (String::new(), String::new());
    let mut voxels = 0;
    for _ in 0..repeats {
        let start = Instant::now();
        let mut session = McStructureSession::open(&bytes).unwrap();
        open.push(ms(start));
        let start = Instant::now();
        let snapshot = black_box(session.scene_snapshot());
        scene.push(ms(start));
        voxels = (snapshot.size.x * snapshot.size.y * snapshot.size.z) as usize;
        scene_digest = digest(&encode_structure_scene_snapshot(&snapshot).unwrap());
        let start = Instant::now();
        let patch = black_box(
            session
                .apply_edits_patch(&[StructureEdit {
                    // Inside one render region; border cells also remesh neighbors.
                    x: snapshot.size.x / 2 + 5,
                    y: snapshot.size.y / 2 + 5,
                    z: snapshot.size.z / 2 + 5,
                    palette_index: -1,
                    layer: StructureLayer::Primary,
                    block: Some(block("minecraft:gold_block")),
                    voxel_data: None,
                }])
                .unwrap(),
        );
        edit.push(ms(start));
        patch_digest = digest(&encode_structure_scene_patch(&patch).unwrap());
        let start = Instant::now();
        saved = black_box(session.write().unwrap());
        save.push(ms(start));
    }
    println!(
        "{}",
        serde_json::json!({
            "input_bytes": bytes.len(),
            "voxels": voxels,
            "open_ms": median(open),
            "scene_ms": median(scene),
            "edit_ms": median(edit),
            "save_ms": median(save),
            "saved_bytes": saved.len(),
            "saved_digest": digest(&saved),
            "scene_digest": scene_digest,
            "patch_digest": patch_digest,
        })
    );
}
