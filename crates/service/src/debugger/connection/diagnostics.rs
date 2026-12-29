//! Diagnostics use the same socket, but never occupy a debugger event slot.
//! Keep the one-shot schema for a panel opened after the handshake. The reader
//! moves raw frames here so decoding large tables never blocks a response.
//! While nobody watches, [`Session::record`] keeps the charts' last two minutes
//! the same way: unread, so that costs one copy out of the socket per tick.
use super::{
    invalid, json, Arc, AtomicBool, AtomicU32, BTreeMap, Duration, HostError, Instant, Mutex,
    Ordering, Session, VecDeque,
};
use salp_protocol::{DebuggerResponse, RawJson};
use serde::Deserialize;
use tokio::sync::Notify;

/// As many ticks as a chart shows.
const HISTORY: usize = 2_400;
const HISTORY_BYTES: usize = 16 * 1024 * 1024;
/// What has a history before a schema says so. Tables only show their last state.
const CHARTS: [&str; 8] = [
    "entities",
    "chunks",
    "server_tick_timings",
    "commands",
    "app_memory",
    "runtime_memory",
    "packets",
    "client_frame_timings",
];

#[derive(Default)]
pub(super) struct Samples {
    pub(super) enabled: AtomicBool,
    schema: Mutex<Schema>,
    described: Notify,
    frames: Mutex<Queue>,
}
#[derive(Default)]
struct Schema {
    revision: Option<u32>,
    body: Option<Vec<u8>>,
}
#[derive(Default)]
struct Queue {
    bytes: usize,
    bodies: VecDeque<Vec<u8>>,
}
impl Samples {
    pub(super) fn store(&self, schema: bool, body: Vec<u8>) {
        if schema {
            *self.schema.lock().unwrap() = Schema {
                revision: None,
                body: Some(body),
            };
            self.described.notify_one();
            return;
        }
        let mut frames = self.frames.lock().unwrap();
        if !self.enabled.load(Ordering::Acquire) {
            return;
        }
        while frames.bodies.len() >= HISTORY || frames.bytes + body.len() > HISTORY_BYTES {
            if let Some(old) = frames.bodies.pop_front() {
                frames.bytes -= old.len();
            } else {
                return;
            }
        }
        frames.bytes += body.len();
        frames.bodies.push_back(body);
    }
}
static NEXT: AtomicU32 = AtomicU32::new(1);
#[derive(Default)]
pub(super) struct Subscription {
    spare: VecDeque<Vec<u8>>,
    collectors: BTreeMap<String, bool>,
    /// What to collect while nobody watches.
    recorded: BTreeMap<String, bool>,
    expires: Option<Instant>,
}

/// The collectors of everything that `schema` shows as a chart.
fn charts(schema: Option<&[u8]>) -> BTreeMap<String, bool> {
    #[derive(Deserialize)]
    struct Message {
        event: Event,
    }
    #[derive(Deserialize)]
    struct Event {
        #[serde(default)]
        descriptors: Vec<serde_json::Value>,
    }
    let described: BTreeMap<_, _> = schema
        .and_then(|schema| serde_json::from_slice::<Message>(schema).ok())
        .into_iter()
        .flat_map(|message| message.event.descriptors)
        .take(128)
        .filter_map(|view| {
            let name = view["stat_group_id"].as_str()?;
            let table = view["display_type"].as_str()?.ends_with("table");
            (!table && !name.is_empty() && name.len() <= 512).then(|| (name.to_owned(), true))
        })
        .collect();
    if described.is_empty() {
        return CHARTS.map(|name| (name.to_owned(), true)).into();
    }
    described
}

fn raw(body: Vec<u8>) -> Result<RawJson, HostError> {
    serde_json::value::RawValue::from_string(String::from_utf8(body).map_err(invalid)?)
        .map(RawJson)
        .map_err(invalid)
}

