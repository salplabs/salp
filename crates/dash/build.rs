#[cfg(feature = "native")]
#[path = "../script/build/quickjs.rs"]
mod quickjs;

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    #[cfg(feature = "native")]
    quickjs::compile("dash", include_str!("dash.js"), "dash.bin");
}
