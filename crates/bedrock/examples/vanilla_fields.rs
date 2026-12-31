//! `cargo vanilla-fields <bedrock-samples>…`: lists the schema fields that hold
//! names of a known kind in Mojang's packs, though the schema calls them a plain
//! string.
//!
//! A value counts as a name of a kind when the kind's vanilla list or the
//! project index has it. Fields that are no reference are in `plainFields.json`
//! with the reason, by the place the report prints. `*` stands for
//! any segment and `**` for any number of them:
//!
//! ```json
//! {"entity": {"/minecraft:entity/**/filters/**/value": "Depends on the test."}}
//! ```

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};

use salp_bedrock_catalog::{
    BedrockCatalog, BedrockResolvedSchema, BedrockSchemaContext, BedrockSchemaError, IndexQuery,
};
use salp_json::{JsonDocument, JsonPathSegment};
use serde_json::Value;

#[path = "vanilla_samples/mod.rs"]
mod vanilla_samples;

/// The exceptions in the Bedrock data.
const PLAIN_FIELDS: &str = "bedrock/plainFields.json";
/// Exceptions for every file definition.
const ANY_DEFINITION: &str = "*";
const EXAMPLES: usize = 4;
/// How often the schema is asked for the members of one place without telling
/// new ones.
const CHECKED: usize = 8;

/// A field most of whose values are names of a kind.
struct NameField {
    /// The file definition.
    definition: String,
    /// A JSON pointer whose `*` stands for an index or a name the file picks.
    place: String,
    /// The kinds that have most of its values.
    kinds: Vec<String>,
    matched: usize,
    total: usize,
    /// Distinct names among the values.
    examples: Vec<String>,
}

#[derive(Default)]
struct Report {
    /// Most matches first.
    fields: Vec<NameField>,
    /// Exceptions that match no such field any more, as `definition place`.
    unused: Vec<String>,
}

type Exceptions = BTreeMap<String, BTreeMap<String, String>>;

/// What the values at one place of one definition are.
#[derive(Default)]
struct Values {
    total: usize,
    kinds: HashMap<usize, usize>,
    /// Matching values, each with a document and path that has it.
    names: BTreeMap<String, (usize, Vec<JsonPathSegment>)>,
}

/// Which names are known, by the kinds that have them.
struct Known {
    kinds: Vec<String>,
    names: HashMap<String, Vec<usize>>,
}

impl Known {
    fn read(
        data: &Path,
        catalog: &BedrockCatalog,
        context: &BedrockSchemaContext,
    ) -> Result<Self, Box<dyn Error>> {
        let mut by_kind: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (list, entry) in read_json(&data.join("bedrock/vanillaLists.json"))?["lists"]
            .as_object()
            .into_iter()
            .flatten()
        {
            // The file of a list of paths says nothing; its definition does.
            let Some(source) = entry["from"][0].as_str() else {
                continue;
            };
            let kind = source.rsplit('/').next().unwrap_or(source);
            let kind = by_kind.entry(kind.to_owned()).or_default();
            let names = catalog.values_for_schema_reference(
                &format!("bedrock/schema/general/vanilla/{list}"),
                context,
            );
            if entry["unprefixed"] == true {
                kind.extend(names.iter().map(|name| format!("minecraft:{name}")));
            }
            kind.extend(names);
        }
        let kinds = read_json(&data.join("bedrock/referenceKinds.json"))?;
        for (kind, keys) in kinds["names"].as_object().into_iter().flatten() {
            // Any text may be a translation key.
            if kind == "lang" {
                continue;
            }
            for key in keys.as_object().into_iter().flatten().map(|(key, _)| key) {
                let query = IndexQuery {
                    kind: kind.clone(),
                    key: key.clone(),
                    ..Default::default()
                };
                by_kind
                    .entry(format!("{kind}.{key}"))
                    .or_default()
                    .extend(context.reference_values(&query));
            }
        }
        let mut known = Self {
            kinds: Vec::new(),
            names: HashMap::new(),
        };
        for (kind, names) in by_kind {
            for name in names {
                known.names.entry(name).or_default().push(known.kinds.len());
            }
            known.kinds.push(kind);
        }
        Ok(known)
    }
}

