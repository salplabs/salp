//! Files made by hand, so that reading is not only checked against writing.
use salp_image_codec::{
    png::{encode, Decoder, Header},
    Error,
};

fn next(seed: &mut u32) -> u32 {
    *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    *seed >> 16
}

/// A zlib stream of stored blocks.
fn stored(data: &[u8]) -> Vec<u8> {
    let mut out = vec![0x78, 1];
    for part in data.chunks(1000) {
        out.push(0);
        out.extend_from_slice(&(part.len() as u16).to_le_bytes());
        out.extend_from_slice(&(!part.len() as u16).to_le_bytes());
        out.extend_from_slice(part);
    }
    out.extend_from_slice(&[1, 0, 0, 0xff, 0xff]);
    out
}

struct File {
    size: (u32, u32),
    depth: u8,
    color: u8,
    interlaced: bool,
    palette: Vec<u8>,
    transparency: Vec<u8>,
}

impl File {
    fn new(size: (u32, u32), depth: u8, color: u8) -> Self {
        Self {
            size,
            depth,
            color,
            interlaced: false,
            palette: Vec::new(),
            transparency: Vec::new(),
        }
    }

    /// The file with `stream` in data chunks of up to `part` bytes. Checksums
    /// are zero, because reading ignores them.
    fn write(&self, stream: &[u8], part: usize) -> Vec<u8> {
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut chunk = |kind: &[u8; 4], data: &[u8]| {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            out.extend_from_slice(&[0; 4]);
        };
        let [width, height] = [self.size.0, self.size.1].map(u32::to_be_bytes);
        let format = [self.depth, self.color, 0, 0, u8::from(self.interlaced)];
        chunk(b"IHDR", &[&width[..], &height, &format].concat());
        if !self.palette.is_empty() {
            chunk(b"PLTE", &self.palette);
        }
        if !self.transparency.is_empty() {
            chunk(b"tRNS", &self.transparency);
        }
        chunk(b"tEXt", b"Title\0ignored");
        for data in stream.chunks(part) {
            chunk(b"IDAT", data);
        }
        chunk(b"IEND", &[]);
        out
    }

    fn pixels(&self, rows: &[u8]) -> Vec<[u8; 4]> {
        pixels(&self.write(&stored(rows), usize::MAX))
    }
}

fn pixels(file: &[u8]) -> Vec<[u8; 4]> {
    let image = Decoder::default().decode(file).unwrap();
    image.rgba.as_chunks().0.to_vec()
}

#[test]
fn written_images_read_back() {
    let mut seed = 1;
    let mut decoder = Decoder::default();
    // The widest cannot refer to the row above, and some have several bands.
    for (width, height) in [
        (1, 1),
        (1, 300),
        (3, 2),
        (16, 16),
        (130, 210),
        (8191, 3),
        (8192, 3),
        (20000, 2),
    ] {
        let noise: Vec<u32> = (0..width * height).map(|_| next(&mut seed) << 13).collect();
        let kinds: [&dyn Fn(u32) -> u32; 7] = [
            &|_| 0,
            &|_| 0xff33_6699,
            &|i| noise[i as usize],
            &|i| i * 4,
            &|i| (i % width).wrapping_mul(0x0101_0100),
            &|i| noise[(i % width) as usize / 3 * 3],
            // Half of each noisy, so that stored and compressed bands mix.
            &|i| {
                if i / 9000 % 2 == 0 {
                    7
                } else {
                    noise[i as usize]
                }
            },
        ];
        for (kind, pixel) in kinds.iter().enumerate() {
            let rgba: Vec<u8> = (0..width * height)
                .flat_map(|i| pixel(i).to_le_bytes())
                .collect();
            let file = encode(width, &rgba);
            assert!(file.len() < rgba.len() + rgba.len() / 100 + height as usize + 300);
            let image = decoder.decode(&file).unwrap();
            assert_eq!((image.width, image.height), (width, height));
            assert!(image.rgba == rgba, "{width}×{height}, kind {kind}");
        }
    }
}

