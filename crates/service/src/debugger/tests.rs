use super::connection::{read_frame, write_frame};
use super::*;
use crate::minecraft_link::{Join, Wanted};
use crate::test_support::{within, PATIENCE};
use salp_protocol::{
    DebuggerCommand, MinecraftHandover, MinecraftLinkState, PackReload, ReloadPolicy,
};
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::net::TcpListener;
#[test]
fn service_future_can_run_on_a_native_transport() {
    fn assert_send<T: Send>(_: T) {}
    let sessions = DebuggerSessions::default();
    assert_send(sessions.handle_session(DebuggerRequest::Detach {
        session_id: "missing".into(),
    }));
    let service = crate::Service::new(crate::test_support::MemHost::new(&[]));
    assert_send(super::handle(
        &service,
        DebuggerRequest::Project {
            root_path: "/project".into(),
            mode: salp_protocol::BuildMode::Debug,
            profile: None,
        },
    ));
}

#[tokio::test]
async fn attaches_correlates_requests_polls_and_detaches() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        write_frame(&mut socket, &json!({"type":"event","event":{"type":"ProtocolEvent","version":11,"plugins":[{"name":"Pack","module_uuid":"module"}]}})).await.unwrap();
        let handshake = read_frame(&mut socket).await.unwrap();
        assert_eq!(handshake["target_module_uuid"], "module");
        assert_eq!(handshake["version"], 11);
        assert!(handshake.get("passcode").is_none());
        let request = read_frame(&mut socket).await.unwrap();
        assert_eq!(request["request"]["command"], "stackTrace");
        write_frame(&mut socket, &json!({"type":"event","event":{"type":"StoppedEvent","thread":7,"reason":"breakpoint"}})).await.unwrap();
        // Not the answer, although its number has the same low 32 bits.
        let other = request["request"]["request_seq"].as_u64().unwrap() + (1 << 32);
        write_frame(
            &mut socket,
            &json!({"type":"response","request_seq":other,"error":"","body":[]}),
        )
        .await
        .unwrap();
        write_frame(&mut socket, &json!({"type":"response","request_seq":request["request"]["request_seq"],"error":"","body":[{"id":1,"filename":"scripts/main.js","line":3}]})).await.unwrap();
        assert_eq!(read_frame(&mut socket).await.unwrap()["type"], "resume");
        assert!(read_frame(&mut socket).await.is_err());
    });
    let sessions = DebuggerSessions::default();
    let attached = sessions
        .handle_session(DebuggerRequest::Attach {
            host: "127.0.0.1".into(),
            port,
            target_module_uuid: None,
            passcode: None,
        })
        .await
        .unwrap();
    let DebuggerResponse::Attached { session_id, .. } = attached else {
        panic!()
    };
    let response = sessions
        .handle_session(DebuggerRequest::Command {
            session_id: session_id.clone(),
            command: DebuggerCommand::StackTrace,
            args: JsonDocument(json!({"threadId":7})),
        })
        .await
        .unwrap();
    let DebuggerResponse::Result { value } = response else {
        panic!()
    };
    assert_eq!(value.0[0]["line"], 3);
    let response = sessions
        .handle_session(DebuggerRequest::Poll {
            session_id: session_id.clone(),
            wait_ms: None,
        })
        .await
        .unwrap();
    let DebuggerResponse::Events { events, connected } = response else {
        panic!()
    };
    assert!(connected);
    assert_eq!(events[0].0["event"]["type"], "StoppedEvent");
    sessions
        .handle_session(DebuggerRequest::Command {
            session_id: session_id.clone(),
            command: DebuggerCommand::Resume,
            args: JsonDocument(json!({})),
        })
        .await
        .unwrap();
    use futures_util::FutureExt;
    let operation = sessions.get(&session_id).unwrap();
    let mut closing = Box::pin(sessions.handle_session(DebuggerRequest::Detach {
        session_id: session_id.clone(),
    }));
    assert!(closing.as_mut().now_or_never().is_none());
    drop(closing);
    let mut repeated = Box::pin(sessions.handle_session(DebuggerRequest::Detach {
        session_id: session_id.clone(),
    }));
    assert!(repeated.as_mut().now_or_never().is_none());
    drop(operation);
    repeated.await.unwrap();
    assert!(sessions
        .handle_session(DebuggerRequest::Poll {
            session_id,
            wait_ms: None,
        })
        .await
        .is_err());
    server.await.unwrap();
}
#[tokio::test]
async fn rejects_newer_protocol() {
    for event in [json!({"type":"ProtocolEvent","version":12})] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            write_frame(&mut socket, &json!({"type":"event","event":event}))
                .await
                .unwrap();
        });
        assert!(DebuggerSessions::default()
            .handle_session(DebuggerRequest::Attach {
                host: "127.0.0.1".into(),
                port,
                target_module_uuid: None,
                passcode: None
            })
            .await
            .is_err());
        server.await.unwrap();
    }
}
#[tokio::test]
async fn long_poll_wakes_for_events_and_sends_world_commands() {
    for version in [7, 11] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let peer = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            write_frame(&mut socket, &json!({"type":"event","event":{"type":"ProtocolEvent","version":version,"plugins":[{"name":"Pack","module_uuid":"module"}]}})).await.unwrap();
            read_frame(&mut socket).await.unwrap();
            let command = read_frame(&mut socket).await.unwrap();
            assert_eq!(command["type"], "minecraftCommand");
            if version >= 8 {
                assert_eq!(command["command"], "say hi");
                assert_eq!(command["dimension_type"], "overworld");
            } else {
                assert_eq!(command["command"]["command"], "say hi");
            }
            let exceptions = read_frame(&mut socket).await.unwrap();
            assert_eq!(
                exceptions,
                json!({"type":"stopOnException","stopOnException":true})
            );
            tokio::time::sleep(Duration::from_millis(150)).await;
            write_frame(
                &mut socket,
                &json!({"type":"event","event":{"type":"PrintEvent","message":"hi","logLevel":1}}),
            )
            .await
            .unwrap();
            assert!(read_frame(&mut socket).await.is_err());
        });
        let sessions = DebuggerSessions::default();
        let DebuggerResponse::Attached { session_id, .. } = sessions
            .handle_session(DebuggerRequest::Attach {
                host: "127.0.0.1".into(),
                port,
                target_module_uuid: None,
                passcode: None,
            })
            .await
            .unwrap()
        else {
            panic!()
        };
        sessions
            .handle_session(DebuggerRequest::RunCommand {
                session_id: session_id.clone(),
                command: "/say hi".into(),
            })
            .await
            .unwrap();
        sessions
            .handle_session(DebuggerRequest::SetPauseOnExceptions {
                session_id: session_id.clone(),
                enabled: true,
            })
            .await
            .unwrap();
        // Each poll gets fewer turns than fit into its wait, so only the event
        // can end it. Ask again like the IDE after one that ran out of time.
        let events = loop {
            let poll = sessions.handle_session(DebuggerRequest::Poll {
                session_id: session_id.clone(),
                wait_ms: Some(5000),
            });
            let woken = within(400, poll).await.expect("the event ends the wait");
            let DebuggerResponse::Events { events, .. } = woken.unwrap() else {
                panic!()
            };
            if !events.is_empty() {
                break events;
            }
        };
        assert_eq!(events[0].0["event"]["message"], "hi");
        sessions
            .handle_session(DebuggerRequest::Detach { session_id })
            .await
            .unwrap();
        peer.await.unwrap();
    }
}
#[tokio::test]
async fn breakpoint_updates_merge_authored_modules_and_preserve_other_lines() {
    let host = crate::test_support::MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Test","packs":{"behaviorPack":"BP"}}"#,
        ),
        (
            "BP/manifest.json",
            r#"{"header":{"name":"Test"},"modules":[{"type":"script","uuid":"module"}]}"#,
        ),
        ("BP/scripts/a.ts", "a();"),
        ("BP/scripts/b.ts", "b();"),
        (
            "target/packs/BP/scripts/main.js",
            "a();\nb();\n//# sourceMappingURL=main.js.map",
        ),
        (
            "target/packs/BP/scripts/main.js.map",
            r#"{"version":3,"sourceRoot":"salp:///","sources":["BP/scripts/a.ts","BP/scripts/b.ts"],"names":[],"mappings":"AAAA;ACAA"}"#,
        ),
    ]);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let peer = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        write_frame(&mut socket, &json!({"type":"event","event":{"type":"ProtocolEvent","version":11,"plugins":[{"name":"Test","module_uuid":"module"}]}})).await.unwrap();
        read_frame(&mut socket).await.unwrap();
        for expected in [vec![1], vec![1, 2], vec![2], vec![]] {
            let request = read_frame(&mut socket).await.unwrap();
            assert_eq!(request["request"]["args"]["path"], "scripts/main.js");
            assert_eq!(request["request"]["args"]["breakpoints"], json!(expected));
            let breakpoints: Vec<_> = expected.iter().map(|_| json!({"verified":true})).collect();
            write_frame(&mut socket, &json!({"type":"response","request_seq":request["request"]["request_seq"],"body":{"breakpoints":breakpoints}})).await.unwrap();
        }
    });
    let service = crate::Service::new(host);
    let DebuggerResponse::Attached { session_id, .. } = super::handle(
        &service,
        DebuggerRequest::Attach {
            host: "127.0.0.1".into(),
            port,
            target_module_uuid: None,
            passcode: None,
        },
    )
    .await
    .unwrap() else {
        panic!()
    };
    super::handle(
        &service,
        DebuggerRequest::LoadSources {
            session_id: session_id.clone(),
            root_path: "/project".into(),
            mode: salp_protocol::BuildMode::Debug,
            profile: None,
            target_module_uuid: "module".into(),
        },
    )
    .await
    .unwrap();
    for (path, lines) in [
        ("BP/scripts/a.ts", vec![1]),
        ("BP/scripts/b.ts", vec![1]),
        ("BP/scripts/a.ts", vec![]),
        ("BP/scripts/b.ts", vec![]),
    ] {
        let DebuggerResponse::Result { value } = super::handle(
            &service,
            DebuggerRequest::Command {
                session_id: session_id.clone(),
                command: DebuggerCommand::SetBreakpoints,
                args: JsonDocument(json!({"path":path,"breakpoints":lines})),
            },
        )
        .await
        .unwrap() else {
            panic!()
        };
        if !lines.is_empty() {
            assert_eq!(value.0["breakpoints"][0]["verified"], true);
        }
    }
    super::handle(&service, DebuggerRequest::Detach { session_id })
        .await
        .unwrap();
    peer.await.unwrap();
}

