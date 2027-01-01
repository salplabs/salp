//! Salp desktop (Tauri) shell — service dispatch plus shell-only commands.

mod agent;
mod agent_node;
mod agent_path;
mod app_state;
mod assets;
mod bootstrap;
mod commands;
mod desktop_host;
mod device;
mod error;
mod extensions;
mod favorites;
mod file_open;
mod git;
mod json_list_store;
mod libraries;
mod lifecycle;
mod menu;
mod recent;
mod recovery;
mod request;
mod startup_timing;
mod terminal;
mod updater;

pub use app_state::AppState;
pub use startup_timing::record_process_launch;

use menu::update_native_menu;

use desktop_host::{DesktopHost, DesktopService};
use lifecycle::{BackgroundShutdown, CloseGuard};
use tauri::{Emitter, Manager};

pub(crate) fn shutdown_services(app: &tauri::AppHandle) {
    // Terminal processes would otherwise outlive the app.
    tauri::async_runtime::block_on(app.state::<AppState>().terminals.close_all());
    shutdown_agent_and_server(app);
}

fn shutdown_agent_and_server(app: &tauri::AppHandle) {
    tauri::async_runtime::block_on(app.state::<agent::AgentManager>().shutdown());
    // A running dedicated server saves its world and stops with the app.
    salp_service::shutdown_bds();
}

/// Return the workbench window, building it from the `main` config when it does not
/// exist yet. Setup and the macOS reopen path share this so the window is built once.
pub(crate) fn ensure_main_window<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::WebviewWindow<R>> {
    if let Some(window) = app.get_webview_window("main") {
        return Ok(window);
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or(tauri::Error::WindowNotFound)?;
    let mut builder = tauri::WebviewWindowBuilder::from_config(app, config)?;
    if startup_timing::probe_enabled() {
        builder = builder.initialization_script("window.__SALP_STARTUP_PROBE__ = true;");
    }
    if cfg!(windows) {
        // WebView2 asks before a page reads the clipboard, unless the app allows it.
        // It also drops a pinch on a touchpad unless the app may be zoomed, which `pinch.js`
        // prevents. Both have to be there before the first page loads.
        builder = builder
            .enable_clipboard_access()
            .zoom_hotkeys_enabled(true)
            .initialization_script(include_str!("pinch.js"));
    }
    builder.build()
}

/// Show the workbench window, creating a fresh one when it was closed (macOS keeps
/// the app running without a window).
#[cfg(target_os = "macos")]
pub(crate) fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if app.state::<BackgroundShutdown>().in_progress() {
        return;
    }
    match ensure_main_window(app) {
        Ok(window) => {
            let _ = window.set_focus();
        }
        Err(error) => log::error!("Could not open the main window: {error}"),
    }
}

/// The window closed but the app keeps running (macOS): stop what belonged to it.
/// The next window starts its own sessions, terminals, agent and server.
#[cfg(target_os = "macos")]
fn release_window_services(app: &tauri::AppHandle) {
    bootstrap::end_page_sessions(app);
    tauri::async_runtime::spawn(app.state::<AppState>().terminals.close_all());
    let app = app.clone();
    std::thread::spawn(move || {
        if !app.state::<BackgroundShutdown>().in_progress() {
            shutdown_agent_and_server(&app);
        }
    });
}

/// Close any remaining window, stop services off the event loop, then exit.
fn begin_background_shutdown(app: &tauri::AppHandle) {
    if !app.state::<BackgroundShutdown>().begin() {
        return;
    }
    // An approved quit keeps the process alive for the save, not the window.
    for window in app.webview_windows().into_values() {
        if let Err(error) = window.destroy() {
            log::error!("Could not close window during shutdown: {error}");
        }
    }
    // Without a window the app has nothing to show while the server saves.
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    let app = app.clone();
    std::thread::spawn(move || {
        shutdown_services(&app);
        app.state::<BackgroundShutdown>().finish();
        app.exit(0);
    });
}

