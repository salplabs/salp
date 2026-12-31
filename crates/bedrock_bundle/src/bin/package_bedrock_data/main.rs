//! `cargo bedrock-data`: get the data this checkout uses, compile it and write
//! the bundle. The data is the commit that `data.json` pins, or the folder that
//! `data.local.json` names.
//!
//! `--pin [REF]` first moves the pin to a branch, tag or full commit ID (`main`
//! without one). Without `--out-dir` it writes the bundle checkout builds load.
//! `--no-stamp` is for release packaging; `--source` compiles another folder and
//! leaves the checkout's data alone; `--check` fails unless the written bundle is
//! what the current compiler writes.

mod pin;

use std::{path::PathBuf, process::ExitCode};

use salp_bedrock_bundle::{check, package, PackageOptions};
use salp_bedrock_data::checkout::{default_bundle_directory, root};

const USAGE: &str =
    "Usage: cargo bedrock-data [--pin [REF]] [--out-dir DIR] [--web] [--no-stamp] [--source DIR] [--check]";

fn main() -> ExitCode {
    let mut out_dir = default_bundle_directory();
    let mut source = None;
    let mut pin = None;
    let mut options = PackageOptions {
        web: false,
        stamp: true,
    };
    let mut verify = false;
    let mut args = std::env::args().skip(1).peekable();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--web" => options.web = true,
            "--no-stamp" => options.stamp = false,
            "--check" => verify = true,
            "--pin" => {
                let name = args.next_if(|name| !name.is_empty() && !name.starts_with('-'));
                pin = Some(name.unwrap_or_else(|| "main".into()));
            }
            "--out-dir" | "--source" => {
                let Some(path) = args
                    .next()
                    .filter(|path| !path.is_empty() && !path.starts_with('-'))
                else {
                    eprintln!("{arg} requires a directory\n{USAGE}");
                    return ExitCode::FAILURE;
                };
                if arg == "--out-dir" {
                    out_dir = PathBuf::from(path);
                } else {
                    source = Some(PathBuf::from(path));
                }
            }
            "--help" | "-h" => {
                println!("{USAGE}");
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("unknown argument {other}\n{USAGE}");
                return ExitCode::FAILURE;
            }
        }
    }
    let version = env!("CARGO_PKG_VERSION");
    let run = || {
        if let Some(name) = &pin {
            pin::move_pin(root(), name)?;
        }
        let source = match source {
            Some(source) => source,
            None => pin::set_up(root())?,
        };
        if verify {
            check(&out_dir, &source, version)
        } else {
            package(&out_dir, &source, version, options)
        }
    };
    match run() {
        Ok(output) => {
            eprintln!("{}", output.display());
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
