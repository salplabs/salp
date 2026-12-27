//! YAML pack files for Salp. The extension's files are always available;
//! the language that reads them is the default `language` feature.

/// The extension id, which is also its folder name in a project.
pub const ID: &str = "yaml";

/// The manifest and every other file Salp ships with the extension, at their
/// paths inside it. The language is linked in, not loaded from a file.
pub const FILES: &[(&str, &str)] = &[("manifest.json", include_str!("../manifest.json"))];

#[cfg(feature = "language")]
mod complete;
#[cfg(feature = "language")]
mod quick_fix;

#[cfg(feature = "language")]
const INDENT_WIDTH: usize = 2;
#[cfg(feature = "language")]
mod language;
#[cfg(feature = "language")]
mod parse;

#[cfg(feature = "language")]
pub use language::Yaml;

#[cfg(feature = "language")]
pub static LANGUAGE: Yaml = Yaml;

#[cfg(feature = "guest")]
salp_extension::export_language!(Yaml);
