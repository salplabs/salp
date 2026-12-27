use std::{fs, path::Path, process::Command};

/// The CLI with no Minecraft install visible, so `minecraft` targets fall back
/// to the project folder instead of writing into this machine's `com.mojang`.
pub(super) fn isolated(mut command: Command) -> Command {
    let home = std::env::temp_dir().join("salp-cli-tests-home");
    command
        .env("HOME", &home)
        .env("APPDATA", &home)
        .env("LOCALAPPDATA", &home)
        .env_remove("SALP_DATA_HOME")
        .env_remove("XDG_DATA_HOME")
        .env_remove("SALP_COM_MOJANG_PATH");
    command
}

pub(super) fn write(root: &Path, path: &str, contents: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
}
