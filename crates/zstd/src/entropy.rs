//! The two entropy codes of a block: Huffman for literals, FSE for the rest.
use crate::bits::{word, Bits, Loaded};
use crate::{Result, CORRUPT, TRUNCATED};
use std::ops::Range;

/// What a code stands for: `base` plus this many extra bits.
type Code = (u32, u8);

/// One of the three sequence codes: its symbols and its default distribution.
pub(crate) struct Alphabet {
    max_log: u32,
    codes: &'static [Code],
    default_log: u32,
    default: &'static [i16],
}

pub(crate) static LITERAL_LENGTHS: Alphabet = Alphabet {
    max_log: 9,
    codes: &codes::<36>(
        0,
        16,
        &[
            1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
        ],
    ),
    default_log: 6,
    default: &[
        4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1,
        1, 1, -1, -1, -1, -1,
    ],
};

pub(crate) static MATCH_LENGTHS: Alphabet = Alphabet {
    max_log: 9,
    codes: &codes::<53>(
        3,
        32,
        &[
            1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
        ],
    ),
    default_log: 6,
    default: &[
        1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
        1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1,
    ],
};

pub(crate) static OFFSETS: Alphabet = Alphabet {
    max_log: 8,
    codes: &{
        let mut codes = [(0, 0); 32];
        let mut at = 0;
        while at < codes.len() {
            codes[at] = (1 << at, at as u8);
            at += 1;
        }
        codes
    },
    default_log: 5,
    default: &[
        1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
    ],
};

/// `plain` codes that count up from `first`, then one per entry of `extra`,
/// each starting where the one before ends.
const fn codes<const N: usize>(first: u32, plain: usize, extra: &[u8]) -> [Code; N] {
    let mut codes = [(0, 0); N];
    let mut base = first;
    let mut at = 0;
    while at < N {
        let bits = if at < plain { 0 } else { extra[at - plain] };
        codes[at] = (base, bits);
        base += 1 << bits;
        at += 1;
    }
    codes
}

#[derive(Clone, Copy, Default)]
struct Entry {
    base: u32,
    /// Added to the bits read next to give the next state.
    next: u16,
    extra: u8,
    next_bits: u8,
}

/// A decoding table with a row per state.
pub(crate) struct Fse<const N: usize> {
    entries: [Entry; N],
    log: Option<u32>,
}

impl<const N: usize> Fse<N> {
    pub(crate) fn new() -> Self {
        Self {
            entries: [Entry::default(); N],
            log: None,
        }
    }

    /// Set the table up as a block's `mode` says, and return how many bytes of
    /// `source` describe it.
    pub(crate) fn select(
        &mut self,
        mode: usize,
        source: &[u8],
        alphabet: &'static Alphabet,
    ) -> Result<usize> {
        match mode {
            0 => {
                build(
                    &mut self.entries,
                    alphabet.default,
                    alphabet.default_log,
                    alphabet.codes,
                )?;
                self.log = Some(alphabet.default_log);
                Ok(0)
            }
            1 => {
                let symbol = usize::from(*source.first().ok_or(TRUNCATED)?);
                let &(base, extra) = alphabet.codes.get(symbol).ok_or(CORRUPT)?;
                self.entries[0] = Entry {
                    base,
                    extra,
                    ..Entry::default()
                };
                self.log = Some(0);
                Ok(1)
            }
            2 => {
                let mut counts = [0; 64];
                let counts = &mut counts[..alphabet.codes.len()];
                let (log, read) = distribution(source, alphabet.max_log, counts)?;
                build(&mut self.entries, counts, log, alphabet.codes)?;
                self.log = Some(log);
                Ok(read)
            }
            _ if self.log.is_some() => Ok(0),
            _ => Err(CORRUPT),
        }
    }
}

/// Where a stream is in a table of `N` states, a power of two.
pub(crate) struct State<'a, const N: usize> {
    entries: &'a [Entry; N],
    entry: Entry,
}

impl<'a, const N: usize> State<'a, N> {
    pub(crate) fn new(table: &'a Fse<N>, bits: &mut Bits<'_>) -> Self {
        Self::at(&table.entries, table.log.unwrap_or(0), bits)
    }

    fn at(entries: &'a [Entry; N], log: u32, bits: &mut Bits<'_>) -> Self {
        let entry = entries[bits.read(log) as usize];
        Self { entries, entry }
    }

    #[inline(always)]
    pub(crate) fn value(&self, bits: &mut Loaded) -> usize {
        self.entry.base as usize + bits.read(self.entry.extra)
    }

    #[inline(always)]
    pub(crate) fn advance(&mut self, bits: &mut Loaded) {
        self.enter(bits.read(self.entry.next_bits));
    }