/// Background Bedrock warm-up for desktop: load data, then idle-build the
/// process-wide `BedrockCatalog::bundled()` cache. Failures are log-only: a
/// failed load or catalog prefetch stays retryable on first real use.
fn warm_bedrock_after_setup() {
    if let Err(error) = salp_bedrock_data::BedrockDataHandle::current() {
        log::error!("Bedrock data warm-up failed: {error}");
        return;
    }
    if let Err(error) = salp_bedrock_catalog::BedrockCatalog::prefetch_bundled() {
        log::error!("Bedrock catalog idle prefetch failed: {error}");
    }
}

fn desktop_context() -> tauri::Context<tauri::Wry> {
    let mut context = tauri::generate_context!();
    assets::install(&mut context);
    context
}

/// Read the same embedded asset the offline About viewer requests, without a
/// webview, network connection, project activation, or sidecar launch.
pub fn bundled_notices() -> Result<Vec<u8>, String> {
    let context = desktop_context();
    let key = tauri::utils::assets::AssetKey::from("/licenses/notices.json");
    let bytes = context.assets().get(&key).ok_or_else(|| {
        "Bundled notices are missing; use a packaged custom-protocol build.".to_owned()
    })?;
    if bytes.len() > 12 * 1024 * 1024 {
        return Err("Bundled notices exceed the supported size.".to_owned());
    }
    Ok(bytes.into_owned())
}

