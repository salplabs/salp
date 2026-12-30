//! Inflates a zlib stream into a sliding window.

use alloc::vec::Vec;

use crate::Error;

/// Codes up to this long take one lookup. The rest walk the code lengths.
const FAST: usize = 10;
const WINDOW: usize = 32768;
/// Room behind the limit for the longest match, rounded up to whole copies.
const SLACK: usize = 272;

/// A canonical Huffman code.
#[derive(Debug, Clone)]
struct Code {
    /// The entry for the next bits, or zero for a longer code. From the low
    /// end, an entry has the bits it takes in one byte, how many literals it
    /// stands for in the next, and then those literals or another symbol.
    fast: [u32; 1 << FAST],
    counts: [u16; 16],
    /// The first code of more than `FAST` bits, and its index in `symbols`.
    long: (i32, i32),
    symbols: [u16; 288],
}

impl Code {
    const fn new() -> Self {
        Self {
            fast: [0; 1 << FAST],
            counts: [0; 16],
            long: (0, 0),
            symbols: [0; 288],
        }
    }

    /// `literals` is whether the symbols below 256 are literals.
    fn build(&mut self, lengths: &[u8], literals: bool) -> Result<(), Error> {
        self.counts = [0; 16];
        for &length in lengths {
            self.counts[usize::from(length & 15)] += 1;
        }
        self.counts[0] = 0;
        let (mut offsets, mut next) = ([0_u16; 17], [0_u32; 17]);
        let mut code = 0;
        for size in 1..16 {
            next[size] = code;
            code += u32::from(self.counts[size]);
            if code > 1 << size {
                return Err(Error::Damaged);
            }
            code <<= 1;
            offsets[size + 1] = offsets[size] + self.counts[size];
        }
        self.long = (next[FAST + 1] as i32, i32::from(offsets[FAST + 1]));
        self.fast.fill(0);
        for (symbol, &length) in lengths.iter().enumerate() {
            let size = usize::from(length & 15);
            if size == 0 {
                continue;
            }
            self.symbols[usize::from(offsets[size])] = symbol as u16;
            offsets[size] += 1;
            let code = next[size];
            next[size] += 1;
            if size <= FAST {
                let first = (code.reverse_bits() >> (32 - size)) as usize;
                let literal = u32::from(literals && symbol < 256);
                let entry = (symbol as u32) << 16 | literal << 8 | size as u32;
                for slot in self.fast[first..].iter_mut().step_by(1 << size) {
                    *slot = entry;
                }
            }
        }
        if literals {
            // Add the second of two literals that fit. What follows the first
            // is at a lower index, so going down finds it still single.
            for bits in (1..1 << FAST).rev() {
                let entry = self.fast[bits];
                if entry >> 8 & 1 == 1 {
                    let next = self.fast[bits >> (entry & 15)];
                    if next >> 8 & 1 == 1 && (entry & 15) + (next & 15) <= FAST as u32 {
                        self.fast[bits] = entry + (next & 0xffff) + (next >> 16 << 24);
                    }
                }
            }
        }
        Ok(())
    }

    #[inline(always)]
    fn read(&self, bits: u64) -> Result<u32, Error> {
        match self.fast[bits as usize & ((1 << FAST) - 1)] {
            0 => self.walk(bits),
            entry => Ok(entry),
        }
    }

    /// The entry of a longer code, without a count of literals.
    #[cold]
    fn walk(&self, mut bits: u64) -> Result<u32, Error> {
        // None of the shorter codes match.
        let mut code = ((bits as u32).reverse_bits() >> (32 - FAST)) as i32 * 2;
        let (mut first, mut index) = self.long;
        bits >>= FAST;
        for size in FAST + 1..16 {
            code |= (bits & 1) as i32;
            bits >>= 1;
            let count = i32::from(self.counts[size]);
            if code - first < count {
                let symbol = self.symbols[(index + code - first) as usize];
                return Ok(u32::from(symbol) << 16 | size as u32);
            }
            index += count;
            first = (first + count) << 1;
            code <<= 1;
        }
        Err(Error::Damaged)
    }
}

/// The input as a run of bits, over the parts it is split into.
#[derive(Clone, Copy)]
struct Bits<'a, 'b> {
    parts: &'b [&'a [u8]],
    input: &'a [u8],
    bits: u64,
    held: u32,
    /// Zero bits that were made up behind the end.
    missing: u32,
}

impl Bits<'_, '_> {
    /// Hold at least 56 bits: a length, a distance and their extra bits.
    #[inline(always)]
    fn fill(&mut self) {
        if let Some(next) = self.input.first_chunk() {
            self.bits |= u64::from_le_bytes(*next) << self.held;
            self.input = &self.input[((63 - self.held) >> 3) as usize..];
            self.held |= 56;
        } else {
            // By value, so that the fields can stay in registers.
            *self = self.fill_slowly();
        }
    }

