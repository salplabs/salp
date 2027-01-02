//! Embedded TypeScript declaration files for build scripts and Script API pack scripts.

/// Module declarations for `@salplabs/build`.
pub const BUILD_TYPES: &str = include_str!("../../script/types/build.d.ts");

/// Ambient declarations for Script API pack scripts.
pub const SCRIPT_TYPES: &str = include_str!("../../script/types/script.d.ts");

/// Whether the game provides `name` to scripts. Its version comes from a pack's
/// `manifest.json`, unlike `@minecraft/vanilla-data` and `@minecraft/math`,
/// which are libraries that get bundled.
pub fn is_game_module(name: &str) -> bool {
    name.strip_prefix("@minecraft/").is_some_and(|name| {
        name.starts_with("server") || matches!(name, "common" | "debug-utilities" | "diagnostics")
    })
}

/// The `tsconfig.json` of a project without one. The generated configs extend
/// it, so it holds the compiler options.
pub const TSCONFIG: &str = r#"{
	"compilerOptions": { "strict": true },
	"files": [],
	"references": [
		{ "path": "./salp/.local/types" }
	]
}
"#;
