use std::io::{self, BufRead, IsTerminal, Write};
use std::path::Path;

use miette::{IntoDiagnostic, Result};
use salp_fs::{ProjectFs, ProjectFsExt};
use salp_project_config::ProjectConfig;
use salp_world::{copy_planned_world, plan_sync, SyncDirection};

use super::{project_root, ui, ProjectRoot};
use crate::cli::WorldAction;

pub async fn run(action: WorldAction, config: &str, json: bool) -> Result<()> {
    match action {
        WorldAction::List => list(config, json).await,
        WorldAction::Push {
            world,
            force,
            dry_run,
            backup,
        } => {
            push_or_pull(
                SyncDirection::Push,
                world.as_deref(),
                force,
                dry_run,
                backup,
                config,
                json,
            )
            .await
        }
        WorldAction::Pull {
            world,
            force,
            dry_run,
            backup,
        } => {
            push_or_pull(
                SyncDirection::Pull,
                world.as_deref(),
                force,
                dry_run,
                backup,
                config,
                json,
            )
            .await
        }
    }
}

async fn read_config(project: &ProjectRoot) -> Result<ProjectConfig> {
    let source = project
        .fs
        .read_to_string(&project.config_file)
        .await
        .into_diagnostic()?;
    salp_project_config::parse_project_config(&source).map_err(miette::Report::new)
}

async fn list(config: &str, json: bool) -> Result<()> {
    let project = project_root(config)?;
    let config = if project
        .fs
        .exists(&project.config_file)
        .await
        .into_diagnostic()?
    {
        Some(read_config(&project).await?)
    } else {
        None
    };
    let worlds = salp_service::list_project_worlds(project.path.as_str(), config.as_ref());
    if json {
        return super::report::success(
            "world",
            serde_json::json!({"action": "list", "worlds": worlds}),
        );
    }
    if let Some(config) = config {
        println!("{} {}", ui::heading("Worlds"), config.name);
        if let Some(worlds) = &config.worlds {
            println!("  {}", ui::label("Configured"));
            for glob in worlds {
                println!("    {glob}");
            }
        } else {
            println!("  {} (none)", ui::label("Configured"));
        }
    } else {
        println!(
            "{} {} not found",
            ui::warning(""),
            ui::path(&project.config_file)
        );
    }

    println!("  {}", ui::label("Project worlds"));
    if worlds.project_worlds.is_empty() {
        println!("    (none)");
    } else {
        for world in &worlds.project_worlds {
            println!("    {}", world.name);
        }
    }

    println!("  {}", ui::label("Minecraft worlds"));
    for world in &worlds.minecraft_worlds {
        let marker = if world.belongs_to_project == Some(true) {
            " (project)"
        } else {
            ""
        };
        println!("    {}{marker}", world.path.display());
    }
    println!("  {}", ui::label("Minecraft paths"));
    if worlds.minecraft_roots.is_empty() {
        println!("    (none found — Minecraft may not be installed)");
    } else {
        for path in &worlds.minecraft_roots {
            println!("    {}", path.display());
        }
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn push_or_pull(
    direction: SyncDirection,
    world: Option<&str>,
    force: bool,
    dry_run: bool,
    backup: bool,
    config: &str,
    json: bool,
) -> Result<()> {
    let project = project_root(config)?;
    let selected = if project.config_file == "config.json" {
        None
    } else {
        Some(read_config(&project).await?)
    };
    let plan = plan_sync(
        project.path.as_std_path(),
        selected.as_ref(),
        direction,
        world,
        backup,
    )
    .map_err(miette::Report::new)?;

    if dry_run {
        if json {
            return super::report::success(
                "world",
                serde_json::json!({"action": direction.as_str(), "dryRun": true, "plan": plan}),
            );
        }
        println!(
            "{} {} world `{}` from {} to {}",
            ui::heading("Would sync:"),
            direction.as_str(),
            plan.world_name,
            ui::path(plan.source.display().to_string()),
            ui::path(plan.destination.display().to_string())
        );
        return Ok(());
    }

    // salp_world only accepts an explicit `force` flag; the interactive
    // overwrite confirmation is a CLI-only concern layered on top of it.
    let mut confirmed_force = force;
    if !force && plan.destination_exists && io::stdin().is_terminal() && !json {
        let mut input = io::stdin().lock();
        let mut output = io::stderr().lock();
        if !confirm_overwrite(&plan.destination, &mut input, &mut output)? {
            println!("{} world sync cancelled", ui::warning("Cancelled:"));
            return Ok(());
        }
        confirmed_force = true;
    }

    // Consent belongs to the displayed destination, even if the configuration
    // or the set of available worlds changed while the prompt was open.
    copy_planned_world(project.path.as_std_path(), &plan, confirmed_force)
        .map_err(miette::Report::new)?;
    if json {
        return super::report::success(
            "world",
            serde_json::json!({"action": direction.as_str(), "dryRun": false, "plan": plan}),
        );
    }
    println!(
        "{} world `{}` {}",
        ui::success(format!("{}ed", direction.as_str())),
        plan.world_name,
        ui::path(plan.destination.display().to_string())
    );
    Ok(())
}

fn confirm_overwrite(
    destination: &Path,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> Result<bool> {
    loop {
        write!(
            output,
            "Overwrite world at `{}`? [y/N] ",
            destination.display()
        )
        .into_diagnostic()?;
        output.flush().into_diagnostic()?;

        let mut answer = String::new();
        if input.read_line(&mut answer).into_diagnostic()? == 0 {
            writeln!(output).into_diagnostic()?;
            return Ok(false);
        }
        match answer.trim().to_ascii_lowercase().as_str() {
            "y" | "yes" => return Ok(true),
            "" | "n" | "no" => return Ok(false),
            _ => {
                writeln!(output, "Please answer y or n.").into_diagnostic()?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::path::PathBuf;

    use super::*;

    fn temp_dir(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "salp-cli-world-{test}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn confirmation_accepts_yes_variants() {
        for answer in [b"y\n".as_slice(), b"YES\n".as_slice()] {
            let root = temp_dir("confirm-yes");
            let mut input = Cursor::new(answer);
            let mut output = Vec::new();
            assert!(confirm_overwrite(&root.join("world"), &mut input, &mut output).unwrap());
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn confirmation_rejects_no_blank_and_eof() {
        for (index, answer) in [b"n\n".as_slice(), b"\n".as_slice(), b"".as_slice()]
            .into_iter()
            .enumerate()
        {
            let root = temp_dir(&format!("confirm-no-{index}"));
            let mut input = Cursor::new(answer);
            let mut output = Vec::new();
            assert!(!confirm_overwrite(&root.join("world"), &mut input, &mut output).unwrap());
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn confirmation_reprompts_invalid_input() {
        let root = temp_dir("confirm-invalid");
        let mut input = Cursor::new(b"maybe\nyes\n".as_slice());
        let mut output = Vec::new();
        assert!(confirm_overwrite(&root.join("world"), &mut input, &mut output).unwrap());
        let output = String::from_utf8(output).unwrap();
        assert!(output.contains("Please answer y or n."));
        std::fs::remove_dir_all(root).unwrap();
    }
}
