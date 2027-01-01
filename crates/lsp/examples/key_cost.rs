//! What one key costs in a real-sized entity, for each kind of key.
//!
//! ```sh
//! SALP_BEDROCK_DATA=target/bedrock-data/salp-bedrock-0.1.0.bin \
//!   cargo run --locked --release -p salp_lsp --example key_cost
//! ```
//!
//! Each round types one key, asks for the menu and the hover at the caret,
//! finds the problems of the text, then takes the key back and finds them
//! again. On Apple Silicon it counts instructions, which other work on the
//! machine hardly changes, and fails when a step needs more than its limit:
//! a layer that reads the whole file for one key can't stay unseen.
//!
//! The entities are generated in the shape of Mojang's own: the smaller one is
//! as large as nine in ten of them, the larger one as their largest.
//! `FILE=path` types in another entity instead and `PAUSE=80` waits that many
//! milliseconds before each key, as people do; neither checks limits.
use salp_lsp::{Dispatcher, EditorMessage, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::{json, Map, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::{Duration, Instant};

struct Meter;
#[global_allocator]
static METER: Meter = Meter;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static BYTES: AtomicUsize = AtomicUsize::new(0);
// SAFETY: forwards the same pointers and layouts to System; counting does not allocate.
unsafe impl GlobalAlloc for Meter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size(), Relaxed);
        BYTES.fetch_add(layout.size(), Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(pointer, layout) }
    }
}

/// Instructions this thread has run, where the system counts them.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn instructions() -> u64 {
    extern "C" {
        fn thread_selfcounts(kind: i32, counts: *mut [u64; 2], size: usize) -> i32;
    }
    let mut counts = [0; 2];
    // SAFETY: the kind for instructions and cycles fills two u64.
    unsafe { thread_selfcounts(1, &mut counts, std::mem::size_of_val(&counts)) };
    counts[0]
}
#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
fn instructions() -> u64 {
    0
}

const STEPS: [&str; 5] = ["edit", "menu", "hover", "problems", "taken back"];
/// The keys, where they go and what they type.
const KEYS: [(&str, Place, &str); 7] = [
    ("letter in a string", Place::Text, "x"),
    ("digit in a number", Place::Number, "1"),
    ("line break", Place::Object, "\n"),
    ("quote", Place::Object, "\""),
    ("comma", Place::Object, ","),
    ("new name", Place::Object, "\"m\""),
    ("letter at 3 cursors", Place::Texts, "x"),
];
/// Thousand instructions each step may need, for the smaller and larger entity.
const LIMITS: [[[u64; 5]; 7]; 2] = [
    [
        [100, 4200, 5200, 4200, 4900],
        [100, 1100, 1500, 2000, 2200],
        [120, 1500, 1100, 2000, 2100],
        [110, 1600, 1100, 1400, 2200],
        [110, 1600, 1100, 1400, 2200],
        [110, 1700, 360, 450, 2200],
        [130, 4500, 5200, 5500, 5400],
    ],
    [
        [150, 7200, 10900, 11800, 13100],
        [150, 2800, 4300, 5500, 5900],
        [180, 3100, 3400, 5500, 5900],
        [160, 3300, 3500, 4200, 6000],
        [160, 3300, 3300, 4100, 6000],
        [160, 3400, 840, 920, 6000],
        [190, 7800, 10900, 12800, 14000],
    ],
];

#[derive(Clone, Copy, PartialEq)]
enum Place {
    Text,
    Texts,
    Number,
    Object,
}

fn object(members: impl IntoIterator<Item = (String, Value)>) -> Value {
    Value::Object(Map::from_iter(members))
}

