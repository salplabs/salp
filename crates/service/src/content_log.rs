//! Bounded, read-only snapshots. Requests can only select discovered log files.
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

use crate::{Host, HostFs, ProjectAdmit, Service};
use salp_protocol::{ContentLogRequest, ContentLogResponse, ErrorCode, HostError};

#[path = "content_log_packs.rs"]
mod packs;

const MAX_BYTES: u64 = 512 * 1024;

fn log_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(path) = std::env::var_os("SALP_CONTENT_LOG_DIR") {
        roots.push(PathBuf::from(path));
    }
    if let Some(path) = std::env::var_os("SALP_COM_MOJANG_PATH") {
        let path = PathBuf::from(path);
        roots.push(
            if path
                .file_name()
                .is_some_and(|name| name == "minecraftWorlds")
            {
                path.parent().unwrap_or(&path).join("logs")
            } else {
                path.join("logs")
            },
        );
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        #[cfg(target_os = "macos")]
        for relative in [
            "Library/Application Support/mcpelauncher/games/com.mojang/logs",
            "Library/Application Support/Minecraft/games/com.mojang/logs",
        ] {
            roots.push(home.join(relative));
        }
        #[cfg(target_os = "linux")]
        for relative in [
            ".var/app/io.mrarm.mcpelauncher/data/mcpelauncher/games/com.mojang/logs",
            ".local/share/mcpelauncher/games/com.mojang/logs",
        ] {
            roots.push(home.join(relative));
        }
        let _ = home;
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(path) = std::env::var_os("APPDATA") {
            let path = PathBuf::from(path);
            roots.push(path.join("Minecraft Bedrock/logs"));
            roots.push(path.join("Minecraft Bedrock Preview/logs"));
        }
        if let Some(path) = std::env::var_os("LOCALAPPDATA") {
            if let Ok(entries) = std::fs::read_dir(PathBuf::from(path).join("Packages")) {
                for entry in entries.flatten() {
                    if entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("Microsoft.Minecraft")
                    {
                        roots.push(entry.path().join("LocalState/logs"));
                    }
                }
            }
        }
    }
    roots
}

fn discover(roots: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for root in roots {
        let Ok(root) = root.canonicalize() else {
            continue;
        };
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if !name.starts_with("contentlog")
                || !(name.ends_with(".txt") || name.ends_with(".log"))
            {
                continue;
            }
            let Ok(path) = entry.path().canonicalize() else {
                continue;
            };
            if path.parent() == Some(root.as_path()) && path.is_file() {
                files.push(path);
            }
        }
    }
    files.sort_by_key(|path| {
        std::cmp::Reverse((
            std::fs::metadata(path).and_then(|m| m.modified()).ok(),
            path.clone(),
        ))
    });
    files.dedup();
    files.truncate(50);
    files
}

fn snapshot(
    paths: Vec<PathBuf>,
    selected: Option<String>,
) -> Result<ContentLogResponse, HostError> {
    let path = match selected {
        Some(selected) => Some(
            paths
                .iter()
                .find(|path| path.to_string_lossy() == selected)
                .ok_or_else(|| {
                    HostError::new(ErrorCode::NotFound, "Content log is no longer available")
                })?
                .clone(),
        ),
        None => paths.first().cloned(),
    };
    let mut text = String::new();
    let mut start = 0;
    let mut end = 0;
    let mut modified_ms = None;
    if let Some(path) = &path {
        let mut file = std::fs::File::open(path).map_err(io_error)?;
        let metadata = file.metadata().map_err(io_error)?;
        end = metadata.len();
        modified_ms = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs_f64() * 1000.0);
        start = end.saturating_sub(MAX_BYTES);
        file.seek(SeekFrom::Start(start)).map_err(io_error)?;
        let mut bytes = Vec::new();
        file.take(end - start)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        end = start + bytes.len() as u64;
        // Do not publish a partial first line or UTF-8 codepoint.
        // The client waits for a newline before publishing a live trailing write.
        if start > 0 {
            if let Some(index) = bytes.iter().position(|byte| *byte == b'\n') {
                start += index as u64 + 1;
                bytes.drain(..=index);
            } else {
                start = end;
                bytes.clear();
            }
        }
        let (decoded, consumed) = decode_preserving_offsets(&bytes);
        end = start + consumed as u64;
        text = decoded;
    }
    Ok(ContentLogResponse::Snapshot {
        paths: paths
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
        path: path.map(|path| path.to_string_lossy().into_owned()),
        text,
        start_offset: start.to_string(),
        end_offset: end.to_string(),
        modified_ms,
        truncated: start > 0,
    })
}