#[test]
fn written_files_have_the_right_checksums() {
    let file = encode(1, &[1, 2, 3, 4]);
    // Known values for this file, which other readers insist on.
    let crc = |bytes: &[u8]| {
        !bytes.iter().fold(!0_u32, |crc, &byte| {
            (0..8).fold(crc ^ u32::from(byte), |crc, _| {
                crc >> 1 ^ (0xedb8_8320 & 0_u32.wrapping_sub(crc & 1))
            })
        })
    };
    let mut rest = &file[8..];
    let mut kinds = Vec::new();
    while !rest.is_empty() {
        let size = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
        let (chunk, after) = rest.split_at(size + 12);
        assert_eq!(chunk[size + 8..], crc(&chunk[4..size + 8]).to_be_bytes());
        kinds.push(chunk[4..8].to_vec());
        if &chunk[4..8] == b"IDAT" {
            // Adler-32 of the filter type and the pixel.
            let (mut a, mut b) = (1_u32, 0_u32);
            for byte in [1, 1, 2, 3, 4] {
                a += byte;
                b += a;
            }
            assert_eq!(chunk[size + 4..size + 8], (b << 16 | a).to_be_bytes());
        }
        rest = after;
    }
    assert_eq!(kinds, [b"IHDR", b"IDAT", b"IEND"]);
}

#[test]
fn every_pixel_format_becomes_rgba() {
    let file = |depth, color| File::new((2, 1), depth, color);
    let gray = |level| [level, level, level, 255];
    assert_eq!(file(1, 0).pixels(&[0, 0b0100_0000]), [gray(0), gray(255)]);
    assert_eq!(file(2, 0).pixels(&[0, 0b0110_0000]), [gray(85), gray(170)]);
    assert_eq!(file(4, 0).pixels(&[0, 0x1f]), [gray(17), gray(255)]);
    assert_eq!(file(8, 0).pixels(&[0, 9, 200]), [gray(9), gray(200)]);
    assert_eq!(file(16, 0).pixels(&[0, 9, 1, 8, 2]), [gray(9), gray(8)]);
    assert_eq!(
        file(8, 2).pixels(&[0, 1, 2, 3, 4, 5, 6]),
        [[1, 2, 3, 255], [4, 5, 6, 255]]
    );
    assert_eq!(
        file(16, 2).pixels(&[0, 1, 9, 2, 9, 3, 9, 4, 9, 5, 9, 6, 9]),
        [[1, 2, 3, 255], [4, 5, 6, 255]]
    );
    assert_eq!(
        file(8, 4).pixels(&[0, 1, 2, 3, 4]),
        [[1, 1, 1, 2], [3, 3, 3, 4]]
    );
    assert_eq!(
        file(16, 4).pixels(&[0, 1, 9, 2, 9, 3, 9, 4, 9]),
        [[1, 1, 1, 2], [3, 3, 3, 4]]
    );
    let rows: Vec<u8> = (0..9).collect();
    assert_eq!(file(8, 6).pixels(&rows), [[1, 2, 3, 4], [5, 6, 7, 8]]);
    let rows: Vec<u8> = (0..17).collect();
    assert_eq!(file(16, 6).pixels(&rows), [[1, 3, 5, 7], [9, 11, 13, 15]]);
}

#[test]
fn palettes_and_transparent_colors_apply() {
    let mut file = File::new((2, 1), 2, 3);
    file.palette = vec![1, 2, 3, 4, 5, 6];
    file.transparency = vec![9];
    assert_eq!(
        file.pixels(&[0, 0b0001_0000]),
        [[1, 2, 3, 9], [4, 5, 6, 255]]
    );

    let mut file = File::new((2, 1), 8, 2);
    file.transparency = vec![0, 1, 0, 2, 0, 3];
    assert_eq!(
        file.pixels(&[0, 1, 2, 3, 1, 2, 4]),
        [[1, 2, 3, 0], [1, 2, 4, 255]]
    );
    // All 16 bits count, although only the high ones are kept.
    let mut file = File::new((2, 1), 16, 0);
    file.transparency = vec![7, 1];
    assert_eq!(
        file.pixels(&[0, 7, 1, 7, 2]),
        [[7, 7, 7, 0], [7, 7, 7, 255]]
    );
}

#[test]
fn damaged_palettes_are_errors() {
    for (length, valid) in [
        (0, false),
        (1, false),
        (3, true),
        (4, false),
        (257 * 3, false),
    ] {
        for interlaced in [false, true] {
            let mut file = File::new((1, 1), 8, 3);
            file.palette = vec![10; length];
            file.interlaced = interlaced;
            let file = file.write(&stored(&[0, 0]), 99);
            assert_eq!(Decoder::default().decode(&file).is_ok(), valid, "{length}");
        }
    }
}

