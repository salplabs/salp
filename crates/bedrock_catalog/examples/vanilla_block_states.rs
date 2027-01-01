//! `cargo vanilla-block-states <release>=<mojang-blocks.json>…`: writes
//! `bedrock/language/vanillaBlockStates.json` of the data, the states of each
//! vanilla block by engine release. It replaces the table, so pass every release.
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, error::Error, fs};

#[derive(Deserialize)]
struct Metadata {
    block_properties: Vec<Property>,
    data_items: Vec<Block>,
}

#[derive(Deserialize)]
struct Property {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    values: Vec<Choice>,
}

#[derive(Deserialize)]
struct Choice {
    value: Value,
}

#[derive(Deserialize)]
struct Block {
    name: String,
    properties: Vec<Reference>,
}

#[derive(Deserialize)]
struct Reference {
    name: String,
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut inputs = Vec::new();
    for input in std::env::args().skip(1) {
        let (release, path) = input.split_once('=').ok_or("expected release=path")?;
        inputs.push((
            release.to_owned(),
            serde_json::from_slice(&fs::read(path)?)?,
        ));
    }
    if inputs.is_empty() {
        return Err("usage: cargo vanilla-block-states <release>=<mojang-blocks.json> …".into());
    }
    let data = salp_bedrock_data::checkout::local_source_directory()?;
    fs::write(
        data.join("bedrock/language/vanillaBlockStates.json"),
        project(inputs)?,
    )?;
    Ok(())
}

fn project(inputs: Vec<(String, Metadata)>) -> Result<String, Box<dyn Error>> {
    let columns = inputs.len();
    let mut releases = Vec::new();
    let mut blocks = BTreeMap::new();
    // Intern identical sets across blocks and releases. Empty is a real set.
    let mut domains = Vec::new();
    for (column, (release, source)) in inputs.into_iter().enumerate() {
        if release.split('.').count() != 3
            || !release.split('.').all(|part| part.parse::<u32>().is_ok())
            || releases.contains(&release)
        {
            return Err(format!("invalid or duplicate release {release}").into());
        }
        if source.data_items.is_empty() {
            return Err(format!("no blocks in {release}").into());
        }
        releases.push(release);
        let mut properties = BTreeMap::new();
        for property in source.block_properties {
            let values: Vec<_> = property.values.into_iter().map(|item| item.value).collect();
            if values.is_empty()
                || values.iter().any(|value| match property.kind.as_str() {
                    "bool" => !value.is_boolean(),
                    "int" => value.as_i64().is_none(),
                    "string" => !value.is_string(),
                    _ => true,
                })
                || properties.insert(property.name.clone(), values).is_some()
            {
                return Err(format!("invalid or duplicate property {}", property.name).into());
            }
        }
        for block in source.data_items {
            let name = block
                .name
                .strip_prefix("minecraft:")
                .ok_or("expected vanilla block")?;
            let mut states = BTreeMap::new();
            for property in block.properties {
                let values = properties
                    .get(&property.name)
                    .ok_or_else(|| format!("{name}: missing domain for {}", property.name))?;
                if states.insert(property.name, values).is_some() {
                    return Err(format!("{name}: duplicate property").into());
                }
            }
            let domain = serde_json::to_string(&states)?;
            let id = domains
                .iter()
                .position(|item| item == &domain)
                .unwrap_or_else(|| {
                    domains.push(domain);
                    domains.len() - 1
                });
            let row = blocks
                .entry(name.to_owned())
                .or_insert_with(|| vec![None; columns]);
            if row[column].replace(u16::try_from(id)?).is_some() {
                return Err(format!("duplicate block {name}").into());
            }
        }
    }
    let rows = blocks
        .iter()
        .map(|(name, ids)| {
            format!(
                "{}: {}",
                serde_json::to_string(name).unwrap(),
                serde_json::to_string(ids).unwrap()
            )
        })
        .collect::<Vec<_>>();
    let output = format!("{{\n  \"releases\": {},\n  \"domains\": [\n    {}\n  ],\n  \"blocks\": {{\n    {}\n  }}\n}}\n",
        serde_json::to_string(&releases)?, domains.join(",\n    "), rows.join(",\n    "));
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn generator_shares_domains_and_rejects_incomplete_metadata() {
        let property = json!({"name":"lit","type":"bool","values":[{"value":true}]});
        let sample = json!({
            "block_properties": [property],
            "data_items": [
                {"name":"minecraft:test_a","properties":[{"name":"lit"}]},
                {"name":"minecraft:test_b","properties":[{"name":"lit"}]}
            ]
        });
        let generate = |data| {
            project(vec![(
                "1.0.0".into(),
                serde_json::from_value(data).unwrap(),
            )])
        };
        let table = generate(sample.clone()).unwrap();
        assert_eq!(table, generate(sample.clone()).unwrap());
        let parsed: Value = serde_json::from_str(&table).unwrap();
        assert_eq!(parsed["domains"], json!([{"lit":[true]}]));
        assert_eq!(parsed["blocks"], json!({"test_a":[0],"test_b":[0]}));

        for invalid in [
            json!([]),
            json!([property, property]),
            json!([
                {"name":"lit","type":"bool","values":[{"value":"true"}]}
            ]),
        ] {
            let mut input = sample.clone();
            input["block_properties"] = invalid;
            assert!(generate(input).is_err());
        }
    }
}
