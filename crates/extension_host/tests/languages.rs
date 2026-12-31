//! The YAML extension, linked and as a WebAssembly guest, through the host.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use salp_extension_host::{
    Candidate, CompiledModules, CompletionKind, ExtensionError, ExtensionModule, PathSegment,
    ProjectedDocument,
};

static YAML: salp_extension_yaml::Yaml = salp_extension_yaml::Yaml;

const SOURCE: &str = "# @import(./base.json)\nformat_version: 1.21.0\nminecraft:entity:\n  description:\n    identifier: 'demo:é😀'\n  components:\n    minecraft:health: {value: 20, max: 20}\n";

/// Node kinds, spans and values: what readers of a document can observe.
fn observed(document: &salp_json::JsonDocument) -> Vec<String> {
    document
        .nodes()
        .map(|node| format!("{:?} {:?} {:?}", node.kind(), node.span(), node.to_value()))
        .collect()
}

fn linked() -> ExtensionModule {
    ExtensionModule::linked(&YAML)
}

fn guest_bytes() -> Option<&'static [u8]> {
    salp_extension_host::testing::yaml_guest()
}

fn guest() -> Option<ExtensionModule> {
    Some(ExtensionModule::wasm(guest_bytes()?).unwrap())
}

#[test]
fn a_guest_projects_like_the_linked_language() {
    let Some(guest) = guest() else { return };
    let source: Arc<str> = Arc::from(SOURCE);
    let linked = linked().project(Arc::clone(&source), None).unwrap();
    let guest = guest.project(Arc::clone(&source), None).unwrap();
    assert_eq!(observed(&linked.document), observed(&guest.document));
    assert_eq!(&*guest.transformer_header, &*linked.transformer_header);
    assert_eq!(guest.transformer_header.len(), 1);
    assert_eq!(
        &source[guest.transformer_header[0].range()],
        " @import(./base.json)"
    );
    let identifier = guest
        .document
        .root()
        .and_then(|root| {
            root.get("minecraft:entity")?
                .get("description")?
                .get("identifier")
        })
        .unwrap();
    assert_eq!(identifier.as_str(), Some("demo:é😀"));
    assert_eq!(identifier.source_text(), "'demo:é😀'");
}

#[test]
fn guests_complete_and_format_like_the_linked_language() {
    let Some(guest) = guest() else { return };
    let source = "minecraft:entity:\n  components:\n    minecraft:he\n";
    let offset = source.find("minecraft:he").unwrap() + "minecraft:he".len();
    for language in [linked(), guest] {
        let completion = language.complete(source, offset).unwrap().unwrap();
        assert_eq!(completion.kind, CompletionKind::Property);
        assert_eq!(
            completion.path,
            [
                PathSegment::Key("minecraft:entity".into()),
                PathSegment::Key("components".into())
            ]
        );
        let edits = language
            .completion_edits(
                &completion,
                &[Candidate {
                    key: Some("minecraft:health"),
                    value: "{}",
                }],
            )
            .unwrap();
        let edit = edits[0].as_ref().unwrap();
        assert_eq!(edit.text, "minecraft:health:\n      ");
        assert_eq!(edit.cursor, Some(edit.text.len()));
    }
}

#[test]
fn a_scalar_edit_reuses_the_previous_document() {
    for language in [Some(linked()), guest()].into_iter().flatten() {
        let first = ProjectedDocument::parse(&language, Arc::from(SOURCE), None, None).unwrap();
        let edited: Arc<str> = Arc::from(SOURCE.replace("value: 20", "value: 25"));
        let second =
            ProjectedDocument::parse(&language, Arc::clone(&edited), Some(&first), None).unwrap();
        assert!(
            second.reused_nodes == 0,
            "transformer statements force a full read"
        );

        let plain = SOURCE.lines().skip(1).collect::<Vec<_>>().join("\n");
        let first =
            ProjectedDocument::parse(&language, Arc::from(plain.as_str()), None, None).unwrap();
        let edited: Arc<str> = Arc::from(plain.replace("value: 20", "value: 25"));
        let second =
            ProjectedDocument::parse(&language, Arc::clone(&edited), Some(&first), None).unwrap();
        assert!(second.reused_nodes > 0);
        let fresh = ProjectedDocument::parse(&language, edited, None, None).unwrap();
        assert_eq!(
            observed(&second.projection.document),
            observed(&fresh.projection.document)
        );

        let exact: Arc<str> = Arc::from(plain.replace("value: 20", "value: 9007199254740993"));
        let resumed =
            ProjectedDocument::parse(&language, Arc::clone(&exact), Some(&first), None).unwrap();
        let fresh = ProjectedDocument::parse(&language, exact, None, None).unwrap();
        assert!(resumed.reused_nodes > 0);
        assert_eq!(
            observed(&resumed.projection.document),
            observed(&fresh.projection.document)
        );
        assert!(resumed
            .projection
            .document
            .nodes()
            .any(|node| node.as_u64() == Some(9007199254740993)));

        let structural: Arc<str> = Arc::from(plain.replace("value: 20", "value: [20"));
        let third = ProjectedDocument::parse(&language, structural, Some(&second), None).unwrap();
        assert_eq!(third.reused_nodes, 0);
        assert!(!third.projection.issues.is_empty());
    }
}

