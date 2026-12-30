//! `referenceKinds.json`: what a bundled `x-salp-reference` does with a name
//! nothing defines.
//!
//! The table declares every kind of name once, and no schema says it again:
//!
//! ```json
//! {"names": {"entity": {"identifier": "report", "family": {"undeclared": "…"}}},
//!  "files": {"behaviorPack/loot_tables": "report"},
//!  "declare": {"entities": ["entity.identifier"], "lootTables": ["behaviorPack/loot_tables"]}}
//! ```
//!
//! | Policy | A name nothing defines |
//! | --- | --- |
//! | `report` | is an error; vanilla's names are listed beside the reference |
//! | `reportWithoutVanilla` | is an error; no vanilla list belongs beside it |
//! | `undeclared` | is a warning: scripts, players or vanilla may define it unseen |
//! | `unchecked` | passes, though it could be reported |
//! | `never` | passes, because it is no mistake |
//!
//! All but `report` hold their reason. A reference that has to be weaker than
//! its kind says so with `"unknown": {"never": "reason"}`. `cargo bedrock-data`
//! writes the outcome as the runtime's `check`, so hosts know neither the
//! table nor `unknown`, and fails when the table and the schemas disagree.
//!
//! `declare` groups the checked kinds under the names `salp.check.definedElsewhere` in
//! config.json lists them by, for names another add-on or a script defines.
//! `*.key` stands for the key of every kind. The group reaches the runtime as
//! the reference's `declare`.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

use super::namespaces::collect;
use super::schema_reference_key;

/// The table's path among the bundle sources.
pub(crate) const REFERENCE_KINDS: &str = "referenceKinds.json";
const REFERENCE_KEYWORD: &str = "x-salp-reference";
const INDEX_KEYWORD: &str = "x-salp-index";
const VANILLA_LISTS: &str = "general/vanilla/";

/// What happens to a name nothing defines; see the module's table.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Unknown {
    Report,
    ReportWithoutVanilla(String),
    Undeclared(String),
    Unchecked(String),
    Never(String),
}

impl Unknown {
    fn reason(&self) -> Option<&str> {
        match self {
            Self::Report => None,
            Self::ReportWithoutVanilla(reason)
            | Self::Undeclared(reason)
            | Self::Unchecked(reason)
            | Self::Never(reason) => Some(reason),
        }
    }

