//! Cached Molang execution mirroring TurboMolang's `Molang` class.

use std::collections::HashMap;

use crate::{
    diagnostics::from_parse_batch, execute, parse_expression, DiagnosticInfo, MolangDocument,
    MolangHost, MolangValue,
};

#[derive(Debug)]
enum CachedEntry {
    Static(f64),
    // Execution alone needs only the value. Keep syntax once a caller requests it.
    ParsedStatic(Box<(f64, MolangDocument)>),
    // Inline path storage makes a document large; keep cache entries small.
    Dynamic(Box<MolangDocument>),
}

/// High-level Molang facade with optional parse cache and static folding.
#[derive(Debug, Default)]
pub struct MolangEngine {
    cache: HashMap<String, CachedEntry>,
    use_cache: bool,
    diagnostics: Vec<DiagnosticInfo>,
}

impl MolangEngine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_cache(use_cache: bool) -> Self {
        Self {
            use_cache,
            ..Self::default()
        }
    }

    pub fn diagnostics(&self) -> &[DiagnosticInfo] {
        &self.diagnostics
    }

    pub fn clear_cache(&mut self) {
        self.cache.clear();
    }

    #[inline]
    fn cached(&mut self, source: &str) -> Option<&mut CachedEntry> {
        if !self.use_cache {
            return None;
        }
        let entry = self.cache.get_mut(source)?;
        if !self.diagnostics.is_empty() {
            self.diagnostics.clear();
        }
        if let CachedEntry::Dynamic(expression) = entry {
            if !expression.issues().is_empty() {
                self.diagnostics = from_parse_batch(source, expression.issues());
            }
        }
        Some(entry)
    }

    #[inline]
    pub fn execute(&mut self, source: &str, host: &mut impl MolangHost) -> MolangValue {
        if let Some(entry) = self.cached(source) {
            return match entry {
                CachedEntry::Static(value) => (*value).into(),
                CachedEntry::ParsedStatic(parsed) => parsed.0.into(),
                CachedEntry::Dynamic(expression) => execute(expression, host),
            };
        }

        self.execute_source(source, host)
    }

    fn execute_source(&mut self, source: &str, host: &mut impl MolangHost) -> MolangValue {
        let expression = parse_expression(source);
        self.collect_diagnostics(source, &expression);
        let result = execute(&expression, host);
        if self.use_cache {
            let entry = match result {
                MolangValue::Number(n)
                    if expression.issues().is_empty()
                        && crate::expression_is_static(&expression) =>
                {
                    CachedEntry::Static(n)
                }
                _ => CachedEntry::Dynamic(Box::new(expression)),
            };
            self.cache.insert(source.to_owned(), entry);
        }
        result
    }

    pub fn parse(&mut self, source: &str) -> MolangDocument {
        if let Some(entry) = self.cached(source) {
            return match entry {
                CachedEntry::Static(value) => {
                    let expression = parse_expression(source);
                    *entry = CachedEntry::ParsedStatic(Box::new((*value, expression.clone())));
                    expression
                }
                CachedEntry::ParsedStatic(parsed) => parsed.1.clone(),
                CachedEntry::Dynamic(expression) => (**expression).clone(),
            };
        }

        let expression = parse_expression(source);
        self.collect_diagnostics(source, &expression);
        if self.use_cache {
            self.cache.insert(
                source.to_owned(),
                CachedEntry::Dynamic(Box::new(expression.clone())),
            );
        }
        expression
    }

    pub fn diagnostics_for(&mut self, source: &str) -> Vec<DiagnosticInfo> {
        let parsed = parse_expression(source);
        self.collect_diagnostics(source, &parsed);
        self.diagnostics.clone()
    }

    fn collect_diagnostics(&mut self, source: &str, parsed: &MolangDocument) {
        self.diagnostics = from_parse_batch(source, parsed.issues());
    }
}
