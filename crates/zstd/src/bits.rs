//! Bit streams, which zstd writes forwards and reads backwards.
use crate::{Result, CORRUPT, TRUNCATED};
use std::ops::Range;

/// Eight bytes at `at`, with zeros past the end.
#[inline(always)]
pub(crate) fn word(bytes: &[u8], at: usize) -> [u8; 8] {
    #[cold]
    #[inline(never)]
    fn end(bytes: &[u8], at: usize) -> [u8; 8] {
        let mut word = [0; 8];
        let rest = bytes.get(at..).unwrap_or_default();
        let count = rest.len().min(8);
        word[..count].copy_from_slice(&rest[..count]);
        word
    }
    match bytes.get(at..).and_then(<[u8]>::first_chunk) {
        Some(word) => *word,
        None => end(bytes, at),
    }
}

/// Bits a [`Bits`] loaded at once.
pub(crate) struct Loaded {
    /// The next bit is the highest one.
    bits: u64,
    read: u32,
}

impl Loaded {
    #[inline(always)]
    pub(crate) fn read(&mut self, count: u8) -> usize {
        // Two shifts, because one by 64 for no bits would overflow.
        let value = self.bits >> 1 >> (63 - count);
        self.bits <<= count;
        self.read += u32::from(count);
        value as usize
    }
}

/// A stream read from its last bit to its first.
pub(crate) struct Bits<'a> {
    /// The frame up to and beyond the stream: loads may run past its end.
    bytes: &'a [u8],
    /// First bit of the stream.
    start: usize,
    /// The bit after the next one to read.
    at: usize,
    /// More bits were asked for than there were.
    overrun: bool,
}

impl<'a> Bits<'a> {
    /// The stream in `range` of `bytes`. Its highest set bit only marks the end.
    pub(crate) fn new(bytes: &'a [u8], range: Range<usize>) -> Result<Self> {
        let last = *bytes
            .get(range.clone())
            .and_then(<[u8]>::last)
            .ok_or(TRUNCATED)?;
        if last == 0 {
            return Err(CORRUPT);
        }
        Ok(Self {
            bytes,
            start: range.start * 8,
            at: range.end * 8 - 1 - last.leading_zeros() as usize,
            overrun: false,
        })
    }

    #[inline(always)]
    pub(crate) fn left(&self) -> usize {
        self.at - self.start
    }

    /// The next `count` bits, at most 56, which must be there.
    #[inline(always)]
    pub(crate) fn window(&self, count: usize) -> u64 {
        let at = self.at - count;
        u64::from_le_bytes(word(self.bytes, at / 8)) >> (at % 8)
    }

    #[inline(always)]
    pub(crate) fn skip(&mut self, count: usize) {
        self.at -= count;
    }

    /// Let `read` take up to 56 bits from one load. `None` if it took more
    /// than the stream had left.
    #[inline(always)]
    pub(crate) fn load<T>(&mut self, read: impl FnOnce(&mut Loaded) -> T) -> Option<T> {
        // Close to the stream's start this also loads what is in front of it:
        // at least the frame's header, so `at` is never 0.
        let mut loaded = Loaded {
            bits: match self.at.checked_sub(56) {
                Some(at) => (u64::from_le_bytes(word(self.bytes, at / 8)) >> (at % 8)) << 8,
                None => u64::from_le_bytes(word(self.bytes, 0)) << (64 - self.at),
            },
            read: 0,
        };
        let value = read(&mut loaded);
        self.at = self.at.checked_sub(loaded.read as usize)?;
        (self.at >= self.start).then_some(value)
    }

    /// Read `count` bits, at most 56. Bits before the stream's start read as
    /// zeros and set `overrun`.
    #[inline(always)]
    pub(crate) fn read(&mut self, count: u32) -> u64 {
        let count = count as usize;
        if count > self.left() {
            return self.read_overrun(count);
        }
        let value = self.window(count) & ((1 << count) - 1);
        self.at -= count;
        value
    }

    #[cold]
    #[inline(never)]
    fn read_overrun(&mut self, count: usize) -> u64 {
        let left = self.left();
        let value = self.window(left) & ((1 << left) - 1);
        self.at = self.start;
        self.overrun = true;
        value << (count - left)
    }

    pub(crate) fn overrun(&self) -> bool {
        self.overrun
    }

    /// Whether exactly every bit was read.
    pub(crate) fn finished(&self) -> bool {
        !self.overrun && self.at == self.start
    }
}
