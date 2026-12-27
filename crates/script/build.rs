#[cfg(feature = "native-quickjs")]
#[path = "build/quickjs.rs"]
mod quickjs;

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    #[cfg(feature = "native-quickjs")]
    {
        // Preserve the names and line numbers of the original scripts.
        quickjs::compile(
            "salp-script-runtime",
            concat!(
                include_str!("src/runtime_helpers.js"),
                include_str!("src/json_writer.js"),
                include_str!("src/context_bridge.js"),
            ),
            "runtime.bin",
        );
        quickjs::compile(
            "salp-script-json_views",
            include_str!("src/json_views.js"),
            "views.bin",
        );
    }
}
