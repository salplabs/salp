use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, IsTerminal, Write};

use base64::Engine;
use camino::{Utf8Path, Utf8PathBuf};
use miette::{IntoDiagnostic, Result};
use salp_fs::{NativeFs, ProjectFs};
use salp_project::scaffold::{project_types as catalog_project_types, ScaffoldProjectType};
use salp_project::{
    scaffold_catalog, validate_project_name, validate_scaffold_options, ScaffoldError,
    ScaffoldFileSelection, ScaffoldOptions, ScaffoldPackType,
};
use salp_protocol::ProjectRequest;
use thiserror::Error;

use super::ui;
use crate::native_host::CliHost;

#[derive(Debug, Error, miette::Diagnostic)]
#[error("invalid project name `{name}`")]
#[diagnostic(
    code(salp::create::invalid_name),
    help("use one simple directory name; paths, `.`, and `..` are not allowed")
)]
struct InvalidProjectName {
    name: String,
}

#[derive(Debug, Error, miette::Diagnostic)]
#[error("project directory `{name}` already exists")]
#[diagnostic(
    code(salp::create::already_exists),
    help("choose another name or pass `--force` to replace this direct child directory")
)]
struct ProjectAlreadyExists {
    name: String,
}

#[derive(Debug, Error, miette::Diagnostic)]
#[error("this folder already has a config.json")]
#[diagnostic(
    code(salp::create::already_a_project),
    help("Salp works with it as it is; run `salp check` to see what it still needs")
)]
struct AlreadyAProject;

/// The name of the current directory, for a project created in it.
fn current_directory_name() -> Result<String> {
    let cwd = std::env::current_dir().into_diagnostic()?;
    cwd.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or_else(|| miette::miette!("the current directory has no name to give the project"))
}

