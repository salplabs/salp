//! Host runtimes that execute the server inside an instance directory.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use salp_protocol::{BdsRuntimeKind, BdsSettings};

use crate::{Instance, Result};

#[cfg(target_os = "macos")]
mod macos;
// Its tests run a shell script as the server, which works on macOS as well.
#[cfg(any(
    target_os = "windows",
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "macos", test)
))]
#[cfg_attr(target_os = "macos", allow(dead_code))]
mod native;

pub(crate) type Sink = Arc<dyn Fn(String) + Send + Sync>;

/// A launched server. Implementations must tolerate calls after exit.
pub(crate) trait ServerProcess: Send {
    /// Write one console command to the server.
    fn send_command(&mut self, command: &str) -> Result<()>;
    /// Restart the server process, keeping any host resources (e.g. the VM).
    fn restart(&mut self) -> Result<()>;
    /// Ask the server to save and exit; force it after `timeout`.
    fn stop(&mut self, timeout: Duration) -> Result<()>;
    /// `Some(description)` once the server is gone.
    fn exited(&mut self) -> Option<String>;
    /// Whether the host OS blocks this process from reaching the server
    /// (macOS Local Network privacy for the VM's subnet).
    fn local_network_blocked(&self) -> bool {
        false
    }
    /// Where connections the server opens come from, while it runs.
    fn origin(&self) -> Option<Origin> {
        None
    }
}

/// Tells the server's own TCP connections from others.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Origin {
    /// Everything from the virtual machine at this address.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Guest(IpAddr),
    /// The sockets of this process.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Process(u32),
}

impl Origin {
    /// May read the system's socket table, so don't hold locks.
    pub(crate) fn opened(self, peer: SocketAddr) -> bool {
        match self {
            Self::Guest(address) => peer.ip().to_canonical() == address,
            Self::Process(pid) => {
                peer.ip().to_canonical().is_loopback() && process_opened(pid, peer.port())
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn process_opened(pid: u32, port: u16) -> bool {
    let sockets: std::collections::HashSet<_> = std::fs::read_dir(format!("/proc/{pid}/fd"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| std::fs::read_link(entry.path()).ok())
        .filter_map(|target| {
            let inode = target.to_str()?.strip_prefix("socket:[")?;
            Some(inode.strip_suffix(']')?.to_owned())
        })
        .collect();
    ["tcp", "tcp6"].iter().any(|table| {
        std::fs::read_to_string(format!("/proc/net/{table}"))
            .is_ok_and(|table| proc_socket(&table, port).any(|inode| sockets.contains(inode)))
    })
}

/// The inodes of sockets with the local `port` in a `/proc/net/tcp` table.
#[cfg(any(target_os = "linux", test))]
fn proc_socket(table: &str, port: u16) -> impl Iterator<Item = &str> {
    table.lines().skip(1).filter_map(move |line| {
        let columns: Vec<_> = line.split_whitespace().collect();
        let (_, local) = columns.get(1)?.rsplit_once(':')?;
        (u16::from_str_radix(local, 16) == Ok(port))
            .then(|| columns.get(9).copied())
            .flatten()
    })
}

#[cfg(target_os = "windows")]
fn process_opened(pid: u32, port: u16) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new("netstat")
        // `-p TCP` would leave out IPv6.
        .arg("-ano")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .is_ok_and(|output| netstat_owner(&String::from_utf8_lossy(&output.stdout), port, pid))
}

/// Whether `pid` owns the connection from the local `port` in `netstat -ano`,
/// whose headings and states are translated but whose columns are not.
#[cfg(any(target_os = "windows", test))]
fn netstat_owner(table: &str, port: u16, pid: u32) -> bool {
    let (port, pid) = (format!(":{port}"), pid.to_string());
    table.lines().any(|line| {
        let mut columns = line.split_whitespace();
        columns.next() == Some("TCP")
            && columns.next().is_some_and(|local| local.ends_with(&port))
            && columns.last() == Some(&pid)
    })
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn process_opened(_: u32, _: u16) -> bool {
    false
}

/// Only the virtual machine on macOS needs more than `instance` and `output`.
#[cfg_attr(not(target_os = "macos"), expect(dead_code))]
pub(crate) struct Launch<'a> {
    pub data_root: &'a Path,
    pub instance: &'a Instance,
    pub settings: &'a BdsSettings,
    /// Server console output, one line per call.
    pub output: Sink,
    /// Human-readable setup progress.
    pub progress: Sink,
}

/// How this host runs the server and any setup hint worth showing.
pub fn host_runtime() -> (BdsRuntimeKind, Option<String>) {
    if cfg!(target_os = "macos") {
        (
            BdsRuntimeKind::VirtualMachine,
            Some("Runs in a lightweight Linux virtual machine; devices on this network join through this Mac.".into()),
        )
    } else if cfg!(target_os = "windows") {
        (
            BdsRuntimeKind::Native,
            Some("To join from Minecraft on this PC, allow loopback once: CheckNetIsolation LoopbackExempt -a -n=\"Microsoft.MinecraftUWP_8wekyb3d8bbwe\"".into()),
        )
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        (BdsRuntimeKind::Native, None)
    } else {
        (
            BdsRuntimeKind::Unsupported,
            Some("Bedrock Dedicated Server is published for x86-64 Linux and Windows only.".into()),
        )
    }
}

pub(crate) fn launch(launch: Launch<'_>) -> Result<Box<dyn ServerProcess>> {
    #[cfg(target_os = "macos")]
    return macos::launch(launch);
    #[cfg(any(
        target_os = "windows",
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    return native::launch(launch);
    #[allow(unreachable_code)]
    {
        let _ = launch;
        Err(crate::BdsError::Unsupported(
            host_runtime().1.unwrap_or_default(),
        ))
    }
}

/// The address other devices use to reach this machine. Connecting a UDP
/// socket sends no packets; it only asks the OS which interface routes out.
pub(crate) fn primary_lan_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let address = socket.local_addr().ok()?.ip();
    (!address.is_loopback() && !address.is_unspecified()).then_some(address)
}

/// `host:port` endpoints for joining the server from this network.
pub(crate) fn lan_addresses(port: u16) -> Vec<String> {
    primary_lan_address()
        .map(|address| vec![format!("{address}:{port}")])
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_tables_name_the_process_of_a_connection() {
        let table = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:4AC8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1
   1: 0100007F:C350 0100007F:4AC8 01 00000000:00000000 00:00000000 00000000  1000        0 222 1
";
        assert_eq!(proc_socket(table, 50000).collect::<Vec<_>>(), ["222"]);
        let table = "\r
Aktive Verbindungen\r
\r
  Proto  Lokale Adresse         Remoteadresse          Status           PID\r
  TCP    127.0.0.1:19144        0.0.0.0:0              ABHÖREN          10\r
  TCP    127.0.0.1:50000        127.0.0.1:19144        HERGESTELLT      4242\r
";
        assert!(netstat_owner(table, 50000, 4242));
        assert!(!netstat_owner(table, 50000, 10));
        assert!(!netstat_owner(table, 19144, 4242));
    }

    #[test]
    fn a_guest_opens_what_comes_from_its_address() {
        let guest = Origin::Guest([192, 168, 64, 2].into());
        assert!(guest.opened(([192, 168, 64, 2], 1).into()));
        assert!(!guest.opened(([127, 0, 0, 1], 1).into()));
    }
}
