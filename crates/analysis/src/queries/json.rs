pub use salp_bedrock::index_queries::JsonDiagnosticEntry;

use salp_source::SourceFile;

use super::{parsed_document, SalpDatabase};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonParseView {
    pub syntax_ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonIndexView {
    pub token_count: u32,
}

/// The parsed document already owns these diagnostics. Borrow them
/// directly so a malformed revision has one copy and one invalidation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonAnalysisView<'db> {
    pub syntax_ok: bool,
    pub diagnostics: &'db [JsonDiagnosticEntry],
}

/// One parse → index summary + syntax diagnostics for a JSON/JSONC file.
pub(crate) fn json_analysis(db: &SalpDatabase, file: SourceFile) -> JsonAnalysisView<'_> {
    let parsed = parsed_document(db, file);
    JsonAnalysisView {
        syntax_ok: parsed.strict().is_some(),
        diagnostics: &parsed.diagnostics,
    }
}

/// Strict JSONC parse for Bedrock-aligned syntax checking.
pub fn json_parse(db: &SalpDatabase, file: SourceFile) -> JsonParseView {
    let analysis = json_analysis(db, file);
    JsonParseView {
        syntax_ok: analysis.syntax_ok,
    }
}

/// Source index for navigation and completion (matches LSP happy/error paths).
pub fn json_index(db: &SalpDatabase, file: SourceFile) -> JsonIndexView {
    // Reading the count scans the tokens; syntax checks alone do not.
    let parsed = parsed_document(db, file);
    JsonIndexView {
        token_count: parsed
            .json_index
            .tokens()
            .len()
            .try_into()
            .unwrap_or(u32::MAX),
    }
}

/// Syntax diagnostics for one JSON/JSONC file (schema validation is separate).
pub fn json_diagnostics(db: &SalpDatabase, file: SourceFile) -> &[JsonDiagnosticEntry] {
    json_analysis(db, file).diagnostics
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_queries_follow_the_content_and_old_snapshots_keep_theirs() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(
            db.write(),
            "pack/manifest.json".into(),
            r#"{"format_version":1}"#.into(),
            false,
        );

        assert!(json_parse(&db, file).syntax_ok);
        assert_eq!(json_index(&db, file).token_count, 5);
        assert!(json_diagnostics(&db, file).is_empty());

        let before = db.clone();
        file.set_revision(db.write(), r#"{"format_version":1"#.into());
        assert!(!json_parse(&db, file).syntax_ok);
        let diagnostics = json_diagnostics(&db, file);
        assert_eq!(diagnostics.len(), 1);
        assert!(std::ptr::eq(
            diagnostics,
            parsed_document(&db, file).diagnostics.as_ref()
        ));
        // Error path still builds a scan index for navigation.
        assert!(json_index(&db, file).token_count > 0);
        assert!(json_parse(&before, file).syntax_ok);
    }
}