/// An entity whose component groups and events use each other: each event has
/// this many branches, and each branch names three groups.
fn entity(groups: usize, events: usize, branches: usize) -> String {
    let filter = |value: &str| json!({"test": "is_family", "subject": "other", "value": value});
    let targets = |count: usize| -> Vec<Value> {
        (0..count)
            .map(|at| {
                json!({"filters": {"any_of": [filter("monster"), filter(["zombie", "player", "wolf"][at % 3])]},
                    "max_dist": 8 + at, "walk_speed_multiplier": 0.8, "sprint_speed_multiplier": 1.2})
            })
            .collect()
    };
    let group = |at: usize| {
        let mut group = json!({
            "minecraft:type_family": {"family": ["demo", format!("trader_{at}"), "mob"]},
            "minecraft:variant": {"value": at},
            "minecraft:home": {"home_block_list": ["minecraft:bee_nest", "minecraft:beehive", "minecraft:barrel"]},
        });
        if at.is_multiple_of(2) {
            group["minecraft:behavior.avoid_mob_type"] =
                json!({"priority": at % 9, "entity_types": targets(1)});
            group["minecraft:timer"] = json!({"looping": false, "time": [at, at + 10], "time_down_event": {"event": format!("demo:event_{}", at % events), "target": "self"}});
        } else {
            group["minecraft:environment_sensor"] = json!({"triggers": [
                {"event": format!("demo:event_{}", at % events), "filters": {"all_of": [{"test": "is_daytime", "value": true}, filter("player")]}},
                {"event": format!("demo:event_{}", (at + 1) % events), "filters": {"test": "is_variant", "operator": "!=", "value": 3}}]});
        }
        (format!("demo:group_{at}"), group)
    };
    let event = |at: usize| {
        let named = |by: usize| format!("demo:group_{}", (at * 3 + by) % groups);
        let branch = |by: usize| {
            let change = json!({"remove": {"component_groups": [named(by)]},
                "add": {"component_groups": [named(by + 1), named(by + 2)]}});
            let mut branch = json!({"weight": 10 + by, "filters": {"test": "is_variant", "subject": "self", "value": by}});
            branch
                .as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            branch
        };
        let event = match branches {
            1 => {
                json!({"remove": {"component_groups": [named(0), named(1)]}, "add": {"component_groups": [named(2), named(3)]}})
            }
            _ => json!({"sequence": [
                {"randomize": (0..branches).map(branch).collect::<Vec<_>>()},
                {"trigger": format!("demo:event_{}", (at + 1) % events)}]}),
        };
        (format!("demo:event_{at}"), event)
    };
    let source = json!({
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": {"identifier": "demo:trader", "is_spawnable": true, "is_summonable": true},
            "components": {
                "minecraft:type_family": {"family": ["trader", "mob"]},
                "minecraft:health": {"value": 20, "max": 20},
                "minecraft:movement": {"value": 0.5},
                "minecraft:navigation.walk": {"can_path_over_water": true, "can_open_doors": true},
                "minecraft:behavior.avoid_mob_type": {"priority": 2, "entity_types": targets(4)},
                "minecraft:behavior.random_stroll": {"priority": 9, "speed_multiplier": 0.6},
                "minecraft:collision_box": {"width": 0.6, "height": 1.9},
                "minecraft:physics": {}
            },
            "component_groups": object((0..groups).map(group)),
            "events": object((0..events).map(event)),
        }
    });
    serde_json::to_string_pretty(&source).unwrap() + "\n"
}

struct Session {
    server: Dispatcher,
    text: String,
    version: i32,
    id: u32,
}

const URI: &str = "file:///bench/BP/entities/open.json";

impl Session {
    fn open(text: String) -> Self {
        let mut files: Vec<_> = (0..100)
            .map(|at| WorkspaceFileEntry {
                bytes: None,
                path: format!("BP/entities/other_{at}.json"),
                source: format!(r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:other_{at}"}},"components":{{"minecraft:health":{{"value":{at}}}}}}}}}"#).into(),
            })
            .collect();
        files.push(WorkspaceFileEntry {
            bytes: None,
            path: "BP/entities/open.json".into(),
            source: text.as_str().into(),
        });
        let mut server = Dispatcher::with_workspace(WorkspaceSnapshot {
            root_uri: "file:///bench".into(),
            revision: 0,
            files,
            config_source: json!({"name": "Bench", "namespace": "demo", "targetVersion": "1.21.0",
                "packs": {"behaviorPack": "BP"}, "salp": {}})
            .to_string(),
        })
        .unwrap();
        server.handle(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"capabilities": {"textDocument": {"completion": {
            "completionItem": {"snippetSupport": true},
            "completionList": {"itemDefaults": ["commitCharacters", "editRange", "insertTextFormat"]}}}}}}));
        server.handle(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": URI, "languageId": "json", "version": 1, "text": text}}}));
        Self {
            server,
            text,
            version: 1,
            id: 1,
        }
    }

    /// The change that replaces `removed` bytes at each of `places` in turn.
    fn change(&mut self, edits: &[(usize, usize, &str)]) -> Value {
        let position = |at: usize| {
            let before = &self.text[..at];
            let line = before.rfind('\n').map_or(0, |at| at + 1);
            json!({"line": before.matches('\n').count(), "character": before[line..].encode_utf16().count()})
        };
        // Later places first, so the earlier ones stay where they are.
        let changes: Vec<_> = edits
            .iter()
            .rev()
            .map(|(at, removed, text)| json!({"range": {"start": position(*at), "end": position(at + removed)}, "text": text}))
            .collect();
        for (at, removed, text) in edits.iter().rev() {
            self.text.replace_range(*at..at + removed, text);
        }
        self.version += 1;
        json!({"jsonrpc": "2.0", "method": "textDocument/didChange",
            "params": {"textDocument": {"uri": URI, "version": self.version}, "contentChanges": changes}})
    }

    fn at_caret(&mut self, caret: usize) -> Value {
        let before = &self.text[..caret];
        let line = before.rfind('\n').map_or(0, |at| at + 1);
        self.id += 1;
        json!({"textDocument": {"uri": URI}, "position": {"line": before.matches('\n').count(), "character": before[line..].encode_utf16().count()}})
    }
}

fn after(text: &str, from: usize, anchor: &str) -> usize {
    from + text[from..]
        .find(anchor)
        .unwrap_or_else(|| panic!("no {anchor}"))
        + anchor.len()
}

