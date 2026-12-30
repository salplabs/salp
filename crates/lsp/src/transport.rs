//! Stdio framing and host loop, kept separate from document and request state.

use std::io::{BufRead, Read as _, Write};
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use lsp_server::Message;
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
use salp_analysis::priority;
use serde_json::Value;
use thiserror::Error;

#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
use crate::Dispatcher;

#[derive(Debug, Error)]
pub enum ServerError {
    #[error(transparent)]
    Init(#[from] crate::AnalysisError),
    #[error("LSP transport I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("LSP message JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("LSP message is not a request, a notification or a response")]
    InvalidMessage {
        /// The id of a request that is broken otherwise, null if it has none.
        id: Value,
    },
    #[error("LSP message is missing a valid Content-Length header")]
    MissingContentLength,
}

impl ServerError {
    /// The JSON-RPC error that answers a message which can't be understood.
    /// `None` for errors after which the start of the next message is unknown.
    #[cfg(any(test, all(feature = "native", not(target_arch = "wasm32"))))]
    fn reply(&self) -> Option<Value> {
        // JSON-RPC asks for a null id where it is unknown.
        let (code, id) = match self {
            Self::Json(_) => (-32700, &Value::Null),
            Self::InvalidMessage { id } => (-32600, id),
            Self::Init(_) | Self::Io(_) | Self::MissingContentLength => return None,
        };
        Some(serde_json::json!({
            "jsonrpc": crate::rpc::JSONRPC,
            "id": id,
            "error": { "code": code, "message": self.to_string() },
        }))
    }
}

/// Run the server on standard input/output until an `exit` notification or EOF.
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
pub async fn run_stdio() -> Result<(), ServerError> {
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    let mut server = Dispatcher::try_new()?;
    let mut workspace = crate::native_workspace::NativeWorkspace::default();
    enum Incoming {
        Message(Result<Option<Value>, ServerError>),
        Wake,
    }
    struct WakeSender(mpsc::Sender<Incoming>);
    impl std::task::Wake for WakeSender {
        fn wake(self: std::sync::Arc<Self>) {
            let _ = self.0.send(Incoming::Wake);
        }
    }
    let (message_sender, message_receiver) = mpsc::channel();
    let waker = std::task::Waker::from(std::sync::Arc::new(WakeSender(message_sender.clone())));
    let mut wake = server.background_wake().subscribe();
    thread::spawn(move || {
        priority::enter();
        let mut input = std::io::BufReader::new(RequestInput(std::io::stdin().lock()));
        loop {
            match read_message(&mut input) {
                Ok(Some(message)) => {
                    if message_sender
                        .send(Incoming::Message(Ok(Some(message))))
                        .is_err()
                    {
                        break;
                    }
                }
                Ok(None) => {
                    let _ = message_sender.send(Incoming::Message(Ok(None)));
                    break;
                }
                Err(error) => {
                    let ended = error.reply().is_none();
                    let sent = message_sender.send(Incoming::Message(Err(error)));
                    if ended || sent.is_err() {
                        break;
                    }
                }
            }
        }
    });
    priority::enter();
    // Sleep until the earliest scheduler deadline instead of ticking: a
    // debounced result goes out when due, and idle waits cost nothing.
    // Worker completions arrive as `Incoming::Wake`. The fallback only bounds
    // a wait if some deferred work reported no deadline; it is absolute, so
    // continuous input cannot postpone it.
    let mut poll_now = false;
    let mut fallback = Instant::now() + DEFERRED_POLL_FALLBACK;
    loop {
        if wake.poll(&waker).is_ready() {
            poll_now = true;
        }
        // Idle servers sleep until input arrives. Poll only while there is
        // actual deferred work, and bound each background dispatch turn.
        let deferred = server
            .has_deferred_work()
            .then(|| until_poll(&server, poll_now, fallback));
        priority::waiting();
        let incoming = if let Some(wait) = deferred {
            message_receiver.recv_timeout(crate::timer_slice(wait))
        } else {
            message_receiver
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected)
        };
        priority::woken();
        match incoming {
            Ok(Incoming::Message(Ok(Some(message)))) => {
                // Progress such as a guest compile goes out while it runs;
                // stdout's lock is reentrant on this thread.
                let mut written = Ok(());
                workspace
                    .prepare(&mut server, &message, &mut |message| {
                        if written.is_ok() {
                            let mut stdout = std::io::stdout();
                            written = write_message(&mut stdout, &message)
                                .and_then(|()| stdout.flush().map_err(ServerError::Io));
                        }
                    })
                    .await;
                written?;
                // Deliver foreground responses before starting background work.
                let responses =
                    workspace.dispatch(&mut server, message, Dispatcher::handle_deferred_encoded);
                for response in responses {
                    write_outbound(&mut output, response)?;
                }
                output.flush()?;
                if server.exiting() {
                    break;
                }
            }
            Ok(Incoming::Message(Ok(None))) => break,
            Ok(Incoming::Message(Err(error))) => match error.reply() {
                Some(reply) => {
                    write_encoded(&mut output, &reply.to_string())?;
                    output.flush()?;
                }
                None => return Err(error),
            },
            Ok(Incoming::Wake) => poll_now = true,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        // An absolute deadline also makes progress under continuous input;
        // resetting a recv_timeout after each keystroke can starve analysis.
        // Messages may have scheduled earlier work, so ask again after each.
        if server.has_deferred_work() && until_poll(&server, poll_now, fallback).is_zero() {
            priority::long_work();
            let polled = Instant::now();
            for response in
                server.poll_encoded_diagnostics_with_budget(false, Some(DEFERRED_POLL_BUDGET))
            {
                write_outbound(&mut output, response)?;
            }
            output.flush()?;
            // A poll that spent its budget left work for the next one.
            poll_now = polled.elapsed() >= DEFERRED_POLL_BUDGET;
            fallback = Instant::now() + DEFERRED_POLL_FALLBACK;
        }
    }
    Ok(())
}

/// Standard input, read by a request thread.
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
struct RequestInput<R>(R);

#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
impl<R: std::io::Read> std::io::Read for RequestInput<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        priority::waiting();
        let read = self.0.read(buffer);
        priority::woken();
        read
    }
}

