//! Compiled menus against the walk they replace, which now only this test has.

use super::*;
use crate::schema_keywords::BedrockSchemaContext;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Debug, Clone, PartialEq, Eq)]
struct Row {
    name: String,
    title: Option<String>,
    description: Option<String>,
    markdown: Option<String>,
    sort_text: Option<String>,
    snippet: String,
    starter: String,
    is_deprecated: bool,
    is_required: bool,
}

/// `text` without the identifiers the catalog invents for each request.
fn settled(text: &str) -> String {
    let mut text = text.to_owned();
    while let Some(at) = (0..text.len().saturating_sub(35)).find(|&at| {
        text.get(at..at + 36).is_some_and(|part| {
            (part.bytes().enumerate()).all(|(at, byte)| match at {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
        })
    }) {
        text.replace_range(at..at + 36, "UUID");
    }
    text
}

fn rows(matches: &PropertyMatches) -> Vec<Row> {
    let row = |(index, found): (usize, PropertyMatch<'_>)| Row {
        name: found.name().to_owned(),
        title: found.title().map(str::to_owned),
        description: found.description().map(str::to_owned),
        markdown: found.markdown().map(str::to_owned),
        sort_text: found.sort_text().map(str::to_owned),
        snippet: settled(found.snippet()),
        starter: settled(&found.starter()),
        is_deprecated: found.deprecated(),
        is_required: matches.is_required(index),
    };
    matches.iter().enumerate().map(row).collect()
}

/// What the walk finds, the first schema of each name first.
fn walked<'s>(
    catalog: &'s BedrockCatalog,
    schema: Schema<'s>,
    path: &'s str,
    object: Option<&Value>,
) -> Walk<'s> {
    let mut walk = Walk::default();
    let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
    catalog.collect_root_properties_for_instance(
        schema,
        path,
        object,
        &mut HashSet::default(),
        &mut walk,
        &mut budget,
        false,
        0,
    );
    assert_ne!(budget, 0, "{path}");
    walk.found.sort_by_key(|declared| declared.name);
    walk
}

fn walked_rows(catalog: &BedrockCatalog, walk: &Walk<'_>, memo: &mut Memo) -> Vec<Row> {
    let mut rows = Vec::new();
    for copies in walk.found.chunk_by(|left, right| left.name == right.name) {
        let first = &copies[0];
        let row = memo
            .entry((first.schema.id(), first.path.as_ptr() as usize))
            .or_insert_with(|| {
                let live = catalog.live_property(first.name, first.schema, first.path);
                let full = catalog.schema_property(first.name, first.schema, first.path);
                assert_eq!(
                    settled(&live.snippet),
                    settled(&schema_value_snippet(&full))
                );
                (!live.hidden).then(|| Row {
                    name: String::new(),
                    title: live.title,
                    description: live.description,
                    markdown: live.markdown,
                    sort_text: live.sort_text,
                    snippet: settled(&live.snippet),
                    starter: settled(&live.starter),
                    is_deprecated: live.deprecated,
                    is_required: false,
                })
            });
        if let Some(row) = row {
            rows.push(Row {
                name: first.name.to_owned(),
                is_required: copies.iter().any(|copy| copy.required),
                ..row.clone()
            });
        }
    }
    rows
}

type Memo = HashMap<(schema_ir::NodeId, usize), Option<Row>>;

const ALL_EXPERIMENTS: [&str; 8] = [
    "cavesAndCliffs",
    "creationOfCustomBiomes",
    "educationEdition",
    "experimentalCreatorCameraFeatures",
    "experimentalVoxelShapeFeatures",
    "pointsOfInterest",
    "theWildUpdate",
    "upcomingCreatorFeatures",
];

/// A project with a few names of every kind.
#[derive(Debug)]
struct Everything;

impl crate::SchemaReferenceSource for Everything {
    fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
        // One the schemas have too, and one that needs escapes.
        ["demo:one", "minecraft:health", "a \"quoted\" $name"]
            .map(str::to_owned)
            .into()
    }
    fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
        None
    }
}