    #[inline(always)]
    fn enter(&mut self, next: usize) {
        // Always below `N`; the mask spares the check.
        self.entry = self.entries[(usize::from(self.entry.next) + next) % N];
    }
}

/// Read how often each symbol occurs in a table's states into `counts`; -1 is
/// "less than one". Returns the table's log and the bytes read.
fn distribution(source: &[u8], max_log: u32, counts: &mut [i16]) -> Result<(u32, usize)> {
    let mut at = 0;
    let peek = |at: usize| u64::from_le_bytes(word(source, at / 8)) >> (at % 8);
    let log = (peek(at) & 15) as u32 + 5;
    at += 4;
    if log > max_log {
        return Err(CORRUPT);
    }
    let mut left = 1u32 << log;
    let mut symbol = 0;
    while left > 0 {
        // A value of 0..=left + 1. The low ones take one bit less.
        let bits = u32::BITS - (left + 1).leading_zeros();
        let short = (1 << bits) - 2 - left;
        let half = 1 << (bits - 1);
        let mut value = peek(at) as u32 & ((1 << bits) - 1);
        if value & (half - 1) < short {
            value &= half - 1;
            at += bits as usize - 1;
        } else {
            if value >= half {
                value -= short;
            }
            at += bits as usize;
        }
        let count = value as i16 - 1;
        *counts.get_mut(symbol).ok_or(CORRUPT)? = count;
        symbol += 1;
        left -= u32::from(count.unsigned_abs());
        if count == 0 {
            loop {
                let zeros = (peek(at) & 3) as usize;
                at += 2;
                symbol += zeros;
                if zeros < 3 {
                    break;
                }
                if symbol > counts.len() {
                    return Err(CORRUPT);
                }
            }
        }
    }
    let read = at.div_ceil(8);
    if read > source.len() {
        return Err(TRUNCATED);
    }
    Ok((log, read))
}

/// Spread the symbols over the table's states by their `counts`.
fn build(entries: &mut [Entry], counts: &[i16], log: u32, codes: &[Code]) -> Result<()> {
    let size = 1usize << log;
    let entries = entries.get_mut(..size).ok_or(CORRUPT)?;
    let mut symbols = [0u8; 512];
    let mut next = [0u16; 64];
    // Symbols below one state get one from the end.
    let mut high = size;
    for (symbol, &count) in counts.iter().enumerate() {
        next[symbol] = count.unsigned_abs();
        if count < 0 {
            high -= 1;
            symbols[high] = symbol as u8;
        }
    }
    let step = size / 2 + size / 8 + 3;
    let mut at = 0;
    for (symbol, &count) in counts.iter().enumerate() {
        for _ in 0..count {
            symbols[at] = symbol as u8;
            loop {
                at = (at + step) % size;
                if at < high {
                    break;
                }
            }
        }
    }
    for (entry, &symbol) in entries.iter_mut().zip(&symbols) {
        let symbol = usize::from(symbol);
        let state = next[symbol];
        next[symbol] += 1;
        let next_bits = log - state.ilog2();
        let (base, extra) = codes[symbol];
        *entry = Entry {
            base,
            next: ((usize::from(state) << next_bits) - size) as u16,
            extra,
            next_bits: next_bits as u8,
        };
    }
    Ok(())
}

const MAX_CODE: usize = 11;
/// Fewer literals than this must be in one stream.
const MIN_FOUR_STREAMS: usize = 6;

/// The literals' code: a row per possible next [`MAX_CODE`] or fewer bits.
pub(crate) struct Huffman {
    /// The symbol, and above it its code's length.
    entries: [u16; 1 << MAX_CODE],
    /// The longest code's length, or 0 before the first table.
    longest: usize,
}

impl Huffman {
    pub(crate) fn new() -> Self {
        Self {
            entries: [0; 1 << MAX_CODE],
            longest: 0,
        }
    }