/// Background work started per poll before the loop reads input again.
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
const DEFERRED_POLL_BUDGET: Duration = Duration::from_millis(4);
/// Longest wait while deferred work exists but reports no deadline.
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
const DEFERRED_POLL_FALLBACK: Duration = Duration::from_millis(250);

/// How long until the loop should poll deferred work; zero when it is due.
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
fn until_poll(server: &Dispatcher, poll_now: bool, fallback: Instant) -> Duration {
    if poll_now {
        return Duration::ZERO;
    }
    let fallback = fallback.saturating_duration_since(Instant::now());
    server
        .until_next_wake()
        .map_or(fallback, |wait| wait.min(fallback))
}

/// Read one message, or `None` at the end of the input. After
/// [`ServerError::Json`] and [`ServerError::InvalidMessage`] the reader stands
/// at the next message, so reading can go on.
pub fn read_message(reader: &mut impl BufRead) -> Result<Option<Value>, ServerError> {
    let Some(length) = read_content_length(reader)? else {
        return Ok(None);
    };
    // Grow with what arrives: the header alone must not claim memory.
    let mut body = Vec::new();
    if reader.take(length).read_to_end(&mut body)? as u64 != length {
        return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
    }
    let mut message = serde_json::from_slice(&body)?;
    let Value::Object(fields) = &mut message else {
        return Err(ServerError::InvalidMessage { id: Value::Null });
    };
    // A null id can't be answered, so such a message counts as a notification.
    if fields.get("id").is_some_and(Value::is_null) && fields.contains_key("method") {
        fields.remove("id");
    }
    let id_is_valid = matches!(
        fields.get("id"),
        None | Some(Value::Null | Value::Number(_) | Value::String(_))
    );
    let is_message = match fields.get("method") {
        Some(method) => method.is_string(),
        None => fields.contains_key("result") || fields.contains_key("error"),
    };
    if !id_is_valid || !is_message {
        // Without a method it could be an answer, whose id is one of ours.
        let is_request = id_is_valid && fields.contains_key("method");
        let id = fields.remove("id").filter(|_| is_request);
        return Err(ServerError::InvalidMessage {
            id: id.unwrap_or_default(),
        });
    }
    fields
        .entry("jsonrpc")
        .or_insert_with(|| Value::String(crate::rpc::JSONRPC.into()));
    Ok(Some(message))
}

