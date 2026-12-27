//! Service error adaptation over the shared native/browser HTTP implementation.
use crate::host::{BoxFuture, HttpClient};
use salp_protocol::{ErrorCode, HostError};

fn fetch(
    client: &salp_host::HttpClient,
    request: salp_host::HttpRequest,
) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
    let url = request.url.clone();
    let response = client.get(request);
    Box::pin(async move {
        response.await.map_err(|error| {
            HostError::new(
                if salp_host::http_error_status(&error) == Some(404) {
                    ErrorCode::NotFound
                } else {
                    ErrorCode::Internal
                },
                format!("could not fetch {url}: {error}"),
            )
        })
    })
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Default)]
pub struct NativeHttp(salp_host::HttpClient);

#[cfg(not(target_arch = "wasm32"))]
impl NativeHttp {
    pub fn new(user_agent: &str) -> Self {
        Self(salp_host::HttpClient::new(user_agent))
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl HttpClient for NativeHttp {
    fn get_bytes(&self, url: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        fetch(&self.0, salp_host::HttpRequest::get(url))
    }

    fn fetch(
        &self,
        request: salp_host::HttpRequest,
    ) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        fetch(&self.0, request)
    }
}

#[cfg(target_arch = "wasm32")]
pub struct BrowserFetch;

#[cfg(target_arch = "wasm32")]
impl HttpClient for BrowserFetch {
    fn requires_cors(&self) -> bool {
        true
    }
    fn get_bytes(&self, url: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        fetch(
            &salp_host::HttpClient::default(),
            salp_host::HttpRequest::get(url),
        )
    }

    fn fetch(
        &self,
        request: salp_host::HttpRequest,
    ) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
        fetch(&salp_host::HttpClient::default(), request)
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_404_answer_reports_a_missing_file() {
        for (status, code) in [
            ("404 Not Found", ErrorCode::NotFound),
            ("503 Service Unavailable", ErrorCode::Internal),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/page.md", listener.local_addr().unwrap());
            // The client may try a failed request again.
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let mut stream = stream.unwrap();
                    let _ = stream.read(&mut [0; 4096]);
                    let answer = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(answer.as_bytes());
                }
            });
            let error = NativeHttp::new("salp-test")
                .get_bytes(&url)
                .await
                .unwrap_err();
            assert_eq!(error.code, code, "{}", error.message);
        }
    }
}
