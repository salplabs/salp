//! Every PNG format in, RGBA out.

use alloc::vec::Vec;
use core::mem::swap;

use crate::inflate::Inflater;
use crate::{blank, room, run, Error, Image};

const SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

/// Eight tables, so a checksum takes two words at a time. Making them takes
/// about a microsecond, and storing them would take most of the WASM build.
struct Crc([[u32; 256]; 8]);

impl Crc {
    fn new() -> Self {
        let mut tables = [[0; 256]; 8];
        for (i, entry) in tables[0].iter_mut().enumerate() {
            let mut crc = i as u32;
            for _ in 0..8 {
                crc = crc >> 1 ^ (0xedb8_8320 & 0_u32.wrapping_sub(crc & 1));
            }
            *entry = crc;
        }
        for table in 1..8 {
            for i in 0..256 {
                let crc = tables[table - 1][i];
                tables[table][i] = crc >> 8 ^ tables[0][crc as usize & 255];
            }
        }
        Self(tables)
    }

    fn of(&self, bytes: &[u8]) -> u32 {
        let tables = &self.0;
        let (words, rest) = bytes.as_chunks::<8>();
        let mut crc = !0;
        for word in words {
            let [a, b, c, d, e, f, g, h] =
                (u64::from_le_bytes(*word) ^ u64::from(crc)).to_le_bytes();
            crc = tables[7][usize::from(a)]
                ^ tables[6][usize::from(b)]
                ^ tables[5][usize::from(c)]
                ^ tables[4][usize::from(d)]
                ^ tables[3][usize::from(e)]
                ^ tables[2][usize::from(f)]
                ^ tables[1][usize::from(g)]
                ^ tables[0][usize::from(h)];
        }
        for &byte in rest {
            crc = crc >> 8 ^ tables[0][usize::from(crc as u8 ^ byte)];
        }
        !crc
    }
}

/// Huffman code lengths for DEFLATE symbols `0..286`. One code for every
/// texture saves a counting pass: after filtering, zeros are most common, then
/// small steps up or down.
const SIZES: [u8; 286] = {
    let start = *b"2345566777888889999999aaaaaaaaabbbbbbbbbbbb";
    let end = *b"bbbbbbbbbbabaaaaaaaaa999998988888777666543ccc99babbabbbbbbcbccccccccccc9";
    let mut sizes = [12; 286];
    let mut i = 0;
    while i < 286 {
        let digit = if i < start.len() {
            start[i]
        } else if i < 286 - end.len() {
            b'c'
        } else {
            end[i + end.len() - 286]
        };
        sizes[i] = if digit < b'a' {
            digit - b'0'
        } else {
            digit - b'a' + 10
        };
        i += 1;
    }
    sizes
};

/// Bits to write and how many.
type Token = (u32, u8);

static CODES: [Token; 286] = {
    let mut codes = [(0, 0); 286];
    let (mut size, mut code) = (1, 0_u32);
    while size < 13 {
        let mut i = 0;
        while i < 286 {
            if SIZES[i] == size {
                codes[i] = (code.reverse_bits() >> (32 - size as u32), size);
                code += 1;
            }
            i += 1;
        }
        code <<= 1;
        size += 1;
    }
    codes
};

/// By match length: its code and extra bits.
static MATCHES: [Token; 259] = {
    let mut matches = [(0, 0); 259];
    let mut length = 3;
    while length < 259 {
        let n = length as u32 - 3;
        let extra = if n < 8 { 0 } else { 29 - n.leading_zeros() };
        let symbol = 257 + extra * 4 + (n >> extra);
        matches[length] = if length == 258 {
            CODES[285]
        } else {
            let (code, size) = CODES[symbol as usize];
            (code | (n & ((1 << extra) - 1)) << size, size + extra as u8)
        };
        length += 1;
    }
    matches
};

struct Writer {
    out: Vec<u8>,
    bits: u64,
    held: u32,
}

impl Writer {
    /// Up to 48 bits. The caller keeps at least eight bytes of room.
    #[inline(always)]
    fn put(&mut self, bits: u64, count: u32) {
        self.bits |= bits << self.held;
        self.held += count;
        if self.held >= 64 {
            self.out.extend_from_slice(&self.bits.to_le_bytes());
            self.held -= 64;
            self.bits = bits >> (count - self.held);
        }
    }

    fn token(&mut self, (bits, count): Token) {
        self.put(u64::from(bits), u32::from(count));
    }

