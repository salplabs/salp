use camino::Utf8Path;
use miette::{IntoDiagnostic, Result};
use salp_fs::layout::{CACHE_DIR, OWNERSHIP_CACHE};
use salp_fs::ProjectFs;
use salp_syntax::Order as _;

use super::{project_root, ui};

pub async fn run(config: &str, cache: bool) -> Result<()> {
    let project = project_root(config)?;
    let fs = project.fs.as_ref();

    remove(fs, Utf8Path::new("target")).await?;

    if cache {
        let cache_dir = Utf8Path::new(CACHE_DIR);
        if !fs.exists(cache_dir).await.into_diagnostic()? {
            println!("{} {} (already clean)", ui::label("Skipped"), cache_dir);
            return Ok(());
        }
        let mut entries = fs.read_dir(cache_dir).await.into_diagnostic()?;
        entries.order_by(|a, b| a.name.cmp(&b.name));
        for entry in entries {
            if entry.name == OWNERSHIP_CACHE {
                println!(
                    "{} {} (records which packs Salp owns)",
                    ui::label("Kept"),
                    entry.path
                );
            } else if entry.is_dir {
                fs.remove_dir_all(&entry.path).await.into_diagnostic()?;
                println!("{} {}", ui::success("Removed"), ui::path(&entry.path));
            } else {
                fs.remove_file(&entry.path).await.into_diagnostic()?;
                println!("{} {}", ui::success("Removed"), ui::path(&entry.path));
            }
        }
    }

    Ok(())
}

async fn remove(fs: &dyn ProjectFs, dir: &Utf8Path) -> Result<()> {
    if fs.exists(dir).await.into_diagnostic()? {
        fs.remove_dir_all(dir).await.into_diagnostic()?;
        println!("{} {}", ui::success("Removed"), ui::path(dir));
    } else {
        println!("{} {} (already clean)", ui::label("Skipped"), dir);
    }
    Ok(())
}
