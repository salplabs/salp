//! Block texture tiles: one PNG or TGA texture decoded straight into a
//! square RGBA tile of a texture array.
//!
//! A PNG streams its rows into the tile through precomputed nearest-neighbour
//! column offsets, so it never becomes a full-size image first: a
//! flipbook strip (`16×512`) only decodes the rows of its first frame, and
//! the buffers live in a reusable [`TileScratch`].

pub use salp_image_codec::Error as TileError;
use salp_image_codec::{png, tga};

/// The untextured gray a texture without opaque texels averages to.
pub const NEUTRAL_COLOR: u32 = 0x80_80_80;

/// Which part of the image fills the tile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileMode {
    /// The top square (`min(width, height)`): a terrain texture's first
    /// animation frame.
    Frame,
    /// The whole image, scaled to the square: model sheets address it by UV.
    Sheet,
}

/// Image formats a tile decodes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileFormat {
    Png,
    Tga,
}

impl TileFormat {
    /// The format a texture path names by its extension, if decodable.
    pub fn of_path(path: &str) -> Option<Self> {
        let (_, extension) = path.rsplit_once('.')?;
        if extension.eq_ignore_ascii_case("png") {
            Some(Self::Png)
        } else if extension.eq_ignore_ascii_case("tga") {
            Some(Self::Tga)
        } else {
            None
        }
    }
}

/// Buffers one decoding thread reuses for every tile.
#[derive(Debug, Default)]
pub struct TileScratch {
    decoder: png::Decoder,
    image: Vec<u8>,
    columns: Vec<u32>,
}

/// Largest edge a source texture may have; beyond it the tile stays empty.
const MAX_EDGE: u32 = 8192;

/// Decode `bytes` into `out` (`tile × tile × 4` RGBA bytes, top row first)
/// and return the average color of its opaque texels (`0xRRGGBB`), or
/// [`NEUTRAL_COLOR`] when none is opaque.
pub fn decode_tile(
    format: TileFormat,
    bytes: &[u8],
    mode: TileMode,
    tile: usize,
    out: &mut [u8],
    scratch: &mut TileScratch,
) -> Result<u32, TileError> {
    debug_assert_eq!(out.len(), tile * tile * 4);
    let TileScratch {
        decoder,
        image,
        columns,
    } = scratch;
    let check = |width, height| {
        if width > MAX_EDGE || height > MAX_EDGE {
            return Err(TileError::TooLarge);
        }
        Ok(source_size(mode, width as usize, height as usize))
    };
    match format {
        TileFormat::Png => {
            let header = png::Header::read(bytes)?;
            let size = check(header.width, header.height)?;
            let mut sampler = Sampler::new(out, columns, tile, size);
            // The average includes every row of this frame, even after the
            // final sampled row. Later frames in a strip are still skipped.
            decoder.rows(bytes, header, size.1 as u32, |y, row| sampler.push(y, row))?;
            Ok(sampler.finish())
        }
        TileFormat::Tga => {
            let (width, height) = tga::size(bytes)?;
            let size = check(width, height)?;
            tga::decode_into(bytes, image)?;
            let mut sampler = Sampler::new(out, columns, tile, size);
            for (y, row) in image
                .chunks_exact(width as usize * 4)
                .take(size.1)
                .enumerate()
            {
                sampler.push(y, row);
            }
            Ok(sampler.finish())
        }
    }
}

/// Source rectangle of `mode` in a `width × height` image.
fn source_size(mode: TileMode, width: usize, height: usize) -> (usize, usize) {
    match mode {
        TileMode::Frame => {
            let size = width.min(height);
            (size, size)
        }
        TileMode::Sheet => (width, height),
    }
}

/// Nearest-neighbour source texel of each output index, sampled at texel
/// centers like a canvas `drawImage` without smoothing.
#[inline]
fn center(index: usize, source: usize, tile: usize) -> usize {
    ((2 * index + 1) * source) / (2 * tile)
}

/// Streams source rows into the tile in order: each source row converts once
/// into the first output row sampling it, and repeats by copying that row.
struct Sampler<'a> {
    out: &'a mut [u8],
    columns: &'a [u32],
    tile: usize,
    source_width: usize,
    source_height: usize,
    next_row: usize,
    red: u64,
    green: u64,
    blue: u64,
    opaque: u64,
}

impl<'a> Sampler<'a> {
    fn new(
        out: &'a mut [u8],
        columns: &'a mut Vec<u32>,
        tile: usize,
        (source_width, source_height): (usize, usize),
    ) -> Self {
        columns.clear();
        columns.extend((0..tile).map(|x| (center(x, source_width, tile) * 4) as u32));
        Self {
            out,
            columns,
            tile,
            source_width,
            source_height,
            next_row: 0,
            red: 0,
            green: 0,
            blue: 0,
            opaque: 0,
        }
    }

