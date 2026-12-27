//! macOS: run the Linux server in a guest that shares the instance directory.

mod provision;
mod qcow2;
mod relay;
mod vm;

use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use relay::{TcpRelay, UdpRelay};
use vm::{GuestMachine, MachineSpec, MachineState};

use super::{Launch, ServerProcess, Sink};
use crate::{BdsError, Result};

/// NetherNet LAN discovery and signaling port used by Bedrock clients.
const LAN_DISCOVERY_PORT: u16 = 7551;

pub(super) fn launch(launch: Launch<'_>) -> Result<Box<dyn ServerProcess>> {
    let progress = launch.progress.clone();
    let guest = provision::ensure_guest(
        launch.data_root,
        launch.settings.vm_memory_gib,
        launch.settings.vm_cpus,
        &|message| progress(message),
    )?;
    let state = launch.instance.state_dir();
    std::fs::create_dir_all(&state).map_err(BdsError::io("Could not create the server state"))?;
    for stale in ["guest-ip", "exit-code", "server.log", "runner.log"] {
        let _ = std::fs::remove_file(state.join(stale));
    }
    std::fs::write(state.join("stdin"), b"")
        .map_err(BdsError::io("Could not prepare the server console"))?;
    std::fs::write(state.join("server.log"), b"")
        .map_err(BdsError::io("Could not prepare the server log"))?;

    let spec = MachineSpec {
        disk: guest.disk,
        efi_variables: guest.efi_variables,
        seed: None,
        share: launch.instance.root.clone(),
        console_log: guest.console_log,
        memory_gib: launch.settings.vm_memory_gib,
        cpus: launch.settings.vm_cpus,
    };
    (launch.progress)("Booting the Linux guest…".into());
    let machine = match GuestMachine::start(&spec) {
        Ok(machine) => machine,
        // An interrupted shutdown can leave EFI variables the firmware rejects.
        Err(BdsError::Runtime(message)) if message.contains("boot loader") => {
            vm::create_efi_variables(&spec.efi_variables)?;
            GuestMachine::start(&spec)?
        }
        Err(error) => return Err(error),
    };
    let guest_address = wait_for_address(&machine, &state)?;
    let stop_watch = Arc::new(AtomicBool::new(false));
    let network_blocked = Arc::new(AtomicBool::new(local_network_blocked(guest_address)));
    // Joins by address use the game port; LAN Games discovery uses NetherNet's
    // fixed discovery port, which also must cross the VM's NAT.
    let mut relays = vec![UdpRelay::start(
        launch.settings.port,
        SocketAddr::new(guest_address, launch.settings.port),
    )?];
    let tcp_relay = TcpRelay::start(
        launch.settings.port,
        SocketAddr::new(guest_address, launch.settings.port),
    )?;
    if launch.settings.port != LAN_DISCOVERY_PORT {
        relays.push(UdpRelay::start(
            LAN_DISCOVERY_PORT,
            SocketAddr::new(guest_address, LAN_DISCOVERY_PORT),
        )?);
    }
    watch_local_network(
        guest_address,
        launch.progress.clone(),
        network_blocked.clone(),
        stop_watch.clone(),
    );
    let stop_tail = Arc::new(AtomicBool::new(false));
    let tail = tail_log(
        state.join("server.log"),
        launch.output.clone(),
        stop_tail.clone(),
    );
    Ok(Box::new(VmServer {
        guest_address,
        state,
        machine: Some(machine),
        relays,
        tcp_relay: Some(tcp_relay),
        stop_watch,
        network_blocked,
        stop_tail,
        tail: Some(tail),
    }))
}

const LOCAL_NETWORK_HINT: &str = "macOS is blocking Salp from your local network, so devices cannot join the server. Turn on Salp in System Settings → Privacy & Security → Local Network (no restart needed).";