/// The client slices `text` by byte offsets, so every invalid byte becomes one
/// ASCII `?` (not a 3-byte U+FFFD). A trailing partial codepoint is left for
/// the next read and excluded from the returned byte count.
fn decode_preserving_offsets(bytes: &[u8]) -> (String, usize) {
    let mut text = String::with_capacity(bytes.len());
    let mut rest = bytes;
    loop {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                text.push_str(valid);
                return (text, bytes.len());
            }
            Err(error) => {
                let (valid, after) = rest.split_at(error.valid_up_to());
                text.push_str(std::str::from_utf8(valid).unwrap_or_default());
                let Some(len) = error.error_len() else {
                    return (text, bytes.len() - after.len());
                };
                text.extend(std::iter::repeat_n('?', len));
                rest = &after[len..];
            }
        }
    }
}

fn io_error(error: std::io::Error) -> HostError {
    HostError::new(
        match error.kind() {
            std::io::ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
            std::io::ErrorKind::NotFound => ErrorCode::NotFound,
            _ => ErrorCode::Internal,
        },
        error.to_string(),
    )
}

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: ContentLogRequest,
) -> Result<ContentLogResponse, HostError> {
    let path = match request {
        ContentLogRequest::Read { path } => path,
        ContentLogRequest::Identify {
            project_path,
            folders,
        } => {
            service.host.admit_project(&project_path)?;
            let resolver = service.host.target_resolver(&project_path);
            let ledger = service.host.export_ledger_path().ok();
            return service
                .host
                .spawn_blocking(move || {
                    let channels = crate::pack_identity::channels(ledger, &*resolver);
                    Ok(ContentLogResponse::Packs {
                        sources: packs::identify(&project_path, folders, resolver, &channels),
                    })
                })
                .await;
        }
    };
    service
        .host
        .spawn_blocking(move || snapshot(discover(log_roots()), path))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confines_discovery_and_selection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ContentLog-test.txt");
        std::fs::write(&path, "[Json][error]-bad\n").unwrap();
        std::fs::write(dir.path().join("secret.txt"), "secret").unwrap();
        let paths = discover(vec![dir.path().to_owned()]);
        assert_eq!(paths.len(), 1);
        assert!(snapshot(paths.clone(), Some("/etc/passwd".into())).is_err());
        let ContentLogResponse::Snapshot { text, .. } = snapshot(paths, None).unwrap() else {
            panic!()
        };
        assert_eq!(text, "[Json][error]-bad\n");
    }
    #[cfg(unix)]
    #[test]
    fn excludes_symlinks_outside_the_log_directory() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("ContentLog-link.txt")).unwrap();
        assert!(discover(vec![dir.path().to_owned()]).is_empty());
    }

    #[test]
    fn keeps_byte_offsets_aligned_with_invalid_utf8() {
        let (text, consumed) = decode_preserving_offsets(b"a\xffb\n\xc3\xa9\n\xe2\x82");
        assert_eq!(text, "a?b\n\u{e9}\n");
        assert_eq!(consumed, 7);
        assert_eq!(text.len(), consumed);
    }

    #[test]
    fn bounds_large_logs_and_skips_partial_first_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ContentLog-large.txt");
        std::fs::write(
            &path,
            format!(
                "{}\n[Json][warning]-complete\n",
                "x".repeat(MAX_BYTES as usize)
            ),
        )
        .unwrap();
        let ContentLogResponse::Snapshot {
            text, truncated, ..
        } = snapshot(vec![path], None).unwrap()
        else {
            panic!()
        };
        assert!(truncated);
        assert_eq!(text, "[Json][warning]-complete\n");
    }
}