    #[cold]
    fn fill_slowly(mut self) -> Self {
        while self.held < 56 {
            // The last fill can have left bits above `held`. They are the same.
            self.bits &= (1 << self.held) - 1;
            if let Some((&byte, rest)) = self.input.split_first() {
                self.bits |= u64::from(byte) << self.held;
                self.input = rest;
            } else if let Some((part, rest)) = self.parts.split_first() {
                (self.input, self.parts) = (part, rest);
                continue;
            } else {
                self.missing += 8;
            }
            self.held += 8;
        }
        self
    }

    #[inline(always)]
    fn skip(&mut self, count: u32) {
        self.bits >>= count;
        self.held -= count;
    }

    /// Up to 16 bits that `fill` made sure of.
    #[inline(always)]
    fn take(&mut self, count: u32) -> usize {
        let value = self.bits as usize & ((1 << count) - 1);
        self.skip(count);
        value
    }

    fn need(&mut self, count: u32) -> usize {
        self.fill();
        self.take(count)
    }
}

const LENGTHS: [(u16, u8); 32] = {
    let mut table = [(0, 0); 32];
    let (mut i, mut length) = (0, 3);
    while i < 29 {
        let extra = if i < 8 || i == 28 { 0 } else { i / 4 - 1 };
        table[i] = (if i == 28 { 258 } else { length }, extra as u8);
        length += 1 << extra;
        i += 1;
    }
    table
};
const DISTANCES: [(u16, u8); 32] = {
    let mut table = [(0, 0); 32];
    let (mut i, mut distance) = (0, 1_u32);
    while i < 30 {
        let extra = if i < 4 { 0 } else { i / 2 - 1 };
        table[i] = (distance as u16, extra as u8);
        distance += 1 << extra;
        i += 1;
    }
    table
};

/// Tables and window, reused between files.
#[derive(Debug, Clone)]
pub struct Inflater {
    literals: Code,
    distances: Code,
    window: Vec<u8>,
}

impl Default for Inflater {
    fn default() -> Self {
        Self {
            literals: Code::new(),
            distances: Code::new(),
            window: Vec::new(),
        }
    }
}

/// Gets new bytes and returns how many it used.
type Take<'a> = dyn FnMut(&[u8]) -> Result<usize, Error> + 'a;

/// The window, and how much of it `take` has seen.
struct Output<'a> {
    bytes: &'a mut [u8],
    limit: usize,
    at: usize,
    taken: usize,
    left: usize,
    take: &'a mut Take<'a>,
}

impl Output<'_> {
    /// Hand over the new bytes and make room. Whether that was all of them.
    fn flush(&mut self) -> Result<bool, Error> {
        let end = self.at.min(self.taken + self.left);
        let taken = (self.take)(&self.bytes[self.taken..end])?;
        self.taken += taken;
        self.left -= taken;
        let from = self.taken.min(self.at.saturating_sub(WINDOW));
        self.bytes.copy_within(from..self.at, 0);
        self.at -= from;
        self.taken -= from;
        Ok(self.left == 0)
    }
}

impl Inflater {
    /// Inflate the first `size` bytes of the zlib stream in `parts`. `take`
    /// gets them in order and returns how many it used, at least each whole
    /// `unit`. It sees the rest again.
    pub fn inflate<'a>(
        &'a mut self,
        parts: &[&[u8]],
        size: usize,
        unit: usize,
        take: &'a mut Take<'a>,
    ) -> Result<(), Error> {
        let Self {
            literals,
            distances,
            window,
        } = self;
        let limit = size.min(WINDOW * 3 + unit);
        if window.len() < limit + SLACK {
            window.clear();
            window
                .try_reserve_exact(limit + SLACK)
                .map_err(|_| Error::TooLarge)?;
            window.resize(limit + SLACK, 0);
        }
        let mut out = Output {
            bytes: &mut window[..limit + SLACK],
            limit,
            at: 0,
            taken: 0,
            left: size,
            take,
        };
        let mut input = Bits {
            parts,
            input: &[],
            bits: 0,
            held: 0,
            missing: 0,
        };
        let header = input.need(16);
        if header & 15 != 8 || header & 0x2000 != 0 {
            return Err(Error::Damaged);
        }
        loop {
            let last = input.need(1) == 1;
            match input.take(2) {
                0 => {
                    input.skip(input.held % 8);
                    let count = input.need(16);
                    if count ^ input.take(16) != 0xffff {
                        return Err(Error::Damaged);
                    }
                    if stored(&mut input, &mut out, count)? {
                        return Ok(());
                    }
                }
                1 => {
                    let mut lengths = [8; 288];
                    lengths[144..256].fill(9);
                    lengths[256..280].fill(7);
                    literals.build(&lengths, true)?;
                    distances.build(&[5; 30], false)?;
                    if compressed(&mut input, &mut out, literals, distances)? {
                        return Ok(());
                    }
                }
                2 => {
                    read_codes(&mut input, literals, distances)?;
                    if compressed(&mut input, &mut out, literals, distances)? {
                        return Ok(());
                    }
                }
                _ => return Err(Error::Damaged),
            }
            if last || input.missing > input.held {
                return if out.flush()? {
                    Ok(())
                } else {
                    Err(Error::Incomplete)
                };
            }
        }
    }
}

