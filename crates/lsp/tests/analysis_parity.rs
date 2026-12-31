//! Batch findings use source bytes while the adapter publishes UTF-16 positions.
use salp_analysis::{
    Analysis, ProjectDiagnostics, Severity, WorkspaceFileEntry, WorkspaceSnapshot,
};
use salp_lsp::Dispatcher;
use serde_json::json;

const PATH: &str = "BP/entities/unicode.json";
const URI: &str = "file:///workspace/BP/entities/unicode.json";
const SOURCE: &str = "{\"emoji\":\"😀\",\"a\":1,}";

fn snapshot() -> WorkspaceSnapshot {
    WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"check":{"rules":{"std/json/syntax":"error"}}}}"#.into(),
        files: vec![WorkspaceFileEntry { bytes: None, path: PATH.into(), source: SOURCE.into() }],
        revision: 1,
    }
}

#[test]
fn batch_findings_preserve_editor_rule_severity_and_unicode_fix_bytes() {
    let project = ProjectDiagnostics::new(snapshot()).unwrap();
    let files = project.analyze(&[PATH.into()]);
    let syntax = files[0]
        .findings
        .iter()
        .find(|finding| finding.rule == "std/json/syntax")
        .unwrap();
    assert_eq!(syntax.severity, Severity::Error);
    let comma = SOURCE.rfind(',').unwrap();
    assert_eq!(syntax.range, comma..comma + 1);
    let edit = syntax
        .fixes
        .iter()
        .flat_map(|fix| &fix.edits)
        .find(|edit| edit.range == syntax.range)
        .unwrap();
    assert!(edit.new_text.is_empty());
    let mut fixed = SOURCE.to_owned();
    fixed.replace_range(edit.range.clone(), &edit.new_text);
    assert!(serde_json::from_str::<serde_json::Value>(&fixed).is_ok());

    let mut server = Dispatcher::with_workspace(snapshot()).unwrap();
    let responses = server.handle(
        json!({"method":"textDocument/didOpen", "params":{"textDocument":{
            "uri":URI,"languageId":"json","version":1,"text":SOURCE
        }}}),
    );
    let published = responses
        .iter()
        .find_map(|response| response.pointer("/params/diagnostics"))
        .unwrap();
    let diagnostic = published
        .as_array()
        .unwrap()
        .iter()
        .find(|diagnostic| diagnostic["message"] == syntax.message)
        .unwrap();
    assert_eq!(diagnostic["data"]["rule"], syntax.rule.as_ref());
    assert_eq!(diagnostic["severity"], 1);
    assert_eq!(
        diagnostic["range"]["start"]["character"],
        SOURCE[..comma].encode_utf16().count()
    );
}

#[test]
fn prepared_lint_uses_unsaved_text_and_is_revoked_by_a_later_edit() {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(snapshot()).unwrap();
    analysis.open_document(URI.into(), "json".into(), 1, "{}".into(), false);
    let clean = analysis.prepare_lint(&[PATH.into()]).run().unwrap();
    assert_eq!(clean[0].source.as_ref(), "{}");
    assert!(clean[0]
        .findings
        .iter()
        .all(|finding| finding.rule != "std/json/syntax"));
    let stale = analysis.prepare_lint(&[PATH.into()]);
    analysis.open_document(URI.into(), "json".into(), 2, SOURCE.into(), false);
    assert!(stale.run().is_none());
    let fresh = analysis.prepare_lint(&[PATH.into()]).run().unwrap();
    assert_eq!(fresh[0].source.as_ref(), SOURCE);
    assert!(fresh[0]
        .findings
        .iter()
        .any(|finding| finding.rule == "std/json/syntax"));
}

