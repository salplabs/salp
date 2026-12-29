//! Script debugger requests. A debugger joins the process's [`MinecraftLink`],
//! or attaches to a game that listens itself; both speak through a [`Session`].
pub(crate) mod connection;
pub(crate) mod sources;
use crate::error::{internal, invalid};
use crate::minecraft_link::{Join, MinecraftLink};
use crate::session_registry::{Lease, RegistryError, SessionRegistry};
use connection::{Session, TIMEOUT};
use salp_protocol::{DebuggerRequest, DebuggerResponse, HostError, JsonDocument};
use serde_json::json;
use std::{
    net::{IpAddr, Ipv4Addr, UdpSocket},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::net::TcpStream;
/// Upper bound for one long-poll so a stalled host request never outlives the UI.
const MAX_POLL_WAIT: Duration = Duration::from_secs(5);

enum Connection {
    /// Follows a game of the link, which knows it by the session's ID.
    Joined,
    Attached(Arc<Session>),
    Closed,
}
pub(crate) struct DebuggerSessions {
    sessions: SessionRegistry<String, Mutex<Connection>>,
    link: Arc<MinecraftLink>,
}
impl Default for DebuggerSessions {
    fn default() -> Self {
        Self::new(MinecraftLink::process())
    }
}
struct DebuggerOperation {
    _lease: Lease<String, Mutex<Connection>>,
    session: Arc<Session>,
}
impl std::ops::Deref for DebuggerOperation {
    type Target = Session;
    fn deref(&self) -> &Self::Target {
        &self.session
    }
}
impl DebuggerSessions {
    pub(crate) fn new(link: Arc<MinecraftLink>) -> Self {
        Self {
            sessions: SessionRegistry::new(8),
            link,
        }
    }
    fn reserve(
        &self,
        id: &str,
    ) -> Result<crate::session_registry::Reservation<String, Mutex<Connection>>, HostError> {
        self.sessions
            .reserve(id.to_owned())
            .map_err(|error| match error {
                RegistryError::Capacity => {
                    invalid("Too many debugger sessions; detach an existing session")
                }
                error => error.into(),
            })
    }
    async fn handle_session(
        &self,
        request: DebuggerRequest,
    ) -> Result<DebuggerResponse, HostError> {
        match request {
            DebuggerRequest::Diagnostics {
                session_id,
                collectors,
                known_connection,
                rejoin,
                remote,
            } => {
                // A selected debugger already owns its connection. Never
                // take a different game while that session is still joining.
                let watching = collectors.is_some() && session_id.is_none();
                if watching {
                    self.link.watch(Some(remote));
                } else {
                    self.link.unwatch();
                }
                let game = match session_id {
                    Some(id) => self.get(&id).ok().map(|op| op.session.clone()),
                    None => self.link.watched_game(remote),
                };
                match game.filter(|game| game.connected() && game.configured()) {
                    Some(game) => game.diagnostics(collectors, known_connection).await,
                    None => Ok(DebuggerResponse::Diagnostics {
                        handover: if watching {
                            self.link.performance(remote, rejoin.as_deref())
                        } else {
                            None
                        },
                        connection: None,
                        schema: None,
                        frames: vec![],
                    }),
                }
            }
            DebuggerRequest::Project { .. } | DebuggerRequest::LoadSources { .. } => Err(internal(
                "project/source-map debugger requests stay on handle",
            )),
            DebuggerRequest::Attach {
                host,
                port,
                target_module_uuid,
                passcode,
            } => {
                if host.trim().is_empty() || port == 0 {
                    return Err(invalid("Debugger host and port are required"));
                }
                let id = uuid::Uuid::new_v4().to_string();
                let reservation = self.reserve(&id)?;
                let socket = tokio::time::timeout(TIMEOUT, TcpStream::connect((host.as_str(), port))).await.map_err(|_| invalid("Minecraft did not respond. Run the listen command in Minecraft, then retry."))?.map_err(|e| invalid(format!("Cannot connect to Minecraft at {host}:{port}: {e}. Run /script debugger listen {port} first.")))?;
                let session = Session::open(socket, false).await?;
                let plugins = &session.plugins;
                let target = target_module_uuid
                    .filter(|target| {
                        plugins
                            .iter()
                            .any(|plugin| plugin.module_uuid.eq_ignore_ascii_case(target))
                    })
                    .or_else(|| (plugins.len() == 1).then(|| plugins[0].module_uuid.clone()));
                let passcode = passcode.filter(|passcode| !passcode.is_empty());
                if target.is_some() && (!session.requires_passcode || passcode.is_some()) {
                    session
                        .configure(target.as_deref(), passcode.as_deref())
                        .await?;
                }
                self.link.record(&session);
                let response = attached(&session, id, session.requires_passcode);
                reservation.publish(Mutex::new(Connection::Attached(session)))?;
                Ok(response)
            }
            DebuggerRequest::Join {
                session_id,
                target_module_uuids,
                remote,
                rejoin,
            } => {
                let wait = session_id.is_some();
                let (id, _lease) = match session_id {
                    Some(id) => {
                        let lease = self
                            .sessions
                            .lease(&id)?
                            .ok_or_else(|| invalid("Debugger session was closed"))?;
                        (id, Some(lease))
                    }
                    None => {
                        let id = uuid::Uuid::new_v4().to_string();
                        self.reserve(&id)?.publish(Mutex::new(Connection::Joined))?;
                        self.link.enter(id.clone(), remote);
                        (id, None)
                    }
                };
                let joined = self.link.join(&id, target_module_uuids, wait, rejoin).await;
                if joined.is_err() && !wait {
                    // Whoever asked never learns its ID, so can't detach it.
                    let session_id = id.clone();
                    let detach = DebuggerRequest::Detach { session_id };
                    let _ = Box::pin(self.handle_session(detach)).await;
                }
                Ok(match joined? {
                    Join::Attached(session) => {
                        attached(&session, id, self.link.needs_passcode(&session))
                    }
                    Join::Waiting {
                        link,
                        loaded_packs,
                        needs_rejoin,
                    } => DebuggerResponse::Waiting {
                        session_id: id,
                        link,
                        loaded_packs,
                        needs_rejoin,
                    },
                })
            }
            DebuggerRequest::Configure {
                session_id,
                target_module_uuid,
                passcode,
                confirmed_peer_address,
            } => {
                let session = self.get(&session_id)?;
                if session
                    .needs_confirmation(passcode.as_deref(), confirmed_peer_address.as_deref())
                {
                    return Err(invalid(
                        "Confirm the connected peer address before sending a debugger passcode",
                    ));
                }
                let given = passcode.filter(|passcode| !passcode.is_empty());
                let joined = self.joined(&session_id)?;
                let passcode = match (&given, joined) {
                    (None, true) => self.link.passcode(&session),
                    _ => given.clone(),
                };
                session
                    .configure(Some(&target_module_uuid), passcode.as_deref())
                    .await?;
                if joined {
                    if let Some(passcode) = given {
                        self.link.remember_passcode(&session, &passcode);
                    }
                    self.link.changed();
                }
                Ok(DebuggerResponse::Empty)
            }
            DebuggerRequest::Detach { session_id } => {
                if let Some(close) = self.sessions.begin_close(&session_id)? {
                    if !close.is_leader() {
                        close.wait().await?;
                        return Ok(DebuggerResponse::Empty);
                    }
                    let link = self.link.clone();
                    crate::runtime::owned(async move {
                        // Also for a poisoned slot: the game must not stay followed.
                        let left = link.leave(&session_id);
                        let connection = match close
                            .value()
                            .map(|slot| {
                                slot.lock()
                                    .map(|mut value| {
                                        std::mem::replace(&mut *value, Connection::Closed)
                                    })
                                    .map_err(internal)
                            })
                            .transpose()
                        {
                            Ok(connection) => connection,
                            Err(error) => return close.finish(Err(error)).await,
                        };
                        // Wake/cancel reads before draining so Poll and pending requests can finish.
                        if let Some(session) = &left {
                            session.interrupt();
                        }
                        if let Some(Connection::Attached(session)) = &connection {
                            session.disconnect();
                        }
                        close.drained().await;
                        if let Some(session) = &left {
                            link.release(session).await;
                        }
                        let result = match connection {
                            Some(Connection::Attached(session)) => session.shutdown().await,
                            _ => Ok(()),
                        };
                        close.finish(result).await
                    })
                    .await??;
                }
                Ok(DebuggerResponse::Empty)
            }
            DebuggerRequest::Poll {
                session_id,
                wait_ms,
            } => {
                let session = self.get(&session_id)?;
                let wait = Duration::from_millis(wait_ms.unwrap_or(0).into()).min(MAX_POLL_WAIT);
                let (drained, connected) = session.poll(wait).await;
                let maps = session.maps.lock().unwrap();
                let events = drained
                    .into_iter()
                    .map(|mut event| {
                        if let Some(message) = event["event"]["message"].as_str() {
                            let links = maps.links(message);
                            if !links.is_empty() {
                                event["event"]["sourceLinks"] = links.into();
                            }
                        }
                        JsonDocument(event)
                    })
                    .collect();
                drop(maps);
                Ok(DebuggerResponse::Events { events, connected })
            }
            DebuggerRequest::RunCommand {
                session_id,
                command,
            } => {
                self.get(&session_id)?.run_command(&command).await?;
                Ok(DebuggerResponse::Empty)
            }
            DebuggerRequest::SetPauseOnExceptions {
                session_id,
                enabled,
            } => {
                self.get(&session_id)?
                    .notify(json!({"type":"stopOnException","stopOnException":enabled}))
                    .await?;
                Ok(DebuggerResponse::Empty)
            }
            DebuggerRequest::Command {
                session_id,
                command,
                args,
            } => Ok(DebuggerResponse::Result {
                value: JsonDocument(self.get(&session_id)?.command(command, args.0).await?),
            }),
        }
    }
    /// Detach every debugger, because the window they belong to is gone.
    pub(crate) async fn detach_all(&self) {
        self.link.watch(None);
        for session_id in self.sessions.keys().unwrap_or_default() {
            let _ = self
                .handle_session(DebuggerRequest::Detach { session_id })
                .await;
        }
    }
    fn joined(&self, id: &str) -> Result<bool, HostError> {
        let lease = self
            .sessions
            .lease(id)?
            .ok_or_else(|| invalid("Unknown debugger session"))?;
        let joined = matches!(*lease.lock().map_err(internal)?, Connection::Joined);
        Ok(joined)
    }
    fn get(&self, id: &str) -> Result<DebuggerOperation, HostError> {
        let lease = self
            .sessions
            .lease(id)?
            .ok_or_else(|| invalid("Unknown debugger session"))?;
        let session = match &*lease.lock().map_err(internal)? {
            Connection::Attached(session) => Arc::clone(session),
            Connection::Joined => self.link.session(id)?,
            Connection::Closed => return Err(invalid("Unknown debugger session")),
        };
        Ok(DebuggerOperation {
            _lease: lease,
            session,
        })
    }
}

/// The address other devices reach this computer at: the one its default
/// route leaves from. Connecting a UDP socket sends nothing.
pub(crate) fn lan_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

fn attached(session: &Session, session_id: String, requires_passcode: bool) -> DebuggerResponse {
    DebuggerResponse::Attached {
        peer_address: session.peer.to_string(),
        session_id,
        plugins: session.plugins.clone(),
        configured: session.configured(),
        target_module_uuid: session.target(),
        requires_passcode,
        loopback: session.loopback,
    }
}

pub(crate) async fn handle<H: crate::Host>(
    service: &crate::Service<H>,
    request: DebuggerRequest,
) -> Result<DebuggerResponse, HostError> {
    match request {
        DebuggerRequest::Project {
            root_path,
            mode,
            profile,
        } => {
            let modules = sources::project(&service.host, &root_path, mode, profile.as_deref())
                .await?
                .modules;
            // Games that connect while nobody debugs then need no rejoin later.
            service.state.debugger.link.prefer(
                modules
                    .iter()
                    .flat_map(|module| module.module_uuids.iter().cloned())
                    .collect(),
            );
            Ok(DebuggerResponse::Project {
                modules,
                lan_address: lan_address().map(|address| address.to_string()),
            })
        }
        DebuggerRequest::LoadSources {
            session_id,
            root_path,
            mode,
            profile,
            target_module_uuid,
        } => {
            let session = service.state.debugger.get(&session_id)?;
            if !session
                .target()
                .as_deref()
                .is_some_and(|target| target.eq_ignore_ascii_case(&target_module_uuid))
            {
                return Err(invalid(
                    "Source maps must belong to the connected script pack",
                ));
            }
            let project =
                sources::project(&service.host, &root_path, mode, profile.as_deref()).await?;
            let (maps, warnings) =
                sources::SourceMappings::load(project, &target_module_uuid).await?;
            let count = maps.count();
            *session.maps.lock().unwrap() = maps;
            Ok(DebuggerResponse::Sources {
                maps: count,
                warnings,
            })
        }
        request @ (DebuggerRequest::Diagnostics { .. }
        | DebuggerRequest::Configure { .. }
        | DebuggerRequest::Join { .. }
        | DebuggerRequest::Attach { .. }
        | DebuggerRequest::Command { .. }
        | DebuggerRequest::Poll { .. }
        | DebuggerRequest::RunCommand { .. }
        | DebuggerRequest::SetPauseOnExceptions { .. }
        | DebuggerRequest::Detach { .. }) => service.state.debugger.handle_session(request).await,
    }
}

#[cfg(test)]
mod tests;
