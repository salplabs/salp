//! `cargo vanilla-names <bedrock-samples>…`: adds the names Mojang's packs
//! define to Salp's lists of vanilla names.
//!
//! `bedrock/vanillaLists.json` of the data says what each list in
//! `schema/general/vanilla/` holds: `from` names lightning-cache keys, or the
//! schema of a file path, and Salp's own project index reads them from the
//! packs. `enum:Item` is an enum of the commands in the samples' metadata. `elsewhere` holds names no pack defines, by the source that has them.
//! `definitions` names the keys `bedrock/vanillaDefinitions.json` keeps per definition.
//!
//! Names are only added, because projects may target the versions that had
//! them. A run that finds nothing new changes no file.

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use salp_bedrock::ProjectIndexSession;
use salp_bedrock_catalog::BedrockCatalog;
use salp_json::JsonDocument;
use serde::Deserialize;

#[path = "vanilla_samples/mod.rs"]
mod vanilla_samples;

type Names = BTreeSet<String>;
/// By kind, identifier and lightning-cache key.
type Definitions = BTreeMap<String, BTreeMap<String, BTreeMap<String, Names>>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VanillaLists {
    definitions: BTreeMap<String, Vec<String>>,
    lists: BTreeMap<String, List>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    #[serde(default)]
    from: Vec<String>,
    /// The list leaves `minecraft:` out.
    #[serde(default)]
    unprefixed: bool,
    #[serde(default)]
    elsewhere: BTreeMap<String, Names>,
}

fn main() -> Result<(), Box<dyn Error>> {
    let samples: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    if samples.is_empty() {
        return Err("usage: cargo vanilla-names <bedrock-samples>…".into());
    }
    use salp_bedrock_data::checkout::{local_directory, root, source_directory};
    if local_directory(root())?.is_none() {
        return Err(
            "the names go into the data: name your checkout of it in data.local.json, \
                    such as { \"path\": \"../data\" }, and run `cargo bedrock-data`"
                .into(),
        );
    }
    let data = source_directory()?;
    let lists: VanillaLists =
        serde_json::from_str(&fs::read_to_string(data.join("bedrock/vanillaLists.json"))?)?;
    let definitions_path = data.join("bedrock/vanillaDefinitions.json");
    let mut definitions: Definitions =
        serde_json::from_str(&fs::read_to_string(&definitions_path)?)?;
    let mut names: BTreeMap<&str, Names> = lists
        .lists
        .iter()
        .map(|(list, List { elsewhere, .. })| {
            (
                list.as_str(),
                elsewhere.values().flatten().cloned().collect(),
            )
        })
        .collect();

    let catalog = BedrockCatalog::bundled()?;
    for samples in &samples {
        let index = vanilla_samples::index(vanilla_samples::read(samples)?);
        let mut enums = command_enums(samples)?;
        for (
            list,
            List {
                from, unprefixed, ..
            },
        ) in &lists.lists
        {
            let found = names.get_mut(list.as_str()).expect("every list");
            for source in from {
                let values = if let Some(name) = source.strip_prefix("enum:") {
                    enums.remove(name).unwrap_or_default()
                } else if source.contains('#') {
                    catalog.values_for_schema_reference(source, &index.schema_context())
                } else {
                    let (kind, key) = source
                        .split_once('.')
                        .ok_or_else(|| format!("{list}: {source} needs a kind and a key"))?;
                    index
                        .lightning_cache_data_for(kind, None, Some(key))
                        .remove(key)
                        .unwrap_or_default()
                };
                // A space around a name is a typo of Mojang's (`baby_undead `).
                let values = values.into_iter().filter(|name| name.trim() == name);
                found.extend(values.map(|name| match name.strip_prefix("minecraft:") {
                    Some(bare) if *unprefixed => bare.to_owned(),
                    _ => name,
                }));
            }
        }
        for (kind, keys) in &lists.definitions {
            collect_definitions(
                &index,
                kind,
                keys,
                definitions.entry(kind.clone()).or_default(),
            );
        }
    }

    for (list, names) in names {
        let (file, pointer) = list.split_once('#').unwrap_or((list, ""));
        let path = data.join("bedrock/schema/general/vanilla").join(file);
        let source = fs::read_to_string(&path)?;
        let (updated, added) =
            add_names(&source, pointer, names).ok_or_else(|| format!("{list} is no list"))?;
        if added > 0 {
            println!("{list}: {added} new");
            fs::write(&path, updated)?;
        }
    }
    let updated = print_definitions(&definitions);
    if updated != fs::read_to_string(&definitions_path)? {
        println!("bedrock/vanillaDefinitions.json changed");
        fs::write(&definitions_path, updated)?;
    }
    Ok(())
}

