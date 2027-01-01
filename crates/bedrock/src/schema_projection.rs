//! Catalog semantic projection over immutable project index facts.
use crate::pack_spider::{LightningFileEntry, LightningStore};
use salp_bedrock_catalog::{Names, SchemaDocumentReferences, SchemaReferenceSource, PARENT_KEY};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};

impl LightningFileEntry {
    pub(crate) fn schema_references(&self) -> SchemaDocumentReferences {
        SchemaDocumentReferences {
            kind: self.file_type.to_string(),
            values: self.data_map(),
            schemas: self.schemas().cloned().unwrap_or_default(),
        }
    }

    /// Whether schemas read the same from both: any of the values below.
    pub(crate) fn same_references(&self, other: &Self) -> bool {
        // Which domains win depends on where they are.
        let domains = |entry: &Self| {
            let rows = entry.rows_for_key("stateDomains");
            rows.map(|row| (row.path.to_owned(), row.value.to_owned()))
                .collect::<Vec<_>>()
        };
        self.same_data(other)
            && self.schemas() == other.schemas()
            && self.resolved_texture_paths() == other.resolved_texture_paths()
            && domains(self) == domains(other)
    }
}
impl SchemaReferenceSource for LightningStore {
    fn reference_values(&self, kind: &str, path: Option<&str>, key: &str) -> Vec<String> {
        if let Some(path) = path {
            let Some(entry) = self.get(path).filter(|entry| entry.file_type == kind) else {
                return Vec::new();
            };
            return crate::pack_spider::entry_values_for_key(entry, key);
        }
        self.kind_values(kind, key)
    }
    fn parents(&self, kind: &str, identifier: &str) -> Vec<String> {
        let files = self.entries_with_value(kind, "identifier", identifier);
        let parents = files
            .iter()
            .flat_map(|(_, entry)| entry.parents(identifier));
        parents.map(str::to_owned).collect()
    }
    fn inheritance(&self, kind: &str) -> u64 {
        // The table has which files name a parent, but not for which definition.
        let names = self.names_in(kind, PARENT_KEY);
        let files: BTreeSet<&str> = names.entries().flat_map(|(_, files)| files).collect();
        let mut hasher = DefaultHasher::new();
        for path in files {
            path.hash(&mut hasher);
            for parent in self
                .get(path)
                .into_iter()
                .flat_map(|entry| entry.parent_rows())
            {
                parent.hash(&mut hasher);
            }
        }
        hasher.finish()
    }
    fn names(&self, kind: &str, key: &str) -> Names {
        if key == "texturePath" {
            return self.kind_values(kind, key).into_iter().collect();
        }
        self.names_in(kind, key)
    }
    fn reference_values_within(&self, kind: &str, directory: &str, key: &str) -> Vec<String> {
        let directory = directory.trim_matches('/');
        if directory.is_empty() {
            return self.reference_values(kind, None, key);
        }
        let prefix = format!("{directory}/");
        let mut values = BTreeSet::new();
        for (path, entry) in self.entries_of_type(kind) {
            if path == directory || path.starts_with(&prefix) {
                if let Some(found) = entry.data(key) {
                    values.extend(found.iter().map(str::to_owned));
                }
            }
        }
        values.into_iter().collect()
    }
    fn block_state_domains(&self, block: &str) -> Option<BTreeMap<String, Vec<Value>>> {
        let mut states = BTreeMap::new();
        let mut found = false;
        for (_, entry) in self.entries_with_value("block", "identifier", block) {
            found = true;
            // Modern states override legacy properties when both are present.
            let domains = |modern| {
                entry
                    .rows_for_key("stateDomains")
                    .filter(move |row| row.path.ends_with("/states") == modern)
            };
            for domain in domains(false).chain(domains(true)) {
                let document = salp_json::JsonDocument::parse(domain.value);
                let Some(object) = document.root().and_then(salp_json::JsonNode::as_object) else {
                    continue;
                };
                for member in object.entries() {
                    let (name, domain) = (member.key.as_str().to_owned(), member.value);
                    let values = if let Some(values) = domain.as_array() {
                        values.iter().map(salp_json::JsonNode::to_value).collect()
                    } else if let (Some(min), Some(max)) = (
                        domain
                            .pointer("/values/min")
                            .and_then(salp_json::JsonNode::as_i64),
                        domain
                            .pointer("/values/max")
                            .and_then(salp_json::JsonNode::as_i64),
                    ) {
                        if max
                            .checked_sub(min)
                            .is_some_and(|width| (0..16).contains(&width))
                        {
                            (min..=max).map(Value::from).collect()
                        } else {
                            Vec::new()
                        }
                    } else {
                        Vec::new()
                    };
                    states.insert(name, values);
                }
            }
        }
        found.then_some(states)
    }
}