fn read_codes(input: &mut Bits, literals: &mut Code, distances: &mut Code) -> Result<(), Error> {
    const ORDER: [u8; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];
    let count = input.need(5) + 257;
    let total = count + input.take(5) + 1;
    let orders = input.take(4) + 4;
    let mut lengths = [0; 19];
    for &symbol in &ORDER[..orders] {
        lengths[usize::from(symbol)] = input.need(3) as u8;
    }
    literals.build(&lengths, false)?;
    let mut lengths = [0_u8; 320];
    let mut i = 0;
    while i < total {
        input.fill();
        let entry = literals.read(input.bits)?;
        input.skip(entry & 255);
        let (value, repeat) = match entry >> 16 {
            16 if i > 0 => (lengths[i - 1], 3 + input.take(2)),
            16 => return Err(Error::Damaged),
            17 => (0, 3 + input.take(3)),
            18 => (0, 11 + input.take(7)),
            length => (length as u8, 1),
        };
        let end = i + repeat;
        if end > total {
            return Err(Error::Damaged);
        }
        lengths[i..end].fill(value);
        i = end;
    }
    literals.build(&lengths[..count.min(288)], true)?;
    distances.build(&lengths[count..total], false)
}

fn stored(input: &mut Bits, out: &mut Output<'_>, mut count: usize) -> Result<bool, Error> {
    // Bytes that are already in the bit buffer, then whole slices.
    while count > 0 && input.held >= 8 {
        out.bytes[out.at] = input.take(8) as u8;
        out.at += 1;
        count -= 1;
        if out.at >= out.limit && out.flush()? {
            return Ok(true);
        }
    }
    if count > 0 {
        // A fill can leave the start of the next byte above the held bits.
        input.bits = 0;
    }
    while count > 0 {
        if input.input.is_empty() {
            let (part, rest) = input.parts.split_first().ok_or(Error::Incomplete)?;
            (input.input, input.parts) = (part, rest);
            continue;
        }
        let part = count.min(out.limit - out.at).min(input.input.len());
        let (now, rest) = input.input.split_at(part);
        out.bytes[out.at..out.at + part].copy_from_slice(now);
        input.input = rest;
        out.at += part;
        count -= part;
        if out.at >= out.limit && out.flush()? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn compressed(
    shared: &mut Bits,
    out: &mut Output<'_>,
    literals: &Code,
    distances: &Code,
) -> Result<bool, Error> {
    // Copies of what changes with every symbol, to keep it in registers.
    let mut input = *shared;
    let mut at = out.at;
    loop {
        if at >= out.limit {
            if input.missing > input.held {
                return Err(Error::Incomplete);
            }
            out.at = at;
            if out.flush()? {
                return Ok(true);
            }
            at = out.at;
        }
        input.fill();
        let mut entry = literals.read(input.bits)?;
        // 56 bits hold three codes of up to 15 bits. `SLACK` has the room.
        let mut round = 0;
        while entry < 256 << 16 || entry >> 8 & 3 != 0 {
            // One or two literals. Writing two costs the same.
            input.skip(entry & 255);
            out.bytes[at..at + 2].copy_from_slice(&entry.to_le_bytes()[2..]);
            at += (entry >> 8 & 3).max(1) as usize;
            round += 1;
            if round == 3 {
                break;
            }
            entry = literals.read(input.bits)?;
        }
        if round == 3 {
            continue;
        }
        if round > 0 {
            input.fill();
        }
        input.skip(entry & 255);
        let symbol = (entry >> 16) as usize;
        if symbol == 256 {
            (*shared, out.at) = (input, at);
            return Ok(false);
        }
        if input.missing > input.held {
            return Err(Error::Incomplete);
        }
        let (base, extra) = LENGTHS[(symbol - 257) & 31];
        let length = usize::from(base) + input.take(u32::from(extra));
        let entry = distances.read(input.bits)?;
        input.skip(entry & 255);
        let (base, extra) = DISTANCES[(entry >> 16) as usize & 31];
        let distance = usize::from(base) + input.take(u32::from(extra));
        if base == 0 || length == 0 || distance > at {
            return Err(Error::Damaged);
        }
        copy(out.bytes, at, distance, length);
        at += length;
    }
}

/// Repeat what is `distance` before `at`. Can write up to 15 bytes too many.
#[inline(always)]
fn copy(bytes: &mut [u8], at: usize, distance: usize, length: usize) {
    if distance == 1 {
        let value = bytes[at - 1];
        bytes[at..at + length].fill(value);
    } else if distance >= 16 && length <= 64 {
        for start in (at..at + length).step_by(16) {
            let from = start - distance;
            let chunk: [u8; 16] = *bytes[from..].first_chunk().unwrap_or(&[0; 16]);
            bytes[start..start + 16].copy_from_slice(&chunk);
        }
    } else {
        // Double what is there until it is long enough.
        let (mut span, mut done) = (distance, 0);
        while done < length {
            let part = span.min(length - done);
            bytes.copy_within(at - distance..at - distance + part, at + done);
            done += part;
            span *= 2;
        }
    }
}
