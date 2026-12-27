//! How a run's changed files look and sound before and after, for the page
//! that a pull request's comment links.
//!
//! A changed texture, model or animation is shown on everything that draws
//! it. Only the project's own files are read: Mojang's never leave the
//! computer, so an entity that borrows a vanilla model shows its texture only.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use base64::prelude::{Engine as _, BASE64_STANDARD};
use miette::{IntoDiagnostic, Result};
use salp_bedrock::{BedrockProjectFile, FeatureVisual, ModelAssetOwner, ProjectIndexSession};
use salp_bedrock_catalog::BedrockProjectSettings;
use salp_fs::ProjectFsExt;
use salp_project_config::{parse_project_config, ProjectConfig};
use salp_protocol::{
    is_image_extension, CiModelLook, CiParticleLook, CiVisual, CiVisualFile, CiVisuals,
};
use salp_service::ci::VISUALS;

use super::super::ProjectRoot;
use super::changes::{in_pack, pack_roots, ChangedFile};

/// Larger files are left out.
const MAX_FILE: u64 = 4 * 1024 * 1024;
/// All files together. The page holds them, as Base64.
const MAX_TOTAL: usize = 12 * 1024 * 1024;
const MAX_ITEMS: usize = 100;
/// Formats that browsers play.
const SOUNDS: [&str; 3] = ["ogg", "wav", "mp3"];

fn extension(path: &str) -> String {
    path.rsplit_once('.')
        .map_or(String::new(), |(_, extension)| {
            extension.to_ascii_lowercase()
        })
}

/// Whether `files` may hold something to show.
pub(super) fn any(config: &ProjectConfig, files: &[ChangedFile]) -> bool {
    files.iter().any(|file| {
        let extension = extension(&file.path);
        in_pack(config, &file.path)
            && (extension == "json"
                || is_image_extension(&extension)
                || SOUNDS.contains(&extension.as_str()))
    })
}

/// Write the comparison into `folder`, if there is anything to show.
pub(super) async fn write(
    project: &ProjectRoot,
    config: &ProjectConfig,
    base: &ProjectRoot,
    files: &[ChangedFile],
    folder: &Path,
) -> Result<()> {
    let source = base
        .fs
        .read_to_string(&base.config_file)
        .await
        .into_diagnostic()?;
    let base_config = parse_project_config(&source).map_err(miette::Report::new)?;
    let before = Side::open(base, &base_config).await?;
    let after = Side::open(project, config).await?;
    let visuals = collect(&before, &after, files);
    if !visuals.items.is_empty() || visuals.omitted > 0 {
        let json = serde_json::to_vec(&visuals).into_diagnostic()?;
        std::fs::write(folder.join(VISUALS), json).into_diagnostic()?;
    }
    Ok(())
}

/// The project on one side of the comparison.
struct Side<'a> {
    root: &'a Path,
    index: ProjectIndexSession,
}

impl<'a> Side<'a> {
    async fn open(project: &'a ProjectRoot, config: &ProjectConfig) -> Result<Self> {
        let root = project.path.as_std_path();
        let paths = salp_workspace::discover_pack_files(project.fs.as_ref(), config)
            .await
            .map_err(|error| miette::miette!("{error}"))?;
        let files = paths
            .into_iter()
            .map(|path| BedrockProjectFile {
                // Other files count by their path alone.
                source: match extension(path.as_str()) == "json" {
                    true => read(root, path.as_str())
                        .and_then(|bytes| String::from_utf8(bytes).ok())
                        .unwrap_or_default()
                        .into(),
                    false => "".into(),
                },
                path: path.into_string(),
            })
            .collect();
        let settings = BedrockProjectSettings::default();
        Ok(Self {
            root,
            index: ProjectIndexSession::from_files(settings, files, pack_roots(config)),
        })
    }

    fn owner(&self, path: &str) -> Option<ModelAssetOwner> {
        let owners = self.index.model_assets_for_path(path).owners;
        owners.into_iter().find(|owner| owner.path == path)
    }
}

/// A file's bytes, never those a link points at.
fn read(root: &Path, path: &str) -> Option<Vec<u8>> {
    let file = root.join(path);
    let metadata = file.symlink_metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE {
        return None;
    }
    std::fs::read(file).ok()
}

