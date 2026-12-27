//! Block texture tile decoding: PNG and TGA textures into 64×64 RGBA tiles,
//! the work a world's `blockTextures` batch does per distinct image.
//!
//! `cargo bench -p salp_bedrock_formats --bench texture_tiles`
//!
//! Synthetic inputs cover the common shapes: 16×16 blocks, a 16×512
//! flipbook strip (only its first frame decodes) and a 64×64 model sheet.
use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock_formats::texture_tiles::{decode_tile, TileFormat, TileMode, TileScratch};
use std::hint::black_box;

const TILE: usize = 64;

fn png(width: u32, height: u32) -> Vec<u8> {
    let rgba: Vec<u8> = (0..width * height)
        .flat_map(|index| {
            let value = (index.wrapping_mul(2_654_435_761) >> 24) as u8;
            [
                value,
                value / 2,
                255 - value,
                if value > 20 { 255 } else { 0 },
            ]
        })
        .collect();
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgba);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&rgba).unwrap();
    writer.finish().unwrap();
    bytes
}

fn tiles(c: &mut Criterion) {
    let mut group = c.benchmark_group("texture_tiles");
    let mut out = vec![0u8; TILE * TILE * 4];
    let mut scratch = TileScratch::default();
    for (name, bytes, mode) in [
        ("block_16", png(16, 16), TileMode::Frame),
        ("flipbook_16x512", png(16, 512), TileMode::Frame),
        ("sheet_64", png(64, 64), TileMode::Sheet),
    ] {
        group.bench_function(name, |b| {
            b.iter(|| {
                decode_tile(
                    TileFormat::Png,
                    black_box(&bytes),
                    mode,
                    TILE,
                    &mut out,
                    &mut scratch,
                )
            })
        });
    }
    group.finish();
}

criterion_group!(benches, tiles);
criterion_main!(benches);
