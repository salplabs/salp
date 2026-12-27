//! Mojang's LevelDB fork replaces snappy with three compressors keyed by a
//! one-byte id (0 none / 2 zlib / 4 raw deflate). Every database this crate
//! opens — native or in-memory snapshot — must present the same list.

use flate2::{Decompress, FlushDecompress, Status};
use rusty_leveldb::{Compressor, CompressorList, StatusCode};

pub(crate) const ZLIB_COMPRESSOR_ID: u8 = 2;
pub(crate) const RAW_DEFLATE_COMPRESSOR_ID: u8 = 4;

struct NoneCompressor;

impl Compressor for NoneCompressor {
    fn encode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        Ok(block)
    }
    fn decode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        Ok(block)
    }
}

struct ZlibCompressor;

impl Compressor for ZlibCompressor {
    fn encode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        use std::io::Write;
        let mut encoder =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&block).map_err(compression_status)?;
        encoder.finish().map_err(compression_status)
    }
    fn decode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        inflate(&block, true)
    }
}

struct RawDeflateCompressor;

impl Compressor for RawDeflateCompressor {
    fn encode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        use std::io::Write;
        let mut encoder =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&block).map_err(compression_status)?;
        encoder.finish().map_err(compression_status)
    }
    fn decode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        inflate(&block, false)
    }
}

/// Inflate a whole block (zlib-wrapped or raw deflate) into spare capacity,
/// with no zero-filled read buffer in between.
fn inflate(block: &[u8], zlib_header: bool) -> rusty_leveldb::Result<Vec<u8>> {
    let mut inflater = Decompress::new(zlib_header);
    // LevelDB blocks are a few KiB; refuse blocks that inflate absurdly far.
    const MAX_INFLATED: usize = 64 << 20;
    // Room for a typical block, so the output rarely regrows.
    let mut out = Vec::with_capacity(block.len().saturating_mul(4).clamp(4096, MAX_INFLATED));
    loop {
        let consumed = inflater.total_in() as usize;
        let produced = inflater.total_out();
        let status = inflater
            .decompress_vec(&block[consumed..], &mut out, FlushDecompress::Finish)
            .map_err(compression_status)?;
        // An allocation may have more room than was asked for.
        if out.len() > MAX_INFLATED {
            return Err(compression_status("block inflates past 64 MiB"));
        }
        if status == Status::StreamEnd {
            return Ok(out);
        }
        if out.len() == out.capacity() {
            // One byte more than allowed shows that a block has it.
            out.reserve_exact(out.len().min(MAX_INFLATED + 1 - out.len()));
        } else if inflater.total_out() == produced && inflater.total_in() as usize == consumed {
            return Err(compression_status("truncated compressed block"));
        }
    }
}

fn compression_status(error: impl std::fmt::Display) -> rusty_leveldb::Status {
    rusty_leveldb::Status {
        code: StatusCode::CompressionError,
        err: error.to_string(),
    }
}

/// Compressor list matching Bedrock world databases, each passed through `wrap`.
pub(crate) fn bedrock_compressor_list<C: Compressor + 'static>(
    wrap: impl Fn(Box<dyn Compressor>) -> C,
) -> CompressorList {
    let mut list = CompressorList::new();
    list.set_with_id(0, wrap(Box::new(NoneCompressor)));
    list.set_with_id(ZLIB_COMPRESSOR_ID, wrap(Box::new(ZlibCompressor)));
    list.set_with_id(
        RAW_DEFLATE_COMPRESSOR_ID,
        wrap(Box::new(RawDeflateCompressor)),
    );
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_round_trip_and_damaged_blocks_fail() {
        let compressors: [&dyn Compressor; 2] = [&ZlibCompressor, &RawDeflateCompressor];
        for compressor in compressors {
            // Empty, tiny, and blocks that inflate far past the first guess.
            for len in [0usize, 1, 100, 4096, 70_000, 1 << 20] {
                let block: Vec<u8> = (0..len).map(|i| (i % 7 * (i / 1000 % 3)) as u8).collect();
                let encoded = compressor.encode(block.clone()).unwrap();
                assert_eq!(compressor.decode(encoded.clone()).unwrap(), block, "{len}");
                if encoded.len() > 2 {
                    let truncated = encoded[..encoded.len() / 2].to_vec();
                    assert!(compressor.decode(truncated).is_err(), "truncated {len}");
                }
            }
            assert!(compressor.decode(vec![0xff; 64]).is_err());
        }
    }

    #[test]
    fn a_block_never_inflates_past_the_limit() {
        const LIMIT: usize = 64 << 20;
        let compressors: [&dyn Compressor; 2] = [&ZlibCompressor, &RawDeflateCompressor];
        for compressor in compressors {
            let allowed = compressor.encode(vec![0; LIMIT]).unwrap();
            assert_eq!(compressor.decode(allowed).unwrap().len(), LIMIT);
            let encoded = compressor.encode(vec![0; LIMIT + 1]).unwrap();
            // The size of the block, padded here, decides how much room there is
            // at first: past the limit, or below it and past it once it grows.
            for size in [encoded.len(), 12 << 20, 20 << 20] {
                let mut block = encoded.clone();
                block.resize(size, 0);
                let inflated = compressor.decode(block).map(|block| block.len());
                assert!(inflated.is_err(), "{size}: {inflated:?}");
            }
        }
    }
}
