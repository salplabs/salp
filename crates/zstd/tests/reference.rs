//! The decoder against the reference encoder and decoder.
use salp_zstd::decode;
use zstd::zstd_safe::CParameter;

/// A small deterministic generator, so failures repeat.
struct Random(u64);
impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % limit as u64) as usize
    }
}

fn compress(payload: &[u8], level: i32, prefix: &[u8], parameters: &[CParameter]) -> Vec<u8> {
    let mut compressor = zstd::bulk::Compressor::with_dictionary(level, prefix).unwrap();
    for parameter in parameters {
        compressor.set_parameter(*parameter).unwrap();
    }
    compressor.compress(payload).unwrap()
}

/// Payloads that reach every block, literal and table kind.
fn payloads() -> Vec<Vec<u8>> {
    let mut random = Random(0x9e37_79b9_7f4a_7c15);
    let mut payloads = vec![
        Vec::new(),
        vec![7],
        vec![0; 300_000],
        b"abcabcabcabc".repeat(9),
    ];
    for size in [
        2, 15, 16, 17, 255, 256, 1000, 65_791, 131_072, 131_073, 400_000,
    ] {
        for symbols in [2, 5, 60, 256] {
            // Skewed noise: literals only.
            payloads.push(
                (0..size)
                    .map(|_| random.below(symbols).min(random.below(symbols)) as u8)
                    .collect(),
            );
            // Copies of earlier text at every distance, between short runs.
            let mut text: Vec<u8> = Vec::new();
            while text.len() < size {
                for _ in 0..random.below(20) {
                    text.push(random.below(symbols) as u8);
                }
                if !text.is_empty() {
                    let near = if random.below(3) == 0 { 40 } else { text.len() };
                    let distance = 1 + random.below(near.min(text.len()));
                    let longest = if random.below(40) == 0 { 9000 } else { 60 };
                    let length = random.below(longest);
                    for _ in 0..length {
                        text.push(text[text.len() - distance]);
                    }
                }
            }
            payloads.push(text);
        }
    }
    let source = include_bytes!("../src/lib.rs");
    payloads.push(source.repeat(20));
    payloads
}

#[test]
fn frames_of_every_level_decode_to_what_was_compressed() {
    for payload in payloads() {
        for level in [-5, 1, 3, 9, 19, 22] {
            for prefix in [&b""[..], &include_bytes!("../src/entropy.rs")[..]] {
                let frame = compress(&payload, level, prefix, &[]);
                let decoded = decode(&frame, payload.len(), prefix)
                    .unwrap_or_else(|error| panic!("{} at {level}: {error}", payload.len()));
                assert!(decoded == payload, "{} at {level}", payload.len());
            }
        }
        // A window smaller than the payload, and no declared size.
        for parameters in [
            &[CParameter::WindowLog(12)][..],
            &[CParameter::ContentSizeFlag(false)],
        ] {
            let frame = compress(&payload, 9, b"", parameters);
            assert!(decode(&frame, payload.len(), b"").as_ref() == Ok(&payload));
        }
    }
}

#[test]
fn a_prefix_is_read_across_its_end() {
    let prefix: Vec<u8> = (0..=255).collect();
    let payload = [&prefix[100..], &prefix[100..], &prefix[..]].concat();
    let frame = compress(&payload, 19, &prefix, &[]);
    assert!(frame.len() < 60, "{} bytes", frame.len());
    assert_eq!(decode(&frame, payload.len(), &prefix).unwrap(), payload);
    assert!(decode(&frame, payload.len(), &prefix[200..]).is_err());
}

#[test]
fn malformed_frames_fail_or_match_the_reference() {
    let mut random = Random(42);
    let text = include_bytes!("../src/lib.rs");
    let mut accepted = 0;
    let half = &text[..text.len() / 2];
    for (level, prefix) in [(1, &b""[..]), (19, b""), (1, half), (19, half)] {
        let frame = compress(text, level, prefix, &[]);
        for length in 0..frame.len() {
            assert!(
                decode(&frame[..length], text.len(), prefix).is_err(),
                "{length}"
            );
        }
        assert!(decode(&[&frame[..], b"!"].concat(), text.len(), prefix).is_err());
        assert!(decode(&frame, text.len() + 1, prefix).is_err());
        assert!(decode(&frame, text.len() - 1, prefix).is_err());
        for _ in 0..30_000 {
            let mut broken = frame.clone();
            for _ in 0..=random.below(3) {
                // Most of what can go wrong is at the front of a block.
                let limit = if random.below(2) == 0 {
                    200
                } else {
                    broken.len()
                };
                broken[random.below(limit)] = random.below(256) as u8;
            }
            if let Ok(decoded) = decode(&broken, text.len(), prefix) {
                accepted += 1;
                let reference = zstd::bulk::Decompressor::with_dictionary(prefix)
                    .and_then(|mut reference| reference.decompress(&broken, text.len()))
                    .unwrap();
                assert!(decoded == reference);
            }
        }
    }
    assert!(accepted > 0);
}

