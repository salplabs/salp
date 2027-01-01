//! The port as one script, for hosts that cannot load its modules.

use std::future::Future;
use std::task::{Context, Poll, Waker};

use camino::Utf8Path;
use salp_bundler::{bundle, BundleOptions, SourceMapMode};
use salp_fs::MemFs;

macro_rules! embedded {
    ($($path:literal),* $(,)?) => {
        [$(($path, include_str!(concat!("../js/", $path)))),*]
    };
}

fn bundled() -> Result<String, String> {
    let main = Utf8Path::new("main.ts");
    let files = MemFs::with_files(embedded![
        "compiler.ts",
        "files.ts",
        "glob.ts",
        "host.ts",
        "json.ts",
        "json5.ts",
        "path.ts",
        "plugin.ts",
        "plugins/commands.ts",
        "plugins/components.ts",
        "plugins/generators.ts",
        "plugins/json.ts",
        "plugins/molang.ts",
        "plugins/scripts.ts",
        "plugins/v1.ts",
        "project.ts",
        "runtime.ts",
        "tables.ts",
        "vendor/molang.js",
        "web.ts",
    ]);
    let options = BundleOptions {
        source_map: SourceMapMode::Off,
        ..BundleOptions::default()
    };
    let source = include_bytes!("../js/main.ts");
    let mut bundling = std::pin::pin!(bundle(&files, main, source, &options, None));
    // The bundler only waits for its files, and those are in memory.
    match bundling
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(Ok(bundle)) => Ok(bundle.code),
        Poll::Ready(Err(error)) => Err(error.to_string()),
        Poll::Pending => Err("the port waits for a file that is not embedded".to_owned()),
    }
}

#[test]
fn bundle_matches_sources() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("dash.js");
    let source = bundled().expect("Dash bundles");
    if std::env::var_os("SALP_UPDATE_DASH").is_some() {
        std::fs::write(&path, &source).unwrap();
    }
    assert!(
        std::fs::read(path).is_ok_and(|bytes| bytes == source.as_bytes()),
        "run SALP_UPDATE_DASH=1 cargo test-crate salp_dash --lib bundle_matches_sources"
    );
}

#[test]
fn embedded_dash_keeps_the_module_name_and_debug_information() {
    use rquickjs::{Context, Module, Runtime, WriteOptions};

    let runtime = Runtime::new().unwrap();
    let context = Context::full(&runtime).unwrap();
    context.with(|ctx| {
        let module = Module::declare(
            ctx.clone(),
            crate::program::NAME,
            include_str!("../dash.js"),
        )
        .unwrap();
        // The build ships line numbers for stack traces, not the source text.
        let with_positions = WriteOptions {
            strip_source: true,
            ..WriteOptions::default()
        };
        let bytes = module.write(with_positions).unwrap();
        assert!(
            bytes == crate::program::DASH,
            "Dash must retain source positions"
        );
        let embedded = crate::program::load_dash(ctx).unwrap();
        assert_eq!(embedded.name::<String>().unwrap(), "dash");
    });
}
