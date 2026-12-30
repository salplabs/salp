use salp_molang::{parse_shared, Parsed};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use salp_source::SourceFile;

/// Source-version-bound parse shared by all Molang projections.
/// The source is the equality key because parsing is deterministic. Parsed
/// contains no database references; its lazily populated path index is derived
/// solely from this same source and is safe to retain across revisions.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct MolangAnalysisView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub parsed: Arc<Parsed>,
}
impl PartialEq for MolangAnalysisView {
    fn eq(&self, other: &Self) -> bool {
        self.parsed.expression.revision() == other.parsed.expression.revision()
    }
}
impl Eq for MolangAnalysisView {}
impl Hash for MolangAnalysisView {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parsed.expression.revision().hash(state);
    }
}
#[salsa::tracked]
pub fn molang_analysis(db: &dyn crate::queries::Db, file: SourceFile) -> MolangAnalysisView {
    MolangAnalysisView {
        parsed: Arc::new(parse_shared(file.revision(db).clone())),
    }
}

/// A Molang expression embedded in a JSON string, interned by its decoded
/// text so equal strings in any file or revision share one parse.
#[salsa::interned]
pub struct EmbeddedMolangText {
    #[returns(ref)]
    pub text: String,
}

/// One parse of an embedded expression. Inputs are interned text, which
/// never changes, so the memo is reused for every revision containing it.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct EmbeddedMolangParse {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub parsed: Arc<Parsed>,
}
impl PartialEq for EmbeddedMolangParse {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.parsed, &other.parsed)
    }
}
impl Eq for EmbeddedMolangParse {}

#[salsa::tracked(returns(ref))]
pub fn embedded_molang_parse<'db>(
    db: &'db dyn crate::queries::Db,
    text: EmbeddedMolangText<'db>,
) -> EmbeddedMolangParse {
    EmbeddedMolangParse {
        parsed: Arc::new(salp_molang::parse(text.text(db))),
    }
}

/// The shared parse of an embedded expression: a JSON edit reparses only the
/// strings whose decoded text changed.
pub fn embedded_molang(db: &dyn crate::queries::Db, decoded: &str) -> Arc<Parsed> {
    let text = EmbeddedMolangText::new(db, decoded.to_owned());
    Arc::clone(&embedded_molang_parse(db, text).parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::SalpDatabase;
    use salsa::Setter;

    #[test]
    fn feature_projections_share_parse_and_invalidate_on_edit() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(
            &db,
            "test.molang".into(),
            "math.sin(query.life_time)".into(),
            false,
        );
        let first = Arc::clone(&molang_analysis(&db, file).parsed);
        let tokens = crate::queries::semantic_token_data(&db, file, None, None)
            .data
            .clone();
        assert!(first.diagnostics().is_empty());
        assert!(Arc::ptr_eq(&first, &molang_analysis(&db, file).parsed));
        file.set_revision(&mut db).to("math.sin(".into());
        let edited = &molang_analysis(&db, file).parsed;
        assert!(!Arc::ptr_eq(&first, edited));
        assert!(edited.expression.revision().same(file.revision(&db)));
        assert!(!edited.diagnostics().is_empty());
        assert!(first.diagnostics().is_empty());
        assert_ne!(
            tokens,
            crate::queries::semantic_token_data(&db, file, None, None).data
        );
    }

    #[test]
    fn molang_diagnostics_update_on_edit() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(&db, "anim.molang".into(), "1 + 2".into(), false);
        assert!(molang_analysis(&db, file).parsed.diagnostics().is_empty());

        file.set_revision(&mut db).to("1 +".into());
        assert!(!molang_analysis(&db, file).parsed.diagnostics().is_empty());
        file.set_revision(&mut db).to("1 + 2".into());
        assert!(molang_analysis(&db, file).parsed.diagnostics().is_empty());
    }
}
