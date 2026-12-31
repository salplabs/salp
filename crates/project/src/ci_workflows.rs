//! The GitHub workflows that build a project and post its previews. New
//! projects get them, and `salp ci init` adds them to existing ones.
//!
//! The build runs the pull request's code, so it is read-only. Only the preview
//! workflow may write comments, and it never runs that code.

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FsError, ProjectFs, ProjectFsExt};

const FOLDER: &str = ".github/workflows";
pub(crate) const BUILD_WORKFLOW_PATH: &str = ".github/workflows/salp-build.yml";
pub(crate) const PREVIEW_WORKFLOW_PATH: &str = ".github/workflows/salp-preview.yml";
const BUILD_WORKFLOW: &str = include_str!("ci_workflows/salp-build.yml");
const PREVIEW_WORKFLOW: &str = include_str!("ci_workflows/salp-preview.yml");
/// What earlier versions of Salp wrote. Files that still hold it are updated.
/// The build was `salp.yml`. It is updated there, like a build in any other file.
const EARLIER_BUILD_WORKFLOWS: [&str; 3] = [
    include_str!("ci_workflows/salp-v0.yml"),
    include_str!("ci_workflows/salp-v1.yml"),
    include_str!("ci_workflows/salp-v2.yml"),
];
/// Each with the `name` of the build workflow it waits for.
const EARLIER_PREVIEW_WORKFLOWS: [(&str, &str); 2] = [
    (include_str!("ci_workflows/salp-preview-v1.yml"), "Salp"),
    (include_str!("ci_workflows/salp-preview-v2.yml"), BUILD_NAME),
];
/// The `name` of [`BUILD_WORKFLOW`], which the preview workflow waits for.
const BUILD_NAME: &str = "Salp Build";
const DEFAULT_BRANCH: &str = "main";
const BUILD_ACTION: &str = "salplabs/actions/build";
const PREVIEW_ACTION: &str = "salplabs/actions/preview";
const RELEASE_ACTION: &str = "salplabs/actions/release";
const SETUP_ACTION: &str = "salplabs/actions/setup";
/// Every earlier name of an action, with its current one.
const RENAMED_ACTIONS: [(&str, &str); 8] = [
    ("salpland/salp-action", BUILD_ACTION),
    ("salpland/actions/build", BUILD_ACTION),
    ("salpland/salp-action/preview", PREVIEW_ACTION),
    ("salpland/actions/preview", PREVIEW_ACTION),
    ("salpland/salp-action/release", RELEASE_ACTION),
    ("salpland/actions/release", RELEASE_ACTION),
    ("salpland/salp-action/setup", SETUP_ACTION),
    ("salpland/actions/setup", SETUP_ACTION),
];

/// What to write, for a repository whose root is the file system's.
#[derive(Debug, Clone)]
pub struct CiWorkflowOptions {
    /// The project's folder in the repository; empty at its root.
    pub working_directory: String,
    pub default_branch: String,
    /// Replace files that an earlier version of Salp wrote and nobody changed.
    pub update: bool,
}

