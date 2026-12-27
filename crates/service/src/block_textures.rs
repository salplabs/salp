//! `BlockTextures`: texture references resolved by the layered index
//! (`Layers::texture_file`), read and decoded into one array of RGBA tiles.
//!
//! Only the pack layer snapshot touches the language session; reading and
//! decoding run on blocking workers, so a world's textures never queue
//! behind diagnostics. References naming the same image share a tile, every
//! tile decodes straight into its slice of one pixel buffer, and each worker
//! reuses one set of decode buffers and its own reader of the release ZIP.

use std::collections::HashMap;
use std::sync::Arc;

use salp_bedrock::{Layers, PackLayer, VanillaLayer};
use salp_bedrock_formats::texture_tiles::{
    decode_tile, TileError, TileFormat, TileMode, TileScratch,
};
use salp_protocol::{
    BlockTextureArray, HostError, TextureOverlay, VanillaVersion, BLOCK_TEXTURE_MISSING,
    BLOCK_TEXTURE_UNDECODED,
};

use crate::host::Host;
use crate::vanilla::{Pack, PackReader};

const MAX_TILE: u32 = 256;

pub(crate) struct BlockTextureQuery {
    pub(crate) frames: Vec<String>,
    pub(crate) sheets: Vec<String>,
    pub(crate) tile: u32,
    pub(crate) overlays: Vec<TextureOverlay>,
    pub(crate) vanilla: Option<VanillaVersion>,
}

/// Where one tile's encoded bytes come from.
#[derive(Debug, Clone, Copy)]
enum Source {
    /// `buffers[index]`: an unsaved overlay or a project file already read.
    Buffer(usize),
    /// The release file at `files[tile][offset..]` (past the `__vanilla__/` prefix).
    Vanilla(usize),
    Missing,
}

#[derive(Debug, Clone, Copy)]
struct Job {
    format: Option<TileFormat>,
    mode: TileMode,
    source: Source,
}

/// Answer over the session's project layer (when given) and the release.
pub(crate) async fn answer<H: Host>(
    service: &crate::Service<H>,
    session_id: Option<String>,
    query: BlockTextureQuery,
) -> Result<BlockTextureArray, HostError> {
    let (project, fs) = match session_id {
        Some(session_id) => {
            let (layer, fs) = service.state.languages.texture_layer(&session_id).await?;
            (layer, Some(fs))
        }
        None => (None, None),
    };
    let vanilla = match &query.vanilla {
        Some(version) => crate::vanilla::files(&service.host, &service.state.vanilla, version)
            .await
            .ok(),
        None => None,
    };
    let tile = query.tile.clamp(1, MAX_TILE);
    let mut plan = plan(
        project.as_ref(),
        vanilla.as_ref().map(|(_, layer)| layer.as_ref()),
        &query.frames,
        &query.sheets,
        query.overlays,
    );
    if let Some(fs) = fs {
        plan.read_project(fs.as_ref()).await;
    }
    let pack = vanilla.map(|(pack, _)| pack);
    service
        .host()
        .spawn_blocking(move || plan.decode(pack.as_ref(), tile as usize))
        .await
}

/// The answer's tiles and where each comes from, before any image is read.
struct Plan {
    /// Tile index of each reference, frames then sheets.
    indices: Vec<u32>,
    /// Answer path of each tile.
    files: Vec<String>,
    jobs: Vec<Job>,
    buffers: Vec<Vec<u8>>,
    /// Tiles whose project file is still to be read, with their paths.
    reads: Vec<(usize, camino::Utf8PathBuf)>,
}