/// A game that connects to the link, as Minecraft does.
struct Game {
    socket: TcpStream,
}
impl Game {
    async fn connect(link: &Arc<MinecraftLink>, greeting: Value) -> Self {
        Self::connect_to("127.0.0.1", link, greeting).await
    }
    async fn connect_to(host: &str, link: &Arc<MinecraftLink>, greeting: Value) -> Self {
        let port = link.test_port().await;
        // The port may just have been free because nothing needed it.
        let mut socket = loop {
            if let Ok(socket) = TcpStream::connect((host, port)).await {
                break socket;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        let mut event = json!({"type":"ProtocolEvent","version":11});
        for (key, value) in greeting.as_object().unwrap() {
            event[key] = value.clone();
        }
        write_frame(&mut socket, &json!({"type":"event","event":event}))
            .await
            .unwrap();
        Self { socket }
    }
    /// With the script packs `modules`, named like their UUIDs.
    async fn with_packs(link: &Arc<MinecraftLink>, modules: &[&str]) -> Self {
        let plugins: Vec<_> = modules
            .iter()
            .map(|module| json!({"name":module,"module_uuid":module}))
            .collect();
        Self::connect(link, json!({"plugins":plugins})).await
    }
    async fn next(&mut self) -> Value {
        within(PATIENCE, read_frame(&mut self.socket))
            .await
            .expect("Salp sends something")
            .unwrap()
    }
    /// Close the connection, and wait until Salp saw it. Minecraft loads its
    /// packs before it connects again, so a new game never overtakes that.
    /// `another` tells whether one more game stays connected.
    async fn leaves(self, link: &MinecraftLink, another: bool) {
        drop(self);
        until(|| link.only_game().is_some() == another).await;
    }
    async fn quiet(&mut self) {
        let next =
            tokio::time::timeout(Duration::from_millis(100), read_frame(&mut self.socket)).await;
        assert!(next.is_err(), "unexpected {next:?}");
    }
    /// Expect the handshake, and return the pack it debugs.
    async fn connects(&mut self) -> Value {
        let handshake = self.next().await;
        assert_eq!(handshake["type"], "protocol");
        handshake["target_module_uuid"].clone()
    }
    /// Expect the handshake and `resume`, and return the pack it debugs.
    async fn starts(&mut self) -> Value {
        let target = self.connects().await;
        assert_eq!(self.next().await["type"], "resume");
        target
    }
    async fn command(&mut self) -> String {
        let message = self.next().await;
        assert_eq!(message["type"], "minecraftCommand", "{message}");
        message["command"].as_str().unwrap().to_owned()
    }
    async fn event(&mut self, event: Value) {
        write_frame(&mut self.socket, &json!({"type":"event","event":event}))
            .await
            .unwrap();
    }
    /// Expect a debugger request and accept it.
    async fn answers(&mut self, command: &str) -> Value {
        let message = self.next().await;
        assert_eq!(message["request"]["command"], command, "{message}");
        write_frame(&mut self.socket, &json!({"type":"response","request_seq":message["request"]["request_seq"],"body":{"breakpoints":[]}})).await.unwrap();
        message["request"]["args"].clone()
    }
    /// Expect that it is asked to load its packs again.
    async fn loads_packs(&mut self) {
        assert_eq!(self.command().await, "execute as @a run reload all");
    }
}

async fn until(what: impl Fn() -> bool) {
    within(PATIENCE, async {
        while !what() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the link gets there");
}
/// A build that any open world tests.
fn built(link: &MinecraftLink, need: PackReload, policy: ReloadPolicy) -> Option<PackReload> {
    link.built(Wanted::default(), need, policy)
}
fn reload(link: &MinecraftLink) -> Option<PackReload> {
    link.reload(Wanted::default(), ReloadPolicy::Smart)
        .map(|(reload, _)| reload)
}
fn status(link: &MinecraftLink) -> Option<(MinecraftLinkState, u32)> {
    status_for(link, &Wanted::default())
}
fn status_for(link: &MinecraftLink, wanted: &Wanted) -> Option<(MinecraftLinkState, u32)> {
    link.status(wanted)
        .map(|status| (status.state, status.games))
}
async fn status_is(link: &MinecraftLink, state: MinecraftLinkState, games: u32) {
    until(|| status(link) == Some((state, games))).await;
}

struct Debug {
    sessions: DebuggerSessions,
    id: String,
    module: String,
}
impl Debug {
    /// A debugger that waits for `module`.
    async fn wait_for(link: &Arc<MinecraftLink>, module: &str) -> (Self, DebuggerResponse) {
        let sessions = DebuggerSessions::new(link.clone());
        let response = sessions
            .handle_session(DebuggerRequest::Join {
                session_id: None,
                target_module_uuids: vec![module.into()],
                remote: false,
                rejoin: None,
            })
            .await
            .unwrap();
        let (DebuggerResponse::Waiting { session_id, .. }
        | DebuggerResponse::Attached { session_id, .. }) = &response
        else {
            panic!("unexpected {response:?}")
        };
        let debug = Self {
            id: session_id.clone(),
            module: module.into(),
            sessions,
        };
        (debug, response)
    }
    async fn join(&self) -> DebuggerResponse {
        self.join_again(None).await
    }
    async fn join_again(&self, rejoin: Option<String>) -> DebuggerResponse {
        self.sessions
            .handle_session(DebuggerRequest::Join {
                session_id: Some(self.id.clone()),
                target_module_uuids: vec![self.module.clone()],
                remote: false,
                rejoin,
            })
            .await
            .unwrap()
    }
    /// Ask until a game is there, as the IDE does, and return whether it is
    /// already set up.
    async fn joined(&self) -> bool {
        let attached = within(PATIENCE, async {
            loop {
                if let DebuggerResponse::Attached { configured, .. } = self.join().await {
                    return configured;
                }
            }
        });
        attached.await.expect("the debugger gets the game")
    }
    async fn configure(&self, passcode: Option<&str>) -> Result<DebuggerResponse, HostError> {
        self.sessions
            .handle_session(DebuggerRequest::Configure {
                session_id: self.id.clone(),
                target_module_uuid: self.module.to_uppercase(),
                passcode: passcode.map(str::to_owned),
                confirmed_peer_address: None,
            })
            .await
    }
    async fn command(&self, command: DebuggerCommand) {
        self.sessions
            .handle_session(DebuggerRequest::Command {
                session_id: self.id.clone(),
                command,
                args: JsonDocument(json!({"threadId":1})),
            })
            .await
            .unwrap();
    }
    async fn poll(&self) -> (Vec<Value>, bool) {
        let response = self
            .sessions
            .handle_session(DebuggerRequest::Poll {
                session_id: self.id.clone(),
                wait_ms: Some(1000),
            })
            .await
            .unwrap();
        let DebuggerResponse::Events { events, connected } = response else {
            panic!()
        };
        let events = events.into_iter().map(|event| event.0["event"].clone());
        (events.collect(), connected)
    }
    /// The next events, however many polls that takes.
    async fn events(&self) -> Vec<Value> {
        let events = within(PATIENCE, async {
            loop {
                let (events, connected) = self.poll().await;
                if !events.is_empty() {
                    return events;
                }
                assert!(connected, "the game left");
            }
        });
        events.await.expect("the game sends an event")
    }
    async fn detach(&self) {
        self.sessions
            .handle_session(DebuggerRequest::Detach {
                session_id: self.id.clone(),
            })
            .await
            .unwrap();
    }
}
/// The next events of `session`, however many polls that takes: one ends
/// without them when the computer runs neither side for that long.
async fn arrived(session: &connection::Session) -> Vec<Value> {
    let events = within(PATIENCE, async {
        loop {
            let (events, connected) = session.poll(Duration::from_secs(2)).await;
            if !events.is_empty() {
                return events;
            }
            assert!(connected, "the game left");
        }
    });
    events.await.expect("the game sends an event")
}
const SCRIPTS: PackReload = PackReload::Scripts;
const PACKS: PackReload = PackReload::Packs;

#[tokio::test]
async fn games_start_at_once_and_reload_after_builds() {
    let link = MinecraftLink::new(0, None);
    assert_eq!(status(&link), None);
    link.prefer(vec!["TWO".into()]);
    let mut stable = Game::with_packs(&link, &["one", "two"]).await;
    assert_eq!(stable.starts().await, "two");
    // Without script packs there is nothing to debug or resume, but commands work.
    let mut preview = Game::connect(&link, json!({})).await;
    assert!(preview.connects().await.is_null());
    status_is(&link, MinecraftLinkState::Connected, 2).await;

    assert_eq!(built(&link, SCRIPTS, ReloadPolicy::Smart), Some(SCRIPTS));
    for game in [&mut stable, &mut preview] {
        assert_eq!(game.command().await, "reload");
    }
    // Each game loads its own packs again.
    assert_eq!(built(&link, PACKS, ReloadPolicy::Smart), Some(PACKS));
    for game in [&mut stable, &mut preview] {
        game.loads_packs().await;
    }
    stable.leaves(&link, true).await;
    preview.leaves(&link, false).await;
    // Both left their worlds and come back: still connected.
    let mut stable = Game::with_packs(&link, &["one", "two"]).await;
    stable.starts().await;
    let mut preview = Game::connect(&link, json!({})).await;
    preview.connects().await;
    status_is(&link, MinecraftLinkState::Connected, 2).await;

    // Off stays connected, and what builds changed waits for the user.
    assert_eq!(built(&link, PACKS, ReloadPolicy::Manual), None);
    assert_eq!(built(&link, SCRIPTS, ReloadPolicy::Manual), None);
    stable.quiet().await;
    drop(preview);
    status_is(&link, MinecraftLinkState::Connected, 1).await;
    assert_eq!(reload(&link), Some(PACKS));
    stable.loads_packs().await;
    // A build before the world closes is loaded with it.
    built(&link, PACKS, ReloadPolicy::Smart);
    stable.quiet().await;
    stable.leaves(&link, false).await;
    let mut stable = Game::with_packs(&link, &["one", "two"]).await;
    stable.starts().await;
    stable.quiet().await;
    assert_eq!(reload(&link), Some(SCRIPTS));
    assert_eq!(stable.command().await, "reload");
}

#[tokio::test]
async fn builds_while_the_world_opens_reload_it_once_more() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    until(|| built(&link, PACKS, ReloadPolicy::Smart).is_some()).await;
    game.loads_packs().await;
    let session = link.only_game().unwrap();
    drop(game);
    until(|| !session.connected() && link.only_game().is_none()).await;
    // Minecraft may have read its packs already, though no world is open yet.
    until(|| built(&link, PACKS, ReloadPolicy::Smart).is_some()).await;
    built(&link, PACKS, ReloadPolicy::Smart);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    game.loads_packs().await;
    game.leaves(&link, false).await;
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    game.quiet().await;
}

#[tokio::test]
async fn builds_that_ask_first_leave_the_world_open() {
    const ASK: ReloadPolicy = ReloadPolicy::Ask;
    let link = MinecraftLink::new(0, None);
    let stale = || link.status(&Wanted::default()).unwrap().stale;
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    until(|| status(&link) == Some((MinecraftLinkState::Connected, 1))).await;
    assert_eq!(built(&link, PACKS, ASK), None);
    assert_eq!(stale(), Some(PACKS));
    // What `/reload` loads doesn't wait, and leaves the rest to the user.
    assert_eq!(built(&link, SCRIPTS, ASK), Some(SCRIPTS));
    assert_eq!(game.command().await, "reload");
    assert_eq!(stale(), Some(PACKS));
    game.quiet().await;

    let agree = || link.reload(Wanted::default(), ASK);
    assert_eq!(agree(), Some((PACKS, false)));
    // Agreed, though the world may still be loading.
    assert_eq!(stale(), None);
    game.loads_packs().await;
    drop(game);
    until(|| link.only_game().is_none()).await;
    assert_eq!(stale(), None);
    // Minecraft may have read its packs before this one.
    built(&link, PACKS, ASK);
    assert_eq!(stale(), Some(PACKS));
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    until(|| status(&link) == Some((MinecraftLinkState::Connected, 1))).await;
    assert_eq!(stale(), Some(PACKS));
    game.quiet().await;
}

#[tokio::test]
async fn games_connect_where_localhost_means_ipv6() {
    if TcpListener::bind("[::1]:0").await.is_err() {
        return;
    }
    let link = MinecraftLink::new(0, None);
    let mut game = Game::connect_to("::1", &link, json!({})).await;
    assert!(game.connects().await.is_null());
    status_is(&link, MinecraftLinkState::Connected, 1).await;
}

#[tokio::test]
async fn a_game_that_quits_is_waited_for_again() {
    let link = MinecraftLink::new(0, None);
    for _ in 0..2 {
        let mut game = Game::with_packs(&link, &["one"]).await;
        game.starts().await;
        status_is(&link, MinecraftLinkState::Connected, 1).await;
        assert_eq!(reload(&link), Some(SCRIPTS));
        assert_eq!(game.command().await, "reload");
        drop(game);
        status_is(&link, MinecraftLinkState::Waiting, 0).await;
        assert_eq!(reload(&link), None);
    }
}

#[tokio::test]
async fn nobody_debugging_never_leaves_a_game_paused() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    game.event(json!({"type":"StoppedEvent","reason":"exception","thread":4}))
        .await;
    assert_eq!(game.answers("continue").await["threadId"], 4);
}

#[tokio::test]
async fn a_debugger_joins_a_running_game_and_leaves_it_connected() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    status_is(&link, MinecraftLinkState::Connected, 1).await;
    let (debug, response) = Debug::wait_for(&link, "ONE").await;
    assert!(
        matches!(&response, DebuggerResponse::Attached { configured: true, target_module_uuid: Some(target), .. } if target == "one"),
        "{response:?}"
    );
    // It already runs, so this must not reach the game.
    debug.command(DebuggerCommand::Resume).await;
    game.quiet().await;

    game.event(json!({"type":"StoppedEvent","reason":"breakpoint","thread":1}))
        .await;
    assert_eq!(debug.events().await[0]["type"], "StoppedEvent");
    // Paused: the strongest reload waits, also while stepping.
    built(&link, SCRIPTS, ReloadPolicy::Smart);
    built(&link, PACKS, ReloadPolicy::Smart);
    built(&link, SCRIPTS, ReloadPolicy::Smart);
    assert!(debug
        .events()
        .await
        .iter()
        .all(|event| event["state"] == "held"));
    let (_, args) = tokio::join!(debug.command(DebuggerCommand::Next), game.answers("next"));
    assert_eq!(args["threadId"], 1);
    game.event(json!({"type":"StoppedEvent","reason":"step","thread":1}))
        .await;
    debug.events().await;
    game.quiet().await;
    tokio::join!(
        debug.command(DebuggerCommand::Continue),
        game.answers("continue")
    );
    game.loads_packs().await;
    let ran = &debug.events().await[0];
    assert_eq!(
        (&ran["reload"], &ran["state"]),
        (&json!("packs"), &json!("sent"))
    );
    game.quiet().await;

    // The world closes; the debugger waits and gets the next connection first.
    drop(game);
    while debug.poll().await.1 {}
    let (configured, mut game) = tokio::join!(debug.joined(), Game::with_packs(&link, &["one"]));
    assert!(!configured);
    game.quiet().await;
    debug.configure(None).await.unwrap();
    assert_eq!(game.next().await["target_module_uuid"], "one");
    game.quiet().await;
    debug.command(DebuggerCommand::Resume).await;
    assert_eq!(game.next().await["type"], "resume");

    // Stopping while paused continues the game and keeps its connection.
    game.event(json!({"type":"StoppedEvent","reason":"breakpoint","thread":2}))
        .await;
    debug.events().await;
    tokio::join!(debug.detach(), async {
        assert_eq!(game.next().await["stopOnException"], false);
        assert_eq!(game.answers("continue").await["threadId"], 2);
    });
    assert_eq!(built(&link, SCRIPTS, ReloadPolicy::Smart), Some(SCRIPTS));
    assert_eq!(game.command().await, "reload");
}

#[tokio::test]
async fn console_reloads_refresh_the_debugger_too() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    let (debug, _) = Debug::wait_for(&link, "one").await;
    debug.joined().await;
    debug
        .sessions
        .handle_session(DebuggerRequest::RunCommand {
            session_id: debug.id.clone(),
            command: "/reload".into(),
        })
        .await
        .unwrap();
    assert_eq!(game.command().await, "reload");
    assert_eq!(debug.events().await[0]["type"], "ReloadEvent");
}

