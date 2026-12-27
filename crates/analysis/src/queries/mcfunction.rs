use salp_mcfunction::McfunctionLanguageService;
use salp_project_config::RequiresCacheKey;

use crate::queries::project::RequiresInput;
use salp_source::SourceFile;

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct McfunctionIndexView {
    pub line_count: u32,
}

/// Memoized mcfunction language service keyed by project requires context.
#[derive(Clone, Debug)]
struct McfunctionServiceMemo {
    key: RequiresCacheKey,
    service: McfunctionLanguageService,
}

impl PartialEq for McfunctionServiceMemo {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
    }
}

impl Eq for McfunctionServiceMemo {}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct McfunctionServiceView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    memo: McfunctionServiceMemo,
}

impl McfunctionServiceView {
    pub fn service(&self) -> &McfunctionLanguageService {
        &self.memo.service
    }
}

/// Document index for mcfunction analysis (catalog validation is layered later).
#[salsa::tracked]
pub fn mcfunction_index(db: &dyn crate::queries::Db, file: SourceFile) -> McfunctionIndexView {
    let index = &salp_bedrock::index_queries::mcfunction_analysis(db, file).document;
    McfunctionIndexView {
        line_count: u32::try_from(index.lines().len()).unwrap_or(u32::MAX),
    }
}

/// Mcfunction language service for the given requires context.
#[salsa::tracked]
pub fn mcfunction_service(
    db: &dyn crate::queries::Db,
    requires: RequiresInput,
) -> McfunctionServiceView {
    let context = requires.to_context(db);
    let key = RequiresCacheKey::from(&context);
    let service = McfunctionLanguageService::with_context(context);
    McfunctionServiceView {
        memo: McfunctionServiceMemo { key, service },
    }
}

/// Convenience: service for `requires`, or a modern-default service when absent.
pub fn mcfunction_service_or_default(
    db: &dyn crate::queries::Db,
    requires: Option<RequiresInput>,
) -> McfunctionLanguageService {
    match requires {
        Some(requires) => mcfunction_service(db, requires).service().clone(),
        None => McfunctionLanguageService::default(),
    }
}

/// Retain a modern-default requires input for unscoped analysis.
pub fn modern_requires_input(db: &mut crate::queries::SalpDatabase) -> RequiresInput {
    RequiresInput::from_context(db, &salp_project_config::RequiresContext::modern_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::SalpDatabase;

    #[test]
    fn mcfunction_index_counts_lines() {
        let db = SalpDatabase::default();
        let file = SourceFile::new(
            &db,
            "BP/functions/demo.mcfunction".into(),
            "say hi\nsay bye\n".into(),
            false,
        );
        assert_eq!(mcfunction_index(&db, file).line_count, 2);
    }
}