    fn align(&mut self) {
        let bytes = self.held.div_ceil(8) as usize;
        self.out
            .extend_from_slice(&self.bits.to_le_bytes()[..bytes]);
        (self.bits, self.held) = (0, 0);
    }

    /// `length` bytes from one of the two distances: the pixel to the left,
    /// as a run of zeros, or `above`.
    #[inline]
    fn repeat(&mut self, mut length: usize, above: Option<Token>) {
        while length > 0 {
            // Never leave less than the shortest match.
            let part = match length {
                0..=258 => length,
                259 | 260 => 200,
                _ => 258,
            };
            let (bits, count) = MATCHES[part];
            let (bits, count) = (u64::from(bits), u32::from(count));
            match above {
                None => self.put(bits, count + 1),
                Some((extra, size)) => self.put(
                    bits | (1 | u64::from(extra) << 1) << count,
                    count + 1 + u32::from(size),
                ),
            }
            length -= part;
        }
    }
}

/// `pixel - left` in each channel, without borrowing from the next.
#[inline(always)]
fn delta(pixel: [u8; 4], left: [u8; 4]) -> [u8; 4] {
    let (pixel, left) = (u32::from_le_bytes(pixel), u32::from_le_bytes(left));
    (((pixel | 0x8080_8080) - (left & 0x7f7f_7f7f)) ^ ((pixel ^ !left) & 0x8080_8080)).to_le_bytes()
}

/// Pixels whose bytes always fit one stored block, even one to a row.
const BAND: usize = 13107;

