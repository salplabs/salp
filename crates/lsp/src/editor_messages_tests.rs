//! Reads the example messages of `tests/editor_messages`. The tests of
//! `packages/ide-runtime/src/lspBinary.ts` read the same files.

use super::*;
use serde_json::{json, Value};

pub(crate) fn examples(kind: &str) -> Vec<Value> {
    serde_json::from_str(match kind {
        "edit" => include_str!("../tests/editor_messages/edit.json"),
        "colorsRequest" => include_str!("../tests/editor_messages/colorsRequest.json"),
        "completionRequest" => include_str!("../tests/editor_messages/completionRequest.json"),
        "colorsAnswer" => include_str!("../tests/editor_messages/colorsAnswer.json"),
        "menu" => include_str!("../tests/editor_messages/menu.json"),
        _ => panic!("no examples of {kind}"),
    })
    .unwrap()
}

/// Long texts are a short one and how often it repeats.
pub(crate) fn text(part: &Value) -> String {
    let times = part["times"].as_u64().unwrap_or(1) as usize;
    part["text"].as_str().unwrap().repeat(times)
}

pub(crate) fn bytes(case: &Value) -> Vec<u8> {
    let parts = case["bytes"].as_array().unwrap().iter();
    parts
        .flat_map(|part| {
            let Some(hex) = part["hex"].as_str() else {
                return text(part).into_bytes();
            };
            let byte = |at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap();
            let once: Vec<u8> = (0..hex.len()).step_by(2).map(byte).collect();
            once.repeat(part["times"].as_u64().unwrap_or(1) as usize)
        })
        .collect()
}

/// What a command says, in the words of the examples.
fn meaning(message: &EditorMessage) -> Value {
    let place = |at: Position| [at.line, at.character];
    let span = |range: Range| [place(range.start), place(range.end)].concat();
    match message {
        EditorMessage::Rpc(value) => value.clone(),
        EditorMessage::Edit(params) => {
            let [change] = &params.content_changes[..] else {
                panic!("one change per edit")
            };
            json!({
                "version": params.text_document.version,
                "range": span(change.range.unwrap()),
                "text": change.text,
            })
        }
        EditorMessage::Colors { id, range, .. } => json!({ "id": id, "range": span(*range) }),
        EditorMessage::Completion { id, params } => {
            let context = params.context.as_ref().unwrap();
            json!({
                "id": id,
                "position": place(params.text_document_position.position),
                "trigger": context.trigger_kind,
                "character": context.trigger_character.as_deref().unwrap_or_default(),
            })
        }
    }
}

/// What to do when a message is not what its example says.
pub(crate) fn differs(case: &Value) -> String {
    format!(
        "\"{}\" differs from its example in crates/lsp/tests/editor_messages. If the layout \
         should change, change the example and `PROTOCOL_VERSION`, and run `cargo protocol`.",
        case["name"].as_str().unwrap()
    )
}

const COMMANDS: [&str; 3] = ["edit", "colorsRequest", "completionRequest"];

#[test]
fn commands_are_the_example_messages() {
    for case in COMMANDS.into_iter().flat_map(examples) {
        let message =
            EditorMessage::decode(&bytes(&case)).unwrap_or_else(|_| panic!("{}", differs(&case)));
        let uri = text(&case["uri"]);
        let uri = crate::dispatcher::escape_non_ascii_uri(&uri);
        let decoded = match &message {
            EditorMessage::Edit(p) => &p.text_document.uri,
            EditorMessage::Colors { uri, .. } => uri,
            EditorMessage::Completion { params, .. } => {
                &params.text_document_position.text_document.uri
            }
            EditorMessage::Rpc(_) => unreachable!(),
        };
        assert_eq!(decoded.as_str(), &*uri, "{}", differs(&case));
        let mut expected = case.clone();
        let fields = expected.as_object_mut().unwrap();
        fields.retain(|name, _| !matches!(name.as_str(), "name" | "uri" | "bytes"));
        if let Some(value) = fields.get_mut("text") {
            *value = text(value).into();
        }
        assert!(meaning(&message) == expected, "{}", differs(&case));
    }
}

#[test]
fn every_command_has_an_example() {
    let known: Vec<u8> = COMMANDS
        .into_iter()
        .flat_map(examples)
        .map(|case| bytes(&case)[EDITOR_COMMAND_KIND])
        .collect();
    // No text and a valid trigger, so every kind can read it.
    let mut command = bytes(&examples("completionRequest")[0]);
    for kind in 0..=u8::MAX {
        command[EDITOR_COMMAND_KIND] = kind;
        assert!(
            EditorMessage::decode(&command).is_err() || known.contains(&kind),
            "Kind {kind} has no example. Add a file to crates/lsp/tests/editor_messages and to `COMMANDS` here."
        );
    }
}

/// The frame around a message knows its length, so the only cuts left to find
/// here are those before the text of an edit.
#[test]
fn cut_off_commands_are_errors() {
    for kind in COMMANDS {
        for case in examples(kind) {
            let bytes = bytes(&case);
            let header = &bytes[EDITOR_COMMAND_URI_LENGTH..][..4];
            let uri = u32::from_le_bytes(header.try_into().unwrap()) as usize;
            let needed = EDITOR_COMMAND_HEADER + uri;
            for length in (0..needed).filter(|at| *at < 200 || needed - at < 200) {
                let message = EditorMessage::decode(&bytes[..length]);
                assert!(message.is_err(), "{} at {length}", case["name"]);
            }
            for length in needed..bytes.len().min(needed + 50) {
                let Ok(message) = EditorMessage::decode(&bytes[..length]) else {
                    continue;
                };
                let text = text(&case["text"]);
                assert_eq!(meaning(&message)["text"], text[..length - needed]);
            }
        }
    }
}

#[test]
fn damaged_commands_never_panic() {
    for case in COMMANDS.into_iter().flat_map(examples) {
        let mut bytes = bytes(&case);
        for at in 0..bytes.len().min(150) {
            let before = bytes[at];
            for value in [0, 1, before ^ 1, before ^ 128, 254, 255] {
                bytes[at] = value;
                let _ = EditorMessage::decode(&bytes);
            }
            bytes[at] = before;
        }
    }
}