fn read_json(path: &Path) -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(&fs::read_to_string(path)?)?)
}

/// The fields of `samples` the schemas in the Bedrock data at `data` should
/// probably have a reference for.
fn unreferenced_fields(data: &Path, samples: &Path) -> Result<Report, Box<dyn Error>> {
    let exceptions: Exceptions = serde_json::from_value(read_json(&data.join(PLAIN_FIELDS))?)?;
    let files = vanilla_samples::read(samples)?;
    let index = vanilla_samples::index(files.clone());
    let roots = vanilla_samples::roots();
    let catalog = BedrockCatalog::bundled()?;
    let known = Known::read(data, &catalog, &index.schema_context())?;
    let context = catalog.validation_context(index.schema_context());

    let mut documents = Vec::new();
    let mut places: BTreeMap<(String, String), Values> = BTreeMap::new();
    let mut declared: HashMap<(String, String, String), (HashSet<String>, usize)> = HashMap::new();
    for file in files.iter().filter(|file| file.path.ends_with(".json")) {
        let parsed = JsonDocument::parse(&*file.source);
        let definition = catalog
            .classify_with_content(catalog.classify_pack_path(&file.path, &roots), || {
                Some(&parsed)
            })
            .map(str::to_owned);
        let (Some(definition), Some(document)) = (definition, parsed.root_value()) else {
            continue;
        };
        let Ok(schema) = catalog.resolve_schema(&definition, Some(&context)) else {
            continue;
        };
        // Which members there are depends on the format version.
        let version = document["format_version"].to_string();
        let number = documents.len();
        let mut walk = Walk {
            // The members the schema declares at a place; others are the file's.
            declares: |place: &str, path: &[JsonPathSegment], name: &str| {
                let key = (definition.clone(), version.clone(), place.to_owned());
                let (known, futile) = declared.entry(key).or_default();
                // The members may differ by what is beside them, but a file's
                // own names stay unknown however often the schema is asked.
                if !known.contains(name) && *futile < CHECKED {
                    let before = known.len();
                    let members = schema.properties(path, Some(&document), false);
                    known.extend(members.unwrap_or_default().into_iter().map(|it| it.name));
                    *futile += usize::from(known.len() == before);
                }
                known.contains(name)
            },
            visit: |place: &str, path: &[JsonPathSegment], text: &str| {
                let key = (definition.clone(), place.to_owned());
                let values = places.entry(key).or_default();
                values.total += 1;
                let Some(kinds) = known.names.get(text) else {
                    return;
                };
                for kind in kinds {
                    *values.kinds.entry(*kind).or_default() += 1;
                }
                values
                    .names
                    .entry(text.to_owned())
                    .or_insert_with(|| (number, path.to_vec()));
            },
        };
        walk.value(&document, &mut String::new(), &mut Vec::new());
        documents.push(document);
    }

    let mut report = Report::default();
    let mut excepted = BTreeSet::new();
    for ((definition, place), values) in places {
        let Some(&matched) = values.kinds.values().max() else {
            continue;
        };
        if matched * 2 <= values.total {
            continue;
        }
        let schema = catalog.resolve_schema(&definition, Some(&context))?;
        let mut plain = false;
        for (number, path) in values.names.values() {
            let document = &documents[*number];
            if catalog
                .reference_queries_at_location(&definition, path, document)
                .is_empty()
                && is_plain(&schema, path, document)?
            {
                plain = true;
                break;
            }
        }
        if !plain {
            continue;
        }
        let segments: Vec<&str> = place.split('/').collect();
        let exception = [ANY_DEFINITION, &definition]
            .into_iter()
            .find_map(|definition| {
                let pattern = exceptions
                    .get(definition)?
                    .keys()
                    .find(|pattern| covers(&pattern.split('/').collect::<Vec<_>>(), &segments))?;
                Some((definition.to_owned(), pattern.clone()))
            });
        if let Some(exception) = exception {
            excepted.insert(exception);
            continue;
        }
        let mut kinds = values.kinds;
        kinds.retain(|_, count| *count == matched);
        let examples = values.names.into_keys().filter(|name| {
            known.names[name]
                .iter()
                .any(|kind| kinds.contains_key(kind))
        });
        let examples = examples.take(EXAMPLES).collect();
        let mut kinds: Vec<String> = kinds
            .into_keys()
            .map(|kind| known.kinds[kind].clone())
            .collect();
        kinds.sort();
        report.fields.push(NameField {
            definition,
            place,
            kinds,
            matched,
            total: values.total,
            examples,
        });
    }
    report.fields.sort_by_key(|field| Reverse(field.matched));
    report.unused = exceptions
        .iter()
        .flat_map(|(definition, places)| places.keys().map(move |place| (definition, place)))
        .filter(|(definition, place)| {
            !excepted.contains(&((*definition).clone(), (*place).clone()))
        })
        .map(|(definition, place)| format!("{definition} {place}"))
        .collect();
    Ok(report)
}

