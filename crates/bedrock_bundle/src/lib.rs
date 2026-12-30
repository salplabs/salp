//! The Bedrock bundle compiler: reads the checkout, runs every pass and writes
//! the one bundle every host loads.
//!
//! A pass compiles artifacts from the checkout's sources and checks that the
//! bundle it ended up in decodes. Artifacts are opaque bytes under
//! `compiled/`; their encoders and decoders live in the crate that reads
//! them. Passes read the process's Bedrock data, so one process compiles one
//! bundle. Nothing at runtime depends on this crate.

mod package;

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

/// Every JSON source without comments or whitespace, so passes compile, and
/// hosts parse, the bytes the bundle ships. A source the parser rejects stays
/// as authored, so its consumer still reports it where it is read.
fn minify(files: &mut BTreeMap<String, Vec<u8>>) -> io::Result<()> {
    for (path, bytes) in files.iter_mut() {
        if !path.ends_with(".json") {
            continue;
        }
        let Ok(text) = std::str::from_utf8(bytes) else {
            continue;
        };
        let Ok(authored) = salp_json::JsonDocument::parse_strict(text, None) else {
            continue;
        };
        let minified = salp_json::minify_json(text);
        let compact = salp_json::JsonDocument::parse_strict(minified.as_str(), None)
            .map_err(|error| invalid(format!("{path}: minifying broke it: {error}")))?;
        if compact.root_value() != authored.root_value() {
            return Err(invalid(format!("{path}: minifying changed its value")));
        }
        *bytes = minified.into_bytes();
    }
    Ok(())
}

/// The section of a source no pass rewrote: what only some hosts read gets a
/// section of its own, so the others never decompress it.
fn source_section(path: &str) -> Option<String> {
    // The voxel models answer the language service's vanilla block model
    // request; the mcfunction command table joins `language/`.
    ["studio", "language"]
        .into_iter()
        .find(|prefix| path.starts_with(&format!("{prefix}/")))
        .map(str::to_owned)
}

/// A section's (or the index's) zstd frame: level 19 in a 4 MB window. An 8 MB window
/// saves 2 KB of a 413 KB bundle and doubles the decoder's buffer. The body
/// checksum covers the frame, so it carries none of its own.
fn compress(payload: &[u8]) -> Vec<u8> {
    let mut compressor = zstd::bulk::Compressor::new(19).expect("zstd level 19");
    for parameter in [
        zstd::zstd_safe::CParameter::WindowLog(22),
        zstd::zstd_safe::CParameter::ChecksumFlag(false),
        zstd::zstd_safe::CParameter::ContentSizeFlag(true),
    ] {
        compressor
            .set_parameter(parameter)
            .expect("supported zstd parameter");
    }
    compressor.compress(payload).expect("compressing in memory")
}

fn invalid(message: impl std::fmt::Display) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

/// Compile the checkout at `source` into the bundle for Salp `version`.
///
/// Installs the sources as the process's Bedrock data for the passes, so a
/// process compiles once.
pub fn compile(source: &Path, version: &str) -> io::Result<Compiled> {
    let (mut files, stamp) = snapshot(source)?;
    minify(&mut files)?;
    let sources = BedrockData::from_sources(files.clone()).map_err(invalid)?;
    initialize_bedrock_data(sources).map_err(|error| {
        invalid(format!(
            "{error}; the bundle compiler compiles once per process"
        ))
    })?;
    let mut owners = BTreeMap::new();
    for pass in PASSES {
        let outputs =
            (pass.compile)().map_err(|error| invalid(format!("{}: {error}", pass.owner)))?;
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
        .encode_with(version, section, compress);
    // Read the bundle back as hosts will, through every owner's decoders.
    let written =
        BedrockData::from_versioned_bundle(bytes.clone().into(), version).map_err(invalid)?;
    written.read_voxel_models().map_err(invalid)?;
    for pass in PASSES {
        (pass.check)(&written).map_err(|error| invalid(format!("{}: {error}", pass.owner)))?;
    }
    Ok(Compiled { bytes, stamp })
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_bedrock_data::checkout::{read_sources, source_directory};

    fn sources() -> BedrockData {
        BedrockData::from_sources(read_sources(&source_directory()).unwrap()).unwrap()
    }

    fn zstd(frame: &[u8], window_log: u32) -> Vec<u8> {
        let mut compressor = zstd::bulk::Compressor::new(3).unwrap();
        compressor
            .set_parameter(zstd::zstd_safe::CParameter::WindowLog(window_log))
            .unwrap();
        compressor.compress(frame).unwrap()
    }

    #[test]
    fn hosts_read_what_the_compiler_compresses() {
        let bundle = sources().encode_with(env!("CARGO_PKG_VERSION"), |_| None, compress);
        BedrockData::from_bundle(bundle.into()).unwrap();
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