/// macOS refuses sends from apps without Local Network access with
/// "no route to host"; the VM's subnet counts as local network.
fn local_network_blocked(guest: IpAddr) -> bool {
    let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") else {
        return false;
    };
    matches!(
        socket.send_to(&[0], SocketAddr::new(guest, 9)),
        Err(error) if error.kind() == std::io::ErrorKind::HostUnreachable
    )
}

/// Report Local Network denials while the server runs, since the relays can
/// only fail silently; repeat the hint every few minutes until access is granted.
fn watch_local_network(
    guest: IpAddr,
    progress: Sink,
    blocked: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        let mut warned_at: Option<Instant> = None;
        while !stop.load(Ordering::Relaxed) {
            let now_blocked = local_network_blocked(guest);
            blocked.store(now_blocked, Ordering::Relaxed);
            if now_blocked {
                if warned_at.is_none_or(|at| at.elapsed() > Duration::from_secs(180)) {
                    progress(format!("WARNING: {LOCAL_NETWORK_HINT}"));
                    warned_at = Some(Instant::now());
                }
            } else if warned_at.take().is_some() {
                progress("Local network access granted; devices can join now.".into());
            }
            std::thread::sleep(Duration::from_secs(3));
        }
    });
}

fn wait_for_address(machine: &GuestMachine, state: &Path) -> Result<IpAddr> {
    let deadline = Instant::now() + Duration::from_secs(180);
    while Instant::now() < deadline {
        if let Some(address) = std::fs::read_to_string(state.join("guest-ip"))
            .ok()
            .and_then(|text| text.trim().parse().ok())
        {
            return Ok(address);
        }
        if matches!(
            machine.state(),
            MachineState::Stopped | MachineState::Failed
        ) {
            return Err(BdsError::Runtime(format!(
                "The Linux guest stopped while booting; see {}",
                state.join("runner.log").display()
            )));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(BdsError::Runtime(
        "The Linux guest did not report a network address within three minutes".into(),
    ))
}

fn tail_log(path: PathBuf, output: Sink, stop: Arc<AtomicBool>) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut offset = 0u64;
        let mut pending = String::new();
        let mut buffer = Vec::new();
        loop {
            let finished = stop.load(Ordering::Relaxed);
            if let Ok(mut file) = std::fs::File::open(&path) {
                let length = file.metadata().map(|metadata| metadata.len()).unwrap_or(0);
                if length < offset {
                    offset = 0;
                }
                buffer.clear();
                if file.seek(SeekFrom::Start(offset)).is_ok()
                    && file.read_to_end(&mut buffer).is_ok()
                {
                    offset += buffer.len() as u64;
                    pending.push_str(&String::from_utf8_lossy(&buffer));
                    while let Some(end) = pending.find('\n') {
                        let line: String = pending.drain(..=end).collect();
                        output(line.trim_end_matches(['\r', '\n']).to_owned());
                    }
                }
            }
            if finished {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    })
}

/// The console line that makes the guest stop the server and start it again.
/// As one line, it can't be mixed up with an earlier or later `stop`.
const RESTART: &str = "salp-restart";

/// Append `line` to the guest's console, in one write so it arrives whole.
fn append_line(console: &Path, line: &str) -> std::io::Result<()> {
    OpenOptions::new()
        .append(true)
        .open(console)?
        .write_all(format!("{line}\n").as_bytes())
}

struct VmServer {
    guest_address: IpAddr,
    state: PathBuf,
    machine: Option<GuestMachine>,
    relays: Vec<UdpRelay>,
    tcp_relay: Option<TcpRelay>,
    stop_watch: Arc<AtomicBool>,
    network_blocked: Arc<AtomicBool>,
    stop_tail: Arc<AtomicBool>,
    tail: Option<JoinHandle<()>>,
}

impl VmServer {
    fn shut_down(&mut self, timeout: Duration) {
        if let Some(machine) = self.machine.take() {
            if !machine.wait_stopped(timeout) {
                machine.request_stop();
                if !machine.wait_stopped(Duration::from_secs(20)) {
                    machine.force_stop();
                }
            }
        }
        self.relays.clear();
        self.tcp_relay = None;
        self.stop_watch.store(true, Ordering::Relaxed);
        self.stop_tail.store(true, Ordering::Relaxed);
        if let Some(tail) = self.tail.take() {
            let _ = tail.join();
        }
    }
}

impl ServerProcess for VmServer {
    fn send_command(&mut self, command: &str) -> Result<()> {
        if self.machine.is_none() {
            return Err(BdsError::Runtime("The server is not running".into()));
        }
        append_line(&self.state.join("stdin"), command)
            .map_err(BdsError::io("Could not send the server command"))
    }

    /// Restart only the server process; the guest keeps running.
    fn restart(&mut self) -> Result<()> {
        self.send_command(RESTART)
    }

    fn stop(&mut self, timeout: Duration) -> Result<()> {
        let _ = self.send_command("stop");
        self.shut_down(timeout);
        Ok(())
    }

    fn local_network_blocked(&self) -> bool {
        self.network_blocked.load(Ordering::Relaxed)
    }

    fn origin(&self) -> Option<super::Origin> {
        self.machine
            .as_ref()
            .map(|_| super::Origin::Guest(self.guest_address))
    }

    fn exited(&mut self) -> Option<String> {
        let Some(machine) = self.machine.as_ref() else {
            return Some("stopped".into());
        };
        if matches!(
            machine.state(),
            MachineState::Running | MachineState::Transitioning
        ) {
            return None;
        }
        let code = std::fs::read_to_string(self.state.join("exit-code"))
            .map(|text| format!("server exited with status {}", text.trim()))
            .unwrap_or_else(|_| "the Linux guest stopped".into());
        self.shut_down(Duration::ZERO);
        Some(code)
    }
}

impl Drop for VmServer {
    fn drop(&mut self) {
        if self.machine.is_some() {
            let _ = self.stop(Duration::from_secs(30));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BdsSettings, Instance};
    use std::sync::Mutex;

    /// Provisions the real guest and boots it with a stand-in server script.
    /// Needs network access and a binary signed with the virtualization
    /// entitlement: `cargo test -p salp_bds --no-run`, codesign the printed
    /// test binary, then run it with `--ignored guest_runs_the_instance_server`.
    #[test]
    #[ignore = "downloads an Ubuntu image and boots a VM"]
    fn guest_runs_the_instance_server() {
        let root = crate::data_root();
        let instance = Instance::new(crate::paths::instances_root(&root).join("guest-smoke"));
        std::fs::create_dir_all(&instance.root).unwrap();
        let script = "#!/bin/sh\necho 'fake server ready'\nwhile read -r line; do echo \"got $line\"; [ \"$line\" = stop ] && exit 0; done\n";
        std::fs::write(instance.root.join("bedrock_server"), script).unwrap();
        crate::instance::make_executable(&instance.root.join("bedrock_server")).unwrap();
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let output_lines = lines.clone();
        let settings = BdsSettings {
            port: 19232,
            ..BdsSettings::default()
        };
        let mut server = launch(Launch {
            data_root: &root,
            instance: &instance,
            settings: &settings,
            output: Arc::new(move |line| output_lines.lock().unwrap().push(line)),
            progress: Arc::new(|line| eprintln!("progress: {line}")),
        })
        .expect("guest boots");
        let wait_for = |needle: &str| {
            let deadline = Instant::now() + Duration::from_secs(60);
            while Instant::now() < deadline {
                if lines
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|line| line.contains(needle))
                {
                    return;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            panic!("no `{needle}` in {:?}", lines.lock().unwrap());
        };
        wait_for("fake server ready");
        server.send_command("say hi").unwrap();
        wait_for("got say hi");
        server.stop(Duration::from_secs(60)).unwrap();
        assert!(server.exited().is_some());
    }
}
