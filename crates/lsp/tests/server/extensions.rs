use super::common::*;

/// A project extension's language, from its manifest and `.wasm` file: the
/// server lists it to the client and reads files with its extension.
#[tokio::test]
async fn a_project_extension_language_is_loaded_listed_and_used() {
    let Some(guest) = salp_extension_host::testing::yaml_guest() else {
        return;
    };
    let fs = salp_fs::MemFs::with_files([
        (
            "salp/extensions/notes/manifest.json",
            br##"{"id":"notes","name":"Notes","version":"1.0.0","contributes":{"languages":[{"id":"notes","extensions":[".notes"],"path":"notes.wasm","lineComment":"#","lexer":{"keywords":"note"}}]}}"##
                .as_slice(),
        ),
        ("salp/extensions/notes/notes.wasm", guest),
    ]);
    let languages = salp_lsp::Languages::load(&fs).await;
    assert!(languages.errors().is_empty(), "{:?}", languages.errors());

    let mut server = Dispatcher::try_new().unwrap();
    assert!(
        server.set_languages(languages.clone()).is_empty(),
        "before initialize"
    );
    server.handle(request(0, "initialize", json!({"capabilities": {}})));
    let listed = server.set_languages(salp_lsp::Languages::default());
    assert_eq!(listed.len(), 1);
    let listed = server.set_languages(languages);
    let notes = listed[0]["params"]["languages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|language| language["id"] == "notes")
        .unwrap_or_else(|| panic!("{listed:?}"));
    assert_eq!(notes["extensions"], json!([".notes"]));
    assert_eq!(notes["lineComment"], "#");
    assert_eq!(notes["lexer"]["keywords"], "note");

    let uri = "file:///workspace/BP/todo.notes";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {"uri": uri, "languageId": "plaintext", "version": 1, "text": "a: [1,\n"}
        }),
    ));
    let published = opened
        .iter()
        .find(|message| message["method"] == "textDocument/publishDiagnostics")
        .unwrap_or_else(|| panic!("{opened:?}"));
    assert!(
        published["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|diagnostic| diagnostic["code"] == "notes/syntax"),
        "{published}"
    );
}

#[tokio::test]
async fn broken_extensions_are_reported_and_left_out() {
    let fs = salp_fs::MemFs::with_files([
        (
            "salp/extensions/broken/manifest.json",
            br#"{"id":"broken","name":"Broken","version":"1","author":"me","contributes":{"languages":[{"id":"broken","extensions":[".broken"]}]}}"#
                .as_slice(),
        ),
        (
            "salp/extensions/notes/manifest.json",
            br#"{"id":"notes","name":"Notes","version":"1.0.0","contributes":{"languages":[{"id":"notes","extensions":[".notes"],"path":"notes.wasm"}]}}"#,
        ),
    ]);
    let languages = salp_lsp::Languages::load(&fs).await;
    assert_eq!(languages.errors().len(), 2);
    assert!(languages.detect("file:///a.notes", "").is_none());
    let mut server = Dispatcher::try_new().unwrap();
    server.set_languages(languages);
    let listed = server.handle(request(0, "initialize", json!({"capabilities": {}})));
    let listed = &listed[1..];
    let error = |index: usize| listed[0]["params"]["errors"][index].as_str().unwrap();
    assert!(error(0).starts_with("invalid salp/extensions/broken/manifest.json: "));
    assert!(error(1).starts_with("extension `notes`: salp/extensions/notes/notes.wasm: "));
}

#[tokio::test]
async fn the_yaml_guest_loads_with_its_standalone_manifest() {
    let Some(guest) = salp_extension_host::testing::yaml_guest() else {
        return;
    };
    let source = include_str!("../../../../extensions/yaml/manifest.json");
    let manifest =
        salp_project_config::extension::ExtensionManifest::parse(source, "yaml").unwrap();
    let path = format!(
        "salp/extensions/yaml/{}",
        manifest.contributes.languages[0].path.as_deref().unwrap()
    );
    assert_eq!(path, "salp/extensions/yaml/salp_extension_yaml.wasm");
    let fs = salp_fs::MemFs::with_files([
        ("salp/extensions/yaml/manifest.json", source.as_bytes()),
        (path.as_str(), guest),
    ]);
    let languages = salp_lsp::Languages::load(&fs).await;
    assert!(languages.errors().is_empty(), "{:?}", languages.errors());
    let language = languages.detect("example.YML", "").unwrap();
    let projection = language
        .module
        .project("num: 9007199254740993", None)
        .unwrap();
    assert_eq!(
        projection
            .document
            .root()
            .unwrap()
            .get("num")
            .unwrap()
            .as_u64(),
        Some(9007199254740993)
    );
    let source = "value: TRUE";
    let request = salp_extension_host::QuickFixRequest {
        kind: salp_extension_host::QuickFixKind::ExpectedString,
        message: "Expected string, found boolean.",
        range: 7..source.len(),
    };
    let fix = language.quick_fix(source, request).unwrap();
    assert_eq!(fix.text, "'TRUE'");
    assert_eq!(&source[fix.range], "TRUE");
}
