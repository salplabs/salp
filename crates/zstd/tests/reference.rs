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
