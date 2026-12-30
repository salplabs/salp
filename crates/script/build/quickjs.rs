//! Compile a trusted module for inclusion in a native binary. Both the
//! build script and the runtime use the workspace version of QuickJS.
use rquickjs::{Context, Module, Runtime, WriteOptions, WriteOptionsEndianness};

pub fn compile(name: &str, source: &str, file: &str) {
    let runtime = Runtime::new().expect("QuickJS build runtime");
    let context = Context::full(&runtime).expect("QuickJS build context");
    let endianness = match std::env::var("CARGO_CFG_TARGET_ENDIAN").as_deref() {
        Ok("little") => WriteOptionsEndianness::Little,
        Ok("big") => WriteOptionsEndianness::Big,
        _ => panic!("missing target byte order"),
    };
    let bytes = context.with(|ctx| {
        Module::declare(ctx, name, source)
            .expect("valid embedded module")
            .write(WriteOptions {
                endianness,
                // Keep stack locations without shipping a second copy of each module.
                strip_source: true,
                ..Default::default()
            })
            .expect("serialize embedded module")
    });
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(out.join(file), bytes).expect("write module bytecode");
}
