//! The one connection between this process and the Minecraft games on this
//! computer, over the script debugger's protocol. Live reload runs its commands
//! here. The debugger and Performance join the same game.
//!
//! The port can't move: people save it in Minecraft's settings. When another
//! Salp process holds it, builds here reload through that one; when something
//! else does, the link says so and keeps trying.

mod share;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{stream::FuturesUnordered, StreamExt};
use salp_protocol::{
    DebuggerPlugin, ErrorCode, HostError, MinecraftHandover, MinecraftLinkState, PackReload,
    ReloadPolicy,
};
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use crate::debugger::connection::{CloseWorld, Session, TIMEOUT};
use crate::error::invalid;

const RETRY: Duration = Duration::from_secs(2);
/// How long a joining debugger may hold a world to set its breakpoints.
const SETUP_LIMIT: Duration = Duration::from_secs(15);
/// How long one join waits for Minecraft before it answers.
const JOIN_WAIT: Duration = Duration::from_secs(1);
/// A debugger or Performance viewer that hasn't asked for this long no
/// longer reserves the port, for example after a window reload.
const ABSENT: Duration = Duration::from_secs(10);
/// How long a game that left to load its packs again counts as connected.
const REJOIN_WAIT: Duration = Duration::from_secs(90);
/// How long a process that gave up the port leaves it to the one that asked.
const YIELD_WAIT: Duration = Duration::from_secs(3);

/// Called whenever the connection changes, in this process or the one it shares.
pub type OnLinkChange = Arc<dyn Fn() + Send + Sync>;

/// How the link is doing for one project.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LinkStatus {
    pub(crate) state: MinecraftLinkState,
    /// Games its builds reload, or that wait to be confirmed.
    pub(crate) games: u32,
    /// Minecraft loads its packs again once the user returns to it.
    pub(crate) waits: bool,
    /// What builds changed that no reload was asked for yet.
    pub(crate) stale: Option<PackReload>,
    /// Whether [`MinecraftLink::leave_world`] can close the world.
    pub(crate) can_leave: bool,
}

/// Whose builds want a reload.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct Wanted {
    pub(crate) project: String,
    /// Its script modules, which tell the world it is tested in from others.
    /// `None` reloads every world.
    pub(crate) modules: Option<Vec<String>>,
    /// How many worlds are open here that have its packs, which tells the ones
    /// without scripts.
    #[serde(default)]
    pub(crate) open_worlds: usize,
}

impl Wanted {
    /// Whether the games it can't tell by their scripts are its own too: as
    /// many worlds with its packs are open.
    fn recognizes(&self, games: &[Game]) -> bool {
        let unknown = games.iter().filter(|game| game.asks(self)).count();
        (1..=self.open_worlds).contains(&unknown)
    }
}

/// A game on this computer, as every Salp process sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Game {
    packs: Vec<String>,
    modules: Vec<String>,
    /// Projects whose builds the user let reload it.
    confirmed: Vec<String>,
    /// It waits for its passcode.
    locked: bool,
    paused: bool,
    /// It loads its packs again once the user returns to it.
    #[serde(default)]
    waits: bool,
    stale: Option<PackReload>,
    /// The reload that was asked for and still waits.
    #[serde(default)]
    pending: Option<PackReload>,
    #[serde(default)]
    can_leave: bool,
}

impl Game {
    fn plugins(&self) -> Vec<DebuggerPlugin> {
        let packs = self.packs.iter().zip(&self.modules);
        packs
            .map(|(name, module_uuid)| DebuggerPlugin {
                name: name.clone(),
                module_uuid: module_uuid.clone(),
            })
            .collect()
    }
    /// Whether only the user can say that it tests the project.
    fn asks(&self, wanted: &Wanted) -> bool {
        !self.locked && !self.fits(wanted)
    }
    /// What to run when the user asks for a reload. With builds leaving games
    /// alone, that is what the changes need.
    fn asked(&self, policy: ReloadPolicy) -> PackReload {
        let need = self.stale.unwrap_or(PackReload::Scripts);
        policy.reload(need).unwrap_or(need)
    }
    fn fits(&self, wanted: &Wanted) -> bool {
        wanted.modules.as_ref().is_none_or(|modules| {
            self.confirmed.contains(&wanted.project)
                || self.modules.iter().any(|module| listed(modules, module))
        })
    }
}

/// What the process that holds the port tells the others.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Snapshot {
    games: Vec<Game>,
    wrong_passcode: bool,
    /// Kept under its original wire name so older debuggers also respect Performance.
    #[serde(rename = "debugging")]
    busy: bool,
    /// Changes even when a replacement world has exactly the same packs.
    #[serde(default)]
    world: Option<String>,
    #[serde(default)]
    rejoining: bool,
}

/// What a process asks of the one that holds the port.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Ask {
    Built {
        wanted: Wanted,
        need: PackReload,
        policy: ReloadPolicy,
    },
    Reload {
        wanted: Wanted,
        policy: ReloadPolicy,
    },
    Unlock {
        passcode: String,
    },
    Leave,
    /// Give up the port for debugging or Performance there. `rejoin` sends connected games
    /// into their worlds again, so they connect to the other process.
    Yield {
        rejoin: bool,
        #[serde(default)]
        world: Option<String>,
    },
}

/// Who needs the port.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Need {
    listen: bool,
    /// The debugger or Performance waits for another device.
    remote: bool,
}

pub(crate) struct MinecraftLink {
    port: AtomicU16,
    /// Where the process that holds the port says how to reach it.
    door: Option<PathBuf>,
    started: AtomicBool,
    state: Mutex<State>,
    need: watch::Sender<Need>,
    /// Counts changes, for debuggers that wait for a game.
    revision: watch::Sender<u64>,
    /// The games connected here.
    snapshot: watch::Sender<Snapshot>,
    reported: Mutex<Reported>,
    close_world: OnceLock<CloseWorld>,
    /// Games' performance is kept for whoever looks at it later.
    records: AtomicBool,
}

#[derive(Default)]
struct Reported {
    last: Option<(Snapshot, Option<Snapshot>, bool)>,
    on_change: Option<OnLinkChange>,
}

#[derive(Default)]
struct State {
    /// Builds of an open project reach Minecraft.
    wanted: bool,
    /// Salp processes that use this one's connection.
    followers: usize,
    port_in_use: bool,
    clients: Vec<Client>,
    world: Option<String>,
    /// Games that left to load their packs again and connect again soon.
    rejoining: Vec<Rejoin>,
    debuggers: HashMap<String, Debugger>,
    /// Someone watches a game's performance; true for one on another device.
    watched: Option<bool>,
    /// A vanished window relinquishes priority like a vanished debugger.
    /// Background recording can keep listening without reserving the port.
    watch_until: Option<Instant>,
    /// Script modules of the open project, to debug when no debugger chose.
    preferred: Vec<String>,
    /// Given for this run and never saved; `None` is this computer.
    passcodes: HashMap<Option<IpAddr>, String>,
    wrong_passcode: bool,
    /// Why the last game that connected can't be used, for a debugger that waits.
    unsupported: Option<HostError>,
    /// Another process takes the port and the games that join again.
    yielded: bool,
    /// The process that holds the port.
    holder: Option<Holder>,
}