fn contexts() -> Vec<BedrockSchemaContext> {
    let project = |settings: Value| {
        let kinds = ["block", "item", "entity"].map(|kind| {
            let names = ["demo:part", "minecraft:geometry"].map(str::to_owned);
            (kind.to_owned(), names.into_iter().collect())
        });
        BedrockSchemaContext::new(
            serde_json::from_value(settings).unwrap(),
            Default::default(),
            Default::default(),
            Some(Arc::new(Everything)),
            Arc::new(kinds.into_iter().collect()),
        )
    };
    let settings = |target: &str, experiments: bool| {
        let mut settings = serde_json::to_value(crate::BedrockProjectSettings::default()).unwrap();
        settings["target_version"] = json!(target);
        settings["experimental_gameplay"] = ALL_EXPERIMENTS
            .iter()
            .map(|name| ((*name).to_owned(), json!(experiments)))
            .collect::<serde_json::Map<_, _>>()
            .into();
        settings
    };
    vec![
        BedrockSchemaContext::default(),
        project(settings("1.16.0", false)),
        project(settings("1.21.50", true)),
        project(settings("1.26.0", true)),
    ]
}

/// Whatever `condition`, a schema, looks at, as objects that differ there.
fn objects(node: Schema<'_>, catalog: &BedrockCatalog, path: &str) -> Vec<Value> {
    /// The members `node` names with a value it accepts.
    fn members(
        node: Schema<'_>,
        catalog: &BedrockCatalog,
        path: &str,
        depth: usize,
        found: &mut Vec<serde_json::Map<String, Value>>,
    ) {
        if depth > 6 || found.len() > 40 {
            return;
        }
        let mut object = serde_json::Map::new();
        let names = node.get("required").and_then(Schema::as_array);
        for name in names.into_iter().flatten().filter_map(Schema::as_str) {
            object.insert(name.to_owned(), json!(1));
        }
        let properties = node.get("properties").and_then(Schema::as_object);
        for (name, property) in properties.into_iter().flatten().take(40) {
            let values = property.get("enum").and_then(Schema::as_array);
            let value =
                (property.get("const")).or_else(|| values.and_then(schema_ir::Array::first));
            if let Some(value) = value {
                object.insert(name.to_owned(), value.to_value());
                if depth > 0 {
                    found.push([(name.to_owned(), value.to_value())].into_iter().collect());
                }
            }
        }
        if depth > 0 && !object.is_empty() {
            found.push(object);
        }
        if let Some(reference) = node.get("$ref").and_then(Schema::as_str) {
            if let Some((path, _, node)) = catalog.resolve_schema_ref(path, reference) {
                members(node, catalog, path, depth + 1, found);
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            let branches = node.get(keyword).and_then(Schema::as_array);
            for branch in branches.into_iter().flatten() {
                members(branch, catalog, path, depth + 1, found);
            }
        }
        for keyword in ["if", "then", "else", "not"] {
            if let Some(branch) = node.get(keyword) {
                members(branch, catalog, path, depth + 1, found);
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            let names = node.get(keyword).and_then(Schema::as_object);
            for (name, _) in names.into_iter().flatten() {
                found.push([(name.to_owned(), json!({}))].into_iter().collect());
            }
        }
    }
    let mut found = Vec::new();
    members(node, catalog, path, 0, &mut found);
    let mut objects = vec![json!({}), json!({"unknown_member": 1}), json!("text")];
    objects.extend(found.into_iter().map(Value::Object));
    let mut seen = HashSet::new();
    objects.retain(|object| seen.insert(object.to_string()));
    objects
}

/// Every schema of the bundle an object can have offers what the walk finds:
/// in every format version, with and without a project, and for objects that
/// answer its conditions differently.
#[test]
fn compiled_menus_offer_what_the_walk_finds() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let (places, versions) = catalog.menu_places();
    let contexts = contexts();
    let (next, menus, compared, longest) = (
        AtomicUsize::new(0),
        AtomicUsize::new(0),
        AtomicUsize::new(0),
        AtomicUsize::new(0),
    );
    // A place in the default context, and in some versions with a project.
    let catalogs: Vec<(usize, BedrockCatalog)> = (contexts.iter().enumerate())
        .flat_map(|(at, context)| {
            let every = if at == 0 { 1 } else { versions.len() / 5 };
            let versions = versions.iter().rev().step_by(every);
            versions.map(move |version| (at, context.with_document_version(*version)))
        })
        .map(|(at, context)| {
            let mut catalog = catalog.clone();
            catalog.schemas = catalog.schemas.with_context(Arc::new(context));
            (at, catalog)
        })
        .collect();
    let check = |catalog: &BedrockCatalog, at: usize, memo: &mut Memo| {
        for &(node, path) in &places {
            let schema = catalog.in_context(node, path).unwrap();
            if catalog.compiled_menu(schema).is_none() {
                assert!(
                    walked(catalog, schema, path, None).found.is_empty(),
                    "{path}"
                );
                continue;
            }
            menus.fetch_add(1, Ordering::Relaxed);
            let mut objects = objects(schema, catalog, path);
            objects.truncate(if at == 0 { 6 } else { 40 });
            let objects = objects.iter().map(Some).chain([None]);
            for object in objects {
                let walk = walked(catalog, schema, path, object);
                let expected = walked_rows(catalog, &walk, memo);
                let mut opened = Opened::default();
                catalog
                    .open_menu(schema, path, object, &mut opened)
                    .unwrap();
                let found = |prefix: &str| {
                    let typed = Typed::new(prefix);
                    let mut found = catalog.menu_matches(&opened, &typed).unwrap();
                    found.drop_hidden();
                    catalog.fill_in_project_values(&mut found).unwrap();
                    found
                };
                let context = || {
                    let text = node.to_value().to_string();
                    let text: String = text.chars().take(600).collect();
                    let version = catalog.schemas.context.document_version();
                    format!(
                        "{path} {} {version:?} context {at} for {object:?}: {text}",
                        node.word()
                    )
                };
                let all = rows(&found(""));
                if all != expected {
                    let names =
                        |rows: &[Row]| rows.iter().map(|it| it.name.clone()).collect::<Vec<_>>();
                    assert_eq!(names(&all), names(&expected), "{}", context());
                    for (found, expected) in all.iter().zip(&expected) {
                        assert_eq!(found, expected, "{}", context());
                    }
                }
                compared.fetch_add(1, Ordering::Relaxed);
                longest.fetch_max(all.len(), Ordering::Relaxed);
                if object.is_some() {
                    continue;
                }
                for prefix in ["minecraft:be", "e", "nm", "é", "A \"q"] {
                    let query = FuzzyQuery::new(prefix);
                    let expected: Vec<_> = (expected.iter())
                        .filter_map(|row| Some((query.score(&row.name)?, &row.name)))
                        .collect();
                    let found = found(prefix);
                    let scores = found.found.iter().map(|found| found.score);
                    let found: Vec<_> = scores.zip(found.iter().map(|it| it.name())).collect();
                    assert!(
                        found
                            .iter()
                            .map(|it| (it.0, it.1))
                            .eq(expected.iter().map(|it| (it.0, it.1.as_str()))),
                        "{prefix}: {found:?} {expected:?} {}",
                        context()
                    );
                }
                let is_sampled = at > 0
                    || catalog.schemas.context.document_version() == DocumentVersion::Unknown;
                for row in expected.iter().filter(|_| is_sampled) {
                    let mut documentation =
                        CompletionDocumentationBuilder::new(BedrockCompletionTarget::Property {
                            name: row.name.clone(),
                            include_values: false,
                        });
                    for declared in walk.found.iter().filter(|it| it.name == row.name) {
                        catalog.collect_schema_metadata(
                            declared.schema,
                            declared.path,
                            &mut HashSet::default(),
                            &mut documentation,
                        );
                    }
                    let found = catalog.menu_documentation(&opened, &row.name).unwrap();
                    assert_eq!(found, documentation.finish(), "{} {}", row.name, context());
                }
            }
        }
    };
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                while let Some((at, catalog)) = catalogs.get(next.fetch_add(1, Ordering::Relaxed)) {
                    check(catalog, *at, &mut HashMap::new());
                }
            });
        }
    });
    println!(
        "{} menus in {} contexts, {} comparisons",
        menus.into_inner() / catalogs.len(),
        catalogs.len(),
        compared.into_inner()
    );
    // Editors get 512 at once, and ask again for each letter of a longer list.
    assert!(longest.into_inner() <= 512);
}

