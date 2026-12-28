//! The one connection between this process and the Minecraft games on this
//! computer, over the script debugger's protocol. Live reload runs its commands
//! here and the debugger joins it, so a game attaches once and keeps both.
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

use salp_protocol::{ErrorCode, HostError, MinecraftLinkState, PackReload, ReloadPolicy};
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use crate::debugger::connection::{FindWorld, Session, World};
use crate::error::invalid;

const RETRY: Duration = Duration::from_secs(2);
/// How long a joining debugger may hold a world to set its breakpoints.
const SETUP_LIMIT: Duration = Duration::from_secs(15);
/// How long one join waits for Minecraft before it answers.
const JOIN_WAIT: Duration = Duration::from_secs(1);
/// A debugger that didn't ask for this long is gone, such as after its window
/// was reloaded, and holds nothing back any more.
const ABSENT: Duration = Duration::from_secs(10);
/// How long a game that left to load its packs again counts as connected.
const REJOIN_WAIT: Duration = Duration::from_secs(90);
const fn times(real: u64, test: u64) -> Duration {
    Duration::from_millis(if cfg!(test) { test } else { real })
}
/// How often to look at a world that Minecraft closes or opens.
const LOOK: Duration = times(250, 5);
/// A world whose folder hasn't changed for this long is saved.
const SAVED: Duration = times(1_000, 20);
/// How long a world may take to save.
const SAVE_LIMIT: Duration = times(30_000, 500);
/// Minecraft starts to open the world this soon after its link, or ignored it.
/// Where it took long to leave the world, it gets half as long again as that.
const ANSWER: Duration = times(5_000, 200);
const ANSWER_LIMIT: Duration = Duration::from_secs(30);
/// How often to ask Minecraft to open the world again.
const LINKS: usize = 3;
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
    /// The user must load the packs again.
    pub(crate) refused: bool,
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
    refused: bool,
    stale: Option<PackReload>,
    /// The reload that was asked for and still waits.
    #[serde(default)]
    pending: Option<PackReload>,
    #[serde(default)]
    can_leave: bool,
}

impl Game {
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
    /// A debugger uses the connection, so it can't move to another process.
    debugging: bool,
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
    /// Give up the port, for a debugger there. `rejoin` sends connected games
    /// into their worlds again, so they connect to the other process.
    Yield {
        rejoin: bool,
    },
}

/// Who needs the port.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Need {
    listen: bool,
    /// A debugger waits for a game on another device.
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
    /// Counts how often this process gave up the port.
    yields: watch::Sender<u64>,
    /// The games connected here.
    snapshot: watch::Sender<Snapshot>,
    reported: Mutex<Reported>,
    find_world: OnceLock<FindWorld>,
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
    /// Games that left to load their packs again and connect again soon.
    rejoining: Vec<Rejoin>,
    debuggers: HashMap<String, Debugger>,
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

struct Holder {
    snapshot: Snapshot,
    ask: mpsc::UnboundedSender<Ask>,
    /// It was asked to give up the port and to send its games here.
    asked_yield: bool,
    asked_games: bool,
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
            refused: session.refused(),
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
    /// Another device; it can only be debugged.
    Device,
}

struct Rejoin {
    until: Instant,
    game: Game,
    /// What builds needed while the game was away. The world loads those from
    /// before Salp opens it; it may have read its packs before later ones.
    need: Option<PackReload>,
    /// The world Salp opens again.
    world: Option<Arc<dyn World>>,
}

impl Rejoin {
    fn returns_to(&self, world: &Arc<dyn World>) -> bool {
        self.world
            .as_ref()
            .is_some_and(|left| Arc::ptr_eq(left, world))
    }
}

async fn trace(world: &Arc<dyn World>) -> u64 {
    let world = world.clone();
    let trace = tokio::task::spawn_blocking(move || world.trace()).await;
    trace.unwrap_or_default()
}