/// Whether the schema takes any string here: it knows the field, and neither
/// lists its values nor suggests any.
fn is_plain(
    schema: &BedrockResolvedSchema<'_>,
    path: &[JsonPathSegment],
    document: &Value,
) -> Result<bool, BedrockSchemaError> {
    let values = schema.value_completions(path, Some(document), "", 1)?;
    Ok(values.known_schema && values.options.is_empty())
}

/// Whether an exception's place is `place`. Its `*` stands for any segment and
/// its `**` for any number of them.
fn covers(pattern: &[&str], place: &[&str]) -> bool {
    match pattern {
        [] => place.is_empty(),
        ["**", rest @ ..] => (0..=place.len()).any(|skipped| covers(rest, &place[skipped..])),
        [first, rest @ ..] => place.split_first().is_some_and(|(segment, place)| {
            (*first == "*" || first == segment) && covers(rest, place)
        }),
    }
}

struct Walk<D, V> {
    declares: D,
    visit: V,
}

impl<D, V> Walk<D, V>
where
    D: FnMut(&str, &[JsonPathSegment], &str) -> bool,
    V: FnMut(&str, &[JsonPathSegment], &str),
{
    fn value(&mut self, value: &Value, place: &mut String, path: &mut Vec<JsonPathSegment>) {
        let end = place.len();
        match value {
            Value::String(text) => (self.visit)(place, path, text),
            Value::Array(items) => {
                place.push_str("/*");
                for (index, item) in items.iter().enumerate() {
                    path.push(JsonPathSegment::ArrayIndex(index));
                    self.value(item, place, path);
                    path.pop();
                }
            }
            Value::Object(members) => {
                for (name, member) in members {
                    let declared = (self.declares)(place, path, name);
                    place.push('/');
                    place.push_str(if declared { name } else { "*" });
                    path.push(JsonPathSegment::Property(name.clone()));
                    self.value(member, place, path);
                    path.pop();
                    place.truncate(end);
                }
            }
            _ => {}
        }
        place.truncate(end);
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let samples: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    if samples.is_empty() {
        return Err("usage: cargo vanilla-fields <bedrock-samples>…".into());
    }
    let data = salp_bedrock_data::checkout::source_directory()?;
    for samples in &samples {
        let report = unreferenced_fields(&data, samples)?;
        for field in &report.fields {
            println!("{} {}", field.definition, field.place);
            println!(
                "  {} of {} values are {}: {}",
                field.matched,
                field.total,
                field.kinds.join(" or "),
                field.examples.join(", ")
            );
        }
        println!(
            "{} fields without a reference in {}",
            report.fields.len(),
            samples.display()
        );
        for field in &report.unused {
            println!("{PLAIN_FIELDS} lists {field}, which holds no names here");
        }
    }
    Ok(())
}