#[allow(clippy::too_many_arguments)]
pub async fn run(
    name: Option<String>,
    force: bool,
    project_types: Vec<String>,
    behavior_depends_on_resource: bool,
    resource_depends_on_behavior: bool,
    description: Option<String>,
    author: Option<String>,
    namespace: Option<String>,
    target_version: Option<String>,
    experimental_gameplay: Vec<String>,
    individual_files: Vec<String>,
    individual_file_values: Vec<String>,
    icon: Option<String>,
    add_manifest_metadata: bool,
    bds_project: bool,
    non_interactive: bool,
) -> Result<()> {
    let interactive = !non_interactive && io::stdin().is_terminal() && io::stdout().is_terminal();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut prompts = PromptHelper::new(stdin.lock(), stdout.lock());
    let in_place = name.as_deref().map(str::trim) == Some(".");
    if in_place {
        if force {
            miette::bail!(
                help = "Without `--force`, `salp create .` keeps the files here and adds what is missing.",
                "--force replaces a project folder, so it can't be used with `.`"
            );
        }
        if std::path::Path::new("config.json").exists() {
            return Err(miette::Report::new(AlreadyAProject));
        }
    }
    let project_name = match name {
        Some(_) if in_place => current_directory_name()?,
        Some(value) => value.trim().to_owned(),
        None if interactive => prompts.required("Project name", None)?,
        None => {
            return Err(miette::Report::msg(
                "salp create requires NAME when stdin is not a TTY; pass a name, `.` for the current directory, or use an interactive terminal",
            ));
        }
    };

    validate_project_name(&project_name).map_err(|err| match err {
        ScaffoldError::InvalidName { name } => miette::Report::new(InvalidProjectName { name }),
        other => miette::Report::msg(other.to_string()),
    })?;

    let mut options = ScaffoldOptions::new(&project_name);

    let catalog = catalog_project_types();
    let selected_pack_types = if project_types.is_empty() {
        let default_id = catalog
            .first()
            .map(|kind| kind.id.clone())
            .ok_or_else(|| miette::Report::msg("the scaffold catalog has no project types"))?;
        let ids = if interactive {
            prompts.project_types(&catalog, &default_id)?
        } else {
            vec![default_id]
        };
        pack_types_for(&catalog, &ids)?
    } else {
        pack_types_for(&catalog, &project_types)?
    };

    let description = prompts.optional_value(description, interactive, "Description", "")?;
    let author = prompts.optional_value(author, interactive, "Author", "")?;
    let namespace = prompts
        .optional_value(namespace, interactive, "Namespace", "")?
        .trim()
        .to_owned();
    let target_version = match target_version {
        Some(value) => value,
        None if interactive => prompts.prompt("Target version", &options.target_version)?,
        None => options.target_version.clone(),
    };
    let behavior_depends_on_resource = behavior_depends_on_resource
        || (interactive
            && selected_pack_types.contains(&ScaffoldPackType::BehaviorPack)
            && selected_pack_types.contains(&ScaffoldPackType::ResourcePack)
            && prompts.bool("Behavior Pack depends on Resource Pack", false)?);
    let resource_depends_on_behavior = resource_depends_on_behavior
        || (interactive
            && selected_pack_types.contains(&ScaffoldPackType::BehaviorPack)
            && selected_pack_types.contains(&ScaffoldPackType::ResourcePack)
            && prompts.bool("Resource Pack depends on Behavior Pack", false)?);

    let experimental_gameplay = if experimental_gameplay.is_empty() && interactive {
        parse_csv(&prompts.prompt(
            "Experimental gameplay IDs (comma-separated, blank for none)",
            "",
        )?)?
    } else {
        experimental_gameplay
    };
    let individual_files = if individual_files.is_empty() && interactive {
        parse_csv(&prompts.prompt(
            "Individual-file preset IDs (comma-separated, blank for none)",
            "",
        )?)?
    } else {
        individual_files
    };
    let icon_path = match icon {
        Some(path) => Some(path),
        None if interactive => Some(prompts.prompt("PNG icon path (blank for default icon)", "")?),
        None => None,
    };
    let icon = match icon_path {
        Some(path) if !path.trim().is_empty() => {
            Some(std::fs::read(path.trim()).into_diagnostic()?)
        }
        _ => None,
    };
    let add_manifest_metadata = add_manifest_metadata
        || (interactive && prompts.bool("Add metadata directly to manifests", false)?);
    let bds_project = bds_project || (interactive && prompts.bool("BDS project", false)?);

    options.pack_types = selected_pack_types;
    options.behavior_pack_depends_on_resource_pack = behavior_depends_on_resource;
    options.resource_pack_depends_on_behavior_pack = resource_depends_on_behavior;
    options.description = description;
    options.author = author;
    options.namespace = (!namespace.is_empty()).then_some(namespace);
    options.target_version = target_version;
    for id in experimental_gameplay {
        options.experimental_gameplay.insert(id, true);
    }
    options.individual_files = individual_files
        .into_iter()
        .map(|id| ScaffoldFileSelection {
            id,
            values: BTreeMap::new(),
        })
        .collect();
    for value in individual_file_values {
        let (preset, value) = value.split_once('=').ok_or_else(|| {
            miette::Report::msg("--individual-file-value must use PRESET.KEY=VALUE")
        })?;
        let (preset_id, key) = preset.split_once('.').ok_or_else(|| {
            miette::Report::msg("--individual-file-value must use PRESET.KEY=VALUE")
        })?;
        let preset_info = scaffold_catalog().into_diagnostic()?
            .individual_files
            .into_iter()
            .find(|info| info.id == preset_id)
            .ok_or_else(|| {
                miette::Report::msg(format!(
                    "unknown individual-file preset `{preset_id}`; use a standalone file preset from `salp create --help`"
                ))
            })?;
        if !preset_info.values.iter().any(|value| value == key) {
            let accepted = if preset_info.values.is_empty() {
                "no configurable values"
            } else {
                "an accepted preset value"
            };
            return Err(miette::Report::msg(format!(
                "individual-file preset `{preset_id}` accepts {accepted}"
            )));
        }
        let selection = options
            .individual_files
            .iter_mut()
            .find(|selection| selection.id == preset_id)
            .ok_or_else(|| {
                miette::Report::msg(format!(
                    "value supplied for individual-file preset `{preset_id}` which was not selected"
                ))
            })?;
        selection.values.insert(key.into(), value.into());
    }
    options.icon = icon;
    options.add_manifest_metadata = add_manifest_metadata;
    options.bds_project = bds_project;

    validate_scaffold_options(&options).into_diagnostic()?;

    let fs = NativeFs::cwd().into_diagnostic()?;
    let root = Utf8Path::new(if in_place { "." } else { &project_name });
    if in_place {
        // Existing packs and files stay; scaffolding adds what is missing.
    } else if fs.exists(root).await.into_diagnostic()? {
        if !force {
            return Err(miette::Report::new(ProjectAlreadyExists {
                name: project_name,
            }));
        }
        fs.remove_dir_all(root).await.into_diagnostic()?;
    }
    if !in_place {
        fs.create_dir_all(root).await.into_diagnostic()?;
    }

    let mut project_path = std::env::current_dir().into_diagnostic()?;
    if !in_place {
        project_path.push(&project_name);
    }
    let project_path = Utf8PathBuf::from_path_buf(project_path)
        .map_err(|path| miette::miette!("project path is not valid UTF-8: {}", path.display()))?;
    let service = CliHost::service();
    service
        .request(ProjectRequest::scaffold(
            salp_protocol::ProjectScaffoldRequest {
                path: project_path.as_str().into(),
                options: scaffold_request_from_options(&options)?,
            },
        ))
        .await
        .map_err(super::diagnostics::host_error_report)?;

    println!("{} project `{project_name}`", ui::success("Created"));
    println!("  {}", ui::label("Next steps"));
    if !in_place {
        println!("    cd {}", quoted(&project_name));
    }
    println!("    salp dev");
    Ok(())
}