#[tokio::test]
async fn another_pack_needs_the_world_joined_again() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one", "two"]).await;
    assert_eq!(game.starts().await, "one");
    status_is(&link, MinecraftLinkState::Connected, 1).await;
    let (debug, response) = Debug::wait_for(&link, "two").await;
    let asks = |response| match response {
        DebuggerResponse::Waiting { rejoin_offer, .. } => rejoin_offer,
        other => panic!("unexpected {other:?}"),
    };
    // Everyone in the world leaves it for that, so the user decides.
    let offer = asks(response).unwrap();
    game.quiet().await;
    let two = vec!["two".to_owned()];
    let accepted = link.join(&debug.id, two, false, Some(offer)).await.unwrap();
    assert!(matches!(
        accepted,
        Join::Waiting {
            rejoin_offer: None,
            ..
        }
    ));
    game.loads_packs().await;
    // It is still there after a while, so the user can ask again.
    let asks_again = async { while asks(debug.join().await).is_none() {} };
    within(PATIENCE, asks_again).await.expect("another offer");
    game.quiet().await;
    drop(game);
    let (configured, mut game) =
        tokio::join!(debug.joined(), Game::with_packs(&link, &["one", "two"]));
    assert!(!configured);
    debug.configure(None).await.unwrap();
    assert_eq!(game.next().await["target_module_uuid"], "two");
}

