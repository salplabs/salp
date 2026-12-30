//! Stores TypeScript's standard library as one zstd frame per file.
//!
//! A parse needs whole files, one at a time, so each has a frame that decodes
//! straight into the text the parser takes. What files repeat goes into the
//! prefix their frames refer to: every file starts with the same license, and
//! about 90% of `lib.webworker.d.ts` is also in `lib.dom.d.ts`.
use std::fmt::Write;
use std::{env, fs, path::PathBuf};

use tsrs_vfs::bundled::{embed, LIB_NAMES};
use zstd::zstd_safe::{compress_bound, CCtx, CParameter};

/// `(file, prefix)` where another file is the better prefix. Reading `file`
/// then also decodes `prefix`.
const PREFIXED: (&str, &str) = ("lib.webworker.d.ts", "lib.dom.d.ts");

fn text(name: &str) -> &'static str {
    embed::embedded_file(&format!("bundled:///libs/{name}")).expect("bundled library")
}

fn compress(text: &str, prefix: &str) -> Vec<u8> {
    let mut context = CCtx::create();
    for parameter in [
        CParameter::CompressionLevel(19),
        // Covers the largest prefix and the file after it.
        CParameter::WindowLog(22),
    ] {
        context
            .set_parameter(parameter)
            .expect("supported zstd parameter");
    }
    context
        .ref_prefix(prefix.as_bytes())
        .expect("a fresh context");
    let mut frame = Vec::with_capacity(compress_bound(text.len()));
    context
        .compress2(&mut frame, text.as_bytes())
        .expect("compressing in memory");
    frame
}

fn main() {
    let first = text(LIB_NAMES[0]);
    let license = &first[..first.find("*/").expect("a license comment") + 2];
    let mut frames = Vec::new();
    let mut index = format!("static LICENSE: &str = {license:?};\nstatic FILES: &[File] = &[\n");
    for name in LIB_NAMES {
        let text = text(name);
        let prefix = (*name == PREFIXED.0).then_some(PREFIXED.1);
        let start = frames.len();
        frames.extend(compress(text, prefix.map_or(license, self::text)));
        writeln!(
            index,
            "File {{ name: {name:?}, len: {}, frame: ({start}, {}), prefix: {prefix:?} }},",
            text.len(),
            frames.len()
        )
        .unwrap();
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR"));
    fs::write(out.join("library.zst"), frames).unwrap();
    fs::write(out.join("library.rs"), format!("{index}];\n")).unwrap();
    println!("cargo::rerun-if-changed=build.rs");
}
