//! In-app updates from the signed `latest.json` manifests attached to GitHub releases.

use crate::error::AppError;
use crate::lifecycle::CloseGuard;
use salp_protocol::{ErrorCode, HostError, NativeUpdate, NativeUpdateProgress, UpdateChannel};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::ipc::Channel;
use tauri::State;
use tauri_plugin_updater::{Update, UpdaterExt};

const RELEASES: &str = "https://github.com/salplabs/salp/releases";
/// Progress messages are coalesced to one per this many downloaded bytes.
const PROGRESS_STEP: u64 = 512 * 1024;

/// Manifests consulted for a channel, most stable first. Stable is GitHub's
/// latest release; prerelease channels keep their manifest on a rolling
/// `channel-<name>` release so that every build has one fixed URL.
pub fn channel_manifests(channel: UpdateChannel) -> Vec<(UpdateChannel, String)> {
    [
        (
            UpdateChannel::Stable,
            format!("{RELEASES}/latest/download/latest.json"),
        ),
        (
            UpdateChannel::Beta,
            format!("{RELEASES}/download/channel-beta/latest.json"),
        ),
        (
            UpdateChannel::Nightly,
            format!("{RELEASES}/download/channel-nightly/latest.json"),
        ),
    ]
    .into_iter()
    .filter(|(candidate, _)| *candidate <= channel)
    .collect()
}

struct Checked {
    update: Update,
    channel: UpdateChannel,
}

/// The release found by the last check, and its verified bytes once downloaded.
#[derive(Default)]
pub struct PendingUpdate(Mutex<PendingState>);

#[derive(Default)]
struct PendingState {
    generation: u64,
    checked: Option<Checked>,
    downloaded: Option<(String, Arc<Vec<u8>>)>,
}

impl PendingUpdate {
    fn lock(&self) -> MutexGuard<'_, PendingState> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    fn begin_check(&self) -> u64 {
        let mut state = self.lock();
        state.generation += 1;
        state.generation
    }

    /// Replaces the checked release; downloaded bytes survive only for the same version.
    fn remember(&self, generation: u64, checked: Option<Checked>) -> Result<(), AppError> {
        let mut state = self.lock();
        if generation != state.generation {
            return Err(AppError::from("A newer update check has started"));
        }
        if state.downloaded.as_ref().map(|(version, _)| version)
            != checked.as_ref().map(|checked| &checked.update.version)
        {
            state.downloaded = None;
        }
        state.checked = checked;
        Ok(())
    }

    async fn install(
        &self,
        guard: &CloseGuard,
        install: impl FnOnce(Update, &[u8]) -> Result<(), AppError> + Send + 'static,
    ) -> Result<(), AppError> {
        let (update, version, bytes) = {
            let mut state = self.lock();
            let update = state
                .checked
                .as_ref()
                .map(|checked| checked.update.clone())
                .ok_or_else(|| AppError::from("No update is ready to install"))?;
            match state.downloaded.take() {
                Some((version, bytes)) if version == update.version => (update, version, bytes),
                _ => return Err(AppError::from("The update has not finished downloading")),
            }
        };
        guard.allow_exit(true);
        // The Windows installer calls shutdown_services, which blocks on the async runtime.
        let package = Arc::clone(&bytes);
        let result = tauri::async_runtime::spawn_blocking(move || install(update, &package))
            .await
            .map_err(AppError::from_display)
            .flatten();
        if result.is_err() {
            guard.allow_exit(false);
            let mut state = self.lock();
            if state.downloaded.is_none()
                && state
                    .checked
                    .as_ref()
                    .is_some_and(|checked| checked.update.version == version)
            {
                state.downloaded = Some((version, bytes));
            }
        }
        result
    }
}

/// Debug builds and unsigned local bundles never check for updates.
fn updates_enabled() -> bool {
    !cfg!(debug_assertions)
}

fn newer(candidate: &str, than: &str) -> bool {
    match (
        semver::Version::parse(candidate),
        semver::Version::parse(than),
    ) {
        (Ok(candidate), Ok(than)) => candidate > than,
        _ => false,
    }
}

