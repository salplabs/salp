use std::io::IsTerminal;
use std::path::Path;
use std::sync::{Arc, Mutex};

use miette::Result;
use salp_project_config::target::TargetEntry;
use salp_project_config::TargetName;
use salp_protocol::{
    LiveReloadStatus, MinecraftLinkState, MinecraftSetup, PackReload, ReloadPolicy,
    WithoutMinecraft, MINECRAFT_LINK_PORT,
};
use salp_service::LiveReload;

use super::device::DevicePage;
use super::session::open_and_build;
use super::watch::watch_builds;
use super::{print_build_stats, project_root, server, ui, without_minecraft, BuildFlags};
use crate::native_host::CliHost;

/// `salp dev --server`: run a Bedrock Dedicated Server beside the watch loop.
pub struct DevServer {
    pub accept_eula: bool,
}

pub async fn run(
    mut flags: BuildFlags,
    watch: bool,
    quiet: bool,
    mut server: Option<DevServer>,
    choose: bool,
    accept_eula: bool,
    reload: Option<ReloadPolicy>,
) -> Result<()> {
    let json = flags.json_command.is_some();
    let mut project = project_root(&flags.config)?;
    let service = CliHost::service();
    if let Some(name) = &flags.draft {
        super::draft::enter(&service, &mut project, name).await?;
        super::draft::take_folder_changes(&service, &project).await?;
    }
    super::extension::install_missing(&project).await?;
    let mut entries = target_entries(&project, &flags).await?;
    // Only the built-in target: a profile that also builds elsewhere, or a
    // `--target`, already says where to test.
    let only_minecraft = entries == [TargetEntry::Named(TargetName::Minecraft)];
    let mut choice = None;
    if watch && !json && server.is_none() && flags.targets.is_empty() && only_minecraft {
        choice = without_minecraft::choose(&project, choose, quiet)?;
    } else if choose && !entries.is_empty() {
        eprintln!(
            "{}",
            ui::warning(format!(
                "Nothing to choose: profile `{}` sets its own targets",
                flags.profile
            ))
        );
    }
    let instead = match choice.as_ref().map(|choice| choice.place) {
        Some(WithoutMinecraft::Server) => {
            server = Some(DevServer { accept_eula });
            Some(TargetName::Server)
        }
        Some(WithoutMinecraft::Device) => Some(TargetName::Device),
        Some(WithoutMinecraft::Folder) | None => None,
    };
    if let Some(name) = instead {
        flags.targets = vec![name.as_str().to_owned()];
        entries = vec![TargetEntry::Named(name)];
    }
    // `--target` decides which Minecraft the server must match, by the rule
    // profiles use: Preview without release.
    let preview = (!flags.targets.is_empty()).then(|| {
        let has = |name: &str| flags.targets.iter().any(|target| target == name);
        has("minecraftPreview") && !has("minecraft")
    });
    // The profile decides where builds go: one that targets the server runs it
    // while watching, as `--server` would; a single build only writes into it.
    let targets_server = entries.contains(&TargetEntry::Named(TargetName::Server));
    let server = server.or_else(|| {
        (targets_server && watch && !json && flags.targets.is_empty())
            .then_some(DevServer { accept_eula })
    });
    // A profile that already lists `server` keeps its targets as they are.
    if server.is_some() && !targets_server {
        flags.targets = with_server_target(&project, &flags).await?;
    }
    let targets_device = entries.contains(&TargetEntry::Named(TargetName::Device));
    if targets_device && !watch && !json && !quiet {
        println!(
            "{} builds go to {}; run this without --once for a QR code",
            ui::heading("Phones and tablets:"),
            salp_project_config::target::DEVICE_TARGET
        );
    }
    let server = match server {
        Some(options) => {
            let manager = salp_bds::BdsManager::process();
            manager.use_profile(project.path.as_std_path(), flags.profile.clone(), preview);
            server::ensure_eula(&manager, options.accept_eula)?;
            server::print_logs(&manager);
            server::stop_on_interrupt();
            Some(manager)
        }
        None => None,
    };
    // Kept once it works out: the server's EULA may have been declined.
    if let Some(choice) = choice.filter(|choice| choice.fresh) {
        without_minecraft::remember(choice.place);
    }
    let mut page = match targets_device && watch && !json {
        true => DevicePage::start()
            .await
            .inspect_err(|error| {
                eprintln!(
                    "{}",
                    ui::warning(format!("Send to Device is unavailable: {error}"))
                );
            })
            .ok(),
        false => None,
    };
    let project_path = project.path.as_std_path().to_path_buf();
    let live_reload = LiveReload::process();
    if let Some(policy) = reload {
        live_reload.override_policy(&project_path, policy);
    }
    let mut server_started = false;
    let mut live_reload_started = false;
    let asked = reload.is_some();
    if watch {
        return watch_builds(
            &service,
            &project,
            &flags,
            &[],
            async |session, stats, elapsed| {
                if json {
                    super::report::success(
                        "dev",
                        super::report::build_result(stats, &session.target.target_dir, elapsed),
                    )?;
                } else {
                    print_build_stats(stats, &session.target.target_dir, elapsed, quiet);
                }
                if let Some(page) = &mut page {
                    page.publish(session, &project, &flags, stats, quiet)
                        .await?;
                }
                // Builds publish into the server as the `server` target and it
                // reloads or restarts after each; the first one starts it.
                if let (Some(manager), false) = (&server, server_started) {
                    server::start_console(manager, &project_path).await?;
                    server_started = true;
                }
                // The build already reloaded a connected Minecraft; say so, or
                // once builds reach Minecraft, how to connect it.
                let build = live_reload.take_build();
                if build.is_some() && !live_reload_started {
                    // Turned off, it's asked again after the next build: the
                    // app can turn it on meanwhile.
                    live_reload_started = start_live_reload(
                        live_reload,
                        &project_path,
                        quiet && !asked,
                        json || quiet,
                        // The server's console reads what is typed.
                        server.is_none(),
                    );
                }
                let ran = build.and_then(|build| build.reload);
                if let (Some(reload), false) = (ran, json || quiet) {
                    let does = match reload {
                        PackReload::Scripts => "/reload",
                        PackReload::Packs => "/reload all",
                    };
                    println!("  Minecraft  {does}");
                }
                Ok(())
            },
        )
        .await;
    }
    let (session, stats, elapsed) = open_and_build(&service, &project, &flags).await?;
    if json {
        super::report::success(
            "dev",
            super::report::build_result(&stats, &session.target.target_dir, elapsed),
        )?;
    } else {
        print_build_stats(&stats, &session.target.target_dir, elapsed, quiet);
    }
    session.dispose().await;
    Ok(())
}