fn collect(before: &Side, after: &Side, files: &[ChangedFile]) -> CiVisuals {
    let earlier = |path: &str| {
        files
            .iter()
            .find(|file| file.path == path)
            .and_then(|file| file.moved_from.clone())
            .unwrap_or_else(|| path.to_owned())
    };
    let mut owners = BTreeSet::new();
    let mut geometries = BTreeSet::new();
    let (mut particles, mut textures, mut sounds) = (Vec::new(), Vec::new(), Vec::new());
    for file in files {
        let path = file.path.as_str();
        if SOUNDS.contains(&extension(path).as_str()) {
            sounds.push(path);
            continue;
        }
        let old = before.index.model_assets_for_path(&earlier(path));
        let new = after.index.model_assets_for_path(path);
        match new.seed_kind.as_deref().or(old.seed_kind.as_deref()) {
            Some("particle") => particles.push(path),
            Some("texture") => textures.push(path),
            Some("geometry") if old.owners.is_empty() && new.owners.is_empty() => {
                let identifiers = old.seed_identifiers.iter().chain(&new.seed_identifiers);
                geometries.extend(identifiers.map(|identifier| (path, identifier.clone())));
            }
            _ => {}
        }
        // A moved owner is one item, named by where it is now.
        let old_owners = old.owners.into_iter().map(|owner| {
            files
                .iter()
                .find(|file| file.moved_from.as_deref() == Some(&owner.path))
                .map_or(owner.path, |file| file.path.clone())
        });
        owners.extend(old_owners.chain(new.owners.into_iter().map(|owner| owner.path)));
    }

    let mut out = Collector::default();
    for path in &owners {
        out.item(|out| {
            let (old, new) = (before.owner(&earlier(path)), after.owner(path));
            CiVisual::Model {
                name: name(after, path)
                    .or_else(|| name(before, &earlier(path)))
                    .unwrap_or_else(|| path.clone()),
                before: old
                    .and_then(|owner| out.owner(before, &owner))
                    .map(Box::new),
                after: new.and_then(|owner| out.owner(after, &owner)).map(Box::new),
            }
        });
    }
    for (path, identifier) in geometries {
        out.item(|out| CiVisual::Model {
            name: identifier.clone(),
            before: out
                .geometry(before, &earlier(path), &identifier)
                .map(Box::new),
            after: out.geometry(after, path, &identifier).map(Box::new),
        });
    }
    for path in particles {
        out.item(|out| CiVisual::Particle {
            name: name(after, path).unwrap_or_else(|| path.to_owned()),
            before: out.particle(before, &earlier(path)),
            after: out.particle(after, path),
        });
    }
    for path in textures {
        out.item(|out| CiVisual::Texture {
            name: path.to_owned(),
            before: out.file(before, &earlier(path)),
            after: out.file(after, path),
        });
    }
    for path in sounds {
        out.item(|out| CiVisual::Sound {
            name: path.to_owned(),
            before: out.file(before, &earlier(path)),
            after: out.file(after, path),
        });
    }
    out.visuals.version = 1;
    out.visuals
}

/// The identifier that the file at `path` defines.
fn name(side: &Side, path: &str) -> Option<String> {
    let assets = side.index.model_assets_for_path(path);
    assets.seed_identifiers.into_iter().next()
}

#[derive(Default)]
struct Collector {
    visuals: CiVisuals,
    /// Versions of each path in `visuals.files`.
    versions: BTreeMap<String, Vec<usize>>,
    /// Bytes of each file, and of all.
    sizes: Vec<usize>,
    total: usize,
}

