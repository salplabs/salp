//! Send to Device: phones open a page behind a random token and download the
//! latest Development Export from it. The page long-polls `state`, which
//! follows the app's builds, so it shows whether the export holds the latest
//! one; `POST prepare` asks the app to export a newer build.

use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use salp_protocol::{
    DeviceBuildPhase, DeviceBuildUpdate, DeviceExport, DeviceFile, DeviceLinkStatus,
    DevicePageState, DeviceQr,
};
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// Tried first, so a page left open finds the next server.
const PREFERRED_PORT: u16 = 19151;
const MAX_REQUEST_HEAD: usize = 8 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long `state?after=` waits for a change before answering anyway.
const LONG_POLL: Duration = Duration::from_secs(20);
/// How long a device may take nothing of a response before it counts as gone.
const STALLED: Duration = Duration::from_secs(30);
/// Holds the token for the files the page loads from outside its address.
const COOKIE: &str = "salp-device";

/// The page devices open and the files it loads, from the app's bundle.
/// Without them the server shows a plain page of its own.
pub trait DeviceAssets: Send + Sync + 'static {
    /// The page's HTML.
    fn page(&self) -> Option<Vec<u8>>;
    /// A file the page loads, by its absolute path such as
    /// `/assets/sidecar.js`: its media type and bytes.
    fn file(&self, path: &str) -> Option<(String, Vec<u8>)>;
}

/// How the desktop app extends the server.
#[derive(Default, Clone)]
pub struct DeviceOptions {
    pub assets: Option<Arc<dyn DeviceAssets>>,
    /// Called when a device asks for the latest build, which the app answers
    /// with [`DeviceServer::publish`] or [`DeviceServer::fail`].
    pub on_request: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// The running server: its port, its token and what it shares.
pub struct DeviceServer {
    port: u16,
    token: String,
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
}

struct Shared {
    page: Mutex<Page>,
    /// Rises with every change the page shows; long polls wait on it.
    revision: watch::Sender<u64>,
    /// Set when the server stops, so every connection closes.
    closed: watch::Sender<bool>,
    options: DeviceOptions,
}

impl Shared {
    fn new(options: DeviceOptions) -> Self {
        Self {
            page: Mutex::default(),
            revision: watch::channel(1).0,
            closed: watch::channel(false).0,
            options,
        }
    }

    fn changed(&self) {
        self.revision.send_modify(|revision| *revision += 1);
    }

    fn state(&self) -> DevicePageState {
        let page = lock(&self.page);
        DevicePageState {
            revision: *self.revision.borrow(),
            now: now_millis(),
            project: page.project.clone(),
            build: page.build.clone(),
            export: page.export.as_ref().map(|export| export.meta.clone()),
            preparing: page.preparing,
            problem: page.problem.clone(),
        }
    }

    /// A device asks for the latest build. Returns whether the app must export it.
    fn request(&self) -> bool {
        let mut page = lock(&self.page);
        let offered = page.export.as_ref().and_then(|export| export.meta.build);
        // A running build is exported once it succeeds; a failed one can't be.
        // Without builds reported, only a missing export is worth asking for.
        let wanted = match &page.build {
            Some(build) if build.phase == DeviceBuildPhase::Failed => false,
            Some(build) => offered != Some(build.sequence),
            None => page.export.is_none(),
        };
        // Without an app to export, nothing would ever answer.
        if !wanted || page.preparing || self.options.on_request.is_none() {
            return false;
        }
        page.preparing = true;
        page.problem = None;
        drop(page);
        self.changed();
        if let Some(request) = &self.options.on_request {
            request();
        }
        true
    }
}

#[derive(Default)]
struct Page {
    project: Option<salp_protocol::DeviceProject>,
    build: Option<salp_protocol::DeviceBuild>,
    export: Option<Published>,
    preparing: bool,
    problem: Option<String>,
}

struct Published {
    meta: DeviceExport,
    files: Vec<(String, Arc<[u8]>)>,
}

/// One export for [`DeviceServer::publish`].
pub struct DeviceUpload {
    /// Such as `dev 1.0.4`.
    pub label: String,
    /// Such as `1.0.4`.
    pub version: Option<String>,
    /// The build it packages, as [`salp_protocol::DeviceBuild::sequence`] counts them.
    pub build: Option<u32>,
    pub files: Vec<(String, Arc<[u8]>)>,
}

impl DeviceServer {
    /// Listen on every interface, on the preferred port when it's free.
    pub async fn start(options: DeviceOptions) -> std::io::Result<Self> {
        let listener = listen(Ipv4Addr::UNSPECIFIED, PREFERRED_PORT).await?;
        Ok(Self::serve(listener, options))
    }

