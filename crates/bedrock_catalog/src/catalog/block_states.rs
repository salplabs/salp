//! Typed block-state domains from project lightning facts and vanilla schemas.

use super::*;

impl BedrockCatalog {
    /// Custom state domains come from immutable lightning facts, never a source
    /// reparse during completion. Vanilla uses the bundled global state schema
    /// until the resource data supplies per-block domains.
    pub fn block_state_values(
        &self,
        block: &str,
        context: &crate::BedrockSchemaContext,
    ) -> BTreeMap<String, Vec<Value>> {
        self.block_state_domains(block, context).unwrap_or_default()
    }

    /// Preserve the difference between a known stateless block and unavailable
    /// domain data, so diagnostics can validate empty state catalogs too.
    pub fn block_state_domains(
        &self,
        block: &str,
        context: &crate::BedrockSchemaContext,
    ) -> Option<BTreeMap<String, Vec<Value>>> {
        let block = if block.contains(':') {
            block.to_owned()
        } else {
            format!("minecraft:{block}")
        };
        if let Some(states) = context
            .references
            .as_ref()
            .and_then(|references| references.block_state_domains(&block))
        {
            return Some(states);
        }
        let mut states = BTreeMap::new();
        if !block.starts_with("minecraft:") {
            return None;
        }
        if let Ok(schema) = self.schemas.get("bedrock/schema/general/blockState.json") {
            if let Some(properties) = schema.get("properties").and_then(Schema::as_object) {
                for (name, property) in properties {
                    let values = property
                        .get("enum")
                        .and_then(Schema::as_array)
                        .map(schema_ir::Array::to_vec)
                        .unwrap_or_else(|| {
                            if property.get("type").and_then(Schema::as_str) == Some("boolean") {
                                vec![Value::Bool(true), Value::Bool(false)]
                            } else {
                                Vec::new()
                            }
                        });
                    states.insert(name.to_owned(), values);
                }
                return Some(states);
            }
        }
        None
    }
}
