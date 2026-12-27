//! `salp draft`: changes held beside the project until they are kept.

use std::fmt::Write as _;

use miette::Result;
use salp_protocol::{
    DraftAction, DraftChangesRequest, DraftCheck, DraftDiscardRequest, DraftFileChange,
    DraftKeepRequest, DraftKept, DraftOpenRequest, DraftPreference, DraftRequest, DraftSummary,
    LintSeverity, ProjectRootRequest, TypedRequest,
};
use salp_workspace::valid_draft_id;

use super::session::CliService;
use super::{project_root, ui, ProjectRoot};
use crate::cli::{CliDraftSide, DraftAction as Command};
use crate::native_host::CliHost;

/// The id a draft typed as `Moth Boss` or `moth-boss` has.
pub(crate) fn draft_id(name: &str) -> Result<String> {
    let id = name
        .trim()
        .to_lowercase()
        .replace(|char: char| char == '-' || char.is_whitespace(), "_");
    if valid_draft_id(&id) {
        return Ok(id);
    }
    Err(miette::miette!(
        "`{name}` is not a draft name: use letters, digits, `-` and `_`"
    ))
}

pub(super) async fn call<T>(service: &CliService, request: TypedRequest<T>) -> Result<T> {
    service
        .request(request)
        .await
        .map_err(super::diagnostics::host_error_report)
}

pub(super) async fn list(service: &CliService, project: &ProjectRoot) -> Result<Vec<DraftSummary>> {
    call(
        service,
        DraftRequest::list(ProjectRootRequest {
            root_path: project.path.to_string(),
        }),
    )
    .await
    .map(|(drafts,)| drafts)
}

/// Address `project` through one of its drafts, which must exist.
pub(crate) async fn enter(
    service: &CliService,
    project: &mut ProjectRoot,
    name: &str,
) -> Result<Vec<DraftSummary>> {
    let id = draft_id(name)?;
    let drafts = list(service, project).await?;
    if !drafts.iter().any(|draft| draft.id == id) {
        let known = drafts
            .iter()
            .map(|draft| draft.id.as_str())
            .collect::<Vec<_>>();
        return Err(match known.is_empty() {
            true => miette::miette!(
                help = format!("Create it with `salp draft new {id}`."),
                "there is no draft `{id}`"
            ),
            false => miette::miette!(
                help = format!("Drafts of this project: {}", known.join(", ")),
                "there is no draft `{id}`"
            ),
        });
    }
    refuse_part(&drafts, &id)?;
    project.draft = Some(id);
    Ok(drafts)
}

/// A draft stacked on another cannot be addressed by its id alone.
pub(super) fn refuse_part(drafts: &[DraftSummary], id: &str) -> Result<()> {
    match drafts
        .iter()
        .find(|draft| draft.id == id)
        .and_then(|draft| draft.over.as_ref())
    {
        Some(over) => Err(miette::miette!(
            help = format!("Its changes go to `{over}`. Use that draft instead."),
            "`{id}` is part of the draft `{over}`"
        )),
        None => Ok(()),
    }
}

pub(crate) async fn changes(
    service: &CliService,
    root_path: String,
    contents: bool,
) -> Result<Vec<DraftFileChange>> {
    call(
        service,
        DraftRequest::changes(DraftChangesRequest {
            root_path,
            since: None,
            contents,
            known: Vec::new(),
        }),
    )
    .await
    .map(|(changes,)| changes)
}