/// Read the headers of a message, or `None` at the end of the input.
fn read_content_length(reader: &mut impl BufRead) -> Result<Option<u64>, ServerError> {
    let mut length = None;
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(None);
        }
        let header = std::str::from_utf8(&line)
            .map_err(|_| ServerError::MissingContentLength)?
            .trim();
        if header.is_empty() {
            return length.map(Some).ok_or(ServerError::MissingContentLength);
        }
        let (name, value) = header
            .split_once(':')
            .ok_or(ServerError::MissingContentLength)?;
        if name.eq_ignore_ascii_case("Content-Length") {
            let value = value.trim().parse();
            length = Some(value.map_err(|_| ServerError::MissingContentLength)?);
        }
    }
}

pub fn write_message(writer: &mut impl Write, value: &Value) -> Result<(), ServerError> {
    // A `jsonrpc` 2.0 message without null `params` or `id` reads back as
    // itself through `Message`, so write it without the round trip.
    let is_null = |key| value.get(key).is_some_and(Value::is_null);
    if value.get("jsonrpc").and_then(Value::as_str) == Some(crate::rpc::JSONRPC)
        && !is_null("params")
        && !is_null("id")
    {
        return write_encoded(writer, &serde_json::to_string(value)?);
    }
    let message: Message = serde_json::from_value(value.clone())?;
    message.write(writer).map_err(ServerError::Io)
}

/// Write encoded bodies as they are; values take [`write_message`], which
/// normalizes messages such as one with a null `id` or `params`.
#[cfg(any(test, all(feature = "native", not(target_arch = "wasm32"))))]
fn write_outbound(writer: &mut impl Write, message: crate::Outbound) -> Result<(), ServerError> {
    match message.into_encoded() {
        Ok(json) => write_encoded(writer, &json),
        Err(value) => write_message(writer, &value),
    }
}