    fn push(&mut self, source_row: usize, row: &[u8]) {
        let row = &row[..self.source_width * 4];
        self.accumulate(row);
        let stride = self.tile * 4;
        let first = self.next_row;
        while self.next_row < self.tile
            && center(self.next_row, self.source_height, self.tile) == source_row
        {
            if self.next_row == first {
                let target = &mut self.out[first * stride..(first + 1) * stride];
                for (texel, &column) in target.as_chunks_mut::<4>().0.iter_mut().zip(self.columns) {
                    let column = column as usize;
                    texel.copy_from_slice(&row[column..column + 4]);
                }
            } else {
                self.out
                    .copy_within(first * stride..(first + 1) * stride, self.next_row * stride);
            }
            self.next_row += 1;
        }
    }

    fn accumulate(&mut self, row: &[u8]) {
        let (mut red, mut green, mut blue, mut opaque) = (0u32, 0u32, 0u32, 0u32);
        for texel in row.as_chunks::<4>().0 {
            let solid = u32::from(texel[3] >= 128);
            red += u32::from(texel[0]) * solid;
            green += u32::from(texel[1]) * solid;
            blue += u32::from(texel[2]) * solid;
            opaque += solid;
        }
        self.red += u64::from(red);
        self.green += u64::from(green);
        self.blue += u64::from(blue);
        self.opaque += u64::from(opaque);
    }

    fn finish(self) -> u32 {
        if self.opaque == 0 {
            return NEUTRAL_COLOR;
        }
        let average = |sum: u64| ((sum + self.opaque / 2) / self.opaque).min(255) as u32;
        (average(self.red) << 16) | (average(self.green) << 8) | average(self.blue)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texels(width: usize, height: usize, at: impl Fn(usize, usize) -> [u8; 4]) -> Vec<u8> {
        (0..height)
            .flat_map(|y| (0..width).map(move |x| (x, y)))
            .flat_map(|(x, y)| at(x, y))
            .collect()
    }

    fn texel(tile: &[u8], size: usize, x: usize, y: usize) -> [u8; 4] {
        let at = (y * size + x) * 4;
        tile[at..at + 4].try_into().unwrap()
    }

    fn decode(format: TileFormat, bytes: &[u8], mode: TileMode, tile: usize) -> (Vec<u8>, u32) {
        let mut out = vec![0; tile * tile * 4];
        let color = decode_tile(
            format,
            bytes,
            mode,
            tile,
            &mut out,
            &mut TileScratch::default(),
        )
        .unwrap();
        (out, color)
    }

    #[test]
    fn upscales_texels_into_blocks() {
        let source = texels(2, 2, |x, y| [(x * 100) as u8, (y * 100) as u8, 7, 255]);
        let (tile, color) = decode(
            TileFormat::Png,
            &png::encode(2, &source),
            TileMode::Frame,
            4,
        );
        for y in 0..4 {
            for x in 0..4 {
                assert_eq!(
                    texel(&tile, 4, x, y),
                    [(x / 2 * 100) as u8, (y / 2 * 100) as u8, 7, 255]
                );
            }
        }
        assert_eq!(color, (50 << 16) | (50 << 8) | 7);
    }

    #[test]
    fn frames_take_the_top_square_of_a_strip() {
        // 2×6: three frames, the first red, then green, then blue.
        let source = texels(2, 6, |_, y| match y / 2 {
            0 => [255, 0, 0, 255],
            1 => [0, 255, 0, 255],
            _ => [0, 0, 255, 255],
        });
        let bytes = png::encode(2, &source);
        let (frame, color) = decode(TileFormat::Png, &bytes, TileMode::Frame, 2);
        assert!(frame
            .as_chunks::<4>()
            .0
            .iter()
            .all(|texel| *texel == [255, 0, 0, 255]));
        assert_eq!(color, 0xff_00_00);
        let (sheet, _) = decode(TileFormat::Png, &bytes, TileMode::Sheet, 3);
        assert_eq!(texel(&sheet, 3, 0, 0), [255, 0, 0, 255]);
        assert_eq!(texel(&sheet, 3, 1, 1), [0, 255, 0, 255]);
        assert_eq!(texel(&sheet, 3, 2, 2), [0, 0, 255, 255]);
    }

    #[test]
    fn downscales_at_texel_centers_and_averages_opaque_texels() {
        let source = texels(4, 4, |x, y| {
            if x % 2 == 1 && y % 2 == 1 {
                [200, 100, 50, 255]
            } else {
                [0, 0, 0, 0]
            }
        });
        let (tile, color) = decode(
            TileFormat::Png,
            &png::encode(4, &source),
            TileMode::Sheet,
            2,
        );
        assert!(tile
            .as_chunks::<4>()
            .0
            .iter()
            .all(|texel| *texel == [200, 100, 50, 255]));
        assert_eq!(color, 0x00c8_6432);
    }

    #[test]
    fn average_includes_opaque_rows_after_the_last_sample() {
        let source = texels(
            256,
            256,
            |_, y| {
                if y == 255 {
                    [255, 0, 0, 255]
                } else {
                    [0; 4]
                }
            },
        );
        let (tile, color) = decode(
            TileFormat::Png,
            &png::encode(256, &source),
            TileMode::Frame,
            64,
        );
        assert!(tile.iter().all(|byte| *byte == 0));
        assert_eq!(color, 0x00ff_0000);
    }

    #[test]
    fn transparent_textures_average_to_neutral_gray() {
        let source = vec![0; 2 * 2 * 4];
        let (_, color) = decode(
            TileFormat::Png,
            &png::encode(2, &source),
            TileMode::Frame,
            2,
        );
        assert_eq!(color, NEUTRAL_COLOR);
    }

    fn tga(kind: u8, depth: u8, descriptor: u8, data: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0; 18];
        bytes[2] = kind;
        bytes[12] = 2;
        bytes[14] = 2;
        bytes[16] = depth;
        bytes[17] = descriptor;
        bytes.extend_from_slice(data);
        bytes
    }

