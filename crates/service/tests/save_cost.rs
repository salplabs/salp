//! What a save costs must not depend on how many files the project has. A loop
//! over all of them is easy to add and hard to notice: the build says which
//! files changed, so hand that on instead of asking every file again.
#![cfg(all(feature = "build", target_os = "macos", target_arch = "aarch64"))]

use camino::Utf8Path;
use salp_fs::{MemFs, ProjectFs};
use salp_protocol::*;
use salp_service::{BrowserHost, Service};
use std::sync::Arc;

const CONFIG: &str =
    r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#;
const SAVED: &str = "BP/entities/e7.json";

/// Instructions this process has run so far. Other work on the machine hardly
/// changes them, unlike the time.
fn instructions() -> u64 {
    // SAFETY: the flavor fills exactly this struct, which is plain numbers.
    unsafe {
        let mut usage: libc::rusage_info_v4 = std::mem::zeroed();
        let filled = libc::proc_pid_rusage(
            libc::getpid(),
            libc::RUSAGE_INFO_V4,
            std::ptr::from_mut(&mut usage).cast(),
        );
        assert_eq!(filled, 0);
        usage.ri_instructions
    }
}

fn entity(name: usize, health: usize) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:e{name}"}},"components":{{"minecraft:health":{{"value":{health}}}}}}}}}"#
    )
}

/// The cheapest of several saves in a project of `files` entities, as
/// `salp dev` builds them.
async fn save(files: usize) -> u64 {
    let fs = Arc::new(MemFs::new());
    fs.write("config.json".into(), CONFIG.as_bytes())
        .await
        .unwrap();
    for name in 0..files {
        let path = format!("BP/entities/e{name}.json");
        let text = entity(name, 0);
        fs.write(Utf8Path::new(&path), text.as_bytes())
            .await
            .unwrap();
    }
    let host = BrowserHost::new(|| 0);
    host.register_root("project", Arc::<MemFs>::clone(&fs));
    let service = Service::new(host);
    let ask = |request| async {
        match service.handle(Request::Build(request)).await.unwrap() {
            Response::Build(response) => response,
            other => panic!("{other:?}"),
        }
    };
    let opened = ask(BuildRequest::OpenSession(BuildSessionOpenRequest {
        path: "project".into(),
        config_path: None,
        options: BuildOptions {
            mode: Some(BuildMode::Debug),
            ..Default::default()
        },
    }))
    .await;
    let BuildResponse::SessionOpened(opened) = opened else {
        panic!("{opened:?}");
    };
    let session_id = opened.session_id;
    let build = || {
        ask(BuildRequest::BuildSession(BuildRunRequest {
            session_id: session_id.clone(),
            tracked: Some(true),
            full: None,
        }))
    };
    build().await;
    let mut cheapest = u64::MAX;
    for health in 1..11 {
        let text = entity(7, health);
        fs.write(SAVED.into(), text.as_bytes()).await.unwrap();
        let before = instructions();
        ask(BuildRequest::ApplyChanges(BuildSessionChangesRequest {
            session_id: session_id.clone(),
            changes: vec![SessionChange::Path(SAVED.into())],
        }))
        .await;
        let BuildResponse::Stats(stats) = build().await else {
            panic!("expected stats");
        };
        cheapest = cheapest.min(instructions() - before);
        assert_eq!(stats.files_written, 1);
    }
    cheapest
}

/// The only test of this binary: it counts what the whole process does.
#[tokio::test]
async fn a_save_costs_the_same_in_a_larger_project() {
    // The count of a save differs by a tenth between runs. Over this many files, that is
    // little for each.
    let (small, large) = (500, 8000);
    let (cheap, costly) = (save(small).await, save(large).await);
    let per_file = costly.saturating_sub(cheap) / (large - small) as u64;
    eprintln!("{cheap} and {costly} instructions, {per_file} per file more");
    assert!(
        per_file < 100,
        "a save took {cheap} instructions with {small} files and {costly} with \
         {large}: something visits every file"
    );
}