/// `name` as a shell argument.
fn quoted(name: &str) -> String {
    let plain = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '.');
    if name.chars().all(plain) {
        name.to_owned()
    } else {
        format!("'{}'", name.replace('\'', "'\\''"))
    }
}

fn scaffold_request_from_options(
    options: &ScaffoldOptions,
) -> Result<salp_protocol::ScaffoldRequest> {
    Ok(salp_protocol::ScaffoldRequest {
        name: options.name.clone(),
        pack_types: Some(options.pack_types.iter().copied().collect()),
        behavior_pack_depends_on_resource_pack: options.behavior_pack_depends_on_resource_pack,
        resource_pack_depends_on_behavior_pack: options.resource_pack_depends_on_behavior_pack,
        description: (!options.description.is_empty()).then(|| options.description.clone()),
        author: (!options.author.is_empty()).then(|| options.author.clone()),
        namespace: options.namespace.clone(),
        target_version: Some(options.target_version.clone()),
        experimental_gameplay: (!options.experimental_gameplay.is_empty())
            .then(|| options.experimental_gameplay.clone()),
        individual_files: options.individual_files.clone(),
        icon: options
            .icon
            .as_ref()
            .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes)),
        add_manifest_metadata: options.add_manifest_metadata,
        bds_project: options.bds_project,
    })
}

/// `--type` values: the catalog's project type ids, each described by its label.
pub fn type_parser() -> clap::builder::PossibleValuesParser {
    clap::builder::PossibleValuesParser::new(
        catalog_project_types()
            .into_iter()
            .map(|kind| clap::builder::PossibleValue::new(kind.id).help(kind.label)),
    )
}

