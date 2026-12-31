//! A project's server directory in the stock BDS layout.

use std::path::{Path, PathBuf};

use salp_protocol::BdsSettings;
use salp_world::{CopyError, SymbolicLinks};

use crate::settings::{write_atomic, DAMAGED_SETTINGS};
use crate::{properties, BdsError, Result};

/// Instance entries that belong to the user or to Salp, never to a server version.
const PRESERVED: &[&str] = &[
    "worlds",
    "server.properties",
    "permissions.json",
    "allowlist.json",
    "development_behavior_packs",
    "development_resource_packs",
    "salp_bds.json",
    // The NetherNet server identity. Clients pin it per address, so it must
    // survive restarts and version switches.
    "keys",
    ".salp",
];

#[derive(Debug, Clone)]
pub struct Instance {
    pub root: PathBuf,
}

impl Instance {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub(crate) fn worlds_dir(&self) -> PathBuf {
        self.root.join("worlds")
    }

    pub(crate) fn behavior_packs_dir(&self) -> PathBuf {
        self.root.join("development_behavior_packs")
    }

    pub(crate) fn resource_packs_dir(&self) -> PathBuf {
        self.root.join("development_resource_packs")
    }

    /// Salp's runtime bookkeeping (logs, control requests, VM handshake files).
    pub(crate) fn state_dir(&self) -> PathBuf {
        self.root.join(".salp")
    }

    /// Where BDS loads a saved NetherNet server identity key from.
    pub(crate) fn identity_key(&self) -> PathBuf {
        self.root.join("keys").join("server_identity_key.pem")
    }

    pub fn installed_version(&self) -> Option<String> {
        // Older versions could write both markers for a missing download.
        if !self.root.join("bedrock_server").is_file()
            && !self.root.join("bedrock_server.exe").is_file()
        {
            return None;
        }
        std::fs::read_to_string(self.state_dir().join("version"))
            .ok()
            .map(|text| text.trim().to_owned())
            .filter(|text| !text.is_empty())
    }

    /// Install `version_dir`'s files into the instance when the version changed,
    /// keeping worlds, permissions, development packs and Salp state.
    pub(crate) fn install_version(&self, version: &str, version_dir: &Path) -> Result<bool> {
        // The second line sets apart what older releases installed: hard links
        // to the download, which a server that writes to its files changes.
        let marker = format!("{}\ncopies\n", version_dir.display());
        let current = std::fs::read_to_string(self.state_dir().join("version_source")).ok();
        if self.installed_version().as_deref() == Some(version)
            && current.as_deref() == Some(&marker)
        {
            return Ok(false);
        }
        // Check the download before invalidating an existing installation.
        let files = read_dir(version_dir)?;
        if !files.iter().any(|entry| {
            let name = entry.file_name();
            (name == "bedrock_server" || name == "bedrock_server.exe") && entry.path().is_file()
        }) {
            return Err(BdsError::Archive("missing server executable".into()));
        }
        std::fs::create_dir_all(self.state_dir())
            .map_err(BdsError::io("Could not create the server instance"))?;
        // From here on the files are of no version until all are there, so that
        // an install that fails is done again.
        for marker in ["version_source", "version"] {
            remove_path(&self.state_dir().join(marker))?;
        }
        for entry in read_dir(&self.root)? {
            let name = entry.file_name();
            let damaged_settings = name
                .to_str()
                .is_some_and(|name| name.starts_with(DAMAGED_SETTINGS));
            if damaged_settings || PRESERVED.iter().any(|kept| name == *kept) {
                continue;
            }
            remove_path(&entry.path())?;
        }
        for entry in files {
            let name = entry.file_name();
            if name == ".salp_complete" {
                continue;
            }
            let destination = self.root.join(&name);
            if name == "server.properties" {
                if !destination.exists() {
                    copy_file(&entry.path(), &destination)?;
                }
                continue;
            }
            if PRESERVED.iter().any(|kept| name == *kept) && destination.exists() {
                continue;
            }
            // Copies, as a server may write to its files and the download is
            // shared. They take no space where the file system can clone.
            if entry.path().is_dir() {
                copy_tree(&entry.path(), &destination, SymbolicLinks::Skip)?;
            } else {
                copy_file(&entry.path(), &destination)?;
            }
        }
        for directory in [
            self.worlds_dir(),
            self.behavior_packs_dir(),
            self.resource_packs_dir(),
        ] {
            std::fs::create_dir_all(&directory)
                .map_err(BdsError::io("Could not create the server folders"))?;
        }
        write_atomic(
            &self.state_dir().join("version"),
            format!("{version}\n").as_bytes(),
        )?;
        write_atomic(&self.state_dir().join("version_source"), marker.as_bytes())?;
        Ok(true)
    }