    /// Read the table at the start of `source` and return its size.
    pub(crate) fn read(&mut self, source: &[u8]) -> Result<usize> {
        let head = usize::from(*source.first().ok_or(TRUNCATED)?);
        let mut weights = [0u8; 256];
        let count;
        let size;
        if head < 128 {
            size = 1 + head;
            count = compressed_weights(source.get(1..size).ok_or(TRUNCATED)?, &mut weights)?;
        } else {
            count = head - 127;
            size = 1 + count.div_ceil(2);
            let packed = source.get(1..size).ok_or(TRUNCATED)?;
            for (at, weight) in weights[..count].iter_mut().enumerate() {
                *weight = packed[at / 2] >> (4 * (1 - at % 2)) & 15;
            }
        }
        if weights.iter().any(|&weight| usize::from(weight) > MAX_CODE) {
            return Err(CORRUPT);
        }
        // The last symbol's weight fills the sum up to a power of two.
        let sum: usize = weights.iter().map(|&weight| (1 << weight) / 2).sum();
        if sum == 0 {
            return Err(CORRUPT);
        }
        let longest = sum.ilog2() as usize + 1;
        let rest = (1 << longest) - sum;
        if longest > MAX_CODE || !rest.is_power_of_two() {
            return Err(CORRUPT);
        }
        weights[count] = rest.ilog2() as u8 + 1;
        // A code tree has at least two longest codes, whose weight is 1. One of
        // them is proof of another, because the weights fill a power of two.
        if !weights.contains(&1) {
            return Err(CORRUPT);
        }
        let mut at = 0;
        for weight in 1..=longest {
            let length = longest + 1 - weight;
            for (symbol, _) in weights
                .iter()
                .enumerate()
                .filter(|(_, &found)| usize::from(found) == weight)
            {
                let end = at + (1 << (weight - 1));
                self.entries[at..end].fill((length << 8 | symbol) as u16);
                at = end;
            }
        }
        self.longest = longest;
        Ok(size)
    }

    /// Fill `output` from the one or four streams at `range` of `frame`.
    pub(crate) fn decode(
        &self,
        frame: &[u8],
        range: Range<usize>,
        four: bool,
        output: &mut [u8],
    ) -> Result<()> {
        if self.longest == 0 {
            return Err(CORRUPT);
        }
        if !four {
            return self.stream(Bits::new(frame, range)?, output);
        }
        if output.len() < MIN_FOUR_STREAMS {
            return Err(CORRUPT);
        }
        let source = frame.get(range.clone()).ok_or(TRUNCATED)?;
        let sizes = u64::from_le_bytes(word(source.get(..6).ok_or(TRUNCATED)?, 0));
        let quarter = output.len().div_ceil(4);
        let mut start = range.start + 6;
        let mut output = output;
        for stream in 0..3 {
            let end = start + (sizes >> (16 * stream) & 0xffff) as usize;
            if end > range.end {
                return Err(TRUNCATED);
            }
            let (part, rest) = output.split_at_mut_checked(quarter).ok_or(CORRUPT)?;
            self.stream(Bits::new(frame, start..end)?, part)?;
            output = rest;
            start = end;
        }
        self.stream(Bits::new(frame, start..range.end)?, output)
    }

    fn stream(&self, mut bits: Bits<'_>, output: &mut [u8]) -> Result<()> {
        let longest = self.longest;
        let mask = (1 << longest) - 1;
        // Five codes of at most 11 bits fit one load.
        let (fives, rest) = output.as_chunks_mut::<5>();
        for five in fives {
            if bits.left() < 56 {
                // Finish this and the rest code by code.
                for byte in five {
                    *byte = self.one(&mut bits)?;
                }
                continue;
            }
            let window = bits.window(56);
            let mut used = 0;
            for byte in five {
                let entry = self.entries[(window >> (56 - longest - used)) as usize & mask];
                *byte = entry as u8;
                used += usize::from(entry >> 8);
            }
            bits.skip(used);
        }
        for byte in rest {
            *byte = self.one(&mut bits)?;
        }
        if !bits.finished() {
            return Err(CORRUPT);
        }
        Ok(())
    }

    fn one(&self, bits: &mut Bits<'_>) -> Result<u8> {
        let left = bits.left().min(self.longest);
        let next = (bits.window(left) & ((1 << left) - 1)) << (self.longest - left);
        let entry = self.entries[next as usize];
        let length = usize::from(entry >> 8);
        if length > left {
            return Err(CORRUPT);
        }
        bits.skip(length);
        Ok(entry as u8)
    }
}

/// Weights are FSE coded with two states taking turns until the bits run out.
fn compressed_weights(source: &[u8], weights: &mut [u8; 256]) -> Result<usize> {
    const WEIGHTS: [Code; MAX_CODE + 1] = codes(0, MAX_CODE + 1, &[]);
    let mut counts = [0; WEIGHTS.len()];
    let (log, read) = distribution(source, 6, &mut counts)?;
    let mut entries = [Entry::default(); 64];
    build(&mut entries, &counts, log, &WEIGHTS)?;
    let mut bits = Bits::new(source, read..source.len())?;
    let mut states = [(); 2].map(|()| State::at(&entries, log, &mut bits));
    // The last symbol's weight is not stored.
    let limit = weights.len() - 1;
    let mut count = 0;
    loop {
        if count + 2 > limit {
            return Err(CORRUPT);
        }
        let turn = count % 2;
        weights[count] = states[turn].entry.base as u8;
        count += 1;
        let next = bits.read(u32::from(states[turn].entry.next_bits));
        states[turn].enter(next as usize);
        if bits.overrun() {
            weights[count] = states[1 - turn].entry.base as u8;
            return Ok(count + 1);
        }
    }
}