#[test]
fn typed_schema_context_and_fixes_survive_unicode_and_client_metadata_changes() {
    let uri = "file:///workspace/BP/entities/arrow.json";
    let source = concat!(
        "// 😀 schema context\r\n",
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"a:b"},"#,
        r#""components":{"minecraft:projectile":{"power":1,"lifetime":1}}}}"#
    );
    let pointer = "/minecraft:entity/components/minecraft:projectile/lifetime";
    let mut analysis = Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "jsonc".into(), 1, source.into(), false);
    let (_, file) = analysis.findings_at(uri, Some(1)).unwrap();
    let finding = file
        .findings
        .iter()
        .find(|finding| finding.context.subcode.as_deref() == Some("removed"))
        .unwrap();
    assert_eq!(finding.rule, "std/schema/version-mismatch");
    assert_eq!(finding.context.definition.as_deref(), Some("entity"));
    assert_eq!(finding.context.pointer.as_deref(), Some(pointer));
    assert_eq!(&source[finding.range.clone()], "\"lifetime\"");
    assert!(finding.help.as_deref().is_some_and(|help| !help.is_empty()));
    let fix = finding.fixes.first().expect("canonical schema edit");
    let edit = &fix.edits[0];
    let mut fixed = source.to_owned();
    fixed.replace_range(edit.range.clone(), &edit.new_text);
    assert!(!fixed.contains("lifetime"));
    assert!(fixed.contains("format_version"));

    let mut server = Dispatcher::try_new().unwrap();
    let opened = server.handle(
        json!({"method":"textDocument/didOpen", "params":{"textDocument":{
            "uri":uri,"languageId":"jsonc","version":1,"text":source
        }}}),
    );
    let mut diagnostic = opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|diagnostic| diagnostic["data"]["subcode"] == "removed")
        .unwrap()
        .clone();
    assert_eq!(diagnostic["data"]["pointer"], pointer);
    assert_eq!(diagnostic["data"]["path"], pointer);
    assert_eq!(diagnostic["data"]["rule"], finding.rule.as_ref());
    // Clients may omit or replace diagnostic data. Fix computation must use the
    // retained source and typed findings rather than deserialize that payload.
    diagnostic["data"] =
        json!({"fixes":[{"title":"Remove format version","pointer":"/format_version"}]});
    let actions = server.handle(json!({"jsonrpc":"2.0","id":1,"method":"textDocument/codeAction","params":{
        "textDocument":{"uri":uri},"range":diagnostic["range"],"context":{"diagnostics":[diagnostic]}
    }}));
    let action = actions[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|action| action["title"] == fix.title)
        .unwrap();
    let edit = &action["edit"]["changes"][uri][0];
    let expected_start = source[..finding.fixes[0].edits[0].range.start]
        .rsplit('\n')
        .next()
        .unwrap()
        .encode_utf16()
        .count();
    assert_eq!(edit["range"]["start"]["line"], 1);
    assert_eq!(edit["range"]["start"]["character"], expected_start);
}

#[test]
fn prepared_jobs_return_native_spans_and_the_captured_source() {
    use std::sync::{atomic::AtomicBool, Arc};
    let mut analysis = Analysis::try_new().unwrap();
    let uri = "file:///workspace/test.mcfunction";
    let source = "# 😀\r\n  tag @s add 😀 extra\r\n";
    analysis.open_document(uri.into(), "mcfunction".into(), 4, source.into(), false);
    let job = analysis
        .prepare_document_diagnostics(uri, Arc::new(AtomicBool::new(false)))
        .unwrap();
    let result = salp_analysis::run_diagnostics(job);
    assert_eq!(result.version, 4);
    assert_eq!(result.source.as_ref(), source);
    let finding = result
        .findings
        .as_ref()
        .unwrap()
        .iter()
        .find(|finding| finding.message.contains("Invalid argument"))
        .unwrap();
    let start = source.find("extra").unwrap();
    assert_eq!(finding.range, start..start + "extra".len());
    let diagnostic =
        &salp_analysis::findings_to_lsp(&result.source, std::slice::from_ref(finding))[0];
    assert_eq!(diagnostic.range.start, lsp_types::Position::new(1, 16));
    assert_eq!(finding.rule, "std/mcfunction/command");

    let cancelled = Arc::new(AtomicBool::new(true));
    let job = analysis
        .prepare_document_diagnostics(uri, cancelled)
        .unwrap();
    assert!(salp_analysis::run_diagnostics(job).findings.is_none());
}

