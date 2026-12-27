//! Lightweight path classification for query routing (no Bedrock catalog IO).

use salp_source::SourceFile;

#[derive(Debug, Clone, Copy, PartialEq, Eq, salsa::SalsaValue)]
pub enum AnalysisFileKind {
    Json,
    Molang,
    Mcfunction,
    Lang,
    Other,
}

/// Classify a source path for language analysis routing.
#[salsa::tracked]
pub fn analysis_file_kind(db: &dyn crate::queries::Db, file: SourceFile) -> AnalysisFileKind {
    let path = file.path(db);
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".mcfunction") {
        AnalysisFileKind::Mcfunction
    } else if lower.ends_with(".molang") || lower.ends_with(".molang.js") {
        AnalysisFileKind::Molang
    } else if lower.ends_with(".lang") {
        AnalysisFileKind::Lang
    } else if [".json", ".jsonc", ".json5", ".material"]
        .iter()
        .any(|extension| lower.ends_with(extension))
    {
        AnalysisFileKind::Json
    } else {
        AnalysisFileKind::Other
    }
}
