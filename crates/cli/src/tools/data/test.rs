//! `salp data test`: compile the data once, then check every example file the
//! way the editor and `salp check` do.
//!
//! `<folder>/tests/<file type>/valid/` holds files without any problem. Next
//! to `invalid/cow.json`, `cow.expected` lists each problem on a line of its
//! own. An example is checked alone, at a place where its file type belongs.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use camino::Utf8PathBuf;
use miette::{IntoDiagnostic, Result, WrapErr};
use salp_analysis::{ProjectDiagnostics, Severity, WorkspaceFileEntry, WorkspaceSnapshot};
use salp_bedrock_data::{BedrockData, SHARED, TARGET};
use salp_text::LineIndex;
use serde::Deserialize;

use crate::tools::ui;

const CONFIG: &str = "config.json";
/// A project with a folder for each type of pack.
const PROJECT: &str = r#"{
	"type": "minecraftBedrock",
	"name": "Example",
	"namespace": "example",
	"authors": ["example"],
	"packs": {
		"behaviorPack": "./BP",
		"resourcePack": "./RP",
		"skinPack": "./SP",
		"worldTemplate": "./WT"
	}
}
"#;

pub async fn run(folder: &Path, update: bool) -> Result<()> {
    let scratch = tempfile::tempdir().into_diagnostic()?;
    let bundle = scratch.path().join("data.bin");
    if let Err(problems) = super::compile(folder, &bundle).await? {
        eprintln!("{problems}");
        miette::bail!("the data has mistakes");
    }
    let bytes = std::fs::read(&bundle).into_diagnostic()?;
    BedrockData::from_versioned_bundle(bytes.into(), env!("CARGO_PKG_VERSION"))
        .and_then(salp_bedrock_data::initialize_bedrock_data)
        .into_diagnostic()?;

    let mut examples = Vec::new();
    for owner in [SHARED, TARGET] {
        collect(folder, owner, &mut examples)?;
    }
    if examples.is_empty() {
        miette::bail!(
            help = "Add files to <folder>/tests/<file type>/valid or invalid.",
            "No examples to test in {}",
            folder.display()
        );
    }
    let mut problems = Vec::new();
    let mut updated = 0;
    for example in &examples {
        match example.compare(example.check()?, update)? {
            Outcome::Same => {}
            Outcome::Updated => updated += 1,
            Outcome::Differs(problem) => problems.push(problem),
        }
    }
    for problem in &problems {
        eprintln!("{problem}\n");
    }
    if !problems.is_empty() {
        miette::bail!(
            "{} of {} examples differ from what is expected",
            problems.len(),
            examples.len()
        );
    }
    let written = match updated {
        0 => String::new(),
        updated => format!(", {updated} `.expected` files written"),
    };
    println!(
        "{}",
        ui::success(format!(
            "The data is fine, and so are {} examples{written}",
            examples.len()
        ))
    );
    Ok(())
}