fn plan(
    project: Option<&PackLayer>,
    vanilla: Option<&VanillaLayer>,
    frames: &[String],
    sheets: &[String],
    overlays: Vec<TextureOverlay>,
) -> Plan {
    let layers = Layers::new(project, vanilla);
    let references = frames
        .iter()
        .map(|reference| (reference, TileMode::Frame))
        .chain(sheets.iter().map(|reference| (reference, TileMode::Sheet)));
    let mut tiles: HashMap<(String, bool), u32> = HashMap::new();
    let mut plan = Plan {
        indices: Vec::with_capacity(frames.len() + sheets.len()),
        files: Vec::new(),
        jobs: Vec::new(),
        buffers: Vec::with_capacity(overlays.len()),
        reads: Vec::new(),
    };
    let mut overlay_index: HashMap<String, usize> = HashMap::with_capacity(overlays.len());
    for overlay in overlays {
        overlay_index.insert(normalize(&overlay.path), plan.buffers.len());
        plan.buffers.push(overlay.bytes.into());
    }
    // Unsaved images answer first, even before the index knows their file.
    let buffered = |path: &str| overlay_index.contains_key(path);
    for (reference, mode) in references {
        let Some(file) = layers.texture_file_buffered(reference, &buffered) else {
            plan.indices.push(BLOCK_TEXTURE_MISSING);
            continue;
        };
        let key = (file, mode == TileMode::Sheet);
        if let Some(&index) = tiles.get(&key) {
            plan.indices.push(index);
            continue;
        }
        let (file, _) = &key;
        let index = plan.files.len();
        let format = TileFormat::of_path(file);
        let source = match vanilla.and_then(|vanilla| vanilla.canonical_path(file)) {
            // The client decodes formats this service does not; never read them here.
            _ if format.is_none() => Source::Missing,
            Some(canonical) => Source::Vanilla(file.len() - canonical.len()),
            None => match overlay_index.get(&normalize(file)) {
                Some(&buffer) => Source::Buffer(buffer),
                None => {
                    plan.reads
                        .push((index, camino::Utf8PathBuf::from(file.as_str())));
                    Source::Missing
                }
            },
        };
        plan.jobs.push(Job {
            format,
            mode,
            source,
        });
        plan.files.push(file.clone());
        plan.indices.push(index as u32);
        tiles.insert(key, index as u32);
    }
    plan
}

fn normalize(path: &str) -> String {
    path.trim_start_matches(['/', '\\']).replace('\\', "/")
}

impl Plan {
    /// Read every project image in one filesystem batch.
    async fn read_project(&mut self, fs: &dyn salp_fs::ProjectFs) {
        if self.reads.is_empty() {
            return;
        }
        let paths: Vec<camino::Utf8PathBuf> =
            self.reads.iter().map(|(_, path)| path.clone()).collect();
        let Ok(results) = fs.read_batch_with_metadata(&paths).await else {
            return;
        };
        for ((tile, _), result) in self.reads.drain(..).zip(results) {
            if let Ok((bytes, _)) = result {
                self.jobs[tile].source = Source::Buffer(self.buffers.len());
                self.buffers.push(bytes);
            }
        }
    }

    fn decode(self, pack: Option<&Arc<Pack>>, tile: usize) -> Result<BlockTextureArray, HostError> {
        let too_large = || {
            crate::error::invalid(
                "Texture array is too large. Request fewer tiles or a smaller tile size.",
            )
        };
        let tile_bytes = tile
            .checked_mul(tile)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or_else(too_large)?;
        let len = self
            .jobs
            .len()
            .checked_mul(tile_bytes)
            .ok_or_else(too_large)?;
        let mut pixels = Vec::new();
        pixels.try_reserve_exact(len).map_err(|_| too_large())?;
        pixels.resize(len, 0u8);
        let mut colors = vec![BLOCK_TEXTURE_MISSING; self.jobs.len()];
        let decode_one = |worker: &mut Worker, job: &Job, file: &str, out: &mut [u8]| {
            worker.decode(job, file, &self.buffers, tile, out)
        };
        #[cfg(not(target_arch = "wasm32"))]
        {
            use rayon::prelude::*;
            pixels
                .par_chunks_mut(tile_bytes)
                .zip(colors.par_iter_mut())
                .zip(self.jobs.par_iter().zip(self.files.par_iter()))
                .with_min_len(16)
                .for_each_init(
                    || Worker::new(pack),
                    |worker, ((out, color), (job, file))| {
                        *color = decode_one(worker, job, file, out);
                    },
                );
        }
        #[cfg(target_arch = "wasm32")]
        {
            let mut worker = Worker::new(pack);
            for (((out, color), job), file) in pixels
                .chunks_exact_mut(tile_bytes)
                .zip(colors.iter_mut())
                .zip(&self.jobs)
                .zip(&self.files)
            {
                *color = decode_one(&mut worker, job, file, out);
            }
        }
        let mut indices = Vec::with_capacity(self.indices.len() * 4);
        for &index in &self.indices {
            let failed =
                index == BLOCK_TEXTURE_MISSING || colors[index as usize] == BLOCK_TEXTURE_MISSING;
            let index = if failed { BLOCK_TEXTURE_MISSING } else { index };
            indices.extend_from_slice(&index.to_le_bytes());
        }
        let mut color_bytes = Vec::with_capacity(colors.len() * 4);
        for color in colors {
            color_bytes.extend_from_slice(&color.to_le_bytes());
        }
        Ok(BlockTextureArray {
            tile: tile as u32,
            files: self.files,
            indices: indices.into(),
            colors: color_bytes.into(),
            pixels: pixels.into(),
        })
    }
}