    fn serve(listener: TcpListener, options: DeviceOptions) -> Self {
        let port = listener.local_addr().map_or(0, |address| address.port());
        let token = token();
        let shared = Arc::new(Shared::new(options));
        let task = tokio::spawn({
            let shared = shared.clone();
            let token = token.clone();
            async move {
                loop {
                    let Some((stream, _)) = accepted(listener.accept().await).await else {
                        continue;
                    };
                    let shared = shared.clone();
                    let token = token.clone();
                    tokio::spawn(async move {
                        let _ = handle(stream, &token, &shared).await;
                    });
                }
            }
        });
        Self {
            port,
            token,
            shared,
            task,
        }
    }

    pub fn status(&self) -> DeviceLinkStatus {
        // Without an address on the network, devices can't reach the page.
        let url = lan_address().map(|host| format!("http://{host}:{}/{}/", self.port, self.token));
        let page = lock(&self.shared.page);
        DeviceLinkStatus {
            running: true,
            qr: url.as_deref().and_then(qr),
            url,
            export: page.export.as_ref().map(|export| export.meta.clone()),
            requested: page.preparing,
        }
    }

    /// What the page shows now.
    pub fn page_state(&self) -> DevicePageState {
        self.shared.state()
    }

    /// Offer `upload` on the page in place of the previous export.
    pub fn publish(&self, upload: DeviceUpload) {
        let mut page = lock(&self.shared.page);
        let revision = page
            .export
            .as_ref()
            .map_or(1, |previous| previous.meta.revision + 1);
        page.export = Some(Published {
            meta: DeviceExport {
                label: upload.label,
                version: upload.version,
                files: upload
                    .files
                    .iter()
                    .map(|(name, bytes)| DeviceFile {
                        name: name.clone(),
                        bytes: bytes.len() as u64,
                    })
                    .collect(),
                revision,
                build: upload.build,
                at: now_millis(),
            },
            files: upload.files,
        });
        page.preparing = false;
        page.problem = None;
        drop(page);
        self.shared.changed();
    }

    /// A build started or finished.
    pub fn update_build(&self, update: DeviceBuildUpdate) {
        let mut page = lock(&self.shared.page);
        let offered = page.export.as_ref().and_then(|export| export.meta.build);
        // A request waits for nothing once the build failed, or changed
        // nothing, so the export offered already holds it.
        if update.build.phase == DeviceBuildPhase::Failed
            || (update.build.phase == DeviceBuildPhase::Succeeded
                && offered == Some(update.build.sequence))
        {
            page.preparing = false;
        }
        page.project = Some(update.project);
        page.build = Some(update.build);
        drop(page);
        self.shared.changed();
    }

