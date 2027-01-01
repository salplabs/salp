use std::ffi::OsString;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

#[derive(Clone, Copy)]
enum Platform {
    Macos,
    Linux,
    Windows,
}

fn platform() -> Platform {
    if cfg!(target_os = "windows") {
        Platform::Windows
    } else if cfg!(target_os = "macos") {
        Platform::Macos
    } else {
        Platform::Linux
    }
}

/// Per-user Salp application data. `SALP_DATA_HOME` overrides the common root;
/// without a home directory it falls back to the temporary directory.
pub fn data_root() -> PathBuf {
    resolve_data_root(
        platform(),
        |name| std::env::var_os(name),
        Some(std::env::temp_dir()),
    )
    .expect("a fallback root always resolves")
}

/// The directory of one device storage area, from its registry path
/// (`salp_protocol::StorageArea::path`), such as `cache/vanilla` or `ide`.
pub fn device_dir(area: &str) -> PathBuf {
    debug_assert!(crate::valid_area_path(area), "`{area}` is not an area path");
    data_root().join(area)
}

/// [`device_dir`] for state that must outlive the session, such as the export
/// history: `None` when only the temporary-directory fallback is available.
pub fn durable_device_dir(area: &str) -> Option<PathBuf> {
    debug_assert!(crate::valid_area_path(area), "`{area}` is not an area path");
    resolve_data_root(platform(), |name| std::env::var_os(name), None).map(|root| root.join(area))
}

fn resolve_data_root(
    platform: Platform,
    variable: impl Fn(&str) -> Option<OsString>,
    fallback: Option<PathBuf>,
) -> Option<PathBuf> {
    let absolute = |name: &str| {
        variable(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    if let Some(root) = absolute("SALP_DATA_HOME") {
        return Some(root);
    }
    let home = absolute("HOME")
        .or_else(|| absolute("USERPROFILE"))
        .or(fallback);
    match platform {
        Platform::Macos => home.map(|home| home.join("Library/Application Support/salp")),
        Platform::Linux => absolute("XDG_DATA_HOME")
            .or_else(|| home.map(|home| home.join(".local/share")))
            .map(|data| data.join("salp")),
        Platform::Windows => absolute("LOCALAPPDATA")
            .or_else(|| home.map(|home| home.join("AppData/Local")))
            .map(|data| data.join("Salp")),
    }
}

/// Names what Salp keeps for the project at `project` on this computer: a
/// readable slug plus a path digest, so two checkouts with the same folder
/// name never share it.
pub fn project_key(project: &Path) -> String {
    let canonical = project
        .canonicalize()
        .unwrap_or_else(|_| project.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    let hex: String = digest[..6]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let slug: String = canonical
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .take(32)
        .collect();
    let slug = slug.trim_matches('_');
    if slug.is_empty() {
        hex
    } else {
        format!("{slug}_{hex}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(platform: Platform, variables: &[(&str, PathBuf)]) -> PathBuf {
        resolve_data_root(
            platform,
            |name| {
                variables
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| value.clone().into_os_string())
            },
            Some(std::env::temp_dir().join("fallback")),
        )
        .unwrap()
    }

    #[test]
    fn only_a_real_home_is_durable() {
        let none = |_: &str| None;
        assert_eq!(resolve_data_root(Platform::Linux, none, None), None);
        let home = std::env::temp_dir().join("xdg");
        let xdg = |name: &str| (name == "XDG_DATA_HOME").then(|| home.clone().into_os_string());
        assert_eq!(
            resolve_data_root(Platform::Linux, xdg, None),
            Some(home.join("salp"))
        );
    }

    #[test]
    fn platform_defaults_use_one_salp_root() {
        let home = std::env::temp_dir().join("home");
        let variables = [("HOME", home.clone())];
        assert_eq!(
            root(Platform::Macos, &variables),
            home.join("Library/Application Support/salp")
        );
        assert_eq!(
            root(Platform::Linux, &variables),
            home.join(".local/share/salp")
        );
        assert_eq!(
            root(Platform::Windows, &variables),
            home.join("AppData/Local/Salp")
        );
    }

    #[test]
    fn platform_directories_and_global_override_are_respected() {
        let base = std::env::temp_dir();
        let variables = [
            ("HOME", base.join("home")),
            ("XDG_DATA_HOME", base.join("xdg")),
            ("LOCALAPPDATA", base.join("local")),
        ];
        assert_eq!(root(Platform::Linux, &variables), base.join("xdg/salp"));
        assert_eq!(root(Platform::Windows, &variables), base.join("local/Salp"));
        let mut variables = variables.to_vec();
        variables.push(("SALP_DATA_HOME", base.join("custom")));
        for platform in [Platform::Macos, Platform::Linux, Platform::Windows] {
            assert_eq!(root(platform, &variables), base.join("custom"));
        }
    }

    #[test]
    fn invalid_directory_variables_do_not_create_relative_storage() {
        let home = std::env::temp_dir().join("profile");
        let variables = [
            ("SALP_DATA_HOME", PathBuf::from("relative")),
            ("XDG_DATA_HOME", PathBuf::new()),
            ("LOCALAPPDATA", PathBuf::from("relative")),
            ("USERPROFILE", home.clone()),
        ];
        assert_eq!(
            root(Platform::Linux, &variables),
            home.join(".local/share/salp")
        );
        assert_eq!(
            root(Platform::Windows, &variables),
            home.join("AppData/Local/Salp")
        );
    }
}
