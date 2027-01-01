//! Streaming downloads; server archives and guest images are too large to buffer.

use std::io::{Read, Write};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::{BdsError, Result};

/// minecraft.net rejects requests without a browser-like agent.
const BROWSER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) salp";

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .tls_config(salp_host::tls_config())
            .user_agent(BROWSER_AGENT)
            .timeout_connect(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .max_redirects(0)
            .build()
            .into()
    })
}

fn open(url: &str, what: &str) -> Result<ureq::http::Response<ureq::Body>> {
    let response =
        salp_host::follow_redirects(url, 10, |url| agent().get(url).call()).map_err(|message| {
            BdsError::Download {
                what: what.into(),
                message,
            }
        })?;
    if !response.status().is_success() {
        return Err(BdsError::Download {
            what: what.into(),
            message: format!("HTTP {} from {url}", response.status()),
        });
    }
    Ok(response)
}

pub(crate) fn get_bytes(url: &str, what: &str, limit: u64) -> Result<Vec<u8>> {
    let mut response = open(url, what)?;
    response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|error| BdsError::Download {
            what: what.into(),
            message: error.to_string(),
        })
}

/// Download `url` to `destination` through a temporary file, reporting
/// progress at most every two seconds.
pub(crate) fn download(
    url: &str,
    destination: &Path,
    what: &str,
    progress: &dyn Fn(String),
) -> Result<()> {
    let response = open(url, what)?;
    let total = response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    let parent = destination.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)
        .map_err(BdsError::io("Could not create the download folder"))?;
    let mut partial = tempfile::NamedTempFile::new_in(parent)
        .map_err(BdsError::io("Could not create the download file"))?;
    receive(response, total, partial.as_file_mut(), what, progress)?;
    partial
        .persist(destination)
        .map_err(|error| BdsError::io("Could not finish the download")(error.error))?;
    Ok(())
}

fn receive(
    response: ureq::http::Response<ureq::Body>,
    total: Option<u64>,
    file: &mut std::fs::File,
    what: &str,
    progress: &dyn Fn(String),
) -> Result<()> {
    let mut reader = response
        .into_body()
        .into_with_config()
        .limit(u64::MAX)
        .reader();
    let mut buffer = vec![0u8; 1 << 16];
    let mut received = 0u64;
    let mut reported = Instant::now();
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| BdsError::Download {
                what: what.into(),
                message: error.to_string(),
            })?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(BdsError::io("Could not write the download"))?;
        received += read as u64;
        if reported.elapsed() >= Duration::from_secs(2) {
            reported = Instant::now();
            let mib = received / (1024 * 1024);
            progress(match total {
                Some(total) if total > 0 => {
                    format!("{what}: {mib} MiB ({}%)", received * 100 / total)
                }
                _ => format!("{what}: {mib} MiB"),
            });
        }
    }
    if total.is_some_and(|total| total != received) {
        return Err(BdsError::Download {
            what: what.into(),
            message: "the connection closed before the download finished".into(),
        });
    }
    file.sync_all()
        .map_err(BdsError::io("Could not write the download"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_has_a_crypto_provider() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("https://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || drop(listener.accept()));
        // An error, not the panic of a client without one.
        assert!(get_bytes(&url, "test", 1).is_err());
    }

    /// Answers each request with the next of `answers` and closes the connection.
    fn serve(answers: &'static [&'static str]) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/server.zip", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for answer in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                assert!(stream.read(&mut request).unwrap() > 0);
                stream.write_all(answer.as_bytes()).unwrap();
            }
        });
        url
    }

    #[test]
    fn concurrent_downloads_of_one_version_can_both_finish() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("linux_stable_1.21.120.4.zip");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/server.zip", listener.local_addr().unwrap());
        std::thread::scope(|scope| {
            let first = scope.spawn(|| download(&url, &destination, "server", &|_| {}));
            let (mut stream, _) = listener.accept().unwrap();
            assert!(stream.read(&mut [0; 4096]).unwrap() > 0);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nw")
                .unwrap();
            // Pause the first transfer once it has written part of its response.
            let start = Instant::now();
            while !std::fs::read_dir(dir.path())
                .unwrap()
                // Windows updates the size in the folder only once the file is closed.
                .any(|entry| std::fs::metadata(entry.unwrap().path()).is_ok_and(|it| it.len() == 1))
            {
                assert!(start.elapsed() < Duration::from_secs(5));
                std::thread::yield_now();
            }
            // A downloader that serializes callers must still be able to progress.
            let (done, resume) = std::sync::mpsc::channel();
            scope.spawn(move || {
                let _ = resume.recv_timeout(Duration::from_secs(2));
                stream.write_all(b"hole").unwrap();
            });
            let other = serve(&["HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nwhole"]);
            download(&other, &destination, "server", &|_| {}).unwrap();
            let _ = done.send(());
            first.join().unwrap().unwrap();
        });
        assert_eq!(std::fs::read(&destination).unwrap(), b"whole");
    }

    #[test]
    fn a_download_that_is_cut_off_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("linux_stable_1.21.120.4");
        let url = serve(&[
            "HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nhalf",
            "HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nwhole",
        ]);
        let part_of_another_version = dir.path().join("linux_stable_1.21.120.part");
        std::fs::write(&part_of_another_version, "").unwrap();
        assert!(download(&url, &destination, "the server", &|_| {}).is_err());
        assert!(part_of_another_version.is_file());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        download(&url, &destination, "the server", &|_| {}).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"whole");
        assert!(part_of_another_version.is_file());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
