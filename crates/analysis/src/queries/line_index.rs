use salp_source::SourceFile;

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct LineIndexView {
    pub line_count: u32,
}

/// Line-break summary for one source file (recomputed when content changes).
#[salsa::tracked]
pub fn line_index(db: &dyn crate::queries::Db, file: SourceFile) -> LineIndexView {
    let content = file.revision(db);
    let line_count = u32::try_from(content.lines().count().max(1)).unwrap_or(u32::MAX);
    LineIndexView { line_count }
}
