//! One port, several Salp processes: the one that holds it lets the others, such
//! as `salp dev` beside the app, reload through it. A file that only this user
//! can read says where it listens for them and the token they must present.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use super::{lock, Ask, MinecraftLink, Snapshot};
use crate::debugger::connection::{read_frame, write_frame};

/// The other process runs on this computer and answers at once, or is gone.
const ANSWER_LIMIT: Duration = Duration::from_secs(2);

#[derive(Serialize, Deserialize)]
struct Address {
    port: u16,
    token: String,
}

/// Where other processes find this one. Its file goes when it closes.
pub(super) struct Door {
    listener: TcpListener,
    pub(super) token: String,
    file: PathBuf,
}

impl Door {
    pub(super) async fn open(file: Option<&Path>) -> Option<Self> {
        let file = file?.to_path_buf();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.ok()?;
        let token = uuid::Uuid::new_v4().to_string();
        let address = Address {
            port: listener.local_addr().ok()?.port(),
            token: token.clone(),
        };
        std::fs::create_dir_all(file.parent()?).ok()?;
        write_private(&file, &serde_json::to_vec(&address).ok()?).ok()?;
        Some(Self {
            listener,
            token,
            file,
        })
    }
}

impl Drop for Door {
    fn drop(&mut self) {
        // Another process may have opened its own meanwhile.
        if read_address(&self.file).is_some_and(|address| address.token == self.token) {
            let _ = std::fs::remove_file(&self.file);
        }
    }
}

fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    // A new file, so an old one's permissions never apply.
    let temporary = file.with_extension(uuid::Uuid::new_v4().to_string());
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&temporary)?.write_all(bytes)?;
    std::fs::rename(&temporary, file).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
}

fn read_address(file: &Path) -> Option<Address> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// The next process that connects; never without a door.
pub(super) async fn accept(door: Option<&Door>) -> TcpStream {
    if let Some(door) = door {
        loop {
            match door.listener.accept().await {
                Ok((socket, _)) => return socket,
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }
    std::future::pending().await
}

/// Tell another process about the games here and do what it asks, until it
/// leaves or this one gives up the port.
pub(super) async fn serve(
    link: Arc<MinecraftLink>,
    socket: TcpStream,
    token: String,
    request: mpsc::Sender<(Uuid, Ask)>,
    mut recipient: watch::Receiver<Option<Uuid>>,
) {
    let (mut reader, mut writer) = socket.into_split();
    let hello = tokio::time::timeout(ANSWER_LIMIT, read_frame(&mut reader)).await;
    if !matches!(hello, Ok(Ok(hello)) if hello["token"] == token.as_str()) {
        return;
    }
    let peer = Uuid::new_v4();
    let mut snapshots = link.snapshot.subscribe();
    lock(&link.state).followers += 1;
    link.update_need();
    let asks = async {
        while let Ok(ask) = read_frame(&mut reader).await {
            let Ok(ask) = serde_json::from_value(ask) else {
                return;
            };
            if matches!(ask, Ask::Yield { .. }) {
                if request.send((peer, ask)).await.is_err() {
                    // The listener has closed. Leave the writer alive to
                    // deliver its final decision, even for a late request.
                    return std::future::pending().await;
                }
            } else {
                link.answer(ask).await;
            }
        }
    };
    let tell = async {
        loop {
            let snapshot = json!(*snapshots.borrow_and_update());
            if write_frame(&mut writer, &snapshot).await.is_err() {
                return;
            }
            tokio::select! {
                result = recipient.changed() => {
                    if result.is_ok() {
                        let granted = *recipient.borrow() == Some(peer);
                        let _ = write_frame(&mut writer, &json!({"granted": granted})).await;
                    }
                    return;
                }
                result = snapshots.changed() => if result.is_err() { return; },
            }
        }
    };
    tokio::select! {
        () = asks => {}
        () = tell => {}
    }
    lock(&link.state).followers -= 1;
    link.update_need();
}

/// This process's side of [`serve`].
pub(super) struct Connection {
    reader: OwnedReadHalf,
    writer: OwnedWriteHalf,
    first: Snapshot,
}

/// Reach the process that holds the port, if a Salp one does.
pub(super) async fn connect(file: Option<&Path>) -> Option<Connection> {
    let address = read_address(file?)?;
    tokio::time::timeout(ANSWER_LIMIT, async {
        let socket = TcpStream::connect(("127.0.0.1", address.port)).await.ok()?;
        let (mut reader, mut writer) = socket.into_split();
        write_frame(&mut writer, &json!({"token":address.token}))
            .await
            .ok()?;
        let first = serde_json::from_value(read_frame(&mut reader).await.ok()?).ok()?;
        Some(Connection {
            reader,
            writer,
            first,
        })
    })
    .await
    .ok()?
}

impl Connection {
    /// Pass `asks` on and every snapshot to `told`. A final grant names
    /// whether this connection won. An ordinary disconnect has no decision.
    pub(super) async fn follow(
        self,
        mut asks: mpsc::UnboundedReceiver<Ask>,
        told: impl Fn(Snapshot),
    ) -> Option<bool> {
        let Self {
            mut reader,
            mut writer,
            first,
        } = self;
        told(first);
        let listen = async {
            while let Ok(snapshot) = read_frame(&mut reader).await {
                if let Some(granted) = snapshot.get("granted").and_then(|value| value.as_bool()) {
                    return Some(granted);
                }
                told(serde_json::from_value(snapshot).ok()?);
            }
            None
        };
        let pass_on = async {
            while let Some(ask) = asks.recv().await {
                if write_frame(&mut writer, &json!(ask)).await.is_err() {
                    // A final decision may already be buffered on the read half.
                    return false;
                }
            }
            true
        };
        tokio::pin!(listen);
        tokio::select! {
            granted = &mut listen => granted,
            closed = pass_on => if closed {
                None
            } else {
                tokio::time::timeout(ANSWER_LIMIT, listen).await.ok().flatten()
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_late_yield_still_receives_the_other_followers_grant() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let mut peer = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (socket, _) = listener.accept().await.unwrap();
        let (request, requests) = mpsc::channel(1);
        let (released, recipient) = watch::channel(None);
        let mut serving = tokio::spawn(serve(
            MinecraftLink::new(0, None),
            socket,
            "holder".into(),
            request,
            recipient,
        ));
        write_frame(&mut peer, &json!({"token":"holder"}))
            .await
            .unwrap();
        read_frame(&mut peer).await.unwrap();
        // Simulate the loser seeing the closed request queue before its
        // writer gets to observe the decision.
        drop(requests);
        write_frame(
            &mut peer,
            &json!(Ask::Yield {
                rejoin: false,
                world: None
            }),
        )
        .await
        .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut serving)
                .await
                .is_err()
        );
        released.send_replace(Some(Uuid::new_v4()));
        serving.await.unwrap();
        assert_eq!(
            read_frame(&mut peer).await.unwrap(),
            json!({"granted":false})
        );
    }
}