    /// Packaging what a device asked for failed.
    pub fn fail(&self, message: String) {
        let mut page = lock(&self.shared.page);
        page.preparing = false;
        page.problem = Some(message);
        drop(page);
        self.shared.changed();
    }
}

impl Drop for DeviceServer {
    fn drop(&mut self) {
        self.task.abort();
        // Waiting pages get their answer now.
        self.shared.closed.send_replace(true);
    }
}

/// Listen at `port`, or at any free one when it's taken.
async fn listen(address: Ipv4Addr, port: u16) -> std::io::Result<TcpListener> {
    // A server just stopped may hold the port a moment longer, and people
    // keep the address they were given, so wait briefly before moving.
    for _ in 0..10 {
        if let Ok(listener) = TcpListener::bind((address, port)).await {
            return Ok(listener);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    TcpListener::bind((address, 0)).await
}

/// The connection of `result`. A failed one, such as one closed before it was
/// taken or while no more files can be opened, only makes the server wait a bit.
async fn accepted<T>(result: std::io::Result<T>) -> Option<T> {
    if result.is_err() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    result.ok()
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// 12 lowercase letters and digits from a random UUID: about 62 bits.
fn token() -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut value = uuid::Uuid::new_v4().as_u128();
    (0..12)
        .map(|_| {
            let digit = (value % ALPHABET.len() as u128) as usize;
            value /= ALPHABET.len() as u128;
            ALPHABET[digit] as char
        })
        .collect()
}

/// The address other devices reach this computer at: the one its default
/// route leaves from. Connecting a UDP socket sends nothing.
fn lan_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

fn qr(text: &str) -> Option<DeviceQr> {
    let code = qrcodegen::QrCode::encode_text(text, qrcodegen::QrCodeEcc::Medium).ok()?;
    let size = code.size();
    let modules = (0..size)
        .flat_map(|y| (0..size).map(move |x| (x, y)))
        .map(|(x, y)| if code.get_module(x, y) { '1' } else { '0' })
        .collect();
    Some(DeviceQr {
        size: size as u32,
        modules,
    })
}

struct Request {
    post: bool,
    path: String,
    /// The token the page's cookie holds.
    cookie: Option<String>,
}

async fn handle(mut stream: TcpStream, token: &str, shared: &Arc<Shared>) -> std::io::Result<()> {
    let Some(request) = read_request(&mut stream).await else {
        return Ok(());
    };
    // A connection taken before the server stopped gets nothing any more.
    if *shared.closed.borrow() {
        return Ok(());
    }
    let (path, query) = request
        .path
        .split_once('?')
        .unwrap_or((request.path.as_str(), ""));
    let segments = path.trim_start_matches('/').split('/').collect::<Vec<_>>();
    let authorized = segments.first().is_some_and(|first| same(first, token));
    if !authorized {
        // The page's scripts and styles live outside its address; its cookie
        // carries the token there.
        let cookie = request
            .cookie
            .as_deref()
            .is_some_and(|cookie| same(cookie, token));
        let file = match (&shared.options.assets, cookie && !request.post) {
            (Some(assets), true) if !path.contains("..") => {
                let assets = assets.clone();
                let path = path.to_owned();
                tokio::task::spawn_blocking(move || assets.file(&path))
                    .await
                    .ok()
                    .flatten()
            }
            _ => None,
        };
        return match file {
            Some((media, bytes)) => respond(&mut stream, "200 OK", &media, &bytes, &[]).await,
            None => {
                respond(
                    &mut stream,
                    "404 Not Found",
                    "text/plain",
                    b"Not found",
                    &[],
                )
                .await
            }
        };
    }
    match (request.post, segments.as_slice()) {
        (false, [_]) => {
            let location = format!("/{token}/");
            respond(
                &mut stream,
                "301 Moved Permanently",
                "text/plain",
                b"",
                &[("Location", &location)],
            )
            .await
        }
        (false, [_, ""]) => {
            let page = match &shared.options.assets {
                Some(assets) => {
                    let assets = assets.clone();
                    tokio::task::spawn_blocking(move || assets.page())
                        .await
                        .ok()
                        .flatten()
                }
                None => None,
            }
            .unwrap_or_else(|| fallback_page(lock(&shared.page).export.as_ref()).into_bytes());
            let cookie = format!("{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict");
            respond(
                &mut stream,
                "200 OK",
                "text/html; charset=utf-8",
                &page,
                &[("Set-Cookie", &cookie)],
            )
            .await
        }
        (false, [_, "state"]) => {
            let after = query
                .split('&')
                .find_map(|pair| pair.strip_prefix("after="))
                .and_then(|after| after.parse::<u64>().ok());
            if let Some(after) = after {
                let mut revision = shared.revision.subscribe();
                let mut closed = shared.closed.subscribe();
                tokio::select! {
                    _ = tokio::time::timeout(LONG_POLL, revision.wait_for(|revision| *revision > after)) => {}
                    _ = closed.wait_for(|closed| *closed) => {}
                }
            }
            json(&mut stream, &shared.state()).await
        }
        (true, [_, "prepare"]) => {
            shared.request();
            json(&mut stream, &shared.state()).await
        }
        (false, [_, "version"]) => {
            let revision = lock(&shared.page)
                .export
                .as_ref()
                .map_or(0, |export| export.meta.revision);
            let body = format!("{{\"revision\":{revision}}}");
            respond(
                &mut stream,
                "200 OK",
                "application/json",
                body.as_bytes(),
                &[],
            )
            .await
        }
        (false, [_, "files", index, wanted]) => {
            let file = index.parse::<usize>().ok().and_then(|index| {
                lock(&shared.page)
                    .export
                    .as_ref()?
                    .files
                    .get(index)
                    // A page left open may link to a file of an earlier export.
                    .filter(|(name, _)| names(wanted, name))
                    .map(|(name, bytes)| (name.clone(), bytes.clone()))
            });
            match file {
                Some((name, bytes)) => {
                    // ASCII for old browsers, and the exact UTF-8 name for the rest.
                    let disposition = format!(
                        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
                        header_safe(&name).replace(|c: char| !c.is_ascii(), "_"),
                        salp_host::percent_encode(&name)
                    );
                    respond(
                        &mut stream,
                        "200 OK",
                        "application/octet-stream",
                        &bytes,
                        &[("Content-Disposition", &disposition)],
                    )
                    .await
                }
                None => respond(&mut stream, "404 Not Found", "text/plain", b"Gone", &[]).await,
            }
        }
        _ => {
            respond(
                &mut stream,
                "404 Not Found",
                "text/plain",
                b"Not found",
                &[],
            )
            .await
        }
    }
}

async fn json(stream: &mut TcpStream, value: &DevicePageState) -> std::io::Result<()> {
    let body = serde_json::to_vec(value).unwrap_or_default();
    respond(stream, "200 OK", "application/json", &body, &[]).await
}

/// Compare a request's token without stopping at the first differing byte.
fn same(given: &str, token: &str) -> bool {
    given.len() == token.len()
        && given
            .bytes()
            .zip(token.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

async fn read_request(stream: &mut TcpStream) -> Option<Request> {
    tokio::time::timeout(REQUEST_TIMEOUT, parse_request(stream))
        .await
        .ok()
        .flatten()
}

async fn parse_request(stream: &mut TcpStream) -> Option<Request> {
    let mut head = Vec::new();
    let mut buffer = [0u8; 1024];
    let end = loop {
        if let Some(end) = head.windows(4).position(|window| window == b"\r\n\r\n") {
            break end;
        }
        let read = stream.read(&mut buffer).await.ok()?;
        if read == 0 || head.len() + read > MAX_REQUEST_HEAD {
            return None;
        }
        head.extend_from_slice(&buffer[..read]);
    };
    // A body may have come along; its lines are no headers.
    let text = String::from_utf8_lossy(&head[..end]);
    let mut lines = text.split("\r\n");
    let mut start = lines.next()?.split(' ');
    let post = match start.next()? {
        "GET" => false,
        "POST" => true,
        _ => return None,
    };
    let path = start.next()?.to_owned();
    let mut cookie = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.trim().eq_ignore_ascii_case("cookie") {
            cookie = value
                .split(';')
                .filter_map(|pair| pair.trim().split_once('='))
                .find(|(name, _)| *name == COOKIE)
                .map(|(_, value)| value.to_owned());
        }
    }
    Some(Request { post, path, cookie })
}

async fn respond(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    write_moving(stream, head.as_bytes(), STALLED).await?;
    write_moving(stream, body, STALLED).await?;
    stream.shutdown().await
}

/// Write all of `bytes`, unless nothing of them moves for as long as `stalled`.
async fn write_moving(
    stream: &mut (impl AsyncWrite + Unpin),
    mut bytes: &[u8],
    stalled: Duration,
) -> std::io::Result<()> {
    while !bytes.is_empty() {
        let written = tokio::time::timeout(stalled, stream.write(bytes)).await??;
        if written == 0 {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[written..];
    }
    Ok(())
}

fn header_safe(name: &str) -> String {
    name.chars()
        .filter(|character| !character.is_control() && *character != '"' && *character != '\\')
        .collect()
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Whether the URL path segment `segment` stands for `name`. Browsers and
/// scripts leave different characters as they are.
fn names(segment: &str, name: &str) -> bool {
    salp_host::percent_encode(segment).replace("%25", "%") == salp_host::percent_encode(name)
}

/// The page phones open when the app's bundle has none: the export's files,
/// and a notice once a newer one is out.
fn fallback_page(export: Option<&Published>) -> String {
    let (revision, body) = match export {
        Some(export) => {
            let links = export
                .files
                .iter()
                .enumerate()
                .map(|(index, (name, bytes))| {
                    format!(
                        "<a class=\"file\" href=\"files/{index}/{}\" download>{}<span>{:.1} MiB</span></a>",
                        salp_host::percent_encode(name),
                        html_escape(name),
                        bytes.len() as f64 / 1024.0 / 1024.0
                    )
                })
                .collect::<String>();
            (
                export.meta.revision,
                format!(
                    "<p class=\"label\">{}</p>{links}<p class=\"hint\">Tap a file, then open it with Minecraft.</p>",
                    html_escape(&export.meta.label)
                ),
            )
        }
        None => (
            0,
            "<p class=\"hint\">Nothing to download yet. Choose Send to Device in Salp.</p>"
                .to_owned(),
        ),
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Salp</title>
<style>
:root {{ color-scheme: light dark; font-family: system-ui, sans-serif; }}
body {{ margin: 0 auto; max-width: 28rem; padding: 1.5rem 1rem; }}
h1 {{ font-size: 1.25rem; }}
.file {{ display: flex; justify-content: space-between; gap: 1rem; padding: 0.9rem 1rem; margin: 0.5rem 0; border: 1px solid #8884; border-radius: 0.6rem; text-decoration: none; color: inherit; font-weight: 600; }}
.file span {{ font-weight: 400; opacity: 0.7; }}
.label, .hint {{ opacity: 0.75; }}
#fresh {{ padding: 0.9rem 1rem; border-radius: 0.6rem; background: #2e7d32; color: white; }}
#fresh a {{ color: inherit; font-weight: 600; }}
</style>
</head>
<body>
<h1>Development Export</h1>
<p id="fresh" hidden>A newer version is ready. <a href="./">Show it</a></p>
{body}
<script>
const seen = {revision};
async function poll() {{
  try {{
    const response = await fetch('version', {{ cache: 'no-store' }});
    const {{ revision }} = await response.json();
    if (revision !== seen) document.getElementById('fresh').hidden = false;
  }} catch {{}}
  setTimeout(poll, 3000);
}}
setTimeout(poll, 3000);
</script>
</body>
</html>
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    async fn server() -> DeviceServer {
        server_with(DeviceOptions::default()).await
    }

    async fn server_with(options: DeviceOptions) -> DeviceServer {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        DeviceServer::serve(listener, options)
    }

    fn upload(label: &str, build: Option<u32>, files: &[(&str, &[u8])]) -> DeviceUpload {
        DeviceUpload {
            label: label.into(),
            version: label.split_once(' ').map(|(_, version)| version.to_owned()),
            build,
            files: files
                .iter()
                .map(|(name, bytes)| ((*name).to_owned(), Arc::from(*bytes)))
                .collect(),
        }
    }

    fn built(sequence: u32, phase: DeviceBuildPhase) -> DeviceBuildUpdate {
        DeviceBuildUpdate {
            project: salp_protocol::DeviceProject {
                name: "Demo".into(),
                profile: "dev".into(),
                label: Some("dev".into()),
            },
            build: salp_protocol::DeviceBuild {
                sequence,
                phase,
                at: 0,
                message: None,
            },
        }
    }

    async fn get(port: u16, path: &str) -> (String, Vec<u8>) {
        request(port, &format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n")).await
    }

    async fn request(port: u16, head: &str) -> (String, Vec<u8>) {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        stream.write_all(head.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let split = response
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .unwrap();
        (
            String::from_utf8_lossy(&response[..split]).into_owned(),
            response[split + 4..].to_vec(),
        )
    }

    #[tokio::test]
    async fn the_page_and_files_need_the_token_and_follow_new_exports() {
        let server = server().await;
        let token = server.token.clone();
        server.publish(upload("dev 1.0.1", None, &[("My Pack.mcaddon", b"zip")]));
        let (head, _) = get(server.port, "/wrong/").await;
        assert!(head.starts_with("HTTP/1.1 404"));
        let (head, page) = get(server.port, &format!("/{token}/")).await;
        assert!(head.starts_with("HTTP/1.1 200"));
        let page = String::from_utf8(page).unwrap();
        assert!(page.contains("href=\"files/0/My%20Pack.mcaddon\""));
        assert!(page.contains("dev 1.0.1"));
        let (head, bytes) = get(server.port, &format!("/{token}/files/0/My%20Pack.mcaddon")).await;
        assert!(head.contains("filename=\"My Pack.mcaddon\""));
        assert_eq!(bytes, b"zip");

        // A link from before the export changed never downloads another file.
        let link = format!("/{token}/files/0/My%20Pack.mcaddon");
        server.publish(upload(
            "dev 1.0.1",
            None,
            &[("It's 100% (new).mcpack", b"other")],
        ));
        assert!(get(server.port, &link).await.0.starts_with("HTTP/1.1 404"));
        for name in ["It's%20100%25%20(new)", "It%27s%20100%25%20%28new%29"] {
            let link = format!("/{token}/files/0/{name}.mcpack");
            assert_eq!(get(server.port, &link).await.1, b"other");
        }

        server.publish(upload("dev 1.0.2", None, &[]));
        let (_, version) = get(server.port, &format!("/{token}/version")).await;
        assert_eq!(version, br#"{"revision":3}"#);
        assert_eq!(server.status().export.unwrap().revision, 3);

        // Without an app to export, asking never leaves the page waiting.
        server.update_build(built(3, DeviceBuildPhase::Succeeded));
        let prepare =
            format!("POST /{token}/prepare HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
        request(server.port, &prepare).await;
        assert!(!server.page_state().preparing);
    }

    #[tokio::test]
    async fn the_page_follows_builds_and_devices_ask_for_the_latest() {
        let requests = Arc::new(AtomicU64::new(0));
        let server = server_with(DeviceOptions {
            on_request: Some({
                let requests = requests.clone();
                Arc::new(move || {
                    requests.fetch_add(1, Ordering::Relaxed);
                })
            }),
            ..DeviceOptions::default()
        })
        .await;
        let token = server.token.clone();
        server.update_build(built(1, DeviceBuildPhase::Succeeded));
        server.publish(upload("dev 1.0.1", Some(1), &[("Demo.mcaddon", b"zip")]));
        let state = |body: Vec<u8>| serde_json::from_slice::<DevicePageState>(&body).unwrap();
        let (_, body) = get(server.port, &format!("/{token}/state")).await;
        let first = state(body);
        assert_eq!(first.export.as_ref().unwrap().build, Some(1));
        assert_eq!(
            first.project.as_ref().unwrap().label.as_deref(),
            Some("dev")
        );

        // The latest build is offered already: asking exports nothing.
        let prepare =
            format!("POST /{token}/prepare HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
        let (head, _) = request(server.port, &prepare).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(requests.load(Ordering::Relaxed), 0);

        // A long poll answers once a newer build changes the page.
        let waiting = tokio::spawn({
            let path = format!("/{token}/state?after={}", first.revision);
            let port = server.port;
            async move { get(port, &path).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());
        server.update_build(built(2, DeviceBuildPhase::Succeeded));
        let (_, body) = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .unwrap()
            .unwrap();
        let second = state(body);
        assert!(second.revision > first.revision);
        assert_eq!(second.build.unwrap().sequence, 2);

        // Now the device asks, once, until the export arrives.
        let (_, body) = request(server.port, &prepare).await;
        assert!(state(body).preparing);
        request(server.port, &prepare).await;
        assert_eq!(requests.load(Ordering::Relaxed), 1);
        assert!(server.status().requested);
        server.publish(upload("dev 1.0.2", Some(2), &[("Demo.mcaddon", b"zip2")]));
        let after = server.page_state();
        assert!(!after.preparing);
        assert_eq!(after.export.unwrap().files[0].bytes, 4);

        // Asked during a build that changed nothing: the offered export holds it.
        server.update_build(built(3, DeviceBuildPhase::Building));
        request(server.port, &prepare).await;
        assert!(server.page_state().preparing);
        server.update_build(built(2, DeviceBuildPhase::Succeeded));
        assert!(!server.page_state().preparing);

        server.update_build(built(3, DeviceBuildPhase::Succeeded));
        request(server.port, &prepare).await;
        server.fail("no space".into());
        let failed = server.page_state();
        assert!(!failed.preparing);
        assert_eq!(failed.problem.as_deref(), Some("no space"));
    }

    struct Bundle;

    impl DeviceAssets for Bundle {
        fn page(&self) -> Option<Vec<u8>> {
            Some(b"<script src=\"/assets/page.js\"></script>".to_vec())
        }

        fn file(&self, path: &str) -> Option<(String, Vec<u8>)> {
            (path == "/assets/page.js").then(|| ("text/javascript".into(), b"run()".to_vec()))
        }
    }

    #[tokio::test]
    async fn the_bundled_page_loads_its_files_with_the_cookie_it_sets() {
        let server = server_with(DeviceOptions {
            assets: Some(Arc::new(Bundle)),
            ..DeviceOptions::default()
        })
        .await;
        let token = server.token.clone();
        let (head, page) = get(server.port, &format!("/{token}/")).await;
        assert!(
            head.contains(&format!("Set-Cookie: salp-device={token};")),
            "{head}"
        );
        assert!(String::from_utf8(page).unwrap().contains("/assets/page.js"));
        let (head, _) = get(server.port, "/assets/page.js").await;
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");
        let with_cookie = |cookie: &str| {
            format!("GET /assets/page.js HTTP/1.1\r\nHost: x\r\nCookie: other=1; salp-device={cookie}\r\n\r\n")
        };
        let (head, _) = request(server.port, &with_cookie("wrongtoken12")).await;
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");
        let (head, body) = request(server.port, &with_cookie(&token)).await;
        assert!(head.contains("Content-Type: text/javascript"), "{head}");
        assert_eq!(body, b"run()");
    }

    #[tokio::test]
    async fn a_failed_connection_only_makes_the_server_wait() {
        let started = std::time::Instant::now();
        assert_eq!(accepted(Ok(7)).await, Some(7));
        assert!(started.elapsed() < Duration::from_millis(100));
        let failed = std::io::Error::other("too many open files");
        assert_eq!(accepted::<u8>(Err(failed)).await, None);
        assert!(started.elapsed() >= Duration::from_millis(100));
    }

    #[tokio::test]
    async fn lines_of_a_body_are_no_headers() {
        let server = server_with(DeviceOptions {
            assets: Some(Arc::new(Bundle)),
            ..DeviceOptions::default()
        })
        .await;
        let head = format!(
            "GET /assets/page.js HTTP/1.1\r\nHost: x\r\n\r\nCookie: salp-device={}\r\n\r\n",
            server.token
        );
        let (head, _) = request(server.port, &head).await;
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");
    }

    #[tokio::test]
    async fn silent_connections_keep_nobody_out_and_do_not_outlive_the_server() {
        let server = server().await;
        let address = (Ipv4Addr::LOCALHOST, server.port);
        let mut silent = Vec::new();
        for index in 0..40 {
            let mut stream = TcpStream::connect(address).await.unwrap();
            if index % 2 == 0 {
                stream.write_all(b"GET / HTTP/1.1\r\nHo").await.unwrap();
            }
            silent.push(stream);
        }
        let page = format!("/{}/", server.token);
        assert!(get(server.port, &page).await.0.starts_with("HTTP/1.1 200"));

        // One that waits for news is answered when the server stops.
        server.publish(upload("dev 1.0.1", None, &[("a", b"zip")]));
        let file = format!("GET /{}/files/0/a HTTP/1.1\r\n\r\n", server.token);
        let mut late = TcpStream::connect(address).await.unwrap();
        let state = format!("/{}/state?after=99", server.token);
        let port = server.port;
        let waiting = tokio::spawn(async move { get(port, &state).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(server);
        let answered = tokio::time::timeout(Duration::from_secs(5), waiting).await;
        assert!(answered.unwrap().unwrap().0.starts_with("HTTP/1.1 200"));
        assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .is_err());
        // One that only asks for a file now gets none.
        let _ = late.write_all(file.as_bytes()).await;
        let mut response = Vec::new();
        let _ = late.read_to_end(&mut response).await;
        assert!(response.is_empty());
    }

    #[tokio::test]
    async fn a_response_nobody_reads_ends() {
        let stall = Duration::from_millis(400);
        let (mut stream, mut device) = tokio::io::duplex(4);
        let error = write_moving(&mut stream, &[1; 64], stall)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);

        // A slow one is fine as long as it goes on.
        let mut read = [0; 4];
        device.read_exact(&mut read).await.unwrap();
        let reading = tokio::spawn(async move {
            for _ in 0..10 {
                tokio::time::sleep(stall / 8).await;
                device.read_exact(&mut read).await.unwrap();
            }
        });
        write_moving(&mut stream, &[2; 40], stall).await.unwrap();
        reading.await.unwrap();
    }

    #[test]
    fn tokens_are_short_and_differ() {
        let (a, b) = (token(), token());
        assert_eq!(a.len(), 12);
        assert_ne!(a, b);
    }
}
