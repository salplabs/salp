//! What the bundle compiler reads from the schemas' index declarations and
//! references.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::super::reference_graph::ReferenceSchemaGraph;
use super::*;

/// An edge between two symbol-graph nodes.
type SymbolEdge = ((String, String), (String, String));

impl BedrockCatalog {
    /// The table [`crate::compiled::INDEX_GRAPHS`] holds.
    #[inline]
    pub(crate) fn compile_index_graphs(&self) -> Result<Vec<u8>, String> {
        let definitions = self.definitions.iter();
        super::index_graph::compile(
            self,
            definitions.map(|definition| (&*definition.id, &*definition.schema)),
        )
    }

    /// The `(kind, key)` of `kinds` each lightning-cache path of `file_type`
    /// names through a plain `x-salp-reference` (no provider or path),
    /// searched in every branch of its schema; distinct per path, with the
    /// alternatives at one location in schema order.
    /// `*` is any member and `**` any depth. An object's cached values are
    /// its keys, so its `propertyNames` references count, and an array's its
    /// items'.
    #[inline]
    pub fn named_kinds_at_lightning_paths(
        &self,
        file_type: &str,
        paths: &[&str],
        kinds: &[&str],
    ) -> Vec<Vec<(String, String)>> {
        if paths.is_empty() || kinds.is_empty() {
            return vec![Vec::new(); paths.len()];
        }
        let schema = self
            .definitions
            .iter()
            .find(|definition| definition.id == file_type && !definition.schema.is_empty())
            .and_then(|definition| {
                Some((
                    self.schemas.raw(&definition.schema).ok()?,
                    &definition.schema,
                ))
            });
        let Some((schema, schema_path)) = schema else {
            return vec![Vec::new(); paths.len()];
        };
        ReferenceSchemaGraph::compile(self, schema, schema_path, kinds).named_at_paths(paths, kinds)
    }

    /// Edges that group a value with what it names. An `x-salp-index` key or
    /// `symbolKey` on the same schema location connects to each
    /// `x-salp-reference` target. Every target is also a node, so the defining
    /// file's cache key joins the group.
    #[inline]
    pub fn symbol_reference_edges(&self) -> Vec<SymbolEdge> {
        let mut edges = Vec::new();
        let mut locations = Vec::new();
        let mut seen = salp_syntax::FastSet::default();
        let mut pending = Vec::new();
        let mut visited = salp_syntax::FastSet::default();
        let mut indexes = Vec::new();
        let mut targets = Vec::new();
        for definition in self.definitions.iter() {
            if definition.schema.is_empty() {
                continue;
            }
            let Ok(root) = self.schemas.raw(&definition.schema) else {
                continue;
            };
            seen.clear();
            locations.push((root, definition.schema.as_str()));
            while let Some((node, doc)) = locations.pop() {
                if !seen.insert((doc, node.id())) {
                    continue;
                }
                // Independent locations own distinct groups. Follow references
                // and allOf in the same group, including cycles, without
                // constructing JSON pointers for each child.
                indexes.clear();
                targets.clear();
                visited.clear();
                pending.push((node, doc));
                while let Some((schema, doc)) = pending.pop() {
                    if !visited.insert((doc, schema.id())) {
                        continue;
                    }
                    self.visit_symbol_node(
                        &definition.id,
                        schema,
                        doc,
                        &mut indexes,
                        &mut targets,
                        &mut locations,
                        &mut pending,
                    );
                }
                for source in &indexes {
                    for target in &targets {
                        edges.push(((definition.id.clone(), source.clone()), target.clone()));
                    }
                }
                for target in targets.drain(..) {
                    edges.push((target.clone(), target));
                }
            }
        }
        edges.sort_unstable();
        edges.dedup();
        edges
    }

    #[allow(clippy::too_many_arguments)]
    #[inline]
    fn visit_symbol_node<'a>(
        &'a self,
        file_type: &str,
        schema: Schema<'a>,
        doc: &'a str,
        indexes: &mut Vec<String>,
        targets: &mut Vec<(String, String)>,
        locations: &mut Vec<(Schema<'a>, &'a str)>,
        pending: &mut Vec<(Schema<'a>, &'a str)>,
    ) {
        let Some(object) = schema.as_object() else {
            return;
        };
        let mut condition = None;
        let mut has_branch = false;

        for (name, value) in object {
            match (name, value.kind()) {
                ("x-salp-index", _) => {
                    if let Ok(declaration) =
                        crate::schema_keywords::IndexDeclaration::deserialize(value)
                    {
                        if declaration
                            .kind
                            .as_deref()
                            .is_none_or(|kind| kind == file_type)
                            && !declaration.key.is_empty()
                            && !indexes.iter().any(|known| *known == declaration.key)
                        {
                            indexes.push(declaration.key.into_owned());
                        }
                    }
                }
                ("x-salp-reference", _) => {
                    if let Ok(query) = crate::IndexQuery::deserialize(value) {
                        if let Some(symbol) = query.symbol_key.filter(|symbol| !symbol.is_empty()) {
                            if !indexes.contains(&symbol) {
                                indexes.push(symbol);
                            }
                        }
                        if query.provider.is_none()
                            && query.path.is_none()
                            && !query.kind.is_empty()
                            && !query.key.is_empty()
                            && !targets
                                .iter()
                                .any(|(kind, key)| kind == &query.kind && key == &query.key)
                        {
                            targets.push((query.kind, query.key));
                        }
                    }
                }
                ("propertyNames" | "additionalProperties", _) => locations.push((value, doc)),
                ("properties" | "patternProperties", Kind::Object(children)) => {
                    for child in children.values() {
                        locations.push((child, doc));
                    }
                }
                ("items", Kind::Array(items)) => {
                    for child in items {
                        locations.push((child, doc));
                    }
                }
                ("items", _) => locations.push((value, doc)),
                ("if", _) => condition = Some(value),
                ("then" | "else", _) => {
                    has_branch = true;
                    locations.push((value, doc));
                }
                ("$ref", Kind::String(reference)) => {
                    if let Some((path, _, target)) = self.resolve_schema_ref(doc, reference) {
                        pending.push((target, path));
                    }
                }
                // allOf applies together; anyOf and oneOf are alternatives, so
                // each branch keeps its own symbol group.
                ("allOf", Kind::Array(branches)) => {
                    pending.extend(branches.into_iter().map(|branch| (branch, doc)))
                }
                ("anyOf" | "oneOf", Kind::Array(branches)) => {
                    for branch in branches {
                        locations.push((branch, doc));
                    }
                }
                _ => {}
            }
        }
        if has_branch {
            if let Some(condition) = condition {
                locations.push((condition, doc));
            }
        }
    }
}
