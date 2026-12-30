//! Lightweight path classification for query routing (no Bedrock catalog IO).

use salp_source::SourceFile;

use super::SalpDatabase;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnalysisFileKind {
    Json,
    Molang,
    Mcfunction,
    Lang,
    Other,
}

/// Classify a source path for language analysis routing.
pub fn analysis_file_kind(db: &SalpDatabase, file: SourceFile) -> AnalysisFileKind {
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

    #[test]
    fn a_new_path_changes_the_kind_without_a_text_edit() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(&mut db, "😀.MoLaNg.Js".into(), "v.x = 1;".into(), false);
        let before = db.clone();
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Molang);
        file.set_path(&mut db, "a😀x".into());
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Other);
        file.set_path(&mut db, "😀.MaTeRiAl".into());
        assert_eq!(analysis_file_kind(&db, file), AnalysisFileKind::Json);
        assert_eq!(analysis_file_kind(&before, file), AnalysisFileKind::Molang);
    }
}