fn paeth(left: i32, up: i32, corner: i32) -> i32 {
    let guess = left + up - corner;
    // The first of the closest, in this order.
    *[left, up, corner]
        .iter()
        .min_by_key(|value| (guess - **value).abs())
        .unwrap()
}

#[test]
fn filters_and_interlacing_are_undone() {
    let mut seed = 5;
    // Bits a pixel from less than one byte to eight bytes.
    for (depth, color) in [
        (1, 0),
        (4, 0),
        (8, 0),
        (8, 4),
        (8, 2),
        (8, 6),
        (16, 2),
        (16, 6),
    ] {
        for (width, height) in [(1, 1), (3, 5), (9, 8), (33, 21)] {
            let plain = File::new((width, height), depth, color);
            let samples = [1, 0, 3, 0, 2, 0, 4][usize::from(color)];
            let bits = samples * usize::from(depth);
            let bpp = (bits / 8).max(1);
            let line = |columns: usize| (columns * bits).div_ceil(8);
            let rows: Vec<Vec<u8>> = (0..height)
                .map(|_| {
                    (0..line(width as usize))
                        .map(|_| next(&mut seed) as u8)
                        .collect()
                })
                .collect();
            let expected = plain.pixels(
                &rows
                    .iter()
                    .flat_map(|row| [&[0], &row[..]].concat())
                    .collect::<Vec<_>>(),
            );

            // Filter `rows` with every type in turn.
            let filter = |rows: &[Vec<u8>]| {
                let mut out = Vec::new();
                for (y, row) in rows.iter().enumerate() {
                    let kind = (y + 2) % 5;
                    out.push(kind as u8);
                    for (x, &byte) in row.iter().enumerate() {
                        let at = |up: bool, x: Option<usize>| match (up, x) {
                            (_, None) => 0,
                            (false, Some(x)) => i32::from(row[x]),
                            (true, Some(x)) if y > 0 => i32::from(rows[y - 1][x]),
                            _ => 0,
                        };
                        let before = x.checked_sub(bpp);
                        let (left, up) = (at(false, before), at(true, Some(x)));
                        let guess = match kind {
                            0 => 0,
                            1 => left,
                            2 => up,
                            3 => (left + up) / 2,
                            _ => paeth(left, up, at(true, before)),
                        };
                        out.push(byte.wrapping_sub(guess as u8));
                    }
                }
                out
            };
            assert_eq!(plain.pixels(&filter(&rows)), expected);

            let mut file = plain;
            file.interlaced = true;
            let mut passes = Vec::new();
            for (x0, y0, dx, dy) in [
                (0, 0, 8, 8),
                (4, 0, 8, 8),
                (0, 4, 4, 8),
                (2, 0, 4, 4),
                (0, 2, 2, 4),
                (1, 0, 2, 2),
                (0, 1, 1, 2),
            ] {
                let columns: Vec<usize> = (x0..width as usize).step_by(dx).collect();
                if columns.is_empty() {
                    continue;
                }
                let image: Vec<Vec<u8>> = rows
                    .iter()
                    .skip(y0)
                    .step_by(dy)
                    .map(|row| {
                        let mut out = vec![0; line(columns.len())];
                        for (to, &from) in columns.iter().enumerate() {
                            for bit in 0..bits {
                                let (from, to) = (from * bits + bit, to * bits + bit);
                                let value = row[from / 8] >> (7 - from % 8) & 1;
                                out[to / 8] |= value << (7 - to % 8);
                            }
                        }
                        out
                    })
                    .collect();
                passes.extend(filter(&image));
            }
            assert_eq!(file.pixels(&passes), expected, "{depth} {color} {width}");
        }
    }
}

/// Writes bits from the low end, as DEFLATE does.
#[derive(Default)]
struct Bits(Vec<u8>, u32);

impl Bits {
    fn put(&mut self, value: u32, count: u32) {
        for bit in 0..count {
            if self.1.is_multiple_of(8) {
                self.0.push(0);
            }
            *self.0.last_mut().unwrap() |= ((value >> bit & 1) as u8) << (self.1 % 8);
            self.1 += 1;
        }
    }

