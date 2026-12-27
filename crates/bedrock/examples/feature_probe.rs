use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};

use salp_bedrock::{BedrockProjectFile, ProjectIndexSession};
use salp_bedrock_catalog::{BedrockCatalog, BedrockProjectSettings, PackRoots};
use salp_json::{JsonDocument, JsonNode};
use serde_json::json;

fn main() {
    if let Err(error) = run() {
        eprintln!("feature_probe: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let mut args = env::args_os().skip(1);
    let project_root = args
        .next()
        .map(PathBuf::from)
        .ok_or("usage: feature_probe <project-root> [seed-path]")?;
    let seed_path = args
        .next()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "BP/entities/buoy.json".into());
    if args.next().is_some() {
        return Err("usage: feature_probe <project-root> [seed-path]".into());
    }

    let config = read_project_config(&project_root)?;
    let config = config.root();
    let behavior_root = configured_pack_root(config, "behaviorPack", "BP");
    let resource_root = configured_pack_root(config, "resourcePack", "RP");
    let pack_roots = PackRoots {
        behavior_pack: Some(behavior_root.clone()),
        resource_pack: Some(resource_root.clone()),
        ..PackRoots::default()
    };

    let files = load_pack_files(&project_root, [&behavior_root, &resource_root])?;
    let index =
        ProjectIndexSession::from_files(BedrockProjectSettings::default(), files, pack_roots);
    let catalog = BedrockCatalog::bundled()?;

    let seed_cache = index.lightning_cache_data_for("entity", Some(&seed_path), None);
    let seed_identifiers = cache_values(&seed_cache, "identifier");
    let client_entity_paths =
        index.lightning_find("clientEntity", "identifier", &seed_identifiers, true);

    let mut client_entity_cache = BTreeMap::new();
    let mut geometry_identifiers_by_path = BTreeMap::new();
    let mut geometry_paths_by_identifier: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut geometry_paths = BTreeSet::new();
    for client_path in &client_entity_paths {
        let cache = index.lightning_cache_data_for("clientEntity", Some(client_path), None);
        let geometry_identifiers = cache_values(&cache, "geometryIdentifier");
        for identifier in &geometry_identifiers {
            let paths = index.lightning_find(
                "geometry",
                "identifier",
                std::slice::from_ref(identifier),
                true,
            );
            geometry_paths.extend(paths.iter().cloned());
            geometry_paths_by_identifier
                .entry(identifier.clone())
                .or_default()
                .extend(paths);
        }
        client_entity_cache.insert(client_path.clone(), cache);
        geometry_identifiers_by_path.insert(client_path.clone(), geometry_identifiers);
    }
    for paths in geometry_paths_by_identifier.values_mut() {
        paths.sort();
        paths.dedup();
    }

    let feature_group = index.feature_group_for_path(&seed_path);
    let mut paths_to_classify = BTreeSet::from([seed_path.clone()]);
    paths_to_classify.extend(client_entity_paths.iter().cloned());
    paths_to_classify.extend(geometry_paths.iter().cloned());
    let classifications: BTreeMap<_, _> = paths_to_classify
        .into_iter()
        .map(|path| {
            let file_type = catalog.classify(&path, "").map(str::to_owned);
            (path, file_type)
        })
        .collect();

    let output = json!({
        "projectRoot": project_root,
        "seedPath": seed_path,
        "packRoots": {
            "behaviorPack": behavior_root,
            "resourcePack": resource_root,
        },
        "classifications": classifications,
        "seedCache": seed_cache,
        "clientEntityPaths": client_entity_paths,
        "clientEntityCache": client_entity_cache,
        "geometryIdentifiers": geometry_identifiers_by_path,
        "geometryLookup": geometry_paths_by_identifier,
        "geometryPaths": geometry_paths,
        "featureGroup": feature_group,
    });
    println!("{}", serde_json::to_string_pretty(&output)?);

    if seed_identifiers.is_empty() {
        return Err(format!("no entity identifier found for {seed_path}").into());
    }
    if client_entity_paths.is_empty() {
        return Err(format!("no client entity linked to {seed_path}").into());
    }
    if geometry_paths.is_empty() {
        return Err(format!("no geometry linked to client entity for {seed_path}").into());
    }
    Ok(())
}

fn read_project_config(project_root: &Path) -> Result<JsonDocument, Box<dyn Error>> {
    let source = fs::read_to_string(project_root.join("config.json"))?;
    Ok(JsonDocument::parse_strict(source, Some("config.json"))?)
}

fn configured_pack_root(config: Option<JsonNode<'_>>, key: &str, default: &str) -> String {
    config
        .and_then(|config| config.get("packs"))
        .and_then(|packs| packs.get(key))
        .and_then(JsonNode::as_str)
        .map(|path| {
            salp_fs::normalize_slashes(path)
                .trim_start_matches("./")
                .trim_start_matches('/')
                .trim_end_matches('/')
                .to_owned()
        })
        .filter(|path| !path.is_empty())
        .unwrap_or_else(|| default.into())
}

fn load_pack_files<'a>(
    project_root: &Path,
    pack_roots: impl IntoIterator<Item = &'a String>,
) -> Result<Vec<BedrockProjectFile>, Box<dyn Error>> {
    let mut files = Vec::new();
    for pack_root in pack_roots {
        let absolute_root = project_root.join(pack_root);
        if absolute_root.is_dir() {
            collect_files(project_root, &absolute_root, &mut files)?;
        }
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

fn collect_files(
    project_root: &Path,
    directory: &Path,
    files: &mut Vec<BedrockProjectFile>,
) -> Result<(), Box<dyn Error>> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            collect_files(project_root, &path, files)?;
            continue;
        }
        if !entry.file_type()?.is_file() {
            continue;
        }
        let relative =
            salp_fs::normalize_slashes(&path.strip_prefix(project_root)?.to_string_lossy());
        let source = fs::read_to_string(&path).unwrap_or_default();
        files.push(BedrockProjectFile {
            path: relative,
            source: source.into(),
        });
    }
    Ok(())
}

fn cache_values(cache: &BTreeMap<String, Vec<String>>, key: &str) -> Vec<String> {
    cache.get(key).cloned().unwrap_or_default()
}