/// How a file type finds its files, as far as an example needs it.
#[derive(Deserialize)]
struct FileType {
    id: String,
    #[serde(default)]
    detect: Detect,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Detect {
    #[serde(default)]
    pack_type: Strings,
    #[serde(default)]
    matcher: Strings,
}

/// One text, or a list of them.
#[derive(Default, Deserialize)]
#[serde(untagged)]
enum Strings {
    #[default]
    None,
    One(String),
    Many(Vec<String>),
}

impl Strings {
    fn first(&self, accept: impl Fn(&str) -> bool) -> Option<&str> {
        match self {
            Self::None => None,
            Self::One(text) => Some(text.as_str()).filter(|text| accept(text)),
            Self::Many(texts) => texts.iter().map(String::as_str).find(|text| accept(text)),
        }
    }
}

struct Example {
    /// Relative to the data's folder.
    name: String,
    file: PathBuf,
    file_type: String,
    /// Where the project holds it.
    place: String,
    valid: bool,
}

enum Outcome {
    Same,
    Updated,
    Differs(String),
}

/// The path that `matcher` takes `file` at: `entities/**/*` takes `a/b.json` at
/// `entities/a/b.json`, and `extensions/*/manifest.json` at
/// `extensions/a/manifest.json`.
fn place(matcher: &str, file: &str) -> String {
    let Some((before, after)) = matcher.split_once('*') else {
        return matcher.to_owned();
    };
    match after.rsplit_once('*').map_or(after, |(_, after)| after) {
        rest if rest.starts_with('/') => {
            let stem = file.split('.').next().unwrap_or(file);
            format!("{before}{}{rest}", stem.replace('/', "_"))
        }
        _ => format!("{before}{file}"),
    }
}

fn collect(folder: &Path, owner: &str, examples: &mut Vec<Example>) -> Result<()> {
    let tests = folder.join(owner).join("tests");
    for (id, directory) in entries(&tests)? {
        let definition = salp_bedrock_data::BedrockDataHandle::current()
            .and_then(|data| data.files(&format!("{owner}/fileDefinition/")))
            .into_diagnostic()?
            .iter()
            .filter_map(|file| serde_json::from_str::<FileType>(file.contents_utf8()?).ok())
            .find(|file_type| file_type.id == id)
            .ok_or_else(|| {
                miette::miette!("{owner}/tests/{id}: no file type in {owner}/ has the id `{id}`")
            })?;
        let pack = match definition.detect.pack_type.first(|_| true) {
            Some("behaviorPack") => "BP/",
            Some("resourcePack") => "RP/",
            Some("skinPack") => "SP/",
            Some("worldTemplate") => "WT/",
            _ => "",
        };
        let matcher = definition
            .detect
            .matcher
            .first(|matcher| !matcher.starts_with('!'))
            .unwrap_or("*");
        for (kind, directory) in entries(&directory)? {
            let valid = match kind.as_str() {
                "valid" => true,
                "invalid" => false,
                _ => {
                    miette::bail!("{owner}/tests/{id}/{kind}: use `valid` or `invalid`");
                }
            };
            let mut files = Vec::new();
            walk(&directory, "", &mut files)?;
            for relative in files {
                let file = directory.join(&relative);
                if relative.ends_with(".expected") {
                    if valid || example_of(&file)?.is_none() {
                        miette::bail!("{}: no example in `invalid` belongs to it", file.display());
                    }
                    continue;
                }
                examples.push(Example {
                    name: format!("{owner}/tests/{id}/{kind}/{relative}"),
                    place: format!("{pack}{}", place(matcher, &relative)),
                    file_type: id.clone(),
                    file,
                    valid,
                });
            }
        }
    }
    Ok(())
}

/// The names and paths in `directory`, sorted; none if it doesn't exist.
fn entries(directory: &Path) -> Result<Vec<(String, PathBuf)>> {
    if !directory.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(directory).into_diagnostic()? {
        let entry = entry.into_diagnostic()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with('.') {
            entries.push((name, entry.path()));
        }
    }
    entries.sort();
    Ok(entries)
}

/// Every file below `directory`, relative to where the walk began.
fn walk(directory: &Path, prefix: &str, files: &mut Vec<String>) -> Result<()> {
    for (name, path) in entries(directory)? {
        if path.is_dir() {
            walk(&path, &format!("{prefix}{name}/"), files)?;
        } else {
            files.push(format!("{prefix}{name}"));
        }
    }
    Ok(())
}

/// The example a `.expected` file describes.
fn example_of(expected: &Path) -> Result<Option<PathBuf>> {
    let parent = expected.parent().unwrap_or(expected);
    Ok(entries(parent)?
        .into_iter()
        .map(|(_, path)| path)
        .find(|path| path != expected && path.file_stem() == expected.file_stem()))
}

impl Example {
    /// The problems of the example, one per line.
    fn check(&self) -> Result<String> {
        let text = std::fs::read_to_string(&self.file)
            .into_diagnostic()
            .wrap_err_with(|| self.name.clone())?;
        let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().into_diagnostic()?;
        let read_as = catalog.classify(&self.place, &text);
        if read_as != Some(self.file_type.as_str()) {
            miette::bail!(
                "{}: Salp takes this file for {}. Its content has to fit its file type",
                self.name,
                read_as.map_or("no known file type".into(), |id| format!("`{id}`"))
            );
        }
        // An example of `config.json` configures itself.
        let config = match self.place == CONFIG {
            true => text.as_str(),
            false => PROJECT,
        };
        let source: Arc<str> = text.as_str().into();
        let project = ProjectDiagnostics::new(WorkspaceSnapshot {
            root_uri: "file:///example".into(),
            config_source: config.to_owned(),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: self.place.clone(),
                source,
            }],
            revision: 0,
        })
        .into_diagnostic()
        .wrap_err_with(|| self.name.clone())?;
        let mut lines = String::new();
        for file in project.analyze(std::slice::from_ref(&self.place)) {
            let positions = LineIndex::new(&file.source);
            for problem in &file.findings {
                let severity = match problem.severity {
                    Severity::Warning => "warning",
                    Severity::Info => "info",
                    Severity::Hint => "hint",
                    _ => "error",
                };
                let start = positions.position(&file.source, problem.range.start);
                let message = problem.message.split_whitespace().collect::<Vec<_>>();
                lines.push_str(&format!(
                    "{}:{} {severity} [{}] {}\n",
                    start.line + 1,
                    start.character + 1,
                    problem.rule,
                    message.join(" ")
                ));
            }
        }
        Ok(lines)
    }

    fn compare(&self, found: String, update: bool) -> Result<Outcome> {
        if self.valid {
            return Ok(match found.is_empty() {
                true => Outcome::Same,
                false => Outcome::Differs(format!("{}\n{}", self.name, indent("+", &found))),
            });
        }
        if found.is_empty() {
            let message = "Salp finds no problem; move it to `valid` or fix the schema";
            return Ok(Outcome::Differs(format!("{}\n  {message}", self.name)));
        }
        let path = Utf8PathBuf::from_path_buf(self.file.with_extension("expected"))
            .map_err(|path| miette::miette!("{} is not valid UTF-8", path.display()))?;
        let expected = match std::fs::read_to_string(&path) {
            // Git may write other line breaks.
            Ok(text) => Some(text.replace("\r\n", "\n")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error).into_diagnostic().wrap_err(path),
        };
        if expected.as_deref() == Some(found.as_str()) {
            return Ok(Outcome::Same);
        }
        if update {
            std::fs::write(&path, found).into_diagnostic()?;
            return Ok(Outcome::Updated);
        }
        let Some(expected) = expected else {
            return Ok(Outcome::Differs(format!(
                "{}\n  it has no `.expected` file; write it with `salp data test --update`\n{}",
                self.name,
                indent("+", &found)
            )));
        };
        let only = |lines: &str, other: &str| {
            let lines = lines
                .lines()
                .filter(|line| !other.lines().any(|known| known == *line));
            lines.map(|line| format!("{line}\n")).collect::<String>()
        };
        Ok(Outcome::Differs(format!(
            "{}\n{}{}",
            self.name,
            indent("-", &only(&expected, &found)),
            indent("+", &only(&found, &expected))
        )))
    }
}

/// `-` marks a problem that is expected but missing, `+` one that isn't expected.
fn indent(mark: &str, lines: &str) -> String {
    lines
        .lines()
        .map(|line| format!("  {mark} {line}\n"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn examples_go_where_their_file_type_belongs() {
        for (matcher, file, expected) in [
            ("entities/**/*", "cow.json", "entities/cow.json"),
            ("entities/*", "farm/cow.json", "entities/farm/cow.json"),
            ("font/**/*.json", "a.json", "font/a.json"),
            ("biomes_client.json", "a.json", "biomes_client.json"),
            (
                "salp/extensions/*/manifest.json",
                "a.json",
                "salp/extensions/a/manifest.json",
            ),
            ("**/*", "a.js", "a.js"),
        ] {
            assert_eq!(place(matcher, file), expected, "{matcher}");
        }
    }
}