/// One decoding thread's reusable buffers and release reader.
struct Worker {
    scratch: TileScratch,
    bytes: Vec<u8>,
    reader: Option<PackReader>,
}

impl Worker {
    fn new(pack: Option<&Arc<Pack>>) -> Self {
        Self {
            scratch: TileScratch::default(),
            bytes: Vec::new(),
            reader: pack.map(Pack::reader),
        }
    }

    /// The tile's average color; [`BLOCK_TEXTURE_UNDECODED`] for a format
    /// the client decodes, or [`BLOCK_TEXTURE_MISSING`] when it could
    /// not be read or decoded.
    fn decode(
        &mut self,
        job: &Job,
        file: &str,
        buffers: &[Vec<u8>],
        tile: usize,
        out: &mut [u8],
    ) -> u32 {
        let Some(format) = job.format else {
            return BLOCK_TEXTURE_UNDECODED;
        };
        let bytes = match job.source {
            Source::Buffer(index) => buffers[index].as_slice(),
            Source::Vanilla(offset) => {
                let Some(reader) = self.reader.as_mut() else {
                    return BLOCK_TEXTURE_MISSING;
                };
                if !reader.read_into(&file[offset..], &mut self.bytes) {
                    return BLOCK_TEXTURE_MISSING;
                }
                self.bytes.as_slice()
            }
            Source::Missing => return BLOCK_TEXTURE_MISSING,
        };
        match decode_tile(format, bytes, job.mode, tile, out, &mut self.scratch) {
            Ok(color) => color,
            // Variants this decoder skips (color-mapped or 16-bit TGA) go to
            // the client's codecs, like JPEG and WebP; corrupt or oversized
            // images are missing for every decoder.
            Err(TileError::Unsupported(_)) => BLOCK_TEXTURE_UNDECODED,
            Err(_) => BLOCK_TEXTURE_MISSING,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(rgba: [u8; 4]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&rgba).unwrap();
        writer.finish().unwrap();
        bytes
    }

    fn project(files: &[&str]) -> PackLayer {
        salp_bedrock::ProjectIndexSession::from_files(
            salp_bedrock_catalog::BedrockProjectSettings::default(),
            files
                .iter()
                .map(|path| salp_bedrock::BedrockProjectFile {
                    path: (*path).into(),
                    source: "".into(),
                })
                .collect(),
            salp_bedrock_catalog::PackRoots {
                resource_pack: Some("RP".into()),
                ..salp_bedrock_catalog::PackRoots::default()
            },
        )
        .pack_layer()
    }

    fn le(bytes: &[u8]) -> Vec<u32> {
        bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|chunk| u32::from_le_bytes(*chunk))
            .collect()
    }

    #[test]
    fn oversized_texture_arrays_fail_instead_of_truncating_the_pixel_buffer() {
        let image = png([10, 20, 30, 255]);
        let frames: Vec<_> = (0..16384)
            .map(|i| format!("textures/blocks/{i}.png"))
            .collect();
        let overlays = frames
            .iter()
            .map(|path| TextureOverlay {
                path: format!("RP/{path}"),
                bytes: image.clone().into(),
            })
            .collect();
        let plan = plan(Some(&project(&[])), None, &frames, &[], overlays);
        assert_eq!(plan.jobs.len(), frames.len());
        // 16,384 tiles of 256² RGBA pixels need exactly 2^32 bytes on wasm.
        // Scale the test edge on wider hosts to exercise the same overflow.
        let edge = (MAX_TILE as usize) << ((usize::BITS - 32) / 2);
        let result = plan.decode(None, edge);
        assert!(result.is_err());
    }

    #[test]
    fn shares_tiles_and_marks_missing_references() {
        let layer = project(&[
            "RP/textures/blocks/stone.png",
            "RP/textures/blocks/dirt.tga",
        ]);
        let plan = plan(
            Some(&layer),
            None,
            &[
                "textures/blocks/stone".into(),
                "textures/blocks/nothing".into(),
                "textures/blocks/stone.png".into(),
            ],
            &["textures/blocks/stone".into()],
            vec![TextureOverlay {
                path: "/RP/textures/blocks/stone.png".into(),
                bytes: png([10, 20, 30, 255]).into(),
            }],
        );
        assert!(plan.reads.is_empty(), "the overlay answers stone");
        let array = plan.decode(None, 2).unwrap();
        assert_eq!(array.files, ["RP/textures/blocks/stone.png"; 2]);
        assert_eq!(le(&array.indices), [0, BLOCK_TEXTURE_MISSING, 0, 1]);
        assert_eq!(le(&array.colors), [0x0a141e, 0x0a141e]);
        assert_eq!(array.pixels.len(), 2 * 2 * 2 * 4);
        assert!(array
            .pixels
            .as_chunks::<4>()
            .0
            .iter()
            .all(|texel| *texel == [10, 20, 30, 255]));
    }

