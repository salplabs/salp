//! Forward Bedrock UDP traffic from the Mac's LAN-facing ports into the VM's
//! private NAT network: the game port for joins by address, and NetherNet's
//! LAN discovery port, whose broadcasts would otherwise never cross the NAT.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::{BdsError, Result};

const IDLE: Duration = Duration::from_secs(120);

pub(super) struct UdpRelay {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

struct Session {
    upstream: UdpSocket,
    last_seen: Arc<Mutex<Instant>>,
    /// Cleared when the reply reader exits; the next datagram reopens the session.
    alive: Arc<AtomicBool>,
}

impl Session {
    fn active(&self) -> bool {
        self.alive.load(Ordering::Relaxed) && self.last_seen.lock().unwrap().elapsed() < IDLE
    }
}

impl UdpRelay {
    pub(super) fn start(port: u16, guest: SocketAddr) -> Result<Self> {
        let listener = UdpSocket::bind(("0.0.0.0", port)).map_err(BdsError::io(format!(
            "Could not listen on UDP port {port}; is another server using it?"
        )))?;
        listener
            .set_read_timeout(Some(Duration::from_millis(250)))
            .map_err(BdsError::io("Could not configure the LAN relay"))?;
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name("salp-bds-relay".into())
            .spawn(move || run(listener, guest, stopping))
            .map_err(BdsError::io("Could not start the LAN relay"))?;
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for UdpRelay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(listener: UdpSocket, guest: SocketAddr, stop: Arc<AtomicBool>) {
    let mut sessions: HashMap<SocketAddr, Session> = HashMap::new();
    let mut buffer = vec![0u8; 65_536];
    let mut last_sweep = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        if last_sweep.elapsed() >= Duration::from_secs(1) {
            sessions.retain(|_, session| session.active());
            last_sweep = Instant::now();
        }
        let Ok((length, client)) = listener.recv_from(&mut buffer) else {
            continue;
        };
        if client == guest {
            forward_from_guest(&listener, &sessions, &buffer[..length]);
            continue;
        }
        if sessions
            .get(&client)
            .is_some_and(|session| !session.active())
        {
            sessions.remove(&client);
        }
        let session = match sessions.entry(client) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                match open_session(&listener, client, guest, stop.clone()) {
                    Ok(session) => entry.insert(session),
                    Err(_) => continue,
                }
            }
        };
        *session.last_seen.lock().unwrap() = Instant::now();
        let _ = session.upstream.send(&buffer[..length]);
    }
}

/// The guest answers some discovery traffic on the relay's own port instead
/// of the session socket; hand those datagrams to every recently active device.
fn forward_from_guest(
    listener: &UdpSocket,
    sessions: &HashMap<SocketAddr, Session>,
    datagram: &[u8],
) {
    for (client, session) in sessions {
        if session.active() {
            let _ = listener.send_to(datagram, client);
        }
    }
}

/// One upstream socket per client keeps the guest's view of peers distinct.
fn open_session(
    listener: &UdpSocket,
    client: SocketAddr,
    guest: SocketAddr,
    stop: Arc<AtomicBool>,
) -> std::io::Result<Session> {
    let upstream = UdpSocket::bind("0.0.0.0:0")?;
    upstream.connect(guest)?;
    upstream.set_read_timeout(Some(Duration::from_millis(500)))?;
    let reader = upstream.try_clone()?;
    let replies = listener.try_clone()?;
    let last_seen = Arc::new(Mutex::new(Instant::now()));
    let seen = last_seen.clone();
    let alive = Arc::new(AtomicBool::new(true));
    let running = alive.clone();
    std::thread::Builder::new()
        .name("salp-bds-relay-peer".into())
        .spawn(move || {
            let mut buffer = vec![0u8; 65_536];
            while !stop.load(Ordering::Relaxed) && seen.lock().unwrap().elapsed() < IDLE {
                // Every receive error is transient here: ICMP port-unreachable while
                // the server restarts surfaces as a refused receive, and a guest
                // that is briefly unreachable as host-down or no-route errors.
                // Sessions end only by idling out.
                if let Ok(length) = reader.recv(&mut buffer) {
                    let mut last_seen = seen.lock().unwrap();
                    if last_seen.elapsed() >= IDLE {
                        break;
                    }
                    *last_seen = Instant::now();
                    drop(last_seen);
                    let _ = replies.send_to(&buffer[..length], client);
                }
            }
            running.store(false, Ordering::Relaxed);
        })?;
    Ok(Session {
        upstream,
        last_seen,
        alive,
    })
}

