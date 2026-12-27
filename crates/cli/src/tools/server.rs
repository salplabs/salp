//! `salp server` and `salp dev --server`: a Bedrock Dedicated Server that follows
//! development builds the way a com.mojang target does.

use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use miette::{miette, IntoDiagnostic, Result};
use salp_bds::{BdsManager, BdsSettings, BdsWorldKind, EULA_URL};

use super::{project_root, ui};
use crate::cli::{ServerAction, ServerConfigArgs, ServerWorldAction};

pub async fn run(action: Option<ServerAction>, config: &str, accept_eula: bool) -> Result<()> {
    let project = project_path(config)?;
    let manager = BdsManager::process();
    match action.unwrap_or(ServerAction::Launch) {
        ServerAction::Launch => {
            ensure_eula(&manager, accept_eula)?;
            print_logs(&manager);
            let started = {
                let (manager, project) = (manager.clone(), project.clone());
                blocking(move || manager.start(&project)).await
            };
            started?;
            attach(&manager, &project);
            stop_on_interrupt(&manager);
            let waiter = manager.clone();
            tokio::task::spawn_blocking(move || waiter.wait())
                .await
                .into_diagnostic()?;
            Ok(())
        }
        ServerAction::Stop => blocking(move || manager.stop_project(&project)).await,
        ServerAction::Status => {
            let status = manager.status(&project);
            let settings = manager.settings(&project);
            println!("{} {:?}", ui::heading("Server"), status.state);
            if let Some(message) = &status.message {
                println!("  {message}");
            }
            println!(
                "  {} {} ({})",
                ui::label("Version"),
                status
                    .installed_version
                    .as_deref()
                    .unwrap_or("not installed"),
                settings.edition.as_str()
            );
            println!(
                "  {} {}",
                ui::label("World  "),
                status.world.as_deref().unwrap_or("(none yet)")
            );
            for address in &status.addresses {
                println!("  {} {address}", ui::label("Join   "));
            }
            if let Some(path) = &status.instance_path {
                println!("  {} {}", ui::label("Folder "), ui::path(path));
            }
            if let Some(note) = &status.runtime_note {
                println!("  {} {note}", ui::label("Note   "));
            }
            Ok(())
        }
        ServerAction::Versions { edition } => {
            let edition = edition.unwrap_or_else(|| manager.settings(&project).edition);
            let versions = blocking(move || Ok(manager.versions(edition))).await?;
            println!(
                "{} {}",
                ui::heading("Bedrock Dedicated Server"),
                edition.as_str()
            );
            match (&versions.latest, &versions.error) {
                (Some(latest), _) => println!("  {} {latest}", ui::label("Latest   ")),
                (None, Some(error)) => println!("  {}", ui::warning(error)),
                _ => {}
            }
            if versions.installed.is_empty() {
                println!("  {} (none)", ui::label("Installed"));
            } else {
                println!(
                    "  {} {}",
                    ui::label("Installed"),
                    versions.installed.join(", ")
                );
            }
            Ok(())
        }
        ServerAction::Config(args) => {
            let mut settings = manager.settings(&project);
            let changed = apply_config(&mut settings, args)?;
            if changed {
                let (worker, project) = (manager.clone(), project.clone());
                settings = blocking(move || worker.update_settings(&project, settings)).await?;
            }
            println!(
                "{}",
                serde_json::to_string_pretty(&settings).into_diagnostic()?
            );
            Ok(())
        }
        ServerAction::World { action } => world(&manager, &project, action).await,
    }
}

async fn world(
    manager: &BdsManager,
    project: &Path,
    action: Option<ServerWorldAction>,
) -> Result<()> {
    let manager = manager.clone();
    let project = project.to_path_buf();
    let worlds = match action.unwrap_or(ServerWorldAction::List) {
        ServerWorldAction::List => manager.worlds(&project),
        ServerWorldAction::Push {
            source,
            name,
            replace,
        } => {
            let source = resolve_world_source(&manager, &project, &source)?;
            blocking(move || manager.push_world(&project, &source, name.as_deref(), replace))
                .await?
        }
        ServerWorldAction::Create { name, kind } => {
            let kind = kind.unwrap_or(BdsWorldKind::Flat);
            blocking(move || manager.create_world(&project, &name, kind)).await?
        }
        ServerWorldAction::Use { name } => {
            blocking(move || manager.select_world(&project, &name)).await?
        }
    };
    println!("{}", ui::heading("Server worlds"));
    if worlds.worlds.is_empty() {
        println!("  (none; `salp server` creates a flat test world)");
    }
    for world in &worlds.worlds {
        let marker = if world.active { "●" } else { " " };
        match &world.display_name {
            Some(display) => println!("  {marker} {} ({display})", world.name),
            None => println!("  {marker} {}", world.name),
        }
    }
    if !worlds.sources.is_empty() {
        println!("{}", ui::heading("Worlds you can push"));
        for source in &worlds.sources {
            println!(
                "    {} {}",
                source.name,
                ui::label(format!("{:?}", source.origin).to_lowercase())
            );
        }
    }
    Ok(())
}