impl Collector {
    /// Add what `make` returns unless both sides are the same or it is too much.
    fn item(&mut self, make: impl FnOnce(&mut Self) -> CiVisual) {
        let kept = self.sizes.len();
        let item = make(self);
        let same = match &item {
            CiVisual::Model { before, after, .. } => before == after,
            CiVisual::Particle { before, after, .. } => before == after,
            CiVisual::Texture { before, after, .. } | CiVisual::Sound { before, after, .. } => {
                before == after
            }
        };
        let full = self.total > MAX_TOTAL || self.visuals.items.len() == MAX_ITEMS;
        if !same && !full {
            self.visuals.items.push(item);
            return;
        }
        self.visuals.omitted += usize::from(!same);
        self.total -= self.sizes.drain(kept..).sum::<usize>();
        self.visuals.files.truncate(kept);
        for versions in self.versions.values_mut() {
            versions.retain(|index| *index < kept);
        }
    }

    fn file(&mut self, side: &Side, path: &str) -> Option<usize> {
        let bytes = read(side.root, path)?;
        let size = bytes.len();
        let mut file = CiVisualFile {
            path: path.to_owned(),
            json: None,
            data: None,
        };
        if extension(path) == "json" {
            let text = String::from_utf8(bytes).ok()?;
            file.json = Some(salp_json::JsonDocument::parse(text).root_value()?);
        } else {
            file.data = Some(BASE64_STANDARD.encode(bytes));
        }
        let versions = self.versions.entry(path.to_owned()).or_default();
        if let Some(index) = versions
            .iter()
            .find(|index| self.visuals.files[**index] == file)
        {
            return Some(*index);
        }
        let index = self.visuals.files.len();
        versions.push(index);
        self.visuals.files.push(file);
        self.sizes.push(size);
        self.total += size;
        Some(index)
    }

    fn files(&mut self, side: &Side, paths: &[String]) -> Vec<usize> {
        paths
            .iter()
            .filter_map(|path| self.file(side, path))
            .collect()
    }

    fn owner(&mut self, side: &Side, owner: &ModelAssetOwner) -> Option<CiModelLook> {
        let geometry = owner.geometries.first()?;
        let look = self.geometry(side, geometry.path.as_deref()?, &geometry.identifier)?;
        // The item icon isn't on the model.
        let textures = owner
            .texture_paths
            .iter()
            .filter(|path| owner.icon_texture_path.as_ref() != Some(path))
            .cloned()
            .collect::<Vec<_>>();
        Some(CiModelLook {
            owner: self.file(side, &owner.path),
            textures: self.files(side, &textures),
            animations: self.files(side, &owner.animation_paths),
            animation_controllers: self.files(side, &owner.animation_controller_paths),
            render_controllers: self.files(side, &owner.render_controller_paths),
            ..look
        })
    }

    fn geometry(&mut self, side: &Side, path: &str, identifier: &str) -> Option<CiModelLook> {
        let declared = side.index.model_assets_for_path(path).seed_identifiers;
        if !declared.iter().any(|declared| declared == identifier) {
            return None;
        }
        Some(CiModelLook {
            identifier: identifier.to_owned(),
            geometry: self.file(side, path)?,
            ..CiModelLook::default()
        })
    }

    fn particle(&mut self, side: &Side, path: &str) -> Option<CiParticleLook> {
        let definition = self.file(side, path)?;
        let texture = match side.index.feature_visual_for_path(path) {
            FeatureVisual::Sprite { texture_path, .. } => self.file(side, &texture_path),
            _ => None,
        };
        Some(CiParticleLook {
            definition,
            texture,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::project_root;
    use super::super::changes::Change;
    use super::*;

    const ENTITY: &str = r#"{ "format_version": "1.10.0", "minecraft:client_entity": { "description": {
        "identifier": "demo:crab", // seen on the beach
        "geometry": { "default": "geometry.crab" },
        "textures": { "default": "textures/entity/crab" }
    } } }"#;