/// Encode `width`-wide rows of RGBA.
///
/// # Panics
/// Unless `rgba` has whole rows and at least one.
pub fn encode(width: u32, rgba: &[u8]) -> Vec<u8> {
    let (pixels, rest) = rgba.as_chunks::<4>();
    let columns = width as usize;
    assert!(columns > 0 && !pixels.is_empty() && rest.is_empty());
    assert!(pixels.len().is_multiple_of(columns));
    let height = (pixels.len() / columns) as u32;

    let checksum = Crc::new();
    let mut writer = Writer {
        out: Vec::with_capacity(1024 + rgba.len() / 8),
        bits: 0,
        held: 0,
    };
    let out = &mut writer.out;
    out.extend_from_slice(&SIGNATURE);
    out.extend_from_slice(&[0, 0, 0, 13]);
    out.extend_from_slice(b"IHDR");
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&[8, 6, 0, 0, 0]);
    let crc = checksum.of(&out[12..]);
    out.extend_from_slice(&crc.to_be_bytes());
    out.extend_from_slice(&[0; 4]);
    let data = out.len();
    out.extend_from_slice(b"IDAT\x78\x01");

    // Matches only look at the pixel to the left and the one above, so there
    // is nothing to search and no hash table.
    let above = columns * 4;
    let power = above.ilog2();
    let symbol = power * 2 + (above as u32 >> (power - 1) & 1);
    let extra = above as u32 & ((1 << (power - 1)) - 1);
    let above = (above < 32768).then_some((extra, power as u8 - 1));

    let mut open = false;
    let (mut a, mut b) = (1_u64, 0_u64);
    let mut left = [0; 4];
    for (band, now) in pixels.chunks(BAND).enumerate() {
        let start = band * BAND;
        let before = (writer.out.len(), writer.bits, writer.held, left);
        if !open {
            // One dynamic block with the fixed code. The code length code has
            // four bits for each length from 0 to 15.
            let distances = above.map_or(0, |_| symbol);
            writer.token((4 | 29 << 3 | distances << 8 | 15 << 13, 17));
            writer.token((0, 9));
            for _ in 0..16 {
                writer.token((4, 3));
            }
            for size in SIZES {
                writer.token((u32::from(size).reverse_bits() >> 28, 4));
            }
            for i in 0..=distances {
                let used = i == 0 || i == distances;
                writer.token((if used { 8 } else { 0 }, 4));
            }
        }
        // Adler-32 from the sum of the bytes and of each times its position.
        // Zeros add nothing, so a run of one color costs nothing.
        let (mut sum, mut weighted, mut at) = (0_u64, 0_u64, 0_u64);
        let mut i = 0;
        while i < now.len() {
            let column = (start + i) % columns;
            let end = now.len().min(i + columns - column);
            if column == 0 {
                writer.token(CODES[1]);
                sum += 1;
                weighted += at;
                at += 1;
                left = [0; 4];
            }
            // The row above, if this row can refer to it.
            let up = (start + i)
                .checked_sub(columns)
                .filter(|_| above.is_some())
                .map(|up| &pixels[up..up + end - i]);
            let row = &now[i..end];
            let mut x = 0;
            while x < row.len() {
                let pixel = row[x];
                if pixel == left {
                    let count = run(&row[x..], pixel);
                    if count == 1 {
                        writer.token((0, 8));
                    } else {
                        writer.token(CODES[0]);
                        writer.repeat(count * 4 - 1, None);
                    }
                    at += count as u64 * 4;
                    x += count;
                    continue;
                }
                let mut count = 1;
                // Flat color is cheaper as a run of zeros.
                if let Some(up) = up.filter(|up| {
                    up[x] == pixel
                        && x + 1 < row.len()
                        && row[x + 1] != pixel
                        && row[x + 1] == up[x + 1]
                        && if x > 0 {
                            up[x - 1] == left
                        } else {
                            column == 0
                        }
                }) {
                    count = row[x..]
                        .iter()
                        .zip(&up[x..])
                        .take_while(|(a, b)| a == b)
                        .count();
                    writer.repeat(count * 4, above);
                }
                for &pixel in &row[x..x + count] {
                    let bytes = delta(pixel, left);
                    left = pixel;
                    let [c0, c1, c2, c3] = bytes.map(u64::from);
                    let total = c0 + c1 + c2 + c3;
                    sum += total;
                    weighted += at * total + c1 + 2 * c2 + 3 * c3;
                    at += 4;
                    if count == 1 {
                        let [c0, c1, c2, c3] = bytes.map(|byte| CODES[usize::from(byte)]);
                        let low = c0.1 + c1.1;
                        let high = low + c2.1;
                        writer.put(
                            u64::from(c0.0)
                                | u64::from(c1.0) << c0.1
                                | u64::from(c2.0) << low
                                | u64::from(c3.0) << high,
                            u32::from(high + c3.1),
                        );
                    }
                }
                x += count;
            }
            i = end;
        }
        b = (b + at * (a + sum) - weighted) % 65521;
        a = (a + sum) % 65521;

        let bits = (writer.out.len() - before.0) * 8 + writer.held as usize;
        if bits < before.2 as usize + at as usize * 8 {
            open = true;
            continue;
        }
        // Compression enlarged this band. Store its filtered bytes instead.
        writer.out.truncate(before.0);
        (writer.bits, writer.held, left) = (before.1, before.2, before.3);
        if open {
            writer.token(CODES[256]);
            open = false;
        }
        writer.token((0, 3));
        writer.align();
        let out = &mut writer.out;
        out.reserve(at as usize + 4);
        out.extend_from_slice(&(at as u16).to_le_bytes());
        out.extend_from_slice(&(!at as u16).to_le_bytes());
        for (i, &pixel) in now.iter().enumerate() {
            if (start + i).is_multiple_of(columns) {
                out.push(1);
                left = [0; 4];
            }
            out.extend_from_slice(&delta(pixel, left));
            left = pixel;
        }
    }
    if open {
        writer.token(CODES[256]);
    }
    // An empty last block, since a band does not know that it is the last.
    writer.token((3, 10));
    writer.align();

    let mut out = writer.out;
    out.extend_from_slice(&((b << 16 | a) as u32).to_be_bytes());
    let size = (out.len() - data - 4) as u32;
    out[data - 4..data].copy_from_slice(&size.to_be_bytes());
    let crc = checksum.of(&out[data..]);
    out.extend_from_slice(&crc.to_be_bytes());
    out.extend_from_slice(b"\0\0\0\0IEND\xae\x42\x60\x82");
    out
}

/// What the start of a file says about it.
#[derive(Debug, Clone, Copy)]
pub struct Header {
    pub width: u32,
    pub height: u32,
    depth: u8,
    color: u8,
    interlaced: bool,
}

