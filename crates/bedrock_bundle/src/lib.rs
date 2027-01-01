//! The Bedrock bundle compiler: reads the checkout, runs every pass and writes
//! the one bundle every host loads.
//!
//! A pass compiles artifacts from the checkout's sources and checks that the
//! bundle it ended up in decodes. Artifacts are opaque bytes under
//! `compiled/`; their encoders and decoders live in the crate that reads
//! them. Passes read the process's Bedrock data, so one process compiles one
//! bundle. Only `salp data` depends on this crate, no host that loads a bundle.
//!
//! # Why compile-only functions are `#[inline]`
//!
//! The shipped CLI has the compiler in it, for `salp data`. The crates a pass
//! lives in are built for speed, as typing and checking run them, and the
//! passes would grow the CLI by 1 MB that way. This crate is built for size
//! instead (`[profile.release.package.salp_bedrock_bundle]`).
//!
//! rustc compiles an `#[inline]` function in the crate that calls it, with
//! that crate's settings, and not in its own. So `#[inline]` on everything
//! only a pass runs moves that code here, where it takes half the space.
//! Nothing is meant to be inlined into its caller.
//!
//! A new function behind the `compile` feature gets `#[inline]` too. Generic
//! functions don't need it. One that was forgotten still works, but counts
//! toward its own crate in `.github/scripts/cli-size.mjs`.

mod checks;
#[cfg(feature = "package")]
mod package;

#[cfg(feature = "package")]
pub use package::{bundle_name, check, package, PackageOptions};

use salp_bedrock_data::{
    checkout::{snapshot, Stamp},
    initialize_bedrock_data, BedrockData,
};
use std::{collections::BTreeMap, io, path::Path};

/// What a pass compiled from the process's Bedrock data, by bundle path:
/// artifacts under `compiled/`, or rewritten sources such as expanded
/// schemas.
type Compile = fn() -> Result<Vec<(String, Vec<u8>)>, String>;

/// One compiler pass, owned by the crate whose artifacts it writes.
pub struct Pass {
    pub owner: &'static str,
    pub compile: Compile,
    /// Source prefixes this owner's artifacts replace: hosts read the
    /// artifacts, so the bundle leaves these sources out.
    pub replaces: &'static [&'static str],
    /// The bundle section of an artifact this pass wrote, by its path and
    /// size; `None` keeps it in the core section, which hosts read on load.
    pub section: fn(&str, usize) -> Option<String>,
    /// Decode every artifact of the written bundle this owner reads.
    pub check: fn(&BedrockData) -> Result<(), String>,
}

/// Every pass, in the order they run. A pass seeds what it compiled into
/// its owner's process-wide slots, so later passes read it: the catalog's
/// schema inventory comes before the PackSpider walks that prune by it.
pub const PASSES: &[Pass] = &[
    Pass {
        owner: "salp_bedrock_catalog",
        compile: salp_bedrock_catalog::compiled::compile,
        replaces: salp_bedrock_catalog::compiled::REPLACED_SOURCES,
        section: salp_bedrock_catalog::compiled::section,
        check: salp_bedrock_catalog::compiled::check,
    },
    Pass {
        owner: "salp_bedrock",
        compile: salp_bedrock::compiled::compile,
        replaces: &[],
        section: |_, _| None,
        check: salp_bedrock::compiled::check,
    },
    Pass {
        owner: "salp_mcfunction",
        compile: salp_mcfunction::compiled::compile,
        replaces: salp_mcfunction::compiled::REPLACED_SOURCES,
        section: salp_mcfunction::compiled::section,
        check: salp_mcfunction::compiled::check,
    },
];

/// A compiled bundle and the stamp of the checkout it came from.
pub struct Compiled {
    pub bytes: Vec<u8>,
    pub stamp: Stamp,
}

/// The section of a source no pass rewrote: what only some hosts read gets a
/// section of its own, so the others never decompress it.
fn source_section(path: &str) -> Option<String> {
    // The voxel models answer the language service's vanilla block model
    // request; the compiled command table joins `language/`.
    ["studio", "language"]
        .into_iter()
        .find(|folder| salp_bedrock_data::in_folder(path, &format!("{folder}/")))
        .map(str::to_owned)
}

/// How a compile stores each section and the index: as a zstd frame.
pub type Frame = fn(&[u8]) -> Vec<u8>;

/// The largest block of a zstd frame, and the window that such blocks need.
const RAW_BLOCK: usize = 128 * 1024;

/// A zstd frame of raw blocks. Packing takes most of a compile, which the
/// bundle of `salp data dev` can do without. See RFC 8878 §3.1.1.
pub fn unpacked(payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + payload.len() / RAW_BLOCK * 3 + 16);
    frame.extend(0xfd2f_b528_u32.to_le_bytes());
    // A content size of 8 bytes; a window of 2^(10 + 7) bytes.
    frame.extend([0b1100_0000, 7 << 3]);
    frame.extend((payload.len() as u64).to_le_bytes());
    let mut rest = payload;
    loop {
        let (block, after) = rest.split_at(rest.len().min(RAW_BLOCK));
        // Bit 0 marks the last block; type 0 in the next two is a raw one.
        let header = (block.len() as u32) << 3 | u32::from(after.is_empty());
        frame.extend(&header.to_le_bytes()[..3]);
        frame.extend(block);
        rest = after;
        if rest.is_empty() {
            return frame;
        }
    }
}

fn invalid(message: impl std::fmt::Display) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

