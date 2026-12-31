//! One input per resource identity.
//!
//! An open document inside the project is the overlay lane of the project's
//! own input for its path, so the open view and the project index share one
//! parse and one fact extraction per revision.
use crate::{
    run_diagnostics, Analysis, DocumentContentChange, WorkspaceFileEntry, WorkspaceSnapshot,
};
use std::collections::BTreeSet;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

const PATH: &str = "BP/entities/demo.json";

fn entity(identifier: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{identifier}"}},"components":{{}}}}}}"#
    )
}

/// One installed project and what its readers share.
struct Probe {
    analysis: Analysis,
}

impl Probe {
    fn new(files: &[(&str, String)]) -> Self {
        Self::with_root("file:///workspace", files)
    }

    fn with_root(root_uri: &str, files: &[(&str, String)]) -> Self {
        Self::with_config(
            root_uri,
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
            files,
        )
    }

    fn with_config(root_uri: &str, config: &str, files: &[(&str, String)]) -> Self {
        let probe = Self::cold(root_uri, config, files);
        probe.analysis.project_index().unwrap();
        probe
    }

    fn cold(root_uri: &str, config: &str, files: &[(&str, String)]) -> Self {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: root_uri.into(),
                config_source: config.into(),
                files: files
                    .iter()
                    .map(|(path, source)| WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: source.as_str().into(),
                    })
                    .collect(),
                revision: 0,
            })
            .unwrap();
        Self { analysis }
    }

    /// The one parse of the file's current text.
    fn parse(&self, uri: &str) -> Arc<salp_json::JsonDocument> {
        let file = self.analysis.project_source_file(uri).unwrap();
        Arc::clone(salp_source::json_parse(&self.analysis.db, file).document())
    }

    /// Whether the open view and the index read that parse.
    fn shares_its_parse(&self, uri: &str) -> bool {
        let document = self.analysis.document(uri).unwrap();
        let file = self.analysis.source_file(uri).unwrap();
        let parse = self.parse(uri);
        let indexed = crate::queries::parsed_document(&self.analysis.db, file);
        document
            .effective_snapshot()
            .json_document_of(&document.text)
            .is_some_and(|open| std::ptr::eq(open, Arc::as_ptr(&parse)))
            && indexed
                .strict()
                .is_some_and(|held| Arc::ptr_eq(held, &parse))
    }

    fn uri(&self, path: &str) -> String {
        self.analysis.project_file_uri(path).unwrap()
    }

    fn diagnostics(&self, uri: &str) {
        let job = self
            .analysis
            .prepare_document_diagnostics(uri, Arc::new(AtomicBool::new(false)))
            .unwrap();
        assert!(run_diagnostics(job).findings.is_some());
    }

    fn edit(&mut self, uri: &str, version: i32, text: String, defer: bool) {
        let change = self
            .analysis
            .prepare_document_change(
                uri,
                version,
                vec![DocumentContentChange { range: None, text }],
            )
            .unwrap();
        assert!(self.analysis.apply_document_change(change, defer));
    }

    fn identifiers(&self) -> BTreeSet<String> {
        let mut identifiers = BTreeSet::new();
        self.analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, identifier| {
                identifiers.insert(identifier.to_owned());
            });
        identifiers
    }
}

#[test]
fn invalid_output_keeps_authored_names() {
    check_invalid_output(PATH, entity("demo:authored"), "demo:authored");
}

#[test]
fn upper_case_extension_keeps_authored_names() {
    check_invalid_output(
        "BP/entities/demo.JSON",
        entity("demo:authored"),
        "demo:authored",
    );
}

#[test]
fn question_mark_path_keeps_authored_names() {
    check_invalid_output(
        "BP/entities/demo?x.json",
        entity("demo:authored"),
        "demo:authored",
    );
}

#[test]
fn material_output_keeps_authored_names() {
    check_invalid_output(
        "RP/materials/ghost.material",
        r#"{"materials":{"version":"1.0.0","ghost:entity_alphatest":{"+states":["Blending"]}}}"#
            .into(),
        "ghost",
    );
}

fn check_invalid_output(path: &str, source: String, name: &str) {
    let config = r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
    let mut probe = Probe::with_config("file:///workspace", config, &[(path, source.clone())]);
    assert!(probe.identifiers().contains(name), "no authored identifier");
    let analysis = &mut probe.analysis;
    let store = salp_source::ArtifactStore::new();
    analysis.share_artifacts(Arc::clone(&store), None);
    store.publish_outputs(
        store.begin_outputs(),
        salp_source::OutputProvenance::Development {
            config: config.into(),
            editor: None,
        },
        vec![salp_source::EffectiveOutput {
            path: path.into(),
            text: "{".into(),
            authored: Some(source.clone().into()),
            inputs: vec![(path.into(), source.into())],
            global: false,
        }],
    );
    assert!(analysis.adopt_effective_outputs());
    assert_eq!(probe.identifiers(), BTreeSet::from([name.into()]));
}

#[test]
fn a_manifest_hint_uses_its_own_pack_translation() {
    let path = "RP/manifest.json";
    let source = r#"{"header":{"name":"pack.name"}}"#;
    let mut probe = Probe::with_config(
        "file:///workspace",
        r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
        &[
            (path, source.into()),
            ("BP/texts/en_US.lang", "pack.name=Behavior".into()),
            ("RP/texts/en_US.lang", "pack.name=Resources".into()),
        ],
    );
    let uri = probe.uri(path);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, source.into(), false);
    let params = serde_json::from_value(serde_json::json!({
        "textDocument":{"uri":uri},
        "range":{"start":{"line":0,"character":0},"end":{"line":0,"character":source.len()}}
    }))
    .unwrap();
    let hints = probe.analysis.inlay_hints(params);
    assert_eq!(hints.len(), 1);
    let lsp_types::InlayHintLabel::String(label) = &hints[0].label else {
        panic!("expected a translation label");
    };
    assert_eq!(label, "= Resources");
}

#[test]
fn an_open_document_revision_is_parsed_once_per_input() {
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let uri = probe.uri(PATH);
    // Opening the saved text reuses the parse the project input already has.
    let indexed = probe.parse(&uri);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), false);
    probe.diagnostics(&uri);
    assert!(Arc::ptr_eq(&indexed, &probe.parse(&uri)));
    assert!(probe.shares_its_parse(&uri));
    assert_eq!(
        probe.analysis.source_file(&uri),
        probe.analysis.project_source_file(&uri),
        "the open view and the project read one input"
    );

    // One edit, committed and read by both the open view and the project index.
    probe.edit(&uri, 2, entity("demo:b"), false);
    probe.analysis.commit_project_now();
    probe.analysis.project_index().unwrap();
    probe.diagnostics(&uri);
    assert!(!Arc::ptr_eq(&indexed, &probe.parse(&uri)));
    assert!(probe.shares_its_parse(&uri));
    assert!(probe.identifiers().contains("demo:b"));
}

