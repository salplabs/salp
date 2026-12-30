//! Lightweight path classification for query routing (no Bedrock catalog IO).

use salp_source::SourceFile;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnalysisFileKind {
    Json,
    Molang,
    Mcfunction,
    Lang,
    Other,
}

/// Classify a source path for language analysis routing.
pub fn analysis_file_kind(db: &dyn crate::queries::Db, file: SourceFile) -> AnalysisFileKind {
    let path = file.path(db);
    let ends_with = |suffix: &str| {
        path.as_bytes()[path.len().saturating_sub(suffix.len())..]
            .eq_ignore_ascii_case(suffix.as_bytes())
    };
    if salp_language_analysis::is_function_path(path) {
        AnalysisFileKind::Mcfunction
    } else if ends_with(".molang") || ends_with(".molang.js") {
        AnalysisFileKind::Molang
    } else if ends_with(".lang") {
        AnalysisFileKind::Lang
    } else if [".json", ".jsonc", ".json5", ".material"]
        .into_iter()
        .any(ends_with)
    {
        AnalysisFileKind::Json
    } else {
        AnalysisFileKind::Other
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::{semantic_token_data, SalpDatabase};
    use salsa::Setter;

    #[test]
    fn semantic_tokens_follow_path_changes_without_a_text_edit() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(&db, "😀.MoLaNg.Js".into(), "v.x = 1;".into(), false);
        assert!(!semantic_token_data(&db, file, None, None).data.is_empty());
        file.set_path(&mut db).to("a😀x".into());
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Other);
        assert!(semantic_token_data(&db, file, None, None).data.is_empty());
        file.set_path(&mut db).to("😀.MaTeRiAl".into());
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Json);
    }
}
