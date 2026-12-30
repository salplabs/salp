use salp_bedrock::{BedrockProjectFile, BedrockProjectIndex};
use salp_bedrock_catalog::BedrockProjectSettings;
use std::sync::Arc;
#[test]
fn translations_keep_shared_source_and_last_values() {
    let source: Arc<str> = "## header\r\na=First\r\nb=Bee\t# note\r\na=Last 😀\r\n".into();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source: source.clone().into(),
            },
            BedrockProjectFile {
                path: "RP/texts/de_DE.lang".into(),
                source: "a=DE".into(),
            },
        ],
    );
    let document = index.language_document("RP/texts/en_US.lang").unwrap();
    assert!(std::ptr::eq(document.source(), source.as_ref()));
    assert_eq!(document.trivia().comments().len(), 2);
    let translations = index.translation_matches("a");
    assert_eq!(translations.len(), 2);
    let entry = translations
        .iter()
        .find(|entry| entry.locale == "en_US")
        .unwrap();
    assert_eq!(entry.value, "Last 😀");
    assert_eq!(&source[entry.key_range.clone()], "a");
    assert_eq!(
        entry.value.as_ptr(),
        source[source.find("Last").unwrap()..].as_ptr()
    );
    // Serialization retains the public owned wire shape.
    let wire = serde_json::to_value(entry.to_owned()).unwrap();
    assert_eq!(wire["value"], "Last 😀");
    assert!(index.translation_matches("missing").is_empty());
}
