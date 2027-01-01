use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use miette::{IntoDiagnostic, Result};
use sha2::{Digest, Sha256};

use super::ui;
use crate::cli::UpgradeChannel;

const RELEASES: &str = "https://github.com/salplabs/salp/releases";
/// Installer-managed installations remember the last explicitly chosen channel.
const CHANNEL_FILE: &str = "CHANNEL";

pub fn run(check_only: bool, requested: Option<UpgradeChannel>, downgrade: bool) -> Result<()> {
    let version = env!("CARGO_PKG_VERSION");
    let current = semver::Version::parse(version).into_diagnostic()?;
    let executable = std::env::current_exe().into_diagnostic()?;
    let root = installer_root(&executable);
    if root.is_none() && !check_only {
        println!("{}", ui::warning("Upgrade unavailable"));
        println!("  {} {version}", ui::label("Version"));
        println!(
            "  {} installed by Cargo or a package manager",
            ui::label("Source ")
        );
        println!(
            "  {} use the owning installer to update",
            ui::label("Next   ")
        );
        return Ok(());
    }
    // Remember an explicit switch even when no release is installed yet.
    if let (Some(root), Some(channel), false) = (&root, requested, check_only) {
        fs::write(
            root.join(CHANNEL_FILE),
            format!("{}\n", channel_name(channel)),
        )
        .into_diagnostic()?;
    }
    let channel = requested
        .or_else(|| root.as_deref().and_then(remembered_channel))
        .unwrap_or_else(|| build_channel(&current));
    let label = channel_name(channel);
    let (latest, skipped) = latest_release(channel, download)?;
    if let Some(error) = skipped {
        eprintln!(
            "{} a newer release may exist, because not every channel could be checked: {error}",
            ui::warning("warning:")
        );
    }
    let tag = format!("v{latest}");
    let plan = plan(&current, &latest, channel);
    if plan == Plan::UpToDate {
        println!("{}", ui::success("Up to date"));
        println!("  {} {version}", ui::label("Version"));
        println!("  {} {label}", ui::label("Channel"));
        return Ok(());
    }
    let installing_downgrade = plan == Plan::Downgrade && downgrade;
    if check_only || (plan == Plan::Downgrade && !downgrade) {
        let title = if plan == Plan::Downgrade {
            "Downgrade available"
        } else {
            "Upgrade available"
        };
        println!("{}", ui::warning(title));
        println!("  {} {version} → {tag}", ui::label("Version"));
        println!("  {} {label}", ui::label("Channel"));
        if plan == Plan::Downgrade {
            println!(
                "  {} this build is newer than the {label} channel; projects saved with it may use features {tag} does not support",
                ui::label("Note   ")
            );
        }
        let next = match (root.is_some(), plan) {
            (false, _) => "use the owning installer to update".to_owned(),
            (true, Plan::Downgrade) => format!("run salp upgrade --{label} --downgrade"),
            // `--check` does not remember the channel, so repeat an explicit one.
            (true, _) if requested.is_some() => format!("run salp upgrade --{label}"),
            (true, _) => "run salp upgrade".to_owned(),
        };
        println!("  {} {next}", ui::label("Next   "));
        return Ok(());
    }
    let platform = platform_asset()?;
    let asset = format!("salp-{platform}.tar.gz");
    let base = format!("{RELEASES}/download/{tag}");
    let fetch = |name: &str| {
        let url = format!("{base}/{name}");
        download(&url).map_err(|error| error.report(&url))
    };
    let archive = fetch(&asset)?;
    let checksums = String::from_utf8(fetch("SHA256SUMS")?).into_diagnostic()?;
    verify_checksum(&archive, &asset, &checksums)?;
    replace_binary(&executable, &archive, &asset, &latest.to_string())?;
    println!(
        "{}",
        ui::success(if installing_downgrade {
            "Downgrade complete"
        } else {
            "Upgrade complete"
        })
    );
    println!("  {} {version} → {tag}", ui::label("Version"));
    println!("  {} {label}", ui::label("Channel"));
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Plan {
    UpToDate,
    Upgrade,
    /// Leaves a build from a less stable channel for an older release.
    Downgrade,
}

/// Channel a build was published on, from its prerelease identifier. Upgrades
/// follow it until another one is chosen.
fn build_channel(version: &semver::Version) -> UpgradeChannel {
    match version.pre.as_str().split('.').next() {
        Some("") | None => UpgradeChannel::Stable,
        Some("nightly") => UpgradeChannel::Nightly,
        Some(_) => UpgradeChannel::Beta,
    }
}

/// Downgrades are offered only to leave a less stable channel, such as a
/// broken nightly, and are installed only with `--downgrade`.
fn plan(current: &semver::Version, latest: &semver::Version, channel: UpgradeChannel) -> Plan {
    if latest > current {
        Plan::Upgrade
    } else if latest < current && build_channel(current) > channel {
        Plan::Downgrade
    } else {
        Plan::UpToDate
    }
}

fn channel_name(channel: UpgradeChannel) -> &'static str {
    match channel {
        UpgradeChannel::Stable => "stable",
        UpgradeChannel::Beta => "beta",
        UpgradeChannel::Nightly => "nightly",
    }
}