/// The values of each enum the commands take, without those of add-ons and the
/// editor. Older samples have no metadata.
fn command_enums(samples: &Path) -> Result<BTreeMap<String, Vec<String>>, Box<dyn Error>> {
    #[derive(Deserialize)]
    struct Module {
        command_enums: Vec<Enum>,
    }
    #[derive(Deserialize)]
    struct Enum {
        name: String,
        values: Vec<EnumValue>,
    }
    #[derive(Deserialize)]
    struct EnumValue {
        value: String,
    }
    let path = samples.join("metadata/command_modules/mojang-commands.json");
    if !path.is_file() {
        return Ok(BTreeMap::new());
    }
    let module: Module = serde_json::from_str(&fs::read_to_string(path)?)?;
    Ok(module
        .command_enums
        .into_iter()
        .map(|Enum { name, values }| {
            let vanilla = values
                .into_iter()
                .map(|EnumValue { value }| value)
                .filter(|value| !value.contains(':') || value.starts_with("minecraft:"));
            (name, vanilla.collect())
        })
        .collect())
}

/// Add the `keys` of every file of `kind` to each identifier it defines.
fn collect_definitions(
    index: &ProjectIndexSession,
    kind: &str,
    keys: &[String],
    definitions: &mut BTreeMap<String, BTreeMap<String, Names>>,
) {
    let paths = index
        .paths()
        .filter(|path| index.file_type(path) == Some(kind));
    for path in paths {
        let mut data = index.lightning_cache_data_for(kind, Some(path), None);
        for identifier in data.remove("identifier").unwrap_or_default() {
            let members = definitions.entry(identifier).or_default();
            for key in keys {
                let names = members.entry(key.clone()).or_default();
                names.extend(data.get(key).into_iter().flatten().cloned());
            }
        }
    }
}

/// `source` with `names` added to the `enum`, or the `properties`, of the
/// schema at `pointer`, and how many of them were new.
fn add_names(source: &str, pointer: &str, mut names: Names) -> Option<(String, usize)> {
    let document = JsonDocument::parse(source);
    let schema = document.root()?.pointer(pointer)?;
    let (list, brackets) = match schema.get("enum") {
        Some(list) => (list, ('[', ']')),
        None => (schema.get("properties")?, ('{', '}')),
    };
    let before = match list.as_object() {
        Some(properties) => properties.keys().map(str::to_owned).collect::<Names>(),
        None => list
            .as_array()?
            .iter()
            .map(|name| name.as_str().map(str::to_owned))
            .collect::<Option<Names>>()?,
    };
    let known = before.len();
    names.extend(before);
    let added = names.len() - known;
    if added == 0 {
        return Some((source.to_owned(), 0));
    }
    let span = list.span().start as usize..list.span().end as usize;
    let line = source[..span.start].rfind('\n').map_or(0, |at| at + 1);
    let indent: String = source[line..]
        .chars()
        .take_while(|character| matches!(character, ' ' | '\t'))
        .collect();
    let step = if indent.starts_with(' ') {
        "    "
    } else {
        "\t"
    };
    let mut text = String::from(brackets.0);
    for (at, name) in names.iter().enumerate() {
        let comma = if at == 0 { "" } else { "," };
        let name = serde_json::to_string(name).ok()?;
        let value = if brackets.0 == '{' { ": {}" } else { "" };
        write!(text, "{comma}\n{indent}{step}{name}{value}").ok()?;
    }
    write!(text, "\n{indent}{}", brackets.1).ok()?;
    let mut updated = source.to_owned();
    updated.replace_range(span, &text);
    Some((updated, added))
}

/// One line for each definition, without the keys it has nothing for.
fn print_definitions(definitions: &Definitions) -> String {
    let json = |value: &str| serde_json::to_string(value).expect("a string");
    let mut text = String::from("{");
    for (at, (kind, definitions)) in definitions.iter().enumerate() {
        let comma = if at == 0 { "" } else { "," };
        let _ = write!(text, "{comma}\n\t{}: {{", json(kind));
        for (at, (identifier, members)) in definitions.iter().enumerate() {
            let comma = if at == 0 { "" } else { "," };
            let members: BTreeMap<_, _> = members
                .iter()
                .filter(|(_, names)| !names.is_empty())
                .collect();
            let members = serde_json::to_string(&members).expect("lists of strings");
            let _ = write!(text, "{comma}\n\t\t{}: {members}", json(identifier));
        }
        text.push_str("\n\t}");
    }
    text.push_str("\n}\n");
    text
}