#[test]
fn custom_pack_routing_updates_an_existing_buffer_and_ignores_detached_files() {
    let path = "custom/items/tool.json";
    let mut probe = Probe::with_config(
        "file:///workspace",
        r#"{"name":"test","packs":{"behaviorPack":"custom"}}"#,
        &[(path, "{}".into())],
    );
    let uri = probe.uri(path);
    let outside = "file:///outside/custom/items/tool.json";
    for open_uri in [uri.as_str(), outside] {
        probe
            .analysis
            .open_document(open_uri.into(), "json".into(), 1, "{}".into(), false);
    }
    let kind = |probe: &Probe, uri: &str| {
        probe
            .analysis
            .document(uri)
            .unwrap()
            .effective_snapshot()
            .schema_context()
            .map(str::to_owned)
    };
    assert_eq!(kind(&probe, &uri).as_deref(), Some("item"));
    let detached = kind(&probe, outside);
    probe.analysis.apply_workspace_file_change(
        "config.json",
        Some(r#"{"name":"test","packs":{"resourcePack":"custom"}}"#),
        None,
    );
    assert_eq!(kind(&probe, &uri).as_deref(), Some("clientItem"));
    assert_eq!(kind(&probe, outside), detached);
}

#[test]
fn buffers_overlay_the_project_input_and_closing_reverts_to_disk() {
    let mut probe = Probe::new(&[
        (PATH, entity("demo:a")),
        ("BP/entities/peer.json", entity("demo:peer")),
    ]);
    let uri = probe.uri(PATH);
    let peer = probe
        .analysis
        .project_source_file(&probe.uri("BP/entities/peer.json"))
        .unwrap();
    let peer_text = peer.revision(&probe.analysis.db).clone();
    let file = probe.analysis.project_source_file(&uri).unwrap();
    let disk = file.revision(&probe.analysis.db).clone();

    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), true);
    // Equal text keeps the saved allocation and writes nothing.
    assert!(file.revision(&probe.analysis.db).same(&disk));
    assert!(!probe.analysis.has_pending_project_changes());

    // An unsaved edit is pending publication, yet the one input already
    // holds it: the project index never answers from a stale second copy.
    probe.edit(&uri, 2, entity("demo:draft"), true);
    assert!(probe.analysis.has_pending_project_changes());
    assert_eq!(probe.analysis.source_file(&uri), Some(file));
    assert_eq!(
        file.revision(&probe.analysis.db).as_ref(),
        entity("demo:draft")
    );
    assert!(*file.overlay(&probe.analysis.db));
    let revision = probe.analysis.project_revision();
    probe.analysis.commit_project_now();
    assert!(probe.analysis.project_revision() > revision);
    assert!(probe.identifiers().contains("demo:draft"));
    assert!(!probe.identifiers().contains("demo:a"));

    // Closing without saving reverts the same input to the saved allocation.
    let (_, changed) = probe.analysis.close_document(&uri).unwrap();
    assert!(changed);
    assert_eq!(probe.analysis.project_source_file(&uri), Some(file));
    assert!(file.revision(&probe.analysis.db).same(&disk));
    assert!(!*file.overlay(&probe.analysis.db));
    assert!(probe.identifiers().contains("demo:a"));

    // Untouched files keep their identity and text allocation throughout.
    assert_eq!(
        probe
            .analysis
            .project_source_file(&probe.uri("BP/entities/peer.json")),
        Some(peer)
    );
    assert!(peer.revision(&probe.analysis.db).same(&peer_text));
}

#[test]
fn saving_moves_the_disk_lane_without_writing_the_input() {
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), false);
    probe.edit(&uri, 2, entity("demo:saved"), false);
    let (index, parse) = (probe.analysis.project_index(), probe.parse(&uri));
    let generation = probe.analysis.db.generation();
    let file = probe.analysis.source_file(&uri).unwrap();
    let saved = file.revision(&probe.analysis.db).clone();
    assert!(!probe.analysis.record_saved_document(&uri));
    let changed = probe.analysis.db.changed_since(generation);
    assert_eq!(changed.collect::<Vec<_>>(), [file], "only its unsaved flag");
    assert!(file.revision(&probe.analysis.db).same(&saved));
    assert!(Arc::ptr_eq(&parse, &probe.parse(&uri)));
    assert!(Arc::ptr_eq(
        &index.unwrap(),
        &probe.analysis.project_index().unwrap()
    ));
    // After the save, closing keeps the saved text: nothing to revert.
    probe.analysis.close_document(&uri).unwrap();
    assert!(file.revision(&probe.analysis.db).same(&saved));
    assert!(!*file.overlay(&probe.analysis.db));
}

#[test]
fn removal_and_readdition_keep_one_input_and_coherent_facts() {
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let uri = probe.uri(PATH);
    let file = probe.analysis.project_source_file(&uri).unwrap();
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), false);

    // Without a buffer, a host deletion drops the file from the project.
    probe.analysis.close_document(&uri).unwrap();
    assert!(probe.analysis.apply_workspace_file_change(PATH, None, None));
    assert!(!probe.analysis.contains_project_file(&uri));
    assert!(!probe.identifiers().contains("demo:a"));

    // A new buffer re-adds it as an unsaved overlay, and a later host
    // re-addition lands on the same input.
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), false);
    probe.edit(&uri, 2, entity("demo:unsaved"), false);
    assert_eq!(probe.analysis.project_source_file(&uri), Some(file));
    assert!(probe.identifiers().contains("demo:unsaved"));
    probe.analysis.close_document(&uri).unwrap();
    assert!(!probe.analysis.contains_project_file(&uri));
    assert!(probe
        .analysis
        .apply_workspace_file_change(PATH, Some(&entity("demo:restored")), None));
    assert_eq!(probe.analysis.project_source_file(&uri), Some(file));
    assert!(probe.identifiers().contains("demo:restored"));
}

/// The buffer outlives its file: only the saved text goes.
#[test]
fn deleting_the_file_of_an_open_document_keeps_its_text() {
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), false);
    let file = probe.analysis.source_file(&uri).unwrap();

    probe.analysis.apply_workspace_file_change(PATH, None, None);
    assert_eq!(probe.analysis.project_source_file(&uri), Some(file));
    assert!(*file.overlay(&probe.analysis.db));
    assert!(probe.identifiers().contains("demo:a"));

    // The unsaved text also counts after the file comes back, or its folder
    // goes.
    probe.edit(&uri, 2, entity("demo:unsaved"), false);
    probe
        .analysis
        .apply_workspace_file_change(PATH, Some(&entity("demo:restored")), None);
    assert_eq!(
        probe.identifiers(),
        BTreeSet::from(["demo:unsaved".to_owned()])
    );
    probe
        .analysis
        .apply_workspace_file_change("BP/entities", None, None);
    assert_eq!(
        probe.identifiers(),
        BTreeSet::from(["demo:unsaved".to_owned()])
    );

    // Closing the buffer drops what is left of the file.
    probe.analysis.close_document(&uri).unwrap();
    assert!(!probe.analysis.contains_project_file(&uri));
    assert!(probe.identifiers().is_empty());
}

/// As [`deleting_the_file_of_an_open_document_keeps_its_text`], for a file
/// whose bytes are read; those go with the file.
#[test]
fn deleting_a_binary_file_keeps_an_open_buffer_without_its_bytes() {
    const HOUSE: &str = "BP/structures/house.mcstructure";
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let uri = probe.uri(HOUSE);
    let bytes: Arc<[u8]> = Arc::from([10, 0, 0, 0].as_slice());
    probe
        .analysis
        .apply_workspace_binary_change(HOUSE, Some(bytes), None);
    probe
        .analysis
        .open_document(uri.clone(), "plaintext".into(), 1, "draft".into(), false);
    let file = probe.analysis.project_source_file(&uri).unwrap();
    assert!(file.bytes(&probe.analysis.db).is_some());

    // Deleting its folder deletes the file alike.
    probe
        .analysis
        .apply_workspace_file_change("BP/structures", None, None);
    assert_eq!(probe.analysis.project_source_file(&uri), Some(file));
    assert!(file.bytes(&probe.analysis.db).is_none());
    probe.analysis.close_document(&uri).unwrap();
    assert!(!probe.analysis.contains_project_file(&uri));
}

#[test]
fn documents_outside_the_project_keep_their_own_input() {
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let outside = "file:///elsewhere/entity.json".to_owned();
    probe.analysis.open_document(
        outside.clone(),
        "json".into(),
        1,
        entity("demo:outside"),
        false,
    );
    let detached = probe.analysis.source_file(&outside).unwrap();
    assert!(probe.analysis.project_source_file(&outside).is_none());
    assert!(!probe.identifiers().contains("demo:outside"));
    probe.analysis.close_document(&outside).unwrap();
    probe.analysis.open_document(
        outside.clone(),
        "json".into(),
        1,
        entity("demo:outside"),
        false,
    );
    assert_eq!(probe.analysis.source_file(&outside), Some(detached));
}