impl Default for CiWorkflowOptions {
    fn default() -> Self {
        Self {
            working_directory: String::new(),
            default_branch: DEFAULT_BRANCH.into(),
            update: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CiWorkflowState {
    Created,
    Updated,
    /// The file is what Salp writes.
    Current,
    /// Somebody changed the file, or wrote another workflow for the same job.
    Kept,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiWorkflowFile {
    pub path: Utf8PathBuf,
    pub state: CiWorkflowState,
    /// What the user should change by hand.
    pub advice: Option<String>,
}

/// Add the workflows that are missing. Files somebody changed stay as they are.
pub async fn install_ci_workflows(
    fs: &dyn ProjectFs,
    options: &CiWorkflowOptions,
) -> Result<Vec<CiWorkflowFile>, FsError> {
    let existing = read_workflows(fs).await?;
    let (build, name) = install_build(fs, options, &existing).await?;
    let preview = install_preview(fs, options, &existing, name.as_deref()).await?;
    Ok(vec![build, preview])
}

/// Every workflow of the repository with its text, line endings normalized.
async fn read_workflows(fs: &dyn ProjectFs) -> Result<Vec<(Utf8PathBuf, String)>, FsError> {
    let folder = Utf8Path::new(FOLDER);
    let mut workflows = Vec::new();
    if fs.is_free(folder).await? {
        return Ok(workflows);
    }
    for entry in fs.read_dir(folder).await? {
        let path = folder.join(&entry.name);
        if entry.is_dir || !matches!(path.extension(), Some("yml" | "yaml")) {
            continue;
        }
        let text = fs.read_to_string(&path).await?.replace("\r\n", "\n");
        workflows.push((path, text));
    }
    workflows.sort();
    Ok(workflows)
}

/// The build workflow's file and its `name`, if it has one.
async fn install_build(
    fs: &dyn ProjectFs,
    options: &CiWorkflowOptions,
    existing: &[(Utf8PathBuf, String)],
) -> Result<(CiWorkflowFile, Option<String>), FsError> {
    let path = Utf8Path::new(BUILD_WORKFLOW_PATH);
    let Some((path, text)) = existing
        .iter()
        .find(|(known, _)| known == path)
        .or_else(|| existing.iter().find(|(_, text)| uses(text, BUILD_ACTION)))
        .or_else(|| {
            existing
                .iter()
                .find(|(_, text)| uses_earlier(text, BUILD_ACTION))
        })
    else {
        let text = build_workflow(
            BUILD_WORKFLOW,
            &options.default_branch,
            &options.working_directory,
        );
        let file = write(fs, path, &text, CiWorkflowState::Created).await?;
        return Ok((file, Some(BUILD_NAME.into())));
    };
    // Its branch and folder are the user's to choose, so they stay.
    let branch = value(text, "branches: [")
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(DEFAULT_BRANCH);
    let directory = value(text, "working-directory:").map_or(String::new(), scalar);
    let written = |template| build_workflow(template, branch, &directory);
    let name = Some(BUILD_NAME.to_owned());
    if *text == written(BUILD_WORKFLOW) {
        let mut file = kept(path, CiWorkflowState::Current, None);
        if directory != options.working_directory {
            file.advice = Some(another_project(options, &directory));
        }
        return Ok((file, name));
    }
    if options.update
        && EARLIER_BUILD_WORKFLOWS
            .into_iter()
            .any(|template| *text == written(template))
    {
        let text = written(BUILD_WORKFLOW);
        let file = write(fs, path, &text, CiWorkflowState::Updated).await?;
        return Ok((file, name));
    }
    let advice = if let Some(advice) = renamed_steps(text) {
        Some(advice)
    } else if !uses(text, BUILD_ACTION) {
        Some(format!(
            "It doesn't use `{BUILD_ACTION}@main`. Add that step after the checkout to build previews."
        ))
    } else if directory != options.working_directory {
        Some(another_project(options, &directory))
    } else {
        None
    };
    let name = text
        .lines()
        .find_map(|line| line.strip_prefix("name:"))
        .map(scalar);
    Ok((kept(path, CiWorkflowState::Kept, advice), name))
}

/// Every step to change because its action has a new name.
fn renamed_steps(text: &str) -> Option<String> {
    let steps: Vec<_> = RENAMED_ACTIONS
        .into_iter()
        .filter(|(earlier, _)| uses(text, earlier))
        .map(|(earlier, action)| format!("`{earlier}` to `{action}@main`"))
        .collect();
    (!steps.is_empty()).then(|| {
        format!(
            "Its actions have new names. Change {}.",
            steps.join(" and ")
        )
    })
}

fn another_project(options: &CiWorkflowOptions, directory: &str) -> String {
    let shown = |directory: &str| match directory {
        "" => "the repository's root".to_owned(),
        directory => format!("`{directory}`"),
    };
    let wanted = match options.working_directory.as_str() {
        "" => ".",
        directory => directory,
    };
    format!(
        "It builds the project in {}, not {}. For this project, set `working-directory: {}` or add a second workflow.",
        shown(directory),
        shown(&options.working_directory),
        yaml(wanted)
    )
}

async fn install_preview(
    fs: &dyn ProjectFs,
    options: &CiWorkflowOptions,
    existing: &[(Utf8PathBuf, String)],
    build: Option<&str>,
) -> Result<CiWorkflowFile, FsError> {
    let path = Utf8Path::new(PREVIEW_WORKFLOW_PATH);
    let unnamed = || {
        "The build workflow has no `name:`. Give it one and list it under `workflow_run` `workflows`.".to_owned()
    };
    let Some((path, text)) = existing
        .iter()
        .find(|(known, _)| known == path)
        .or_else(|| existing.iter().find(|(_, text)| uses(text, PREVIEW_ACTION)))
        .or_else(|| {
            existing
                .iter()
                .find(|(_, text)| uses_earlier(text, PREVIEW_ACTION))
        })
    else {
        let text = preview_workflow(build.unwrap_or(BUILD_NAME));
        let mut file = write(fs, path, &text, CiWorkflowState::Created).await?;
        file.advice = build.is_none().then(unnamed);
        return Ok(file);
    };
    let listed = value(text, "workflows: [")
        .and_then(|rest| rest.strip_suffix(']'))
        .map(scalar);
    if listed
        .as_deref()
        .is_some_and(|name| *text == preview_workflow(name))
    {
        // Salp wrote it, so it may follow a renamed build workflow.
        return match build {
            Some(name) if options.update && listed.as_deref() != Some(name) => {
                write(fs, path, &preview_workflow(name), CiWorkflowState::Updated).await
            }
            Some(_) => Ok(kept(path, CiWorkflowState::Current, None)),
            None => Ok(kept(path, CiWorkflowState::Current, Some(unnamed()))),
        };
    }
    if options.update
        && listed
            .as_deref()
            .is_some_and(|name| is_earlier_preview_workflow(text, name))
    {
        let text = preview_workflow(build.unwrap_or(BUILD_NAME));
        let mut file = write(fs, path, &text, CiWorkflowState::Updated).await?;
        file.advice = build.is_none().then(unnamed);
        return Ok(file);
    }
    let advice = if let Some(advice) = renamed_steps(text) {
        Some(advice)
    } else if !uses(text, PREVIEW_ACTION) {
        Some(format!(
            "It doesn't use `{PREVIEW_ACTION}@main`, so no previews are posted."
        ))
    } else {
        match build {
            Some(name) if !text.contains(name) => Some(format!(
                "It doesn't mention the build workflow. List {} under `workflow_run` `workflows`.",
                yaml(name)
            )),
            Some(_) => None,
            None => Some(unnamed()),
        }
    };
    Ok(kept(path, CiWorkflowState::Kept, advice))
}

fn kept(path: &Utf8Path, state: CiWorkflowState, advice: Option<String>) -> CiWorkflowFile {
    CiWorkflowFile {
        path: path.to_owned(),
        state,
        advice,
    }
}

async fn write(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    text: &str,
    state: CiWorkflowState,
) -> Result<CiWorkflowFile, FsError> {
    // A link that leads nowhere is an error instead of a file elsewhere.
    if state == CiWorkflowState::Created {
        fs.is_free(path).await?;
    }
    fs.write_string(path, text).await?;
    Ok(kept(path, state, None))
}

fn build_workflow(template: &str, branch: &str, directory: &str) -> String {
    let mut text = template.replace(
        &format!("branches: [{DEFAULT_BRANCH}]"),
        &format!("branches: [{branch}]"),
    );
    if !directory.is_empty() {
        text.push_str("        with:\n          working-directory: ");
        text.push_str(&yaml(directory));
        text.push('\n');
    }
    text
}

fn preview_workflow(build: &str) -> String {
    name_build(PREVIEW_WORKFLOW, BUILD_NAME, build)
}

fn is_earlier_preview_workflow(text: &str, build: &str) -> bool {
    EARLIER_PREVIEW_WORKFLOWS
        .into_iter()
        .any(|(template, name)| text == name_build(template, name, build))
}

/// A preview template that waits for `build` instead of `name`.
fn name_build(template: &str, name: &str, build: &str) -> String {
    template.replace(
        &format!("workflows: [{name}]"),
        &format!("workflows: [{}]", yaml(build)),
    )
}

/// Whether a step uses `action`, whatever its version.
fn uses(text: &str, action: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim();
        line.strip_prefix("- ")
            .unwrap_or(line)
            .trim_start()
            .strip_prefix("uses:")
            .is_some_and(|used| {
                scalar(used)
                    .strip_prefix(action)
                    .is_some_and(|rest| rest.starts_with('@'))
            })
    })
}

/// Whether a step uses `action` under a name it had before.
fn uses_earlier(text: &str, action: &str) -> bool {
    RENAMED_ACTIONS
        .into_iter()
        .any(|(earlier, current)| current == action && uses(text, earlier))
}

/// What follows `key` on the first line that starts with it.
fn value<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    text.lines()
        .find_map(|line| line.trim().strip_prefix(key))
        .map(str::trim)
}

/// A one-line YAML string without its quotes and comment.
fn scalar(text: &str) -> String {
    let text = text.trim();
    if text.starts_with('"') {
        let mut values = serde_json::Deserializer::from_str(text).into_iter::<String>();
        if let Some(Ok(value)) = values.next() {
            return value;
        }
    }
    if let Some((value, _)) = text
        .strip_prefix('\'')
        .and_then(|rest| rest.split_once('\''))
    {
        return value.to_owned();
    }
    text.split(" #").next().unwrap_or(text).trim().to_owned()
}

/// `text` as a YAML string, quoted unless it is plain in every position.
pub(crate) fn yaml(text: &str) -> String {
    let plain = text.starts_with(|c: char| c.is_ascii_alphabetic())
        && !text.ends_with(' ')
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '/' | '.'))
        && !matches!(
            text.to_ascii_lowercase().as_str(),
            "true" | "false" | "null" | "yes" | "no" | "on" | "off" | "y" | "n"
        );
    if plain {
        text.to_owned()
    } else {
        // A JSON string is a YAML string.
        serde_json::Value::from(text).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    const OPTIONS: fn() -> CiWorkflowOptions = || CiWorkflowOptions {
        update: true,
        ..CiWorkflowOptions::default()
    };

    async fn install(fs: &MemFs, options: &CiWorkflowOptions) -> Vec<CiWorkflowState> {
        let files = install_ci_workflows(fs, options).await.unwrap();
        files.into_iter().map(|file| file.state).collect()
    }

    async fn read(fs: &MemFs, path: &str) -> String {
        fs.read_to_string(Utf8Path::new(path)).await.unwrap()
    }

    #[tokio::test]
    async fn installs_once_and_keeps_what_people_changed() {
        use CiWorkflowState::{Created, Current, Kept};
        let fs = MemFs::new();
        assert_eq!(install(&fs, &OPTIONS()).await, [Created, Created]);
        assert_eq!(read(&fs, BUILD_WORKFLOW_PATH).await, BUILD_WORKFLOW);
        let preview = read(&fs, PREVIEW_WORKFLOW_PATH).await;
        assert_eq!(preview, PREVIEW_WORKFLOW);
        assert!(!preview.contains("contents: write"));
        assert!(!preview.contains("actions/checkout"));
        assert_eq!(install(&fs, &OPTIONS()).await, [Current, Current]);

        // Git on Windows may have checked them out with its line endings.
        let windows = BUILD_WORKFLOW.replace('\n', "\r\n");
        fs.write_string(Utf8Path::new(BUILD_WORKFLOW_PATH), &windows)
            .await
            .unwrap();
        // The branch is part of the template.
        let branch = CiWorkflowOptions {
            default_branch: "trunk".into(),
            ..OPTIONS()
        };
        assert_eq!(install(&fs, &branch).await, [Current, Current]);

        let changed = format!("{PREVIEW_WORKFLOW}        with:\n          release: true\n");
        fs.write_string(Utf8Path::new(PREVIEW_WORKFLOW_PATH), &changed)
            .await
            .unwrap();
        assert_eq!(install(&fs, &OPTIONS()).await, [Current, Kept]);
        assert_eq!(read(&fs, PREVIEW_WORKFLOW_PATH).await, changed);
    }

    #[tokio::test]
    async fn renamed_actions_update_in_place() {
        use CiWorkflowState::{Current, Kept, Updated};
        const OLD_PATH: &str = ".github/workflows/salp.yml";
        let [(first, _), (second, _)] = EARLIER_PREVIEW_WORKFLOWS;
        for (build, preview) in EARLIER_BUILD_WORKFLOWS
            .into_iter()
            .zip([first, first, second])
        {
            let fs = MemFs::with_files([
                (OLD_PATH, build.as_bytes()),
                (PREVIEW_WORKFLOW_PATH, preview.as_bytes()),
            ]);
            // New projects leave them alone, but say what to change.
            let files = install_ci_workflows(&fs, &CiWorkflowOptions::default())
                .await
                .unwrap();
            for file in files {
                assert_eq!(file.state, Kept);
                assert!(file.advice.unwrap().contains("have new names"));
            }
            assert_eq!(read(&fs, OLD_PATH).await, build);
            assert_eq!(install(&fs, &OPTIONS()).await, [Updated, Updated]);
            assert_eq!(read(&fs, OLD_PATH).await, BUILD_WORKFLOW);
            assert_eq!(read(&fs, PREVIEW_WORKFLOW_PATH).await, PREVIEW_WORKFLOW);
            assert!(!fs.exists(Utf8Path::new(BUILD_WORKFLOW_PATH)).await.unwrap());
            assert_eq!(install(&fs, &OPTIONS()).await, [Current, Current]);
        }

        let build = format!("{}# ours\n", EARLIER_BUILD_WORKFLOWS[1]);
        let preview = format!("{first}# ours\n");
        let fs = MemFs::with_files([
            (OLD_PATH, build.as_bytes()),
            (PREVIEW_WORKFLOW_PATH, preview.as_bytes()),
        ]);
        let files = install_ci_workflows(&fs, &OPTIONS()).await.unwrap();
        for (file, action) in files.iter().zip([BUILD_ACTION, PREVIEW_ACTION]) {
            assert_eq!(file.state, Kept);
            let advice = file.advice.as_deref().unwrap();
            assert!(advice.contains(&format!("to `{action}@main`")), "{advice}");
        }
        assert_eq!(read(&fs, OLD_PATH).await, build);

        // A step that was missed is still named after the build step is right.
        for earlier in [
            "salpland/salp-action/release@v1",
            "salpland/actions/release@main",
        ] {
            let release = format!("{BUILD_WORKFLOW}      - uses: {earlier}\n");
            fs.write_string(Utf8Path::new(OLD_PATH), &release)
                .await
                .unwrap();
            let files = install_ci_workflows(&fs, &OPTIONS()).await.unwrap();
            let advice = files[0].advice.as_deref().unwrap();
            assert!(
                advice.contains("to `salplabs/actions/release@main`"),
                "{advice}"
            );
            assert!(!advice.contains(BUILD_ACTION), "{advice}");
        }
    }

    #[tokio::test]
    async fn updates_only_unchanged_files_of_earlier_versions() {
        use CiWorkflowState::{Created, Kept, Updated};
        let earlier = EARLIER_BUILD_WORKFLOWS[0].replace("[main]", "[master]");
        let fs = MemFs::with_files([(BUILD_WORKFLOW_PATH, earlier.as_bytes())]);
        let states = install(&fs, &CiWorkflowOptions::default()).await;
        assert_eq!(states, [Kept, Created]);
        assert_eq!(read(&fs, BUILD_WORKFLOW_PATH).await, earlier);
        assert_eq!(install(&fs, &OPTIONS()).await[0], Updated);
        assert_eq!(
            read(&fs, BUILD_WORKFLOW_PATH).await,
            BUILD_WORKFLOW.replace("[main]", "[master]")
        );
    }

    #[tokio::test]
    async fn previews_follow_the_name_of_an_existing_build() {
        use CiWorkflowState::{Created, Current, Kept, Updated};
        let own = "name: 'Build: add-on' # ours\njobs:\n  a:\n    steps:\n      - uses: \"salplabs/actions/build@v1.2.0\"\n";
        let fs = MemFs::with_files([(".github/workflows/build.yaml", own.as_bytes())]);
        assert_eq!(install(&fs, &OPTIONS()).await, [Kept, Created]);
        assert!(!fs.exists(Utf8Path::new(BUILD_WORKFLOW_PATH)).await.unwrap());
        let preview = read(&fs, PREVIEW_WORKFLOW_PATH).await;
        assert!(
            preview.contains("workflows: [\"Build: add-on\"]"),
            "{preview}"
        );
        assert_eq!(install(&fs, &OPTIONS()).await, [Kept, Current]);

        let renamed = own.replace("Build: add-on", "Packs");
        fs.write_string(Utf8Path::new(".github/workflows/build.yaml"), &renamed)
            .await
            .unwrap();
        assert_eq!(install(&fs, &OPTIONS()).await, [Kept, Updated]);
        assert!(read(&fs, PREVIEW_WORKFLOW_PATH)
            .await
            .contains("workflows: [Packs]"));
    }

    #[tokio::test]
    async fn projects_in_a_folder_say_so() {
        let options = |directory: &str| CiWorkflowOptions {
            working_directory: directory.into(),
            ..OPTIONS()
        };
        let fs = MemFs::new();
        install(&fs, &options("add-ons/#1")).await;
        let build = read(&fs, BUILD_WORKFLOW_PATH).await;
        assert!(build.ends_with(
            "actions/build@main\n        with:\n          working-directory: \"add-ons/#1\"\n"
        ));
        let again = install_ci_workflows(&fs, &options("add-ons/#1"))
            .await
            .unwrap();
        assert_eq!(again[0].state, CiWorkflowState::Current);
        assert_eq!(again[0].advice, None);
        let other = install_ci_workflows(&fs, &options("other")).await.unwrap();
        assert!(other[0]
            .advice
            .as_deref()
            .unwrap()
            .contains("`working-directory: other`"));
        assert_eq!(read(&fs, BUILD_WORKFLOW_PATH).await, build);
    }
}