impl Header {
    pub fn read(bytes: &[u8]) -> Result<Self, Error> {
        let bytes = bytes.strip_prefix(&SIGNATURE).ok_or(Error::Format)?;
        let bytes: &[u8; 21] = bytes.first_chunk().ok_or(Error::Incomplete)?;
        let word = |at: usize| u32::from_be_bytes([0, 1, 2, 3].map(|i| bytes[at + i]));
        let (width, height) = (word(8), word(12));
        let [depth, color, compression, filter, interlaced] =
            [16, 17, 18, 19, 20].map(|i| bytes[i]);
        let known = match color {
            0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
            3 => matches!(depth, 1 | 2 | 4 | 8),
            2 | 4 | 6 => matches!(depth, 8 | 16),
            _ => false,
        };
        let valid = known && width > 0 && height > 0 && interlaced < 2;
        if &bytes[4..8] != b"IHDR" || !valid || compression != 0 || filter != 0 {
            return Err(Error::Damaged);
        }
        Ok(Self {
            width,
            height,
            depth,
            color,
            interlaced: interlaced == 1,
        })
    }

    /// Bits of a pixel.
    fn bits(self) -> usize {
        let samples = match self.color {
            2 => 3,
            4 => 2,
            6 => 4,
            _ => 1,
        };
        samples * usize::from(self.depth)
    }

    fn row_bytes(self, columns: usize) -> Result<usize, Error> {
        let bits = columns.checked_mul(self.bits()).ok_or(Error::TooLarge)?;
        Ok(bits.div_ceil(8))
    }
}

/// Start and step of the pixels in each of the seven interlaced images.
const PASSES: [[usize; 4]; 7] = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
];

/// Reads files one after another and keeps its buffers.
#[derive(Debug, Clone, Default)]
pub struct Decoder {
    inflater: Inflater,
    /// This row and the one above, each behind one pixel of zeros.
    rows: [Vec<u8>; 2],
    line: Vec<u8>,
}

impl Decoder {
    pub fn decode(&mut self, bytes: &[u8]) -> Result<Image, Error> {
        let header = Header::read(bytes)?;
        let Header { width, height, .. } = header;
        let mut rgba = Vec::new();
        room(width, height, &mut rgba)?;
        self.rows(bytes, header, height, |_, row| rgba.extend_from_slice(row))?;
        Ok(Image {
            width,
            height,
            rgba,
        })
    }

    /// The first `count` rows as RGBA, from the top.
    pub fn rows(
        &mut self,
        bytes: &[u8],
        header: Header,
        count: u32,
        mut take: impl FnMut(usize, &[u8]),
    ) -> Result<(), Error> {
        let (data, expand) = chunks(bytes, header)?;
        let (width, height) = (header.width as usize, header.height as usize);
        let count = height.min(count as usize);
        let bpp = (header.bits() / 8).max(1);
        let unit = header.row_bytes(width)? + 1;
        let [current, above] = &mut self.rows;
        for row in [&mut *current, &mut *above] {
            row.clear();
            row.resize(unit - 1 + bpp, 0);
        }

        if !header.interlaced {
            self.line.clear();
            if header.color != 6 || header.depth != 8 {
                self.line.resize(width * 4, 0);
            }
            let line = &mut self.line;
            let size = unit.checked_mul(count).ok_or(Error::TooLarge)?;
            let mut y = 0;
            return self.inflater.inflate(&data, size, unit, &mut |bytes| {
                let rows = bytes.chunks_exact(unit);
                let used = rows.len() * unit;
                for row in rows {
                    unfilter(row, current, above, bpp)?;
                    if line.is_empty() {
                        take(y, &current[bpp..]);
                    } else {
                        expand.row(&current[bpp..], line, 1);
                        take(y, line);
                    }
                    swap(current, above);
                    y += 1;
                }
                Ok(used)
            });
        }

        let mut image = Vec::new();
        blank(header.width, header.height, &mut image)?;
        let mut passes = Vec::with_capacity(7);
        let mut size = 0_usize;
        for [x, y, dx, dy] in PASSES {
            let columns = width.saturating_sub(x).div_ceil(dx);
            let rows = height.saturating_sub(y).div_ceil(dy);
            if columns > 0 && rows > 0 {
                let unit = header.row_bytes(columns)? + 1;
                let bytes = unit.checked_mul(rows).ok_or(Error::TooLarge)?;
                size = size.checked_add(bytes).ok_or(Error::TooLarge)?;
                passes.push((x, y, dx, dy, rows, unit));
            }
        }
        let (mut pass, mut row) = (0, 0);
        self.inflater.inflate(&data, size, unit, &mut |bytes| {
            let mut used = 0;
            while let Some(&(x, y, dx, dy, rows, unit)) = passes.get(pass) {
                let Some(source) = bytes[used..].get(..unit) else {
                    break;
                };
                used += unit;
                let current_row = &mut current[..unit - 1 + bpp];
                unfilter(source, current_row, above, bpp)?;
                let start = ((y + row * dy) * width + x) * 4;
                let end = (y + row * dy + 1) * width * 4;
                expand.row(&current[bpp..unit - 1 + bpp], &mut image[start..end], dx);
                swap(current, above);
                row += 1;
                if row == rows {
                    (pass, row) = (pass + 1, 0);
                    above.fill(0);
                }
            }
            Ok(used)
        })?;
        for (y, row) in image.chunks_exact(width * 4).take(count).enumerate() {
            take(y, row);
        }
        Ok(())
    }
}