#[test]
fn reinstalling_keeps_inputs_overlays_and_text_allocations() {
    let mut probe = Probe::new(&[
        (PATH, entity("demo:a")),
        ("BP/entities/peer.json", entity("demo:peer")),
    ]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:draft"), false);
    let file = probe.analysis.source_file(&uri).unwrap();
    let peer = probe
        .analysis
        .project_source_file(&probe.uri("BP/entities/peer.json"))
        .unwrap();
    let peer_text = peer.revision(&probe.analysis.db).clone();
    probe.analysis.project_index().unwrap();
    let parses = [uri.clone(), probe.uri("BP/entities/peer.json")].map(|uri| {
        let parse = probe.parse(&uri);
        (uri, parse)
    });
    probe
        .analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            files: vec![
                WorkspaceFileEntry {
                    bytes: None,
                    path: PATH.into(),
                    source: entity("demo:a").into(),
                },
                WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/peer.json".into(),
                    source: entity("demo:peer").into(),
                },
            ],
            revision: 1,
        })
        .unwrap();
    assert_eq!(probe.analysis.source_file(&uri), Some(file));
    assert_eq!(
        file.revision(&probe.analysis.db).as_ref(),
        entity("demo:draft")
    );
    assert_eq!(
        probe
            .analysis
            .project_source_file(&probe.uri("BP/entities/peer.json")),
        Some(peer)
    );
    assert!(peer.revision(&probe.analysis.db).same(&peer_text));
    probe.analysis.project_index().unwrap();
    for (uri, parse) in parses {
        assert!(Arc::ptr_eq(&parse, &probe.parse(&uri)), "{uri}");
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_write_supersedes_a_prepared_lint_instead_of_waiting_for_it() {
    use std::time::{Duration, Instant};
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, entity("demo:a"), false);
    // A prepared lint holds a snapshot; its thread keeps it far longer than
    // the write may take.
    let jobs = probe.analysis.prepare_lint(&[PATH.to_owned()]);
    assert!(!jobs.is_empty());
    let (held, release) = std::sync::mpsc::channel::<()>();
    let reader = std::thread::spawn(move || {
        let _ = release.recv_timeout(Duration::from_secs(2));
        jobs.run()
    });
    let started = Instant::now();
    probe.edit(&uri, 2, entity("demo:b"), false);
    let write = started.elapsed();
    held.send(()).unwrap();
    assert!(
        reader.join().unwrap().is_none(),
        "a superseded lint reports a stale revision instead of results"
    );
    assert!(write < Duration::from_millis(500), "write waited {write:?}");
}

#[test]
fn edit_work_is_independent_of_project_size() {
    for size in [16, 512] {
        let files = (0..size)
            .map(|i| {
                (
                    format!("BP/entities/e{i}.json"),
                    entity(&format!("demo:e{i}")),
                )
            })
            .collect::<Vec<_>>();
        let borrowed = files
            .iter()
            .map(|(path, source)| (path.as_str(), source.clone()))
            .collect::<Vec<_>>();
        let mut probe = Probe::new(&borrowed);
        let path = "BP/entities/e0.json";
        let uri = probe.uri(path);
        probe
            .analysis
            .open_document(uri.clone(), "json".into(), 1, entity("demo:e0"), false);
        probe.diagnostics(&uri);
        let peers = (1..size)
            .map(|i| probe.uri(&format!("BP/entities/e{i}.json")))
            .map(|uri| (probe.parse(&uri), uri))
            .collect::<Vec<_>>();
        let unchanged = |probe: &Probe| {
            peers
                .iter()
                .all(|(parse, uri)| Arc::ptr_eq(parse, &probe.parse(uri)))
        };
        let changed =
            |probe: &Probe, generation| probe.analysis.db.changed_since(generation).count();

        // A sparse ranged edit inside the identifier, then a full rewrite.
        let start = entity("demo:e0").find("e0\"").unwrap() as u32;
        let generation = probe.analysis.db.generation();
        let change = probe
            .analysis
            .prepare_document_change(
                &uri,
                2,
                vec![DocumentContentChange {
                    range: Some(((0, start), (0, start + 2))),
                    text: "x0".into(),
                }],
            )
            .unwrap();
        assert!(probe.analysis.apply_document_change(change, false));
        probe.analysis.project_index().unwrap();
        probe.diagnostics(&uri);
        assert_eq!(changed(&probe, generation), 1, "{size}");
        assert!(probe.shares_its_parse(&uri) && unchanged(&probe), "{size}");
        let generation = probe.analysis.db.generation();
        probe.edit(&uri, 3, entity("demo:rewritten"), false);
        probe.analysis.project_index().unwrap();
        probe.diagnostics(&uri);
        assert_eq!(changed(&probe, generation), 1, "{size}");
        assert!(probe.shares_its_parse(&uri) && unchanged(&probe), "{size}");
        assert!(probe.identifiers().contains("demo:rewritten"));
    }
}

#[test]
fn standalone_tokens_follow_the_requested_buffer_when_uri_aliases_diverge() {
    let mut analysis = Probe::new(&[]).analysis;
    for (language, text, other) in [
        ("molang", "return 1", "return math.sin(42)"),
        ("lang", "demo=😀", "another.key=hello"),
    ] {
        let uri = format!("file:///workspace/BP/a.{language}");
        let alias = format!("file:///workspace/BP/%61.{language}");
        analysis.open_document(uri.clone(), language.into(), 1, text.into(), true);
        let range = Some(((0, 0), (0, 6)));
        let full = analysis.semantic_token_data(&uri, None);
        let part = analysis.semantic_token_data(&uri, range);
        assert!(!part.is_empty());
        analysis.open_document(alias.clone(), language.into(), 1, other.into(), true);
        assert_eq!(analysis.source_file(&uri), analysis.source_file(&alias));
        assert_ne!(analysis.semantic_token_data(&alias, None), full);
        assert_eq!(analysis.semantic_token_data(&uri, None), full);
        let job = analysis
            .prepare_semantic_tokens(&uri, range, Default::default())
            .unwrap();
        assert_eq!(crate::run_semantic_tokens(job).tokens, Some(part));
    }
}

#[test]
fn closing_the_last_writer_restores_an_open_alias_before_disk() {
    let path = "BP/scripts/a.ts";
    let uri = "file:///workspace/BP/scripts/a.ts";
    let alias = "file:///workspace/BP/scripts/%61.ts";
    for (saved, later) in [
        (Some("disk"), "view"),
        (None, "view"),
        (Some("disk"), "original"),
    ] {
        let mut analysis = Analysis::try_new().unwrap();
        let files = saved
            .map(|text| (path, text))
            .into_iter()
            .collect::<Vec<_>>();
        analysis
            .install_project(crate::tests::test_snapshot("file:///workspace", &files))
            .unwrap();
        analysis.open_document(uri.into(), "typescript".into(), 1, "original".into(), false);
        analysis.open_document(alias.into(), "typescript".into(), 1, later.into(), false);
        assert_eq!(analysis.project_source(path).as_deref(), Some(later));
        analysis.close_document(alias).unwrap();
        assert_eq!(analysis.project_source(path).as_deref(), Some("original"));
        analysis.close_document(uri).unwrap();
        assert_eq!(analysis.project_source(path).as_deref(), saved);
    }
}

#[test]
fn shared_overlay_ownership_survives_reseeding_and_repeated_opens() {
    let path = "BP/scripts/a.ts";
    let uri = "file:///workspace/BP/scripts/a.ts";
    let second = "file:///workspace/BP/scripts/%61.ts";
    let third = "file:///workspace/BP/scripts/a%2Ets";
    let seed = || crate::tests::test_snapshot("file:///workspace", &[(path, "disk")]);
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(seed()).unwrap();
    for (editor, text) in [(uri, "first"), (second, "second"), (third, "third")] {
        analysis.open_document(editor.into(), "typescript".into(), 1, text.into(), false);
    }
    analysis.install_project(seed()).unwrap();
    analysis.open_document(
        third.into(),
        "typescript".into(),
        1,
        "replacement".into(),
        false,
    );
    analysis.close_document(second).unwrap();
    assert_eq!(
        analysis.project_source(path).as_deref(),
        Some("replacement")
    );
    analysis.close_document(third).unwrap();
    assert_eq!(analysis.project_source(path).as_deref(), Some("first"));
    analysis.close_document(uri).unwrap();
    assert_eq!(analysis.project_source(path).as_deref(), Some("disk"));
}

#[test]
fn uri_aliases_of_an_in_project_file_attach_to_its_project_input() {
    let mut probe = Probe::with_root("file:///C:/projects/addon", &[(PATH, entity("demo:a"))]);
    let file = probe
        .analysis
        .project_source_file(&probe.uri(PATH))
        .unwrap();
    // VS Code spells the drive as `c%3A`; it is the same resource.
    let alias = format!("file:///c%3A/projects/addon/{PATH}");
    probe
        .analysis
        .open_document(alias.clone(), "json".into(), 1, entity("demo:a"), false);
    assert_eq!(probe.analysis.source_file(&alias), Some(file));
    probe.edit(&alias, 2, entity("demo:alias"), false);
    assert!(probe.identifiers().contains("demo:alias"));
    probe.diagnostics(&alias);
    assert!(probe.shares_its_parse(&alias));
}