/// Wait for Minecraft to connect and say how, unless the policy is off: then
/// nothing here would use the connection. Returns whether it waits. `silent`
/// prints nothing, `stderr` keeps stdout for others, and `ask` allows questions.
fn start_live_reload(
    live_reload: &'static LiveReload,
    project: &Path,
    silent: bool,
    stderr: bool,
    ask: bool,
) -> bool {
    if live_reload.policy(project) == ReloadPolicy::Manual {
        return false;
    }
    let print = move |line: String| match (silent, stderr) {
        (true, _) => {}
        (_, true) => eprintln!("{line}"),
        _ => println!("{line}"),
    };
    let questions =
        (ask && !silent && std::io::stdin().is_terminal()).then(|| Questions::start(stderr));
    match (live_reload.minecraft_setup(), &questions) {
        (MinecraftSetup::Done, _) => print(format!(
            "{} worlds you open in Minecraft connect by themselves",
            ui::heading("Live reload:")
        )),
        (
            setup @ (MinecraftSetup::Needed
            | MinecraftSetup::OtherDebugger
            | MinecraftSetup::Running),
            Some(questions),
        ) => {
            print(format!(
                "{} Minecraft can reload your world after each build, so you don't type /reload yourself.\n  For that, your worlds must connect to Salp, on this computer only. Salp can then reload\n  them and debug scripts. This turns on {} in Minecraft's\n  settings; turn it off again under Settings → Creator.",
                ui::heading("Live reload:"),
                ui::label("Attach Debugger on Load"),
            ));
            if setup == MinecraftSetup::OtherDebugger {
                print(ui::warning(
                    "Minecraft already connects to another debugger, such as VS Code's. This replaces that",
                ));
            }
            questions.ask("Let Salp change that setting? [y/N]", move |answer| {
                if !yes(answer) {
                    return print(manual_setup());
                }
                let report = move |setup| match setup {
                    Ok(MinecraftSetup::Done) => print(ui::success(
                        "Minecraft is set up; worlds you open connect by themselves",
                    )),
                    Ok(MinecraftSetup::Running) => print(ui::warning(
                        "Quit Minecraft once to finish the setup. Salp waits for that and keeps building",
                    )),
                    Ok(_) => print(manual_setup()),
                    Err(error) => {
                        print(ui::warning(format!("Couldn't set up Minecraft: {error}")));
                        print(manual_setup());
                    }
                };
                report(live_reload.set_up_minecraft(report));
            });
        }
        _ => print(manual_setup()),
    }
    let path = project.to_path_buf();
    let runtime = tokio::runtime::Handle::current();
    let before = Mutex::new(LiveReloadStatus {
        policy: ReloadPolicy::Smart,
        link: Some(MinecraftLinkState::Waiting),
        minecraft: 0,
        reload_waits: false,
        needs_reload: false,
        can_leave: false,
    });
    live_reload.start(
        project,
        Arc::new(move || {
            let status = live_reload.status(&path);
            let before = std::mem::replace(
                &mut *before.lock().unwrap_or_else(|error| error.into_inner()),
                status.clone(),
            );
            if status.reload_waits && !before.reload_waits {
                print(ui::warning(
                    "Minecraft reloads once you return to its window. If it doesn't, type /reload all in its chat",
                ));
            }
            let Some(link) = status.link else { return };
            let changed = before.link != status.link;
            match link {
                MinecraftLinkState::Connected if changed || status.minecraft > before.minecraft => {
                    print(ui::success("Minecraft connected, reloading after builds"));
                }
                MinecraftLinkState::Waiting
                    if changed && before.link != Some(MinecraftLinkState::PortInUse) =>
                {
                    print(ui::warning(
                        "Minecraft disconnected; it connects again when you open a world",
                    ));
                }
                MinecraftLinkState::PortInUse if changed => print(ui::warning(format!(
                    "Port {MINECRAFT_LINK_PORT} is in use by another program; live reload starts once it's free"
                ))),
                MinecraftLinkState::PasscodeWrong if changed => print(ui::warning(
                    "Minecraft didn't accept that debugger passcode; open the world again to enter another",
                )),
                MinecraftLinkState::PasscodeNeeded if changed => match &questions {
                    Some(questions) => {
                        let runtime = runtime.clone();
                        questions.ask("Debugger passcode from Minecraft:", move |passcode| {
                            if !passcode.is_empty() {
                                let passcode = passcode.to_owned();
                                runtime.spawn(live_reload.unlock(passcode));
                            }
                        });
                    }
                    None => print(ui::warning(
                        "Minecraft requires a debugger passcode; turn it off in its Creator settings, or run `salp dev` in a terminal to enter it",
                    )),
                },
                MinecraftLinkState::ConfirmWorld if changed => match &questions {
                    Some(questions) => {
                        let path = path.clone();
                        questions.ask(
                            "Is the open world the one you test this project in? Builds then reload it. [y/N]",
                            move |answer| {
                                if yes(answer) {
                                    live_reload.reload_now(&path, None);
                                }
                            },
                        );
                    }
                    None => print(ui::warning(
                        "Not reloading the open world: it doesn't seem to have this project's packs. Pass `--reload smart` to reload any world",
                    )),
                },
                _ => {}
            }
        }),
    );
    true
}