/// The compressed parts and how to turn their samples into RGBA.
fn chunks(bytes: &[u8], header: Header) -> Result<(Vec<&[u8]>, Expand), Error> {
    let mut data = Vec::new();
    let (mut palette, mut transparency): (&[u8], &[u8]) = (&[], &[]);
    let mut rest = &bytes[SIGNATURE.len()..];
    while let Some((head, body)) = rest.split_first_chunk::<8>() {
        let [a, b, c, d, kind @ ..] = *head;
        let size = u32::from_be_bytes([a, b, c, d]) as usize;
        let whole = body.get(..size);
        match &kind {
            // What there is of a cut off file, which can still be enough.
            b"IDAT" => data.push(whole.unwrap_or(body)),
            b"PLTE" => palette = whole.ok_or(Error::Incomplete)?,
            b"tRNS" if data.is_empty() => transparency = whole.ok_or(Error::Incomplete)?,
            b"IEND" => break,
            _ => {}
        }
        rest = body
            .get(size..)
            .and_then(|rest| rest.get(4..))
            .unwrap_or(&[]);
    }
    if data.is_empty() {
        return Err(Error::Incomplete);
    }

    let Header { depth, color, .. } = header;
    let mut table = [[0, 0, 0, 255]; 256];
    let mut key = None;
    if color == 3 {
        let (colors, extra) = palette.as_chunks::<3>();
        if colors.is_empty() || !extra.is_empty() || colors.len() > 256 {
            return Err(Error::Damaged);
        }
        for (entry, color) in table.iter_mut().zip(colors) {
            entry[..3].copy_from_slice(color);
        }
        if transparency.len() <= colors.len() {
            for (entry, &alpha) in table.iter_mut().zip(transparency) {
                entry[3] = alpha;
            }
        }
    } else {
        let samples = if color == 2 { 3 } else { 1 };
        if color < 3 && transparency.len() == samples * 2 {
            let mut color = [0; 6];
            color[..samples * 2].copy_from_slice(transparency);
            key = Some(color);
        }
        let top = if depth < 8 { (1 << depth) - 1 } else { 255 };
        for (i, entry) in table.iter_mut().enumerate().take(top + 1) {
            let level = (i * 255 / top) as u8;
            let clear =
                key.is_some_and(|key| usize::from(u16::from_be_bytes([key[0], key[1]])) == i);
            *entry = [level, level, level, if clear { 0 } else { 255 }];
        }
    }
    Ok((
        data,
        Expand {
            color,
            depth,
            key,
            table,
        },
    ))
}

struct Expand {
    color: u8,
    depth: u8,
    /// A gray level or color that is transparent, 16 bits a sample.
    key: Option<[u8; 6]>,
    /// The pixel for each palette index or gray level of up to 8 bits.
    table: [[u8; 4]; 256],
}

