//! Finds the Node.js that runs the agent host script. Salp does not ship a runtime of its own:
//! the host is plain JavaScript, so any installed Node new enough for it will do.
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
};
use tokio::{
    process::Command,
    time::{timeout, Duration},
};

/// The host bundle targets this major version (`packages/agent-host/scripts/package.mjs`).
const MIN_NODE_MAJOR: u32 = 22;

/// Only successes are cached, so installing Node later is picked up on the next turn.
static RESOLVED: Mutex<Option<PathBuf>> = Mutex::new(None);

/// `SALP_AGENT_NODE` pins an executable; otherwise the first new-enough `node` on `path` wins.
pub async fn resolve_node(path: &OsStr) -> Result<PathBuf, String> {
    let cached = RESOLVED.lock().ok().and_then(|node| node.clone());
    if let Some(node) = cached.filter(|node| node.is_file()) {
        return Ok(node);
    }
    let candidates = match std::env::var_os("SALP_AGENT_NODE") {
        Some(pinned) if !pinned.is_empty() => vec![PathBuf::from(pinned)],
        _ => candidates(path),
    };
    let node = pick_node(&candidates).await?;
    if let Ok(mut cached) = RESOLVED.lock() {
        *cached = Some(node.clone());
    }
    Ok(node)
}

fn candidates(path: &OsStr) -> Vec<PathBuf> {
    let file = format!("node{}", std::env::consts::EXE_SUFFIX);
    let mut found: Vec<PathBuf> = Vec::new();
    for directory in std::env::split_paths(path) {
        let candidate = directory.join(&file);
        if candidate.is_file() && !found.contains(&candidate) {
            found.push(candidate);
        }
    }
    found
}

async fn pick_node(candidates: &[PathBuf]) -> Result<PathBuf, String> {
    let mut newest_old = None;
    for candidate in candidates {
        match node_major(candidate).await {
            Some(major) if major >= MIN_NODE_MAJOR => return Ok(candidate.clone()),
            Some(major) => newest_old = newest_old.max(Some(major)),
            None => {}
        }
    }
    Err(match newest_old {
        Some(major) => format!(
            "Agents need Node.js {MIN_NODE_MAJOR} or newer, but only Node.js {major} was found. Update Node.js, then try again."
        ),
        None => format!(
            "Agents need Node.js {MIN_NODE_MAJOR} or newer, which was not found. Install it from nodejs.org, then try again."
        ),
    })
}

async fn node_major(node: &Path) -> Option<u32> {
    let mut command = Command::new(node);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let output = timeout(Duration::from_secs(5), command.output())
        .await
        .ok()?
        .ok()?;
    parse_major(&String::from_utf8_lossy(&output.stdout))
}

fn parse_major(version: &str) -> Option<u32> {
    version
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_node_versions() {
        assert_eq!(parse_major("v22.17.1\n"), Some(22));
        assert_eq!(parse_major("v8.0.0-nightly"), Some(8));
        assert_eq!(parse_major("22.1.0"), None);
        assert_eq!(parse_major("not node"), None);
    }

    #[cfg(unix)]
    fn fake_node(directory: &Path, version: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = directory.join("node");
        std::fs::write(&path, format!("#!/bin/sh\necho {version}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn skips_runtimes_that_are_too_old() {
        let old = tempfile::tempdir().unwrap();
        let new = tempfile::tempdir().unwrap();
        let path = std::env::join_paths([old.path(), new.path()]).unwrap();
        fake_node(old.path(), "v20.19.0");
        let current = fake_node(new.path(), "v24.1.0");
        assert_eq!(pick_node(&candidates(&path)).await, Ok(current));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn explains_missing_and_outdated_node() {
        let old = tempfile::tempdir().unwrap();
        fake_node(old.path(), "v18.20.0");
        let outdated = pick_node(&candidates(old.path().as_os_str())).await;
        assert!(outdated.unwrap_err().contains("only Node.js 18 was found"));
        let missing = pick_node(&[]).await;
        assert!(missing.unwrap_err().contains("not found"));
    }
}
