//! Decodes one zstd frame (RFC 8878) of known size straight into its output.
//!
//! General decoders keep a window beside the output, because they stream. Salp
//! only reads frames it packed itself and always wants all of one, so matches
//! copy from the output and no window exists. Beyond the output, decoding needs
//! about 15 KB of tables and one block's literals.
//!
//! A frame can also refer to a `prefix`: bytes the reader already has, which
//! the encoder was given as a raw content dictionary.

mod bits;
mod entropy;

use bits::{word, Bits};
use entropy::{Fse, Huffman, State};

/// Why a frame cannot be decoded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Error(&'static str);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for Error {}

type Result<T> = std::result::Result<T, Error>;

const TRUNCATED: Error = Error("truncated frame");
const CORRUPT: Error = Error("corrupt block");
const MAX_BLOCK: usize = 128 * 1024;
/// The C library refuses larger windows too.
const MAX_WINDOW_LOG: u8 = 31;

/// What a frame says about itself before its blocks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    /// How far back a streaming decoder must be able to look.
    pub window: u64,
    /// The decoded size, when the frame declares it.
    pub size: Option<u64>,
    /// Where the blocks start.
    blocks: usize,
}

impl Header {
    /// Read a frame's header. Frames that need a formal dictionary or carry a
    /// checksum are rejected: our writers use neither.
    pub fn read(frame: &[u8]) -> Result<Self> {
        let header = frame.get(..6).ok_or(TRUNCATED)?;
        if header[..4] != [0x28, 0xb5, 0x2f, 0xfd] {
            return Err(Error("not a zstd frame"));
        }
        let descriptor = header[4];
        if descriptor & 0b11 != 0 {
            return Err(Error("frame needs a dictionary"));
        }
        if descriptor & 0b1100 != 0 {
            return Err(Error("unsupported frame flags"));
        }
        let single_segment = descriptor & 0b0010_0000 != 0;
        let start = if single_segment { 5 } else { 6 };
        let count = match descriptor >> 6 {
            0 => usize::from(single_segment),
            flag => 1 << flag,
        };
        let stored = frame.get(start..start + count).ok_or(TRUNCATED)?;
        let mut bytes = [0; 8];
        bytes[..count].copy_from_slice(stored);
        let size = u64::from_le_bytes(bytes) + if count == 2 { 256 } else { 0 };
        let window = if single_segment {
            size
        } else {
            let log = 10 + (header[5] >> 3);
            if log > MAX_WINDOW_LOG {
                return Err(Error("frame needs too large a window"));
            }
            let base = 1u64 << log;
            base + base / 8 * u64::from(header[5] & 0b111)
        };
        Ok(Self {
            window,
            size: (count > 0).then_some(size),
            blocks: start + count,
        })
    }
}

/// The `length` bytes `frame` holds. Fails unless `frame` is exactly one valid
/// frame of that size. `prefix` is the raw content dictionary it was written
/// with, or empty.
pub fn decode(frame: &[u8], length: usize, prefix: &[u8]) -> Result<Vec<u8>> {
    let header = Header::read(frame)?;
    if header.size.is_some_and(|size| size != length as u64) {
        return Err(Error("frame size differs from its declared size"));
    }
    let mut decoder = Box::new(Decoder {
        frame,
        prefix,
        output: vec![0; length],
        at: 0,
        repeats: [1, 4, 8],
        literals: Vec::new(),
        huffman: Huffman::new(),
        literal_lengths: Fse::new(),
        offsets: Fse::new(),
        match_lengths: Fse::new(),
    });
    // No block may be larger than this, neither stored nor decoded.
    let limit = header.window.min(MAX_BLOCK as u64) as usize;
    let mut at = header.blocks;
    loop {
        let head = frame.get(at..at + 3).ok_or(TRUNCATED)?;
        let head = u32::from_le_bytes([head[0], head[1], head[2], 0]);
        at += 3;
        let size = (head >> 3) as usize;
        if size > limit {
            return Err(CORRUPT);
        }
        let decoded = decoder.at;
        let stored = if head >> 1 & 3 == 1 { 1 } else { size };
        let end = at + stored;
        let block = frame.get(at..end).ok_or(TRUNCATED)?;
        match head >> 1 & 3 {
            0 => decoder.space(size)?.copy_from_slice(block),
            1 => decoder.space(size)?.fill(block[0]),
            2 => decoder.block(at, end)?,
            _ => return Err(CORRUPT),
        }
        if decoder.at - decoded > limit {
            return Err(CORRUPT);
        }
        at = end;
        if head & 1 != 0 {
            break;
        }
    }
    if at != frame.len() {
        return Err(Error("trailing bytes after the frame"));
    }
    if decoder.at != length {
        return Err(Error("frame is shorter than its declared size"));
    }
    Ok(decoder.output)
}

