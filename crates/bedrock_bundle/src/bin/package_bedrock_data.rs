//! `cargo bedrock-data [--out-dir DIR] [--web] [--no-stamp] [--source DIR] [--check]`:
//! compile and write the Bedrock bundle. Without `--out-dir` it writes the
//! bundle checkout builds load. `--no-stamp` is for release packaging;
//! `--check` fails unless the written bundle is what the current compiler writes.

use std::{path::PathBuf, process::ExitCode};

use salp_bedrock_bundle::{check, package, PackageOptions};
use salp_bedrock_data::checkout::{default_bundle_directory, source_directory};

const USAGE: &str =
    "Usage: cargo bedrock-data [--out-dir DIR] [--web] [--no-stamp] [--source DIR] [--check]";

fn main() -> ExitCode {
    let mut out_dir = default_bundle_directory();
    let mut source = source_directory();
    let mut options = PackageOptions {
        web: false,
        stamp: true,
    };
    let mut verify = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--web" => options.web = true,
            "--no-stamp" => options.stamp = false,
            "--check" => verify = true,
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
                    source = PathBuf::from(path);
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
    let result = if verify {
        check(&out_dir, &source, version)
    } else {
        package(&out_dir, &source, version, options)
    };
    match result {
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