fn remembered_channel(root: &Path) -> Option<UpgradeChannel> {
    let name = fs::read_to_string(root.join(CHANNEL_FILE)).ok()?;
    [
        UpgradeChannel::Stable,
        UpgradeChannel::Beta,
        UpgradeChannel::Nightly,
    ]
    .into_iter()
    .find(|channel| channel_name(*channel) == name.trim())
}

/// The same `latest.json` manifests as the desktop updater, most stable first.
fn channel_manifests(channel: UpgradeChannel) -> Vec<(UpgradeChannel, String)> {
    [
        (
            UpgradeChannel::Stable,
            format!("{RELEASES}/latest/download/latest.json"),
        ),
        (
            UpgradeChannel::Beta,
            format!("{RELEASES}/download/channel-beta/latest.json"),
        ),
        (
            UpgradeChannel::Nightly,
            format!("{RELEASES}/download/channel-nightly/latest.json"),
        ),
    ]
    .into_iter()
    .filter(|(candidate, _)| *candidate <= channel)
    .collect()
}

/// Newest release across the channel and every more stable one. A prerelease
/// channel without builds yet must not hide stable releases.
///
/// "Not published" is reported only when every lookup said so: any other
/// failure may be hiding a release. Such a failure is returned next to the
/// version when another manifest answered.
fn latest_release(
    channel: UpgradeChannel,
    fetch: impl Fn(&str) -> Result<Vec<u8>, DownloadError>,
) -> Result<(semver::Version, Option<miette::Report>)> {
    let mut latest = None;
    let mut failure = None;
    for (source, url) in channel_manifests(channel) {
        let version = match fetch(&url) {
            Ok(bytes) => manifest_version(&bytes, source),
            Err(error) if error.is_unpublished(&url) => continue,
            Err(error) => Err(error.report(&url)),
        };
        match version {
            Ok(version) => latest = latest.max(Some(version)),
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    match (latest, failure) {
        (Some(version), failure) => Ok((version, failure)),
        (None, Some(error)) => Err(error),
        (None, None) => Err(not_published(channel)),
    }
}

fn not_published(channel: UpgradeChannel) -> miette::Report {
    let (channels, help) = match channel {
        UpgradeChannel::Stable => (
            "stable channel",
            "try again later, or run `salp upgrade --check --beta` or `salp upgrade --check --nightly` to look for a prerelease",
        ),
        UpgradeChannel::Beta => (
            "beta or stable channel",
            "try again later, or run `salp upgrade --check --nightly` to look for a nightly build",
        ),
        UpgradeChannel::Nightly => ("nightly, beta or stable channel", "try again later"),
    };
    miette::miette!(
        help = help,
        "no published release was found on the {channels}"
    )
}

fn manifest_version(bytes: &[u8], source: UpgradeChannel) -> Result<semver::Version> {
    let manifest =
        salp_json::JsonDocument::parse_strict(std::str::from_utf8(bytes).into_diagnostic()?, None)
            .into_diagnostic()?;
    let version = manifest
        .root()
        .and_then(|manifest| manifest.get("version"))
        .and_then(salp_json::JsonNode::as_str)
        .ok_or_else(|| miette::miette!("release manifest did not contain a version"))?;
    release_version(version, source)
}

fn release_version(version: &str, source: UpgradeChannel) -> Result<semver::Version> {
    let parsed = semver::Version::parse(version).into_diagnostic()?;
    if source == UpgradeChannel::Stable && !parsed.pre.is_empty() {
        return Err(miette::miette!(
            "stable upgrade rejected prerelease {version}"
        ));
    }
    if !parsed.build.is_empty() {
        return Err(miette::miette!("release {version} has build metadata"));
    }
    Ok(parsed)
}

fn installer_root(executable: &Path) -> Option<PathBuf> {
    executable
        .parent()
        .and_then(Path::parent)
        .filter(|root| root.join("INSTALLER_MANAGED").is_file())
        .map(Path::to_path_buf)
}

fn platform_asset() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok("darwin-aarch64"),
        ("macos", "x86_64") => Err(miette::miette!(
            help = "the web app at https://edit.salp.app works on any computer",
            "Salp no longer has builds for Macs with an Intel processor"
        )),
        ("linux", "x86_64") => Ok("linux-x86_64"),
        ("windows", "x86_64") => Ok("windows-x86_64"),
        (os, arch) => Err(miette::miette!("no stable Salp archive for {os}-{arch}")),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum DownloadError {
    /// HTTP 404, with the URL that answered after redirects.
    NotFound {
        effective_url: String,
    },
    /// DNS, proxy, connection or timeout failure, possibly mid-transfer.
    Unreachable(String),
    Other(String),
}

impl DownloadError {
    /// Whether a manifest lookup failed because its release does not exist.
    /// GitHub redirects `releases/latest/...` to the tagged release when there
    /// is one, so a 404 after that redirect means only the file is missing.
    /// Comparing the path tolerates redirects from a renamed repository.
    fn is_unpublished(&self, manifest_url: &str) -> bool {
        let path = manifest_url.strip_prefix(RELEASES).unwrap_or(manifest_url);
        matches!(self, Self::NotFound { effective_url } if effective_url.ends_with(path))
    }

    fn report(self, url: &str) -> miette::Report {
        match self {
            Self::NotFound { .. } => miette::miette!(
                help = "the release may still be uploading; try again later",
                "the release exists, but this file is missing from it: {url}"
            ),
            Self::Unreachable(detail) => miette::miette!(
                help = "check your internet connection, proxy and firewall, then try again",
                "the connection to GitHub failed: {detail}"
            ),
            Self::Other(detail) => miette::miette!("could not download {url}: {detail}"),
        }
    }
}

fn download(url: &str) -> Result<Vec<u8>, DownloadError> {
    let output = Command::new("curl")
        .args([
            "--fail",
            "--location",
            "--silent",
            "--show-error",
            "--connect-timeout",
            "15",
            "--max-time",
            "120",
            "-A",
            "salp-upgrade",
            // Follows the body on stdout; `download_result` splits it off.
            "--write-out",
            " %{http_code} %{url_effective}",
            url,
        ])
        .output()
        .map_err(|error| DownloadError::Other(format!("could not run curl: {error}")))?;
    download_result(output.status.code(), output.stdout, &output.stderr)
}

/// Interprets a finished curl process. HTTP errors are recognized by status
/// because curl exits with 22 or 56 for them depending on the HTTP version.
fn download_result(
    exit_code: Option<i32>,
    mut stdout: Vec<u8>,
    stderr: &[u8],
) -> Result<Vec<u8>, DownloadError> {
    let mut fields = stdout.rsplitn(3, |byte| *byte == b' ');
    let effective_url = String::from_utf8_lossy(fields.next().unwrap_or_default()).into_owned();
    let status = fields.next();
    let not_found = status == Some(b"404");
    let no_response = status == Some(b"000");
    let body_length = fields.next().map(<[u8]>::len);
    if exit_code == Some(0) {
        let length = body_length
            .ok_or_else(|| DownloadError::Other("curl did not report a status".to_owned()))?;
        stdout.truncate(length);
        return Ok(stdout);
    }
    if not_found {
        return Err(DownloadError::NotFound { effective_url });
    }
    let stderr = String::from_utf8_lossy(stderr);
    let detail = match (stderr.trim(), exit_code) {
        ("", Some(code)) => format!("curl exited with code {code}"),
        ("", None) => "curl was interrupted".to_owned(),
        (detail, _) => detail.to_owned(),
    };
    Err(match exit_code {
        // Proxy lookup, host lookup, connection, timeout, TLS handshake.
        Some(5 | 6 | 7 | 28 | 35) => DownloadError::Unreachable(detail),
        // Empty reply, or a reset or refused proxy tunnel before any response.
        Some(52 | 56) if no_response => DownloadError::Unreachable(detail),
        _ => DownloadError::Other(detail),
    })
}

fn verify_checksum(bytes: &[u8], asset: &str, sums: &str) -> Result<()> {
    let expected = sums
        .lines()
        .find_map(|line| {
            let mut fields = line.split_whitespace();
            let checksum = fields.next()?;
            (fields.next()? == asset && fields.next().is_none()).then_some(checksum)
        })
        .ok_or_else(|| miette::miette!("SHA256SUMS does not contain {asset}"))?;
    let actual: String = Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual != expected {
        return Err(miette::miette!("checksum verification failed for {asset}"));
    }
    Ok(())
}

fn replace_binary(executable: &Path, archive: &[u8], asset: &str, version: &str) -> Result<()> {
    if version.is_empty()
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
    {
        return Err(miette::miette!("invalid release version"));
    }
    let unpacked = tempfile::Builder::new()
        .prefix("salp-upgrade-")
        .tempdir()
        .into_diagnostic()?;
    let temp = unpacked.path();
    let archive_path = temp.join(asset);
    fs::write(&archive_path, archive).into_diagnostic()?;
    let status = Command::new("tar")
        .args(["-xzf"])
        .arg(&archive_path)
        .arg("-C")
        .arg(temp)
        .status()
        .into_diagnostic()?;
    if !status.success() {
        return Err(miette::miette!("could not unpack downloaded Salp archive"));
    }
    let replacement = temp.join(if cfg!(windows) { "salp.exe" } else { "salp" });
    if !replacement.is_file() {
        return Err(miette::miette!("archive did not contain Salp executable"));
    }
    let bundle_name = format!("salp-bedrock-{version}.bin");
    let bundle = temp.join(&bundle_name);
    // The staged executable validates the bundle below: only it knows the
    // bundle format it reads, which may be newer than this build's.
    let bundle_bytes = fs::read(&bundle).into_diagnostic()?;
    let resource_dir = executable
        .parent()
        .ok_or_else(|| miette::miette!("executable has no parent"))?;
    // Stage on the destination filesystem so activation is an atomic rename.
    // Keep the .exe suffix on Windows: the staged binary must be executable.
    let staging = tempfile::Builder::new()
        .prefix(".salp-upgrade-")
        .tempdir_in(resource_dir)
        .into_diagnostic()?;
    let destination_bundle = resource_dir.join(&bundle_name);
    let staged_bundle = staging.path().join(&bundle_name);
    fs::copy(&bundle, &staged_bundle).into_diagnostic()?;
    let staged = staging
        .path()
        .join(if cfg!(windows) { "salp.exe" } else { "salp" });
    fs::copy(&replacement, &staged).into_diagnostic()?;
    // Require all attribution before changing the installation.
    let attribution = [
        "bedrock-LICENSE",
        "bedrock-LICENSE.bridge-core",
        "bedrock-LICENSE-DOCS",
        "bedrock-README.md",
        "LICENSE",
    ]
    .map(|name| fs::read(temp.join(name)).map(|bytes| (name, bytes)))
    .into_iter()
    .collect::<std::io::Result<Vec<_>>>()
    .into_diagnostic()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).into_diagnostic()?;
    }
    let replacement_version =
        retry_while_busy(|| Command::new(&staged).arg("--version").output()).into_diagnostic()?;
    if !replacement_version.status.success()
        || String::from_utf8_lossy(&replacement_version.stdout).trim() != format!("salp {version}")
    {
        return Err(miette::miette!(
            "downloaded executable does not match release {version}"
        ));
    }
    let validated = Command::new(&staged)
        .arg("check-data")
        .env("SALP_BEDROCK_DATA", &staged_bundle)
        .status()
        .into_diagnostic()?;
    if !validated.success() {
        return Err(miette::miette!(
            "downloaded executable and Bedrock resource failed validation"
        ));
    }
    if destination_bundle.exists() {
        if fs::read(&destination_bundle).into_diagnostic()? != bundle_bytes {
            return Err(miette::miette!(
                "installed resource conflicts with downloaded release {version}"
            ));
        }
        fs::remove_file(&staged_bundle).into_diagnostic()?;
    } else {
        fs::rename(&staged_bundle, &destination_bundle).into_diagnostic()?;
    }
    for (name, bytes) in attribution {
        fs::write(resource_dir.join(name), bytes).into_diagnostic()?;
    }
    activate_binary(&staged, executable)
}