    /// The runtime's `check` ([`crate::ReferenceCheck`]).
    fn check(&self) -> Option<&'static str> {
        match self {
            Self::Report | Self::ReportWithoutVanilla(_) => Some("exists"),
            Self::Undeclared(_) => Some("declared"),
            Self::Unchecked(_) | Self::Never(_) => None,
        }
    }

    /// How much it reports.
    fn strength(&self) -> u8 {
        match self.check() {
            Some("exists") => 2,
            Some(_) => 1,
            None => 0,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReferenceKinds {
    /// By file definition, then lightning cache key.
    names: BTreeMap<String, BTreeMap<String, Unknown>>,
    /// Files named by path, by `<pack>/<directory>`; `anyPack` for every pack.
    files: BTreeMap<String, Unknown>,
    /// Entries of both by their name in `salp.check.definedElsewhere`.
    #[serde(default)]
    declare: BTreeMap<String, Vec<String>>,
}

/// A table entry, as errors name it: `("names", "entity.identifier")`.
type Entry = (&'static str, String);

/// What a reference names: its table entry and policy.
struct Named<'a> {
    entry: Entry,
    policy: Option<&'a Unknown>,
}

impl ReferenceKinds {
    pub(super) fn parse(text: &str) -> Result<Self, String> {
        serde_json::from_str(text).map_err(|error| format!("{REFERENCE_KINDS}: {error}"))
    }

    fn entries(&self) -> impl Iterator<Item = (Entry, &Unknown)> {
        let names = self.names.iter().flat_map(|(kind, keys)| {
            keys.iter()
                .map(move |(key, policy)| (("names", format!("{kind}.{key}")), policy))
        });
        let files = self
            .files
            .iter()
            .map(|(directory, policy)| (("files", directory.clone()), policy));
        names.chain(files)
    }

    /// The `salp.check.definedElsewhere` list that holds names of `entry`.
    fn declared_as(&self, (section, name): &Entry) -> Option<&str> {
        let any = name.split_once('.').map(|(_, key)| format!("*.{key}"));
        self.declare
            .iter()
            .find(|(_, entries)| {
                entries.iter().any(|entry| {
                    entry == name || (*section == "names" && any.as_ref() == Some(entry))
                })
            })
            .map(|(group, _)| group.as_str())
    }

    /// An error for each entry of `declare` that is not in the table.
    fn unknown_in_lists(&self) -> impl Iterator<Item = String> + '_ {
        let listed = |entry: &str| {
            self.entries().any(|((section, name), _)| {
                let key = name.split_once('.').map(|(_, key)| key);
                name == entry
                    || (section == "names"
                        && entry.strip_prefix("*.").is_some_and(|any| key == Some(any)))
            })
        };
        self.declare
            .iter()
            .flat_map(|(group, entries)| entries.iter().map(move |entry| (group, entry)))
            .filter(move |(_, entry)| !listed(entry))
            .map(|(group, entry)| {
                format!("{REFERENCE_KINDS}: declare {group}: the table has no {entry}")
            })
    }

    fn named(&self, reference: &Map<String, Value>) -> Result<Named<'_>, String> {
        if let Some(path) = reference.get("path") {
            let directory = path["directory"].as_str().ok_or("path needs a directory")?;
            let pack = path["pack"].as_str().unwrap_or("anyPack");
            let name = format!("{pack}/{directory}");
            return Ok(Named {
                policy: self.files.get(&name),
                entry: ("files", name),
            });
        }
        let field = |name: &str| {
            reference
                .get(name)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("needs a {name}"))
        };
        let (kind, key) = (field("kind")?, field("key")?);
        Ok(Named {
            policy: self.names.get(kind).and_then(|keys| keys.get(key)),
            entry: ("names", format!("{kind}.{key}")),
        })
    }

    /// Names declared here that nothing fills: a reference to one would report
    /// every name, or none. `filled` tells which are.
    pub(super) fn check_filled(&self, filled: impl Fn(&str, &str) -> bool) -> Result<(), String> {
        let empty: Vec<String> = self
            .names
            .iter()
            .flat_map(|(kind, keys)| keys.keys().map(move |key| (kind, key)))
            .filter(|(kind, key)| !filled(kind, key))
            .map(|(kind, key)| {
                format!("{REFERENCE_KINDS}: names {kind}.{key}: no lightningCache rule or {INDEX_KEYWORD} collects it")
            })
            .collect();
        if empty.is_empty() {
            Ok(())
        } else {
            Err(empty.join("\n"))
        }
    }
}

/// Writes each reference's `check` from the table, document by document, and
/// gathers every mistake instead of stopping at the first.
pub(super) struct Resolver<'a> {
    table: &'a ReferenceKinds,
    used: BTreeSet<Entry>,
    errors: Vec<String>,
}

impl<'a> Resolver<'a> {
    pub(super) fn new(table: &'a ReferenceKinds) -> Self {
        let blank =
            table
                .entries()
                .filter(|(_, policy)| blank(policy))
                .map(|((section, name), _)| {
                    format!("{REFERENCE_KINDS}: {section} {name}: the reason is blank")
                });
        let errors = blank.chain(table.unknown_in_lists()).collect();
        Self {
            table,
            used: BTreeSet::new(),
            errors,
        }
    }

    /// Whether `source` may hold a reference.
    pub(super) fn mentions(source: &str) -> bool {
        // A Unicode escape may spell any letter of the keyword.
        source.contains("\"x-salp-reference\"") || source.contains(r"\u")
    }