#[test]
fn on_a_case_insensitive_filesystem_a_respelled_uri_attaches_to_the_file_input() {
    let snapshot = || WorkspaceSnapshot {
        root_uri: "file:///Users/demo/addon".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: PATH.into(),
            source: entity("demo:a").as_str().into(),
        }],
        revision: 0,
    };
    let alias = "file:///users/demo/Addon/bp/Entities/DEMO.json".to_owned();
    let identifiers = |analysis: &Analysis| {
        let mut identifiers = BTreeSet::new();
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, identifier| {
                identifiers.insert(identifier.to_owned());
            });
        identifiers
    };

    // Case-sensitive hosts keep exact spellings: the alias is another file.
    let mut exact = Analysis::try_new().unwrap();
    exact.install_project(snapshot()).unwrap();
    exact.open_document(alias.clone(), "json".into(), 1, entity("demo:b"), false);
    let file = exact.project_file_uri(PATH).unwrap();
    assert_ne!(exact.source_file(&alias), exact.project_source_file(&file));

    let mut folded = Analysis::try_new().unwrap();
    folded.set_case_insensitive_paths(true);
    folded.install_project(snapshot()).unwrap();
    let input = folded.project_source_file(&file).unwrap();
    folded.open_document(alias.clone(), "json".into(), 1, entity("demo:b"), false);
    assert_eq!(folded.source_file(&alias), Some(input));
    assert_eq!(identifiers(&folded), BTreeSet::from(["demo:b".to_owned()]));
    // A reinstall with the buffer open keeps the one input.
    folded.install_project(snapshot()).unwrap();
    assert_eq!(folded.source_file(&alias), Some(input));
    assert_eq!(identifiers(&folded), BTreeSet::from(["demo:b".to_owned()]));
}

/// An editor that renames only the case of an open file may reopen it before
/// the host reports the change.
#[test]
fn a_rename_of_the_case_leaves_nothing_at_the_old_path() {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: PATH.into(),
                source: entity("demo:a").as_str().into(),
            }],
            revision: 0,
        })
        .unwrap();
    let old = analysis.project_file_uri(PATH).unwrap();
    let renamed = old.replace("demo.json", "Demo.json");
    analysis.open_document(renamed.clone(), "json".into(), 1, entity("demo:a"), false);

    analysis.apply_workspace_file_change(PATH, None, None);
    analysis.apply_workspace_file_change("BP/entities/Demo.json", Some(&entity("demo:a")), None);
    assert!(!analysis.contains_project_file(&old));
    assert!(analysis.contains_project_file(&renamed));
}

#[test]
fn a_rename_retires_the_old_path_and_gives_the_new_path_its_own_input() {
    const RENAMED: &str = "BP/entities/renamed.json";
    let mut probe = Probe::new(&[(PATH, entity("demo:a"))]);
    let old = probe
        .analysis
        .project_source_file(&probe.uri(PATH))
        .unwrap();
    // Hosts deliver a rename as a removal plus a creation.
    assert!(probe.analysis.apply_workspace_file_change(PATH, None, None));
    assert!(probe
        .analysis
        .apply_workspace_file_change(RENAMED, Some(&entity("demo:a")), None));
    let renamed = probe
        .analysis
        .project_source_file(&probe.uri(RENAMED))
        .unwrap();
    assert_ne!(renamed, old);
    assert!(!probe.analysis.contains_project_file(&probe.uri(PATH)));
    assert_eq!(probe.identifiers(), BTreeSet::from(["demo:a".to_owned()]));
    // Renaming back reuses the retained identity of the original path.
    assert!(probe
        .analysis
        .apply_workspace_file_change(RENAMED, None, None));
    assert!(probe
        .analysis
        .apply_workspace_file_change(PATH, Some(&entity("demo:a")), None));
    assert_eq!(
        probe.analysis.project_source_file(&probe.uri(PATH)),
        Some(old)
    );
}

fn animations(first: &str, second: &str, padding: &str) -> String {
    format!(
        r#"{{"format_version":"1.8.0","padding":"{padding}","animations":{{"animation.a":{{"start_delay":"{first}"}},"animation.b":{{"start_delay":"{second}"}}}}}}"#
    )
}

/// Embedded Molang reads the shared JSON parse, and the next version takes
/// over the parse of each expression whose text stayed.
#[test]
fn embedded_molang_is_reparsed_only_for_changed_strings() {
    const ANIMATION: &str = "RP/animations/demo.animation.json";
    let mut probe = Probe::with_config(
        "file:///workspace",
        r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
        &[(ANIMATION, animations("math.sin(1)", "q.x", "a"))],
    );
    let uri = probe.uri(ANIMATION);
    probe.analysis.open_document(
        uri.clone(),
        "json".into(),
        1,
        animations("math.sin(1)", "q.x", "a"),
        false,
    );
    probe.diagnostics(&uri);
    let parses = |probe: &Probe| {
        let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
        let entries = snapshot.embedded_molang().iter();
        entries
            .map(|entry| (entry.embedded.decoded.clone(), Arc::clone(&entry.parsed)))
            .collect::<Vec<_>>()
    };
    let cold = parses(&probe);
    assert_eq!(cold.len(), 2);

    probe.edit(&uri, 2, animations("math.sin(1)", "q.x", "b"), false);
    probe.diagnostics(&uri);
    let outside = parses(&probe);
    for ((_, before), (text, after)) in cold.iter().zip(&outside) {
        assert!(Arc::ptr_eq(before, after), "{text}");
    }

    probe.edit(&uri, 3, animations("math.sin(1)", "q.y", "b"), false);
    probe.diagnostics(&uri);
    let inside = parses(&probe);
    assert!(Arc::ptr_eq(&cold[0].1, &inside[0].1));
    assert!(!Arc::ptr_eq(&cold[1].1, &inside[1].1));
    let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
    let text = animations("math.sin(1)", "q.y", "b");
    let entry = snapshot
        .embedded_molang()
        .iter()
        .find(|entry| entry.embedded.decoded == "q.y")
        .expect("the edited string is found in the current revision");
    assert_eq!(&text[entry.embedded.source_span.clone()], "\"q.y\"");
}

/// The open view, its worker and, for functions, the index read one parse of
/// each version.
#[test]
fn line_and_expression_files_share_one_parse_per_version() {
    const FUNCTION: &str = "BP/functions/demo.mcfunction";
    const SCRIPT: &str = "RP/scripts/demo.molang";
    let mut probe = Probe::with_config(
        "file:///workspace",
        r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
        &[(FUNCTION, "say a\n".into()), (SCRIPT, "v.a = 1;".into())],
    );
    let uri = probe.uri(FUNCTION);
    probe
        .analysis
        .open_document(uri.clone(), "mcfunction".into(), 1, "say b\n".into(), false);
    for (version, text) in (2..).zip(["say c\ntp @s ~ ~ ~\n", "x"]) {
        probe.edit(&uri, version, text.into(), false);
        probe.diagnostics(&uri);
        let file = probe.analysis.source_file(&uri).unwrap();
        let shared = crate::queries::mcfunction_analysis(&probe.analysis.db, file);
        let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
        assert!(
            Arc::ptr_eq(shared, snapshot.mcfunction_index().unwrap()),
            "{text:?}"
        );
        assert_eq!(shared.source(), text);
    }
    let uri = probe.uri(SCRIPT);
    probe
        .analysis
        .open_document(uri.clone(), "molang".into(), 1, "v.a = 2;".into(), false);
    for (version, text) in (2..).zip(["v.b = q.x;", "x"]) {
        probe.edit(&uri, version, text.into(), false);
        let parse = |probe: &Probe| {
            let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
            Arc::clone(snapshot.molang().unwrap())
        };
        probe.diagnostics(&uri);
        let first = parse(&probe);
        probe.diagnostics(&uri);
        probe.analysis.semantic_token_data(&uri, None);
        assert!(Arc::ptr_eq(&first, &parse(&probe)), "{text:?}");
    }
}