pub async fn run(action: Command, config: &str, json: bool) -> Result<()> {
    let mut project = project_root(config)?;
    let service = CliHost::service();
    match action {
        Command::New { name } => {
            let draft = call(
                &service,
                DraftRequest::open(DraftOpenRequest {
                    root_path: project.path.to_string(),
                    id: draft_id(&name)?,
                    title: name,
                }),
            )
            .await?;
            if json {
                return super::report::success("draft", draft);
            }
            println!("{} {}", ui::success("Draft"), draft.id);
            println!(
                "  Work in it with {}, or get a folder with {}",
                ui::path(format!("salp dev --draft {}", draft.id)),
                ui::path(format!("salp draft path {}", draft.id))
            );
        }
        Command::List => {
            let drafts = list(&service, &project).await?;
            if json {
                return super::report::success("draft", drafts);
            }
            if drafts.is_empty() {
                println!("No drafts. Create one with `salp draft new <name>`.");
            }
            for draft in drafts {
                let title = match draft.title == draft.id || draft.title.is_empty() {
                    true => String::new(),
                    false => format!("  {}", draft.title),
                };
                println!(
                    "{}  {}{title}{}",
                    ui::heading(&draft.id),
                    count(draft.files, "changed file"),
                    draft
                        .over
                        .map(|over| format!("  (part of {over})"))
                        .unwrap_or_default()
                );
            }
        }
        Command::Show { name, diff, check } => {
            enter(&service, &mut project, &name).await?;
            take_folder_changes(&service, &project).await?;
            let changes = changes(&service, project.request_root(), diff || json).await?;
            let check = match check {
                true => Some(check_draft(&service, &project).await?),
                false => None,
            };
            let errors = check.as_ref().map_or(0, errors);
            if json {
                let files = changes.iter().map(file_value).collect::<Vec<_>>();
                super::report::outcome(
                    "draft",
                    errors == 0,
                    serde_json::json!({ "changes": files, "check": check }),
                )?;
            } else {
                for change in &changes {
                    println!("{}", describe_change(change));
                    if diff {
                        print!("{}", unified(change));
                    }
                }
                if changes.is_empty() {
                    println!("This draft has no changes.");
                }
                if let Some(check) = &check {
                    print!("{}", describe_check(check));
                }
            }
            if errors > 0 {
                return Err(super::report::ReportedFailure(format!(
                    "the draft adds {}",
                    count(errors, "error")
                ))
                .into());
            }
        }
        Command::Path { name } => {
            enter(&service, &mut project, &name).await?;
            let (path, taken) = call(
                &service,
                DraftRequest::materialize(ProjectRootRequest {
                    root_path: project.request_root(),
                }),
            )
            .await?;
            if json {
                return super::report::success(
                    "draft",
                    serde_json::json!({ "path": path, "taken": taken }),
                );
            }
            if !taken.is_empty() {
                eprintln!(
                    "{} {} from the folder",
                    ui::success("Took"),
                    count(taken.len(), "changed file")
                );
            }
            // Alone on stdout, for `cd "$(salp draft path moth)"`.
            println!("{path}");
        }
        Command::Keep {
            name,
            paths,
            prefer,
        } => {
            enter(&service, &mut project, &name).await?;
            let kept = keep(&service, &project, paths.clone(), prefer).await?;
            let conflicts = kept.conflicts.len();
            // Nothing left to do in a draft that is in the project as a whole.
            if conflicts == 0 && paths.is_empty() {
                discard(&service, &project, Vec::new()).await?;
            }
            if json {
                super::report::outcome("draft", conflicts == 0, &kept)?;
            } else {
                print!("{}", describe_kept(&kept));
            }
            if conflicts > 0 {
                return Err(super::report::ReportedFailure(format!(
                    "{} left in the draft; choose a side with `--prefer draft` or `--prefer project`",
                    count(conflicts, "conflict")
                ))
                .into());
            }
        }
        Command::Reject { name, paths } => {
            let drafts = enter(&service, &mut project, &name).await?;
            let whole = paths.is_empty();
            // A partial discard or a parent draft leaves the folder in place.
            // Import pending edits first so the next sync cannot restore them.
            if !whole || drafts.iter().any(|draft| draft.over == project.draft) {
                take_folder_changes(&service, &project).await?;
            }
            discard(&service, &project, paths).await?;
            let removed = whole
                && !list(&service, &project)
                    .await?
                    .iter()
                    .any(|draft| Some(&draft.id) == project.draft.as_ref());
            if json {
                return super::report::success("draft", serde_json::json!({ "removed": removed }));
            }
            println!(
                "{}",
                ui::success(match removed {
                    true => "Draft removed",
                    false => "Changes dropped",
                })
            );
        }
    }
    Ok(())
}

