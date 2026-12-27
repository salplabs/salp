//! One-time creation of the shared Linux guest. The guest is independent of
//! server versions and projects: it only runs whatever instance the host shares.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::qcow2;
use super::vm::{create_efi_variables, GuestMachine, MachineSpec, MachineState};
use crate::paths::guest_root;
use crate::{BdsError, Result};

/// Bump when install.sh or runner.sh change so existing guests re-provision.
const GUEST_REVISION: &str = "3";
const IMAGE_BASE: &str = "https://cloud-images.ubuntu.com/releases/jammy/release";
const DISK_SIZE: u64 = 16 * 1024 * 1024 * 1024;
const INSTALL_SCRIPT: &str = include_str!("guest/install.sh");
const RUNNER_SCRIPT: &str = include_str!("guest/runner.sh");

pub(super) struct Guest {
    pub disk: PathBuf,
    pub efi_variables: PathBuf,
    pub console_log: PathBuf,
}

impl Guest {
    fn at(root: &Path) -> Self {
        let dir = guest_root(root);
        Self {
            disk: dir.join("disk.img"),
            efi_variables: dir.join("efi-variables.fd"),
            console_log: dir.join("console.log"),
        }
    }
}

fn architecture() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "amd64"
    }
}

/// The provisioned guest, creating it first when needed.
pub(super) fn ensure_guest(
    root: &Path,
    memory_gib: u32,
    cpus: u32,
    progress: &dyn Fn(String),
) -> Result<Guest> {
    let dir = guest_root(root);
    let guest = Guest::at(root);
    let revision = dir.join("revision");
    if std::fs::read_to_string(&revision).is_ok_and(|text| text.trim() == GUEST_REVISION)
        && guest.disk.is_file()
        && guest.efi_variables.is_file()
    {
        return Ok(guest);
    }
    std::fs::create_dir_all(&dir).map_err(BdsError::io("Could not create the guest folder"))?;
    progress("Preparing the Linux guest for Bedrock Dedicated Server (one-time setup)…".into());

    let image_name = format!("ubuntu-22.04-server-cloudimg-{}.img", architecture());
    let image = dir.join(&image_name);
    let sums = crate::http::get_bytes(
        &format!("{IMAGE_BASE}/SHA256SUMS"),
        "Ubuntu checksums",
        1 << 20,
    )?;
    let expected = expected_checksum(&String::from_utf8_lossy(&sums), &image_name)?;
    if !image.is_file() || sha256_file(&image)? != expected {
        crate::http::download(
            &format!("{IMAGE_BASE}/{image_name}"),
            &image,
            "Ubuntu guest image",
            progress,
        )?;
        if sha256_file(&image)? != expected {
            let _ = std::fs::remove_file(&image);
            return Err(BdsError::Download {
                what: "the Ubuntu guest image".into(),
                message: "checksum mismatch".into(),
            });
        }
    }

    progress("Converting the guest disk…".into());
    let _ = std::fs::remove_file(&revision);
    qcow2::convert_to_raw(&image, &guest.disk, DISK_SIZE)?;
    create_efi_variables(&guest.efi_variables)?;

    let share = dir.join("provision-share");
    let _ = std::fs::remove_dir_all(&share);
    std::fs::create_dir_all(&share)
        .map_err(BdsError::io("Could not create the provisioning share"))?;
    std::fs::write(share.join("runner.sh"), RUNNER_SCRIPT)
        .map_err(BdsError::io("Could not stage the runner"))?;
    let seed = make_seed(&dir)?;

    progress("Installing the guest. This takes a few minutes the first time…".into());
    let machine = GuestMachine::start(&MachineSpec {
        disk: guest.disk.clone(),
        efi_variables: guest.efi_variables.clone(),
        seed: Some(seed),
        share: share.clone(),
        console_log: guest.console_log.clone(),
        memory_gib,
        cpus,
    })?;
    let log = share.join("install.log");
    let deadline = Instant::now() + Duration::from_secs(30 * 60);
    let mut printed = 0usize;
    loop {
        printed = forward_new_lines(&log, printed, progress);
        let state = machine.state();
        if matches!(state, MachineState::Stopped | MachineState::Failed) {
            break;
        }
        if Instant::now() > deadline {
            machine.force_stop();
            return Err(BdsError::Runtime(format!(
                "The guest did not finish installing within 30 minutes; see {}",
                guest.console_log.display()
            )));
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    forward_new_lines(&log, printed, progress);
    if !share.join("ready").is_file() {
        return Err(BdsError::Runtime(format!(
            "The guest stopped before it finished installing; see {} and {}",
            log.display(),
            guest.console_log.display()
        )));
    }
    let _ = std::fs::remove_dir_all(&share);
    let _ = std::fs::remove_file(&image);
    std::fs::write(&revision, GUEST_REVISION)
        .map_err(BdsError::io("Could not record the guest revision"))?;
    progress("The Linux guest is ready.".into());
    Ok(guest)
}

/// cloud-init NoCloud seed: mount the share, run install.sh, log into the share.
fn make_seed(dir: &Path) -> Result<PathBuf> {
    let seed_dir = dir.join("seed");
    let _ = std::fs::remove_dir_all(&seed_dir);
    std::fs::create_dir_all(&seed_dir)
        .map_err(BdsError::io("Could not create the cloud-init seed"))?;
    std::fs::write(
        seed_dir.join("meta-data"),
        "instance-id: salp-bds\nlocal-hostname: salp-bds\n",
    )
    .map_err(BdsError::io("Could not write the cloud-init seed"))?;
    let indented: String = INSTALL_SCRIPT
        .lines()
        .map(|line| format!("      {line}\n"))
        .collect();
    let user_data = format!(
        "#cloud-config\npackage_update: false\nwrite_files:\n  - path: /root/salp-install.sh\n    permissions: '0755'\n    content: |\n{indented}runcmd:\n  - [bash, -c, \"mkdir -p /mnt/salp-share && mount -t virtiofs {tag} /mnt/salp-share && /root/salp-install.sh > /mnt/salp-share/install.log 2>&1 || (sync; poweroff)\"]\n",
        tag = super::vm::SHARE_TAG,
    );
    std::fs::write(seed_dir.join("user-data"), user_data)
        .map_err(BdsError::io("Could not write the cloud-init seed"))?;
    let seed = dir.join("seed.iso");
    let _ = std::fs::remove_file(&seed);
    let status = Command::new("/usr/bin/hdiutil")
        .args([
            "makehybrid",
            "-quiet",
            "-iso",
            "-joliet",
            "-default-volume-name",
            "cidata",
            "-o",
        ])
        .arg(&seed)
        .arg(&seed_dir)
        .status()
        .map_err(BdsError::io("Could not run hdiutil"))?;
    if !status.success() {
        return Err(BdsError::Runtime(format!(
            "hdiutil could not create the cloud-init seed ({status})"
        )));
    }
    Ok(seed)
}

fn forward_new_lines(path: &Path, printed: usize, progress: &dyn Fn(String)) -> usize {
    let Ok(text) = std::fs::read_to_string(path) else {
        return printed;
    };
    let mut count = 0;
    for line in text.lines() {
        if count >= printed && line.starts_with(['+', 'E']) {
            // Only surface traced commands and errors; apt output is noisy.
            progress(format!("guest: {}", line.trim_start_matches('+').trim()));
        }
        count += 1;
    }
    count
}

fn expected_checksum(sums: &str, name: &str) -> Result<String> {
    sums.lines()
        .find_map(|line| {
            let (hash, file) = line.split_once(char::is_whitespace)?;
            (file.trim().trim_start_matches('*') == name).then(|| hash.to_ascii_lowercase())
        })
        .ok_or_else(|| BdsError::Download {
            what: "the Ubuntu guest image".into(),
            message: format!("SHA256SUMS does not list {name}"),
        })
}

fn sha256_file(path: &Path) -> Result<String> {
    use std::io::Read;
    let mut file =
        std::fs::File::open(path).map_err(BdsError::io("Could not read the guest image"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(BdsError::io("Could not read the guest image"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_image_checksums() {
        let sums = "abc *ubuntu-22.04-server-cloudimg-arm64.img\nDEF ubuntu-22.04-server-cloudimg-amd64.img\n";
        assert_eq!(
            expected_checksum(sums, "ubuntu-22.04-server-cloudimg-amd64.img").unwrap(),
            "def"
        );
        assert!(expected_checksum(sums, "missing.img").is_err());
    }

    /// Runs only the console loop of the runner, without the guest mounts or
    /// shutdown, for a `server` script.
    fn run_console(dir: &Path, server: &str, stdin: &str) -> std::process::Child {
        use std::os::unix::fs::PermissionsExt;

        let state = dir.join(".salp");
        std::fs::create_dir(&state).unwrap();
        std::fs::write(state.join("stdin"), stdin).unwrap();
        let path = dir.join("bedrock_server");
        std::fs::write(&path, server).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let start = RUNNER_SCRIPT.find("cd \"$share\"").unwrap();
        let (console, _) = RUNNER_SCRIPT[start..].split_once("\nsync\n").unwrap();
        Command::new("/bin/bash")
            .current_dir(dir)
            .env("share", dir)
            .env("state", &state)
            .args(["-u", "-c"])
            .arg(console.replace("/run/salp-stdin.", "./salp-stdin."))
            .spawn()
            .unwrap()
    }

    /// Logs its start and every command, and ends at `stop` like the server.
    const ECHO_SERVER: &str = "#!/bin/bash\necho started\nwhile IFS= read -r line; do echo \"$line\"; [[ $line == stop ]] && exit 0; done\n";

    fn server_log(dir: &Path) -> String {
        std::fs::read_to_string(dir.join(".salp/server.log")).unwrap_or_default()
    }

    fn wait_for_log(dir: &Path, log: &str) {
        for _ in 0..200 {
            if server_log(dir) == log {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(server_log(dir), log);
    }

    fn send(dir: &Path, line: &str) {
        super::super::append_line(&dir.join(".salp/stdin"), line).unwrap();
    }

    #[test]
    fn guest_delivers_commands_queued_before_the_server_starts() {
        let dir = tempfile::tempdir().unwrap();
        let mut runner = run_console(
            dir.path(),
            "#!/bin/bash\nIFS= read -r -t 3 command && echo \"$command\"\n",
            "serveridentity save\n",
        );
        assert!(runner.wait().unwrap().success());
        assert_eq!(server_log(dir.path()), "serveridentity save\n");
    }

    #[test]
    fn guest_restarts_for_every_request() {
        let dir = tempfile::tempdir().unwrap();
        let mut runner = run_console(dir.path(), ECHO_SERVER, "");
        wait_for_log(dir.path(), "started\n");
        send(dir.path(), super::super::RESTART);
        wait_for_log(dir.path(), "started\nstop\nstarted\n");
        // Commands sent during a restart reach the next server.
        send(dir.path(), super::super::RESTART);
        send(dir.path(), "list");
        let restarted = "started\nstop\nstarted\nstop\nstarted\nlist\n";
        wait_for_log(dir.path(), restarted);
        assert!(runner.try_wait().unwrap().is_none());
        send(dir.path(), "stop");
        assert!(runner.wait().unwrap().success());
        assert_eq!(server_log(dir.path()), format!("{restarted}stop\n"));
    }

    #[test]
    fn guest_stops_when_a_stop_follows_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut runner = run_console(dir.path(), ECHO_SERVER, "salp-restart\nstop\n");
        assert!(runner.wait().unwrap().success());
        assert_eq!(server_log(dir.path()), "started\nstop\n");
    }

    #[test]
    fn seed_embeds_the_install_script() {
        let indented: String = INSTALL_SCRIPT
            .lines()
            .map(|line| format!("      {line}\n"))
            .collect();
        assert!(indented.contains("      touch \"$share/ready\""));
        assert!(RUNNER_SCRIPT.contains("bedrock_server"));
    }
}