/// Write a JSON-RPC body that is already encoded, such as a diagnostic
/// notification from [`crate::Dispatcher::poll_encoded_diagnostics_with_budget`].
pub fn write_encoded(writer: &mut impl Write, json: &str) -> Result<(), ServerError> {
    write!(writer, "Content-Length: {}\r\n\r\n{json}", json.len()).map_err(ServerError::Io)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read_all(mut bytes: &[u8]) -> Vec<Value> {
        std::iter::from_fn(|| read_message(&mut bytes).unwrap()).collect()
    }

    fn framed(body: &str) -> String {
        format!("Content-Length: {}\r\n\r\n{body}", body.len())
    }

    #[test]
    fn a_message_that_cannot_be_understood_leaves_the_next_one_readable() {
        let next = r#"{"jsonrpc":"2.0","id":1,"method":"shutdown"}"#;
        for (body, code, id) in [
            (&b"{\"id\": 1,"[..], -32700, json!(null)),
            (b"", -32700, json!(null)),
            (b"{\"id\":1,\"method\":\"\xff\"}", -32700, json!(null)),
            (br#"[1,"shutdown"]"#, -32600, json!(null)),
            (br#"[{"id":1,"method":"shutdown"}]"#, -32600, json!(null)),
            (br#"{"id":[1],"method":"shutdown"}"#, -32600, json!(null)),
            (br#"{"id":1,"method":2}"#, -32600, json!(1)),
            (br#"{"id":1}"#, -32600, json!(null)),
        ] {
            let mut input = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
            input.extend_from_slice(body);
            input.extend_from_slice(framed(next).as_bytes());
            let body = String::from_utf8_lossy(body);
            // Every read gives a few bytes only, as from a slow pipe.
            let mut reader = std::io::BufReader::with_capacity(3, input.as_slice());
            let error = read_message(&mut reader).unwrap_err();
            let reply = error.reply().unwrap();
            assert_eq!(reply["error"]["code"], code, "{body}");
            assert_eq!(reply["id"], id, "{body}");
            let message = read_message(&mut reader).unwrap().unwrap();
            assert_eq!(message["method"], "shutdown", "{body}");
        }
    }

    #[test]
    fn every_number_and_string_is_an_id() {
        for id in [json!(3_000_000_000_u64), json!(-1), json!("a")] {
            let request = json!({"jsonrpc": "2.0", "id": id, "method": "shutdown"});
            let input = framed(&request.to_string());
            assert_eq!(read_all(input.as_bytes()), [request]);
        }
        let null = framed(r#"{"jsonrpc":"2.0","id":null,"method":"exit"}"#);
        assert_eq!(
            read_all(null.as_bytes()),
            [json!({"jsonrpc": "2.0", "method": "exit"})]
        );
    }

    #[test]
    fn a_wrong_length_ends_the_input_without_claiming_memory() {
        let huge = format!("Content-Length: {}\r\n\r\n{{}}", u64::MAX);
        let error = read_message(&mut huge.as_bytes()).unwrap_err();
        assert!(matches!(error, ServerError::Io(_)) && error.reply().is_none());
        for headers in ["Content-Type: x\r\n\r\n", "Content-Length: many\r\n\r\n"] {
            let error = read_message(&mut headers.as_bytes()).unwrap_err();
            assert!(matches!(error, ServerError::MissingContentLength));
            assert!(error.reply().is_none());
        }
    }

    #[test]
    fn written_messages_read_back_as_through_lsp_server() {
        let messages = [
            json!({"jsonrpc": "2.0", "id": 1, "result": {"data": [0, 1, 2, 3, 4]}}),
            json!({"jsonrpc": "2.0", "id": "a", "result": null}),
            json!({"jsonrpc": "2.0", "id": 2, "error": {"code": -32602, "message": "bad"}}),
            json!({"jsonrpc": "2.0", "method": "window/logMessage", "params": {"type": 3}}),
            json!({"jsonrpc": "2.0", "id": 3, "method": "workspace/semanticTokens/refresh"}),
            // These take the `Message` path, which drops the null params.
            json!({"jsonrpc": "2.0", "method": "exit", "params": null}),
            json!({"method": "initialized", "params": {}}),
        ];
        for message in messages {
            let mut direct = Vec::new();
            write_message(&mut direct, &message).unwrap();
            let mut through = Vec::new();
            serde_json::from_value::<Message>(message.clone())
                .unwrap()
                .write(&mut through)
                .unwrap();
            assert_eq!(read_all(&direct), read_all(&through), "{message}");
        }
    }

    #[test]
    fn outbound_values_are_normalized_and_encoded_bodies_written_as_they_are() {
        let value = json!({"jsonrpc": "2.0", "method": "exit", "params": null});
        let mut normalized = Vec::new();
        write_outbound(&mut normalized, crate::Outbound::value(value.clone())).unwrap();
        let mut direct = Vec::new();
        write_message(&mut direct, &value).unwrap();
        assert_eq!(normalized, direct);

        let encoded = crate::outbound::Encoding::Json
            .encode(&json!({"jsonrpc": "2.0", "id": 1, "result": null}));
        let mut written = Vec::new();
        write_outbound(&mut written, encoded).unwrap();
        assert_eq!(
            String::from_utf8(written).unwrap(),
            "Content-Length: 38\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}"
        );
    }
}