impl State {
    fn watching(&self) -> Option<bool> {
        self.watched
            .filter(|_| self.watch_until.is_some_and(|until| until > Instant::now()))
    }

    fn busy(&self) -> bool {
        self.watching().is_some() || self.debuggers.values().any(Debugger::present)
    }
}

struct Holder {
    snapshot: Snapshot,
    ask: mpsc::UnboundedSender<Ask>,
    /// One outstanding request per snapshot. True includes a world rejoin.
    requested: Option<bool>,
    /// Valid only for this holder, choice of device and set of games.
    offer: Option<String>,
}

struct Client {
    session: Arc<Session>,
    origin: Origin,
    confirmed: Vec<String>,
}

impl Client {
    fn game(&self) -> Option<Game> {
        let session = &self.session;
        // Also one that just disconnected: whether it rejoins is decided when
        // it is forgotten, and until then it must not look gone.
        (self.origin == Origin::Game).then(|| Game {
            packs: names(session),
            modules: modules(session),
            confirmed: self.confirmed.clone(),
            locked: !session.configured() && session.requires_passcode,
            paused: session.paused(),
            waits: session.waits(),
            stale: session.stale(),
            pending: session.pending(),
            can_leave: session.can_leave(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Origin {
    /// Minecraft on this computer, which builds reload.
    Game,
    /// The Dedicated Server this process runs, which reloads itself.
    Server,
    /// Another device. Local builds never reload it.
    Device,
}

struct Rejoin {
    until: Instant,
    game: Game,
    /// What builds needed since the game left: it may have read its packs before.
    need: Option<PackReload>,
}

struct Debugger {
    /// Script modules it can debug.
    modules: Vec<String>,
    remote: bool,
    seen: Instant,
    /// Kept after it disconnects, so its last events can be read.
    session: Option<Arc<Session>>,
    /// Only this session (and thus its device) can accept its last offer.
    offer: Option<DebuggerOffer>,
    /// It already sent the game into its world again for another pack.
    asked_rejoin: bool,
}

struct DebuggerOffer {
    /// The local world's ID or the current holder's offer.
    target: String,
    token: String,
}

fn names(session: &Session) -> Vec<String> {
    session
        .plugins
        .iter()
        .map(|plugin| plugin.name.clone())
        .collect()
}
fn modules(session: &Session) -> Vec<String> {
    session
        .plugins
        .iter()
        .map(|plugin| plugin.module_uuid.clone())
        .collect()
}

impl Debugger {
    fn present(&self) -> bool {
        self.seen.elapsed() < ABSENT
    }
    fn waits_for(&self, session: &Session) -> bool {
        self.present()
            && self.session.as_ref().is_none_or(|held| !held.connected())
            && (self.remote || session.loopback)
            && loads(session, &self.modules)
    }
}

pub(crate) enum Join {
    Attached(Arc<Session>),
    Waiting {
        link: MinecraftLinkState,
        /// The script packs of a connected game that lacks the debugger's.
        loaded_packs: Option<Vec<DebuggerPlugin>>,
        /// A game has them, but must join its world again first.
        rejoin_offer: Option<String>,
    },
}

/// Why a debugger can't attach yet.
#[derive(Default)]
struct Obstacle {
    loaded_packs: Option<Vec<DebuggerPlugin>>,
    rejoin_offer: Option<String>,
    /// The Dedicated Server has it, but can't join its world again.
    needs_restart: bool,
    needs_update: bool,
    multiple: bool,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn listed(modules: &[String], uuid: &str) -> bool {
    modules
        .iter()
        .any(|module| module.eq_ignore_ascii_case(uuid))
}

/// Whether the game has one of `modules` loaded; any script pack does for none.
fn loads(session: &Session, modules: &[String]) -> bool {
    session
        .plugins
        .iter()
        .any(|plugin| modules.is_empty() || listed(modules, &plugin.module_uuid))
}

fn passcode_key(session: &Session) -> Option<IpAddr> {
    (!session.loopback).then(|| session.peer.ip().to_canonical())
}

impl MinecraftLink {
    pub(crate) fn new(port: u16, door: Option<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            port: AtomicU16::new(port),
            door,
            started: AtomicBool::default(),
            state: Mutex::default(),
            need: watch::channel(Need::default()).0,
            revision: watch::channel(0).0,
            snapshot: watch::channel(Snapshot::default()).0,
            reported: Mutex::default(),
            close_world: OnceLock::new(),
            records: AtomicBool::default(),
        })
    }

    /// The one this process's builds and debuggers share.
    pub(crate) fn process() -> Arc<Self> {
        static PROCESS: OnceLock<Arc<MinecraftLink>> = OnceLock::new();
        PROCESS
            .get_or_init(|| {
                let door = salp_host::data_root()
                    .join(salp_protocol::StorageArea::LiveReload.path())
                    .join("connection.json");
                let link = Self::new(salp_protocol::MINECRAFT_LINK_PORT, Some(door));
                #[cfg(feature = "device")]
                link.leave_with(Arc::new(crate::live_reload::close_world));
                link
            })
            .clone()
    }

    /// Leave worlds for good through `close`.
    pub(crate) fn leave_with(&self, close: CloseWorld) {
        let _ = self.close_world.set(close);
    }

    /// Close the world of the only game here. With several, Salp can't tell
    /// which one has it open.
    fn close_world(&self) -> bool {
        self.only_game().is_some() && self.close_world.get().is_some_and(|close| close())
    }

    /// Wait for Minecraft from now on. Does nothing when it already waits.
    pub(crate) fn start(self: &Arc<Self>) {
        lock(&self.state).wanted = true;
        self.update_need();
    }

    /// Nothing here reloads Minecraft any more. Connected games stay, but
    /// other apps can have the port.
    pub(crate) fn stop(self: &Arc<Self>) {
        lock(&self.state).wanted = false;
        self.update_need();
    }

    fn update_need(self: &Arc<Self>) {
        let need = {
            let state = lock(&self.state);
            Need {
                listen: state.wanted
                    || state.followers > 0
                    || state.watched.is_some()
                    || !state.debuggers.is_empty(),
                remote: state.watched == Some(true)
                    || state.debuggers.values().any(|debugger| debugger.remote),
            }
        };
        self.need
            .send_if_modified(|current| std::mem::replace(current, need) != need);
        if need.listen && !self.started.swap(true, Ordering::AcqRel) {
            tokio::spawn(self.clone().expire_owners());
            tokio::spawn(self.clone().run());
        }
    }

    /// Recompute the shared busy flag even if the last window disappeared
    /// without detaching. Renewals move the deadline without spawning timers.
    async fn expire_owners(self: Arc<Self>) {
        let mut snapshots = self.snapshot.subscribe();
        while snapshots.wait_for(|snapshot| snapshot.busy).await.is_ok() {
            let deadline = {
                let state = lock(&self.state);
                state
                    .debuggers
                    .values()
                    .filter(|debugger| debugger.present())
                    .map(|debugger| debugger.seen + ABSENT)
                    .chain(state.watch_until)
                    .min()
            };
            if let Some(deadline) = deadline {
                tokio::time::sleep_until(deadline).await;
            }
            self.end_watch();
            if !lock(&self.state).busy() {
                self.changed();
            }
        }
    }

    pub(crate) fn on_change(&self, on_change: OnLinkChange) {
        lock(&self.reported).on_change = Some(on_change);
    }

    /// The games connected here or to the process that holds the port.
    fn games(state: &State) -> Vec<Game> {
        let mut games = Self::own_games(state);
        if let Some(holder) = &state.holder {
            games.extend(holder.snapshot.games.iter().cloned());
        }
        games
    }
    fn own_games(state: &State) -> Vec<Game> {
        let now = Instant::now();
        state
            .clients
            .iter()
            .filter_map(Client::game)
            .chain(
                state
                    .rejoining
                    .iter()
                    .filter(|rejoin| rejoin.until > now)
                    .map(|rejoin| Game {
                        pending: rejoin.need,
                        can_leave: false,
                        ..rejoin.game.clone()
                    }),
            )
            .collect()
    }

    /// The same, after confirming those that `wanted` recognizes.
    fn games_for(state: &mut State, wanted: &Wanted) -> Vec<Game> {
        Self::confirm_own(state, wanted);
        let mut games = Self::games(state);
        if wanted.recognizes(&games) {
            for game in games.iter_mut().filter(|game| game.asks(wanted)) {
                game.confirmed.push(wanted.project.clone());
            }
        }
        games
    }

    fn confirm_own(state: &mut State, wanted: &Wanted) {
        if !wanted.recognizes(&Self::own_games(state)) {
            return;
        }
        for client in &mut state.clients {
            if client.game().is_some_and(|game| game.asks(wanted)) {
                client.confirmed.push(wanted.project.clone());
            }
        }
        for rejoin in &mut state.rejoining {
            if rejoin.game.asks(wanted) {
                rejoin.game.confirmed.push(wanted.project.clone());
            }
        }
    }

    /// Whether a game is connected that `wanted` can't tell yet.
    pub(crate) fn asks(&self, wanted: &Wanted) -> bool {
        let games = Self::games(&lock(&self.state));
        games.iter().any(|game| game.asks(wanted))
    }

    /// How it goes for `wanted`; `None` while nothing waits for Minecraft.
    pub(crate) fn status(&self, wanted: &Wanted) -> Option<LinkStatus> {
        let listens = self.need.borrow().listen;
        let mut state = lock(&self.state);
        let games = Self::games_for(&mut state, wanted);
        if !listens && games.is_empty() {
            return None;
        }
        // With several, Salp can't tell which world is whose.
        let can_leave = matches!(&games[..], [game] if game.can_leave);
        let ready: Vec<_> = games.iter().filter(|game| !game.locked).collect();
        let fitting: Vec<_> = ready.iter().filter(|game| game.fits(wanted)).collect();
        let wrong_passcode = state.wrong_passcode
            || state
                .holder
                .as_ref()
                .is_some_and(|holder| holder.snapshot.wrong_passcode);
        let (link, games) = if games.iter().any(|game| game.locked) {
            (MinecraftLinkState::PasscodeNeeded, fitting.len())
        } else if !fitting.is_empty() {
            (MinecraftLinkState::Connected, fitting.len())
        } else if !ready.is_empty() {
            (MinecraftLinkState::ConfirmWorld, ready.len())
        } else if wrong_passcode {
            (MinecraftLinkState::PasscodeWrong, 0)
        } else if state.port_in_use {
            (MinecraftLinkState::PortInUse, 0)
        } else {
            (MinecraftLinkState::Waiting, 0)
        };
        Some(LinkStatus {
            state: link,
            games: games as u32,
            waits: fitting.iter().any(|game| game.waits),
            stale: fitting
                .iter()
                .filter(|game| game.stale > game.pending)
                .filter_map(|game| game.stale)
                .max(),
            can_leave,
        })
    }

    pub(crate) fn changed(&self) {
        self.revision.send_modify(|revision| *revision += 1);
        let mut reported = lock(&self.reported);
        let now = {
            let state = lock(&self.state);
            let own = Snapshot {
                games: Self::own_games(&state),
                wrong_passcode: state.wrong_passcode,
                busy: state.busy(),
                world: state.world.clone(),
                rejoining: state
                    .rejoining
                    .iter()
                    .any(|game| game.until > Instant::now()),
            };
            let holder = state.holder.as_ref().map(|holder| holder.snapshot.clone());
            (own, holder, state.port_in_use)
        };
        if reported.last.as_ref() != Some(&now) {
            self.snapshot.send_if_modified(|snapshot| {
                let changed = *snapshot != now.0;
                if changed {
                    *snapshot = now.0.clone();
                }
                changed
            });
            reported.last = Some(now);
            if let Some(on_change) = &reported.on_change {
                on_change();
            }
        }
    }

    /// Hold the port while something here needs it, or use the process that does.
    async fn run(self: Arc<Self>) {
        let mut need = self.need.subscribe();
        let mut defer_bind = Instant::now();
        loop {
            let wanted = *need.borrow_and_update();
            if !wanted.listen {
                lock(&self.state).port_in_use = false;
                self.changed();
                let _ = need.changed().await;
                continue;
            }
            // First: some systems let two processes listen on different addresses.
            if let Some(holder) = share::connect(self.door.as_deref()).await {
                defer_bind = if self.follow(holder, &mut need).await {
                    Instant::now() + YIELD_WAIT
                } else {
                    Instant::now()
                };
                continue;
            }
            // Other followers can reconnect to the winner immediately, but
            // may only bind themselves if the selected viewer never starts.
            if Instant::now() < defer_bind {
                tokio::time::sleep(Duration::from_millis(25)).await;
                continue;
            }
            // Other devices only while explicitly selected.
            let address = if wanted.remote {
                Ipv4Addr::UNSPECIFIED
            } else {
                Ipv4Addr::LOCALHOST
            };
            let port = self.port.load(Ordering::Relaxed);
            let listener = TcpListener::bind((address, port)).await;
            lock(&self.state).port_in_use = listener.is_err();
            if let Some(address) = listener.as_ref().ok().and_then(|it| it.local_addr().ok()) {
                self.port.store(address.port(), Ordering::Relaxed);
            }
            self.changed();
            let Ok(listener) = listener else {
                let _ = tokio::time::timeout(RETRY, need.changed()).await;
                continue;
            };
            // Where `localhost` means IPv6 first. Not every computer has it.
            let port = self.port.load(Ordering::Relaxed);
            let ipv6 = TcpListener::bind((Ipv6Addr::LOCALHOST, port)).await.ok();
            if self.hold(listener, ipv6, wanted, &mut need).await {
                defer_bind = Instant::now() + YIELD_WAIT;
            }
        }
    }

    /// Accept games and other Salp processes until `need` differs from
    /// `wanted`. Returns whether another process takes over.
    async fn hold(
        self: &Arc<Self>,
        listener: TcpListener,
        ipv6: Option<TcpListener>,
        wanted: Need,
        need: &mut watch::Receiver<Need>,
    ) -> bool {
        let accept = async || match &ipv6 {
            Some(ipv6) => tokio::select! {
                accepted = listener.accept() => accepted,
                accepted = ipv6.accept() => accepted,
            },
            None => listener.accept().await,
        };
        // Without one, other processes only find the port busy.
        let door = share::Door::open(self.door.as_deref()).await;
        let (request, mut requests) = mpsc::channel(8);
        let (released, recipient) = watch::channel(None);
        // An accepted socket may already be a world. Wait for its bounded
        // greeting before deciding whether the listener is idle. Dropping
        // this listener also cancels any unfinished registrations.
        let mut handshakes = FuturesUnordered::new();
        lock(&self.state).yielded = false;
        loop {
            tokio::select! {
                _ = need.changed() => {
                    if *need.borrow_and_update() != wanted {
                        return false;
                    }
                }
                Some(_) = handshakes.next() => {}
                Some((peer, ask)) = requests.recv(), if handshakes.is_empty() => {
                    // Only the active listener may authorize a transfer.
                    if !self.answer(ask).await {
                        continue;
                    }
                    // The winner must not try to bind until both listeners
                    // and the old sharing address are gone.
                    drop(door);
                    drop(ipv6);
                    drop(listener);
                    released.send_replace(Some(peer));
                    return true;
                }
                socket = share::accept(door.as_ref()) => {
                    if let Some(door) = &door {
                        tokio::spawn(share::serve(
                            self.clone(), socket, door.token.clone(), request.clone(), recipient.clone(),
                        ));
                    }
                }
                // Once a transfer is queued, new arrivals must not keep
                // extending the wait for the existing greetings.
                accepted = accept(), if requests.is_empty() => match accepted {
                    Ok((socket, _)) => {
                        // Include the server lookup in the handshake deadline.
                        handshakes.push(tokio::time::timeout(TIMEOUT, self.clone().register(socket)));
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                },
            }
        }
    }

    /// Use the process that holds the port until it goes or nothing needs it.
    /// Returns true if another follower was chosen to take over.
    async fn follow(
        self: &Arc<Self>,
        connection: share::Connection,
        need: &mut watch::Receiver<Need>,
    ) -> bool {
        let (ask, asks) = mpsc::unbounded_channel();
        let told = |snapshot| {
            let mut state = lock(&self.state);
            state.port_in_use = false;
            match &mut state.holder {
                Some(holder) => holder.update(snapshot),
                none => {
                    *none = Some(Holder {
                        snapshot,
                        ask: ask.clone(),
                        requested: None,
                        offer: None,
                    });
                }
            }
            // The first snapshot may arrive after the initial Diagnostics
            // request. Take an idle port as soon as it becomes available.
            if let Some(remote) = state.watching() {
                if let Some(holder) = &mut state.holder {
                    holder.performance(remote, None);
                }
            }
            drop(state);
            self.changed();
        };
        let granted = tokio::select! {
            granted = connection.follow(asks, told) => granted,
            _ = need.wait_for(|need| !need.listen) => None,
        };
        let rejoining = {
            let mut state = lock(&self.state);
            let left = state
                .holder
                .take()
                .filter(|holder| granted == Some(true) && holder.requested == Some(true));
            let rejoining = left.is_some();
            // The games sent into their worlds again connect here next.
            for game in left.into_iter().flat_map(|holder| holder.snapshot.games) {
                state.rejoining.push(Rejoin {
                    until: Instant::now() + REJOIN_WAIT,
                    game: Game {
                        stale: None,
                        ..game
                    },
                    need: None,
                });
            }
            rejoining
        };
        if rejoining {
            self.expire_rejoins();
        }
        self.changed();
        granted == Some(false)
    }

    /// Say so when a game that left just now didn't come back in time.
    fn expire_rejoins(self: &Arc<Self>) {
        let link = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(REJOIN_WAIT).await;
            link.end_watch();
            link.changed();
        });
    }

    async fn register(self: Arc<Self>, socket: TcpStream) {
        let session = match Session::open(socket, true).await {
            Ok(session) => session,
            Err(error) => {
                if error.code == ErrorCode::ProtocolMismatch {
                    lock(&self.state).unsupported = Some(error);
                    self.changed();
                }
                return;
            }
        };
        let link = Arc::downgrade(&self);
        session.leave_with(Arc::new(move || {
            link.upgrade().is_some_and(|link| link.close_world())
        }));
        let origin = if is_server(&session).await {
            session.mark_server();
            Origin::Server
        } else if session.loopback {
            Origin::Game
        } else {
            Origin::Device
        };
        let awaited = {
            let mut state = lock(&self.state);
            let mut confirmed = Vec::new();
            if origin == Origin::Game {
                state.world = Some(session.world.clone());
                let now = Instant::now();
                state.rejoining.retain(|rejoin| rejoin.until > now);
                // Another world has other packs, and wasn't confirmed.
                let packs = modules(&session);
                let back = state
                    .rejoining
                    .iter()
                    .position(|rejoin| rejoin.game.modules == packs)
                    .or((!state.rejoining.is_empty()).then_some(0));
                if let Some(back) = back.map(|back| state.rejoining.remove(back)) {
                    if back.game.modules == packs {
                        confirmed = back.game.confirmed;
                        match (back.game.stale, back.need) {
                            (Some(stale), run) => session.built(stale, run),
                            (None, Some(need)) => session.ask_reload(need),
                            (None, None) => {}
                        }
                    }
                }
            }
            state.clients.push(Client {
                session: session.clone(),
                origin,
                confirmed,
            });
            state
                .debuggers
                .values()
                .any(|debugger| debugger.waits_for(&session))
        };
        tokio::spawn(self.serve(session, origin, awaited));
    }

    async fn serve(self: Arc<Self>, session: Arc<Session>, origin: Origin, awaited: bool) {
        if awaited {
            self.changed();
            let _ = tokio::time::timeout(SETUP_LIMIT, session.started()).await;
        }
        self.settle(&session).await;
        // Any number of devices may connect, and each record takes memory.
        if origin != Origin::Device {
            self.record(&session);
        }
        session.watch(|| self.changed()).await;
        self.forget(&session, origin);
    }

    /// Let the world run, unless Minecraft needs a passcode nobody gave yet.
    async fn settle(&self, session: &Arc<Session>) {
        if !session.configured() {
            let (target, passcode) = {
                let state = lock(&self.state);
                let target = session
                    .plugins
                    .iter()
                    .find(|plugin| listed(&state.preferred, &plugin.module_uuid))
                    .or(session.plugins.first())
                    .map(|plugin| plugin.module_uuid.clone());
                (target, state.passcodes.get(&passcode_key(session)).cloned())
            };
            // Fails without the passcode; the state says so.
            let _ = session
                .configure(target.as_deref(), passcode.as_deref())
                .await;
        }
        if session.configured() {
            let _ = session.start().await;
        }
        self.changed();
    }

    fn forget(self: &Arc<Self>, session: &Arc<Session>, origin: Origin) {
        let rejoins = session.rejoins() && origin == Origin::Game;
        {
            let mut state = lock(&self.state);
            if origin == Origin::Game {
                state.world = Some(uuid::Uuid::new_v4().to_string());
            }
            if origin == Origin::Game && session.configured() {
                state.wrong_passcode = session.passcode_rejected();
            }
            let client = state
                .clients
                .iter()
                .position(|client| Arc::ptr_eq(&client.session, session))
                .map(|index| state.clients.remove(index));
            // Unless it connects to the process that took the port.
            let here = !state.yielded;
            if rejoins && here {
                state.rejoining.push(Rejoin {
                    until: Instant::now() + REJOIN_WAIT,
                    game: Game {
                        packs: names(session),
                        modules: modules(session),
                        confirmed: client.map(|client| client.confirmed).unwrap_or_default(),
                        locked: false,
                        paused: false,
                        waits: false,
                        stale: None,
                        pending: None,
                        can_leave: false,
                    },
                    need: None,
                });
            } else if session.passcode_rejected() {
                state.passcodes.remove(&passcode_key(session));
            }
        }
        if rejoins {
            self.expire_rejoins();
        }
        self.end_watch();
        self.changed();
    }

    /// Debug these script modules where no debugger chooses.
    pub(crate) fn prefer(&self, modules: Vec<String>) {
        lock(&self.state).preferred = modules;
    }

    /// Whether `session` still needs its passcode from the user.
    pub(crate) fn needs_passcode(&self, session: &Session) -> bool {
        session.requires_passcode && !session.configured() && self.passcode(session).is_none()
    }
    pub(crate) fn passcode(&self, session: &Session) -> Option<String> {
        lock(&self.state)
            .passcodes
            .get(&passcode_key(session))
            .cloned()
    }
    pub(crate) fn remember_passcode(&self, session: &Session, passcode: &str) {
        let mut state = lock(&self.state);
        state.wrong_passcode &= !session.loopback;
        state
            .passcodes
            .insert(passcode_key(session), passcode.to_owned());
    }

    /// Use `passcode` for Minecraft on this computer until this process ends.
    pub(crate) async fn unlock(&self, passcode: String) {
        self.pass_on(Ask::Unlock {
            passcode: passcode.clone(),
        });
        self.answer(Ask::Unlock { passcode }).await;
    }

    /// A build needs `need` loaded again. Returns what `policy` makes the games
    /// it is tested in run, now or once their scripts continue.
    pub(crate) fn built(
        &self,
        wanted: Wanted,
        need: PackReload,
        policy: ReloadPolicy,
    ) -> Option<PackReload> {
        let reached = {
            let mut state = lock(&self.state);
            Self::games_for(&mut state, &wanted)
                .iter()
                .any(|game| !game.locked && game.fits(&wanted))
        };
        let run = policy.reload(need).filter(|_| reached);
        self.pass_on(Ask::Built {
            wanted: wanted.clone(),
            need,
            policy,
        });
        self.build(&wanted, need, policy);
        run
    }

    /// Load again what builds changed since each game last did, or its scripts,
    /// the way `policy` says, because the user asked. Without a game known to test the project, that
    /// confirms the open ones do. Returns what runs, and whether it waits for a
    /// paused debugger.
    pub(crate) fn reload(
        &self,
        wanted: Wanted,
        policy: ReloadPolicy,
    ) -> Option<(PackReload, bool)> {
        let games = Self::games_for(&mut lock(&self.state), &wanted);
        let known = games.iter().any(|game| !game.locked && game.fits(&wanted));
        let ran = games
            .iter()
            .filter(|game| !game.locked && (!known || game.fits(&wanted)))
            .map(|game| (game.asked(policy), game.paused))
            .max()?;
        self.pass_on(Ask::Reload {
            wanted: wanted.clone(),
            policy,
        });
        self.reload_own(&wanted, policy);
        Some(ran)
    }

    /// Close the open world, for good: Minecraft goes back to its menu. Returns
    /// whether it did, as far as this process can tell.
    pub(crate) async fn leave_world(&self) -> bool {
        if let Some(session) = self.only_game() {
            return session.leave().await;
        }
        self.pass_on(Ask::Leave);
        lock(&self.state).holder.is_some()
    }
    pub(crate) fn only_game(&self) -> Option<Arc<Session>> {
        self.only_client(Origin::Game)
    }
    /// The game whose performance to show, as asked with [`Self::watch`].
    pub(crate) fn watched_game(&self, remote: bool) -> Option<Arc<Session>> {
        self.only_client(if remote { Origin::Device } else { Origin::Game })
    }
    /// Only a live subscription without its own game can request the port.
    pub(crate) fn performance(
        &self,
        remote: bool,
        consent: Option<&str>,
    ) -> Option<MinecraftHandover> {
        let mut state = lock(&self.state);
        if state.watching() != Some(remote) {
            return None;
        }
        let origin = if remote { Origin::Device } else { Origin::Game };
        if Self::connected(&state, origin).nth(1).is_some() {
            return Some(MinecraftHandover::Multiple);
        }
        if let Some(holder) = &mut state.holder {
            return holder.performance(remote, consent);
        }
        if !remote
            && state
                .rejoining
                .iter()
                .any(|game| game.until > Instant::now())
        {
            return Some(MinecraftHandover::Rejoining);
        }
        None
    }
    /// Keep the performance of games that connect from now on.
    pub(crate) fn record_performance(&self) {
        self.records.store(true, Ordering::Release);
    }
    pub(crate) fn record(&self, session: &Arc<Session>) {
        if self.records.load(Ordering::Acquire) {
            session.record();
        }
    }
    /// Let worlds connect while someone watches their performance.
    pub(crate) fn watch(self: &Arc<Self>, remote: Option<bool>) {
        let changed = {
            let mut state = lock(&self.state);
            let changed = state.watching() != remote || state.watched != remote;
            if changed {
                if let Some(holder) = &mut state.holder {
                    holder.offer = None;
                }
            }
            state.watch_until = remote.map(|_| Instant::now() + ABSENT);
            state.watched = remote;
            changed
        };
        if changed {
            self.update_need();
            self.changed();
        }
    }
    /// Nobody watches any more. Games on this computer can still connect again
    /// until the last one is gone, so that recording goes on after a reload.
    pub(crate) fn unwatch(self: &Arc<Self>) {
        if lock(&self.state).watch_until.take().is_some() {
            self.end_watch();
            self.changed();
        }
    }
    fn end_watch(self: &Arc<Self>) {
        let mut state = lock(&self.state);
        if state.watching().is_some() {
            return;
        }
        state.watch_until = None;
        if state.watched.is_some()
            && (state.watched == Some(true) || Self::own_games(&state).is_empty())
        {
            state.watched = None;
            drop(state);
            self.update_need();
        }
    }
    fn connected(state: &State, origin: Origin) -> impl Iterator<Item = &Client> {
        state
            .clients
            .iter()
            .filter(move |client| client.origin == origin && client.session.connected())
    }
    fn only_client(&self, origin: Origin) -> Option<Arc<Session>> {
        let state = lock(&self.state);
        let mut games = Self::connected(&state, origin);
        let game = games.next()?;
        games.next().is_none().then(|| game.session.clone())
    }

    fn pass_on(&self, ask: Ask) {
        if let Some(holder) = &lock(&self.state).holder {
            let _ = holder.ask.send(ask);
        }
    }

    /// Do what this or another process asked with the games connected here.
    /// Only a successful yield selects this peer as the next listener.
    async fn answer(&self, ask: Ask) -> bool {
        match ask {
            Ask::Built {
                wanted,
                need,
                policy,
            } => self.build(&wanted, need, policy),
            Ask::Reload { wanted, policy } => self.reload_own(&wanted, policy),
            Ask::Unlock { passcode } => {
                let waiting: Vec<_> = {
                    let mut state = lock(&self.state);
                    state.passcodes.insert(None, passcode);
                    state.wrong_passcode = false;
                    state
                        .clients
                        .iter()
                        .filter(|client| client.session.loopback && !client.session.configured())
                        .map(|client| client.session.clone())
                        .collect()
                };
                for session in waiting {
                    self.settle(&session).await;
                }
                self.changed();
            }
            Ask::Leave => {
                if let Some(session) = self.only_game() {
                    tokio::spawn(async move { session.leave().await });
                }
            }
            Ask::Yield { rejoin, world } => {
                {
                    let mut state = lock(&self.state);
                    if state.yielded
                        || state.busy()
                        || (rejoin && world.is_none())
                        || (world.is_some() && state.world != world)
                        || Self::own_games(&state).len() != usize::from(rejoin)
                        || state
                            .rejoining
                            .iter()
                            .any(|game| game.until > Instant::now())
                    {
                        drop(state);
                        self.changed();
                        return false;
                    }
                    for client in &state.clients {
                        if client.origin == Origin::Game {
                            client.session.ask_reload(PackReload::Packs);
                        }
                    }
                    state.rejoining.clear();
                    state.yielded = true;
                }
                return true;
            }
        }
        false
    }

    fn build(&self, wanted: &Wanted, need: PackReload, policy: ReloadPolicy) {
        let mut state = lock(&self.state);
        Self::confirm_own(&mut state, wanted);
        let run = policy.reload(need);
        for client in &state.clients {
            if let Some(game) = client.game() {
                // Kept for when the user confirms the world.
                client
                    .session
                    .built(need, run.filter(|_| game.fits(wanted)));
            }
        }
        let now = Instant::now();
        for rejoin in &mut state.rejoining {
            if rejoin.until > now {
                rejoin.game.stale = rejoin.game.stale.max(Some(need));
                if rejoin.game.fits(wanted) {
                    rejoin.need = rejoin.need.max(run);
                }
            }
        }
        drop(state);
        self.changed();
    }

    fn reload_own(&self, wanted: &Wanted, policy: ReloadPolicy) {
        let mut state = lock(&self.state);
        Self::confirm_own(&mut state, wanted);
        let known = Self::own_games(&state)
            .iter()
            .any(|game| !game.locked && game.fits(wanted));
        for client in &mut state.clients {
            let Some(game) = client.game().filter(|game| !game.locked) else {
                continue;
            };
            if !known {
                client.confirmed.push(wanted.project.clone());
            } else if !game.fits(wanted) {
                continue;
            }
            client.session.ask_reload(game.asked(policy));
        }
        for rejoin in &mut state.rejoining {
            if !known {
                rejoin.game.confirmed.push(wanted.project.clone());
            }
            if rejoin.game.fits(wanted) {
                rejoin.need = rejoin.need.max(Some(rejoin.game.asked(policy)));
            }
        }
        drop(state);
        self.changed();
    }

    /// The Dedicated Server reloaded its scripts, so its debugger must refresh.
    #[cfg(feature = "bds")]
    pub(crate) fn server_reloaded(&self) {
        for client in &lock(&self.state).clients {
            if client.origin == Origin::Server {
                client.session.tell_reload(PackReload::Scripts, "ran");
            }
        }
    }

    /// A debugger called `id` wants to debug a game, `remote` for one on
    /// another device.
    pub(crate) fn enter(self: &Arc<Self>, id: String, remote: bool) {
        {
            let mut state = lock(&self.state);
            state.unsupported = None;
            state.debuggers.insert(
                id,
                Debugger {
                    modules: Vec::new(),
                    remote,
                    seen: Instant::now(),
                    session: None,
                    offer: None,
                    asked_rejoin: false,
                },
            );
        }
        self.update_need();
        self.changed();
    }

    /// Attach the debugger `id` to a game with one of `modules`. Without one,
    /// `wait` lets it wait a moment; the caller then asks again. `rejoin` lets
    /// a game that needs it join its world again.
    pub(crate) async fn join(
        &self,
        id: &str,
        modules: Vec<String>,
        wait: bool,
        mut rejoin: Option<String>,
    ) -> Result<Join, HostError> {
        let deadline = Instant::now() + if wait { JOIN_WAIT } else { Duration::ZERO };
        let mut revision = self.revision.subscribe();
        loop {
            revision.borrow_and_update();
            let joined = self.try_join(id, &modules, rejoin.take().as_deref())?;
            if matches!(joined, Join::Attached(_))
                || !matches!(
                    tokio::time::timeout_at(deadline, revision.changed()).await,
                    Ok(Ok(()))
                )
            {
                return Ok(joined);
            }
        }
    }

    fn try_join(
        &self,
        id: &str,
        modules: &[String],
        rejoin: Option<&str>,
    ) -> Result<Join, HostError> {
        let mut link = self
            .status(&Wanted::default())
            .map_or(MinecraftLinkState::Waiting, |status| status.state);
        let mut state = lock(&self.state);
        let state = &mut *state;
        let mut debugger = state
            .debuggers
            .remove(id)
            .ok_or_else(|| invalid("Debugger session was closed"))?;
        let previous = debugger
            .offer
            .take()
            .filter(|_| debugger.present() && debugger.modules == modules);
        let rejoin = previous
            .as_ref()
            .filter(|offer| rejoin == Some(offer.token.as_str()))
            .map(|offer| offer.target.as_str());
        debugger.seen = Instant::now();
        debugger.modules = modules.to_vec();
        state.preferred = modules.to_vec();
        let remote = debugger.remote;
        let mut joined =
            attach(&mut debugger, state, rejoin).map_err(|obstacle| match &mut state.holder {
                Some(holder) if holder.snapshot.busy => {
                    link = MinecraftLinkState::PortInUse;
                    obstacle
                }
                Some(holder) => holder.hand_over(Some(modules), remote, rejoin),
                None => obstacle,
            });
        if let Err(obstacle) = &mut joined {
            if let Some(target) = obstacle.rejoin_offer.take() {
                let offer = previous
                    .filter(|offer| offer.target == target)
                    .unwrap_or_else(|| DebuggerOffer {
                        target,
                        token: uuid::Uuid::new_v4().to_string(),
                    });
                obstacle.rejoin_offer = Some(offer.token.clone());
                debugger.offer = Some(offer);
            }
        }
        state.debuggers.insert(id.to_owned(), debugger);
        if let Err(obstacle) = &joined {
            if let Some(error) = state.unsupported.take() {
                return Err(error);
            }
            if obstacle.multiple {
                return Err(invalid("Several worlds are connected to the other Salp process. Leave only the one you want to debug open."));
            }
            if obstacle.needs_update {
                return Err(invalid("Update the other Salp app or salp dev before moving a live Minecraft connection."));
            }
            if obstacle.needs_restart {
                return Err(invalid(
                    "The Dedicated Server debugs another of its packs. Restart the server, then start debugging again.",
                ));
            }
        }
        Ok(match joined {
            Ok(session) => Join::Attached(session),
            Err(Obstacle {
                loaded_packs,
                rejoin_offer,
                ..
            }) => Join::Waiting {
                link,
                loaded_packs,
                rejoin_offer,
            },
        })
    }

    /// The game the debugger `id` is attached to, or was until it disconnected.
    pub(crate) fn session(&self, id: &str) -> Result<Arc<Session>, HostError> {
        let mut state = lock(&self.state);
        let debugger = state
            .debuggers
            .get_mut(id)
            .ok_or_else(|| invalid("Unknown debugger session"))?;
        debugger.seen = Instant::now();
        debugger
            .session
            .clone()
            .ok_or_else(|| invalid("Minecraft is not connected yet"))
    }

    /// The debugger `id` stops. Pass the game it leaves to [`Self::release`].
    pub(crate) fn leave(self: &Arc<Self>, id: &str) -> Option<Arc<Session>> {
        let debugger = lock(&self.state).debuggers.remove(id);
        self.update_need();
        self.changed();
        debugger
            .and_then(|debugger| debugger.session)
            .filter(|session| session.connected())
    }

    /// Let a game its debugger left play on, still connected.
    pub(crate) async fn release(&self, session: &Arc<Session>) {
        session.unfollow().await;
        self.settle(session).await;
    }

    #[cfg(test)]
    pub(crate) fn known_port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }
    #[cfg(test)]
    pub(crate) fn needed(&self) -> bool {
        self.need.borrow().listen
    }
    #[cfg(test)]
    pub(crate) async fn test_port(self: &Arc<Self>) -> u16 {
        self.start();
        loop {
            let port = self.port.load(Ordering::Relaxed);
            if port != 0 {
                return port;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

impl Holder {
    /// A refusal is final for this state. A new owner or world must be
    /// considered afresh, including an idle port which can now be taken.
    fn update(&mut self, snapshot: Snapshot) {
        if self.snapshot.busy != snapshot.busy
            || self.snapshot.world != snapshot.world
            || self.snapshot.games.len() != snapshot.games.len()
            || self.snapshot.rejoining != snapshot.rejoining
            || (snapshot.world.is_none() && self.snapshot.games != snapshot.games)
        {
            self.requested = None;
            self.offer = None;
        }
        self.snapshot = snapshot;
    }

    /// Performance accepts worlds without scripts. A local debugger requires
    /// a matching pack. Both need the same listener, even for another device.
    fn hand_over(
        &mut self,
        modules: Option<&[String]>,
        remote: bool,
        consent: Option<&str>,
    ) -> Obstacle {
        let games = &self.snapshot.games;
        let open = !games.is_empty();
        let matches = modules.is_none_or(|modules| {
            games.iter().any(|game| {
                game.modules
                    .iter()
                    .any(|module| modules.is_empty() || listed(modules, module))
            })
        });
        if open && !remote && !matches {
            return Obstacle {
                loaded_packs: Some(games[0].plugins()),
                ..Obstacle::default()
            };
        }
        if games.len() > 1 {
            return Obstacle {
                multiple: true,
                ..Obstacle::default()
            };
        }
        if open && self.snapshot.world.is_none() {
            return Obstacle {
                needs_update: true,
                ..Obstacle::default()
            };
        }
        if self.requested.is_none() && !self.snapshot.rejoining {
            if open && (consent.is_none() || consent != self.offer.as_deref()) {
                let offer = self
                    .offer
                    .get_or_insert_with(|| uuid::Uuid::new_v4().to_string());
                return Obstacle {
                    rejoin_offer: Some(offer.clone()),
                    ..Obstacle::default()
                };
            }
            let _ = self.ask.send(Ask::Yield {
                rejoin: open,
                world: self.snapshot.world.clone(),
            });
            self.requested = Some(open);
            self.offer = None;
        }
        Obstacle::default()
    }

    fn performance(&mut self, remote: bool, consent: Option<&str>) -> Option<MinecraftHandover> {
        if self.snapshot.busy {
            return Some(MinecraftHandover::Busy);
        }
        if self.snapshot.rejoining || self.requested == Some(true) {
            return Some(MinecraftHandover::Rejoining);
        }
        if self.snapshot.games.iter().any(|game| game.locked) {
            return remote.then_some(MinecraftHandover::UnlockLocal);
        }
        let obstacle = self.hand_over(None, remote, consent);
        if obstacle.multiple {
            return Some(MinecraftHandover::Multiple);
        }
        if obstacle.needs_update {
            return Some(MinecraftHandover::UpdateRequired);
        }
        if let Some(offer) = obstacle.rejoin_offer {
            return Some(MinecraftHandover::Rejoin { offer });
        }
        (self.requested == Some(true)).then_some(MinecraftHandover::Rejoining)
    }
}

/// Attach `debugger` to a game, or tell what keeps it from that.
fn attach(
    debugger: &mut Debugger,
    state: &mut State,
    rejoin: Option<&str>,
) -> Result<Arc<Session>, Obstacle> {
    if let Some(session) = debugger.session.as_ref().filter(|held| held.connected()) {
        return Ok(session.clone());
    }
    let modules = &debugger.modules;
    let mut games: Vec<_> = state
        .clients
        .iter()
        .map(|client| &client.session)
        .filter(|session| session.connected() && (debugger.remote || session.loopback))
        .filter(|session| {
            !state.debuggers.values().any(|other| {
                other.present()
                    && other
                        .session
                        .as_ref()
                        .is_some_and(|held| Arc::ptr_eq(held, session))
            })
        })
        .collect();
    // Who asks for another device doesn't mean the game on this computer.
    // The Dedicated Server comes last, as it can't join its world again.
    games.sort_by_key(|session| (session.loopback, session.is_server()));
    let Some(first) = games.first() else {
        return Err(Obstacle::default());
    };
    let loaded_packs = first.plugins.clone();
    games.retain(|session| loads(session, modules));
    let ready = games.iter().find(|session| {
        !session.configured()
            || session
                .target()
                .is_some_and(|target| modules.is_empty() || listed(modules, &target))
    });
    match (ready, games.first()) {
        (Some(session), _) => {
            let session = Arc::clone(session);
            // Whoever held it before is gone.
            for other in state.debuggers.values_mut() {
                other.session.take_if(|held| Arc::ptr_eq(held, &session));
            }
            session.follow();
            debugger.session = Some(session.clone());
            debugger.asked_rejoin = false;
            Ok(session)
        }
        // A connection debugs one pack for good; joining the world again opens another.
        (None, Some(session)) if session.is_server() => Err(Obstacle {
            needs_restart: true,
            ..Obstacle::default()
        }),
        (None, Some(session)) => {
            // Offered again when Minecraft waits with it.
            debugger.asked_rejoin &= !session.waits();
            if rejoin == Some(session.world.as_str())
                && !std::mem::replace(&mut debugger.asked_rejoin, true)
            {
                session.ask_reload(PackReload::Packs);
            }
            Err(Obstacle {
                rejoin_offer: (!debugger.asked_rejoin).then(|| session.world.clone()),
                ..Obstacle::default()
            })
        }
        (None, None) => Err(Obstacle {
            loaded_packs: Some(loaded_packs),
            ..Obstacle::default()
        }),
    }
}

/// Whether the Dedicated Server this process runs opened `session`.
#[cfg(feature = "bds")]
async fn is_server(session: &Session) -> bool {
    let peer = session.peer;
    let Some(manager) = salp_bds::BdsManager::process_started() else {
        return false;
    };
    tokio::task::spawn_blocking(move || manager.opened(peer))
        .await
        .unwrap_or(false)
}
#[cfg(not(feature = "bds"))]
async fn is_server(_: &Session) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stale_or_busy_yields_are_refused_at_the_holder() {
        let link = MinecraftLink::new(0, None);
        let ask = || Ask::Yield {
            rejoin: false,
            world: Some("first".into()),
        };
        lock(&link.state).world = Some("replacement".into());
        assert!(!link.answer(ask()).await);
        lock(&link.state).world = Some("first".into());
        link.watch(Some(false));
        assert!(!link.answer(ask()).await);
        link.enter("debug".into(), false);
        link.unwatch();
        assert!(!link.answer(ask()).await);
        link.leave("debug");
        assert!(
            !link
                .answer(Ask::Yield {
                    rejoin: true,
                    world: None
                })
                .await
        );
        assert!(link.answer(ask()).await);
    }

    #[tokio::test]
    async fn abandoned_performance_releases_priority_and_stops_listening() {
        let link = MinecraftLink::new(0, None);
        link.watch(Some(true));
        let mut snapshots = link.snapshot.subscribe();
        assert!(snapshots.borrow().busy);
        lock(&link.state).watch_until = Some(Instant::now() + Duration::from_millis(50));
        let _ = tokio::time::timeout(Duration::from_secs(2), snapshots.wait_for(|s| !s.busy))
            .await
            .unwrap()
            .unwrap();
        assert!(!link.needed());
    }

    #[test]
    fn old_holders_cannot_accept_consent_for_a_live_world() {
        let (ask, mut requests) = mpsc::unbounded_channel();
        let snapshot = serde_json::from_value(serde_json::json!({
            "games": [{"packs":["one"],"modules":["one"],"confirmed":[], "paused":false, "locked":false}],
            "debugging": false, "wrong_passcode": false
        })).unwrap();
        let mut holder = Holder {
            ask,
            snapshot,
            requested: None,
            offer: None,
        };
        assert!(matches!(
            holder.performance(false, None),
            Some(MinecraftHandover::UpdateRequired)
        ));
        assert!(
            holder
                .hand_over(Some(&[]), false, Some("stale"))
                .needs_update
        );
        assert!(requests.try_recv().is_err());
    }

    #[test]
    fn only_one_request_for_an_idle_holder_until_ownership_changes() {
        let (ask, mut requests) = mpsc::unbounded_channel();
        let idle: Snapshot = serde_json::from_value(serde_json::json!({
            "games": [], "debugging": false, "wrong_passcode": false
        }))
        .unwrap();
        let mut holder = Holder {
            ask,
            snapshot: idle.clone(),
            requested: None,
            offer: None,
        };
        for _ in 0..3 {
            assert!(holder.performance(false, None).is_none());
            holder.update(idle.clone());
        }
        assert!(matches!(
            requests.try_recv(),
            Ok(Ask::Yield { rejoin: false, .. })
        ));
        assert!(requests.try_recv().is_err());
        holder.update(Snapshot {
            busy: true,
            ..idle.clone()
        });
        assert!(matches!(
            holder.performance(false, None),
            Some(MinecraftHandover::Busy)
        ));
        assert!(requests.try_recv().is_err());
        holder.update(idle);
        holder.performance(false, None);
        assert!(matches!(
            requests.try_recv(),
            Ok(Ask::Yield { rejoin: false, .. })
        ));
    }
}