    /// Resolve every reference of `document`, stored at `key`.
    pub(super) fn resolve(&mut self, document: &mut Value, key: &str) {
        let mut pointers = Vec::new();
        collect(
            document,
            REFERENCE_KEYWORD,
            &mut String::new(),
            &mut pointers,
        );
        for pointer in pointers {
            match self.outcome(document, key, &pointer) {
                Ok(Some((policy, group))) => {
                    let reference = document
                        .pointer_mut(&pointer)
                        .and_then(|node| node[REFERENCE_KEYWORD].as_object_mut())
                        .expect("resolved reference");
                    reference.remove("unknown");
                    if let Some(check) = policy.check() {
                        reference.insert("check".into(), check.into());
                        if let Some(group) = group {
                            reference.insert("declare".into(), group.into());
                        }
                    }
                }
                Ok(None) => {}
                Err(message) => self.errors.push(format!(
                    "schema/{key}#{pointer}: {REFERENCE_KEYWORD}: {message}"
                )),
            }
        }
    }

    /// What the reference at `pointer` does, and the `salp.check.definedElsewhere` list for
    /// its names; `None` for a provider's, which names no indexed value.
    fn outcome(
        &mut self,
        document: &Value,
        key: &str,
        pointer: &str,
    ) -> Result<Option<(Unknown, Option<String>)>, String> {
        let reference = document
            .pointer(pointer)
            .and_then(|node| node[REFERENCE_KEYWORD].as_object())
            .ok_or("must be an object")?;
        if reference
            .get("provider")
            .is_some_and(|value| !value.is_null())
        {
            return Ok(None);
        }
        if reference.contains_key("check") || reference.contains_key("declare") {
            return Err(format!(
                "`check` and `declare` come from {REFERENCE_KINDS}; use `unknown` where this field has to be weaker"
            ));
        }
        let Named { entry, policy } = self.table.named(reference)?;
        let (section, name) = &entry;
        let policy = policy.ok_or_else(|| {
            format!("{name} is not declared; add it to `{section}` in {REFERENCE_KINDS}")
        })?;
        let own = reference
            .get("unknown")
            .map(Unknown::deserialize)
            .transpose()
            .map_err(|error| format!("unknown: {error}"))?;
        if let Some(own) = &own {
            if blank(own) {
                return Err("unknown: the reason is blank".into());
            }
            let without_vanilla = matches!(
                (own, policy),
                (Unknown::ReportWithoutVanilla(_), Unknown::Report)
            );
            if own.strength() >= policy.strength() && !without_vanilla {
                return Err(format!(
                    "`unknown` has to report less than {name} does in {REFERENCE_KINDS}"
                ));
            }
        }
        // The document's own names are complete without vanilla's, and those
        // of an owner come from the owner.
        let elsewhere = reference.get("scope").and_then(Value::as_str) != Some("document");
        if own.is_none()
            && matches!(policy, Unknown::Report)
            && elsewhere
            && !reference.contains_key("owner")
            && !reference.contains_key("usedBy")
            && !beside_vanilla(document, key, pointer)
        {
            return Err(format!(
                "{name} is reported, so the `anyOf` around it has to list vanilla's names with a `$ref` into {VANILLA_LISTS}"
            ));
        }
        let policy = own.unwrap_or_else(|| policy.clone());
        let group = match self.table.declared_as(&entry) {
            _ if !elsewhere || policy.check().is_none() => None,
            Some(group) => Some(group.to_owned()),
            None => {
                return Err(format!(
                    "{name} is checked, so a list of `declare` in {REFERENCE_KINDS} has to hold it"
                ))
            }
        };
        self.used.insert(entry);
        Ok(Some((policy, group)))
    }

    pub(super) fn finish(mut self) -> Result<(), String> {
        // A reference with a mistake didn't count as a use.
        if self.errors.is_empty() {
            self.errors = self
                .table
                .entries()
                .filter(|(entry, _)| !self.used.contains(entry))
                .map(|((section, name), _)| {
                    format!("{REFERENCE_KINDS}: {section} {name}: no schema refers to it")
                })
                .collect();
        }
        if self.errors.is_empty() {
            Ok(())
        } else {
            Err(self.errors.join("\n"))
        }
    }
}

fn blank(policy: &Unknown) -> bool {
    policy
        .reason()
        .is_some_and(|reason| reason.trim().is_empty())
}

