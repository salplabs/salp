//! Mojang's `bedrock-samples`, indexed like a project.

use std::error::Error;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use salp_bedrock::{BedrockProjectFile, ProjectIndexSession};
use salp_bedrock_catalog::{BedrockProjectSettings, PackRoots};

const BEHAVIOR_PACK: &str = "behavior_pack";
const RESOURCE_PACK: &str = "resource_pack";

/// The files of both packs. Textures and sounds have no contents.
pub fn read(samples: &Path) -> Result<Vec<BedrockProjectFile>, Box<dyn Error>> {
    let mut files = Vec::new();
    for pack in [BEHAVIOR_PACK, RESOURCE_PACK] {
        let directory = samples.join(pack);
        if !directory.is_dir() {
            return Err(format!("{} has no {pack}", samples.display()).into());
        }
        collect_files(samples, &directory, &mut files)?;
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

pub fn roots() -> PackRoots {
    PackRoots {
        behavior_pack: Some(BEHAVIOR_PACK.into()),
        resource_pack: Some(RESOURCE_PACK.into()),
        ..PackRoots::default()
    }
}

pub fn index(files: Vec<BedrockProjectFile>) -> ProjectIndexSession {
    ProjectIndexSession::from_files(BedrockProjectSettings::default(), files, roots())
}

fn collect_files(
    root: &Path,
    directory: &Path,
    files: &mut Vec<BedrockProjectFile>,
) -> Result<(), Box<dyn Error>> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            collect_files(root, &path, files)?;
            continue;
        }
        // Textures and sounds only count by their path.
        let is_json = path
            .extension()
            .is_some_and(|extension| extension == "json");
        let source: Arc<str> = if is_json {
            String::from_utf8_lossy(&fs::read(&path)?).into()
        } else {
            "".into()
        };
        files.push(BedrockProjectFile {
            path: salp_fs::normalize_slashes(&path.strip_prefix(root)?.to_string_lossy()),
            source: source.into(),
        });
    }
    Ok(())
}