struct Debugger {
    /// Script modules it can debug.
    modules: Vec<String>,
    remote: bool,
    seen: Instant,
    /// Kept after it disconnects, so its last events can be read.
    session: Option<Arc<Session>>,
    /// It already sent the game into its world again for another pack.
    asked_rejoin: bool,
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
        loaded_packs: Option<Vec<String>>,
        /// A game has them, but must join its world again first.
        needs_rejoin: bool,
    },
}

/// Why a debugger can't attach yet.
#[derive(Default)]
struct Obstacle {
    loaded_packs: Option<Vec<String>>,
    needs_rejoin: bool,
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
            yields: watch::channel(0).0,
            snapshot: watch::channel(Snapshot::default()).0,
            reported: Mutex::default(),
            find_world: OnceLock::new(),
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
                link.rejoin_with(crate::live_reload::find_world());
                link
            })
            .clone()
    }

    /// Load packs again through the world `find` finds.
    pub(crate) fn rejoin_with(&self, find: FindWorld) {
        let _ = self.find_world.set(find);
    }

    /// The world of the only game here. With several, Salp can't tell which
    /// one has it open.
    fn find_world(&self) -> Option<Arc<dyn World>> {
        let find = self.find_world.get()?;
        (self.connected_games() == 1).then(|| find())?
    }
    fn connected_games(&self) -> usize {
        let state = lock(&self.state);
        let games = state
            .clients
            .iter()
            .filter(|client| client.origin == Origin::Game && client.session.connected());
        games.count()
    }

    /// Minecraft left `world` because Salp asked, `took` after that; take it back
    /// there. Its link does nothing before the menu shows, and would leave a world
    /// that is open. So once anything in the world's folder shows that Minecraft
    /// opens it, the link isn't followed again, even if the world never connects:
    /// it may be one that the user connected by hand, or connect to another process.
    async fn return_to(self: Arc<Self>, world: Arc<dyn World>, took: Duration) {
        // Another link would leave the world that a slow PC is about to open.
        let answer = (took * 3 / 2).clamp(ANSWER, ANSWER_LIMIT);
        let left = Instant::now();
        let mut seen = trace(&world).await;
        let mut still = Instant::now();
        while still.elapsed() < SAVED && left.elapsed() < SAVE_LIMIT {
            tokio::time::sleep(LOOK).await;
            if self.connected_games() > 0 {
                return;
            }
            let now = trace(&world).await;
            if now != seen {
                seen = now;
                still = Instant::now();
            }
        }
        for _ in 0..LINKS {
            for rejoin in &mut lock(&self.state).rejoining {
                if rejoin.returns_to(&world) {
                    rejoin.need = None;
                    rejoin.game.stale = None;
                    rejoin.until = Instant::now() + REJOIN_WAIT;
                }
            }
            self.expire_rejoins();
            let link = world.clone();
            let _ = tokio::task::spawn_blocking(move || link.load()).await;
            let since = Instant::now();
            while since.elapsed() < answer {
                tokio::time::sleep(LOOK).await;
                if self.connected_games() > 0 || trace(&world).await != seen {
                    return;
                }
            }
        }
        for rejoin in &mut lock(&self.state).rejoining {
            if rejoin.returns_to(&world) {
                rejoin.game.refused = true;
                rejoin.until = Instant::now() + REJOIN_WAIT;
            }
        }
        self.expire_rejoins();
        self.changed();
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
                listen: state.wanted || state.followers > 0 || !state.debuggers.is_empty(),
                remote: state.debuggers.values().any(|debugger| debugger.remote),
            }
        };
        self.need
            .send_if_modified(|current| std::mem::replace(current, need) != need);
        if need.listen && !self.started.swap(true, Ordering::AcqRel) {
            tokio::spawn(self.clone().run());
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
            refused: fitting.iter().any(|game| game.refused),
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
                debugging: state.debuggers.values().any(Debugger::present),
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
                self.follow(holder, &mut need).await;
                continue;
            }
            // Other devices only while a debugger waits for one.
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
                tokio::time::sleep(YIELD_WAIT).await;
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
        let mut yields = self.yields.subscribe();
        lock(&self.state).yielded = false;
        loop {
            tokio::select! {
                _ = need.changed() => {
                    if *need.borrow_and_update() != wanted {
                        return false;
                    }
                }
                _ = yields.changed() => return true,
                socket = share::accept(door.as_ref()) => {
                    if let Some(door) = &door {
                        tokio::spawn(share::serve(self.clone(), socket, door.token.clone()));
                    }
                }
                accepted = accept() => match accepted {
                    Ok((socket, _)) => {
                        tokio::spawn(self.clone().serve(socket));
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                },
            }
        }
    }

    /// Use the process that holds the port until it goes or nothing needs it.
    async fn follow(
        self: &Arc<Self>,
        connection: share::Connection,
        need: &mut watch::Receiver<Need>,
    ) {
        let (ask, asks) = mpsc::unbounded_channel();
        let told = |snapshot| {
            let mut state = lock(&self.state);
            state.port_in_use = false;
            match &mut state.holder {
                Some(holder) => holder.snapshot = snapshot,
                none => {
                    *none = Some(Holder {
                        snapshot,
                        ask: ask.clone(),
                        asked_yield: false,
                        asked_games: false,
                    });
                }
            }
            drop(state);
            self.changed();
        };
        tokio::select! {
            () = connection.follow(asks, told) => {}
            _ = need.wait_for(|need| !need.listen) => {}
        }
        let rejoining = {
            let mut state = lock(&self.state);
            let left = state.holder.take().filter(|holder| holder.asked_games);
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
                    world: None,
                });
            }
            rejoining
        };
        if rejoining {
            self.expire_rejoins();
        }
        self.changed();
    }

    /// Say so when a game that left just now didn't come back in time.
    fn expire_rejoins(self: &Arc<Self>) {
        let link = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(REJOIN_WAIT).await;
            link.changed();
        });
    }

    async fn serve(self: Arc<Self>, socket: TcpStream) {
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
        session.rejoin_with(Arc::new(move || link.upgrade()?.find_world()));
        let origin = if is_server(&session).await {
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
        if awaited {
            self.changed();
            let _ = tokio::time::timeout(SETUP_LIMIT, session.started()).await;
        }
        self.settle(&session).await;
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
        let rejoin = session.rejoin().filter(|_| origin == Origin::Game);
        let world = rejoin.and_then(|_| session.left_world());
        {
            let mut state = lock(&self.state);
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
            if let (Some(need), true) = (rejoin, here) {
                state.rejoining.push(Rejoin {
                    until: Instant::now() + REJOIN_WAIT,
                    game: Game {
                        packs: names(session),
                        modules: modules(session),
                        confirmed: client.map(|client| client.confirmed).unwrap_or_default(),
                        locked: false,
                        paused: false,
                        refused: false,
                        stale: None,
                        pending: None,
                        can_leave: false,
                    },
                    need,
                    world: world.as_ref().map(|(world, _)| world.clone()),
                });
            } else if session.passcode_rejected() {
                state.passcodes.remove(&passcode_key(session));
            }
        }
        if rejoin.is_some() {
            self.expire_rejoins();
            if let Some((world, took)) = world {
                let link = self.clone();
                tokio::spawn(async move { link.return_to(world, took).await });
            }
        }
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
        let state = lock(&self.state);
        let mut games = state
            .clients
            .iter()
            .filter(|client| client.origin == Origin::Game && client.session.connected());
        let game = games.next()?;
        games.next().is_none().then(|| game.session.clone())
    }

    fn pass_on(&self, ask: Ask) {
        if let Some(holder) = &lock(&self.state).holder {
            let _ = holder.ask.send(ask);
        }
    }

    /// Do what this or another process asked with the games connected here.
    async fn answer(&self, ask: Ask) {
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
            Ask::Yield { rejoin } => {
                {
                    let mut state = lock(&self.state);
                    let used = state.debuggers.values().any(Debugger::present);
                    if used || (!rejoin && !Self::own_games(&state).is_empty()) {
                        return;
                    }
                    for client in &state.clients {
                        if client.origin == Origin::Game {
                            client.session.ask_reload(PackReload::Packs);
                        }
                    }
                    state.rejoining.clear();
                    state.yielded = true;
                }
                self.yields.send_modify(|yields| *yields += 1);
            }
        }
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
                // The user opens a refused one, with this build in it.
                if rejoin.game.fits(wanted) && !rejoin.game.refused {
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
        rejoin: bool,
    ) -> Result<Join, HostError> {
        let deadline = Instant::now() + if wait { JOIN_WAIT } else { Duration::ZERO };
        let mut revision = self.revision.subscribe();
        loop {
            revision.borrow_and_update();
            let joined = self.try_join(id, &modules, rejoin)?;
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

    fn try_join(&self, id: &str, modules: &[String], rejoin: bool) -> Result<Join, HostError> {
        let mut link = self
            .status(&Wanted::default())
            .map_or(MinecraftLinkState::Waiting, |status| status.state);
        let mut state = lock(&self.state);
        let state = &mut *state;
        let mut debugger = state
            .debuggers
            .remove(id)
            .ok_or_else(|| invalid("Debugger session was closed"))?;
        debugger.seen = Instant::now();
        debugger.modules = modules.to_vec();
        state.preferred = modules.to_vec();
        let remote = debugger.remote;
        let joined =
            attach(&mut debugger, state, rejoin).map_err(|obstacle| match &mut state.holder {
                Some(holder) if holder.snapshot.debugging => {
                    link = MinecraftLinkState::PortInUse;
                    obstacle
                }
                Some(holder) => holder.hand_over(modules, remote, rejoin),
                None => obstacle,
            });
        state.debuggers.insert(id.to_owned(), debugger);
        if joined.is_err() {
            if let Some(error) = state.unsupported.take() {
                return Err(error);
            }
        }
        Ok(match joined {
            Ok(session) => Join::Attached(session),
            Err(Obstacle {
                loaded_packs,
                needs_rejoin,
            }) => Join::Waiting {
                link,
                loaded_packs,
                needs_rejoin,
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
    /// Debugging needs the port here, so ask the process that holds it. Its
    /// games come along only by joining their worlds again, which takes `rejoin`.
    /// A game on another device (`remote`) can't reach that process, whatever the
    /// games there have loaded.
    fn hand_over(&mut self, modules: &[String], remote: bool, rejoin: bool) -> Obstacle {
        let games = &self.snapshot.games;
        let loaded = !games.is_empty() && remote
            || games.iter().any(|game| {
                game.modules
                    .iter()
                    .any(|module| modules.is_empty() || listed(modules, module))
            });
        if games.is_empty() {
            if !std::mem::replace(&mut self.asked_yield, true) {
                let _ = self.ask.send(Ask::Yield { rejoin: false });
            }
        } else if !loaded {
            return Obstacle {
                loaded_packs: Some(games[0].packs.clone()),
                needs_rejoin: false,
            };
        } else if rejoin && !std::mem::replace(&mut self.asked_games, true) {
            let _ = self.ask.send(Ask::Yield { rejoin: true });
        }
        Obstacle {
            loaded_packs: None,
            needs_rejoin: loaded && !self.asked_games,
        }
    }
}

/// Attach `debugger` to a game, or tell what keeps it from that.
fn attach(
    debugger: &mut Debugger,
    state: &mut State,
    rejoin: bool,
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
    games.sort_by_key(|session| session.loopback);
    let Some(first) = games.first() else {
        return Err(Obstacle::default());
    };
    let loaded_packs = names(first);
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
        (None, Some(session)) => {
            // Offered again when Minecraft ignored it.
            debugger.asked_rejoin &= !session.refused();
            if rejoin && !std::mem::replace(&mut debugger.asked_rejoin, true) {
                session.ask_reload(PackReload::Packs);
            }
            Err(Obstacle {
                loaded_packs: None,
                needs_rejoin: !debugger.asked_rejoin,
            })
        }
        (None, None) => Err(Obstacle {
            loaded_packs: Some(loaded_packs),
            needs_rejoin: false,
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
