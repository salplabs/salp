//! Lightweight path classification for query routing (no Bedrock catalog IO).

use salp_source::SourceFile;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AnalysisFileKind {
    Json,
    Molang,
    Mcfunction,
    Lang,
    Other,
}

/// Classify a source path for language analysis routing.
pub(crate) fn analysis_file_kind(db: &salp_source::Database, file: SourceFile) -> AnalysisFileKind {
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
    use crate::queries::SalpDatabase;

    #[test]
    fn a_new_path_changes_the_kind_without_a_text_edit() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(db.write(), "😀.MoLaNg.Js".into(), "v.x = 1;".into(), false);
        let before = db.clone();
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Molang);
        file.set_path(db.write(), "a😀x".into());
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Other);
        file.set_path(db.write(), "😀.MaTeRiAl".into());
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Json);
        assert_eq!(analysis_file_kind(&before, file), AnalysisFileKind::Molang);
    }
}