#[test]
fn an_edit_inside_an_anchor_updates_its_aliases() {
    let source = "before: 1\nhealth: &health {value: 20}\nmax: *health\nafter: 2\n";
    for language in [Some(linked()), guest()].into_iter().flatten() {
        let first = ProjectedDocument::parse(&language, Arc::from(source), None, None).unwrap();
        let anchored = source.find("{value").unwrap();
        assert_eq!(
            &*first.projection.repeated,
            [salp_json::Span::from_usize(anchored, anchored + 11)]
        );

        for edited in [
            source.replace("value: 20", "value: 25"),
            source.replace("before: 1", "before: 100"),
            source.replace("after: 2", "after: 3"),
        ] {
            let edited: Arc<str> = Arc::from(edited);
            let second =
                ProjectedDocument::parse(&language, Arc::clone(&edited), Some(&first), None)
                    .unwrap();
            let fresh =
                ProjectedDocument::parse(&language, Arc::clone(&edited), None, None).unwrap();
            assert_eq!(
                observed(&second.projection.document),
                observed(&fresh.projection.document)
            );
            assert_eq!(second.projection.repeated, fresh.projection.repeated);
            assert_eq!(
                second.reused_nodes > 0,
                !edited.contains("value: 25"),
                "only an edit inside the anchor reads the whole file: {edited}"
            );
        }
        let edited: Arc<str> = Arc::from(source.replace("value: 20", "value: 25"));
        let second = ProjectedDocument::parse(&language, edited, Some(&first), None).unwrap();
        let max = second
            .projection
            .document
            .root()
            .unwrap()
            .get("max")
            .unwrap();
        assert_eq!(max.get("value").unwrap().as_f64(), Some(25.0));
    }
}

#[test]
fn a_cancelled_guest_stops_and_the_next_call_still_works() {
    let Some(guest) = guest() else { return };
    let large: Arc<str> = Arc::from(
        (0..200_000)
            .map(|index| format!("key_{index}: [1, 2, {{a: b}}]\n"))
            .collect::<String>(),
    );
    let cancelled = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&cancelled);
    let cancel = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(30));
        flag.store(true, Ordering::Release);
    });
    let started = std::time::Instant::now();
    assert_eq!(
        guest
            .project(Arc::clone(&large), Some(&cancelled))
            .unwrap_err(),
        ExtensionError::Cancelled
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
    cancel.join().unwrap();
    assert!(guest.project(Arc::from("a: 1\n"), None).is_ok());
}

#[tokio::test]
async fn compiled_guests_are_cached() {
    let Some(bytes) = guest_bytes() else { return };
    let mut compiled = 0;
    let root = tempfile::tempdir().unwrap();
    let cache = CompiledModules::at(root.path());
    for _ in 0..2 {
        let language = ExtensionModule::load(bytes, &cache, || compiled += 1)
            .await
            .unwrap();
        assert!(language.project(Arc::from("a: 1\n"), None).is_ok());
    }
    assert_eq!(compiled, 1);
}