#[tokio::test]
async fn a_game_without_the_debuggers_pack_plays_on() {
    let link = MinecraftLink::new(0, None);
    let (debug, _) = Debug::wait_for(&link, "mine").await;
    let mut game = Game::with_packs(&link, &["other"]).await;
    assert_eq!(game.starts().await, "other");
    until(|| status(&link) == Some((MinecraftLinkState::Connected, 1))).await;
    let response = debug.join().await;
    assert!(
        matches!(&response, DebuggerResponse::Waiting { loaded_packs: Some(packs), .. } if packs.len() == 1 && packs[0].module_uuid == "other"),
        "{response:?}"
    );
}

#[tokio::test]
async fn the_dedicated_server_reloads_only_its_scripts() {
    let link = MinecraftLink::new(0, None);
    let (debug, _) = Debug::wait_for(&link, "one").await;
    let (_, mut server) = tokio::join!(debug.joined(), Game::with_packs(&link, &["one"]));
    debug.configure(None).await.unwrap();
    assert_eq!(server.connects().await, "one");
    let session = link.only_game().unwrap();
    session.mark_server();
    session.start().await.unwrap();
    assert_eq!(server.next().await["type"], "resume");
    session.run_command("/reload all").await.unwrap();
    assert_eq!(server.command().await, "reload");
    let events = debug.events().await;
    assert_eq!(events[0]["type"], "NotificationEvent");
}

#[tokio::test]
async fn another_pack_of_the_dedicated_server_needs_a_restart() {
    let link = MinecraftLink::new(0, None);
    let mut server = Game::with_packs(&link, &["one", "two"]).await;
    assert_eq!(server.starts().await, "one");
    link.only_game().unwrap().mark_server();
    let sessions = DebuggerSessions::new(link.clone());
    let error = sessions
        .handle_session(DebuggerRequest::Join {
            session_id: None,
            target_module_uuids: vec!["two".into()],
            remote: false,
            rejoin: None,
        })
        .await
        .unwrap_err();
    assert!(error.message.contains("Restart the server"), "{error:?}");
    server.quiet().await;
    drop(server);
    // The restarted server starts with the pack that was asked for.
    until(|| link.only_game().is_none()).await;
    let mut server = Game::with_packs(&link, &["one", "two"]).await;
    assert_eq!(server.starts().await, "two");
}

#[tokio::test]
async fn a_passcode_is_asked_for_once_and_forgotten_when_wrong() {
    let greeting = json!({"require_passcode":true,"plugins":[{"name":"One","module_uuid":"one"}]});
    let link = MinecraftLink::new(0, None);
    let mut game = Game::connect(&link, greeting.clone()).await;
    status_is(&link, MinecraftLinkState::PasscodeNeeded, 0).await;
    link.unlock("wrong".into()).await;
    assert_eq!(game.next().await["passcode"], "wrong");
    drop(game);
    status_is(&link, MinecraftLinkState::PasscodeWrong, 0).await;
    // Without a passcode the next game connects, and nothing is wrong any more.
    let mut open = Game::with_packs(&link, &["one"]).await;
    open.starts().await;
    drop(open);
    status_is(&link, MinecraftLinkState::Waiting, 0).await;

    let mut game = Game::connect(&link, greeting.clone()).await;
    status_is(&link, MinecraftLinkState::PasscodeNeeded, 0).await;
    let (debug, response) = Debug::wait_for(&link, "one").await;
    assert!(
        matches!(
            response,
            DebuggerResponse::Attached {
                configured: false,
                requires_passcode: true,
                ..
            }
        ),
        "{response:?}"
    );
    assert!(debug.configure(None).await.is_err());
    debug.configure(Some("secret")).await.unwrap();
    assert_eq!(game.next().await["passcode"], "secret");
    game.event(json!({"type":"StatEvent2"})).await;
    debug.detach().await;
    // Its breakpoints and exceptions are off, then the world runs.
    assert_eq!(game.next().await["stopOnException"], false);
    assert_eq!(game.next().await["type"], "resume");
    drop(game);
    status_is(&link, MinecraftLinkState::Waiting, 0).await;

    let mut game = Game::connect(&link, greeting).await;
    assert_eq!(game.next().await["passcode"], "secret");
    status_is(&link, MinecraftLinkState::Connected, 1).await;
}

#[tokio::test]
async fn a_busy_port_is_reported_and_tried_again() {
    let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let link = MinecraftLink::new(occupied.local_addr().unwrap().port(), None);
    let seen = Arc::new(Mutex::new(Vec::new()));
    link.on_change({
        let seen = seen.clone();
        let link = Arc::downgrade(&link);
        Arc::new(move || {
            let link = link.upgrade().unwrap();
            let state = status(&link).unwrap().0;
            let mut seen = seen.lock().unwrap();
            if seen.last() != Some(&state) {
                seen.push(state);
            }
        })
    });
    link.start();
    status_is(&link, MinecraftLinkState::PortInUse, 0).await;
    drop(occupied);
    let mut game = None;
    while game.is_none() {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if status(&link).unwrap().0 == MinecraftLinkState::Waiting {
            game = Some(Game::with_packs(&link, &["one"]).await);
        }
    }
    game.unwrap().starts().await;
    status_is(&link, MinecraftLinkState::Connected, 1).await;
    assert_eq!(
        *seen.lock().unwrap(),
        [
            MinecraftLinkState::PortInUse,
            MinecraftLinkState::Waiting,
            MinecraftLinkState::Connected
        ]
    );
}