/// Whether the union holding the schema at `pointer` lists vanilla's names.
fn beside_vanilla(document: &Value, key: &str, pointer: &str) -> bool {
    let Some((union, _)) = pointer
        .rsplit_once('/')
        .filter(|(parent, _)| parent.ends_with("/anyOf"))
    else {
        return false;
    };
    document
        .pointer(union)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|branch| branch["$ref"].as_str())
        .any(|reference| {
            let target = reference.split('#').next().unwrap_or_default();
            schema_reference_key(key, target).starts_with(VANILLA_LISTS)
        })
}

/// Whether `source` may declare an `x-salp-index`.
pub(super) fn mentions_index(source: &[u8]) -> bool {
    memchr::memmem::find(source, b"\"x-salp-index\"").is_some()
}

/// Every `x-salp-index` of `document`, as its kind, when it names one, and key.
pub(super) fn index_declarations(document: &Value) -> Vec<(Option<String>, String)> {
    let mut pointers = Vec::new();
    collect(document, INDEX_KEYWORD, &mut String::new(), &mut pointers);
    pointers
        .iter()
        .filter_map(|pointer| {
            let index = &document.pointer(pointer)?[INDEX_KEYWORD];
            let text = |name: &str| index[name].as_str().map(str::to_owned);
            Some((text("kind"), text("key")?))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn table(value: Value) -> ReferenceKinds {
        ReferenceKinds::parse(&value.to_string()).unwrap()
    }

    fn names(policy: Value) -> ReferenceKinds {
        table(json!({
            "names": {"fog": {"identifier": policy}}, "files": {}, "declare": {"fogs": ["*.identifier"]}
        }))
    }

    fn resolve(table: &ReferenceKinds, mut document: Value) -> Result<Value, String> {
        let mut resolver = Resolver::new(table);
        resolver.resolve(&mut document, "general/reference/a.json");
        resolver.finish().map(|()| document)
    }

    fn fog(more: Value) -> Value {
        let mut reference = json!({"kind": "fog", "key": "identifier"});
        reference
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        json!({ "x-salp-reference": reference })
    }

    #[test]
    fn decoding_regression_references_in_literals_stay_unchanged() {
        let table = names(json!({"reportWithoutVanilla":"why"}));
        let literal = fog(json!({"unknown":{"never":"literal"}}));
        let document = json!({
            "properties":{"a~/b":fog(json!({}))},
            "const":literal, "default":literal, "examples":[literal],
            "defaultSnippets":[{"body":fog(json!({"provider":null,"unknown":{"never":"literal"}}))}]
        });
        let resolved = resolve(&table, document.clone()).unwrap();
        assert_eq!(
            resolved["properties"]["a~/b"]["x-salp-reference"]["check"],
            "exists"
        );
        for key in ["const", "default", "examples", "defaultSnippets"] {
            assert_eq!(resolved[key], document[key], "{key}");
        }
    }

    #[test]
    fn decoding_regression_null_provider_is_an_ordinary_reference() {
        let table = names(json!({"reportWithoutVanilla":"why"}));
        let resolved = resolve(
            &table,
            json!({"anyOf":[fog(json!({})),fog(json!({"provider":null}))]}),
        )
        .unwrap();
        assert_eq!(resolved["anyOf"][1]["x-salp-reference"]["check"], "exists");
        assert!(resolve(
            &table,
            json!({"anyOf":[fog(json!({})),fog(json!({"provider":null,"check":"exists"}))]})
        )
        .is_err());
    }

    #[test]
    fn references_take_the_check_of_their_kind() {
        for (policy, check) in [
            (json!({"reportWithoutVanilla": "why"}), json!("exists")),
            (json!({"undeclared": "why"}), json!("declared")),
            (json!({"unchecked": "why"}), Value::Null),
            (json!({"never": "why"}), Value::Null),
        ] {
            let resolved = resolve(&names(policy.clone()), fog(json!({}))).unwrap();
            assert_eq!(resolved["x-salp-reference"]["check"], check, "{policy}");
            let group = if check.is_null() {
                check
            } else {
                json!("fogs")
            };
            assert_eq!(resolved["x-salp-reference"]["declare"], group, "{policy}");
        }
        let files = table(json!({"names": {}, "files": {
            "behaviorPack/functions": {"undeclared": "why"}, "anyPack/texts": {"never": "why"}
        }, "declare": {"functions": ["behaviorPack/functions"]}}));
        let resolved = resolve(
            &files,
            json!({"anyOf": [
                {"x-salp-reference": {"path": {"pack": "behaviorPack", "directory": "functions"}}},
                {"x-salp-reference": {"path": {"directory": "texts"}}},
                {"x-salp-reference": {"provider": "customComponents", "kind": "block"}}
            ]}),
        )
        .unwrap();
        assert_eq!(
            resolved["anyOf"][0]["x-salp-reference"]["check"],
            "declared"
        );
        let undeclarable = table(json!({
            "names": {"fog": {"identifier": {"undeclared": "why"}}}, "files": {}
        }));
        let error = resolve(&undeclarable, fog(json!({}))).unwrap_err();
        assert!(error.contains("a list of `declare`"), "{error}");
        // A document knows its own names.
        resolve(&undeclarable, fog(json!({"scope": "document"}))).unwrap();
    }

    #[test]
    fn a_reference_may_report_less_than_its_kind_with_a_reason() {
        let weaker = |unknown: Value| {
            resolve(
                &names(json!({"undeclared": "why"})),
                fog(json!({ "unknown": unknown })),
            )
        };
        assert_eq!(
            weaker(json!({"never": "any name works"})).unwrap(),
            fog(json!({}))
        );
        for (unknown, expected) in [
            (json!({"never": " "}), "the reason is blank"),
            (json!({"undeclared": "why"}), "has to report less"),
            (json!("report"), "has to report less"),
            (json!("never"), "unknown: "),
        ] {
            let error = weaker(unknown.clone()).unwrap_err();
            assert!(error.contains(expected), "{unknown}: {error}");
        }
    }

    #[test]
    fn reported_names_need_the_vanilla_list_beside_them() {
        let report = names(json!("report"));
        let union =
            |list: &str| json!({"definitions": {"a": {"anyOf": [fog(json!({})), {"$ref": list}]}}});
        let resolved = resolve(&report, union("../vanilla/fog.json#/definitions/a")).unwrap();
        assert_eq!(
            resolved["definitions"]["a"]["anyOf"][0]["x-salp-reference"]["check"],
            "exists"
        );
        resolve(&report, fog(json!({"scope": "document"}))).unwrap();
        resolve(&report, fog(json!({"owner": "1/fog"}))).unwrap();
        resolve(
            &report,
            fog(json!({"unknown": {"reportWithoutVanilla": "why"}})),
        )
        .unwrap();
        for document in [union("./fog.json"), fog(json!({}))] {
            let error = resolve(&report, document).unwrap_err();
            assert!(error.contains("list vanilla's names"), "{error}");
        }
    }

    #[test]
    fn the_table_and_the_schemas_have_to_agree() {
        let once = || names(json!({"undeclared": "why"}));
        for (table, document, expected) in [
            (
                once(),
                json!({"x-salp-reference": {"kind": "fog", "key": "typo"}}),
                "schema/general/reference/a.json#: x-salp-reference: fog.typo is not declared",
            ),
            (
                once(),
                json!({"x-salp-reference": {"path": {"directory": "texts"}}}),
                "add it to `files`",
            ),
            (
                once(),
                fog(json!({"check": "declared"})),
                "`check` and `declare` come from referenceKinds.json",
            ),
            (once(), json!({"x-salp-reference": []}), "must be an object"),
            (
                once(),
                json!({}),
                "referenceKinds.json: names fog.identifier: no schema refers to it",
            ),
            (
                names(json!({"never": ""})),
                fog(json!({})),
                "names fog.identifier: the reason is blank",
            ),
        ] {
            let error = resolve(&table, document).unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }

    fn source(path: &str) -> String {
        let directory = salp_bedrock_data::checkout::source_directory();
        std::fs::read_to_string(directory.join(path)).unwrap()
    }

    fn bundled_table() -> ReferenceKinds {
        ReferenceKinds::parse(&source(REFERENCE_KINDS)).unwrap()
    }

    /// Names a project without any definition or file knows.
    #[derive(Debug)]
    struct NoNames;

    impl crate::SchemaReferenceSource for NoNames {
        fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
            Vec::new()
        }

        fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }

    /// Each bundled reference that follows the table, as its entry, its fields
    /// and the schema that also accepts vanilla's names.
    fn bundled_references() -> Vec<(Entry, Map<String, Value>, String)> {
        let table = bundled_table();
        let root = salp_bedrock_data::checkout::source_directory().join("schema");
        let mut directories = vec![root.clone()];
        let mut references = Vec::new();
        while let Some(directory) = directories.pop() {
            for entry in std::fs::read_dir(directory).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    directories.push(path);
                    continue;
                }
                let text = std::fs::read_to_string(&path).unwrap();
                if !Resolver::mentions(&text) {
                    continue;
                }
                let document = salp_json::JsonDocument::parse(text);
                let document = document.root().unwrap().to_value();
                let key = path
                    .strip_prefix(&root)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .replace('\\', "/");
                let mut pointers = Vec::new();
                collect(
                    &document,
                    REFERENCE_KEYWORD,
                    &mut String::new(),
                    &mut pointers,
                );
                for pointer in pointers {
                    let reference = document.pointer(&pointer).unwrap()[REFERENCE_KEYWORD]
                        .as_object()
                        .unwrap()
                        .clone();
                    if reference
                        .get("provider")
                        .is_some_and(|value| !value.is_null())
                        || reference.contains_key("unknown")
                    {
                        continue;
                    }
                    let entry = table.named(&reference).unwrap().entry;
                    let union = match pointer.rsplit_once('/') {
                        Some((union, _)) if union.ends_with("/anyOf") => {
                            union.trim_end_matches("/anyOf")
                        }
                        _ => &pointer,
                    };
                    references.push((entry, reference, format!("{key}#{union}")));
                }
            }
        }
        references
    }

    /// Covers every kind of the table, so a new one needs no test of its own.
    #[test]
    fn every_checked_kind_reports_a_misspelled_name_and_accepts_vanillas() {
        const MISSPELLED: &str = "salp_misspelled";
        let table = bundled_table();
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let project = crate::BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(std::sync::Arc::new(NoNames)),
            Default::default(),
        )
        .with_active_parts("file.json".into(), None, None);
        let lists: Value = serde_json::from_str(&source("vanillaLists.json")).unwrap();
        let definitions: Value = serde_json::from_str(&source("vanillaDefinitions.json")).unwrap();
        // Vanilla's names of an entry, by what `cargo vanilla-names` collects.
        let vanilla = |(_, name): &Entry| {
            let mut names = Vec::new();
            for (list, spec) in lists["lists"].as_object().unwrap() {
                let from = spec["from"].as_array().unwrap();
                if !from.iter().any(|source| source == name) {
                    continue;
                }
                let (file, pointer) = list.split_once('#').unwrap_or((list, ""));
                let file: Value =
                    serde_json::from_str(&source(&format!("schema/{VANILLA_LISTS}{file}")))
                        .unwrap();
                let list = file.pointer(pointer).unwrap()["enum"].clone();
                let list = list.as_array().into_iter().flatten();
                names.extend(list.map(|name| name.as_str().unwrap().to_owned()));
            }
            names
        };

        let mut covered = BTreeSet::new();
        // Vanilla's names no reference to the entry accepts so far.
        let mut rejected: BTreeMap<Entry, Vec<String>> = BTreeMap::new();
        for (entry, reference, schema) in bundled_references() {
            let policy = table
                .entries()
                .find(|(known, _)| *known == entry)
                .map(|(_, policy)| policy)
                .unwrap();
            let Some(check) = policy.check() else {
                continue;
            };
            let mut resolved = reference.clone();
            resolved.insert("check".into(), check.into());
            let query: crate::IndexQuery = serde_json::from_value(Value::Object(resolved)).unwrap();
            let document = salp_json::JsonDocument::parse("{}");
            if query.owner.is_some() || query.used_by.is_some() {
                // The first vanilla definition with such names stands for all.
                let used_by = query.used_by.as_ref();
                let kind = used_by.map_or(query.kind.as_str(), |used_by| &used_by.kinds[0]);
                let key = used_by.map_or(query.key.as_str(), |used_by| &used_by.key);
                let owned = definitions[kind].as_object().unwrap().iter().find_map(
                    |(identifier, members)| {
                        let names = members[key].as_array()?;
                        let used = used_by.map(|_| names[0].as_str().unwrap().to_owned());
                        let owner = used.unwrap_or_else(|| identifier.clone());
                        // All geometries of a user have to be known.
                        let owned = project.owned_query(&query, &owner)?;
                        let names = project.shared_reference_values(&owned);
                        Some((owned, names))
                    },
                );
                let Some((owner, names)) = owned else {
                    // Its reference without an owner covers the kind.
                    assert!(
                        matches!(policy, Unknown::ReportWithoutVanilla(_)),
                        "{schema}: vanilla has no owner"
                    );
                    continue;
                };
                assert!(
                    !project.admits_reference(&owner, &names, Some(MISSPELLED), &document),
                    "{schema}: {entry:?}"
                );
                for name in names.iter() {
                    assert!(project.admits_reference(&owner, &names, Some(name), &document));
                }
            } else if query.scope == crate::QueryScope::Document {
                let own = project.with_active_parts(
                    "file.json".into(),
                    None,
                    Some(crate::SchemaDocumentReferences {
                        kind: query.kind.clone(),
                        ..Default::default()
                    }),
                );
                assert!(
                    !own.admits_reference(
                        &query,
                        &crate::Names::default(),
                        Some(MISSPELLED),
                        &document
                    ),
                    "{schema}: {entry:?}"
                );
            } else {
                let values = catalog.schema_reference_values(&schema, &project);
                let missing = values
                    .missing(MISSPELLED)
                    .unwrap_or_else(|| panic!("{schema}: {entry:?} accepts any name"));
                assert_eq!(missing.unseen, check == "declared", "{schema}: {entry:?}");
                // An item's reference also takes blocks, but not `lit_furnace`.
                rejected
                    .entry(entry.clone())
                    .or_insert_with(|| vanilla(&entry))
                    .retain(|name| {
                        !values.contains(name) && !values.contains(&format!("minecraft:{name}"))
                    });
            }
            covered.insert(entry);
        }
        rejected.retain(|_, names| !names.is_empty());
        assert!(rejected.is_empty(), "{rejected:?}");
        for (entry, policy) in table.entries() {
            assert!(
                policy.check().is_none() || covered.contains(&entry),
                "{entry:?}"
            );
        }
    }

    #[test]
    fn config_json_accepts_the_lists_the_table_declares() {
        let table = bundled_table();
        let known: BTreeSet<&str> = salp_project_config::DECLARED_NAMES
            .iter()
            .copied()
            .collect();
        assert_eq!(
            table
                .declare
                .keys()
                .map(String::as_str)
                .collect::<BTreeSet<_>>(),
            known
        );
    }

    #[test]
    fn declare_lists_name_entries_of_the_table() {
        let table = table(json!({
            "names": {"fog": {"identifier": "report"}}, "files": {},
            "declare": {"fogs": ["*.identifier", "fog.identifer", "*.name"]}
        }));
        let errors = Resolver::new(&table).errors;
        assert_eq!(errors.len(), 2, "{errors:?}");
        assert!(errors[0].contains("declare fogs: the table has no fog.identifer"));
    }

    #[test]
    fn declared_names_have_to_be_collected() {
        let table = names(json!("report"));
        table
            .check_filled(|kind, key| (kind, key) == ("fog", "identifier"))
            .unwrap();
        let error = table.check_filled(|_, _| false).unwrap_err();
        assert!(error.contains("names fog.identifier"), "{error}");
        assert_eq!(
            index_declarations(&json!({"items": [
                {"x-salp-index": {"key": "a"}}, {"x-salp-index": {"kind": "b", "key": "c"}}
            ]})),
            [
                (None, "a".to_owned()),
                (Some("b".to_owned()), "c".to_owned())
            ]
        );
    }
}