pub(super) async fn keep(
    service: &CliService,
    project: &ProjectRoot,
    paths: Vec<String>,
    prefer: Option<CliDraftSide>,
) -> Result<DraftKept> {
    take_folder_changes(service, project).await?;
    call(
        service,
        DraftRequest::keep(DraftKeepRequest {
            root_path: project.request_root(),
            paths: (!paths.is_empty()).then_some(paths),
            prefer: prefer.map(|side| match side {
                CliDraftSide::Draft => DraftPreference::Draft,
                CliDraftSide::Project => DraftPreference::Project,
            }),
        }),
    )
    .await
}

async fn discard(service: &CliService, project: &ProjectRoot, paths: Vec<String>) -> Result<()> {
    call(
        service,
        DraftRequest::discard(DraftDiscardRequest {
            root_path: project.request_root(),
            paths: (!paths.is_empty()).then_some(paths),
        }),
    )
    .await
}

pub(super) async fn check_draft(service: &CliService, project: &ProjectRoot) -> Result<DraftCheck> {
    call(
        service,
        DraftRequest::check(ProjectRootRequest {
            root_path: project.request_root(),
        }),
    )
    .await
}

/// Changes made in the draft's folder become part of the draft. Only a draft
/// that has a folder is copied into it.
pub(crate) async fn take_folder_changes(service: &CliService, project: &ProjectRoot) -> Result<()> {
    let Some(draft) = project.draft_fs() else {
        return Ok(());
    };
    if draft
        .has_folder()
        .await
        .map_err(|error| miette::miette!("{error}"))?
    {
        call(
            service,
            DraftRequest::materialize(ProjectRootRequest {
                root_path: project.request_root(),
            }),
        )
        .await?;
    }
    Ok(())
}

fn errors(check: &DraftCheck) -> usize {
    check
        .introduced
        .iter()
        .filter(|problem| problem.severity == LintSeverity::Error)
        .count()
}

pub(super) fn count(count: usize, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}

pub(super) fn describe_change(change: &DraftFileChange) -> String {
    let mark = match change.action {
        DraftAction::Created => ui::heading("A"),
        DraftAction::Deleted => ui::heading("D"),
        _ => ui::heading("M"),
    };
    let lines = match change.binary {
        true => String::new(),
        false => format!("  +{} -{}", change.added, change.removed),
    };
    format!("{mark} {}{lines}", change.path)
}

pub(super) fn unified(change: &DraftFileChange) -> String {
    if change.binary {
        return String::new();
    }
    let text = |blob: &Option<salp_protocol::Blob>| {
        blob.as_ref()
            .map(|blob| String::from_utf8_lossy(blob.as_ref()).into_owned())
            .unwrap_or_default()
    };
    salp_workspace::unified_diff(&change.path, &text(&change.before), &text(&change.after))
}

pub(super) fn describe_check(check: &DraftCheck) -> String {
    let mut out = String::new();
    if check.introduced.is_empty() {
        out.push_str("No new problems.\n");
    }
    for problem in &check.introduced {
        let place = match (&problem.path, &problem.range) {
            (Some(path), Some(range)) => {
                format!(
                    "{path}:{}:{}",
                    range.start.line + 1,
                    range.start.character + 1
                )
            }
            (Some(path), None) => path.clone(),
            _ => "project".into(),
        };
        let severity = match problem.severity {
            LintSeverity::Error => "error",
            LintSeverity::Warning => "warning",
            _ => "info",
        };
        let _ = writeln!(
            out,
            "{severity} {place} {} [{}]",
            problem.message, problem.rule
        );
        if let Some(help) = &problem.help {
            let _ = writeln!(out, "  {help}");
        }
    }
    out
}

pub(super) fn describe_kept(kept: &DraftKept) -> String {
    let mut out = String::new();
    for path in &kept.written {
        let _ = writeln!(out, "kept {path}");
    }
    for path in &kept.deleted {
        let _ = writeln!(out, "deleted {path}");
    }
    for conflict in &kept.conflicts {
        let _ = writeln!(out, "conflict {}: {}", conflict.path, conflict.reason);
    }
    if out.is_empty() {
        out.push_str("Nothing to keep.\n");
    }
    out
}

fn file_value(change: &DraftFileChange) -> serde_json::Value {
    serde_json::json!({
        "path": change.path,
        "action": change.action,
        "binary": change.binary,
        "added": change.added,
        "removed": change.removed,
        "diff": unified(change),
    })
}