impl Expand {
    /// Write every `step`th pixel of `out` until `samples` or `out` ends.
    fn row(&self, samples: &[u8], out: &mut [u8], step: usize) {
        let out = out.as_chunks_mut::<4>().0.iter_mut().step_by(step);
        let opaque = |clear| if clear { 0 } else { 255 };
        match (self.color, self.depth) {
            (0 | 3, 8) => {
                for (pixel, &sample) in out.zip(samples) {
                    *pixel = self.table[usize::from(sample)];
                }
            }
            (0 | 3, depth @ (1 | 2 | 4)) => {
                let mask = (1 << depth) - 1;
                for (i, pixel) in out.enumerate() {
                    let bit = i * usize::from(depth);
                    let sample = samples[bit / 8] >> (8 - usize::from(depth) - bit % 8) & mask;
                    *pixel = self.table[usize::from(sample)];
                }
            }
            (2, 8) => {
                let key = self.key.map(|key| [key[1], key[3], key[5]]);
                for (pixel, sample) in out.zip(samples.as_chunks::<3>().0) {
                    let [r, g, b] = *sample;
                    *pixel = [r, g, b, opaque(key == Some(*sample))];
                }
            }
            (6, 8) => {
                for (pixel, sample) in out.zip(samples.as_chunks::<4>().0) {
                    *pixel = *sample;
                }
            }
            (4, 8) => {
                for (pixel, &[gray, alpha]) in out.zip(samples.as_chunks::<2>().0) {
                    *pixel = [gray, gray, gray, alpha];
                }
            }
            (0, _) => {
                let key = self.key.map(|key| [key[0], key[1]]);
                for (pixel, sample) in out.zip(samples.as_chunks::<2>().0) {
                    let gray = sample[0];
                    *pixel = [gray, gray, gray, opaque(key == Some(*sample))];
                }
            }
            (2, _) => {
                for (pixel, sample) in out.zip(samples.as_chunks::<6>().0) {
                    let clear = self.key == Some(*sample);
                    *pixel = [sample[0], sample[2], sample[4], opaque(clear)];
                }
            }
            (4, _) => {
                for (pixel, &[gray, _, alpha, _]) in out.zip(samples.as_chunks::<4>().0) {
                    *pixel = [gray, gray, gray, alpha];
                }
            }
            _ => {
                for (pixel, sample) in out.zip(samples.as_chunks::<8>().0) {
                    *pixel = [sample[0], sample[2], sample[4], sample[6]];
                }
            }
        }
    }
}

/// Undo the filter of `row`, which starts with its type, into `current`.
fn unfilter(row: &[u8], current: &mut [u8], above: &[u8], bpp: usize) -> Result<(), Error> {
    let (&filter, row) = row.split_first().ok_or(Error::Damaged)?;
    let (current, above) = (&mut current[bpp..], &above[bpp..]);
    match (filter, bpp) {
        // These two are the same for every pixel size.
        (0, _) => current.copy_from_slice(row),
        (2, _) => {
            for ((out, &byte), &up) in current.iter_mut().zip(row).zip(above) {
                *out = byte.wrapping_add(up);
            }
        }
        (5.., _) => return Err(Error::Damaged),
        (_, 1) => unfilter_pixels::<1>(filter, row, current, above),
        (_, 2) => unfilter_pixels::<2>(filter, row, current, above),
        (_, 3) => unfilter_pixels::<3>(filter, row, current, above),
        (_, 4) => unfilter_pixels::<4>(filter, row, current, above),
        (_, 6) => unfilter_pixels::<6>(filter, row, current, above),
        _ => unfilter_pixels::<8>(filter, row, current, above),
    }
    Ok(())
}

#[inline]
fn unfilter_pixels<const B: usize>(filter: u8, row: &[u8], current: &mut [u8], above: &[u8]) {
    // Rows of whole pixels: a pixel of less than a byte counts as one.
    let pixels = current.as_chunks_mut::<B>().0.iter_mut();
    let pixels = pixels.zip(row.as_chunks::<B>().0);
    let mut left = [0; B];
    match filter {
        1 => {
            for (out, bytes) in pixels {
                for i in 0..B {
                    left[i] = bytes[i].wrapping_add(left[i]);
                }
                *out = left;
            }
        }
        3 => {
            for ((out, bytes), up) in pixels.zip(above.as_chunks::<B>().0) {
                for i in 0..B {
                    let average = (u16::from(left[i]) + u16::from(up[i])) / 2;
                    left[i] = bytes[i].wrapping_add(average as u8);
                }
                *out = left;
            }
        }
        _ => {
            let mut corner = [0; B];
            for ((out, bytes), up) in pixels.zip(above.as_chunks::<B>().0) {
                for i in 0..B {
                    left[i] = bytes[i].wrapping_add(paeth(left[i], up[i], corner[i]));
                }
                corner = *up;
                *out = left;
            }
        }
    }
}

#[inline(always)]
fn paeth(left: u8, up: u8, corner: u8) -> u8 {
    let (a, b, c) = (i16::from(left), i16::from(up), i16::from(corner));
    let (pa, pb, pc) = ((b - c).abs(), (a - c).abs(), (a + b - 2 * c).abs());
    let other = if pb <= pc { up } else { corner };
    if pa <= pb && pa <= pc {
        left
    } else {
        other
    }
}
