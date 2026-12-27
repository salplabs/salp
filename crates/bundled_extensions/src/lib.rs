//! The extensions Salp ships. They use the same manifest as a project's own
//! extensions, which override their hooks by name. Their languages are linked
//! into Salp instead of loaded from WebAssembly. An extension that is its own
//! crate embeds its files itself; the others are read from `extensions/`.

use std::sync::LazyLock;

use salp_project_config::extension::{manifest_id, ExtensionManifest, LanguageContribution};

macro_rules! file {
    ($extension:literal, $path:literal) => {
        (
            concat!("salp/extensions/", $extension, "/", $path),
            include_str!(concat!("../../../extensions/", $extension, "/", $path)),
        )
    };
}

/// Files of the extensions without a crate of their own.
const FOLDER_FILES: &[(&str, &str)] = &[
    file!("loop", "manifest.json"),
    file!("loop", "transformers/loop.ts"),
    file!("components", "manifest.json"),
    file!("components", "transformers/components.ts"),
];

/// Extensions that are crates, with their id and files.
const CRATES: &[(&str, &[(&str, &str)])] = &[
    (salp_extension_yaml::ID, salp_extension_yaml::FILES),
    (
        salp_extension_blockbench::ID,
        salp_extension_blockbench::FILES,
    ),
];

/// Every bundled extension file, at its project path.
pub fn files() -> &'static [(&'static str, &'static str)] {
    static FILES: LazyLock<Vec<(&'static str, &'static str)>> = LazyLock::new(|| {
        let crates = CRATES.iter().flat_map(|(id, files)| {
            files.iter().map(move |(path, source)| {
                let path: &'static str =
                    Box::leak(format!("salp/extensions/{id}/{path}").into_boxed_str());
                (path, *source)
            })
        });
        FOLDER_FILES.iter().copied().chain(crates).collect()
    });
    &FILES
}

/// All bundled manifests, without loading any executable extension code.
pub fn manifests() -> &'static [ExtensionManifest] {
    static MANIFESTS: LazyLock<Vec<ExtensionManifest>> = LazyLock::new(|| {
        files()
            .iter()
            .filter_map(|(path, source)| {
                let id = manifest_id(path)?;
                Some(ExtensionManifest::parse(source, id).expect("valid bundled manifest"))
            })
            .collect()
    });
    &MANIFESTS
}

/// The ids of the bundled extensions.
pub fn extension_ids() -> impl Iterator<Item = &'static str> {
    manifests().iter().map(|manifest| manifest.id.as_str())
}

/// Whether a bundled extension contributes the build loader `name`.
pub fn is_loader(name: &str) -> bool {
    manifests()
        .iter()
        .flat_map(|manifest| &manifest.contributes.loaders)
        .any(|loader| loader.name == name)
}

/// The language contributions of the bundled extensions, with their extension ids.
pub fn language_contributions() -> &'static [(String, LanguageContribution)] {
    static CONTRIBUTIONS: LazyLock<Vec<(String, LanguageContribution)>> = LazyLock::new(|| {
        manifests()
            .iter()
            .flat_map(|manifest| {
                manifest
                    .contributes
                    .languages
                    .iter()
                    .map(|language| (manifest.id.clone(), language.clone()))
            })
            .collect()
    });
    &CONTRIBUTIONS
}

/// Build loader names for a bundled language contribution.
pub fn language_loaders<'a>(
    extension: &str,
    language: &'a str,
) -> impl Iterator<Item = &'static str> + use<'a> {
    manifests()
        .iter()
        .find(|manifest| manifest.id == extension)
        .into_iter()
        .flat_map(|manifest| &manifest.contributes.loaders)
        .filter(move |loader| loader.language.as_deref() == Some(language))
        .map(|loader| loader.name.as_str())
}

/// Whether a bundled language reads `path`.
pub fn is_language_path(path: &str) -> bool {
    language_contributions()
        .iter()
        .any(|(_, language)| language.matches(path))
}

#[cfg(feature = "languages")]
mod languages;
#[cfg(feature = "languages")]
pub use languages::{language_for, languages};
