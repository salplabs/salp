//! The Blockbench extension's build files, embedded from this folder so Salp
//! can ship them wherever the extension lives. Its app UI is the npm package
//! in the same folder.

/// The extension id, which is also its folder name in a project.
pub const ID: &str = "blockbench";

/// The manifest and every file its build hooks load, at their paths inside
/// the extension.
pub const FILES: &[(&str, &str)] = &[
    ("manifest.json", include_str!("../manifest.json")),
    ("bbmodel.ts", include_str!("../bbmodel.ts")),
    ("loaders/bbmodel.ts", include_str!("../loaders/bbmodel.ts")),
];

#[cfg(test)]
mod tests {
    /// Every file the manifest names is embedded, and nothing the hooks
    /// import is missing.
    #[test]
    fn embeds_the_manifest_hooks_and_their_imports() {
        let paths = super::FILES
            .iter()
            .map(|(path, _)| *path)
            .collect::<Vec<_>>();
        let manifest = super::FILES[0].1;
        for (path, source) in super::FILES {
            if path.ends_with(".ts") && *path != "bbmodel.ts" {
                assert!(manifest.contains(path), "{path} is not a manifest hook");
                assert!(
                    source.contains("from '../bbmodel'"),
                    "{path} imports the converter"
                );
            }
        }
        assert!(paths.contains(&"bbmodel.ts"));
    }
}
