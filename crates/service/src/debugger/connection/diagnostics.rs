//! Diagnostics use the same socket, but never occupy a debugger event slot.
//! Keep the one-shot schema for a panel opened after the handshake. The reader
//! moves raw frames here so decoding large tables never blocks a response.
use super::{
    invalid, json, Arc, AtomicBool, AtomicU32, BTreeMap, Duration, HostError, Instant, Mutex,
    Ordering, Session, VecDeque,
};
use salp_protocol::{DebuggerResponse, RawJson};

#[derive(Default)]
pub(super) struct Samples {
    pub(super) enabled: AtomicBool,
    schema: Mutex<Schema>,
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
            return;
        }
        let mut frames = self.frames.lock().unwrap();
        if !self.enabled.load(Ordering::Acquire) {
            return;
        }
        // Retain at most a short burst, including when a collector emits huge tables.
        while frames.bodies.len() >= 32 || frames.bytes + body.len() > super::MAX_FRAME {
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
    expires: Option<Instant>,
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
        let samples = &self.inbox.samples;
        samples.enabled.store(false, Ordering::Release);
        {
            let mut queue = samples.frames.lock().unwrap();
            queue.bodies.clear();
            queue.bytes = 0;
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
        samples
            .enabled
            .store(next.values().any(|on| *on), Ordering::Release);
        sub.collectors = next;
        Ok(())
    }

    pub(in crate::debugger) async fn diagnostics(
        self: &Arc<Self>,
        collectors: Option<BTreeMap<String, bool>>,
        known_connection: Option<u32>,
    ) -> Result<DebuggerResponse, HostError> {
        let mut sub = self.subscription.lock().await;
        let open = collectors.is_some();
        let names = collectors.unwrap_or_default();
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
                    let _ = game.switch_collectors(&mut sub, BTreeMap::new()).await;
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
            connection,
            schema: schema.map(raw).transpose()?,
            frames,
        })
    }
}