#[test]
fn dictionaries_checksums_and_other_formats_are_rejected() {
    let checked = compress(b"text", 3, b"", &[CParameter::ChecksumFlag(true)]);
    assert!(decode(&checked, 4, b"").is_err());
    let mut frame = compress(b"text", 3, b"", &[]);
    assert!(decode(&frame, 4, b"").is_ok());
    frame[4] |= 1;
    assert!(decode(&frame, 4, b"").is_err());
    assert!(decode(b"\x1f\x8b\x08\0\0\0\0\0", 4, b"").is_err());
    assert!(decode(b"", 0, b"").is_err());
}

/// A frame without a declared size whose `window` descriptor is followed by
/// one last block of `kind`.
fn frame(window: u8, kind: usize, size: usize, content: &[u8]) -> Vec<u8> {
    let head = (size << 3 | kind << 1 | 1) as u32;
    let mut frame = vec![0x28, 0xb5, 0x2f, 0xfd, 0, window];
    frame.extend(&head.to_le_bytes()[..3]);
    frame.extend(content);
    frame
}

/// A block of `size` Huffman coded literals without sequences.
fn huffman(four: bool, size: usize, content: &[u8]) -> Vec<u8> {
    let head = (content.len() << 14 | size << 4 | usize::from(four) << 2 | 2) as u32;
    let block = [&head.to_le_bytes()[..3], content, &[0]].concat();
    frame(0, 2, block.len(), &block)
}

/// Each pair differs only in what makes its second frame invalid.
#[test]
fn frames_at_the_limits_are_judged_like_the_reference_does() {
    const KB: usize = 1024;
    // The largest window that keeps blocks below 128 KB, and a larger one.
    let (small, large) = (0, 8 << 3);
    let raw = |size| frame(small, 0, size, &vec![7; size]);
    let repeated = |window, size| frame(window, 1, size, &[7]);
    // One repeated literal, which decodes to more than its block's size.
    let compressed = |window, size: usize| {
        let head = (size << 4 | 3 << 2 | 1) as u32;
        let block = [&head.to_le_bytes()[..3], &[7, 0]].concat();
        frame(window, 2, block.len(), &block)
    };
    // Two symbols of the given weight, and four literals.
    let weights = |weight: u8| huffman(false, 4, &[128, weight << 4, 0b1_0101]);
    // Four streams with the same number of literals each.
    let streams = |size, stream: u8| {
        let stored = [
            128,
            1 << 4,
            1,
            0,
            1,
            0,
            1,
            0,
            stream,
            stream,
            stream,
            stream,
        ];
        huffman(true, size, &stored)
    };
    for (what, length, valid, invalid_length, invalid) in [
        ("raw block", KB, raw(KB), KB + 1, raw(KB + 1)),
        (
            "repeated byte",
            KB,
            repeated(small, KB),
            KB + 1,
            repeated(small, KB + 1),
        ),
        (
            "repeated byte in a large window",
            128 * KB,
            repeated(large, 128 * KB),
            128 * KB + 1,
            repeated(large, 128 * KB + 1),
        ),
        (
            "compressed block",
            KB,
            compressed(small, KB),
            KB + 1,
            compressed(small, KB + 1),
        ),
        ("Huffman weights", 4, weights(1), 4, weights(2)),
        ("four streams", 8, streams(8, 0b101), 4, streams(4, 0b11)),
        ("window", 1, repeated(21 << 3, 1), 1, repeated(22 << 3, 1)),
    ] {
        let expected = zstd::bulk::decompress(&valid, length).expect(what);
        assert_eq!(decode(&valid, length, b"").expect(what), expected, "{what}");
        assert!(
            zstd::bulk::decompress(&invalid, invalid_length).is_err(),
            "{what}"
        );
        assert!(decode(&invalid, invalid_length, b"").is_err(), "{what}");
    }
}
