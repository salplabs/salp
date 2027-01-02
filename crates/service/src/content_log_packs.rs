//! Match the folders named in Bedrock log envelopes, never arbitrary log text.
use crate::pack_identity::{header_id, ProjectPacks};
use salp_project_config::{ProjectConfig, TargetPlan, TargetResolver};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) fn identify(
    root: &str,
    folders: Vec<String>,
    resolver: Arc<dyn TargetResolver>,
    channels: &[String],
) -> BTreeMap<String, Option<String>> {
    let Some(config) = crate::paths::project_relative(root, "config.json")
        .ok()
        .and_then(|path| std::fs::read_to_string(Path::new(root).join(path)).ok())
        .and_then(|text| salp_project_config::parse_project_config(&text).ok())
    else {
        return BTreeMap::new();
    };
    let packs = ProjectPacks::read(root, &config, channels);
    let known = destinations(root, &config, resolver, &packs);
    #[cfg(not(any(feature = "world", feature = "device")))]
    let roots = [];
    #[cfg(any(feature = "world", feature = "device"))]
    let roots = {
        let mut roots = Vec::new();
        roots.extend(
            salp_world::detect_minecraft_installs()
                .into_iter()
                .map(|install| install.com_mojang),
        );
        roots.extend(
            salp_world::detect_com_mojang_paths()
                .into_iter()
                .filter_map(|path| path.parent().map(Path::to_owned)),
        );
        roots
    };
    classify(folders, &roots, &known, &packs)
}

fn classify(
    folders: Vec<String>,
    roots: &[PathBuf],
    known: &BTreeMap<String, String>,
    packs: &ProjectPacks,
) -> BTreeMap<String, Option<String>> {
    let mut sources = BTreeMap::new();
    for folder in folders {
        let path = expand(&folder);
        if let Some(source) = known.get(&key(&path)) {
            sources.insert(folder, Some(source.clone()));
        } else if let Some(id) = installed_header(&path, roots) {
            if let Some(source) = packs.sources.get(&id) {
                sources.insert(folder, Some(source.clone()));
            } else if packs.complete {
                sources.insert(folder, None);
            }
        }
    }
    sources
}

fn destinations(
    root: &str,
    config: &ProjectConfig,
    resolver: Arc<dyn TargetResolver>,
    packs: &ProjectPacks,
) -> BTreeMap<String, String> {
    let mut known = BTreeMap::new();
    let root = Path::new(root);
    for manifest in packs.manifests.keys() {
        let folder = manifest.parent().expect("manifest has a parent");
        known.insert(key(&root.join(folder)), folder.to_string());
    }
    for name in config.profile_names() {
        let Ok(profile) = config.profile(&name) else {
            continue;
        };
        let Ok(plan) = TargetPlan::for_profile(&profile, profile.mode, resolver.clone()) else {
            continue;
        };
        let targets = plan.resolve(config, |path| packs.manifests.get(path).map(Vec::as_slice));
        for manifest in packs.manifests.keys() {
            for path in targets.resolve_all(config, manifest) {
                if let Some(folder) = path.parent() {
                    known.insert(
                        key(&root.join(folder)),
                        manifest
                            .parent()
                            .expect("manifest has a parent")
                            .to_string(),
                    );
                }
            }
        }
    }
    known
}

fn key(path: &Path) -> String {
    let path = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        path.to_ascii_lowercase()
    } else {
        path
    }
}

fn expand(folder: &str) -> PathBuf {
    for name in ["APPDATA", "LOCALAPPDATA"] {
        if let Some(path) = folder.strip_prefix(&format!("%{name}%/")) {
            if let Some(value) = std::env::var_os(name) {
                return PathBuf::from(value).join(path);
            }
        }
    }
    PathBuf::from(folder)
}

fn installed_header(folder: &Path, roots: &[PathBuf]) -> Option<String> {
    // Check the lexical prefix before any filesystem operation, then confine
    // the manifest itself so a link in the pack cannot escape the install.
    let root = roots
        .iter()
        .find(|root| Path::new(&key(folder)).starts_with(key(root)))?;
    let path = folder.join("manifest.json").canonicalize().ok()?;
    if !path.starts_with(root.canonicalize().ok()?)
        || !path.is_file()
        || path.metadata().ok()?.len() > 1024 * 1024
    {
        return None;
    }
    header_id(&std::fs::read(path).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "aaaaaaaa-1111-2222-3333-444444444444";
    fn manifest(folder: &Path) {
        std::fs::create_dir_all(folder).unwrap();
        std::fs::write(
            folder.join("manifest.json"),
            format!(r#"{{"header":{{"uuid":"{ID}"}}}}"#),
        )
        .unwrap();
    }
    #[test]
    fn resolves_sources_outputs_and_channel_copies_without_dependencies() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        manifest(&root.join("BP"));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"Demo","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let packs = ProjectPacks::read(root.to_str().unwrap(), &config, &["preview".into()]);
        let channel = salp_export::export_identity::channel_uuid(ID, "preview").unwrap();
        assert_eq!(packs.sources[&channel], "BP");
        let known = destinations(
            root.to_str().unwrap(),
            &config,
            Arc::new(salp_project_config::target::NoTargetResolver),
            &packs,
        );
        assert_eq!(known[&key(&root.join("BP"))], "BP");
        assert!(known.len() > 1, "{known:?}");
        let install = root.join("com.mojang");
        let copy = install.join("minecraftWorlds/world/behavior_packs/Renamed");
        let foreign = install.join("behavior_packs/BP");
        manifest(&copy);
        manifest(&foreign);
        std::fs::write(foreign.join("manifest.json"), r#"{"header":{"uuid":"bbbbbbbb-1111-2222-3333-444444444444"},"dependencies":[{"uuid":"aaaaaaaa-1111-2222-3333-444444444444"}]}"#).unwrap();
        let paths = [copy, foreign, install.join("missing")].map(|path| key(&path));
        let result = classify(paths.to_vec(), &[install], &known, &packs);
        assert_eq!(result[&paths[0]].as_deref(), Some("BP"));
        assert_eq!(result[&paths[1]], None);
        assert!(!result.contains_key(&paths[2]));
    }
    #[test]
    fn reads_only_confined_manifests() {
        let dir = tempfile::tempdir().unwrap();
        let roots = [dir.path().join("com.mojang")];
        let folder = roots[0].join("minecraftWorlds/world/behavior_packs/Renamed");
        manifest(&folder);
        assert_eq!(installed_header(&folder, &roots).as_deref(), Some(ID));
        let outside = dir.path().join("other");
        manifest(&outside);
        assert_eq!(installed_header(&outside, &roots), None);
        #[cfg(unix)]
        {
            let link = roots[0].join("link");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert_eq!(installed_header(&link, &roots), None);
        }
    }
}
