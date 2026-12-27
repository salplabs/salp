#![cfg(not(target_arch = "wasm32"))]
use salp_host::{block_on, CacheStore, HttpClient, HttpRequest};
use std::{
    io::{Read, Write},
    net::TcpListener,
    thread,
};

fn server(response: &'static str) -> (String, thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/data", listener.local_addr().unwrap());
    let thread = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = Vec::new();
        let mut buffer = [0; 1024];
        loop {
            let count = stream.read(&mut buffer).unwrap();
            if count == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..count]);
            if request.windows(4).any(|part| part == b"\r\n\r\n") {
                break;
            }
        }
        let _ = stream.write_all(response.as_bytes());
        String::from_utf8(request).unwrap()
    });
    (url, thread)
}

#[test]
fn request_policy_preserves_headers_and_bounds_streamed_and_declared_bodies() {
    let client = HttpClient::new("salp-host-test");
    let (url, worker) =
        server("HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc");
    let mut request = HttpRequest::get(url);
    request.accept = Some("application/json".into());
    request.max_bytes = 3;
    assert_eq!(block_on(client.get(request)).unwrap(), b"abc");
    let headers = worker.join().unwrap().to_lowercase();
    assert!(headers.contains("accept: application/json"));
    assert!(headers.contains("user-agent: salp-host-test"));

    for response in [
        "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\nabcd\r\n0\r\n\r\n",
    ] {
        let (url, worker) = server(response);
        let mut request = HttpRequest::get(url);
        request.max_bytes = 3;
        assert!(block_on(client.get(request)).is_err());
        worker.join().unwrap();
    }
}

#[test]
fn restricted_requests_do_not_follow_redirects() {
    let (url, worker) = server("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let mut request = HttpRequest::get(url);
    request.follow_redirects = false;
    assert!(block_on(HttpClient::default().get(request)).is_err());
    worker.join().unwrap();
}

#[test]
fn cache_bounds_replacements_and_missing_entries_use_the_shared_executor() {
    let directory = tempfile::tempdir().unwrap();
    let cache = CacheStore::new("test", 3).with_native_root(directory.path());
    assert_eq!(block_on(cache.read("a")).unwrap(), None);
    block_on(cache.write("a", b"abc")).unwrap();
    block_on(cache.write("a", b"xy")).unwrap();
    assert_eq!(block_on(cache.read("a")).unwrap().unwrap(), b"xy");
    assert!(block_on(cache.write("a", b"abcd")).is_err());
    assert_eq!(block_on(cache.read("a")).unwrap().unwrap(), b"xy");
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
}