    #[test]
    fn unreadable_images_answer_missing() {
        let layer = project(&["RP/textures/blocks/stone.png", "RP/textures/blocks/bad.png"]);
        let plan = plan(
            Some(&layer),
            None,
            &["textures/blocks/stone".into(), "textures/blocks/bad".into()],
            &[],
            vec![TextureOverlay {
                path: "RP/textures/blocks/bad.png".into(),
                bytes: b"not a png".to_vec().into(),
            }],
        );
        // The stone file is never read here, so it stays missing too.
        assert_eq!(plan.reads.len(), 1);
        let array = plan.decode(None, 1).unwrap();
        assert_eq!(
            le(&array.indices),
            [BLOCK_TEXTURE_MISSING, BLOCK_TEXTURE_MISSING]
        );
    }

    #[test]
    fn unsaved_images_answer_before_the_index_knows_their_file() {
        // No file on disk yet: only the editor buffer has the new texture.
        let layer = project(&["RP/textures/blocks/stone.png"]);
        let plan = plan(
            Some(&layer),
            None,
            &[
                "textures/blocks/fresh".into(),
                "textures/blocks/stone".into(),
            ],
            &[],
            vec![
                TextureOverlay {
                    path: "RP/textures/blocks/fresh.png".into(),
                    bytes: png([1, 2, 3, 255]).into(),
                },
                TextureOverlay {
                    path: "RP/textures/blocks/stone.tga".into(),
                    bytes: png([4, 5, 6, 255]).into(),
                },
            ],
        );
        // The buffered TGA hides the saved PNG of the same texture.
        assert_eq!(
            plan.files,
            [
                "RP/textures/blocks/fresh.png",
                "RP/textures/blocks/stone.tga"
            ]
        );
        assert!(plan.reads.is_empty());
    }

    #[test]
    fn formats_the_service_cannot_decode_go_to_the_client_unread() {
        let layer = project(&["RP/textures/blocks/photo.jpg"]);
        let plan = plan(
            Some(&layer),
            None,
            &["textures/blocks/photo".into()],
            &[],
            Vec::new(),
        );
        assert!(plan.reads.is_empty(), "the service never reads a JPEG");
        let array = plan.decode(None, 1).unwrap();
        assert_eq!(array.files, ["RP/textures/blocks/photo.jpg"]);
        assert_eq!(le(&array.indices), [0]);
        assert_eq!(le(&array.colors), [BLOCK_TEXTURE_UNDECODED]);
    }

    #[test]
    fn tga_variants_this_decoder_skips_go_to_the_client() {
        // A 1×1 color-mapped TGA (type 1) is valid but not decoded here.
        let mut mapped = vec![0; 18];
        mapped[1] = 1;
        mapped[2] = 1;
        mapped[12] = 1;
        mapped[14] = 1;
        mapped[16] = 8;
        // A header claiming 65535×65535 is too large for anyone.
        let mut huge = vec![0; 18];
        huge[2] = 2;
        huge[12..16].copy_from_slice(&[0xff; 4]);
        huge[16] = 32;
        let layer = project(&[
            "RP/textures/blocks/mapped.tga",
            "RP/textures/blocks/huge.tga",
        ]);
        let plan = plan(
            Some(&layer),
            None,
            &[
                "textures/blocks/mapped".into(),
                "textures/blocks/huge".into(),
            ],
            &[],
            vec![
                TextureOverlay {
                    path: "RP/textures/blocks/mapped.tga".into(),
                    bytes: mapped.into(),
                },
                TextureOverlay {
                    path: "RP/textures/blocks/huge.tga".into(),
                    bytes: huge.into(),
                },
            ],
        );
        let array = plan.decode(None, 1).unwrap();
        assert_eq!(le(&array.indices), [0, BLOCK_TEXTURE_MISSING]);
        assert_eq!(le(&array.colors)[0], BLOCK_TEXTURE_UNDECODED);
    }
}