fn manual_setup() -> String {
    format!(
        "{} in Minecraft, open Settings → Creator, turn on {} and choose {} with {} and port {}\n  You only do this once. In a world that's already open, run {}",
        ui::heading("Live reload:"),
        ui::label("Attach Debugger on Load"),
        ui::label("connect"),
        ui::label("localhost"),
        ui::label(MINECRAFT_LINK_PORT.to_string()),
        ui::path(format!(
            "/script debugger connect localhost {MINECRAFT_LINK_PORT}"
        ))
    )
}

fn yes(answer: &str) -> bool {
    matches!(answer.to_ascii_lowercase().as_str(), "y" | "yes")
}

type Question = (String, Box<dyn FnOnce(&str) + Send>);

/// Asks one question after another in the terminal, without holding up builds.
/// `stderr` keeps stdout for others.
struct Questions(std::sync::mpsc::Sender<Question>);

impl Questions {
    fn start(stderr: bool) -> Self {
        use std::io::Write;

        let (sender, questions) = std::sync::mpsc::channel::<Question>();
        std::thread::spawn(move || {
            for (question, answered) in questions {
                let question = ui::label(&question);
                if stderr {
                    eprint!("{question} ");
                } else {
                    print!("{question} ");
                    let _ = std::io::stdout().flush();
                }
                let mut answer = String::new();
                match std::io::stdin().read_line(&mut answer) {
                    Ok(length) if length > 0 => answered(answer.trim()),
                    _ => return,
                }
            }
        });
        Self(sender)
    }

