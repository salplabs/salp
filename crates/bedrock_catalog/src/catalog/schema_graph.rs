//! The path graph of a definition's schemas, which `cargo bedrock-data`
//! compiles into pointer automata: schema locations are states, and each
//! automaton decides which keywords are edges and which locations accept.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::*;
use crate::schema_ir::Object;

/// A schema location: a node, read in the document its references resolve
/// against.
type Location = (schema_ir::NodeId, Arc<str>);

pub(super) struct SchemaGraph<'a> {
    catalog: &'a BedrockCatalog,
    pub(super) nfa: salp_json::PointerNfa,
    states: HashMap<Location, u32>,
    /// Locations with a state that are still to be expanded.
    pub(super) pending: Vec<(Schema<'a>, Arc<str>, u32)>,
    documents: HashMap<String, (Arc<str>, Schema<'a>)>,
}

impl<'a> SchemaGraph<'a> {
    #[inline]
    pub(super) fn new(catalog: &'a BedrockCatalog) -> Self {
        Self {
            catalog,
            nfa: salp_json::PointerNfa::new(),
            states: HashMap::new(),
            pending: Vec::new(),
            documents: HashMap::new(),
        }
    }

    #[inline]
    fn document(&mut self, key: &str) -> Result<(Arc<str>, Schema<'a>), BedrockSchemaError> {
        if let Some((key, schema)) = self.documents.get(key) {
            return Ok((Arc::clone(key), *schema));
        }
        let schema = self.catalog.schemas.raw(key)?;
        let shared: Arc<str> = key.into();
        self.documents
            .insert(key.to_owned(), (Arc::clone(&shared), schema));
        Ok((shared, schema))
    }

    /// The location `fragment` of document `key`.
    #[inline]
    pub(super) fn target(
        &mut self,
        key: &str,
        fragment: Option<&str>,
    ) -> Result<(Schema<'a>, Arc<str>), BedrockSchemaError> {
        let (key, schema) = self.document(key)?;
        let node = match fragment {
            Some(fragment) => {
                schema
                    .pointer(fragment)
                    .ok_or_else(|| BedrockSchemaError::Schema {
                        schema: key.to_string(),
                        message: format!("unknown schema pointer `{fragment}`"),
                    })?
            }
            None => schema,
        };
        Ok((node, key))
    }

    /// The state of a location, queued for expansion when new.
    #[inline]
    pub(super) fn state(&mut self, value: Schema<'a>, key: &Arc<str>) -> u32 {
        let location = (value.id(), Arc::clone(key));
        if let Some(&state) = self.states.get(&location) {
            return state;
        }
        let state = self.nfa.state();
        self.states.insert(location, state);
        self.pending.push((value, Arc::clone(key), state));
        state
    }
}

/// The subschemas of `object` that describe the same value it does, whichever
/// condition or branch they depend on.
#[inline]
pub(super) fn applicators<'a>(object: Object<'a>) -> impl Iterator<Item = Schema<'a>> {
    let branches = ["allOf", "anyOf", "oneOf"]
        .into_iter()
        .filter_map(move |keyword| object.get(keyword).and_then(Schema::as_array))
        .flatten();
    let conditions = ["if", "then", "else"]
        .into_iter()
        .filter_map(move |keyword| object.get(keyword));
    branches.chain(conditions)
}