#[tokio::test]
async fn other_devices_can_be_debugged_but_not_reloaded() {
    // This computer's own network address stands in for another device.
    let probe = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
    let address = match probe
        .connect("192.0.2.1:9")
        .and_then(|()| probe.local_addr())
    {
        Ok(address) if !address.ip().is_loopback() => address.ip(),
        _ => return,
    };
    let link = MinecraftLink::new(0, None);
    let port = link.test_port().await;
    assert!(TcpStream::connect((address, port)).await.is_err());
    let sessions = DebuggerSessions::new(link.clone());
    let join = |session_id| {
        sessions.handle_session(DebuggerRequest::Join {
            session_id,
            target_module_uuids: vec!["one".into()],
            remote: true,
            rejoin: None,
        })
    };
    let DebuggerResponse::Waiting { session_id, .. } = join(None).await.unwrap() else {
        panic!()
    };
    let mut socket = loop {
        if let Ok(socket) = TcpStream::connect((address, port)).await {
            break socket;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    write_frame(&mut socket, &json!({"type":"event","event":{"type":"ProtocolEvent","version":11,"require_passcode":true,"plugins":[{"name":"One","module_uuid":"one"}]}})).await.unwrap();
    let response = join(Some(session_id.clone())).await.unwrap();
    let DebuggerResponse::Attached {
        loopback: false,
        peer_address,
        ..
    } = response
    else {
        panic!("unexpected {response:?}")
    };
    let configure = |confirmed_peer_address| {
        sessions.handle_session(DebuggerRequest::Configure {
            session_id: session_id.clone(),
            target_module_uuid: "one".into(),
            passcode: Some("secret".into()),
            confirmed_peer_address,
        })
    };
    assert!(configure(None).await.is_err());
    configure(Some(peer_address)).await.unwrap();
    assert_eq!(read_frame(&mut socket).await.unwrap()["passcode"], "secret");
    assert_eq!(built(&link, SCRIPTS, ReloadPolicy::Smart), None);
    assert_eq!(reload(&link), None);
}

#[tokio::test]
async fn a_debugger_whose_window_is_gone_leaves_no_game_paused() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    let (debug, _) = Debug::wait_for(&link, "one").await;
    assert!(debug.joined().await);
    game.event(json!({"type":"StoppedEvent","reason":"breakpoint","thread":4}))
        .await;
    assert_eq!(debug.events().await.last().unwrap()["type"], "StoppedEvent");
    let gone = debug.sessions.detach_all();
    let ((), _) = tokio::join!(gone, async {
        assert_eq!(game.next().await["type"], "stopOnException");
        assert_eq!(game.answers("continue").await["threadId"], 4);
    });
    assert!(debug.sessions.sessions.keys().unwrap().is_empty());
}

#[tokio::test]
async fn a_waiting_debugger_hears_of_an_unsupported_game() {
    let link = MinecraftLink::new(0, None);
    let (debug, _) = Debug::wait_for(&link, "one").await;
    let _game = Game::connect(&link, json!({"version":12})).await;
    let error = loop {
        let joined = debug.sessions.handle_session(DebuggerRequest::Join {
            session_id: Some(debug.id.clone()),
            target_module_uuids: vec!["one".into()],
            remote: false,
            rejoin: None,
        });
        if let Err(error) = joined.await {
            break error;
        }
    };
    assert_eq!(error.code, salp_protocol::ErrorCode::ProtocolMismatch);
}

#[tokio::test]
async fn detach_wakes_a_waiting_join_and_frees_its_place() {
    let link = MinecraftLink::new(0, None);
    let (debug, _) = Debug::wait_for(&link, "one").await;
    let waiting = debug.sessions.handle_session(DebuggerRequest::Join {
        session_id: Some(debug.id.clone()),
        target_module_uuids: vec!["one".into()],
        remote: false,
        rejoin: None,
    });
    // Fewer turns than fit into the second that a join waits.
    let ended = within(100, async { tokio::join!(waiting, debug.detach()) });
    let (response, ()) = ended.await.expect("the join ends at once");
    assert!(response.is_err());
    // Eight debuggers fit; detaching frees their places.
    for _ in 0..2 {
        let mut ids = Vec::new();
        for _ in 0..8 {
            let request = DebuggerRequest::Join {
                session_id: None,
                target_module_uuids: vec!["one".into()],
                remote: false,
                rejoin: None,
            };
            match debug.sessions.handle_session(request).await.unwrap() {
                DebuggerResponse::Waiting { session_id, .. } => ids.push(session_id),
                other => panic!("unexpected {other:?}"),
            }
        }
        for session_id in ids {
            debug
                .sessions
                .handle_session(DebuggerRequest::Detach { session_id })
                .await
                .unwrap();
        }
    }
    // A game nobody waits for any more isn't held.
    Game::with_packs(&link, &["one"]).await.starts().await;
}

#[tokio::test]
async fn builds_leave_worlds_alone_that_dont_test_the_project() {
    let link = MinecraftLink::new(0, None);
    let wanted = |modules: &[&str]| Wanted {
        project: "project".into(),
        modules: Some(modules.iter().map(|&module| module.to_owned()).collect()),
        open_worlds: 0,
    };
    let (scripted, scriptless) = (wanted(&["mine"]), wanted(&[]));
    let build = |wanted: &Wanted| link.built(wanted.clone(), PACKS, ReloadPolicy::Smart);

    let mut survival = Game::with_packs(&link, &["other"]).await;
    survival.starts().await;
    for wanted in [&scripted, &scriptless] {
        until(|| status_for(&link, wanted) == Some((MinecraftLinkState::ConfirmWorld, 1))).await;
        assert_eq!(build(wanted), None);
    }
    survival.quiet().await;

    // A world with the project's scripts needs no question, and asking for a
    // reload means only that one.
    let mut test = Game::with_packs(&link, &["MINE"]).await;
    test.starts().await;
    until(|| status_for(&link, &scripted) == Some((MinecraftLinkState::Connected, 1))).await;
    assert_eq!(build(&scripted), Some(PACKS));
    test.loads_packs().await;
    test.leaves(&link, true).await;
    let mut test = Game::with_packs(&link, &["MINE"]).await;
    test.starts().await;
    until(|| link.reload(scripted.clone(), ReloadPolicy::Smart) == Some((SCRIPTS, false))).await;
    assert_eq!(test.command().await, "reload");
    survival.quiet().await;
    drop(test);
    until(|| status_for(&link, &scripted) == Some((MinecraftLinkState::ConfirmWorld, 1))).await;

    // Without scripts Salp can't tell; reloading once confirms the world, also
    // after it was joined again.
    assert_eq!(
        link.reload(scriptless.clone(), ReloadPolicy::Smart),
        Some((PACKS, false))
    );
    survival.loads_packs().await;
    survival.leaves(&link, false).await;
    let mut survival = Game::with_packs(&link, &["other"]).await;
    survival.starts().await;
    assert_eq!(build(&scriptless), Some(PACKS));
    survival.loads_packs().await;

    // Another world that opens instead is a new question.
    survival.leaves(&link, false).await;
    let mut another = Game::with_packs(&link, &["third"]).await;
    another.starts().await;
    until(|| status_for(&link, &scriptless) == Some((MinecraftLinkState::ConfirmWorld, 1))).await;
}

#[tokio::test]
async fn worlds_without_scripts_are_known_by_their_packs() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let wanted = |open_worlds| Wanted {
        project: "project".into(),
        modules: Some(Vec::new()),
        open_worlds,
    };
    let mut test = Game::with_packs(&holder, &[]).await;
    test.connects().await;
    // Its packs are in no open world.
    for link in [&holder, &follower] {
        until(|| status_for(link, &wanted(0)) == Some((MinecraftLinkState::ConfirmWorld, 1))).await;
        assert_eq!(link.built(wanted(0), PACKS, ReloadPolicy::Smart), None);
    }
    // Another process recognizes it too, and the holder remembers it.
    assert_eq!(
        status_for(&follower, &wanted(1)),
        Some((MinecraftLinkState::Connected, 1))
    );
    assert_eq!(
        follower.built(wanted(1), SCRIPTS, ReloadPolicy::Smart),
        Some(SCRIPTS)
    );
    assert_eq!(test.command().await, "reload");
    assert_eq!(
        status_for(&holder, &wanted(0)),
        Some((MinecraftLinkState::Connected, 1))
    );

    // Of two unknown worlds only one has its packs: the user must say which.
    drop(test);
    status_is(&holder, MinecraftLinkState::Waiting, 0).await;
    let mut games = Vec::new();
    for _ in 0..2 {
        let mut game = Game::with_packs(&holder, &["other"]).await;
        game.starts().await;
        games.push(game);
    }
    until(|| status_for(&holder, &wanted(1)) == Some((MinecraftLinkState::ConfirmWorld, 2))).await;
    assert_eq!(holder.built(wanted(1), PACKS, ReloadPolicy::Smart), None);
    assert_eq!(
        holder.built(wanted(2), PACKS, ReloadPolicy::Smart),
        Some(PACKS)
    );
    for game in &mut games {
        game.loads_packs().await;
    }
}