impl Session {
    async fn switch_collectors(
        &self,
        sub: &mut Subscription,
        next: BTreeMap<String, bool>,
    ) -> Result<(), HostError> {
        if sub.collectors == next {
            return Ok(());
        }
        if self.version >= 11 {
            for active in [false, true] {
                let mut names: Vec<_> = next
                    .iter()
                    .filter_map(|(name, state)| {
                        (*state == active && sub.collectors.get(name) != Some(state))
                            .then_some(name)
                    })
                    .collect();
                if !active {
                    names.extend(sub.collectors.iter().filter_map(|(name, was_on)| {
                        (*was_on && !next.contains_key(name)).then_some(name)
                    }));
                }
                if !names.is_empty() {
                    self.notify(json!({"type":"diagnostics-set-active","collector_names":names,"active":active})).await?;
                }
            }
        }
        let samples = &self.inbox.samples;
        let active = next.values().any(|on| *on);
        samples.enabled.store(active, Ordering::Release);
        if !active {
            let mut queue = samples.frames.lock().unwrap();
            queue.bodies.clear();
            queue.bytes = 0;
        }
        sub.collectors = next;
        Ok(())
    }

    /// Keep what the charts show until someone watches, so that a lag spike can
    /// still be looked at afterwards.
    pub(crate) fn record(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let samples = self.inbox.samples.clone();
        let mut flow = self.inbox.flow.subscribe();
        tokio::spawn(async move {
            let started = flow
                .wait_for(|flow| !flow.connected || flow.phase != super::Phase::Starting)
                .await
                .is_ok();
            if !started {
                return;
            }
            loop {
                {
                    let Some(game) = weak.upgrade().filter(|game| game.connected()) else {
                        return;
                    };
                    let recorded = charts(samples.schema.lock().unwrap().body.as_deref());
                    let mut sub = game.subscription.lock().await;
                    sub.recorded = recorded.clone();
                    // Who watches decides; this applies once they stop.
                    if sub.expires.is_none() {
                        let _ = game.switch_collectors(&mut sub, recorded).await;
                    }
                }
                tokio::select! {
                    () = samples.described.notified() => {}
                    _ = flow.wait_for(|flow| !flow.connected) => return,
                }
            }
        });
    }

    pub(in crate::debugger) async fn diagnostics(
        self: &Arc<Self>,
        collectors: Option<BTreeMap<String, bool>>,
        known_connection: Option<u32>,
    ) -> Result<DebuggerResponse, HostError> {
        let mut sub = self.subscription.lock().await;
        let open = collectors.is_some();
        let names = collectors.unwrap_or_else(|| sub.recorded.clone());
        if names.len() > 256 || names.keys().any(|name| name.len() > 512) {
            return Err(invalid("Invalid diagnostics collectors"));
        }
        self.switch_collectors(&mut sub, names).await?;
        // A window can disappear without sending a final unsubscribe.
        if open
            && sub
                .expires
                .replace(Instant::now() + Duration::from_secs(5))
                .is_none()
        {
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    let Some(game) = weak.upgrade() else { return };
                    let mut sub = game.subscription.lock().await;
                    if sub.expires.is_some_and(|until| until > Instant::now()) {
                        continue;
                    }
                    sub.expires = None;
                    let recorded = sub.recorded.clone();
                    let _ = game.switch_collectors(&mut sub, recorded).await;
                    return;
                }
            });
        }
        let samples = &self.inbox.samples;
        let (connection, schema) = {
            let mut schema = samples.schema.lock().unwrap();
            let revision = Some(
                *schema
                    .revision
                    .get_or_insert_with(|| NEXT.fetch_add(1, Ordering::Relaxed)),
            );
            (
                revision,
                if open && known_connection != revision {
                    schema.body.clone()
                } else {
                    None
                },
            )
        };
        // What was recorded stays for the next one who watches.
        if !open {
            return Ok(DebuggerResponse::Diagnostics {
                handover: None,
                connection,
                schema: None,
                frames: Vec::new(),
            });
        }
        // Alternate two queues so the reader keeps its allocation while the
        // host validates the previous batch outside the reader lock.
        {
            let mut queue = samples.frames.lock().unwrap();
            std::mem::swap(&mut sub.spare, &mut queue.bodies);
            queue.bytes = 0;
        }
        let mut frames = Vec::with_capacity(sub.spare.len());
        for body in sub.spare.drain(..) {
            frames.push(raw(body)?);
        }
        Ok(DebuggerResponse::Diagnostics {
            handover: None,
            connection,
            schema: schema.map(raw).transpose()?,
            frames,
        })
    }
}