/// Start an executable that was just written. Linux refuses while a process
/// that another thread is starting still holds the file open for writing.
fn retry_while_busy<T>(mut start: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    for _ in 0..50 {
        match start() {
            Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            result => return result,
        }
    }
    start()
}

fn activate_binary(staged: &Path, executable: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::rename(staged, executable).into_diagnostic()?;
    #[cfg(windows)]
    {
        // Windows does not allow a running executable to be replaced. Moving
        // the old binary aside preserves it if the final replacement fails.
        let backup = executable.with_extension("previous");
        let _ = fs::remove_file(&backup);
        fs::rename(executable, &backup).into_diagnostic()?;
        if let Err(error) = fs::rename(staged, executable) {
            fs::rename(&backup, executable).into_diagnostic()?;
            return Err(miette::Report::msg(error.to_string()));
        }
        let _ = fs::remove_file(backup);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::OnceLock;

    // Native fixture executables exercise process launch and Windows .exe
    // staging without relying on shell scripts or a previously built CLI.
    fn candidate(check_data_succeeds: bool) -> std::path::PathBuf {
        static FIXTURES: OnceLock<tempfile::TempDir> = OnceLock::new();
        let root = FIXTURES.get_or_init(|| {
            let root = tempfile::tempdir().unwrap();
            for succeeds in [true, false] {
                let source = root.path().join(format!("fixture_{succeeds}.rs"));
                fs::write(
                    &source,
                    format!(
                        r#"
                    fn main() {{
                        match std::env::args().nth(1).as_deref() {{
                            Some("--version") => println!("salp 0.2.0"),
                            Some("check-data") => std::process::exit({status}),
                            Some("hold") => {{
                                use std::io::Write;
                                println!("ready");
                                std::io::stdout().flush().unwrap();
                                std::thread::sleep(std::time::Duration::from_secs(60));
                            }}
                            _ => std::process::exit(1),
                        }}
                    }}
                "#,
                        status = if succeeds { 0 } else { 1 }
                    ),
                )
                .unwrap();
                assert!(Command::new("rustc")
                    .arg(&source)
                    .arg("-o")
                    .arg(root.path().join(format!(
                        "fixture_{succeeds}{}",
                        std::env::consts::EXE_SUFFIX
                    )))
                    .status()
                    .unwrap()
                    .success());
            }
            root
        });
        root.path().join(format!(
            "fixture_{check_data_succeeds}{}",
            std::env::consts::EXE_SUFFIX
        ))
    }

    /// Opaque bundle bytes: only the staged executable reads them.
    fn bundle(version: &str) -> Vec<u8> {
        format!("bundle {version}").into_bytes()
    }

    fn archive(incoming: &Path) -> Vec<u8> {
        let path = incoming.parent().unwrap().join("release.tar.gz");
        assert!(Command::new("tar")
            .arg("-czf")
            .arg(&path)
            .arg("-C")
            .arg(incoming)
            .arg(".")
            .status()
            .unwrap()
            .success());
        fs::read(path).unwrap()
    }

    #[test]
    fn downgrades_are_planned_only_when_leaving_a_less_stable_channel() {
        let version = |text| semver::Version::parse(text).unwrap();
        let nightly = version("0.2.1-nightly.202611220300");
        let stable = version("0.2.0");
        assert_eq!(
            plan(&stable, &version("0.2.1"), UpgradeChannel::Stable),
            Plan::Upgrade
        );
        assert_eq!(
            plan(&nightly, &stable, UpgradeChannel::Stable),
            Plan::Downgrade
        );
        assert_eq!(
            plan(&nightly, &version("0.2.1-beta.1"), UpgradeChannel::Beta),
            Plan::Downgrade
        );
        assert_eq!(
            plan(&nightly, &stable, UpgradeChannel::Nightly),
            Plan::UpToDate
        );
        assert_eq!(
            plan(&version("0.2.1"), &stable, UpgradeChannel::Stable),
            Plan::UpToDate
        );
        assert_eq!(
            plan(&nightly, &nightly, UpgradeChannel::Stable),
            Plan::UpToDate
        );
    }

    #[test]
    fn channel_manifests_never_accept_invalid_versions() {
        assert_eq!(
            release_version("0.2.0", UpgradeChannel::Stable).unwrap(),
            semver::Version::new(0, 2, 0)
        );
        assert!(release_version("0.3.0-beta.1", UpgradeChannel::Stable).is_err());
        assert!(release_version("0.3.0-beta.1", UpgradeChannel::Beta).is_ok());
        assert!(release_version("0.3.0-nightly.202611220300", UpgradeChannel::Nightly).is_ok());
        for version in ["../../bad", "v0.3.0", "0.3.0+build"] {
            assert!(
                release_version(version, UpgradeChannel::Nightly).is_err(),
                "{version}"
            );
        }
        let manifest = br#"{"version":"0.2.0-beta.1","platforms":{}}"#;
        assert!(manifest_version(manifest, UpgradeChannel::Stable).is_err());
        assert!(manifest_version(manifest, UpgradeChannel::Beta).is_ok());
    }

    #[test]
    fn channels_include_more_stable_manifests_and_are_remembered() {
        let sources = |channel| {
            channel_manifests(channel)
                .into_iter()
                .map(|(source, _)| source)
                .collect::<Vec<_>>()
        };
        assert_eq!(sources(UpgradeChannel::Stable), [UpgradeChannel::Stable]);
        assert_eq!(
            sources(UpgradeChannel::Nightly),
            [
                UpgradeChannel::Stable,
                UpgradeChannel::Beta,
                UpgradeChannel::Nightly
            ]
        );
        let root = tempfile::tempdir().unwrap();
        assert_eq!(remembered_channel(root.path()), None);
        fs::write(root.path().join(CHANNEL_FILE), "beta\n").unwrap();
        assert_eq!(remembered_channel(root.path()), Some(UpgradeChannel::Beta));
        fs::write(root.path().join(CHANNEL_FILE), "unknown").unwrap();
        assert_eq!(remembered_channel(root.path()), None);
    }

    const CHANNELS: [UpgradeChannel; 3] = [
        UpgradeChannel::Stable,
        UpgradeChannel::Beta,
        UpgradeChannel::Nightly,
    ];

    fn not_found(effective_url: &str) -> DownloadError {
        DownloadError::NotFound {
            effective_url: effective_url.to_owned(),
        }
    }

    #[test]
    fn missing_releases_are_reported_per_channel() {
        for (channel, expected) in CHANNELS.into_iter().zip([
            "no published release was found on the stable channel",
            "no published release was found on the beta or stable channel",
            "no published release was found on the nightly, beta or stable channel",
        ]) {
            let error = latest_release(channel, |url| Err(not_found(url))).unwrap_err();
            assert_eq!(error.to_string(), expected);
            assert!(error.help().is_some());
            // A renamed repository redirects but keeps the release path.
            let error = latest_release(channel, |url| {
                Err(not_found(
                    &url.replace("github.com/", "github.com/renamed-"),
                ))
            })
            .unwrap_err();
            assert_eq!(error.to_string(), expected);
        }
    }

    #[test]
    fn a_published_release_without_its_manifest_is_not_a_missing_release() {
        let redirected = format!("{RELEASES}/download/v0.2.0/latest.json");
        for channel in CHANNELS {
            let error = latest_release(channel, |url| {
                Err(not_found(if url.contains("/latest/download/") {
                    &redirected
                } else {
                    url
                }))
            })
            .unwrap_err()
            .to_string();
            assert!(error.contains("this file is missing"), "{error}");
        }
    }

    #[test]
    fn other_lookup_failures_win_over_missing_releases() {
        for channel in CHANNELS {
            // Only the selected channel's own manifest is unreachable.
            let own = channel_manifests(channel).pop().unwrap().1;
            let error = latest_release(channel, |url| {
                Err(if url == own {
                    DownloadError::Unreachable("no route".to_owned())
                } else {
                    not_found(url)
                })
            })
            .unwrap_err();
            assert_eq!(
                error.to_string(),
                "the connection to GitHub failed: no route"
            );
        }
        // Any manifest that answers still wins; only a failure that may hide
        // a newer release is returned with it.
        for unreachable in [false, true] {
            let (version, skipped) = latest_release(UpgradeChannel::Nightly, |url| {
                if url.contains("/latest/download/") {
                    Ok(br#"{"version":"0.2.0"}"#.to_vec())
                } else if unreachable {
                    Err(DownloadError::Unreachable("no route".to_owned()))
                } else {
                    Err(not_found(url))
                }
            })
            .unwrap();
            assert_eq!(version, semver::Version::new(0, 2, 0));
            assert_eq!(skipped.is_some(), unreachable);
        }
    }

    #[test]
    fn curl_failures_are_classified_by_status_and_exit_code() {
        let result = |code, stdout: &str, stderr: &str| {
            download_result(code, stdout.as_bytes().to_vec(), stderr.as_bytes()).unwrap_err()
        };
        for code in [22, 56] {
            assert_eq!(
                result(Some(code), " 404 https://a.test/x", "curl: (56) error: 404"),
                not_found("https://a.test/x")
            );
        }
        for code in [5, 6, 7, 28, 35, 52, 56] {
            assert_eq!(
                result(Some(code), " 000 https://a.test/x", "curl: detail\n"),
                DownloadError::Unreachable("curl: detail".to_owned())
            );
        }
        for (code, stderr, detail) in [
            (Some(22), "curl: (22) error: 503\n", "curl: (22) error: 503"),
            (Some(56), "curl: (56) error: 503", "curl: (56) error: 503"),
            (Some(60), "", "curl exited with code 60"),
            (None, "", "curl was interrupted"),
        ] {
            assert_eq!(
                result(code, " 503 https://a.test/x", stderr),
                DownloadError::Other(detail.to_owned())
            );
        }
    }

    #[test]
    fn missing_release_files_are_not_missing_releases() {
        let url = format!("{RELEASES}/download/v0.2.0/SHA256SUMS");
        let error = not_found(&url).report(&url).to_string();
        assert!(error.contains("this file is missing"), "{error}");
        assert!(error.contains("SHA256SUMS"), "{error}");
        assert!(!error.contains("published"), "{error}");
    }

    #[test]
    fn downloads_return_the_exact_body() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("body");
        let url = format!(
            "file:///{}",
            path.display()
                .to_string()
                .replace('\\', "/")
                .trim_start_matches('/')
        );
        for body in [&b""[..], b"a b\r\n\0\xff 404 \n"] {
            fs::write(&path, body).unwrap();
            assert_eq!(download(&url).unwrap(), body);
        }
        fs::remove_file(&path).unwrap();
        assert!(matches!(download(&url), Err(DownloadError::Other(_))));
    }

    #[test]
    fn checksums_require_the_exact_asset_and_contents() {
        let bytes = b"archive";
        let hash = Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        assert!(verify_checksum(bytes, "salp.tar.gz", &format!("{hash}  salp.tar.gz\n")).is_ok());
        assert!(
            verify_checksum(b"corrupt", "salp.tar.gz", &format!("{hash}  salp.tar.gz\n")).is_err()
        );
        assert!(verify_checksum(
            bytes,
            "salp.tar.gz",
            &format!("{hash}  other-salp.tar.gz\n")
        )
        .is_err());
        assert!(verify_checksum(bytes, "salp.tar.gz", "").is_err());
    }

    #[test]
    fn upgrades_validate_before_replacing_and_preserve_the_old_resource() {
        // A corrupt or incompatible bundle fails the staged executable's
        // `check-data`, which `check-data-fails` stands in for.
        for case in [
            "success",
            "missing-data",
            "wrong-executable-version",
            "check-data-fails",
            "missing-license",
            "resource-conflict",
            "metadata-write-fails",
        ] {
            let root = tempfile::tempdir().unwrap();
            let incoming = root.path().join("incoming");
            let installed = root.path().join("installed");
            fs::create_dir_all(&incoming).unwrap();
            fs::create_dir_all(&installed).unwrap();
            let name = if cfg!(windows) { "salp.exe" } else { "salp" };
            fs::copy(candidate(case != "check-data-fails"), incoming.join(name)).unwrap();
            let version = if case == "wrong-executable-version" {
                "0.3.0"
            } else {
                "0.2.0"
            };
            let bundle_name = format!("salp-bedrock-{version}.bin");
            if case != "missing-data" {
                fs::write(incoming.join(&bundle_name), bundle(version)).unwrap();
            }
            for name in [
                "bedrock-LICENSE",
                "bedrock-LICENSE.bridge-core",
                "bedrock-LICENSE-DOCS",
                "bedrock-README.md",
                "LICENSE",
            ] {
                if case != "missing-license" || name != "LICENSE" {
                    fs::write(incoming.join(name), "attribution").unwrap();
                }
            }
            let executable = installed.join(name);
            fs::write(&executable, b"old executable").unwrap();
            let old_resource = installed.join("salp-bedrock-0.1.0.bin");
            fs::write(&old_resource, b"old resource").unwrap();
            if case == "resource-conflict" {
                fs::write(installed.join(&bundle_name), b"conflicting resource").unwrap();
            }
            if case == "metadata-write-fails" {
                fs::create_dir(installed.join("LICENSE")).unwrap();
            }
            let result =
                replace_binary(&executable, &archive(&incoming), "release.tar.gz", version);
            if case == "success" {
                result.unwrap();
                assert_eq!(
                    fs::read(&executable).unwrap(),
                    fs::read(candidate(true)).unwrap()
                );
                assert_eq!(
                    fs::read(installed.join(&bundle_name)).unwrap(),
                    bundle(version)
                );
                assert_eq!(
                    fs::read_to_string(installed.join("LICENSE")).unwrap(),
                    "attribution"
                );
            } else {
                assert!(result.is_err(), "{case}");
                assert_eq!(fs::read(&executable).unwrap(), b"old executable", "{case}");
            }
            assert_eq!(fs::read(&old_resource).unwrap(), b"old resource", "{case}");
            assert!(
                !fs::read_dir(&installed).unwrap().any(|entry| entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".salp-upgrade-")),
                "{case}"
            );
        }
    }

    #[test]
    fn failed_activation_restores_the_installed_executable() {
        let root = tempfile::tempdir().unwrap();
        let executable = root
            .path()
            .join(if cfg!(windows) { "salp.exe" } else { "salp" });
        fs::write(&executable, b"old executable").unwrap();
        // Simulate staged output disappearing just before the final rename.
        // On Windows this exercises rollback after moving the old binary aside.
        assert!(activate_binary(&root.path().join("missing"), &executable).is_err());
        assert_eq!(fs::read(&executable).unwrap(), b"old executable");
        assert!(!executable.with_extension("previous").exists());
    }

    #[test]
    fn busy_executables_are_started_again() {
        let mut busy = 2;
        let started = retry_while_busy(|| {
            if busy == 0 {
                return Ok("started");
            }
            busy -= 1;
            Err(std::io::ErrorKind::ExecutableFileBusy.into())
        });
        assert_eq!(started.unwrap(), "started");
        let missing = retry_while_busy(|| Command::new("/salp-does-not-exist").status());
        assert_eq!(missing.unwrap_err().kind(), std::io::ErrorKind::NotFound);
    }

    #[test]
    fn replacing_a_running_executable_keeps_the_new_installation_usable() {
        use std::io::{BufRead, BufReader};
        let root = tempfile::tempdir().unwrap();
        let incoming = root.path().join("incoming");
        let installed = root.path().join("installed");
        fs::create_dir_all(&incoming).unwrap();
        fs::create_dir_all(&installed).unwrap();
        let name = if cfg!(windows) { "salp.exe" } else { "salp" };
        let executable = installed.join(name);
        fs::copy(candidate(true), &executable).unwrap();
        fs::copy(candidate(true), incoming.join(name)).unwrap();
        fs::write(incoming.join("salp-bedrock-0.2.0.bin"), bundle("0.2.0")).unwrap();
        for name in [
            "bedrock-LICENSE",
            "bedrock-LICENSE.bridge-core",
            "bedrock-LICENSE-DOCS",
            "bedrock-README.md",
            "LICENSE",
        ] {
            fs::write(incoming.join(name), "attribution").unwrap();
        }
        let mut child = retry_while_busy(|| {
            Command::new(&executable)
                .arg("hold")
                .stdout(std::process::Stdio::piped())
                .spawn()
        })
        .unwrap();
        let mut ready = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert_eq!(ready.trim(), "ready");
        let result = replace_binary(&executable, &archive(&incoming), "release.tar.gz", "0.2.0");
        child.kill().unwrap();
        child.wait().unwrap();
        result.unwrap();
        assert!(Command::new(&executable)
            .arg("--version")
            .status()
            .unwrap()
            .success());
    }
}
