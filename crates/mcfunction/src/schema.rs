//! Dynamic schema value lookup for command argument `schemaReference`s.

use salp_bedrock_catalog::{MissingName, ValuePage};

use crate::match_type::{str_match_array, MatchResult};

/// Supplies enum values referenced by command argument `schemaReference` paths.
pub trait SchemaValueProvider {
    /// During resolve only candidates with this label need to be built.
    fn completion_label(&self) -> Option<&str> {
        None
    }

    fn schema_values(&self, reference: &str) -> Vec<String>;

    /// Whether values are authoritative enough to warn about unknown names.
    /// Existing providers treat nonempty lists as complete. Providers with a
    /// project index can distinguish a known empty catalog from unavailable or
    /// partial data by overriding this hook.
    fn schema_values_are_complete(&self, reference: &str) -> bool {
        !self.schema_values(reference).is_empty()
    }

    /// Whether `value` is one of the reference's values. Providers that hold
    /// sorted lists answer without building [`Self::schema_values`].
    fn schema_value_is_known(&self, reference: &str, value: &str) -> bool {
        self.schema_values(reference)
            .iter()
            .any(|known| known == value)
    }

    /// What it means that `reference` does not list `value`: `Some` only when
    /// `reference`'s values are authoritative and do not contain `value`.
    /// Passing the catalog's dense `id` lets providers index a pre-resolved
    /// flat array without locking or string lookups.
    fn schema_value_missing(
        &self,
        _id: Option<u16>,
        reference: &str,
        value: &str,
    ) -> Option<MissingName> {
        (self.schema_values_are_complete(reference)
            && !self.schema_value_is_known(reference, value))
        .then(MissingName::default)
    }

    /// How `test` matches the reference's values, or `None` when it has none.
    fn schema_value_match(&self, reference: &str, test: &str) -> Option<MatchResult> {
        let values = self.schema_values(reference);
        (!values.is_empty()).then(|| str_match_array(test, &values))
    }

    /// [`Self::schema_value_match`] with the catalog's dense reference ID.
    fn schema_value_match_id(
        &self,
        _id: Option<u16>,
        reference: &str,
        test: &str,
    ) -> Option<MatchResult> {
        self.schema_value_match(reference, test)
    }

    /// State domains for the block immediately preceding a block-state argument.
    /// Values retain their JSON types so strings are quoted and numbers/booleans
    /// are inserted literally. Providers can supply version-specific vanilla data.
    fn block_states(
        &self,
        _block: &str,
    ) -> std::collections::BTreeMap<String, Vec<serde_json::Value>> {
        std::collections::BTreeMap::new()
    }

    /// `Some(empty)` describes a known block with no states; `None` means the
    /// domains are unavailable. The default preserves existing map providers.
    fn block_state_domains(
        &self,
        block: &str,
    ) -> Option<std::collections::BTreeMap<String, Vec<serde_json::Value>>> {
        let states = self.block_states(block);
        (!states.is_empty()).then_some(states)
    }

    /// Whether the values of `queries` are authoritative enough to warn about
    /// unknown names; see [`Self::schema_values_are_complete`].
    fn reference_values_are_complete(&self, queries: &[salp_bedrock_catalog::IndexQuery]) -> bool {
        !self.reference_values(queries).is_empty()
    }

    /// The project's names for the `salpReference` queries of an argument.
    fn reference_values(&self, _queries: &[salp_bedrock_catalog::IndexQuery]) -> Vec<String> {
        Vec::new()
    }

    /// The best `limit` names that fit `typed`, for an argument with a
    /// `schemaReference`, `salpReference` queries or both. `None` when there
    /// are no names, whatever is typed.
    fn name_page(
        &self,
        reference: Option<&str>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        typed: &str,
        limit: usize,
    ) -> Option<ValuePage> {
        let mut names = reference.map_or_else(Vec::new, |reference| self.schema_values(reference));
        names.extend(self.reference_values(queries));
        ValuePage::of_names(names, typed, limit)
    }

    /// Whether `value` is one of the values of `queries`; see
    /// [`Self::schema_value_is_known`].
    fn reference_value_is_known(
        &self,
        queries: &[salp_bedrock_catalog::IndexQuery],
        value: &str,
    ) -> bool {
        self.reference_values(queries)
            .iter()
            .any(|known| known == value)
    }

    /// Whether `value` should be flagged as unknown for `queries`: true only
    /// when `queries`' values are authoritative and do not contain `value`.
    fn reference_value_is_unknown_id(
        &self,
        _id: Option<u16>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        value: &str,
    ) -> bool {
        self.reference_values_are_complete(queries)
            && !self.reference_value_is_known(queries, value)
    }

    /// How `test` matches the values of `queries`, or `None` when there are
    /// none; see [`Self::schema_value_match`].
    fn reference_value_match(
        &self,
        queries: &[salp_bedrock_catalog::IndexQuery],
        test: &str,
    ) -> Option<MatchResult> {
        let values = self.reference_values(queries);
        (!values.is_empty()).then(|| str_match_array(test, &values))
    }

    /// [`Self::reference_value_match`] with the catalog's dense query-group ID.
    fn reference_value_match_id(
        &self,
        _id: Option<u16>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        test: &str,
    ) -> Option<MatchResult> {
        self.reference_value_match(queries, test)
    }

    /// Hover markdown for a value that a `schemaReference` and/or
    /// `salpReference` queries make a project reference. `None` when the
    /// value is not defined in the project.
    fn reference_hover(
        &self,
        _schema_reference: Option<&str>,
        _queries: &[salp_bedrock_catalog::IndexQuery],
        _value: &str,
    ) -> Option<String> {
        None
    }
}

/// Default provider: no dynamic values (inline `values` still work).
#[derive(Debug, Default, Clone, Copy)]
pub struct EmptySchemaProvider;

impl SchemaValueProvider for EmptySchemaProvider {
    fn schema_values(&self, _reference: &str) -> Vec<String> {
        Vec::new()
    }
}

impl<F> SchemaValueProvider for F
where
    F: Fn(&str) -> Vec<String>,
{
    fn schema_values(&self, reference: &str) -> Vec<String> {
        self(reference)
    }
}

pub(crate) fn reference_name(reference: &str) -> Option<&'static str> {
    match reference.rsplit('/').next()? {
        "entityTag.json" => Some("tag"),
        "scoreboardObjective.json" => Some("scoreboard objective"),
        "entityEvent.json" => Some("entity event"),
        "dialogue_scenes" => Some("dialogue scene"),
        "volume_identifiers" => Some("volume"),
        "functions" => Some("function"),
        "structure_identifiers" | "saved_structure_identifiers" => Some("structure"),
        _ => None,
    }
}

/// Project name catalogs (`tag`, scoreboard objectives) are open strings: the
/// index supplies suggestions and warnings, but an unknown name must still let
/// later arguments match.
pub(crate) fn queries_name(queries: &[salp_bedrock_catalog::IndexQuery]) -> Option<&'static str> {
    match queries.first()?.key.as_str() {
        "entityTag" => Some("tag"),
        "scoreboardObjective" => Some("scoreboard objective"),
        "event" => Some("entity event"),
        _ => None,
    }
}