/// Matches name records of one definition's chunk and the common one. The
/// menu of another definition at the same place is walked instead.
#[test]
fn menus_of_two_definitions_merge_like_the_walk() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let (places, _) = catalog.menu_places();
    let mut largest: HashMap<u32, (usize, Schema<'static>, &str)> = HashMap::new();
    for (node, path) in places {
        let Some((menus, _)) = catalog.compiled_menu(node) else {
            continue;
        };
        let chunk = menus.chunk.bundle_place().unwrap();
        let count = walked(&catalog, node, path, None).found.len();
        let most = largest.entry(chunk).or_insert((0, node, path));
        if count > most.0 {
            *most = (count, node, path);
        }
    }
    let mut largest: Vec<_> = largest.into_iter().collect();
    largest.sort_by_key(|(chunk, _)| *chunk);
    // The common chunk is the first, and goes with any other.
    assert_eq!(largest[0].0, 0);
    let mut memo = HashMap::new();
    for trio in largest[1..].windows(2) {
        let nodes = [trio[0].1, largest[0].1, trio[1].1];
        let mut opened = Opened::default();
        let mut walk = Walk::default();
        for (_, node, path) in nodes {
            let schema = catalog.in_context(node, path).unwrap();
            catalog
                .open_menu(schema, path, None::<&Value>, &mut opened)
                .unwrap();
            walk.found
                .extend(walked(&catalog, schema, path, None).found);
        }
        assert!(matches!(
            opened.menus[..],
            [
                OpenedMenu::Compiled { .. },
                OpenedMenu::Compiled { .. },
                OpenedMenu::Walked(_)
            ]
        ));
        walk.found.sort_by_key(|declared| declared.name);
        let mut found = catalog.menu_matches(&opened, &Typed::new("")).unwrap();
        found.drop_hidden();
        catalog.fill_in_project_values(&mut found).unwrap();
        assert_eq!(rows(&found), walked_rows(&catalog, &walk, &mut memo));
    }
}

