//! Cold and warm value completion, hover and editor metadata over large
//! vanilla enums.
//!
//! "Cold" starts every sample from a fresh catalog (projections stay shared, as
//! they do between contexts). Value completion keeps nothing between requests,
//! so its cold and warm times should agree.
//! "Warm" repeats on one catalog. Prints the median of `SAMPLES` runs, so two
//! builds can be compared by alternating their binaries.

use std::hint::black_box;
use std::time::{Duration, Instant};

use salp_bedrock_catalog::{BedrockCatalog, BedrockCompletionTarget};
use salp_json::JsonPathSegment;
use serde_json::{json, Value};

const SAMPLES: usize = 31;

struct Field {
    name: &'static str,
    definition: &'static str,
    path: &'static [&'static str],
    property: &'static str,
    value: &'static str,
    instance: fn() -> Value,
}

const FIELDS: &[Field] = &[
    Field {
        name: "terrain_texture",
        definition: "terrainTexture",
        path: &["texture_data", "demo:texture", "textures"],
        property: "textures",
        value: "textures/blocks/stone",
        instance: || json!({"texture_data":{"demo:texture":{"textures":"textures/"}}}),
    },
    Field {
        name: "block_identifier",
        definition: "item",
        path: &[
            "minecraft:item",
            "components",
            "minecraft:block_placer",
            "block",
        ],
        property: "block",
        value: "minecraft:stone",
        instance: || {
            json!({
                "format_version": "1.26.10",
                "minecraft:item": {
                    "description": {"identifier": "demo:item"},
                    "components": {"minecraft:block_placer": {"block": "minecraft:"}}
                }
            })
        },
    },
];

fn segments(names: &[&str]) -> Vec<JsonPathSegment> {
    names
        .iter()
        .map(|name| JsonPathSegment::Property((*name).into()))
        .collect()
}

fn median(mut samples: Vec<Duration>) -> Duration {
    samples.sort();
    samples[samples.len() / 2]
}

fn time(mut run: impl FnMut()) -> Duration {
    let started = Instant::now();
    run();
    started.elapsed()
}

fn main() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let filter = std::env::args().nth(1).filter(|arg| !arg.starts_with('-'));
    for field in FIELDS {
        let path = segments(field.path);
        let parent = segments(&field.path[..field.path.len() - 1]);
        let instance = (field.instance)();
        let property = BedrockCompletionTarget::Property {
            name: field.property.into(),
            include_values: true,
        };
        let value = BedrockCompletionTarget::Value(field.value.into());
        let complete = |catalog: &BedrockCatalog, prefix: &str| {
            let schema = catalog.resolve_schema(field.definition, None).unwrap();
            black_box(
                schema
                    .value_completions(&path, Some(&instance), prefix, 512)
                    .unwrap(),
            )
        };
        let document = |catalog: &BedrockCatalog, target: &BedrockCompletionTarget| {
            let at = match target {
                BedrockCompletionTarget::Property { .. } => &parent,
                BedrockCompletionTarget::Value(_) => &path,
            };
            let schema = catalog.resolve_schema(field.definition, None).unwrap();
            black_box(
                schema
                    .completion_documentation(at, Some(&instance), target)
                    .unwrap(),
            )
        };
        let metadata = |catalog: &BedrockCatalog| {
            let schema = catalog.resolve_schema(field.definition, None).unwrap();
            black_box(schema.value_metadata(&path, Some(&instance)).unwrap())
        };

        // Shape checks, and process-wide warm-up of shared projections.
        let catalog = BedrockCatalog::bundled().unwrap();
        let all = complete(&catalog, "");
        let options = catalog
            .resolve_schema(field.definition, None)
            .unwrap()
            .value_completions(&path, Some(&instance), "", usize::MAX)
            .unwrap()
            .options
            .len();
        let hover = document(&catalog, &property).expect("property documentation");
        let found = document(&catalog, &value).is_some();
        let properties = metadata(&catalog);
        eprintln!(
            "{}: {options} options (page {}, has_more {}), {} allowed values, value found {found}, {} metadata records with {} value options",
            field.name,
            all.options.len(),
            all.has_more,
            hover.allowed_values.len(),
            properties.len(),
            properties.iter().map(|property| property.value_options.len()).sum::<usize>(),
        );

        type Scenario<'a> = (&'a str, Box<dyn Fn(&BedrockCatalog) + 'a>);
        let scenarios: Vec<Scenario<'_>> = vec![
            (
                "complete_empty",
                Box::new(|catalog| drop(complete(catalog, ""))),
            ),
            (
                "complete_prefix",
                Box::new(|catalog| drop(complete(catalog, "stone"))),
            ),
            (
                "hover_property",
                Box::new(|catalog| drop(document(catalog, &property))),
            ),
            (
                "hover_value",
                Box::new(|catalog| drop(document(catalog, &value))),
            ),
            (
                "value_metadata",
                Box::new(|catalog| drop(metadata(catalog))),
            ),
        ];
        for (name, run) in &scenarios {
            let label = format!("{}/{name}", field.name);
            if filter
                .as_deref()
                .is_some_and(|filter| !label.contains(filter))
            {
                continue;
            }
            let cold = median(
                (0..SAMPLES)
                    .map(|_| {
                        let catalog = BedrockCatalog::bundled().unwrap();
                        time(|| run(&catalog))
                    })
                    .collect(),
            );
            let catalog = BedrockCatalog::bundled().unwrap();
            run(&catalog);
            let warm = median((0..SAMPLES).map(|_| time(|| run(&catalog))).collect());
            println!("{label:40} cold {cold:>12.3?} warm {warm:>12.3?}");
        }
    }
}