    /// A Huffman code, which goes from the high end.
    fn code(&mut self, code: u32, count: u32) {
        self.put(code.reverse_bits() >> (32 - count), count);
    }
}

#[test]
fn codes_of_every_length_and_split_data_are_read() {
    // Literals 0..15 have codes of 1 to 15 bits, and the end has 15.
    let mut bits = Bits::default();
    bits.put(0x178, 16);
    bits.put(1 | 2 << 1, 3);
    bits.put(15 << 10, 14);
    for symbol in [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ] {
        bits.put(if symbol < 16 { 4 } else { 0 }, 3);
    }
    for symbol in 0..257 {
        bits.code(
            if symbol < 15 {
                symbol + 1
            } else if symbol == 256 {
                15
            } else {
                0
            },
            4,
        );
    }
    bits.code(0, 4);
    let mut seed = 3;
    let mut rows = Vec::new();
    for _ in 0..40 {
        rows.push(0);
        rows.extend((0..40).map(|_| (next(&mut seed) % 15) as u8));
    }
    for &value in &rows {
        // One bits, and a zero to end it.
        bits.code((1 << (value + 1)) - 2, u32::from(value) + 1);
    }
    bits.code((1 << 15) - 1, 15);

    let file = File::new((40, 40), 8, 0);
    let expected = file.pixels(&rows);
    for part in [1, 7, 100, 9999] {
        assert!(pixels(&file.write(&bits.0, part)) == expected, "{part}");
        assert!(
            pixels(&file.write(&stored(&rows), part)) == expected,
            "{part}"
        );
    }
}

#[test]
fn the_fixed_code_and_overlapping_copies_are_read() {
    let mut bits = Bits::default();
    bits.put(0x178, 16);
    bits.put(1 | 1 << 1, 3);
    // Zero, one, and then 258 bytes from two before.
    bits.code(0x30, 8);
    bits.code(0x31, 8);
    bits.code(0b1100_0101, 8);
    bits.code(1, 5);
    // A literal with nine bits and the end.
    bits.code(0b1_1001_0000 + 200 - 144, 9);
    bits.code(0, 7);
    let file = File::new((260, 1), 8, 0);
    let expected: Vec<_> = (1..=260)
        .map(|i| if i == 260 { 200 } else { i % 2 })
        .map(|level: u32| [level as u8, level as u8, level as u8, 255])
        .collect();
    assert_eq!(pixels(&file.write(&bits.0, 3)), expected);
}

#[test]
fn only_the_asked_rows_are_needed() {
    let rgba: Vec<u8> = (0..16 * 512 * 4).map(|i| (i / 7) as u8).collect();
    let file = encode(16, &rgba);
    let header = Header::read(&file).unwrap();
    let mut rows = Vec::new();
    let cut = &file[..file.len() / 2];
    Decoder::default()
        .rows(cut, header, 16, |y, row| {
            assert_eq!(rows.len(), y * 64);
            rows.extend_from_slice(row);
        })
        .unwrap();
    assert!(rows == rgba[..16 * 64]);
    assert_eq!(Decoder::default().decode(cut), Err(Error::Incomplete));
}

#[test]
fn damaged_files_are_errors_and_never_panic() {
    assert_eq!(Header::read(b"not a png").unwrap_err(), Error::Format);
    let mut seed = 9;
    let rgba: Vec<u8> = (0..40 * 40 * 4).map(|i| (i / 40 * (i % 7)) as u8).collect();
    let file = encode(40, &rgba);
    let mut decoder = Decoder::default();
    for length in 0..file.len() - 30 {
        assert!(decoder.decode(&file[..length]).is_err(), "{length}");
    }
    for _ in 0..20_000 {
        let mut file = file.clone();
        for _ in 0..1 + next(&mut seed) % 3 {
            // The size stays, because a huge one only costs memory here.
            let at = 24 + next(&mut seed) as usize % (file.len() - 24);
            file[at] = next(&mut seed) as u8;
        }
        let _ = decoder.decode(&file);
    }
    let mut huge = file;
    huge[16..24].copy_from_slice(&[0x7f; 8]);
    assert!(decoder.decode(&huge).is_err());
}
