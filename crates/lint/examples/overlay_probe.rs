//! Time an agent's edits on a real project:
//! `cargo run --profile fast-release -p salp_lint --example overlay_probe -- <project> <file>`
//! Only the discovery cache below `salp/.local` is written.

use std::sync::Arc;
use std::time::Instant;

use salp_fs::{NativeFs, ProjectFs};
use salp_lint::{LintEnvironment, OverlayLint};

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let (root, file) = (args.next().expect("project"), args.next().expect("file"));
    let fs = NativeFs::new(&root);
    let text = String::from_utf8(fs.read(file.as_str().into()).await.unwrap()).unwrap();
    let timed = |label: &str, start: Instant| {
        println!(
            "{label:<34}{:>9.2} ms",
            start.elapsed().as_secs_f64() * 1000.0
        );
    };
    let environment = LintEnvironment {
        root_uri: format!("file://{root}"),
    };
    let start = Instant::now();
    let mut lint = OverlayLint::open(&fs, environment).await.unwrap();
    timed("index", start);
    let paths = [file.clone()];
    let change = |text: String| [(file.clone(), Some(Arc::from(text.into_bytes())))];
    for index in 0..4 {
        let start = Instant::now();
        let report = lint.check(
            change(format!("{text}{}", " ".repeat(index + 1))),
            Some(&paths),
        );
        timed("edit, changed file", start);
        println!(
            "  {} introduced, affects others: {}",
            report.introduced.len(),
            report.affects_others
        );
    }
    let start = Instant::now();
    let report = lint.check(change(text.replacen(':', " ", 1)), Some(&paths));
    timed("broken edit", start);
    println!("  {} introduced", report.introduced.len());
    for index in 0..3 {
        let start = Instant::now();
        let report = lint.check(change(format!("{text}{}", " ".repeat(index + 9))), None);
        timed("whole project", start);
        println!(
            "  {} introduced of {} files",
            report.introduced.len(),
            report.files_checked
        );
    }
    for _ in 0..2 {
        let start = Instant::now();
        lint.refresh(&fs).await.unwrap();
        timed("refresh", start);
    }
}
