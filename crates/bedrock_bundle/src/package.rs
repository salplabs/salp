//! Write a compiled bundle, its stamp and attribution where hosts load it.

use crate::{compile, Compiled};
use salp_bedrock_data::checkout::{write_atomically, Stamp};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// The data is MIT, and so are the parts of it from bridge-core. Texts from
/// Microsoft's documentation are CC BY 4.0, which `LICENSE-DOCS` explains.
const ATTRIBUTION: &[&str] = &[
    "LICENSE",
    "LICENSE.bridge-core",
    "LICENSE-DOCS",
    "README.md",
];

/// The frame of a bundle people download: level 19 in a 4 MB window. An 8 MB
/// window saves 2 KB of a 413 KB bundle and doubles the decoder's buffer. The
/// body checksum covers the frame, so it carries none of its own.
pub(crate) fn packed(payload: &[u8]) -> Vec<u8> {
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

/// The release bundle file name for `version`.
pub fn bundle_name(version: &str) -> String {
    format!("salp-bedrock-{version}.bin")
}

/// How [`package`] writes a bundle.
#[derive(Debug, Clone, Copy, Default)]
pub struct PackageOptions {
    /// Also write the URL module the browser IDE imports, and remove bundles
    /// for other versions.
    pub web: bool,
    /// Record the input inventory so checkout builds can tell a stale bundle.
    /// Release packaging leaves it out.
    pub stamp: bool,
}

/// Compile the checkout at `source` and write its bundle and attribution
/// into `out_dir`.
pub fn package(
    out_dir: &Path,
    source: &Path,
    version: &str,
    options: PackageOptions,
) -> io::Result<PathBuf> {
    write(
        out_dir,
        source,
        version,
        &compile(source, version, packed)?,
        options,
    )
}

/// Fail unless the bundle in `out_dir` is what compiling `source` now writes:
/// catches a compiler change the sources' stamp cannot see.
pub fn check(out_dir: &Path, source: &Path, version: &str) -> io::Result<PathBuf> {
    let output = out_dir.join(bundle_name(version));
    let current = compile(source, version, packed)?;
    if fs::read(&output).ok() != Some(current.bytes) {
        return Err(io::Error::other(format!(
            "{} is not what the current compiler writes; run `cargo bedrock-data`",
            output.display()
        )));
    }
    Ok(output)
}

fn write(
    out_dir: &Path,
    source: &Path,
    version: &str,
    compiled: &Compiled,
    options: PackageOptions,
) -> io::Result<PathBuf> {
    fs::create_dir_all(out_dir)?;
    let name = bundle_name(version);
    let output = out_dir.join(&name);
    write_atomically(&output, &compiled.bytes)?;
    if options.stamp {
        compiled.stamp.write(&output, &compiled.bytes)?;
    } else {
        match fs::remove_file(Stamp::path(&output)) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err),
            _ => {}
        }
    }
    for file in ATTRIBUTION {
        // Not a copy, which would be read-only like the download it comes from.
        let text = fs::read(source.join(file))?;
        write_atomically(&out_dir.join(format!("bedrock-{file}")), &text)?;
    }
    if options.web {
        write_atomically(
            &out_dir.join("bedrock-data.js"),
            format!("export default new URL(\"./{name}\", import.meta.url).href;\n").as_bytes(),
        )?;
        write_atomically(
            &out_dir.join("bedrock-data.d.ts"),
            b"declare const url: string; export default url;\n",
        )?;
        for entry in fs::read_dir(out_dir)? {
            let file = entry?.file_name().to_string_lossy().into_owned();
            let stale = file.starts_with("salp-bedrock-")
                && (file.ends_with(".bin") || file.ends_with(".bin.stamp"))
                && !file.starts_with(&name);
            if stale {
                fs::remove_file(out_dir.join(file))?;
            }
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_bedrock_data::{
        checkout::{resource_paths, source_directory},
        BedrockData,
    };
    use std::sync::{Arc, OnceLock};

    const VERSION: &str = "0.0.0-test";

    /// The checkout compiled once: a process compiles one bundle.
    fn compiled() -> &'static Compiled {
        static COMPILED: OnceLock<Compiled> = OnceLock::new();
        COMPILED.get_or_init(|| compile(&source_directory().unwrap(), VERSION, packed).unwrap())
    }

    #[test]
    fn bundle_holds_every_source_and_the_compiled_artifacts() {
        let source = source_directory().unwrap();
        let paths = resource_paths(&source).unwrap();
        let mut unique = paths.clone();
        unique.dedup();
        assert_eq!(unique, paths, "paths are sorted and unique");
        assert!(paths.contains(&"bedrock/studio/voxel/blockModels.json".to_owned()));
        // The IDE imports the particle and feature studios at build time.
        assert!(paths
            .iter()
            .filter(|path| path.contains("/studio/"))
            .all(|path| path.starts_with("bedrock/studio/voxel/")));
        let data = BedrockData::from_versioned_bundle(Arc::from(compiled().bytes.clone()), VERSION)
            .unwrap();
        // Sources ship minified, except those a pass's artifacts replace,
        // which ship not at all.
        let mut replaced = 0;
        for path in &paths {
            let replaces = crate::PASSES
                .iter()
                .any(|pass| pass.replaces.iter().any(|prefix| path.starts_with(prefix)));
            if replaces {
                assert!(
                    data.bytes(path).is_err(),
                    "{path} ships beside its artifacts"
                );
                replaced += 1;
                continue;
            }
            let authored = String::from_utf8(fs::read(source.join(path)).unwrap()).unwrap();
            let bundled = data.bytes(path).unwrap();
            assert_eq!(
                std::str::from_utf8(&bundled).unwrap(),
                salp_json::minify_json(&authored),
                "{path}"
            );
        }
        assert!(replaced > 0, "the schema IR replaced the schema sources");
        for pass in crate::PASSES {
            (pass.check)(&data).unwrap();
        }
    }

    #[test]
    fn packaging_keeps_unchanged_bundles_and_writes_web_modules() {
        let directory = tempfile::tempdir().unwrap();
        let out = directory.path();
        let source = source_directory().unwrap();
        let options = PackageOptions {
            web: true,
            stamp: true,
        };
        let output = write(out, &source, VERSION, compiled(), options).unwrap();
        let before = fs::metadata(&output).unwrap().modified().unwrap();
        assert!(Stamp::path(&output).is_file());
        fs::write(out.join("salp-bedrock-0.0.0.bin"), "stale").unwrap();
        fs::write(out.join("salp-bedrock-0.0.0.bin.stamp"), "stale").unwrap();
        write(out, &source, VERSION, compiled(), options).unwrap();
        assert_eq!(fs::metadata(&output).unwrap().modified().unwrap(), before);
        assert!(!out.join("salp-bedrock-0.0.0.bin").exists());
        assert!(!out.join("salp-bedrock-0.0.0.bin.stamp").exists());
        for name in [
            "bedrock-LICENSE",
            "bedrock-LICENSE.bridge-core",
            "bedrock-LICENSE-DOCS",
        ] {
            assert!(out.join(name).is_file(), "{name}");
        }
        assert_eq!(
            fs::read_to_string(out.join("bedrock-data.js")).unwrap(),
            "export default new URL(\"./salp-bedrock-0.0.0-test.bin\", import.meta.url).href;\n"
        );
        assert_eq!(
            fs::read_to_string(out.join("bedrock-data.d.ts")).unwrap(),
            "declare const url: string; export default url;\n"
        );
        write(out, &source, VERSION, compiled(), PackageOptions::default()).unwrap();
        assert!(
            !Stamp::path(&output).exists(),
            "release packaging drops the stamp"
        );
    }
}