struct Decoder<'a> {
    frame: &'a [u8],
    prefix: &'a [u8],
    output: Vec<u8>,
    /// Bytes of `output` decoded so far.
    at: usize,
    repeats: [usize; 3],
    /// The current block's literals, when they are not stored as they are.
    literals: Vec<u8>,
    // Blocks may reuse the tables of the block before.
    huffman: Huffman,
    literal_lengths: Fse<512>,
    offsets: Fse<256>,
    match_lengths: Fse<512>,
}

impl Decoder<'_> {
    /// The next `count` bytes of the output, to be filled.
    fn space(&mut self, count: usize) -> Result<&mut [u8]> {
        let start = self.at;
        let space = self
            .output
            .get_mut(start..start + count)
            .ok_or(Error("frame is longer than its declared size"))?;
        self.at += count;
        Ok(space)
    }

    /// Decode the compressed block at `start..end` of the frame.
    fn block(&mut self, start: usize, end: usize) -> Result<()> {
        let block = &self.frame[start..end];
        let first = *block.first().ok_or(TRUNCATED)?;
        let format = first >> 2 & 3;
        let head = u64::from_le_bytes(word(block, 0));
        let (kind, mut at, size, stored) = match (first & 3, format) {
            (kind @ (0 | 1), format) => {
                let (at, size) = match format {
                    0 | 2 => (1, u64::from(first >> 3)),
                    1 => (2, head >> 4 & 0xfff),
                    _ => (3, head >> 4 & 0xf_ffff),
                };
                (
                    kind,
                    at,
                    size as usize,
                    if kind == 0 { size as usize } else { 1 },
                )
            }
            (kind, format) => {
                let (at, bits) = [(3, 10), (3, 10), (4, 14), (5, 18)][usize::from(format)];
                let mask = (1 << bits) - 1;
                let size = head >> 4 & mask;
                (
                    kind,
                    at,
                    size as usize,
                    (head >> (4 + bits) & mask) as usize,
                )
            }
        };
        if size > MAX_BLOCK {
            return Err(CORRUPT);
        }
        let source = block.get(at..at + stored).ok_or(TRUNCATED)?;
        // Taken out of `self` while sequences borrow it; the buffer is kept.
        let mut buffer = std::mem::take(&mut self.literals);
        let literals = match kind {
            0 => source,
            1 => {
                buffer.clear();
                buffer.resize(size, source[0]);
                &buffer
            }
            _ => {
                buffer.resize(size, 0);
                let mut from = start + at;
                if kind == 2 {
                    from += self.huffman.read(source)?;
                }
                let to = start + at + stored;
                self.huffman
                    .decode(self.frame, from..to, format != 0, &mut buffer)?;
                &buffer
            }
        };
        at += stored;
        self.sequences(start + at, end, literals)?;
        self.literals = buffer;
        Ok(())
    }

    /// Decode and apply the sequences at `at..end` of the frame.
    fn sequences(&mut self, mut at: usize, end: usize, literals: &[u8]) -> Result<()> {
        let source = &self.frame[..end];
        let mut byte = || {
            let byte = source.get(at).copied().ok_or(TRUNCATED);
            at += 1;
            byte.map(usize::from)
        };
        let count = match byte()? {
            first @ 0..=127 => first,
            255 => byte()? + (byte()? << 8) + 0x7f00,
            first => ((first - 128) << 8) + byte()?,
        };
        let mut used = 0;
        if count > 0 {
            let modes = byte()?;
            if modes & 3 != 0 {
                return Err(CORRUPT);
            }
            at += self.literal_lengths.select(
                modes >> 6,
                &source[at..],
                &entropy::LITERAL_LENGTHS,
            )?;
            at += self
                .offsets
                .select(modes >> 4 & 3, &source[at..], &entropy::OFFSETS)?;
            at += self.match_lengths.select(
                modes >> 2 & 3,
                &source[at..],
                &entropy::MATCH_LENGTHS,
            )?;
            used = self.apply(count, Bits::new(self.frame, at..end)?, literals)?;
            at = end;
        }
        if at != end {
            return Err(CORRUPT);
        }
        let rest = &literals[used..];
        self.space(rest.len())?.copy_from_slice(rest);
        Ok(())
    }

    /// Apply `count` sequences and return how many literals they used.
    fn apply(&mut self, count: usize, mut bits: Bits<'_>, literals: &[u8]) -> Result<usize> {
        let mut literal_length = State::new(&self.literal_lengths, &mut bits);
        let mut offset = State::new(&self.offsets, &mut bits);
        let mut match_length = State::new(&self.match_lengths, &mut bits);
        let [mut last, mut second, mut third] = self.repeats;
        let output = self.output.as_mut_slice();
        let mut at = self.at;
        let mut used = 0;
        for left in (0..count).rev() {
            // Offset, match and literal length, in the order they are stored:
            // at most 31 + 16 bits, then at most 16 and 26 for the states.
            let (code, length) = bits
                .load(|bits| (offset.value(bits), match_length.value(bits)))
                .ok_or(CORRUPT)?;
            let run = bits
                .load(|bits| {
                    let run = literal_length.value(bits);
                    if left > 0 {
                        literal_length.advance(bits);
                        match_length.advance(bits);
                        offset.advance(bits);
                    }
                    run
                })
                .ok_or(CORRUPT)?;
            let distance = if code > 3 {
                (third, second, last) = (second, last, code - 3);
                last
            } else {
                // Without literals before it, repeating the last offset would
                // have extended the last match, so the codes shift by one.
                match code + usize::from(run == 0) {
                    1 => {}
                    2 => (second, last) = (last, second),
                    3 => (third, second, last) = (second, last, third),
                    _ => (third, second, last) = (second, last, last.wrapping_sub(1)),
                }
                last
            };

            let start = at + run;
            let end = start + length;
            if used + run > literals.len() || end > output.len() {
                return Err(CORRUPT);
            }
            // Most runs and matches are short: one fixed copy beats a call.
            match (output.get_mut(at..at + 16), literals.get(used..used + 16)) {
                (Some(to), Some(from)) if run <= 16 => to.copy_from_slice(from),
                _ => output[at..start].copy_from_slice(&literals[used..used + run]),
            }
            used += run;
            at = end;
            if distance == 0 || distance > start + self.prefix.len() {
                return Err(CORRUPT);
            }
            if distance > start {
                let missing = distance - start;
                let from = self.prefix.len() - missing;
                let head = length.min(missing);
                output[start..start + head].copy_from_slice(&self.prefix[from..from + head]);
                if head < length {
                    repeat(output, start + head, distance, length - head);
                }
            } else {
                repeat(output, start, distance, length);
            }
        }
        if !bits.finished() {
            return Err(CORRUPT);
        }
        self.at = at;
        self.repeats = [last, second, third];
        Ok(used)
    }
}

/// Copy `length` bytes from `distance` back to `start`. They may overlap: what
/// is copied repeats with that period. Copies whole words, whose surplus the
/// next bytes overwrite, unless the output ends before.
#[inline(always)]
fn repeat(output: &mut [u8], start: usize, distance: usize, length: usize) {
    let Some(space) = output.get_mut(start - distance..start + length + 16) else {
        for at in start..start + length {
            output[at] = output[at - distance];
        }
        return;
    };
    if distance >= 16 {
        return copy_words::<16>(space, distance, length);
    }
    if distance >= 8 {
        return copy_words::<8>(space, distance, length);
    }
    // As many whole periods as fit a word, so that every word is the same.
    let word: [u8; 8] = std::array::from_fn(|at| space[at % distance]);
    let periods = 8 - 8 % distance;
    for at in (distance..distance + length).step_by(periods) {
        space[at..at + 8].copy_from_slice(&word);
    }
}

/// Copy the start of `space` to `distance`, `WORD` bytes at a time.
#[inline(always)]
fn copy_words<const WORD: usize>(space: &mut [u8], distance: usize, length: usize) {
    for at in (0..length).step_by(WORD) {
        space.copy_within(at..at + WORD, distance + at);
    }
}