    /// Apply Salp-managed keys to `server.properties`.
    pub fn write_properties(
        &self,
        settings: &BdsSettings,
        world: &str,
        advertised_address: Option<&str>,
    ) -> Result<()> {
        let path = self.root.join("server.properties");
        let source = match std::fs::read_to_string(&path) {
            Ok(source) => source,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => {
                String::new()
            }
            Err(error) => return Err(BdsError::io("Could not read server.properties")(error)),
        };
        let mut managed = vec![
            ("level-name", world.to_owned()),
            ("server-port", settings.port.to_string()),
            ("server-portv6", settings.port.saturating_add(1).to_string()),
            ("gamemode", settings.game_mode.as_str().to_owned()),
            ("difficulty", settings.difficulty.as_str().to_owned()),
            ("allow-cheats", settings.allow_cheats.to_string()),
            ("allow-list", settings.allow_list.to_string()),
            (
                "default-player-permission-level",
                if settings.operator_by_default {
                    "operator"
                } else {
                    "member"
                }
                .to_owned(),
            ),
            ("texturepack-required", "true".to_owned()),
            ("content-log-file-enabled", "true".to_owned()),
            ("content-log-console-output-enabled", "true".to_owned()),
        ];
        // Servers that advertise NetherNet candidates would otherwise publish
        // the VM's private address; advertise the host's LAN address instead.
        if let Some(address) = advertised_address {
            if properties::get(&source, "server-udp-ports").is_some() {
                managed.push((
                    "server-udp-ports",
                    format!("{address}:{0}:{0}", settings.port),
                ));
            }
        }
        write_atomic(&path, properties::merge(&source, &managed).as_bytes())
    }
}

fn read_dir(path: &Path) -> Result<Vec<std::fs::DirEntry>> {
    std::fs::read_dir(path)
        .and_then(|entries| entries.collect())
        .map_err(BdsError::io(format!("Could not read {}", path.display())))
}

pub(crate) fn remove_path(path: &Path) -> Result<()> {
    let result = if path.is_dir() && !path.is_symlink() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    };
    match result {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(BdsError::io(format!("Could not remove {}", path.display()))(error))
        }
        _ => Ok(()),
    }
}

fn copy_file(source: &Path, destination: &Path) -> Result<()> {
    std::fs::copy(source, destination)
        .map(|_| ())
        .map_err(BdsError::io(format!("Could not copy {}", source.display())))?;
    if source
        .file_name()
        .is_some_and(|name| name == "bedrock_server")
    {
        make_executable(destination)?;
    }
    Ok(())
}

/// Copy a directory tree. A world is copied without symbolic links, so that it
/// cannot point the server at files outside the instance.
pub(crate) fn copy_tree(source: &Path, destination: &Path, links: SymbolicLinks) -> Result<()> {
    salp_world::copy_directory(source, destination, links).map_err(|error| match error {
        CopyError::Io { path, source } => {
            BdsError::io(format!("Could not copy {}", path.display()))(source)
        }
        CopyError::Link(path) => BdsError::InvalidInput(format!(
            "Refusing to copy the symbolic link {}",
            path.display()
        )),
    })
}