#[test]
fn schema_completion_alone_answers_like_one_after_the_index() {
    let source = entity("demo:a");
    let mut probe = Probe::cold(
        "file:///workspace",
        r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        &[(PATH, source.clone())],
    );
    let uri = probe.uri(PATH);
    let at = source.find(r#""components":{"#).unwrap() + r#""components":{"#.len();
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, source, true);
    let (items, _) = probe
        .analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, at as u32), None, false)
        .unwrap();
    assert!(items.iter().any(|item| item.label == "minecraft:health"));
    let labels = |items: Vec<lsp_types::CompletionItem>| {
        items
            .iter()
            .map(|item| item.label.clone())
            .collect::<Vec<_>>()
    };
    let cold = labels(items);
    probe.analysis.project_index().unwrap();
    let (items, _) = probe
        .analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, at as u32), None, false)
        .unwrap();
    assert_eq!(cold, labels(items));
}

#[test]
fn deferred_json_completion_shares_the_current_parse() {
    let source = entity("demo:a");
    let mut probe = Probe::new(&[(PATH, source.clone())]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, source.clone(), true);
    let at = source.find(r#""components":{"#).unwrap() + r#""components":{"#.len();
    for (version, prefix) in [(2, r#""minecraft:h"#), (3, "")] {
        let mut text = source.clone();
        text.insert_str(at, prefix);
        probe.edit(&uri, version, text, true);
        let cursor = lsp_types::Position::new(0, (at + prefix.len()) as u32);
        let (items, _) = probe
            .analysis
            .completion_items_at(&uri, cursor, None, false)
            .unwrap();
        assert!(items.iter().any(|item| item.label == "minecraft:health"));
        let document = probe.analysis.document(&uri).unwrap();
        assert!(document.analysis.get().is_none());
        let snapshot = document.effective_snapshot();
        let file = probe.analysis.source_file(&uri).unwrap();
        let parse = salp_source::json_parse(&probe.analysis.db, file);
        assert!(std::ptr::eq(
            snapshot.json_document_of(&document.text).unwrap(),
            parse.document().as_ref()
        ));
    }
}

/// An editor edit is spliced into the previous revision's parse: only the
/// edited value's container is parsed, the result equals a full parse, and
/// the editor view's tokens come from that one parse.
#[test]
fn an_editor_edit_splices_into_the_previous_parse() {
    let components = (0..200)
        .map(|index| format!(r#""demo:c{index}": {{"value": {index}}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let text = |value: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:a"}},"components":{{{components},"minecraft:health":{{"value":{value}}}}}}}}}"#
        )
    };
    let mut probe = Probe::new(&[(PATH, text("10"))]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, text("10"), false);
    probe.diagnostics(&uri);
    probe.edit(&uri, 2, text("12"), false);
    probe.diagnostics(&uri);
    let input = probe.analysis.source_file(&uri).unwrap();
    let parse = salp_source::json_parse(&probe.analysis.db, input);
    let reparsed = parse.reparsed_bytes().expect("the edit is spliced");
    assert!(reparsed < 32, "{reparsed}");
    let full = salp_json::JsonDocument::parse(text("12"));
    assert_eq!(parse.document().to_buffer(true), full.to_buffer(true));
    let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
    assert_eq!(
        snapshot.json_index().unwrap().tokens(),
        parse.tokens().tokens()
    );
    assert!(probe.shares_its_parse(&uri));
}

#[test]
fn deferred_json_completion_reuses_validation_context_and_splices_valid_edits() {
    let components = (0..120)
        .map(|index| format!(r#""demo:c{index}": {{"value": {index}}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let text = |family: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:a"}},"components":{{{components},"minecraft:type_family":{{"family":["{family}"]}}}}}}}}"#
        )
    };
    let mut probe = Probe::new(&[(PATH, text("m"))]);
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, text("m"), true);

    // Step 1: deferred completion inside a non-embedded string value shares
    // the parse and avoids scanning the document for embedded languages.
    let first = text("m");
    let at = first.find(r#"["m"]"#).unwrap() + 3;
    let (items, _) = probe
        .analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, at as u32), None, false)
        .unwrap();
    assert!(!items.is_empty());
    assert!(
        !probe
            .analysis
            .document(&uri)
            .unwrap()
            .effective_snapshot()
            .may_embed_at(at),
        "non-embedded family value should not trigger embedded scan"
    );

    // Step 2: rapid deferred edit inside the string value splices against the
    // previous deferred revision's shared parse without waiting for analysis.
    let second = text("mo");
    probe.edit(&uri, 2, second.clone(), true);
    let at2 = second.find(r#"["mo"]"#).unwrap() + 4;
    let (items2, _) = probe
        .analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, at2 as u32), None, false)
        .unwrap();
    assert!(!items2.is_empty());
    let file = probe.analysis.source_file(&uri).unwrap();
    let parse = salp_source::json_parse(&probe.analysis.db, file);
    let reparsed = parse
        .reparsed_bytes()
        .expect("deferred scalar edit should splice into previous shared parse");
    assert!(reparsed < 32, "{reparsed}");

    // Step 3: consecutive broken-JSON edits change nothing the document's
    // schema context reads, so it keeps the one validation context.
    let broken = |prefix: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:a"}},"components":{{{components},{prefix}}}}}}}"#
        )
    };
    let b1 = broken(r#""minecraft:h"#);
    let b1_at = b1.find(r#""minecraft:h"#).unwrap() + r#""minecraft:h"#.len();
    probe.edit(&uri, 3, b1, true);
    let _ = probe
        .analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, b1_at as u32), None, false)
        .unwrap();
    let schema = |probe: &Probe| {
        let file = probe.analysis.source_file(&uri).unwrap();
        crate::queries::active_schema(&probe.analysis.db, probe.analysis.project_input(&uri), file)
    };
    let before = schema(&probe);

    let b2 = broken(r#""minecraft:he"#);
    let b2_at = b2.find(r#""minecraft:he"#).unwrap() + r#""minecraft:he"#.len();
    probe.edit(&uri, 4, b2, true);
    let (items_b2, _) = probe
        .analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, b2_at as u32), None, false)
        .unwrap();
    assert!(items_b2.iter().any(|item| item.label == "minecraft:health"));
    assert!(Arc::ptr_eq(&before, &schema(&probe)));
}

/// A build may add names while a file has a transformer it did not run, so
/// the first and the last transformer of a file without an output both decide
/// whether a name is certainly unused.
#[test]
fn a_file_without_an_output_gets_and_loses_a_transformer() {
    const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"./BP","resourcePack":"./RP"}}"#;
    let root = "file:///transformed";
    let entity = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:pig"},"components":{},"events":{"demo:poke":{}}}}"#;
    let item = r#"{"minecraft:item":{"description":{"identifier":"demo:wand"}}}"#;
    let source: salp_revision::Revision = format!("/* @import(./base.json) */ {item}").into();
    let (wand, table) = ("BP/items/wand.json", "BP/loot_tables/a.json");
    let plain = r#"{"pools":[]}"#;
    let transformed = format!("/* @import(./base.json) */ {plain}");
    let file = |path: &str, source: &str| WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: source.into(),
    };
    let mut analysis = Analysis::try_new().unwrap();
    let store = salp_source::ArtifactStore::new();
    analysis.share_artifacts(Arc::clone(&store), None);
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: root.into(),
            config_source: CONFIG.into(),
            files: vec![
                file(wand, &source),
                file("BP/entities/pig.json", entity),
                file(table, plain),
            ],
            revision: 0,
        })
        .unwrap();
    store.publish_outputs(
        store.begin_outputs(),
        salp_source::OutputProvenance::Development {
            config: CONFIG.into(),
            editor: None,
        },
        vec![salp_source::EffectiveOutput {
            path: wand.into(),
            text: item.into(),
            authored: Some(source.clone()),
            inputs: vec![(wand.into(), source.clone())],
            global: false,
        }],
    );
    let is_unused = |analysis: &Analysis| {
        let uri = format!("{root}/BP/entities/pig.json");
        let job = analysis.prepare_project_diagnostics(&uri, Default::default());
        let findings = crate::run_diagnostics(job.unwrap()).findings.unwrap();
        findings
            .iter()
            .any(|finding| finding.rule == "std/entity/unreferenced-event")
    };
    analysis.commit_project_now();
    assert!(is_unused(&analysis));
    for (text, is_certain) in [(plain, true), (transformed.as_str(), false), (plain, true)] {
        analysis.apply_workspace_file_change(table, Some(text), None);
        analysis.commit_project_now();
        assert_eq!(is_unused(&analysis), is_certain, "{text}");
    }
}