#[tokio::test]
async fn a_reload_the_user_asks_for_follows_the_policy() {
    for (policy, scripts, packs) in [
        (ReloadPolicy::Smart, SCRIPTS, PACKS),
        (ReloadPolicy::Reload, SCRIPTS, SCRIPTS),
        (ReloadPolicy::Restart, PACKS, PACKS),
        // Builds leave the world alone, so this loads what they changed.
        (ReloadPolicy::Manual, SCRIPTS, PACKS),
    ] {
        for (changed, run) in [(SCRIPTS, scripts), (PACKS, packs)] {
            let link = MinecraftLink::new(0, None);
            let mut game = Game::with_packs(&link, &["one"]).await;
            game.starts().await;
            until(|| status(&link).is_some()).await;
            assert_eq!(built(&link, changed, ReloadPolicy::Manual), None);
            assert_eq!(
                link.reload(Wanted::default(), policy),
                Some((run, false)),
                "{policy:?} after {changed:?}"
            );
            match run {
                PACKS => game.loads_packs().await,
                SCRIPTS => assert_eq!(game.command().await, "reload"),
            }
        }
    }
}

#[tokio::test]
async fn a_game_paused_in_the_background_is_asked_once() {
    let link = MinecraftLink::new(0, None);
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    let (debug, _) = Debug::wait_for(&link, "one").await;
    debug.joined().await;
    let waits = || link.status(&Wanted::default()).unwrap().waits;
    assert_eq!(built(&link, PACKS, ReloadPolicy::Smart), Some(PACKS));
    game.loads_packs().await;
    assert_eq!(debug.events().await[0]["state"], "sent");
    assert_eq!(debug.events().await[0]["state"], "waiting");
    assert!(waits());
    // What it was asked for loads these too, once the user is back.
    built(&link, PACKS, ReloadPolicy::Smart);
    game.quiet().await;
    // Scripts still try, and leave the packs to load.
    built(&link, SCRIPTS, ReloadPolicy::Smart);
    assert_eq!(game.command().await, "reload");
    assert!(waits());
    // The user can ask again.
    assert_eq!(reload(&link), Some(PACKS));
    assert!(!waits());
    game.loads_packs().await;
    until(waits).await;
    drop(game);
    // The next Join must observe the old socket's EOF before it can
    // configure the replacement, even if the new connection opens at once.
    until(|| link.only_game().is_none()).await;
    let mut game = Game::with_packs(&link, &["one"]).await;
    // The debugger that is still there gets to set up first.
    debug.joined().await;
    debug.configure(None).await.unwrap();
    game.next().await;
    debug.command(DebuggerCommand::Resume).await;
    assert_eq!(game.next().await["type"], "resume");
    assert!(!waits());
    game.quiet().await;
}

#[tokio::test]
async fn a_world_the_user_leaves_stays_closed() {
    let folder = tempfile::tempdir().unwrap();
    // Asked where the game is connected, and through another process.
    for own in [true, false] {
        let folder = folder.path().join(own.to_string());
        std::fs::create_dir(&folder).unwrap();
        let [holder, follower] = neighbors(&folder).await;
        let closes = Arc::new(AtomicUsize::new(0));
        holder.leave_with(Arc::new({
            let closes = closes.clone();
            move || closes.fetch_add(1, Ordering::SeqCst) == 0
        }));
        let asked = if own { &holder } else { &follower };
        let can_leave = || {
            let status = asked.status(&Wanted::default());
            status.is_some_and(|status| status.can_leave)
        };
        assert!(!asked.leave_world().await || !own);
        let mut game = Game::with_packs(&holder, &["one"]).await;
        game.starts().await;
        until(can_leave).await;
        let leaving = tokio::spawn({
            let asked = asked.clone();
            async move { asked.leave_world().await }
        });
        until(|| closes.load(Ordering::SeqCst) == 1).await;
        until(|| !can_leave()).await;
        // Loading its packs would open the world again.
        built(asked, PACKS, ReloadPolicy::Smart);
        game.quiet().await;
        drop(game);
        assert!(leaving.await.unwrap());
        status_is(asked, MinecraftLinkState::Waiting, 0).await;
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }
}

/// Two Salp processes that find each other.
async fn neighbors(folder: &std::path::Path) -> [Arc<MinecraftLink>; 2] {
    let door = Some(folder.join("connection.json"));
    let holder = MinecraftLink::new(0, door.clone());
    let port = holder.test_port().await;
    until(|| folder.join("connection.json").exists()).await;
    let follower = MinecraftLink::new(port, door);
    follower.start();
    status_is(&follower, MinecraftLinkState::Waiting, 0).await;
    [holder, follower]
}

#[tokio::test]
async fn processes_share_the_port() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::connect(
        &holder,
        json!({"require_passcode":true,"plugins":[{"name":"One","module_uuid":"one"}]}),
    )
    .await;
    status_is(&follower, MinecraftLinkState::PasscodeNeeded, 0).await;
    follower.unlock("secret".into()).await;
    assert_eq!(game.next().await["passcode"], "secret");
    assert_eq!(game.next().await["type"], "resume");
    status_is(&follower, MinecraftLinkState::Connected, 1).await;

    // Only the build's own process decides whether its project is open.
    let other = Wanted {
        project: "other".into(),
        modules: Some(vec!["two".into()]),
        open_worlds: 0,
    };
    assert_eq!(follower.built(other, PACKS, ReloadPolicy::Smart), None);
    game.quiet().await;
    assert_eq!(
        built(&follower, SCRIPTS, ReloadPolicy::Smart),
        Some(SCRIPTS)
    );
    assert_eq!(game.command().await, "reload");
    until(|| reload(&follower) == Some(PACKS)).await;
    game.loads_packs().await;
}

#[tokio::test]
async fn a_debugger_takes_the_port_over_and_needs_consent_with_a_world_open() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::with_packs(&holder, &["one"]).await;
    game.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let (debug, response) = Debug::wait_for(&follower, "one").await;
    let DebuggerResponse::Waiting {
        rejoin_offer: Some(offer),
        ..
    } = response
    else {
        panic!("{response:?}")
    };
    game.quiet().await;
    debug.join_again(Some(offer)).await;
    game.loads_packs().await;
    drop(game);
    let mut game = loop {
        if let Ok(socket) = TcpStream::connect(("127.0.0.1", follower.test_port().await)).await {
            break Game { socket };
        }
    };
    write_frame(&mut game.socket, &json!({"type":"event","event":{"type":"ProtocolEvent","version":11,"plugins":[{"name":"one","module_uuid":"one"}]}})).await.unwrap();
    assert!(!debug.joined().await);
    debug.configure(None).await.unwrap();
    assert_eq!(game.next().await["target_module_uuid"], "one");
    // The first process now reloads through the second.
    status_is(&holder, MinecraftLinkState::Connected, 1).await;
}

#[tokio::test]
async fn debugger_consent_belongs_to_the_session_and_its_modules() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::with_packs(&holder, &["one", "two"]).await;
    game.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let offer = |response| match response {
        DebuggerResponse::Waiting {
            rejoin_offer: Some(offer),
            ..
        } => offer,
        other => panic!("missing offer: {other:?}"),
    };
    let (mut debug, response) = Debug::wait_for(&follower, "one").await;
    let first = offer(response);
    debug.module = "two".into();
    let second = offer(debug.join_again(Some(first.clone())).await);
    assert_ne!(first, second);
    debug.detach().await;
    for remote in [false, true] {
        let response = debug
            .sessions
            .handle_session(DebuggerRequest::Join {
                session_id: None,
                target_module_uuids: vec!["two".into()],
                remote,
                rejoin: Some(second.clone()),
            })
            .await
            .unwrap();
        assert_ne!(offer(response), second);
    }
    game.quiet().await;
}

#[tokio::test]
async fn debugging_another_device_can_take_the_port_from_any_open_world() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::with_packs(&holder, &["other"]).await;
    game.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let response = DebuggerSessions::new(follower.clone())
        .handle_session(DebuggerRequest::Join {
            session_id: None,
            target_module_uuids: vec!["one".into()],
            remote: true,
            rejoin: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(
            response,
            DebuggerResponse::Waiting {
                rejoin_offer: Some(_),
                loaded_packs: None,
                ..
            }
        ),
        "{response:?}"
    );
}

#[tokio::test]
async fn the_port_is_free_while_nothing_needs_it() {
    let link = MinecraftLink::new(0, None);
    let port = link.test_port().await;
    assert!(TcpListener::bind(("127.0.0.1", port)).await.is_err());
    link.stop();
    until(|| std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()).await;
    assert_eq!(status(&link), None);
    let (debug, _) = Debug::wait_for(&link, "one").await;
    let mut game = loop {
        if let Ok(socket) = TcpStream::connect(("127.0.0.1", port)).await {
            break Game { socket };
        }
    };
    game.event(
        json!({"type":"ProtocolEvent","version":11,"plugins":[{"name":"one","module_uuid":"one"}]}),
    )
    .await;
    assert!(!debug.joined().await);
    debug.detach().await;
    // Its breakpoints are off, and it plays on although the port is free.
    game.starts().await;
    until(|| std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()).await;
    status_is(&link, MinecraftLinkState::Connected, 1).await;
}