pub(crate) fn make_executable(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(path)
            .map_err(BdsError::io("Could not read the server executable"))?
            .permissions();
        permissions.set_mode(permissions.mode() | 0o755);
        std::fs::set_permissions(path, permissions)
            .map_err(BdsError::io("Could not mark the server executable"))?;
    }
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_version(root: &Path, marker: &str) -> PathBuf {
        let dir = root.join(format!("version-{marker}"));
        std::fs::create_dir_all(dir.join("behavior_packs/vanilla")).unwrap();
        std::fs::write(dir.join("bedrock_server"), marker).unwrap();
        std::fs::write(
            dir.join("server.properties"),
            "level-name=Bedrock level\nmax-players=10\n",
        )
        .unwrap();
        std::fs::write(dir.join("behavior_packs/vanilla/manifest.json"), marker).unwrap();
        std::fs::write(dir.join(format!("only-{marker}.txt")), marker).unwrap();
        dir
    }

    #[test]
    fn version_switch_replaces_server_files_and_keeps_user_data() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let first = fake_version(dir.path(), "a");
        assert!(instance.install_version("1.0.0", &first).unwrap());
        assert!(!instance.install_version("1.0.0", &first).unwrap());
        std::fs::create_dir_all(instance.worlds_dir().join("World")).unwrap();
        std::fs::write(instance.root.join("server.properties"), "max-players=3\n").unwrap();
        std::fs::create_dir_all(instance.identity_key().parent().unwrap()).unwrap();
        std::fs::write(instance.identity_key(), "key").unwrap();

        let second = fake_version(dir.path(), "b");
        assert!(instance.install_version("2.0.0", &second).unwrap());
        assert_eq!(
            std::fs::read_to_string(instance.root.join("bedrock_server")).unwrap(),
            "b"
        );
        assert!(!instance.root.join("only-a.txt").exists());
        assert!(instance.root.join("only-b.txt").exists());
        assert!(instance.worlds_dir().join("World").is_dir());
        assert_eq!(
            std::fs::read_to_string(instance.identity_key()).unwrap(),
            "key"
        );
        assert_eq!(
            std::fs::read_to_string(instance.root.join("server.properties")).unwrap(),
            "max-players=3\n"
        );
        assert_eq!(instance.installed_version().as_deref(), Some("2.0.0"));
    }

    #[cfg(unix)]
    #[test]
    fn a_switch_that_failed_halfway_is_done_again() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let first = fake_version(dir.path(), "a");
        instance.install_version("1.0.0", &first).unwrap();
        std::fs::write(instance.root.join("salp_bds.damaged-2.json"), "{").unwrap();
        // Something in the way of a folder of the next version fails its install.
        let second = fake_version(dir.path(), "b");
        std::fs::create_dir(second.join("keys")).unwrap();
        std::fs::write(second.join("keys/key"), "").unwrap();
        std::os::unix::fs::symlink("nowhere/else", instance.root.join("keys")).unwrap();
        assert!(instance.install_version("2.0.0", &second).is_err());
        std::fs::remove_file(instance.root.join("keys")).unwrap();
        assert!(instance.install_version("1.0.0", &first).unwrap());
        for file in [
            "bedrock_server",
            "only-a.txt",
            "behavior_packs/vanilla/manifest.json",
        ] {
            assert_eq!(
                std::fs::read_to_string(instance.root.join(file)).unwrap(),
                "a"
            );
        }
        assert!(!instance.root.join("only-b.txt").exists());
        assert!(instance.root.join("salp_bds.damaged-2.json").exists());
    }

    #[test]
    fn a_missing_download_can_be_installed_after_it_returns() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let first = fake_version(dir.path(), "a");
        instance.install_version("1.0.0", &first).unwrap();
        let next = fake_version(dir.path(), "b");
        std::fs::remove_dir_all(&next).unwrap();

        let missing = instance.install_version("2.0.0", &next);
        assert!(missing.is_err(), "missing download installed: {missing:?}");
        assert_ne!(instance.installed_version().as_deref(), Some("2.0.0"));
        std::fs::create_dir(&next).unwrap();
        assert!(instance.install_version("2.0.0", &next).is_err());
        assert_eq!(instance.installed_version().as_deref(), Some("1.0.0"));
        assert_eq!(
            std::fs::read(instance.root.join("bedrock_server")).unwrap(),
            b"a"
        );
        // The previous release left matching markers but no executable.
        std::fs::remove_file(instance.root.join("bedrock_server")).unwrap();
        std::fs::write(instance.state_dir().join("version"), "2.0.0\n").unwrap();
        std::fs::write(
            instance.state_dir().join("version_source"),
            format!("{}\ncopies\n", next.display()),
        )
        .unwrap();
        assert!(instance.install_version("2.0.0", &next).is_err());
        assert_eq!(instance.installed_version(), None);
        let restored = fake_version(dir.path(), "b");
        assert!(instance.install_version("2.0.0", &restored).unwrap());
        assert_eq!(
            std::fs::read(instance.root.join("bedrock_server")).unwrap(),
            b"b"
        );
    }

    #[test]
    fn a_non_utf8_comment_cannot_erase_custom_server_properties() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path());
        let path = dir.path().join("server.properties");
        let original = b"# \xff\nmax-players=3\n";
        std::fs::write(&path, original).unwrap();
        let result = instance.write_properties(&BdsSettings::default(), "Test", None);
        let saved = std::fs::read(path).unwrap();
        if result.is_err() {
            assert_eq!(saved, original);
        } else {
            let text = String::from_utf8_lossy(&saved);
            assert!(text.lines().any(|line| line == "max-players=3"), "{text}");
            assert!(text.lines().any(|line| line == "level-name=Test"));
        }
    }

    #[test]
    fn a_server_that_writes_to_its_files_leaves_the_download_alone() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let version = fake_version(dir.path(), "a");
        instance.install_version("1.0.0", &version).unwrap();
        let file = "behavior_packs/vanilla/manifest.json";
        std::fs::write(instance.root.join(file), "changed").unwrap();
        assert_eq!(std::fs::read_to_string(version.join(file)).unwrap(), "a");
    }

    #[test]
    fn hard_links_of_older_releases_are_replaced_by_copies() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path().join("instance"));
        let version = fake_version(dir.path(), "a");
        instance.install_version("1.0.0", &version).unwrap();
        let file = "behavior_packs/vanilla/manifest.json";
        std::fs::remove_file(instance.root.join(file)).unwrap();
        std::fs::hard_link(version.join(file), instance.root.join(file)).unwrap();
        let marker = instance.state_dir().join("version_source");
        std::fs::write(&marker, format!("{}\n", version.display())).unwrap();

        assert!(instance.install_version("1.0.0", &version).unwrap());
        std::fs::write(instance.root.join(file), "changed").unwrap();
        assert_eq!(std::fs::read_to_string(version.join(file)).unwrap(), "a");
        assert!(!instance.install_version("1.0.0", &version).unwrap());
    }

    #[test]
    fn writes_managed_properties() {
        let dir = tempfile::tempdir().unwrap();
        let instance = Instance::new(dir.path());
        std::fs::write(
            dir.path().join("server.properties"),
            "max-players=10\nserver-udp-ports=\n",
        )
        .unwrap();
        let settings = BdsSettings {
            port: 19150,
            ..BdsSettings::default()
        };
        instance
            .write_properties(&settings, "Test", Some("192.168.1.5"))
            .unwrap();
        let text = std::fs::read_to_string(dir.path().join("server.properties")).unwrap();
        assert!(text.contains("max-players=10"));
        assert!(text.contains("level-name=Test"));
        assert!(text.contains("server-port=19150"));
        assert!(text.contains("server-portv6=19151"));
        assert!(text.contains("default-player-permission-level=operator"));
        assert!(text.contains("allow-list=false"));
        assert!(text.contains("server-udp-ports=192.168.1.5:19150:19150"));
    }
}
