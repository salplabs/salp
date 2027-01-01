#![no_main]
//! The decoder of our bundles gives what the C library gives, and refuses
//! damaged frames without a panic.
//!
//! The first byte says what the rest is. Even: a frame as it is. Odd: a text to
//! compress and read back, at the level the byte names; at even levels its
//! first half is the prefix the frame refers to.

use libfuzzer_sys::fuzz_target;
use salp_zstd::{decode, Header};

/// The largest output one input may ask for.
const LONGEST: u64 = 1 << 20;
/// Starts a formal dictionary, which a prefix is not.
const DICTIONARY: [u8; 4] = [0x37, 0xa4, 0x30, 0xec];

fuzz_target!(|data: &[u8]| {
    let Some((&kind, rest)) = data.split_first() else {
        return;
    };
    if kind & 1 != 0 {
        let level = i32::from(kind >> 1) % 22 + 1;
        let half = if level % 2 == 0 { rest.len() / 2 } else { 0 };
        let (prefix, text) = rest.split_at(half);
        if prefix.starts_with(&DICTIONARY) {
            return;
        }
        let mut encoder = zstd::bulk::Compressor::with_dictionary(level, prefix).unwrap();
        let frame = encoder.compress(text).unwrap();
        assert_eq!(decode(&frame, text.len(), prefix).as_deref(), Ok(text));
        return;
    }
    let declared = Header::read(rest).ok().and_then(|header| header.size);
    let length = declared.unwrap_or(4096).min(LONGEST) as usize;
    for length in [length, length / 2, length + 1] {
        if let Ok(found) = decode(rest, length, &[]) {
            assert_eq!(found, zstd::bulk::decompress(rest, length).unwrap());
        }
    }
});