/// `config.json` is a file of the project like any other: one no editor has
/// open is checked with its current text, also while that does not parse.
#[test]
fn a_changed_config_that_is_not_open_is_checked_again() {
    let root = "file:///configured";
    let wrong = r#"{"name":"test","packs":{"behaviorPack":"./BP"},"targetVersion":7}"#;
    let mut analysis = Analysis::try_new().unwrap();
    let config = r#"{"name":"test","packs":{"behaviorPack":"./BP"},"unknown":7}"#;
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: root.into(),
            config_source: config.into(),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: "config.json".into(),
                source: config.into(),
            }],
            revision: 0,
        })
        .unwrap();
    let findings = |analysis: &Analysis| {
        let uri = format!("{root}/config.json");
        let job = analysis.prepare_project_diagnostics(&uri, Default::default());
        let findings = crate::run_diagnostics(job.unwrap()).findings.unwrap();
        findings
            .into_iter()
            .map(|finding| finding.message)
            .collect::<Vec<_>>()
    };
    let first = findings(&analysis);
    assert!(!first.is_empty());
    let good = config.replace(r#","unknown":7"#, "");
    assert!(analysis.apply_workspace_file_change("config.json", Some(&good), None));
    assert_eq!(findings(&analysis), Vec::<String>::new());
    for broken in [wrong, "{"] {
        assert!(analysis.apply_workspace_file_change("config.json", Some(broken), None));
        let found = findings(&analysis);
        assert!(!found.is_empty() && found != first, "{found:?}");
    }
    analysis.apply_workspace_file_change("config.json", None, None);
    assert!(!analysis.contains_project_file(&format!("{root}/config.json")));
}

#[tokio::test]
async fn installing_extension_languages_supersedes_a_prepared_lint() {
    let mut probe = Probe::new(&[(
        PATH,
        format!("// salp-ignore missing/rule\n{}", entity("demo:a")),
    )]);
    let jobs = probe.analysis.prepare_lint(&[PATH.into()]);
    assert!(!jobs.is_empty());
    let fs = salp_fs::MemFs::with_files([("config.json", b"{}".as_slice())]);
    assert!(probe
        .analysis
        .set_languages(crate::Languages::load(&fs).await));
    assert!(jobs.run().is_none());
    let fresh = probe.analysis.prepare_lint(&[PATH.into()]).run().unwrap();
    assert!(
        fresh[0]
            .findings
            .iter()
            .any(|f| f.rule == "std/check/unused-ignore"
                && &fresh[0].source[f.range.clone()] == "missing/rule"),
        "{:?}",
        fresh[0].findings
    );
}

#[test]
fn a_due_membership_write_always_supersedes_its_readers() {
    use std::time::Duration;
    use web_time::Instant;
    let mut probe = Probe::new(&[]);
    let analysis = &mut probe.analysis;
    // Keep an ordinary batch of later edits pending while one new file
    // becomes due between editor polls.
    let later = Instant::now() + Duration::from_secs(60);
    for i in 0..512 {
        analysis.write_document_input(&probe_uri(i), "{}".into(), None, later, true);
    }
    fn probe_uri(i: usize) -> String {
        format!("file:///workspace/BP/entities/{i}.json")
    }
    for i in 512..528 {
        analysis.write_document_input(
            &probe_uri(i),
            "{}".into(),
            None,
            Instant::now() + Duration::from_millis(2),
            true,
        );
        let superseded = analysis.db.superseded();
        while !analysis.commit_project(None) {
            std::thread::yield_now();
        }
        assert!(superseded.load(std::sync::atomic::Ordering::Acquire));
    }
}

#[test]
fn removing_the_definition_clears_embedded_editor_languages() {
    let path = "custom/cow.json";
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"events":{"go":{"queue_command":{"command":"say hello"}}},"components":{"minecraft:experience_reward":{"on_death":"q.is_alive"}}}}"#;
    let mut probe = Probe::with_config(
        "file:///workspace",
        r#"{"name":"demo","packs":{"behaviorPack":"custom"}}"#,
        &[(path, source.into())],
    );
    let uri = probe.uri(path);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, source.into(), true);
    let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
    assert_eq!(snapshot.schema_context(), Some("entity"));
    assert!(!snapshot.embedded_mcfunction().is_empty());
    assert!(!snapshot.embedded_molang().is_empty());
    probe.analysis.apply_workspace_file_change(
        "config.json",
        Some(r#"{"name":"demo","packs":{"resourcePack":"custom"}}"#),
        None,
    );
    let snapshot = probe.analysis.document(&uri).unwrap().effective_snapshot();
    assert_eq!(snapshot.schema_context(), None);
    assert!(snapshot.embedded_mcfunction().is_empty());
    assert!(snapshot.embedded_molang().is_empty());
}

/// Edits hand on what the path says a file is. An open document must still
/// have the type a document opened now gets, after edits that only the content
/// can tell apart and after every change of the packs.
#[test]
fn edited_documents_keep_the_type_a_fresh_open_finds() {
    let configs = ["behaviorPack", "resourcePack", "skinPack"]
        .map(|pack| format!(r#"{{"name":"demo","packs":{{"{pack}":"custom"}}}}"#));
    let texts = [
        entity("demo:cow"),
        r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:sword"}}}"#.into(),
        "{}".into(),
        "{\"minecraft:entity\":".into(),
    ];
    // The path decides the first one, the content the second.
    let paths = ["custom/entities/cow.json", "custom/cow.json"];
    let files = paths.map(|path| (path, texts[0].clone()));
    let mut probe = Probe::with_config("file:///workspace", &configs[0], &files);
    let uris = paths.map(|path| probe.uri(path));
    for uri in &uris {
        let text = texts[0].clone();
        probe
            .analysis
            .open_document(uri.clone(), "json".into(), 1, text, true);
    }
    let mut seen = BTreeSet::new();
    let mut random = 0x9e37_79b9_u32;
    for version in 2..60 {
        random ^= random << 13;
        random ^= random >> 17;
        random ^= random << 5;
        let pick = |count: usize, shift: u32| (random >> shift) as usize % count;
        let uri = &uris[pick(2, 4)];
        match pick(3, 8) {
            0 => {
                let config = configs[pick(3, 12)].as_str();
                probe
                    .analysis
                    .apply_workspace_file_change("config.json", Some(config), None);
            }
            _ => probe.edit(uri, version, texts[pick(4, 12)].clone(), true),
        }
        for uri in &uris {
            let document = probe.analysis.document(uri).unwrap();
            let kept = document.snapshot.schema_context();
            let fresh = document.input.unwrap().definition(&probe.analysis.db);
            assert_eq!(kept, fresh, "{uri} at step {version}");
            seen.insert((uri.clone(), fresh));
        }
    }
    // Both documents had several types on the way.
    assert!(seen.len() >= 5, "{seen:?}");
}

#[test]
fn standard_config_target_version_reaches_json_diagnostics() {
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{"minecraft:breedable":{"combine_parent_colors":true}}}}"#;
    let mut probe = Probe::with_config(
        "file:///workspace",
        r#"{"targetVersion":"1.21.50"}"#,
        &[(PATH, source.into())],
    );
    let uri = probe.uri(PATH);
    probe
        .analysis
        .open_document(uri.clone(), "json".into(), 1, source.into(), false);
    let (_, file) = probe.analysis.findings_at(&uri, None).unwrap();
    assert!(
        file.findings
            .iter()
            .any(|f| f.rule == "std/schema/version-mismatch"
                && f.context.pointer.as_deref()
                    == Some(
                        "/minecraft:entity/components/minecraft:breedable/combine_parent_colors"
                    )),
        "{:?}",
        file.findings
    );
}

#[test]
fn switching_roots_drops_generated_files_even_with_identical_config() {
    let mut probe = Probe::new(&[]);
    probe.analysis.set_build(Some(
        &vec![salp_source::EffectiveOutput {
            path: PATH.into(),
            text: entity("demo:generated").into(),
            authored: None,
            inputs: vec![],
            global: false,
        }]
        .into(),
    ));
    assert!(probe.identifiers().contains("demo:generated"));
    probe
        .analysis
        .share_artifacts(salp_source::ArtifactStore::new(), None);
    probe
        .analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///other".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 0,
            files: vec![],
        })
        .unwrap();
    assert!(probe.identifiers().is_empty());
}