/// Channel a build was published on, from its prerelease identifier.
fn build_channel(version: &semver::Version) -> UpdateChannel {
    match version.pre.as_str().split('.').next() {
        Some("") | None => UpdateChannel::Stable,
        Some("nightly") => UpdateChannel::Nightly,
        Some(_) => UpdateChannel::Beta,
    }
}

/// `Some(false)` offers an upgrade. `Some(true)` offers a downgrade, only for
/// a build from a less stable channel than the selected one, so that a broken
/// nightly or beta can be left without waiting for the next stable release.
fn offer(current: &str, release: &str, channel: UpdateChannel) -> Option<bool> {
    let current = semver::Version::parse(current).ok()?;
    let release = semver::Version::parse(release).ok()?;
    if release > current {
        Some(false)
    } else if release < current && build_channel(&current) > channel {
        Some(true)
    } else {
        None
    }
}

#[tauri::command]
pub async fn check_native_update(
    request: crate::request::TypedRequest<salp_protocol::NativeUpdateCheckRequest>,
    app: tauri::AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<NativeUpdate>, AppError> {
    let crate::request::TypedRequest(salp_protocol::NativeUpdateCheckRequest { channel }) = request;
    if !updates_enabled() {
        return Ok(None);
    }
    let generation = pending.begin_check();
    let mut best: Option<Checked> = None;
    let mut failure = None;
    let mut reachable = false;
    for (source, url) in channel_manifests(channel) {
        // Older releases are candidates too; `offer` decides below.
        let checked = manifest_updater(&app, &url, |current, release| release.version != current)?
            .check()
            .await;
        match checked {
            Ok(update) => {
                reachable = true;
                if let Some(update) = update {
                    if best
                        .as_ref()
                        .is_none_or(|best| newer(&update.version, &best.update.version))
                    {
                        best = Some(Checked {
                            update,
                            channel: source,
                        });
                    }
                }
            }
            // A prerelease channel without builds yet must not hide stable releases.
            Err(error) => {
                log::warn!("Update manifest {url} failed: {error}");
                failure.get_or_insert(error);
            }
        }
    }
    if let (false, Some(error)) = (reachable, failure) {
        return Err(AppError::from_display(error));
    }
    let best = best.and_then(|checked| {
        offer(
            &checked.update.current_version,
            &checked.update.version,
            channel,
        )
        .map(|downgrade| (checked, downgrade))
    });
    let available = best.as_ref().map(|(checked, downgrade)| NativeUpdate {
        version: checked.update.version.clone(),
        current_version: checked.update.current_version.clone(),
        channel: checked.channel,
        notes: checked.update.body.clone(),
        downgrade: *downgrade,
    });
    pending.remember(generation, best.map(|(checked, _)| checked))?;
    Ok(available)
}

/// Prepares one exact release, older or newer, from its own release's
/// manifest. This is the escape hatch for a release with a serious bug; the
/// frontend asks for confirmation before calling it.
#[tauri::command]
pub async fn check_native_version(
    request: crate::request::TypedRequest<salp_protocol::NativeVersionRequest>,
    app: tauri::AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<NativeUpdate, AppError> {
    let crate::request::TypedRequest(salp_protocol::NativeVersionRequest { version }) = request;
    let requested = release_version(&version)?;
    if !updates_enabled() {
        return Err(AppError::from("Development builds do not install releases"));
    }
    let generation = pending.begin_check();
    let wanted = requested.clone();
    let update = manifest_updater(&app, &version_manifest(&requested), move |_, release| {
        release.version == wanted
    })?
    .check()
    .await
    .map_err(|error| {
        AppError::from(HostError::new(
            ErrorCode::NotFound,
            format!("Salp IDE {requested} is not available for this platform: {error}"),
        ))
    })?
    .ok_or_else(|| {
        AppError::from(HostError::new(
            ErrorCode::NotFound,
            format!("The {requested} release does not describe that version"),
        ))
    })?;
    if update.version == update.current_version {
        return Err(AppError::from(HostError::new(
            ErrorCode::InvalidInput,
            format!("Salp IDE {requested} is already running"),
        )));
    }
    let available = NativeUpdate {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        channel: build_channel(&requested),
        notes: update.body.clone(),
        downgrade: !newer(&update.version, &update.current_version),
    };
    pending.remember(
        generation,
        Some(Checked {
            channel: available.channel,
            update,
        }),
    )?;
    Ok(available)
}

/// A plain semver release version; anything else never reaches a URL.
fn release_version(version: &str) -> Result<semver::Version, AppError> {
    semver::Version::parse(version.trim())
        .ok()
        .filter(|version| version.build.is_empty())
        .ok_or_else(|| {
            AppError::from(HostError::new(
                ErrorCode::InvalidInput,
                "Enter a release version such as 0.2.0 or 0.3.0-beta.1",
            ))
        })
}

/// Every versioned release carries the manifest that was current when it was published.
fn version_manifest(version: &semver::Version) -> String {
    format!("{RELEASES}/download/v{version}/latest.json")
}

fn manifest_updater(
    app: &tauri::AppHandle,
    url: &str,
    comparator: impl Fn(semver::Version, tauri_plugin_updater::RemoteRelease) -> bool
        + Send
        + Sync
        + 'static,
) -> Result<tauri_plugin_updater::Updater, AppError> {
    let handle = app.clone();
    app.updater_builder()
        .endpoints(vec![url.parse().map_err(AppError::from_display)?])
        .map_err(AppError::from_display)?
        // The Windows installer exits this process itself; stop services first.
        .on_before_exit(move || crate::shutdown_services(&handle))
        .version_comparator(comparator)
        .build()
        .map_err(AppError::from_display)
}

/// Downloads and verifies the checked release while the user keeps working.
#[tauri::command]
pub async fn download_native_update(
    pending: State<'_, PendingUpdate>,
    on_progress: Channel<NativeUpdateProgress>,
) -> Result<(), AppError> {
    let update = pending
        .lock()
        .checked
        .as_ref()
        .map(|checked| checked.update.clone())
        .ok_or_else(|| AppError::from("No update is available to download"))?;
    let mut downloaded = 0u64;
    let mut reported = 0u64;
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                if downloaded - reported >= PROGRESS_STEP || Some(downloaded) == total {
                    reported = downloaded;
                    let _ = on_progress.send(NativeUpdateProgress { downloaded, total });
                }
            },
            || {},
        )
        .await
        .map_err(AppError::from_display)?;
    let mut state = pending.lock();
    // A newer check while downloading replaces the release; drop stale bytes.
    if state
        .checked
        .as_ref()
        .is_some_and(|checked| checked.update.version == update.version)
    {
        state.downloaded = Some((update.version, Arc::new(bytes)));
        Ok(())
    } else {
        Err(AppError::from(
            "The selected release changed while downloading",
        ))
    }
}

