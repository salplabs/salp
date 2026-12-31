//! `salp data`: work on a checkout of Salp's data without building Salp.

mod dev;
mod test;

use std::path::{Path, PathBuf};

use miette::{IntoDiagnostic, Result, WrapErr};

use crate::cli::DataAction;

pub async fn run(action: DataAction) -> Result<()> {
    match action {
        DataAction::Dev { dir } => dev::run(&folder(&dir)?).await,
        DataAction::Test { dir, update } => test::run(&folder(&dir)?, update).await,
        DataAction::Build { dir, out } => build(&dir, &out),
    }
}

/// The data checkout at `dir`, as an absolute path.
fn folder(dir: &Path) -> Result<PathBuf> {
    let folder = std::path::absolute(dir).into_diagnostic()?;
    let target = salp_bedrock_data::TARGET;
    if !folder.join(target).join("schema").is_dir() {
        miette::bail!(
            help = "Clone https://github.com/salplabs/data and name its folder.",
            "{} doesn't hold Salp's data: it has no {target}/schema",
            folder.display()
        );
    }
    Ok(folder)
}

fn build(dir: &Path, out: &Path) -> Result<()> {
    let compiled = match salp_bedrock_bundle::compile(
        dir,
        env!("CARGO_PKG_VERSION"),
        salp_bedrock_bundle::unpacked,
    ) {
        Ok(compiled) => compiled,
        Err(error) => {
            // One problem per line, as tools and terminals read them.
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).into_diagnostic()?;
    }
    salp_bedrock_data::checkout::write_atomically(out, &compiled.bytes)
        .into_diagnostic()
        .wrap_err_with(|| format!("could not write {}", out.display()))
}

/// Compiles the data in `dir` into `out`, or tells what is wrong with it. In
/// a process of its own, because a process compiles once.
async fn compile(dir: &Path, out: &Path) -> Result<std::result::Result<(), String>> {
    let output = tokio::process::Command::new(std::env::current_exe().into_diagnostic()?)
        .args(["data", "build"])
        .arg(dir)
        .arg("--out")
        .arg(out)
        .kill_on_drop(true)
        .output()
        .await
        .into_diagnostic()?;
    Ok(match output.status.success() {
        true => Ok(()),
        false => Err(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
    })
}