fn main() {
    let pause = std::env::var("PAUSE").ok().and_then(|ms| ms.parse().ok());
    let entities = match std::env::var("FILE") {
        Ok(path) => {
            let text = std::fs::read_to_string(path).unwrap();
            vec![text.trim_start_matches('\u{feff}').to_owned()]
        }
        Err(_) => vec![entity(21, 24, 1), entity(48, 34, 3)],
    };
    let checked = pause.is_none() && entities.len() == LIMITS.len() && instructions() > 0;
    let mut failed = false;
    for (text, limits) in entities.into_iter().zip(LIMITS) {
        let before = LIVE.load(Relaxed);
        println!("{} KB", text.len().div_ceil(1000));
        let mut session = Session::open(text);
        let mut found = 0;
        println!(
            "{:>20}{}",
            "",
            STEPS.map(|step| format!("{step:>30}")).concat()
        );
        for ((name, place, typed), limits) in KEYS.into_iter().zip(limits) {
            let text = &session.text;
            let object = after(text, 0, "\"components\": {");
            let family = after(text, after(text, object, "\"minecraft:type_family\""), "[");
            let places = match place {
                Place::Object => vec![object],
                Place::Number => vec![
                    after(text, after(text, object, "\"minecraft:health\""), ": {") + {
                        let from = after(text, after(text, object, "\"minecraft:health\""), ": {");
                        text[from..].find(|c: char| c.is_ascii_digit()).unwrap()
                    },
                ],
                Place::Text => vec![after(text, family, "\"")],
                Place::Texts => {
                    let first = after(text, family, "\"");
                    let second = after(text, after(text, first, "\"test\""), "\"");
                    let third = after(text, after(text, text.len() / 2, "\"test\""), "\"");
                    vec![first, second, third]
                }
            };
            let mut samples: [Vec<(u64, u128, usize)>; 5] = Default::default();
            for _ in 0..40 {
                if let Some(pause) = pause {
                    std::thread::sleep(Duration::from_millis(pause));
                }
                let mut step = |at: usize, run: &mut dyn FnMut()| {
                    let (bytes, start, count) =
                        (BYTES.load(Relaxed), Instant::now(), instructions());
                    run();
                    let count = instructions() - count;
                    samples[at].push((
                        count,
                        start.elapsed().as_nanos(),
                        BYTES.load(Relaxed) - bytes,
                    ));
                };
                let edits: Vec<_> = places.iter().map(|at| (*at, 0, typed)).collect();
                let change = session.change(&edits);
                step(0, &mut || {
                    drop(session.server.handle_deferred_encoded(change.clone()))
                });
                // Inside the quotes of a new name.
                let caret = places[0] + typed.len() - usize::from(typed.len() > 1);
                let mut params = session.at_caret(caret);
                params["context"] = json!({"triggerKind": 1});
                let id = session.id;
                let mut menu = Some(EditorMessage::Completion {
                    id,
                    params: serde_json::from_value(params).unwrap(),
                });
                step(1, &mut || {
                    let menu = menu.take().unwrap();
                    session
                        .server
                        .handle_editor(menu)
                        .replies
                        .into_iter()
                        .for_each(|reply| drop(reply.into_editor_bytes()));
                });
                let params = session.at_caret(caret);
                let hover = json!({"jsonrpc": "2.0", "id": session.id, "method": "textDocument/hover", "params": params});
                step(2, &mut || {
                    let hover = session.server.handle_deferred_encoded(hover.clone());
                    hover
                        .into_iter()
                        .for_each(|reply| drop(reply.into_editor_bytes()));
                });
                // What a worker does once the typing pauses, on this thread.
                let settle = session.change(&[(places[0], 0, "")]);
                step(3, &mut || drop(session.server.handle(settle.clone())));
                let mut moved = 0;
                let back: Vec<_> = places
                    .iter()
                    .map(|at| {
                        moved += typed.len();
                        (at + moved - typed.len(), typed.len(), "")
                    })
                    .collect();
                let back = session.change(&back);
                let mut problems = Vec::new();
                step(4, &mut || problems = session.server.handle(back.clone()));
                found = problems
                    .iter()
                    .filter_map(|m| m.pointer("/params/diagnostics")?.as_array())
                    .map(Vec::len)
                    .sum();
            }
            print!("{name:>20}");
            for ((at, samples), limit) in samples.iter_mut().enumerate().zip(limits) {
                // The first rounds build what later ones reuse.
                samples.drain(..4);
                samples.sort_unstable();
                let (count, nanos, bytes) = samples[samples.len() / 2];
                let thousand = count.div_ceil(1000);
                print!(
                    "{thousand:>9} k {:>7.1} us {:>5} KB",
                    nanos as f64 / 1000.0,
                    bytes.div_ceil(1000)
                );
                if checked && thousand > limit {
                    failed = true;
                    eprintln!(
                        "\n{name}, {}: {thousand} k instructions, at most {limit} k allowed",
                        STEPS[at]
                    );
                }
            }
            println!();
        }
        println!(
            "{:>20}{:>9} KB held by this session, {found} problems\n",
            "",
            (LIVE.load(Relaxed) - before).div_ceil(1000)
        );
    }
    if failed {
        std::process::exit(1);
    }
}
