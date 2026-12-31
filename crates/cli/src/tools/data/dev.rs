//! `salp data dev`: rebuild the data on every save, and hand it to a running
//! Salp. The language server and the desktop app read the file; the web app
//! asks the server below.

use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use camino::Utf8PathBuf;
use miette::{IntoDiagnostic, Result};
use salp_service::http_server::{accepted, listen, read_request, respond, Method};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use crate::tools::{ui, watch::ProjectWatcher};

/// Tried first, so an open page finds the data again after a restart.
const PREFERRED_PORT: u16 = 19152;
/// How long `revision?after=` waits for a change before answering anyway.
const LONG_POLL: Duration = Duration::from_secs(20);
const WEB_APP: &str = "https://edit.salp.app";

pub async fn run(folder: &Path) -> Result<()> {
    let bundle = folder
        .join("target")
        .join(format!("{}.bin", salp_bedrock_data::TARGET));
    // Before the first build, so no save is missed.
    let watcher = ProjectWatcher::of_folder(folder)?;
    let served = Arc::new(Served::new());
    let mut server = None;
    eprintln!(
        "{} {} (Ctrl+C to stop)",
        ui::heading("Watching"),
        folder.display()
    );
    loop {
        let started = Instant::now();
        match super::compile(folder, &bundle).await? {
            Ok(()) => {
                let changed = served.publish(std::fs::read(&bundle).into_diagnostic()?);
                let seconds = started.elapsed().as_secs_f32();
                eprintln!(
                    "{}",
                    ui::success(match changed {
                        true => format!("Built in {seconds:.1} s"),
                        false => "Nothing changed in the data".into(),
                    })
                );
            }
            Err(problems) => {
                eprintln!("{problems}");
                let kept = match server {
                    Some(_) => ": the last working data stays in use",
                    None => "",
                };
                eprintln!("{}", ui::error(format!("Not built{kept}")));
            }
        }
        if server.is_none() && served.ready() {
            let listener = listen(Ipv4Addr::LOCALHOST, PREFERRED_PORT)
                .await
                .into_diagnostic()?;
            let port = listener.local_addr().into_diagnostic()?.port();
            server = Some(tokio::spawn(serve(listener, Arc::clone(&served))));
            print_usage(&bundle, port);
        }
        watcher.next_paths(&[Utf8PathBuf::from("target")]).await?;
    }
}

fn print_usage(bundle: &Path, port: u16) {
    let bundle = bundle.display().to_string();
    eprintln!();
    eprintln!(
        "{}      {}",
        ui::heading("Web app"),
        ui::path(format!("{WEB_APP}/?data=http://127.0.0.1:{port}"))
    );
    eprintln!(
        "{}      {}",
        ui::heading("VS Code"),
        ui::path(format!(
            "\"salp.dataPath\": {}",
            serde_json::Value::from(bundle.as_str())
        ))
    );
    eprintln!(
        "{}  {}",
        ui::heading("Desktop app"),
        ui::path(format!("SALP_BEDROCK_DATA={bundle}"))
    );
    eprintln!();
}

/// The last working data, and a revision that rises with each change of it.
struct Served {
    bundle: Mutex<Option<Arc<[u8]>>>,
    revision: watch::Sender<u64>,
}

impl Served {
    fn new() -> Self {
        // Starts at the time, so a page notices that another run serves it.
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(1, |since| since.as_secs());
        Self {
            bundle: Mutex::default(),
            revision: watch::channel(now).0,
        }
    }

    fn bundle(&self) -> std::sync::MutexGuard<'_, Option<Arc<[u8]>>> {
        self.bundle.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn ready(&self) -> bool {
        self.bundle().is_some()
    }

    /// Returns whether `bytes` differ from what was served.
    fn publish(&self, bytes: Vec<u8>) -> bool {
        let mut bundle = self.bundle();
        if bundle.as_deref() == Some(bytes.as_slice()) {
            return false;
        }
        *bundle = Some(bytes.into());
        drop(bundle);
        self.revision.send_modify(|revision| *revision += 1);
        true
    }
}

async fn serve(listener: TcpListener, served: Arc<Served>) {
    loop {
        if let Some((stream, _)) = accepted(listener.accept().await).await {
            let served = Arc::clone(&served);
            tokio::spawn(async move {
                let _ = handle(stream, &served).await;
            });
        }
    }
}

/// The web app, and one that runs on this computer at any port.
fn may_read(origin: &str) -> bool {
    let host = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"));
    origin == WEB_APP
        || ["localhost", "127.0.0.1", "[::1]"].iter().any(|local| {
            host.and_then(|host| host.strip_prefix(local))
                .is_some_and(|port| {
                    port.is_empty()
                        || port
                            .strip_prefix(':')
                            .is_some_and(|port| port.parse::<u16>().is_ok())
                })
        })
}

async fn handle(mut stream: TcpStream, served: &Served) -> std::io::Result<()> {
    let Some(request) = read_request(&mut stream).await else {
        return Ok(());
    };
    // Only browsers send an origin; other programs on this computer may read
    // the folder anyway.
    let origin = request.origin.as_deref().unwrap_or(WEB_APP);
    if !may_read(origin) {
        let body = b"Only Salp's web app may read this data";
        let vary = [("Vary", "Origin")];
        return respond(&mut stream, "403 Forbidden", "text/plain", body, &vary).await;
    }
    // Browsers ask first before a page of the internet reaches this computer.
    let shared = [
        ("Access-Control-Allow-Origin", origin),
        ("Access-Control-Allow-Private-Network", "true"),
        ("Vary", "Origin"),
    ];
    if request.method == Method::Options {
        return respond(&mut stream, "204 No Content", "text/plain", b"", &shared).await;
    }
    let (path, query) = request
        .path
        .split_once('?')
        .unwrap_or((request.path.as_str(), ""));
    match path {
        "/data.bin" => {
            let bytes = served.bundle().clone().unwrap_or_default();
            let media = "application/octet-stream";
            respond(&mut stream, "200 OK", media, &bytes, &shared).await
        }
        "/revision" => {
            let after = query
                .strip_prefix("after=")
                .and_then(|after| after.parse::<u64>().ok());
            let mut revision = served.revision.subscribe();
            if let Some(after) = after {
                let news = revision.wait_for(|revision| *revision != after);
                let _ = tokio::time::timeout(LONG_POLL, news).await;
            }
            let revision = served.revision.borrow().to_string();
            let media = "application/json";
            respond(&mut stream, "200 OK", media, revision.as_bytes(), &shared).await
        }
        _ => respond(&mut stream, "404 Not Found", "text/plain", b"", &shared).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_salp_and_this_computer_may_read_the_data() {
        for origin in [
            WEB_APP,
            "http://localhost:3000",
            "https://localhost",
            "http://127.0.0.1:5173",
            "http://[::1]:3000",
        ] {
            assert!(may_read(origin), "{origin}");
        }
        for origin in [
            "null",
            "https://example.com",
            "http://edit.salp.app",
            "https://edit.salp.app.example.com",
            "http://localhost.example.com",
            "http://localhost:3000.example.com",
            "http://127.0.0.10",
        ] {
            assert!(!may_read(origin), "{origin}");
        }
    }
}
