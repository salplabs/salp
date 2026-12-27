//! Isolated PR-287 attachment-edit workload; opening and saving are untimed.
use salp_bedrock_formats::{
    encode_structure_scene_patch, nbt::write_nbt, McStructureBlock, McStructureDocument,
    McStructureSession, McStructureSize, NbtCompound, NbtTag, StructureEdit, StructureLayer,
    VoxelCellData,
};
use std::{hint::black_box, time::Instant};
fn digest(bytes: &[u8]) -> u64 {
    bytes.iter().fold(14695981039346656037u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(1099511628211)
    })
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let size: u32 = args.get(1).and_then(|v| v.parse().ok()).unwrap_or(64);
    let repeats: usize = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(20);
    let stone = McStructureBlock {
        name: "minecraft:stone".into(),
        states: Default::default(),
        version: 1,
    };
    let doc = McStructureDocument::create(
        McStructureSize {
            x: size,
            y: size,
            z: size,
        },
        stone.clone(),
    )
    .unwrap();
    let bytes = doc.to_bytes().unwrap();
    let edit = StructureEdit {
        x: 8,
        y: 8,
        z: 8,
        palette_index: -1,
        layer: StructureLayer::Primary,
        block: Some(stone),
        voxel_data: Some(VoxelCellData {
            position_data: Some(
                write_nbt(&NbtCompound::from_iter([(
                    "future_data".into(),
                    NbtTag::Long(i64::MAX),
                )]))
                .unwrap(),
            ),
            ..Default::default()
        }),
    };
    let mut ns = Vec::new();
    let mut output_bytes = 0;
    let mut result_digest = 0;
    let mut meshed_regions = 0;
    for _ in 0..repeats {
        let mut session = McStructureSession::open(&bytes).unwrap();
        let start = Instant::now();
        let patch = black_box(
            session
                .apply_edits_patch(std::slice::from_ref(&edit))
                .unwrap(),
        );
        ns.push(start.elapsed().as_nanos() as u64);
        output_bytes = encode_structure_scene_patch(&patch).unwrap().len();
        meshed_regions = patch
            .reset
            .as_ref()
            .map_or(patch.regions.len(), |v| v.regions.len());
        result_digest = digest(&session.write().unwrap());
        session.undo_patch().unwrap();
        assert_eq!(session.write().unwrap(), bytes);
        session.redo_patch().unwrap();
        assert_eq!(digest(&session.write().unwrap()), result_digest);
    }
    println!(
        "{}",
        serde_json::json!({"case":"attachment","size":size,"samples_ns":ns,"output_bytes":output_bytes,"meshed_regions":meshed_regions,"digest":result_digest.to_string()})
    );
}
