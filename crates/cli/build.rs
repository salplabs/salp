fn main() {
    // The CLI has no native plugin ABI. Keep Rust internals out of the
    // Mach-O export trie, which survives stripping the symbol table.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo::rustc-link-arg-bin=salp=-Wl,-exported_symbol,_main");
        // Pointers are fixed up as their page is first read, not all at launch,
        // and need no separate table. The default from macOS 12 on.
        println!("cargo::rustc-link-arg-bin=salp=-Wl,-fixup_chains");
    }
    // Windows gives the main thread 1 MB, which large commands overflow. Use
    // the 8 MB of the other systems.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo::rustc-link-arg-bin=salp=/STACK:8388608");
    }
}
