//! The `PATH` the agent host searches for the user's own Claude Code and Codex installs.
//!
//! Apps launched from Finder, the Dock or a desktop entry inherit a minimal `PATH`, so tools
//! installed through a shell profile (nvm, Homebrew, `~/.local/bin`) would not be found. Like
//! other desktop apps that drive the CLIs, ask the user's login shell for its `PATH` and add the
//! directories the providers' installers use.
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};
use tokio::sync::OnceCell;

static AGENT_PATH: OnceCell<OsString> = OnceCell::const_new();

/// Process `PATH` first, then the login shell's, then the installers' usual directories.
pub async fn agent_path() -> OsString {
    AGENT_PATH
        .get_or_init(|| async {
            merge_path(
                std::env::var_os("PATH"),
                login_shell_path().await.as_deref(),
                &installer_dirs(dirs::home_dir().as_deref()),
            )
        })
        .await
        .clone()
}

fn merge_path(current: Option<OsString>, login: Option<&str>, extra: &[PathBuf]) -> OsString {
    let mut merged: Vec<PathBuf> = Vec::new();
    let mut push = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && !merged.contains(&dir) {
            merged.push(dir);
        }
    };
    if let Some(current) = &current {
        std::env::split_paths(current).for_each(&mut push);
    }
    if let Some(login) = login {
        std::env::split_paths(login).for_each(&mut push);
    }
    extra.iter().cloned().for_each(&mut push);
    std::env::join_paths(merged).unwrap_or_else(|_| current.unwrap_or_default())
}

fn installer_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = home {
        // Claude Code's native installer, its local install, npm prefixes, Bun and Volta.
        dirs.extend(
            [
                ".local/bin",
                ".claude/local",
                ".npm-global/bin",
                ".bun/bin",
                ".volta/bin",
            ]
            .map(|dir| home.join(dir)),
        );
    }
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    #[cfg(not(windows))]
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    dirs
}

#[cfg(any(unix, test))]
const BEGIN: &str = "__SALP_PATH_BEGIN__";
#[cfg(any(unix, test))]
const END: &str = "__SALP_PATH_END__";

/// Profile scripts may print banners, so the value is fenced by markers.
#[cfg(unix)]
async fn login_shell_path() -> Option<String> {
    use std::process::Stdio;
    use tokio::time::{timeout, Duration};

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|shell| !shell.is_empty())
        .unwrap_or_else(|| "/bin/sh".into());
    let output = timeout(
        Duration::from_secs(5),
        tokio::process::Command::new(shell)
            .args(["-ilc", &format!("printf '%s' {BEGIN}\"$PATH\"{END}")])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    extract_path(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(not(unix))]
async fn login_shell_path() -> Option<String> {
    None
}

#[cfg(any(unix, test))]
fn extract_path(output: &str) -> Option<String> {
    let start = output.find(BEGIN)? + BEGIN.len();
    let end = start + output[start..].find(END)?;
    Some(output[start..end].to_string()).filter(|path| !path.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_the_fenced_path_from_noisy_shell_output() {
        let output = format!("Welcome back!\n{BEGIN}/a:/b{END}\nbye");
        assert_eq!(extract_path(&output).as_deref(), Some("/a:/b"));
        assert_eq!(extract_path("no markers"), None);
        assert_eq!(extract_path(&format!("{BEGIN}{END}")), None);
    }

    #[test]
    fn merges_in_priority_order_without_duplicates() {
        let merged = merge_path(
            Some("/usr/bin:/bin".into()),
            Some("/bin:/home/me/.nvm/bin::"),
            &[
                PathBuf::from("/home/me/.local/bin"),
                PathBuf::from("/usr/bin"),
            ],
        );
        let dirs: Vec<_> = std::env::split_paths(&merged).collect();
        assert_eq!(
            dirs,
            [
                "/usr/bin",
                "/bin",
                "/home/me/.nvm/bin",
                "/home/me/.local/bin"
            ]
            .map(PathBuf::from)
        );
    }

    #[test]
    fn installer_dirs_follow_the_home_directory() {
        let dirs = installer_dirs(Some(Path::new("/home/me")));
        assert!(dirs.contains(&PathBuf::from("/home/me/.local/bin")));
        assert!(installer_dirs(None).iter().all(|dir| dir.is_absolute()));
    }
}
