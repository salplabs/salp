//! A small HTTP server's parts: the pages Salp serves to devices on the
//! network, and the data `salp data dev` serves to a browser on this computer.

use std::net::Ipv4Addr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const MAX_REQUEST_HEAD: usize = 8 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a client may take nothing of a response before it counts as gone.
const STALLED: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
    Options,
}

pub struct Request {
    pub method: Method,
    /// With the query.
    pub path: String,
    /// The site a browser asks for, if it isn't this server's own page.
    pub origin: Option<String>,
    cookies: Option<String>,
}

impl Request {
    pub fn cookie(&self, name: &str) -> Option<&str> {
        self.cookies
            .as_deref()?
            .split(';')
            .filter_map(|pair| pair.trim().split_once('='))
            .find(|(given, _)| *given == name)
            .map(|(_, value)| value)
    }
}

/// Listen at `port`, or at any free one when it's taken.
pub async fn listen(address: Ipv4Addr, port: u16) -> std::io::Result<TcpListener> {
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
pub async fn accepted<T>(result: std::io::Result<T>) -> Option<T> {
    if result.is_err() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    result.ok()
}

/// The request of `stream`, unless it takes too long or is none.
pub async fn read_request(stream: &mut TcpStream) -> Option<Request> {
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
    let method = match start.next()? {
        "GET" => Method::Get,
        "POST" => Method::Post,
        "OPTIONS" => Method::Options,
        _ => return None,
    };
    let path = start.next()?.to_owned();
    let headers: Vec<_> = lines.filter_map(|line| line.split_once(':')).collect();
    let header = |wanted: &str| {
        headers
            .iter()
            .find(|(name, _)| name.trim().eq_ignore_ascii_case(wanted))
            .map(|(_, value)| value.trim().to_owned())
    };
    Some(Request {
        method,
        path,
        origin: header("origin"),
        cookies: header("cookie"),
    })
}

/// Answer with `body`, and close the connection.
pub async fn respond(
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