/// Forwards TCP connections on the game port. NetherNet clients that join by
/// address open their connection over TCP before any UDP game traffic.
pub(super) struct TcpRelay {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl TcpRelay {
    pub(super) fn start(port: u16, guest: SocketAddr) -> Result<Self> {
        let listener = TcpListener::bind(("0.0.0.0", port)).map_err(BdsError::io(format!(
            "Could not listen on TCP port {port}; is another server using it?"
        )))?;
        listener
            .set_nonblocking(true)
            .map_err(BdsError::io("Could not configure the LAN relay"))?;
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name("salp-bds-tcp-relay".into())
            .spawn(move || accept_loop(listener, guest, stopping))
            .map_err(BdsError::io("Could not start the LAN relay"))?;
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for TcpRelay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn accept_loop(listener: TcpListener, guest: SocketAddr, stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((client, _)) => {
                let Ok(upstream) = TcpStream::connect_timeout(&guest, Duration::from_secs(5))
                else {
                    continue;
                };
                let _ = client.set_nonblocking(false);
                for stream in [&client, &upstream] {
                    let _ = stream.set_nodelay(true);
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                }
                if let (Ok(client_reader), Ok(upstream_reader)) =
                    (client.try_clone(), upstream.try_clone())
                {
                    pipe(client_reader, upstream, stop.clone());
                    pipe(upstream_reader, client, stop.clone());
                }
            }
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

/// Copy one direction. End of stream is forwarded as a half-close, so a client
/// that finishes its request still receives the response; the sockets close
/// once both directions have finished and both threads dropped their handles.
fn pipe(mut from: TcpStream, mut to: TcpStream, stop: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            match from.read(&mut buffer) {
                Ok(0) => {
                    let _ = to.shutdown(Shutdown::Write);
                    return;
                }
                Ok(length) => {
                    if to.write_all(&buffer[..length]).is_err() {
                        break;
                    }
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = from.shutdown(Shutdown::Both);
        let _ = to.shutdown(Shutdown::Both);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relays_datagrams_both_ways() {
        let guest = UdpSocket::bind("127.0.0.1:0").unwrap();
        guest
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let port = {
            let probe = UdpSocket::bind("0.0.0.0:0").unwrap();
            probe.local_addr().unwrap().port()
        };
        let _relay = UdpRelay::start(port, guest.local_addr().unwrap()).unwrap();
        let client = UdpSocket::bind("127.0.0.1:0").unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        client.send_to(b"ping", ("127.0.0.1", port)).unwrap();
        let mut buffer = [0u8; 16];
        let (length, from) = guest.recv_from(&mut buffer).unwrap();
        assert_eq!(&buffer[..length], b"ping");
        guest.send_to(b"pong", from).unwrap();
        let length = client.recv(&mut buffer).unwrap();
        assert_eq!(&buffer[..length], b"pong");
    }

    #[test]
    fn sessions_survive_the_server_restarting() {
        let guest = UdpSocket::bind("127.0.0.1:0").unwrap();
        let guest_address = guest.local_addr().unwrap();
        let port = UdpSocket::bind("0.0.0.0:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let _relay = UdpRelay::start(port, guest_address).unwrap();
        let client = UdpSocket::bind("127.0.0.1:0").unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        // The server is down: the guest port answers with ICMP port unreachable.
        drop(guest);
        client.send_to(b"early", ("127.0.0.1", port)).unwrap();
        std::thread::sleep(Duration::from_millis(700));
        let guest = UdpSocket::bind(guest_address).unwrap();
        guest
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        client.send_to(b"ping", ("127.0.0.1", port)).unwrap();
        let mut buffer = [0u8; 16];
        let (length, from) = guest.recv_from(&mut buffer).unwrap();
        assert_eq!(&buffer[..length], b"ping");
        guest.send_to(b"pong", from).unwrap();
        let length = client.recv(&mut buffer).unwrap();
        assert_eq!(&buffer[..length], b"pong");
    }

    #[test]
    fn discovery_replies_skip_expired_devices_between_listener_timeouts() {
        let bind = || UdpSocket::bind("127.0.0.1:0").unwrap();
        let listener = bind();
        let active = bind();
        let expired = bind();
        let idle = bind();
        let closed = bind();
        let session = |last_seen, alive| Session {
            upstream: bind(),
            last_seen: Arc::new(Mutex::new(last_seen)),
            alive: Arc::new(AtomicBool::new(alive)),
        };
        let now = Instant::now();
        let sessions = HashMap::from([
            (active.local_addr().unwrap(), session(now, true)),
            (expired.local_addr().unwrap(), session(now - IDLE, false)),
            (idle.local_addr().unwrap(), session(now - IDLE, true)),
            (closed.local_addr().unwrap(), session(now, false)),
        ]);
        forward_from_guest(&listener, &sessions, b"server");
        let mut buffer = [0; 16];
        active
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let n = active.recv(&mut buffer).unwrap();
        assert_eq!(&buffer[..n], b"server");
        for expired in [expired, idle, closed] {
            expired
                .set_read_timeout(Some(Duration::from_millis(100)))
                .unwrap();
            assert!(matches!(
                expired.recv(&mut buffer).unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ));
        }
    }

    #[test]
    fn datagrams_the_guest_sends_to_the_relay_port_reach_active_devices() {
        let guest = UdpSocket::bind("127.0.0.1:0").unwrap();
        guest
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let port = UdpSocket::bind("0.0.0.0:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let _relay = UdpRelay::start(port, guest.local_addr().unwrap()).unwrap();
        let device = UdpSocket::bind("127.0.0.1:0").unwrap();
        device
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        device.send_to(b"discover", ("127.0.0.1", port)).unwrap();
        let mut buffer = [0u8; 16];
        let (length, _) = guest.recv_from(&mut buffer).unwrap();
        assert_eq!(&buffer[..length], b"discover");
        // Reply to the relay's well-known port rather than the session socket.
        guest.send_to(b"server", ("127.0.0.1", port)).unwrap();
        let length = device.recv(&mut buffer).unwrap();
        assert_eq!(&buffer[..length], b"server");
    }

    #[test]
    fn relays_tcp_connections_both_ways() {
        let guest = TcpListener::bind("127.0.0.1:0").unwrap();
        let guest_address = guest.local_addr().unwrap();
        let port = TcpListener::bind("0.0.0.0:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let relay = TcpRelay::start(port, guest_address).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let (mut server, _) = guest.accept().unwrap();
        client.write_all(b"hello").unwrap();
        let mut buffer = [0u8; 5];
        server.read_exact(&mut buffer).unwrap();
        assert_eq!(&buffer, b"hello");
        server.write_all(b"world").unwrap();
        client.read_exact(&mut buffer).unwrap();
        assert_eq!(&buffer, b"world");
        drop(relay);
        // Stopping the relay closes open connections.
        assert!(matches!(client.read(&mut buffer), Ok(0) | Err(_)));
    }

    #[test]
    fn tcp_half_close_still_delivers_the_response() {
        let guest = TcpListener::bind("127.0.0.1:0").unwrap();
        let guest_address = guest.local_addr().unwrap();
        let port = TcpListener::bind("0.0.0.0:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let _relay = TcpRelay::start(port, guest_address).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let (mut server, _) = guest.accept().unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        // The client sends its request and half-closes, like a POST with a body.
        client.write_all(b"offer").unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        let mut request = Vec::new();
        server.read_to_end(&mut request).unwrap();
        assert_eq!(request, b"offer");
        server.write_all(b"answer").unwrap();
        drop(server);
        let mut response = Vec::new();
        client.read_to_end(&mut response).unwrap();
        assert_eq!(response, b"answer");
    }
}
