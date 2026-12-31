//! The `packContents` finalizer: Bedrock's pack inventories, written from
//! the files in the build.

use salp_pipeline::{FinalizeCx, FinalizedFile, Finalizer, ModuleContent, PipelineError};
use serde_json::{json, Value};

pub(crate) const CONTENTS: &str = "contents.json";
pub(crate) const TEXTURES_LIST: &str = "textures/textures_list.json";

pub(crate) struct PackContentsFinalizer;

impl Finalizer for PackContentsFinalizer {
    fn id(&self) -> String {
        "packContents".into()
    }

    fn finalize(&self, cx: &mut FinalizeCx<'_>) -> Result<Vec<FinalizedFile>, PipelineError> {
        Ok(pack_contents(cx.pack.files)
            .into_iter()
            .map(|(path, value)| FinalizedFile {
                path: path.into(),
                content: ModuleContent::json(value),
            })
            .collect())
    }
}

/// `contents.json` for a pack holding `files` (pack-relative, sorted), and
/// `textures/textures_list.json` when it has textures. Each lists itself.
pub(crate) fn pack_contents(files: &[String]) -> Vec<(&'static str, Value)> {
    let textures = files
        .iter()
        .filter_map(|path| texture_name(path))
        .collect::<Vec<_>>();
    let mut written = vec![CONTENTS];
    if !textures.is_empty() {
        written.push(TEXTURES_LIST);
    }
    let mut listed = files
        .iter()
        .map(String::as_str)
        .chain(written.iter().copied())
        .collect::<Vec<_>>();
    listed.sort_unstable();
    listed.dedup();
    let contents = json!({
        "content": listed.iter().map(|path| json!({ "path": path })).collect::<Vec<_>>()
    });
    let mut outputs = vec![(CONTENTS, contents)];
    if !textures.is_empty() {
        outputs.push((TEXTURES_LIST, json!(textures)));
    }
    outputs
}

/// `textures/blocks/stone` for `textures/blocks/stone.png`.
fn texture_name(path: &str) -> Option<&str> {
    let (stem, extension) = path.strip_prefix("textures/")?.rsplit_once('.')?;
    (salp_editor_types::is_image_extension(extension) && !stem.ends_with('/'))
        .then(|| &path[..path.len() - extension.len() - 1])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| (*path).to_owned()).collect()
    }

    #[test]
    fn contents_lists_the_pack_files_and_itself() {
        let outputs = pack_contents(&files(&["entities/a.json", "manifest.json"]));
        assert_eq!(
            outputs,
            [(
                CONTENTS,
                json!({ "content": [
                    { "path": "contents.json" },
                    { "path": "entities/a.json" },
                    { "path": "manifest.json" },
                ]})
            )]
        );
    }

    #[test]
    fn a_pack_with_textures_also_gets_a_textures_list() {
        let outputs = pack_contents(&files(&[
            "manifest.json",
            "textures/blocks/stone.PNG",
            "textures/ignored.txt",
            "textures/ui/icon.tga",
        ]));
        assert_eq!(
            outputs[1],
            (
                TEXTURES_LIST,
                json!(["textures/blocks/stone", "textures/ui/icon"])
            )
        );
        let listed = outputs[0].1["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["path"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert!(listed.contains(&TEXTURES_LIST));
    }
}
