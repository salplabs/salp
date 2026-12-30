fn main() {
    // The CLI has no native plugin ABI. Keep Rust internals out of the
    // Mach-O export trie, which survives stripping the symbol table.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo::rustc-link-arg-bin=salp=-Wl,-exported_symbol,_main");
    }
}