#[test]
fn schema_quick_fixes_remain_attributed_when_diagnostics_share_a_range() {
    let uri = "file:///workspace/BP/manifest.json";
    let source = "{\"format_version\":2}";
    let mut analysis = Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
    let (_, file) = analysis.findings_at(uri, Some(1)).unwrap();
    let target = file
        .findings
        .iter()
        .find(|finding| {
            !finding.fixes.is_empty()
                && file.findings.iter().any(|other| {
                    other.message != finding.message
                        && other.range == finding.range
                        && other.code == finding.code
                        && !other.fixes.is_empty()
                })
        })
        .expect("several required properties share the object span");
    let expected = target
        .fixes
        .iter()
        .map(|fix| fix.title.clone())
        .chain([format!("Ignore `{}` here", target.rule)])
        .collect::<Vec<_>>();
    let mut server = Dispatcher::try_new().unwrap();
    let opened = server.handle(
        json!({"method":"textDocument/didOpen", "params":{"textDocument":{
            "uri":uri,"languageId":"json","version":1,"text":source
        }}}),
    );
    let diagnostic = opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|diagnostic| diagnostic["message"] == target.message)
        .unwrap();
    let actions = server.handle(json!({"jsonrpc":"2.0","id":1,"method":"textDocument/codeAction","params":{
        "textDocument":{"uri":uri},"range":diagnostic["range"],"context":{"diagnostics":[diagnostic]}
    }}));
    let actual = actions[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .map(|action| action["title"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(actual, expected);
}

#[test]
fn ignore_comments_silence_the_same_findings_in_the_editor_and_lint() {
    let path = "BP/functions/a.mcfunction";
    let uri = "file:///workspace/BP/functions/a.mcfunction";
    let ignored =
        "# salp-ignore std/mcfunction/*\nnotacommand\n# salp-ignore std/molang/*\nsay hi\n";
    let mut project = snapshot();
    project.files = vec![WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: ignored.into(),
    }];
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(project).unwrap();
    let open = |analysis: &mut Analysis, version: i32, source: &str| {
        analysis.open_document(
            uri.into(),
            "mcfunction".into(),
            version,
            source.into(),
            false,
        );
        let (_, editor) = analysis.findings_at(uri, Some(version)).unwrap();
        let lint = analysis.prepare_lint(&[path.into()]).run().unwrap();
        assert_eq!(editor.findings, lint[0].findings);
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let job = analysis
            .prepare_document_diagnostics(uri, cancelled)
            .unwrap();
        assert_eq!(
            salp_analysis::run_diagnostics(job).findings.unwrap(),
            editor.findings
        );
        editor
            .findings
            .into_iter()
            .map(|finding| finding.rule)
            .collect::<Vec<_>>()
    };
    assert_eq!(open(&mut analysis, 1, ignored), ["std/check/unused-ignore"]);
    let reported = open(&mut analysis, 2, "# note\nnotacommand\n");
    assert_eq!(reported.len(), 1);
    assert!(reported[0].starts_with("std/mcfunction/"));
}

#[tokio::test]
async fn installed_extensions_decide_which_ignores_name_a_missing_one() {
    let path = "BP/functions/a.mcfunction";
    let uri = "file:///workspace/BP/functions/a.mcfunction";
    let source = "# salp-ignore todo/no-todo\nsay hi\n";
    let mut project = snapshot();
    project.files = vec![WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: source.into(),
    }];
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(project).unwrap();
    analysis.open_document(uri.into(), "mcfunction".into(), 1, source.into(), false);
    let rules = |analysis: &mut Analysis| {
        let (_, editor) = analysis.findings_at(uri, Some(1)).unwrap();
        let lint = analysis.prepare_lint(&[path.into()]).run().unwrap();
        assert_eq!(editor.findings, lint[0].findings);
        let rules = editor.findings.into_iter().map(|finding| finding.rule);
        rules.collect::<Vec<_>>()
    };
    // Nobody listed the project's extensions yet.
    assert!(rules(&mut analysis).is_empty());

    let none = salp_analysis::Languages::load(&salp_fs::MemFs::new()).await;
    let todo = salp_analysis::Languages::load(&salp_fs::MemFs::with_files([(
        "salp/extensions/todo/manifest.json",
        br#"{"id":"todo","name":"todo","version":"1.0.0"}"#.as_slice(),
    )]))
    .await;
    let mut swept = analysis.sweep_inputs();
    let mut fingerprint = analysis.project_sweep_fingerprint();
    for (languages, expected) in [
        (&none, &["std/check/unused-ignore"][..]),
        (&todo, &[]),
        (&none, &["std/check/unused-ignore"]),
    ] {
        assert!(analysis.set_languages(languages.clone()));
        assert_eq!(rules(&mut analysis), expected);
        // Closed files and cached lint results are checked again.
        assert_ne!(analysis.sweep_inputs(), swept);
        assert_ne!(analysis.project_sweep_fingerprint(), fingerprint);
        swept = analysis.sweep_inputs();
        fingerprint = analysis.project_sweep_fingerprint();
    }
    assert!(!analysis.set_languages(none));
}