fn type_ids(catalog: &[ScaffoldProjectType]) -> String {
    catalog
        .iter()
        .map(|kind| kind.id.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

/// Union of the packs of every selected project type id.
fn pack_types_for(
    catalog: &[ScaffoldProjectType],
    ids: &[String],
) -> Result<BTreeSet<ScaffoldPackType>> {
    let mut result = BTreeSet::new();
    for id in ids.iter().map(|id| id.trim()).filter(|id| !id.is_empty()) {
        let kind = catalog.iter().find(|kind| kind.id == id).ok_or_else(|| {
            miette::Report::msg(format!(
                "unknown project type `{id}`; use one of: {}",
                type_ids(catalog)
            ))
        })?;
        result.extend(kind.pack_types.iter().copied());
    }
    if result.is_empty() {
        return Err(miette::Report::msg(format!(
            "at least one --type is required; use one of: {}",
            type_ids(catalog)
        )));
    }
    Ok(result)
}

fn parse_csv(value: &str) -> Result<Vec<String>> {
    Ok(value
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

/// Small dependency-free prompt adapter so interactive create flows can be
/// tested with cursors instead of a terminal.
struct PromptHelper<R, W> {
    input: R,
    output: W,
}

impl<R: BufRead, W: Write> PromptHelper<R, W> {
    fn new(input: R, output: W) -> Self {
        Self { input, output }
    }

    fn prompt(&mut self, label: &str, default: &str) -> Result<String> {
        let suffix = if default.is_empty() {
            String::new()
        } else {
            format!(" [{default}]")
        };
        write!(self.output, "{label}{suffix}: ").into_diagnostic()?;
        self.output.flush().into_diagnostic()?;
        let mut value = String::new();
        let bytes_read = self.input.read_line(&mut value).into_diagnostic()?;
        if bytes_read == 0 {
            return Err(miette::Report::msg(
                "interactive input ended before project creation completed",
            ));
        }
        let value = value.trim_end_matches(['\r', '\n']).trim().to_owned();
        Ok(if value.is_empty() {
            default.into()
        } else {
            value
        })
    }

    fn required(&mut self, label: &str, default: Option<&str>) -> Result<String> {
        loop {
            let value = self.prompt(label, default.unwrap_or(""))?;
            if !value.trim().is_empty() {
                return Ok(value.trim().into());
            }
            writeln!(self.output, "{label} is required.").into_diagnostic()?;
        }
    }

    fn bool(&mut self, label: &str, default: bool) -> Result<bool> {
        let value = self
            .prompt(label, if default { "Y/n" } else { "y/N" })?
            .to_ascii_lowercase();
        Ok(match value.as_str() {
            "y" | "yes" | "true" => true,
            "n" | "no" | "false" => false,
            _ => default,
        })
    }

    fn project_types(
        &mut self,
        catalog: &[ScaffoldProjectType],
        default_id: &str,
    ) -> Result<Vec<String>> {
        writeln!(self.output, "Project types:").into_diagnostic()?;
        for kind in catalog {
            writeln!(
                self.output,
                "  {:<10} {} - {}",
                kind.id, kind.label, kind.description
            )
            .into_diagnostic()?;
        }
        parse_csv(&self.prompt("Project type (comma-separated)", default_id)?)
    }

    fn optional_value(
        &mut self,
        value: Option<String>,
        interactive: bool,
        label: &str,
        default: &str,
    ) -> Result<String> {
        match value {
            Some(value) => Ok(value),
            None if interactive => self.prompt(label, default),
            None => Ok(default.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_types_map_to_catalog_packs() {
        let catalog = catalog_project_types();
        assert_eq!(
            pack_types_for(&catalog, &["addon".into()]).unwrap(),
            BTreeSet::from([
                ScaffoldPackType::BehaviorPack,
                ScaffoldPackType::ResourcePack
            ])
        );
        assert_eq!(
            pack_types_for(&catalog, &["resources".into(), "skins".into()]).unwrap(),
            BTreeSet::from([ScaffoldPackType::ResourcePack, ScaffoldPackType::SkinPack])
        );
        assert!(pack_types_for(&catalog, &[" ".into()]).is_err());
    }

    #[test]
    fn project_type_prompt_lists_catalog_and_defaults_to_first() {
        let catalog = catalog_project_types();
        let mut prompts = PromptHelper::new(std::io::Cursor::new(b"\n".to_vec()), Vec::new());
        assert_eq!(
            prompts.project_types(&catalog, &catalog[0].id).unwrap(),
            [catalog[0].id.clone()]
        );
        let output = String::from_utf8(prompts.output).unwrap();
        for kind in &catalog {
            assert!(output.contains(&kind.label), "{output}");
        }
    }

    #[test]
    fn parses_csv_without_empty_values() {
        assert_eq!(parse_csv("one, ,two").unwrap(), ["one", "two"]);
    }

    #[test]
    fn prompt_helper_reads_defaults_from_scripted_input() {
        let input = std::io::Cursor::new(b"\nhello\ny\n".to_vec());
        let output = Vec::new();
        let mut prompts = PromptHelper::new(input, output);
        assert_eq!(prompts.prompt("Name", "default").unwrap(), "default");
        assert_eq!(prompts.required("Name", None).unwrap(), "hello");
        assert!(prompts.bool("Continue", false).unwrap());
        let output = String::from_utf8(prompts.output).unwrap();
        assert!(output.contains("Name [default]:"));
    }
}