/// The built app has no console on Windows, so the log file is the only place
/// that can say where a panic happened.
fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        log::error!("{panic}");
        default(panic);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    startup_timing::record_process_launch();
    log_panics();
    let context_started = std::time::Instant::now();
    let context = desktop_context();
    let context_elapsed_ms = context_started.elapsed().as_secs_f64() * 1_000.0;
    let build_started = std::time::Instant::now();
    let builder = tauri::Builder::default();
    // Install our guarded Quit action once. Tauri would otherwise build its
    // default menu before setup, only to replace it as the window opens.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::initial_menu);
    let app = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                // `targets` replaces the defaults; keep both so logs still persist.
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: None,
                    }),
                ])
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED
                        | tauri_plugin_window_state::StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .setup(move |app| {
            startup_timing::log_probe_milestone(
                "setup_enter",
                Some(format_args!("context_ms={context_elapsed_ms:.2}")),
            );
            salp_service::LiveReload::process().can_ask();
            salp_service::LiveReload::process().record_performance();
            let launch_paths = file_open::launch_paths();
            let has_launch_paths = !launch_paths.is_empty();
            // Only queue here: the window is built below, after the service is
            // managed, and takes the queue on boot.
            file_open::queue_launch_paths(app.handle(), launch_paths);

            // Measurement only — marks wrap the deferred Bedrock warm-up path.
            let clock = startup_timing::StartupClock::start();

            let phase = clock.mark(startup_timing::phase::SERVICE_MANAGED);
            app.manage(DesktopService::new(DesktopHost::new(app.handle().clone())));
            clock.finish_phase(startup_timing::phase::SERVICE_MANAGED, phase);

            #[cfg(not(debug_assertions))]
            {
                let phase = clock.mark(startup_timing::phase::BEDROCK_PATH);
                // Steps before the window log failures instead of aborting setup,
                // so the window always opens.
                let pinned = match std::env::var_os("SALP_BEDROCK_DATA") {
                    Some(path) => salp_bedrock_data::prefer_bedrock_data_path(
                        std::path::PathBuf::from(path),
                    ),
                    None => match app.path().resource_dir() {
                        Ok(directory) => salp_bedrock_data::prefer_trusted_bedrock_data_path(
                            directory.join(salp_bedrock_data::BEDROCK_BUNDLE_NAME),
                        ),
                        Err(error) => {
                            log::error!("Could not resolve the Bedrock data path: {error}");
                            false
                        }
                    },
                };
                if !pinned {
                    log::warn!(
                        "Bedrock data path pin was ignored; store already populated or lock poisoned"
                    );
                }
                clock.finish_phase(startup_timing::phase::BEDROCK_PATH, phase);
            }

            // Pre-warm the hub catalog (always) and the most recent project's LSP
            // session (unless launch args opened specific files) before building
            // the WKWebView window.
            bootstrap::spawn_prewarm(app.handle().clone(), !has_launch_paths);

            {
                let phase = clock.mark(startup_timing::phase::BEDROCK_WARMUP);
                // A failed warm-up stays retryable: the first service request calls
                // `bedrock_data()` again and reports the same error to the caller.
                if let Err(error) = std::thread::Builder::new()
                    .name("salp-bedrock-warmup".into())
                    .spawn(|| {
                        let started = std::time::Instant::now();
                        warm_bedrock_after_setup();
                        startup_timing::log_elapsed(
                            startup_timing::phase::BEDROCK_WARMUP_DONE,
                            started.elapsed(),
                            true,
                        );
                    })
                {
                    log::error!("Could not start Bedrock warm-up: {error}");
                }
                clock.finish_phase(startup_timing::phase::BEDROCK_WARMUP, phase);
            }

            #[cfg(debug_assertions)]
            {
                let phase = clock.mark(startup_timing::phase::DEV_EXTENSIONS);
                if let Err(error) = std::thread::Builder::new()
                    .name("salp-dev-extensions".into())
                    .spawn(|| {
                        if let Err(error) = extensions::install_dev_extensions() {
                            log::warn!("Dev extension sync failed: {error}");
                        }
                    })
                {
                    log::warn!("Could not start dev extension sync: {error}");
                }
                clock.finish_phase(startup_timing::phase::DEV_EXTENSIONS, phase);
            }

            startup_timing::log_probe_milestone("pre_window_build", None);
            let phase = clock.mark(startup_timing::phase::WINDOW_BUILD);
            ensure_main_window(app.handle())?;
            clock.finish_phase(startup_timing::phase::WINDOW_BUILD, phase);
            startup_timing::log_probe_milestone("window_built", None);

            clock.finish_setup();
            Ok(())
        })
        .on_page_load(|webview, payload| {
            match payload.event() {
                tauri::webview::PageLoadEvent::Started => {
                    startup_timing::log_probe_milestone(
                        "page_load_started",
                        Some(format_args!("url={}", payload.url())),
                    );
                    if webview.label() == "main" {
                        bootstrap::end_replaced_page(webview.app_handle());
                        webview.app_handle().state::<recovery::WriterLocks>().reset();
                        webview
                            .app_handle()
                            .state::<bootstrap::BootstrapState>()
                            .page_load_started();
                        // The page before this one can't stop its debuggers any more.
                        let app = webview.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(service) = app.try_state::<DesktopService>() {
                                service.detach_debuggers().await;
                            }
                        });
                    }
                    let app = webview.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        app.state::<agent::AgentManager>().shutdown().await;
                    });
                }
                tauri::webview::PageLoadEvent::Finished => {
                    startup_timing::log_probe_milestone(
                        "page_load_finished",
                        Some(format_args!("url={}", payload.url())),
                    );
                }
            }
        })
        .on_menu_event(|app, event| {
            if event.id().0 == "salp:quit" {
                let guard = app.state::<CloseGuard>();
                if !guard.should_guard() {
                    app.exit(0);
                } else if guard.begin_request(true) {
                    if let Err(error) = app.emit(salp_protocol::NATIVE_CLOSE_REQUESTED_EVENT, ()) {
                        guard.resolve(false);
                        log::error!("Could not request frontend close confirmation: {error}");
                    }
                }
                return;
            }
            let _ = app.emit(
                salp_protocol::NATIVE_MENU_ACTION_EVENT,
                if event.id().0 == "salp:about" {
                    "help.about".to_owned()
                } else {
                    event.id().0.clone()
                },
            );
        })
        .manage(agent::AgentManager::default())
        .manage(AppState::default())
        .manage(bootstrap::BootstrapState::default())
        .manage(recovery::WriterLocks::default())
        .manage(menu::NativeMenuState::default())
        .manage(CloseGuard::default())
        .manage(BackgroundShutdown::default())
        .manage(file_open::FileOpenState::default())
        .manage(updater::PendingUpdate::default())
        .manage(device::DeviceLinkState::default())
        .invoke_handler(tauri::generate_handler![
            commands::service::salp_dispatch,
            bootstrap::take_prewarmed_lsp_session,
            bootstrap::take_startup_snapshot,
            agent::native_agent_status,
            agent::native_agent_limits,
            agent::run_native_agent,
            agent::answer_native_agent,
            agent::cancel_native_agent,
            commands::hub::set_native_close_ready,
            commands::hub::resolve_native_close,
            update_native_menu,
            commands::hub::pick_project_directory,
            commands::hub::pick_project_library_directory,
            commands::hub::pick_minecraft_directory,
            commands::project::open_native_terminal_session,
            commands::project::write_native_terminal_session,
            commands::project::interrupt_native_terminal_session,
            commands::project::close_native_terminal_session,
            commands::fs::global_extension_root,
            recovery::lock_recovery_writer,
            recovery::unlock_recovery_writer,
            recovery::read_workspace_recovery,
            recovery::write_workspace_recovery,
            file_open::take_native_opened_files,
            file_open::pick_native_files,
            file_open::pick_native_import_directory,
            file_open::read_native_opened_file,
            file_open::write_native_opened_file,
            updater::check_native_update,
            updater::check_native_version,
            updater::download_native_update,
            updater::install_native_update,
            startup_timing::report_startup_mark,
            device::device_link_start,
            device::device_link_stop,
            device::device_link_status,
            device::device_link_publish,
            device::live_reload_start,
            device::live_reload_status,
            device::live_reload_set_policy,
            device::live_reload_stop,
            device::live_reload_now,
            device::live_reload_leave_world,
            device::minecraft_setup,
            device::live_reload_unlock,
            device::device_link_build,
            device::device_link_fail,
        ])
        .build(context)
        .expect("error while building Salp desktop application");
    startup_timing::log_probe_milestone(
        "builder_built",
        Some(format_args!(
            "build_ms={:.2}",
            build_started.elapsed().as_secs_f64() * 1_000.0
        )),
    );
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &event {
            file_open::queue_paths(app, urls.iter().filter_map(|url| url.to_file_path().ok()));
        }

        if let tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } = &event
        {
            if label == "main" {
                let bootstrap = app.state::<bootstrap::BootstrapState>();
                bootstrap.invalidate_catalog();
                bootstrap.invalidate_recovery();
                // The process can outlive its window. A relaunch must be able to
                // claim this window's drafts instead of keeping a stale copy.
                app.state::<recovery::WriterLocks>().reset();
            }
        }

        let shutdown = app.state::<BackgroundShutdown>();
        let guard = app.state::<CloseGuard>();
        // Like other Mac apps, Salp keeps running after its window closes: a Dock
        // click or a Finder open then shows a new window without relaunching the
        // process. Quitting (menu, Cmd+Q, Dock) still exits through the guard.
        #[cfg(target_os = "macos")]
        match &event {
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::Destroyed,
                ..
            } if !shutdown.in_progress() => {
                release_window_services(app);
                return;
            }
            // Emitted by the runtime when the last window closes, unlike `app.exit`.
            tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } if !shutdown.in_progress() => {
                api.prevent_exit();
                return;
            }
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                reveal_main_window(app);
                return;
            }
            _ => {}
        }
        match &event {
            tauri::RunEvent::Exit => {
                // Quit paths that skip the window events still wait for the save.
                if shutdown.begin() {
                    shutdown_services(app);
                    shutdown.finish();
                } else {
                    shutdown.wait();
                }
            }
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::Destroyed,
                ..
            } => begin_background_shutdown(app),
            tauri::RunEvent::ExitRequested { api, .. } if !guard.should_guard() => {
                begin_background_shutdown(app);
                if shutdown.in_progress() {
                    api.prevent_exit();
                }
                return;
            }
            _ => {}
        }
        if !guard.should_guard() {
            return;
        }
        let quit = match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                api.prevent_exit();
                true
            }
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => {
                api.prevent_close();
                false
            }
            _ => return,
        };
        if guard.begin_request(quit) {
            if let Err(error) = app.emit(salp_protocol::NATIVE_CLOSE_REQUESTED_EVENT, ()) {
                guard.resolve(false);
                log::error!("Could not request frontend close confirmation: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::desktop_host::desktop_host_config;
    use salp_bedrock_catalog::BedrockCatalog;
    use salp_protocol::NativeMenuEntry;
    use tauri::Manager;

    /// `ensure_main_window` adds the startup-probe script; a window Tauri creates on
    /// its own from config would skip it, so every config must keep `create: false`.
    #[test]
    fn window_configs_leave_window_creation_to_setup() {
        let configs = [
            ("tauri.conf.json", include_str!("../tauri.conf.json")),
            (
                "tauri.macos.conf.json",
                include_str!("../tauri.macos.conf.json"),
            ),
        ];
        for (name, source) in configs {
            let config: serde_json::Value = serde_json::from_str(source).unwrap();
            let windows = config["app"]["windows"].as_array();
            for window in windows.into_iter().flatten() {
                assert_eq!(
                    window["create"],
                    serde_json::Value::Bool(false),
                    "{name} window must set \"create\": false"
                );
            }
        }
        let platform_configs = std::fs::read_dir(env!("CARGO_MANIFEST_DIR"))
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name.starts_with("tauri.") && name.ends_with(".conf.json"))
            .filter(|name| !configs.iter().any(|(known, _)| known == name))
            .collect::<Vec<_>>();
        assert!(
            platform_configs.is_empty(),
            "check \"create\": false in {platform_configs:?} and add it here"
        );
    }

    #[test]
    fn launch_paths_queue_before_the_window_and_the_window_builds_once() {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.windows = vec![tauri::utils::config::WindowConfig {
            label: "main".into(),
            create: false,
            ..Default::default()
        }];
        let app = tauri::test::mock_builder()
            .manage(crate::file_open::FileOpenState::default())
            .build(context)
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("entity.json");
        std::fs::write(&path, b"{}").unwrap();

        // Queueing launch paths must not build the window ahead of setup.
        assert!(crate::file_open::queue_launch_paths(app.handle(), [path]));
        assert!(app.get_webview_window("main").is_none());

        let first = super::ensure_main_window(app.handle()).unwrap();
        let second = super::ensure_main_window(app.handle()).unwrap();
        assert_eq!(first.label(), "main");
        assert_eq!(second.label(), "main");
        assert_eq!(app.webview_windows().len(), 1);
    }

    #[test]
    fn ensure_main_window_fails_without_a_main_config() {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.windows.clear();
        let app = tauri::test::mock_builder().build(context).unwrap();
        assert!(super::ensure_main_window(app.handle()).is_err());
    }

    #[test]
    fn capabilities_match_contract() {
        let config = desktop_host_config();
        let caps = serde_json::to_value(&config.capabilities).unwrap();
        assert_eq!(caps["version"], config.version);
        assert_eq!(caps["build"], true);
        assert_eq!(caps["session"], true);
        assert_eq!(caps["fileSystemAccessRequired"], false);
        assert!(caps["modes"].as_array().unwrap().len() == 2);
    }

    #[test]
    fn classifies_editor_files_with_the_rust_catalog() {
        let catalog = BedrockCatalog::bundled().expect("bundled catalog");
        assert_eq!(
            catalog.classify("RP/models/entity/boat.json", ""),
            Some("geometry"),
        );
        assert_eq!(
            catalog.classify("RP/particles/spark.json", ""),
            Some("particle"),
        );
    }

    #[test]
    fn deserializes_recursive_native_menu_state() {
        let entry: NativeMenuEntry = serde_json::from_value(serde_json::json!({
            "type": "submenu",
            "label": "Perspective",
            "icon": "i-lucide-camera",
            "enabled": false,
            "entries": [
                {
                    "type": "action",
                    "id": "model.camera.front",
                    "title": "Front",
                    "icon": "i-lucide-square",
                    "enabled": true,
                    "checked": true
                },
                { "type": "separator" }
            ]
        }))
        .expect("native menu entry should deserialize");

        match entry {
            NativeMenuEntry::Submenu {
                icon,
                enabled,
                entries,
                ..
            } => {
                assert_eq!(icon.as_deref(), Some("i-lucide-camera"));
                assert!(!enabled);
                assert!(matches!(
                    entries.first(),
                    Some(NativeMenuEntry::Action {
                        checked: Some(true),
                        ..
                    })
                ));
                assert!(matches!(entries.get(1), Some(NativeMenuEntry::Separator)));
            }
            _ => panic!("expected submenu"),
        }
    }
}