#[test]
fn output_uses_live_spelling_after_a_case_only_rename() {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///folded".into(),
            config_source: r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 0,
            files: vec![WorkspaceFileEntry {
                path: PATH.into(),
                bytes: None,
                source: entity("demo:a").into(),
            }],
        })
        .unwrap();
    let renamed = "BP/entities/Demo.json";
    let authored: salp_revision::Revision = entity("demo:b").into();
    analysis.apply_workspace_file_change(PATH, None, None);
    analysis.apply_workspace_file_change(renamed, Some(&authored), None);
    let store = salp_source::ArtifactStore::new();
    analysis.share_artifacts(store.clone(), None);
    store.publish_outputs(
        store.begin_outputs(),
        salp_source::OutputProvenance::Development {
            config: r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#.into(),
            editor: None,
        },
        vec![salp_source::EffectiveOutput {
            path: PATH.into(),
            text: entity("demo:built").into(),
            authored: Some(authored.clone()),
            inputs: vec![(PATH.into(), authored)],
            global: false,
        }],
    );
    assert!(analysis.adopt_effective_outputs());
    let mut names = BTreeSet::new();
    analysis
        .project_index()
        .unwrap()
        .for_each_declared_identifier(|_, _, id| {
            names.insert(id.to_owned());
        });
    assert_eq!(names, BTreeSet::from(["demo:built".to_owned()]));
}

fn folded_script_project(path: &str) -> Analysis {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///folded".into(),
            config_source: r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 1,
            files: vec![WorkspaceFileEntry {
                path: path.into(),
                bytes: None,
                source: "export {};".into(),
            }],
        })
        .unwrap();
    analysis
}

#[test]
fn a_script_open_before_seeding_has_one_input() {
    check_seeded_editor(false);
}

#[test]
fn closing_the_provisional_editor_keeps_a_newer_overlay() {
    check_seeded_editor(true);
}

fn check_seeded_editor(open_second: bool) {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    let snapshot = |files| WorkspaceSnapshot {
        root_uri: "file:///Work/Pack".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
        revision: 1,
        files,
    };
    analysis.install_project(snapshot(vec![])).unwrap();
    let uri = "file:///Work/Pack/BP/scripts/Main.ts";
    analysis.open_document(
        uri.into(),
        "typescript".into(),
        1,
        "const marker = 'unsaved';".into(),
        false,
    );
    analysis
        .install_project(snapshot(vec![WorkspaceFileEntry {
            path: "BP/scripts/main.ts".into(),
            source: "const marker = 'saved';".into(),
            bytes: None,
        }]))
        .unwrap();
    assert!(analysis.project_source("BP/scripts/Main.ts").is_none());
    let sources = analysis.typescript_sources().unwrap();
    assert!(!sources.files.contains_key("BP/scripts/Main.ts"));
    assert!(sources.files["BP/scripts/main.ts"].contains("unsaved"));
    if open_second {
        let exact = "file:///Work/Pack/BP/scripts/main.ts";
        analysis.open_document(
            exact.into(),
            "typescript".into(),
            1,
            "const newer = true;".into(),
            false,
        );
        analysis.close_document(uri).unwrap();
        assert_eq!(
            analysis
                .project_source("BP/scripts/main.ts")
                .unwrap()
                .as_ref(),
            "const newer = true;"
        );
        analysis.close_document(exact).unwrap();
    } else {
        analysis.close_document(uri).unwrap();
    }
    assert_eq!(
        analysis.typescript_sources().unwrap().files["BP/scripts/main.ts"].as_ref(),
        "const marker = 'saved';"
    );
}

#[test]
fn script_hover_uses_the_open_root_spelling_on_a_folded_host() {
    folded_script_hover(
        "file:///Users/demo/addon",
        "file:///users/demo/Addon/BP/scripts/main.ts",
    );
}

#[test]
fn network_root_script_hover_uses_unsaved_text() {
    folded_script_hover(
        "file://server/Pack",
        "file://server/pack/BP/scripts/main.ts",
    );
}

#[test]
fn config_diagnostics_use_the_captured_spelling() {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///Work/Pack".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 1,
            files: vec![
                WorkspaceFileEntry {
                    path: "BP/scripts/main.ts".into(),
                    source: "export {};".into(),
                    bytes: None,
                },
                WorkspaceFileEntry {
                    path: "tsconfig.json".into(),
                    source: "{}".into(),
                    bytes: None,
                },
            ],
        })
        .unwrap();
    let uri = "file:///work/Pack/TsConfig.json";
    let source = r#"{"compilerOptions":{"unknownBatchOption":true},"include":["BP/scripts/*.ts"]}"#;
    analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
    let snapshot = analysis.script_snapshot(Some(uri)).unwrap();
    let expected = snapshot
        .findings("file:///Work/Pack/tsconfig.json", source)
        .unwrap();
    assert!(!expected.is_empty());
    assert_eq!(snapshot.findings(uri, source).unwrap(), expected);
}

#[test]
fn a_respelled_script_has_one_input() {
    folded_script_hover("file:///Work/Pack", "file:///work/Pack/BP/scripts/Main.ts");
}

fn folded_script_hover(root: &str, uri: &str) {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: root.into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 1,
            files: vec![WorkspaceFileEntry {
                path: "BP/scripts/main.ts".into(),
                source: "const marker = 'saved';".into(),
                bytes: None,
            }],
        })
        .unwrap();
    analysis.open_document(
        uri.into(),
        "typescript".into(),
        1,
        "const marker = 'unsaved';\nmarker;".into(),
        false,
    );
    let sources = analysis.typescript_sources().unwrap();
    assert_eq!(
        sources
            .files
            .keys()
            .filter(|key| key.eq_ignore_ascii_case("BP/scripts/main.ts"))
            .count(),
        1
    );
    assert!(sources.files["BP/scripts/main.ts"].contains("unsaved"));
    let hover = analysis
        .typescript_request(
            "textDocument/hover",
            &serde_json::json!({
                "textDocument":{"uri":uri},"position":{"line":1,"character":2}
            }),
        )
        .unwrap()
        .unwrap();
    assert!(hover.to_string().contains("unsaved"), "{hover}");
    let edits = analysis
        .typescript_request(
            "textDocument/rename",
            &serde_json::json!({
                "textDocument":{"uri":uri},"position":{"line":1,"character":2},"newName":"updated"
            }),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        edits["changes"][uri].as_array().map(Vec::len),
        Some(2),
        "{edits}"
    );
    analysis.close_document(uri).unwrap();
    assert_eq!(
        analysis.typescript_sources().unwrap().files["BP/scripts/main.ts"].as_ref(),
        "const marker = 'saved';"
    );
}

#[test]
fn renaming_a_script_never_edits_a_different_open_buffer() {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    let path = "BP/scripts/main.ts";
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///Work/Pack".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 1,
            files: vec![WorkspaceFileEntry {
                path: path.into(),
                source: "export {};".into(),
                bytes: None,
            }],
        })
        .unwrap();
    let alias = "file:///work/Pack/BP/scripts/main.ts";
    let exact = "file:///Work/Pack/BP/scripts/main.ts";
    analysis.open_document(
        alias.into(),
        "typescript".into(),
        1,
        "const first = 1; first;".into(),
        false,
    );
    analysis.open_document(
        exact.into(),
        "typescript".into(),
        1,
        "const second = 2; second;".into(),
        false,
    );
    let inactive = analysis.typescript_request(
        "textDocument/rename",
        &serde_json::json!({"textDocument":{"uri":alias},"position":{"line":0,"character":8},"newName":"updated"}),
    ).unwrap().unwrap();
    assert!(inactive.is_null(), "{inactive}");
    let edits = analysis
        .typescript_request(
            "textDocument/rename",
            &serde_json::json!({
                "textDocument":{"uri":exact},"position":{"line":0,"character":8},"newName":"updated"
            }),
        )
        .unwrap()
        .unwrap();
    assert!(edits["changes"].get(alias).is_none(), "{edits}");
    assert_eq!(
        edits["changes"][exact][0]["range"]["end"]["character"], 12,
        "{edits}"
    );
}

#[test]
fn folded_script_diagnostics_require_the_active_buffer() {
    let path = "BP/scripts/main.ts";
    let mut analysis = folded_script_project(path);
    let exact = analysis.project_file_uri(path).unwrap();
    let alias = exact.replace("BP/scripts", "bp/scripts");
    let good = "const x: number = 1;";
    let bad = "const x: number = 'bad';";
    analysis.open_document(alias.clone(), "typescript".into(), 1, good.into(), false);
    analysis.open_document(exact.clone(), "typescript".into(), 1, bad.into(), false);
    let snapshot = analysis.script_snapshot(Some(&exact)).unwrap();
    assert!(!snapshot.findings(&exact, bad).unwrap().is_empty());
    assert!(snapshot.findings(&alias, good).unwrap().is_empty());
}