async fn performance(
    sessions: &DebuggerSessions,
    remote: bool,
    rejoin: Option<&str>,
) -> Option<MinecraftHandover> {
    let response = sessions
        .handle_session(DebuggerRequest::Diagnostics {
            session_id: None,
            collectors: Some([("entities".into(), true)].into()),
            known_connection: None,
            remote,
            rejoin: rejoin.map(str::to_owned),
        })
        .await
        .unwrap();
    let DebuggerResponse::Diagnostics { handover, .. } = response else {
        panic!()
    };
    handover
}

#[tokio::test]
async fn a_delayed_greeting_prevents_an_idle_handover() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game {
        socket: TcpStream::connect(("127.0.0.1", holder.known_port()))
            .await
            .unwrap(),
    };
    // Let the holder accept the socket, but withhold ProtocolEvent until
    // Performance has had time to request the apparently idle listener.
    game.quiet().await;
    follower.watch(Some(false));
    assert!(follower.performance(false, None).is_none());
    game.quiet().await;
    game.event(json!({"type":"ProtocolEvent","version":11}))
        .await;
    game.connects().await;
    until(|| {
        matches!(
            follower.performance(false, None),
            Some(MinecraftHandover::Rejoin { .. })
        )
    })
    .await;
    assert!(holder.only_game().is_some());
    game.quiet().await;
}

#[tokio::test]
async fn remote_performance_unlocks_the_local_holder_before_requesting_a_rejoin() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::connect(&holder, json!({"require_passcode":true})).await;
    status_is(&follower, MinecraftLinkState::PasscodeNeeded, 0).await;
    let sessions = DebuggerSessions::new(follower.clone());
    assert!(matches!(
        performance(&sessions, true, None).await,
        Some(MinecraftHandover::UnlockLocal)
    ));
    game.quiet().await;
    follower.unlock("local".into()).await;
    assert_eq!(game.next().await["passcode"], "local");
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    assert!(matches!(
        performance(&sessions, true, None).await,
        Some(MinecraftHandover::Rejoin { .. })
    ));
    game.quiet().await;
}

#[tokio::test]
async fn performance_takes_an_idle_port_and_the_cli_recovers_on_app_exit() {
    let folder = tempfile::tempdir().unwrap();
    let door = folder.path().join("connection.json");
    let cli = MinecraftLink::new(0, Some(door.clone()));
    let port = cli.test_port().await;
    until(|| door.exists()).await;
    let original = std::fs::read(&door).unwrap();
    // Drop the app's entire runtime, including its listener and sharing tasks.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let app = MinecraftLink::new(port, Some(door.clone()));
    let sessions = DebuggerSessions::new(app.clone());
    runtime
        .spawn(async move {
            assert!(performance(&sessions, false, None).await.is_none());
        })
        .await
        .unwrap();
    until(|| std::fs::read(&door).is_ok_and(|new| new != original)).await;
    let mut game = Game::with_packs(&cli, &["one"]).await;
    game.starts().await;
    until(|| app.only_game().is_some()).await;
    status_is(&cli, MinecraftLinkState::Connected, 1).await;
    assert!(cli.only_game().is_none());
    let app_door = std::fs::read(&door).unwrap();
    runtime.shutdown_background();
    drop(game);
    until(|| {
        std::fs::read(&door).is_ok_and(|new| new != app_door)
            && status(&cli) == Some((MinecraftLinkState::Waiting, 0))
    })
    .await;
    let mut next = Game::with_packs(&cli, &["two"]).await;
    next.starts().await;
    until(|| cli.only_game().is_some()).await;
}

#[tokio::test]
async fn performance_rejoins_once_then_samples_and_forwards_cli_builds() {
    let folder = tempfile::tempdir().unwrap();
    let [cli, app] = neighbors(folder.path()).await;
    let mut game = Game::with_packs(&cli, &[]).await;
    game.connects().await;
    status_is(&app, MinecraftLinkState::Connected, 1).await;
    // A second waiting viewer must follow the selected one, even when it
    // sees the old holder disconnect at the same time.
    let other = MinecraftLink::new(
        cli.known_port(),
        Some(folder.path().join("connection.json")),
    );
    other.watch(Some(false));
    until(|| {
        matches!(
            other.performance(false, None),
            Some(MinecraftHandover::Rejoin { .. })
        )
    })
    .await;
    let sessions = DebuggerSessions::new(app.clone());
    let Some(MinecraftHandover::Rejoin { offer }) = performance(&sessions, false, None).await
    else {
        panic!()
    };
    for _ in 0..3 {
        assert!(matches!(performance(&sessions, false, None).await,
            Some(MinecraftHandover::Rejoin { offer: same }) if same == offer));
    }
    game.quiet().await;
    for _ in 0..2 {
        assert!(matches!(
            performance(&sessions, false, Some(&offer)).await,
            Some(MinecraftHandover::Rejoining)
        ));
    }
    game.loads_packs().await;
    game.quiet().await;
    game.leaves(&app, false).await;
    let mut game = Game::with_packs(&app, &[]).await;
    game.connects().await;
    until(|| app.only_game().is_some()).await;
    until(|| {
        matches!(
            other.performance(false, None),
            Some(MinecraftHandover::Busy)
        )
    })
    .await;
    assert!(other.only_game().is_none());
    assert!(performance(&sessions, false, None).await.is_none());
    assert_eq!(game.next().await["active"], true);
    let session = app.only_game().unwrap();
    session.follow();
    game.event(json!({"type":"StatEvent2","tick":1,"stats":[]}))
        .await;
    game.event(json!({"type":"PrintEvent","message":"done"}))
        .await;
    arrived(&session).await;
    let response = sessions
        .handle_session(DebuggerRequest::Diagnostics {
            session_id: None,
            collectors: Some([("entities".into(), true)].into()),
            known_connection: None,
            remote: false,
            rejoin: None,
        })
        .await
        .unwrap();
    assert!(matches!(response, DebuggerResponse::Diagnostics {
        connection: Some(_), handover: None, frames, ..
    } if frames.len() == 1));
    status_is(&cli, MinecraftLinkState::Connected, 1).await;
    assert_eq!(built(&cli, SCRIPTS, ReloadPolicy::Smart), Some(SCRIPTS));
    assert_eq!(game.command().await, "reload");
}

#[tokio::test]
async fn performance_respects_an_active_owner_and_invalidates_old_offers() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::with_packs(&holder, &["one"]).await;
    game.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let sessions = DebuggerSessions::new(follower.clone());
    let Some(MinecraftHandover::Rejoin { offer }) = performance(&sessions, false, None).await
    else {
        panic!()
    };
    // A different device, or a panel reopened after a release, needs fresh consent.
    for remote in [true, false] {
        assert!(matches!(performance(&sessions, remote, Some(&offer)).await,
            Some(MinecraftHandover::Rejoin { offer: new }) if new != offer));
    }
    holder.watch(Some(false));
    until(|| {
        matches!(
            follower.performance(false, None),
            Some(MinecraftHandover::Busy)
        )
    })
    .await;
    for _ in 0..3 {
        assert!(matches!(
            performance(&sessions, false, Some(&offer)).await,
            Some(MinecraftHandover::Busy)
        ));
    }
    holder.enter("debug".into(), false);
    holder.unwatch();
    assert!(matches!(
        performance(&sessions, false, None).await,
        Some(MinecraftHandover::Busy)
    ));
    game.quiet().await;
    holder.leave("debug");
    until(|| {
        matches!(
            follower.performance(false, None),
            Some(MinecraftHandover::Rejoin { .. })
        )
    })
    .await;
    let Some(MinecraftHandover::Rejoin { offer }) = performance(&sessions, false, None).await
    else {
        panic!()
    };
    sessions
        .handle_session(DebuggerRequest::Diagnostics {
            session_id: None,
            collectors: None,
            known_connection: None,
            remote: false,
            rejoin: Some(offer.clone()),
        })
        .await
        .unwrap();
    assert!(matches!(performance(&sessions, false, Some(&offer)).await,
        Some(MinecraftHandover::Rejoin { offer: new }) if new != offer));
    game.quiet().await;
}

