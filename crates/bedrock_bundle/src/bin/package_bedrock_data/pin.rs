//! Gets the data that `data.json` pins, and links it into the checkout.
//!
//! Every worktree shares one download per commit, below
//! [`StorageArea::DataSources`]. Once it is there, nothing goes online.

use salp_bedrock_data::checkout::{local_directory, read_pin, source_link, write_atomically, Pin};
use salp_protocol::StorageArea;
use std::{
    fs, io,
    path::{Path, PathBuf},
    process::Command,
};

fn failed(message: impl Into<String>) -> io::Error {
    io::Error::other(message.into())
}

fn git(args: &[&str], directory: Option<&Path>) -> io::Result<String> {
    let mut command = Command::new("git");
    if let Some(directory) = directory {
        command.current_dir(directory);
    }
    // A Git hook that runs this must not lead Git to the hook's repository.
    for variable in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
        command.env_remove(variable);
    }
    let output = command
        .args(args)
        .output()
        .map_err(|error| failed(format!("cannot run git: {error}")))?;
    if !output.status.success() {
        return Err(failed(
            String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn is_commit(name: &str) -> bool {
    name.len() == 40 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// The commit a branch, tag or full commit ID of `repository` names.
fn resolve(repository: &str, name: &str) -> io::Result<String> {
    if is_commit(name) {
        return Ok(name.to_ascii_lowercase());
    }
    let tag = format!("refs/tags/{name}");
    // What an annotated tag points at.
    let tagged = format!("{tag}^{{}}");
    let branch = format!("refs/heads/{name}");
    let listed = git(&["ls-remote", repository, &tagged, &tag, &branch], None)
        .map_err(|error| failed(format!("cannot ask {repository} for {name}: {error}")))?;
    [tagged, tag, branch]
        .iter()
        .find_map(|wanted| {
            listed.lines().find_map(|line| {
                let (commit, name) = line.split_once('\t')?;
                (name == wanted).then(|| commit.to_owned())
            })
        })
        .ok_or_else(|| {
            failed(format!(
                "{repository} has no branch or tag {name}; a commit needs its full ID"
            ))
        })
}

/// The folder of the pinned commit below `downloads`, downloaded if missing.
fn download(downloads: &Path, pin: &Pin) -> io::Result<PathBuf> {
    let folder = downloads.join(&pin.commit);
    if folder.is_dir() {
        return Ok(folder);
    }
    eprintln!("Downloading data {} from {}", pin.commit, pin.repository);
    let temporary = downloads.join(format!(".{}.{}", pin.commit, std::process::id()));
    fs::create_dir_all(&temporary)?;
    let fetch = || {
        let at = Some(temporary.as_path());
        git(&["init", "-q"], at)?;
        let source = pin.repository.as_str();
        git(&["fetch", "-q", "--depth", "1", source, &pin.commit], at)?;
        // The same bytes on every system.
        let same = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
        git(&[&same[..], &["checkout", "-q", "FETCH_HEAD"]].concat(), at)?;
        fs::remove_dir_all(temporary.join(".git"))?;
        #[cfg(unix)]
        protect(&temporary)?;
        // Another worktree may have finished first.
        fs::rename(&temporary, &folder).or_else(|error| match folder.is_dir() {
            true => Ok(()),
            false => Err(error),
        })
    };
    let fetched: io::Result<()> = fetch();
    if temporary.exists() {
        let _ = fs::remove_dir_all(&temporary);
    }
    fetched.map_err(|error| {
        failed(format!(
            "cannot download data {} from {}: {error}\n\
             Go online and check that you can read the repository, then run `cargo bedrock-data` \
             again. To use a folder of your own, name it in data.local.json: \
             {{ \"path\": \"../data\" }}",
            pin.commit, pin.repository
        ))
    })?;
    Ok(folder)
}

/// Every worktree reads the same files, so editing them must fail.
#[cfg(unix)]
fn protect(folder: &Path) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            protect(&entry.path())?;
        } else {
            let mut permissions = entry.metadata()?.permissions();
            permissions.set_readonly(true);
            fs::set_permissions(entry.path(), permissions)?;
        }
    }
    Ok(())
}

/// `mklink` takes `/` for the start of an option, and may not know the `\\?\`
/// that `canonicalize` puts in front.
#[cfg(any(windows, test))]
fn for_mklink(path: &str) -> String {
    let path = path.replace('/', "\\");
    match path.strip_prefix(r"\\?\") {
        Some(rest) => match rest.strip_prefix(r"UNC\") {
            Some(share) => format!(r"\\{share}"),
            None => rest.to_owned(),
        },
        None => path,
    }
}

fn link(root: &Path, target: &Path) -> io::Result<()> {
    let link = source_link(root);
    if link.canonicalize().ok() == Some(target.canonicalize()?) {
        return Ok(());
    }
    let existing = fs::symlink_metadata(&link).ok();
    if existing.is_some() && fs::read_link(&link).is_err() {
        return Err(failed(format!(
            "{} must be a link; move that folder away and run `cargo bedrock-data` again",
            link.display()
        )));
    }
    #[cfg(unix)]
    {
        let temporary = link.with_extension(std::process::id().to_string());
        std::os::unix::fs::symlink(target, &temporary)?;
        fs::rename(&temporary, &link)
    }
    #[cfg(windows)]
    {
        // A junction, because links need special rights on Windows.
        if existing.is_some() {
            fs::remove_dir(&link)?;
        }
        let output = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([&link, target].map(|path| for_mklink(&path.to_string_lossy())))
            .output()?;
        match output.status.success() {
            true => Ok(()),
            false => Err(failed(
                String::from_utf8_lossy(&output.stderr).trim().to_owned(),
            )),
        }
    }
}

/// Moves the pin to `name`: a branch, a tag or a full commit ID.
pub fn move_pin(root: &Path, name: &str) -> io::Result<()> {
    move_pin_in(root, &downloads(), name)
}

fn move_pin_in(root: &Path, downloads: &Path, name: &str) -> io::Result<()> {
    let repository = read_pin(root)?.repository;
    let commit = resolve(&repository, name)?;
    let pin = Pin { repository, commit };
    download(downloads, &pin)?;
    let text = format!(
        "{{\n  \"repository\": \"{}\",\n  \"commit\": \"{}\"\n}}\n",
        pin.repository, pin.commit
    );
    write_atomically(&root.join("data.json"), text.as_bytes())?;
    eprintln!("data.json: {}", pin.commit);
    Ok(())
}

/// Links the data this checkout uses, and returns its folder.
pub fn set_up(root: &Path) -> io::Result<PathBuf> {
    set_up_in(root, &downloads())
}

fn set_up_in(root: &Path, downloads: &Path) -> io::Result<PathBuf> {
    let folder = match local_directory(root)? {
        Some(local) => {
            eprintln!("Using {} from data.local.json", local.display());
            local
        }
        None => download(downloads, &read_pin(root)?)?,
    };
    link(root, &folder)?;
    Ok(folder)
}

fn downloads() -> PathBuf {
    salp_host::device_dir(StorageArea::DataSources.path())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(directory: &Path, args: &[&str]) -> String {
        let identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
        git(&[&identity[..], args].concat(), Some(directory))
            .unwrap()
            .trim()
            .to_owned()
    }

    fn commit(repository: &Path, text: &str) -> String {
        fs::write(repository.join("a.json"), text).unwrap();
        run(repository, &["add", "."]);
        run(repository, &["commit", "-qm", text]);
        run(repository, &["rev-parse", "HEAD"])
    }

    /// A data repository, and a checkout that pins its first commit.
    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf, String) {
        let dir = tempfile::tempdir().unwrap();
        let repository = dir.path().join("data");
        let root = dir.path().join("salp");
        fs::create_dir_all(&repository).unwrap();
        fs::create_dir_all(root.join("packages/data")).unwrap();
        run(&repository, &["init", "-q", "-b", "main"]);
        let first = commit(&repository, "1");
        let pin = Pin {
            // Git takes `/` on Windows too, and JSON needs no escapes for it.
            repository: repository.to_str().unwrap().replace('\\', "/"),
            commit: first.clone(),
        };
        fs::write(root.join("data.json"), serde_json::to_vec(&pin).unwrap()).unwrap();
        (dir, repository, root, first)
    }

    #[test]
    fn a_pinned_commit_is_downloaded_once_and_then_works_offline() {
        let (dir, repository, root, first) = fixture();
        let downloads = dir.path().join("downloads");
        commit(&repository, "2");
        let folder = set_up_in(&root, &downloads).unwrap();
        assert_eq!(folder, downloads.join(&first));
        assert_eq!(fs::read_to_string(folder.join("a.json")).unwrap(), "1");
        assert!(!folder.join(".git").exists());
        assert_eq!(fs::read_dir(&downloads).unwrap().count(), 1);
        fs::rename(&repository, dir.path().join("offline")).unwrap();
        set_up_in(&root, &downloads).unwrap();
        let read = fs::read_to_string(source_link(&root).join("a.json")).unwrap();
        assert_eq!(read, "1");
        // A commit that isn't there yet says what to do, and leaves nothing.
        let missing = Pin {
            commit: "f".repeat(40),
            ..read_pin(&root).unwrap()
        };
        let error = download(&downloads, &missing).unwrap_err().to_string();
        assert!(error.contains("data.local.json"), "{error}");
        assert_eq!(fs::read_dir(&downloads).unwrap().count(), 1);
    }

    #[test]
    fn the_pin_moves_to_branches_tags_and_commits() {
        let (dir, repository, root, first) = fixture();
        let downloads = dir.path().join("downloads");
        run(&repository, &["tag", "-a", "v1", "-m", "v1"]);
        let second = commit(&repository, "2");
        let pinned = |name| {
            move_pin_in(&root, &downloads, name).unwrap();
            read_pin(&root).unwrap().commit
        };
        assert_eq!(pinned("main"), second);
        assert_eq!(pinned("v1"), first);
        assert_eq!(pinned(&second), second);
        let error = move_pin_in(&root, &downloads, "nope").unwrap_err();
        assert!(error.to_string().contains("full ID"), "{error}");
        assert_eq!(read_pin(&root).unwrap().commit, second);
    }

    #[test]
    fn a_local_folder_is_linked_in_place_of_the_download() {
        let (dir, repository, root, _) = fixture();
        let downloads = dir.path().join("downloads");
        fs::write(root.join("data.local.json"), r#"{ "path": "../data" }"#).unwrap();
        set_up_in(&root, &downloads).unwrap();
        let linked = source_link(&root).canonicalize().unwrap();
        assert_eq!(linked, repository.canonicalize().unwrap());
        assert!(!downloads.exists());
        fs::remove_file(root.join("data.local.json")).unwrap();
        set_up_in(&root, &downloads).unwrap();
        let linked = source_link(&root).canonicalize().unwrap();
        assert!(linked.starts_with(downloads.canonicalize().unwrap()));
    }

    #[test]
    fn mklink_gets_plain_windows_paths() {
        for (path, plain) in [
            (r"\\?\C:\data", r"C:\data"),
            (
                r"C:\salp\packages/data/source",
                r"C:\salp\packages\data\source",
            ),
            (r"\\?\UNC\server\share\data", r"\\server\share\data"),
        ] {
            assert_eq!(for_mklink(path), plain);
        }
    }

    #[test]
    fn a_real_folder_in_place_of_the_link_stays() {
        let (dir, _, root, _) = fixture();
        fs::create_dir(source_link(&root)).unwrap();
        let error = set_up_in(&root, &dir.path().join("downloads")).unwrap_err();
        assert!(error.to_string().contains("must be a link"), "{error}");
        assert!(source_link(&root).is_dir());
    }
}