#[test]
fn folded_script_rename_skips_an_overlapping_disk_spelling() {
    let path = "BP/scripts/main.ts";
    let new = "BP/scripts/Main.ts";
    let mut analysis = folded_script_project(path);
    let lib = "BP/scripts/lib.ts";
    let target = analysis.project_file_uri(lib).unwrap();
    let editor = analysis.project_file_uri(new).unwrap();
    let saved = "import { x } from './lib'; console.log(x);";
    analysis.apply_workspace_file_change(path, Some(saved), None);
    analysis.open_document(
        target.clone(),
        "typescript".into(),
        1,
        "export const x = 1;".into(),
        false,
    );
    analysis.open_document(
        editor.clone(),
        "typescript".into(),
        1,
        "export {};".into(),
        false,
    );
    let rename = |analysis: &Analysis| {
        analysis.typescript_request("textDocument/rename", &serde_json::json!({
            "textDocument":{"uri":target},"position":{"line":0,"character":13},"newName":"updated"
        })).unwrap().unwrap()
    };
    assert!(rename(&analysis)["changes"].get(&target).is_some());
    analysis.apply_workspace_file_change(new, Some(saved), None);
    let edits = rename(&analysis);
    assert!(edits["changes"].get(&target).is_some(), "{edits}");
    assert!(edits["changes"].get(&editor).is_none(), "{edits}");
    analysis.close_document(&editor).unwrap();
    assert!(rename(&analysis)["changes"].get(&editor).is_some());
}

#[test]
fn a_script_renamed_by_case_while_open_keeps_its_new_path() {
    let old = "BP/scripts/main.ts";
    let new = "BP/scripts/Main.ts";
    let mut analysis = folded_script_project(old);
    let editor = analysis.project_file_uri(new).unwrap();
    analysis.open_document(
        editor.clone(),
        "typescript".into(),
        1,
        "export const edited = 1;".into(),
        false,
    );
    analysis.apply_workspace_file_change(old, None, None);
    analysis.apply_workspace_file_change(new, Some("export {};"), None);
    let sources = analysis.typescript_sources().unwrap();
    assert!(!sources.files.contains_key(old));
    assert_eq!(sources.files[new].as_ref(), "export const edited = 1;");
}

#[test]
fn closing_the_old_spelling_after_a_case_only_rename_keeps_one_file() {
    let renamed = "BP/entities/Demo.json";
    for close_first in [false, true] {
        let mut analysis = Analysis::try_new().unwrap();
        analysis.set_case_insensitive_paths(true);
        let source = entity("demo:a");
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///folded".into(),
                config_source: r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 1,
                files: vec![WorkspaceFileEntry {
                    path: PATH.into(),
                    bytes: None,
                    source: source.as_str().into(),
                }],
            })
            .unwrap();
        let old = format!("file:///folded/{PATH}");
        let new = format!("file:///folded/{renamed}");
        for uri in [&old, &new] {
            analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        }
        analysis.apply_workspace_file_change(PATH, None, None);
        if close_first {
            analysis.close_document(&old).unwrap();
        }
        analysis.apply_workspace_file_change(renamed, Some(&source), None);
        if !close_first {
            analysis.close_document(&old).unwrap();
        }
        assert_eq!(analysis.project_files_under("BP/entities"), [renamed]);
        analysis.close_document(&new).unwrap();
        assert_eq!(analysis.project_files_under("BP/entities"), [renamed]);
    }
}

#[test]
fn an_entity_open_before_seeding_resolves_its_index_entry() {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    let snapshot = |files| WorkspaceSnapshot {
        root_uri: "file:///folded".into(),
        config_source: r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#.into(),
        revision: 1,
        files,
    };
    analysis.install_project(snapshot(vec![])).unwrap();
    let uri = "file:///folded/BP/entities/Demo.json";
    analysis.open_document(uri.into(), "json".into(), 1, entity("demo:a"), false);
    analysis
        .install_project(snapshot(vec![WorkspaceFileEntry {
            path: PATH.into(),
            bytes: None,
            source: entity("demo:a").as_str().into(),
        }]))
        .unwrap();
    assert_eq!(analysis.project_relative_path(uri).as_deref(), Some(PATH));
    assert!(analysis.project_source_file(uri).is_some());
}

#[test]
fn folded_script_identical_editors_can_both_hover() {
    let path = "BP/scripts/main.ts";
    let mut analysis = folded_script_project(path);
    let exact = analysis.project_file_uri(path).unwrap();
    let alias = exact.replace("BP/scripts", "bp/scripts");
    for uri in [&exact, &alias] {
        analysis.open_document(
            uri.clone(),
            "typescript".into(),
            1,
            "const marker = 3; marker;".into(),
            false,
        );
    }
    for uri in [&exact, &alias] {
        let hover = analysis
            .typescript_request(
                "textDocument/hover",
                &serde_json::json!({
                    "textDocument":{"uri":uri},"position":{"line":0,"character":8}
                }),
            )
            .unwrap()
            .unwrap();
        assert!(hover.to_string().contains("marker"), "{uri}: {hover}");
    }
}

#[test]
fn folded_script_identical_editors_rename_the_requesting_buffer() {
    let path = "BP/scripts/main.ts";
    let mut analysis = folded_script_project(path);
    let exact = analysis.project_file_uri(path).unwrap();
    let alias = exact.replace("BP/scripts", "bp/scripts");
    for uri in [&exact, &alias] {
        analysis.open_document(
            uri.clone(),
            "typescript".into(),
            1,
            "const marker = 3; marker;".into(),
            false,
        );
    }
    for uri in [&exact, &alias] {
        let rename = analysis.typescript_request("textDocument/rename", &serde_json::json!({
            "textDocument":{"uri":uri},"position":{"line":0,"character":8},"newName":"updated"
        })).unwrap().unwrap();
        assert_eq!(
            rename["changes"][uri].as_array().map(Vec::len),
            Some(2),
            "{uri}: {rename}"
        );
    }
}

#[test]
fn escaped_script_alias_cannot_receive_another_editors_rename() {
    let path = "BP/scripts/main.ts";
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///test".into(),
            config_source: r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#.into(),
            revision: 1,
            files: vec![WorkspaceFileEntry {
                path: path.into(),
                bytes: None,
                source: "export {};".into(),
            }],
        })
        .unwrap();
    let exact = analysis.project_file_uri(path).unwrap();
    let escaped = exact.replace("main.ts", "%6Dain.ts");
    analysis.open_document(
        escaped.clone(),
        "typescript".into(),
        1,
        "const x = 123456; x;".into(),
        false,
    );
    analysis.open_document(
        exact,
        "typescript".into(),
        1,
        "const longer = 2; longer;".into(),
        false,
    );
    let response = analysis.typescript_request("textDocument/rename", &serde_json::json!({
        "textDocument":{"uri":escaped}, "position":{"line":0,"character":6}, "newName":"updated"
    })).unwrap().unwrap();
    assert!(response["changes"].get(&escaped).is_none(), "{response}");
}

#[test]
fn sweep_counts_authored_scripts_until_the_last_lane_leaves() {
    let path = "tools/loose.d.MTS";
    let mut probe = Probe::new(&[(path, String::new()), (PATH, entity("demo:a"))]);
    let uri = probe.uri(path);
    let analysis = &mut probe.analysis;
    let scripts = |a: &Analysis| a.sweep_inputs().unwrap().has_script_inputs();
    assert!(scripts(analysis));
    analysis.open_document(uri.clone(), "typescript".into(), 1, String::new(), false);
    analysis.apply_workspace_file_change("tools", None, None);
    assert!(scripts(analysis));
    analysis.close_document(&uri);
    assert!(!scripts(analysis));
    analysis.apply_workspace_file_change("outside.jsx", Some(""), None);
    analysis.apply_workspace_file_change("outside.jsx", Some("updated"), None);
    assert!(scripts(analysis));
    analysis.apply_workspace_file_change("outside.jsx", None, None);
    assert!(!scripts(analysis));
}