/// Compile the checkout at `source` into the bundle for Salp `version`, stored
/// with `frame`.
///
/// Installs the sources as the process's Bedrock data for the passes, so a
/// process compiles once.
pub fn compile(source: &Path, version: &str, frame: Frame) -> io::Result<Compiled> {
    let (mut files, stamp) = snapshot(source)?;
    let authored = checks::Authored::parse(&files).map_err(invalid)?;
    authored.check().map_err(invalid)?;
    for (path, bytes) in &mut files {
        *bytes = authored.minified(path).map_err(invalid)?;
    }
    let sources = BedrockData::from_sources(files.clone())
        .map_err(|error| invalid(authored.locate(&error.to_string())))?;
    initialize_bedrock_data(sources).map_err(|error| {
        invalid(format!(
            "{error}; the bundle compiler compiles once per process"
        ))
    })?;
    let mut owners = BTreeMap::new();
    for pass in PASSES {
        let outputs = (pass.compile)().map_err(|error| invalid(authored.locate(&error)))?;
        for (path, bytes) in outputs {
            if let Some(owner) = owners.insert(path.clone(), pass.owner) {
                return Err(invalid(format!(
                    "{path} is written by both {owner} and {}",
                    pass.owner
                )));
            }
            // Outside `compiled/`, a pass only rewrites an existing source.
            if !path.starts_with("compiled/") && !files.contains_key(&path) {
                return Err(invalid(format!(
                    "{} writes {path}, which is neither compiled nor a source",
                    pass.owner
                )));
            }
            files.insert(path, bytes);
        }
    }
    // Every pass has read the sources by now.
    files.retain(|path, _| {
        !PASSES
            .iter()
            .any(|pass| pass.replaces.iter().any(|prefix| path.starts_with(prefix)))
    });
    let sizes: BTreeMap<String, usize> = files
        .iter()
        .map(|(path, bytes)| (path.clone(), bytes.len()))
        .collect();
    let section = |path: &str| match owners.get(path) {
        Some(owner) => {
            let pass = PASSES.iter().find(|pass| pass.owner == *owner)?;
            (pass.section)(path, sizes[path])
        }
        None => source_section(path),
    };
    let bytes = BedrockData::from_sources(files)
        .map_err(invalid)?
        .encode_with(version, section, frame);
    // Read the bundle back as hosts will, through every owner's decoders.
    let written =
        BedrockData::from_versioned_bundle(bytes.clone().into(), version).map_err(invalid)?;
    written.read_block_models().map_err(invalid)?;
    for pass in PASSES {
        (pass.check)(&written).map_err(|error| invalid(format!("{}: {error}", pass.owner)))?;
    }
    Ok(Compiled { bytes, stamp })
}

#[cfg(all(test, feature = "package"))]
mod tests {
    use super::*;
    use crate::package::packed;
    use salp_bedrock_data::checkout::{read_sources, source_directory};

    fn sources() -> BedrockData {
        BedrockData::from_sources(read_sources(&source_directory().unwrap()).unwrap()).unwrap()
    }

    fn zstd(frame: &[u8], window_log: u32) -> Vec<u8> {
        let mut compressor = zstd::bulk::Compressor::new(3).unwrap();
        compressor
            .set_parameter(zstd::zstd_safe::CParameter::WindowLog(window_log))
            .unwrap();
        compressor.compress(frame).unwrap()
    }

    #[test]
    fn hosts_read_what_the_compiler_writes() {
        for frame in [packed, unpacked] {
            let bundle = sources().encode_with(env!("CARGO_PKG_VERSION"), |_| None, frame);
            BedrockData::from_bundle(bundle.into()).unwrap();
        }
    }

    #[test]
    fn any_zstd_decoder_reads_an_unpacked_frame() {
        for length in [0, 1, RAW_BLOCK, RAW_BLOCK + 1, 3 * RAW_BLOCK] {
            let payload: Vec<u8> = (0..length).map(|index| (index % 251) as u8).collect();
            let decoded = zstd::decode_all(unpacked(&payload).as_slice()).unwrap();
            assert!(decoded == payload, "{length} bytes");
        }
    }

    #[test]
    fn hosts_reject_frames_beyond_the_window_bound() {
        let advertised = std::cell::Cell::new(false);
        let bundle = sources().encode_with(
            env!("CARGO_PKG_VERSION"),
            |_| None,
            |frame| {
                // zstd writes a single-segment frame, without a window
                // descriptor, when the frame fits its window. A 1 MiB window
                // keeps the payload's frame (about 4 MB) multi-segment.
                let mut encoded = zstd(frame, 20);
                if encoded[4] & 0x20 == 0 {
                    // A frame advertising a 16 MiB window. The host must reject
                    // the header before asking zstd to allocate the advertised
                    // window.
                    encoded[5] = (24 - 10) << 3;
                    advertised.set(true);
                }
                encoded
            },
        );
        assert!(advertised.get(), "a fixture frame has a window descriptor");
        let err = BedrockData::from_bundle(bundle.into())
            .unwrap_err()
            .to_string();
        assert!(err.contains("window"), "{err}");
    }

    #[test]
    fn hosts_reject_frames_declaring_another_size() {
        let bundle = sources().encode_with(
            env!("CARGO_PKG_VERSION"),
            |_| None,
            |frame| zstd(&[frame, b"!"].concat(), 22),
        );
        let err = BedrockData::from_bundle(bundle.into())
            .unwrap_err()
            .to_string();
        assert!(err.contains("frame size"), "{err}");
    }
}