#[tokio::test]
async fn damaged_machine_code_is_compiled_again() {
    let Some(bytes) = guest_bytes() else { return };
    let root = tempfile::tempdir().unwrap();
    let cache = CompiledModules::at(root.path());
    let mut compiled = 0;
    for expected in [1, 2, 2] {
        let language = ExtensionModule::load(bytes, &cache, || compiled += 1)
            .await
            .unwrap();
        assert!(language.project(Arc::from("a: 1\n"), None).is_ok());
        assert_eq!(compiled, expected);
        if expected == 1 {
            let engine = std::fs::read_dir(root.path()).unwrap().next().unwrap();
            let mut entries = std::fs::read_dir(engine.unwrap().path()).unwrap();
            let entry = entries.next().unwrap().unwrap().path();
            let mut damaged = std::fs::read(&entry).unwrap();
            // One bit in the last section, whose content nothing else checks.
            *damaged.last_mut().unwrap() ^= 1;
            std::fs::write(&entry, damaged).unwrap();
        }
    }
}

#[test]
fn invalid_guests_are_rejected() {
    assert!(ExtensionModule::wasm(b"not wasm").is_err());
    // An empty module: no memory or exports.
    let empty = [0, b'a', b's', b'm', 1, 0, 0, 0];
    let error = ExtensionModule::wasm(&empty).unwrap_err().to_string();
    assert!(error.contains("salp_abi_version"), "{error}");
    // A guest built against an older ABI imports a host function since renamed.
    let mut old = empty.to_vec();
    old.extend([1, 4, 1, 0x60, 0, 0]);
    let name = b"read_pack_file";
    old.extend([2, (1 + 1 + 4 + 1 + name.len() + 2) as u8, 1, 4]);
    old.extend(b"salp");
    old.push(name.len() as u8);
    old.extend(name);
    old.extend([0, 0]);
    let error = ExtensionModule::wasm(&old).unwrap_err().to_string();
    assert!(
        error.contains("`salp::read_pack_file`") && error.contains("rebuild"),
        "{error}"
    );
}

#[test]
fn refused_guests_say_what_is_wrong() {
    let component = b"\0asm\x0d\0\x01\0";
    let error = ExtensionModule::wasm(component).unwrap_err().to_string();
    assert!(
        error.contains("is a WebAssembly component") && error.contains("wasm32-unknown-unknown"),
        "{error}"
    );
    // One type: a struct without fields.
    let garbage_collected = b"\0asm\x01\0\0\0\x01\x03\x01\x5f\0";
    let error = ExtensionModule::wasm(garbage_collected)
        .unwrap_err()
        .to_string();
    assert!(
        error.starts_with("Salp can't run this module: cannot define struct types"),
        "{error}"
    );
}

#[test]
fn repeated_input_imports_are_checked_in_order() {
    // Two function types, (i32, i32, i32) -> i32 and () -> ().
    let mut guest = b"\0asm\x01\0\0\0".to_vec();
    guest.extend([1, 11, 2, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]);
    guest.extend([2, 37, 2]);
    for _ in 0..2 {
        guest.extend(b"\x04salp\x0aread_input\0\0");
    }
    // Both imports link, then the missing ABI export rejects this guest.
    let error = ExtensionModule::wasm(&guest).unwrap_err().to_string();
    assert!(error.contains("salp_abi_version"), "{error}");
    *guest.last_mut().unwrap() = 1;
    let error = ExtensionModule::wasm(&guest).unwrap_err().to_string();
    assert!(
        error.contains("incompatible import type for `salp::read_input`"),
        "{error}"
    );
}

#[test]
fn rust_finalizer_reads_only_the_selected_pack_files() {
    use salp_extension_host::FinalizeRequest;
    let Some(bytes) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let guest = ExtensionModule::wasm(bytes).unwrap();
    let files = ["included.txt".to_owned(), "unread.txt".to_owned()];
    let request = FinalizeRequest {
        id: "behaviorPack",
        root: "BP",
        options: "{}",
        files: &files,
    };
    let reads = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&reads);
    let result = guest
        .finalize(
            "index",
            &request,
            Arc::new(move |index| {
                assert_eq!(
                    index, 0,
                    "the guest should only call the host for the file it reads"
                );
                observed.fetch_add(1, Ordering::Relaxed);
                Some("hello 🌱".as_bytes().to_vec())
            }),
            None,
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        result.files,
        [salp_extension::File::new("index.txt", "hello 🌱")]
    );
    assert_eq!(reads.load(Ordering::Relaxed), 1);
}