#[tokio::test]
async fn performance_cannot_rejoin_a_replacement_with_the_same_packs() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut first = Game::with_packs(&holder, &["one"]).await;
    first.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let sessions = DebuggerSessions::new(follower.clone());
    let Some(MinecraftHandover::Rejoin { offer }) = performance(&sessions, false, None).await
    else {
        panic!()
    };
    let mut other = Game::with_packs(&holder, &["one"]).await;
    other.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 2).await;
    assert!(matches!(
        performance(&sessions, false, Some(&offer)).await,
        Some(MinecraftHandover::Multiple)
    ));
    drop(first);
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    assert!(matches!(performance(&sessions, false, Some(&offer)).await,
        Some(MinecraftHandover::Rejoin { offer: new }) if new != offer));
    other.quiet().await;
}

#[tokio::test]
async fn performance_explains_multiple_worlds_on_its_own_listener() {
    let link = MinecraftLink::new(0, None);
    let mut first = Game::with_packs(&link, &["one"]).await;
    first.starts().await;
    let mut second = Game::with_packs(&link, &["two"]).await;
    second.starts().await;
    let sessions = DebuggerSessions::new(link.clone());
    assert!(matches!(
        performance(&sessions, false, None).await,
        Some(MinecraftHandover::Multiple)
    ));
    drop(first);
    until(|| link.only_game().is_some()).await;
    assert!(performance(&sessions, false, None).await.is_none());
}

#[tokio::test]
async fn stale_debugger_consent_never_moves_the_replacement_world() {
    let folder = tempfile::tempdir().unwrap();
    let [holder, follower] = neighbors(folder.path()).await;
    let mut game = Game::with_packs(&holder, &["one"]).await;
    game.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let (debug, response) = Debug::wait_for(&follower, "one").await;
    let DebuggerResponse::Waiting {
        rejoin_offer: Some(offer),
        ..
    } = response
    else {
        panic!("{response:?}")
    };
    let mut second = Game::with_packs(&holder, &["one"]).await;
    second.starts().await;
    status_is(&follower, MinecraftLinkState::Connected, 2).await;
    drop(game);
    status_is(&follower, MinecraftLinkState::Connected, 1).await;
    let response = debug.join_again(Some(offer.clone())).await;
    assert!(
        matches!(response, DebuggerResponse::Waiting { rejoin_offer: Some(next), .. } if next != offer)
    );
    second.quiet().await;
}

#[tokio::test]
async fn performance_is_recorded_until_someone_looks() {
    let link = MinecraftLink::new(0, None);
    link.record_performance();
    let sessions = DebuggerSessions::new(link.clone());
    let look = async |watching: bool, known_connection| {
        let request = DebuggerRequest::Diagnostics {
            rejoin: None,
            session_id: None,
            collectors: watching
                .then(|| [("entities".into(), true), ("areas".into(), true)].into()),
            known_connection,
            remote: false,
        };
        match sessions.handle_session(request).await.unwrap() {
            DebuggerResponse::Diagnostics {
                connection, frames, ..
            } => (connection, frames.len()),
            other => panic!("unexpected {other:?}"),
        }
    };
    let set = |names: &[&str], active: bool| json!({"type":"diagnostics-set-active","collector_names":names,"active":active});
    let mut game = Game::connect(&link, json!({"version":11})).await;
    game.connects().await;
    // The built-in charts first, then those the world describes, without tables.
    assert_eq!(game.next().await["active"], true);
    game.event(json!({"type":"SchemaEvent","descriptors":[
        {"name":"World","stat_group_id":"entities","display_type":"line_chart"},
        {"name":"World","stat_group_id":"areas","display_type":"table"},
    ]}))
    .await;
    assert_eq!(game.next().await["active"], false);
    let session = link.only_game().unwrap();
    session.follow();
    let ticks = async |game: &mut Game, count: usize| {
        for tick in 0..count {
            game.event(json!({"type":"StatEvent2","tick":tick,"stats":[]}))
                .await;
        }
        game.event(json!({"type":"PrintEvent","message":"done"}))
            .await;
        arrived(&session).await;
    };
    ticks(&mut game, 2_500).await;
    let (connection, frames) = look(true, None).await;
    assert_eq!(frames, 2_400);
    assert_eq!(game.next().await, set(&["areas"], true));
    // Whoever stops looking finds the rest later.
    ticks(&mut game, 3).await;
    assert_eq!(look(false, connection).await, (connection, 0));
    assert_eq!(game.next().await, set(&["areas"], false));
    ticks(&mut game, 4).await;
    assert_eq!(look(true, connection).await, (connection, 7));
}

#[tokio::test]
async fn watching_performance_lets_worlds_connect_until_it_ends() {
    let link = MinecraftLink::new(0, None);
    let sessions = DebuggerSessions::new(link.clone());
    let watch = async |watching: bool| {
        sessions
            .handle_session(DebuggerRequest::Diagnostics {
                rejoin: None,
                session_id: None,
                collectors: watching.then(Default::default),
                known_connection: None,
                remote: false,
            })
            .await
            .unwrap()
    };
    let reachable = async |port| TcpStream::connect(("127.0.0.1", port)).await.is_ok();
    watch(true).await;
    let port = loop {
        match link.known_port() {
            0 => tokio::time::sleep(Duration::from_millis(5)).await,
            port => break port,
        }
    };
    assert!(reachable(port).await);
    watch(false).await;
    within(PATIENCE, async {
        while reachable(port).await {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    // A game that is connected may come back after a reload, until it quits.
    watch(true).await;
    let mut game = Game::with_packs(&link, &["one"]).await;
    game.starts().await;
    until(|| link.watched_game(false).is_some()).await;
    link.stop();
    watch(false).await;
    assert!(link.needed());
    drop(game);
    until(|| !link.needed()).await;
    // A page that reloads can't say it stopped watching.
    watch(true).await;
    sessions.detach_all().await;
    assert!(!link.needed());
}

// Entity samples from Mojang/minecraft-debugger test/diagnostics-replay-{compressed,
// uncompressed}.mcstats (3c5dc77). The recordings have no version metadata.
// Replay them across both wire handshakes, including a world with no scripts.
#[tokio::test]
async fn diagnostics_follow_the_world_without_consuming_debugger_events() {
    let link = MinecraftLink::new(0, None);
    let sessions = DebuggerSessions::new(link.clone());
    let request = |known_connection| DebuggerRequest::Diagnostics {
        rejoin: None,
        session_id: None,
        known_connection,
        remote: false,
        collectors: Some([("entities".into(), true), ("chunks".into(), false)].into()),
    };
    let mut previous = None;
    for (version, tick, entities) in [(8, 5981562, 12), (11, 6058319, 14)] {
        let mut game = Game::connect(&link, json!({"version":version})).await;
        game.connects().await;
        status_is(&link, MinecraftLinkState::Connected, 1).await;
        let session = link.only_game().unwrap();
        let event = json!({"type":"StatEvent2","tick":tick,"stats":[{"name":"entities","values":[entities]}]});
        if version == 11 {
            game.event(json!({"type":"SchemaEvent","descriptors":[{"name":"Custom","stat_group_id":"entities","display_type":"line_chart"}]})).await;
        }
        game.event(event.clone()).await;
        session.follow();
        game.event(json!({"type":"PrintEvent","message":"ready"}))
            .await;
        assert_eq!(arrived(&session).await.len(), 1);
        let DebuggerResponse::Diagnostics {
            connection,
            schema,
            frames,
            ..
        } = sessions.handle_session(request(previous)).await.unwrap()
        else {
            panic!()
        };
        assert_ne!(connection, previous);
        previous = connection;
        assert_eq!(schema.is_some(), version == 11);
        assert!(frames.is_empty());
        if version == 11 {
            for (name, active) in [("chunks", false), ("entities", true)] {
                assert_eq!(
                    game.next().await,
                    json!({"type":"diagnostics-set-active","collector_names":[name],"active":active})
                );
            }
        }
        for _ in 0..40 {
            game.event(event.clone()).await;
        }
        game.event(json!({"type":"PrintEvent","message":"done"}))
            .await;
        assert_eq!(arrived(&session).await.len(), 1);
        let DebuggerResponse::Diagnostics {
            frames,
            schema: None,
            ..
        } = sessions.handle_session(request(previous)).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(frames.len(), 40);
        assert_eq!(serde_json::to_value(&frames[0]).unwrap()["event"], event);
        sessions
            .handle_session(DebuggerRequest::Diagnostics {
                rejoin: None,
                session_id: None,
                collectors: None,
                known_connection: connection,
                remote: false,
            })
            .await
            .unwrap();
        if version == 11 {
            assert_eq!(
                game.next().await,
                json!({"type":"diagnostics-set-active","collector_names":["entities"],"active":false})
            );
        }
        game.quiet().await;
        drop(game);
        until(|| !session.connected()).await;
    }
}
