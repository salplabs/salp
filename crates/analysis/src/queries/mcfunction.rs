use salp_mcfunction::McfunctionLanguageService;
use salp_project_config::RequiresCacheKey;

use crate::queries::project::RequiresInput;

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

/// Retain a modern-default requires input for unscoped analysis.
pub fn modern_requires_input(db: &mut crate::queries::SalpDatabase) -> RequiresInput {
    RequiresInput::from_context(db, &salp_project_config::RequiresContext::modern_default())
}

#[cfg(test)]
mod tests {
    use crate::queries::{mcfunction_analysis, SalpDatabase, SourceFile};

    #[test]
    fn mcfunction_index_counts_lines() {
        let db = SalpDatabase::default();
        let file = SourceFile::new(
            &db,
            "BP/functions/demo.mcfunction".into(),
            "say hi\nsay bye\n".into(),
            false,
        );
        assert_eq!(mcfunction_analysis(&db, file).document.lines().len(), 2);
    }
}