/// Installs the downloaded release and restarts into it.
///
/// The frontend saves or discards editor state before calling this, so the
/// restart bypasses the close guard instead of asking a second time.
#[tauri::command]
pub async fn install_native_update(
    app: tauri::AppHandle,
    pending: State<'_, PendingUpdate>,
    guard: State<'_, CloseGuard>,
) -> Result<(), AppError> {
    pending
        .install(&guard, |update, bytes| {
            update.install(bytes).map_err(AppError::from_display)
        })
        .await?;
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mock_updater() -> tauri_plugin_updater::Updater {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.windows.clear();
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), serde_json::json!({"pubkey":"fixture"}));
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        app.updater_builder()
            .endpoints(vec!["https://example.invalid/latest.json".parse().unwrap()])
            .unwrap()
            .version_comparator(|_, _| true)
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn installer_can_wait_for_shutdown_and_retry_after_failure() {
        let pending = PendingUpdate::default();
        let guard = CloseGuard::default();
        guard.set_ready(true);
        let update = mock_updater()
            .restore_update(serde_json::json!({
                "version": "1.0.0",
                "url": "https://example.invalid/update",
                "signature": "fixture",
            }))
            .unwrap()
            .unwrap();
        pending.lock().downloaded = Some((update.version.clone(), Arc::new(vec![42])));
        pending.lock().checked = Some(Checked {
            update,
            channel: UpdateChannel::Stable,
        });
        let error = pending
            .install(&guard, |_, _| {
                tauri::async_runtime::block_on(async {});
                Err(AppError::from("installer failed"))
            })
            .await
            .unwrap_err();
        assert!(error.to_string().contains("installer failed"));
        assert!(guard.should_guard());
        pending
            .install(&guard, |_, bytes| {
                assert_eq!(bytes, [42]);
                Ok(())
            })
            .await
            .unwrap();
        assert!(!guard.should_guard());
    }

    #[test]
    fn a_late_nightly_check_cannot_replace_the_stable_selection() {
        let updater = mock_updater();
        let release = |channel, version: &str| Checked {
            channel,
            update: updater
                .restore_update(serde_json::json!({
                    "version": version,
                    "url": "https://example.invalid/update",
                    "signature": "fixture",
                }))
                .unwrap()
                .unwrap(),
        };
        let pending = PendingUpdate::default();
        let nightly = release(UpdateChannel::Nightly, "1.1.0-nightly.1");
        let stable = release(UpdateChannel::Stable, "1.0.0");
        let older = pending.begin_check();
        let newer = pending.begin_check();
        pending.remember(newer, Some(stable)).unwrap();
        assert!(pending.remember(older, Some(nightly)).is_err());
        assert_eq!(
            pending.lock().checked.as_ref().unwrap().update.version,
            "1.0.0"
        );
    }

    #[test]
    fn channels_include_every_more_stable_manifest() {
        let channels = |channel| {
            channel_manifests(channel)
                .into_iter()
                .map(|(source, _)| source)
                .collect::<Vec<_>>()
        };
        assert_eq!(channels(UpdateChannel::Stable), [UpdateChannel::Stable]);
        assert_eq!(
            channels(UpdateChannel::Beta),
            [UpdateChannel::Stable, UpdateChannel::Beta]
        );
        assert_eq!(
            channels(UpdateChannel::Nightly),
            [
                UpdateChannel::Stable,
                UpdateChannel::Beta,
                UpdateChannel::Nightly
            ]
        );
        assert!(channel_manifests(UpdateChannel::Nightly)[2]
            .1
            .ends_with("/download/channel-nightly/latest.json"));
    }

    #[test]
    fn downgrades_are_offered_only_when_leaving_a_less_stable_channel() {
        let nightly = "0.2.1-nightly.202611220300";
        assert_eq!(offer("0.2.0", "0.2.1", UpdateChannel::Stable), Some(false));
        assert_eq!(offer(nightly, "0.2.0", UpdateChannel::Stable), Some(true));
        assert_eq!(
            offer(nightly, "0.2.1-beta.1", UpdateChannel::Beta),
            Some(true)
        );
        assert_eq!(offer(nightly, "0.2.0", UpdateChannel::Nightly), None);
        assert_eq!(
            offer("0.2.1-beta.1", "0.2.0", UpdateChannel::Stable),
            Some(true)
        );
        assert_eq!(offer("0.2.1-beta.1", "0.2.0", UpdateChannel::Beta), None);
        assert_eq!(offer("0.2.1", "0.2.0", UpdateChannel::Stable), None);
        assert_eq!(offer(nightly, nightly, UpdateChannel::Stable), None);
        assert_eq!(offer("0.2.0", "invalid", UpdateChannel::Stable), None);
    }

    #[test]
    fn pinned_versions_are_plain_semver_release_manifests() {
        assert_eq!(
            version_manifest(&release_version(" 0.3.0-beta.1 ").unwrap()),
            format!("{RELEASES}/download/v0.3.0-beta.1/latest.json")
        );
        for invalid in ["v0.2.0", "0.2", "0.2.0+build", "../0.2.0", "latest", ""] {
            assert!(release_version(invalid).is_err(), "{invalid}");
        }
        assert_eq!(
            build_channel(&release_version("0.2.1-nightly.202611220300").unwrap()),
            UpdateChannel::Nightly
        );
    }

    #[test]
    fn prereleases_order_before_their_stable_release() {
        assert!(newer("0.2.0", "0.2.0-beta.3"));
        assert!(newer("0.2.0-nightly.202611220300", "0.2.0-beta.3"));
        assert!(newer(
            "0.2.0-nightly.202611230300",
            "0.2.0-nightly.202611220300"
        ));
        assert!(!newer("0.1.9", "0.2.0-nightly.202611220300"));
        assert!(!newer("not-semver", "0.1.0"));
    }
}