    fn ask(&self, question: &str, answered: impl FnOnce(&str) + Send + 'static) {
        let _ = self.0.send((question.to_owned(), Box::new(answered)));
    }
}

/// What builds go to: `--target`'s entries, else the profile's.
async fn target_entries(
    project: &super::ProjectRoot,
    flags: &BuildFlags,
) -> Result<Vec<TargetEntry>> {
    use salp_fs::ProjectFsExt;

    if !flags.targets.is_empty() {
        return Ok(flags
            .targets
            .iter()
            .map(|target| TargetEntry::parse(target))
            .collect());
    }
    // A missing or broken config.json is the build's to report, and `salp
    // dev` keeps watching until it's fixed.
    let Ok(source) = project.sources().read_to_string(&project.config_file).await else {
        return Ok(Vec::new());
    };
    let Ok(profile) = salp_project_config::parse_project_config(&source)
        .map_err(|_| ())
        .and_then(|config| config.profile(&flags.profile).map_err(|_| ()))
    else {
        return Ok(Vec::new());
    };
    Ok(profile.target)
}

/// The profile's targets, or `--target`'s, plus `server`. A profile without
/// targets builds into the fallback folder, which it keeps.
async fn with_server_target(
    project: &super::ProjectRoot,
    flags: &BuildFlags,
) -> Result<Vec<String>> {
    use miette::IntoDiagnostic;
    use salp_fs::ProjectFsExt;

    let mut targets = if flags.targets.is_empty() {
        let source = project
            .sources()
            .read_to_string(&project.config_file)
            .await
            .into_diagnostic()?;
        let config =
            salp_project_config::parse_project_config(&source).map_err(miette::Report::new)?;
        let profile = config
            .profile(&flags.profile)
            .map_err(|error| miette::miette!("{error}"))?;
        profile
            .target
            .iter()
            .map(|entry| match entry {
                TargetEntry::Named(name) => Ok(name.as_str().to_owned()),
                TargetEntry::Path(path) => Ok(path.clone()),
                TargetEntry::PerPack(_) => Err(miette::miette!(
                    help = "Add `server` to the profile's `target` list instead.",
                    "--server can't add the server to the per-pack target of profile `{}`",
                    flags.profile
                )),
            })
            .collect::<Result<Vec<_>>>()?
    } else {
        flags.targets.clone()
    };
    if targets.is_empty() {
        targets.push(salp_project_config::target::FALLBACK_TARGET.into());
    }
    let server = salp_project_config::TargetName::Server.as_str();
    if !targets.iter().any(|target| target == server) {
        targets.push(server.into());
    }
    Ok(targets)
}