    fn geometry(identifier: &str, height: u32) -> String {
        format!(
            r#"{{ "format_version": "1.12.0", "minecraft:geometry": [{{
                "description": {{ "identifier": "{identifier}", "texture_width": 16, "texture_height": 16 }},
                "bones": [{{ "name": "body", "cubes": [{{ "origin": [0, 0, 0], "size": [4, {height}, 4], "uv": [0, 0] }}] }}]
            }}] }}"#
        )
    }

    fn project(files: &[(&str, &[u8])]) -> (tempfile::TempDir, ProjectRoot) {
        let folder = tempfile::tempdir().unwrap();
        let config: (&str, &[u8]) = (
            "config.json",
            br#"{"name":"d","packs":{"resourcePack":"RP"}}"#,
        );
        for (path, bytes) in files.iter().chain([&config]) {
            let path = folder.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        let root = project_root(&folder.path().join("config.json").to_string_lossy()).unwrap();
        (folder, root)
    }

    async fn compare(
        before: &[(&str, &[u8])],
        after: &[(&str, &[u8])],
        files: &[ChangedFile],
    ) -> CiVisuals {
        let (_before, before) = project(before);
        let (_after, after) = project(after);
        let config = parse_project_config(r#"{"name":"d","packs":{"resourcePack":"RP"}}"#).unwrap();
        collect(
            &Side::open(&before, &config).await.unwrap(),
            &Side::open(&after, &config).await.unwrap(),
            files,
        )
    }

    fn changed(change: Change, path: &str) -> ChangedFile {
        ChangedFile {
            change,
            path: path.into(),
            moved_from: None,
        }
    }

    #[tokio::test]
    async fn a_changed_texture_shows_on_the_entity_that_draws_it() {
        let model = geometry("geometry.crab", 4);
        let shared = [
            ("RP/entity/crab.json", ENTITY.as_bytes()),
            ("RP/models/entity/crab.geo.json", model.as_bytes()),
        ];
        let texture = "RP/textures/entity/crab.png";
        let before = [shared[0], shared[1], (texture, b"old".as_slice())];
        let after = [shared[0], shared[1], (texture, b"new".as_slice())];
        let files = [changed(Change::Modified, texture)];
        let visuals = compare(&before, &after, &files).await;
        let [CiVisual::Model {
            name,
            before: Some(old),
            after: Some(new),
        }, CiVisual::Texture { .. }] = visuals.items.as_slice()
        else {
            panic!("{visuals:#?}");
        };
        assert_eq!(name, "demo:crab");
        // Unchanged files are there once.
        assert_eq!((old.geometry, old.owner), (new.geometry, new.owner));
        assert_ne!(old.textures, new.textures);
        assert_eq!(visuals.files.len(), 4);
        let data = |index: usize| visuals.files[index].data.clone().unwrap();
        assert_eq!(data(new.textures[0]), BASE64_STANDARD.encode("new"));

        // A file whose content is the same on both sides isn't worth a look.
        assert_eq!(compare(&before, &before, &files).await.items, []);
    }

    #[tokio::test]
    async fn models_without_an_owner_and_moved_files_have_both_sides() {
        let (old, new) = (geometry("geometry.rock", 4), geometry("geometry.rock", 8));
        let (from, to) = ("RP/models/rock.geo.json", "RP/models/entity/rock.geo.json");
        let moved = ChangedFile {
            moved_from: Some(from.into()),
            ..changed(Change::Modified, to)
        };
        let sound = "RP/sounds/rock.ogg";
        let visuals = compare(
            &[(from, old.as_bytes()), (sound, b"gone")],
            &[(to, new.as_bytes())],
            &[moved, changed(Change::Removed, sound)],
        )
        .await;
        assert!(
            matches!(
                visuals.items.as_slice(),
                [
                    CiVisual::Model { name, before: Some(_), after: Some(_) },
                    CiVisual::Sound { before: Some(_), after: None, .. }
                ] if name == "geometry.rock"
            ),
            "{visuals:#?}"
        );
    }

    #[tokio::test]
    async fn what_does_not_fit_is_counted_and_leaves_nothing_behind() {
        let large = vec![0; MAX_FILE as usize];
        let paths = (0..5)
            .map(|index| format!("RP/textures/{index}.png"))
            .collect::<Vec<_>>();
        let after = paths
            .iter()
            .map(|path| (path.as_str(), large.as_slice()))
            .collect::<Vec<_>>();
        let files = paths
            .iter()
            .map(|path| changed(Change::Added, path))
            .collect::<Vec<_>>();
        let visuals = compare(&[], &after, &files).await;
        assert_eq!((visuals.items.len(), visuals.omitted), (3, 2));
        assert_eq!(visuals.files.len(), 3);
    }
}