/// A path, or the name of a project or installed Minecraft world.
fn resolve_world_source(manager: &BdsManager, project: &Path, source: &str) -> Result<PathBuf> {
    let path = PathBuf::from(source);
    if path.join("level.dat").is_file() {
        return Ok(path);
    }
    let matches: Vec<_> = manager
        .worlds(project)
        .sources
        .into_iter()
        .filter(|candidate| candidate.name == source)
        .collect();
    match matches.as_slice() {
        [single] => Ok(PathBuf::from(&single.path)),
        [] => Err(miette!(
            "`{source}` is neither a world folder nor a known project or Minecraft world"
        )),
        _ => Err(miette!(
            "Several worlds are named `{source}`; pass the world folder path instead"
        )),
    }
}

fn apply_config(settings: &mut BdsSettings, args: ServerConfigArgs) -> Result<bool> {
    let before = settings.clone();
    if let Some(edition) = args.edition {
        settings.edition = edition;
    }
    if let Some(version) = args.server_version {
        settings.version = (version != "latest").then_some(version);
    }
    if let Some(port) = args.port {
        settings.port = port;
    }
    if let Some(mode) = args.gamemode {
        settings.game_mode = mode;
    }
    if let Some(difficulty) = args.difficulty {
        settings.difficulty = difficulty;
    }
    if let Some(reload) = args.reload {
        settings.reload_override = reload.0;
    }
    if let Some(cheats) = args.cheats {
        settings.allow_cheats = cheats;
    }
    if let Some(operator) = args.operator {
        settings.operator_by_default = operator;
    }
    if let Some(memory) = args.memory {
        settings.vm_memory_gib = memory;
    }
    if let Some(cpus) = args.cpus {
        settings.vm_cpus = cpus;
    }
    Ok(*settings != before)
}

fn project_path(config: &str) -> Result<PathBuf> {
    Ok(project_root(config)?.path.into_std_path_buf())
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> salp_bds::Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .into_diagnostic()?
        .map_err(|error| miette!("{error}"))
}

/// Record EULA acceptance from the flag or an interactive prompt.
pub(crate) fn ensure_eula(manager: &BdsManager, accept_eula: bool) -> Result<()> {
    if manager.eula_accepted() {
        return Ok(());
    }
    if !accept_eula {
        if !std::io::stdin().is_terminal() {
            return Err(miette!(
                "Running Bedrock Dedicated Server requires accepting the Minecraft EULA ({EULA_URL}); pass --accept-eula"
            ));
        }
        println!("Bedrock Dedicated Server requires accepting the Minecraft EULA and Privacy Policy: {EULA_URL}");
        print!("Type `accept` to continue: ");
        std::io::stdout().flush().into_diagnostic()?;
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer).into_diagnostic()?;
        if !answer.trim().eq_ignore_ascii_case("accept") {
            return Err(miette!(
                "The Minecraft EULA was not accepted; nothing was downloaded or started."
            ));
        }
    }
    manager.accept_eula().map_err(|error| miette!("{error}"))
}

/// The manager whose server this command runs.
static STARTED: OnceLock<BdsManager> = OnceLock::new();

/// Print what the server says from here on, before it starts.
pub(crate) fn print_logs(manager: &BdsManager) {
    let _ = STARTED.set(manager.clone());
    manager.add_listener(Arc::new(|line| {
        println!("{} {}", ui::label("server │"), line.text)
    }));
}

/// Forward typed lines to the server console.
pub(crate) fn attach(manager: &BdsManager, project: &Path) {
    let (manager, project) = (manager.clone(), project.to_path_buf());
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            if let Err(error) = manager.command(&project, &line) {
                eprintln!("{}", ui::error(error.to_string()));
            }
        }
    });
    println!(
        "{} type server commands here; Ctrl+C saves the world and stops the server",
        ui::heading("Console")
    );
}

/// Save the world and stop the server of a command that failed, such as one
/// whose output nobody reads any more. Nothing else would, and the process
/// could not end while the server runs.
pub(crate) async fn stop_started() {
    if let Some(manager) = STARTED.get().cloned() {
        let _ = tokio::task::spawn_blocking(move || manager.stop()).await;
    }
}

/// Ctrl+C saves the world and stops the server before the process exits.
pub(crate) fn stop_on_interrupt(manager: &BdsManager) {
    let manager = manager.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            eprintln!();
            let stopping = manager.clone();
            let _ = tokio::task::spawn_blocking(move || stopping.stop()).await;
            std::process::exit(130);
        }
    });
}

/// Start the server for `salp dev --server` once the first build has produced packs.
pub(crate) async fn start_for_dev(manager: &BdsManager, project: &Path) -> Result<()> {
    let (worker, project_path) = (manager.clone(), project.to_path_buf());
    blocking(move || worker.start(&project_path)).await?;
    attach(manager, project);
    Ok(())
}
