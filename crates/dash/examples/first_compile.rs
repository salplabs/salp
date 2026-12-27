//! One whole Dash compile per process. Pass the entity count, and optionally
//! `warm` to compile the same files once before timing.
use std::sync::Arc;
use std::time::Instant;

use salp_dash::{DashStage, Synced};
use salp_fs::MemFs;
use salp_project_config::{parse_project_config, BuildMode};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let count: usize = std::env::args().nth(1).unwrap().parse().unwrap();
    let files = (0..count)
        .map(|i| {
            (
                format!("BP/entities/e{i}.json"),
                format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:e{i}"}}}}}}"#),
            )
        })
        .collect::<Vec<_>>();
    let config = r#"{"name":"Demo","namespace":"demo","packs":{"behaviorPack":"./BP","resourcePack":"./RP"},"compiler":{"plugins":["moLang","formatVersionCorrection"]}}"#;
    let fs = Arc::new(MemFs::with_files(
        files
            .iter()
            .map(|(path, text)| (path.as_str(), text.as_str())),
    ));
    let parsed = parse_project_config(config).unwrap();
    let compile = || async {
        let mut stage = DashStage::new(fs.clone(), &parsed, config.into(), BuildMode::Debug);
        assert_eq!(
            stage
                .sync(Default::default(), &Arc::default())
                .await
                .unwrap(),
            Synced::First
        );
        stage
    };
    if std::env::args().nth(2).as_deref() == Some("warm") {
        compile().await;
    }
    let start = Instant::now();
    let stage = compile().await;
    let elapsed = start.elapsed();
    assert!(stage.is_current());
    println!("{}", elapsed.as_secs_f64() * 1e6);
}
