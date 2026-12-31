//! `salp version`: show or raise the version in the manifests of the project's
//! packs, which releases carry.

use std::collections::BTreeSet;

use camino::{Utf8Path, Utf8PathBuf};
use miette::{IntoDiagnostic, Result};
use salp_export::SourceManifest;
use salp_fs::{FileMutation, FileMutationBatch, PathKey, ProjectFs, ProjectFsExt};
use salp_project_config::parse_project_config;
use serde::Serialize;

use super::export::dotted;
use super::{project_root, report, ui};

/// What to make of the current version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionChange {
    Major,
    Minor,
    Patch,
    Exact([u32; 3]),
}

impl std::str::FromStr for VersionChange {
    type Err = String;

    fn from_str(text: &str) -> std::result::Result<Self, String> {
        match text {
            "major" => Ok(Self::Major),
            "minor" => Ok(Self::Minor),
            "patch" => Ok(Self::Patch),
            exact => salp_export::parse_version(exact)
                .map(Self::Exact)
                .ok_or_else(|| {
                    "use patch, minor, major or a version A.B.C with numbers up to 65535".to_owned()
                }),
        }
    }
}

impl VersionChange {
    fn apply(self, [major, minor, patch]: [u32; 3]) -> Result<[u32; 3]> {
        let next = match self {
            Self::Major => [major + 1, 0, 0],
            Self::Minor => [major, minor + 1, 0],
            Self::Patch => [major, minor, patch + 1],
            Self::Exact(version) => version,
        };
        if next.iter().any(|part| *part > u32::from(u16::MAX)) {
            miette::bail!("Minecraft takes no version part above 65535");
        }
        Ok(next)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VersionReport {
    /// The highest version of the packs, which release tags are compared with.
    version: String,
    /// Before the change, when one was asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    previous: Option<String>,
    packs: Vec<PackReport>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PackReport {
    id: String,
    manifest: String,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous: Option<String>,
}

pub async fn run(change: Option<VersionChange>, config: &str, json: bool) -> Result<()> {
    let project = project_root(config)?;
    let source = project
        .fs
        .read_to_string(&project.config_file)
        .await
        .into_diagnostic()?;
    let config = parse_project_config(&source).map_err(miette::Report::new)?;
    let mut packs = Vec::<(String, Utf8PathBuf, SourceManifest)>::new();
    for (id, root) in &config.packs {
        let folder = root.trim_start_matches("./").trim_end_matches('/');
        let folder = if folder == "." { "" } else { folder };
        let path = Utf8Path::new(folder).join("manifest.json");
        if packs.iter().any(|(_, known, _)| *known == path) {
            continue;
        }
        if !project.fs.exists(&path).await.into_diagnostic()? {
            eprintln!(
                "{} `{id}` has no `{path}`, so it has no version",
                ui::warning("Skipped")
            );
            continue;
        }
        let manifest = project
            .fs
            .read_to_string(&path)
            .await
            .into_diagnostic()
            .and_then(|source| SourceManifest::parse(&source))
            .map_err(|error| error.wrap_err(format!("cannot read the version of `{path}`")))?;
        packs.push((id.clone(), path, manifest));
    }
    let Some(current) = packs.iter().map(|(.., manifest)| manifest.version).max() else {
        miette::bail!("the project has no pack manifests to read a version from");
    };
    let next = match change {
        Some(change) => change.apply(current)?,
        None => current,
    };
    if change.is_some() {
        let ids = packs
            .iter()
            .map(|(.., manifest)| manifest.id)
            .collect::<BTreeSet<_>>();
        let originals = packs
            .iter()
            .map(|(_, path, manifest)| {
                (
                    PathKey::from(path.as_path()),
                    manifest.document().source().as_bytes().to_vec(),
                )
            })
            .collect();
        let edits = packs
            .iter()
            .map(|(_, path, manifest)| FileMutation::WriteShared {
                path: path.clone(),
                bytes: manifest.with_version(next, &ids).into_bytes().into(),
            })
            .collect();
        FileMutationBatch::from_originals(edits, originals)
            .commit_in_order(project.fs.as_ref())
            .await
            .into_diagnostic()?;
    }

    if json {
        let previous = |version| change.map(|_| dotted(version));
        return report::success(
            "version",
            VersionReport {
                version: dotted(next),
                previous: previous(current),
                packs: packs
                    .into_iter()
                    .map(|(id, path, manifest)| PackReport {
                        id,
                        manifest: path.into_string(),
                        version: dotted(if change.is_some() {
                            next
                        } else {
                            manifest.version
                        }),
                        previous: previous(manifest.version),
                    })
                    .collect(),
            },
        );
    }
    let shown = |version| {
        if change.is_some() && version != next {
            format!("{} → {}", dotted(version), dotted(next))
        } else {
            dotted(version)
        }
    };
    println!("{} {}", ui::heading("Version"), shown(current));
    for (_, path, manifest) in &packs {
        println!("  {}  {}", ui::path(path), shown(manifest.version));
    }
    if next < current {
        eprintln!(
            "{} Minecraft doesn't replace an installed pack with a lower version",
            ui::warning("Lower:")
        );
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_failed_version_change_restores_other_manifests_and_dependencies() {
        check_failed_manifest("RP").await;
    }

    #[tokio::test]
    async fn a_failed_version_change_skips_later_manifests() {
        check_failed_manifest("BP").await;
    }

    async fn check_failed_manifest(pack: &str) {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let config = root.join("config.json");
        std::fs::write(
            &config,
            r#"{"name":"versions","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
        )
        .unwrap();
        let bp = root.join("BP/manifest.json");
        let rp = root.join("RP/manifest.json");
        let resource = "22222222-2222-4222-8222-222222222222";
        let behavior = "11111111-1111-4111-8111-111111111111";
        for (path, id, kind) in [(&bp, behavior, "data"), (&rp, resource, "resources")] {
            std::fs::create_dir(path.parent().unwrap()).unwrap();
            let mut manifest = serde_json::json!({"format_version":2, "header":{"name":"P","uuid":id,"version":[1,0,0]},"modules":[{"type":kind,"uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]});
            if id == behavior {
                manifest["dependencies"] = serde_json::json!([{"uuid":resource,"version":[1,0,0]}]);
            }
            std::fs::write(path, manifest.to_string()).unwrap();
        }
        let change = || run(Some(VersionChange::Patch), config.to_str().unwrap(), false);
        let blocked = root.join(pack).join("manifest.json");
        std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o444)).unwrap();
        // Privileged users can still write this file.
        if std::fs::File::options().write(true).open(&blocked).is_ok() {
            return;
        }
        let before = std::fs::read(&bp).unwrap();
        let modified = || std::fs::metadata(&rp).unwrap().modified().unwrap();
        if blocked == bp {
            // An error in the first pack must prevent even a temporary
            // write to a later pack that could itself fail to roll back.
            std::fs::File::options()
                .write(true)
                .open(&rp)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH)
                .unwrap();
        }
        let stamp = modified();
        assert!(change().await.is_err());
        assert_eq!(std::fs::read(&bp).unwrap(), before);
        if blocked == bp {
            assert_eq!(modified(), stamp);
        }
        std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o644)).unwrap();
        change().await.unwrap();
        for path in [bp, rp] {
            let manifest: serde_json::Value =
                serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(manifest["header"]["version"], serde_json::json!([1, 0, 1]));
        }
    }
}