    #[test]
    fn decodes_bottom_up_and_run_length_tgas() {
        // Bottom-up BGRA: the file's first row is the image's last.
        let raw = tga(
            2,
            32,
            0,
            &[
                0, 0, 255, 255, 0, 0, 255, 255, // bottom row: red
                255, 0, 0, 255, 255, 0, 0, 255, // top row: blue
            ],
        );
        let (tile, _) = decode(TileFormat::Tga, &raw, TileMode::Frame, 2);
        assert_eq!(texel(&tile, 2, 0, 0), [0, 0, 255, 255]);
        assert_eq!(texel(&tile, 2, 0, 1), [255, 0, 0, 255]);
        // Top-down RLE BGR: one run of four green texels.
        let rle = tga(10, 24, 0x20, &[0x83, 0, 255, 0]);
        let (tile, color) = decode(TileFormat::Tga, &rle, TileMode::Frame, 2);
        assert!(tile
            .as_chunks::<4>()
            .0
            .iter()
            .all(|texel| *texel == [0, 255, 0, 255]));
        assert_eq!(color, 0x00_ff_00);
    }

    #[test]
    fn mirrors_right_to_left_tgas() {
        // Top-down, right-to-left BGRA: the file's first texel is the right one.
        let mut bytes = tga(2, 32, 0x30, &[0, 0, 255, 255, 255, 0, 0, 255]);
        bytes[12] = 2;
        bytes[14] = 1;
        let mut out = vec![0; 2 * 2 * 4];
        decode_tile(
            TileFormat::Tga,
            &bytes,
            TileMode::Sheet,
            2,
            &mut out,
            &mut TileScratch::default(),
        )
        .unwrap();
        assert_eq!(texel(&out, 2, 0, 0), [0, 0, 255, 255]);
        assert_eq!(texel(&out, 2, 1, 0), [255, 0, 0, 255]);
    }

    #[test]
    fn oversized_images_are_too_large() {
        let mut bytes = tga(2, 32, 0, &[]);
        bytes[12..16].copy_from_slice(&[0xff; 4]);
        let mut out = vec![0; 4];
        let error = decode_tile(
            TileFormat::Tga,
            &bytes,
            TileMode::Frame,
            1,
            &mut out,
            &mut TileScratch::default(),
        )
        .unwrap_err();
        assert!(matches!(error, TileError::TooLarge));
    }

    #[test]
    fn rejects_truncated_input() {
        let mut out = vec![0; 4 * 4 * 4];
        let mut scratch = TileScratch::default();
        let file = png::encode(4, &[255; 64]);
        for bytes in [&file[..20], &tga(2, 32, 0, &[0; 3])[..]] {
            let format = if bytes.starts_with(b"\x89PNG") {
                TileFormat::Png
            } else {
                TileFormat::Tga
            };
            assert!(
                decode_tile(format, bytes, TileMode::Frame, 4, &mut out, &mut scratch).is_err()
            );
        }
    }

    #[test]
    fn formats_follow_extensions() {
        assert_eq!(TileFormat::of_path("a/b.PNG"), Some(TileFormat::Png));
        assert_eq!(TileFormat::of_path("a/b.tga"), Some(TileFormat::Tga));
        assert_eq!(TileFormat::of_path("a/b.jpg"), None);
        assert_eq!(TileFormat::of_path("a/b"), None);
    }
}