/// Hands what applies at `path` to `sink`; what is left of the budget.
fn collect_at<'s>(
    schema: &'s BedrockResolvedSchema<'_>,
    path: &[JsonPathSegment],
    sink: &mut dyn RootPropertySink<'s>,
) -> usize {
    let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
    schema.catalog.collect_properties_at_location(
        schema.root_schema(false).unwrap(),
        &schema.key,
        path,
        None::<&Value>,
        &mut HashSet::default(),
        sink,
        &mut budget,
        false,
        0,
    );
    budget
}

/// Where several schemas apply to one object, their menus together offer what
/// one walk over all of them finds.
#[test]
fn menus_of_one_place_merge_like_the_walk() {
    let bundled = BedrockCatalog::bundled().unwrap();
    let contexts = contexts();
    let contexts = [&contexts[0], &contexts[2]];
    let next = AtomicUsize::new(0);
    let merged = AtomicUsize::new(0);
    let keys: Vec<&str> = bundled.schemas.bundle.keys().collect();
    let check = |catalog: &BedrockCatalog, key: &str, seen: &mut HashSet<Vec<_>>| {
        let schema = catalog.resolve_schema(key, None).unwrap();
        let mut memo = HashMap::new();
        let mut paths = vec![Vec::new()];
        while let Some(path) = paths.pop() {
            let mut places = Places::default();
            collect_at(&schema, &path, &mut places);
            let places: Vec<_> = places.found.iter().map(|it| it.0.id()).collect();
            if places.is_empty() || !seen.insert(places) {
                continue;
            }
            let mut walk = Walk::default();
            assert_ne!(collect_at(&schema, &path, &mut walk), 0, "{key} {path:?}");
            walk.found.sort_by_key(|declared| declared.name);
            let opened = schema.open_menus(&path, None::<&Value>).unwrap();
            let is_compiled = |menu: &&OpenedMenu<'_>| matches!(menu, OpenedMenu::Compiled { .. });
            if opened.menus.iter().filter(is_compiled).count() > 1 {
                merged.fetch_add(1, Ordering::Relaxed);
                let mut found = catalog.menu_matches(&opened, &Typed::new("")).unwrap();
                found.drop_hidden();
                catalog.fill_in_project_values(&mut found).unwrap();
                let expected = walked_rows(catalog, &walk, &mut memo);
                assert_eq!(rows(&found), expected, "{key} {path:?}");
            }
            let names = walk.found.iter().map(|declared| declared.name);
            let mut names: Vec<_> = names.chain(["demo:part"]).collect();
            names.dedup();
            let names = names
                .into_iter()
                .map(|it| JsonPathSegment::Property(it.into()));
            for segment in names.chain([JsonPathSegment::ArrayIndex(0)]) {
                paths.push(path.iter().cloned().chain([segment]).collect());
            }
        }
    };
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let mut seen = [HashSet::new(), HashSet::new()];
                while let Some(key) = keys.get(next.fetch_add(1, Ordering::Relaxed)) {
                    for (context, seen) in contexts.iter().zip(&mut seen) {
                        let mut catalog = bundled.clone();
                        catalog.schemas =
                            (catalog.schemas).with_context(Arc::new((*context).clone()));
                        check(&catalog, key, seen);
                    }
                }
            });
        }
    });
    let merged = merged.into_inner();
    println!("{merged} places with several menus");
    assert_ne!(merged, 0);
}
