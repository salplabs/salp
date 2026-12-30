//! Rewrite exported copies only. Allocation/coordination belongs to the caller.

use miette::{miette, Result};
use salp_protocol::ExportIdentity;
use salp_syntax::CollectSorted as _;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub fn validate(identity: &ExportIdentity) -> Result<()> {
    if identity.channel.is_empty()
        || identity.channel.len() > 64
        || !identity
            .channel
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(miette!(
            "export channel must contain 1–64 ASCII letters, digits, dots, underscores or hyphens"
        ));
    }
    if identity.version == [0, 0, 0] || identity.version.iter().any(|part| *part > 65_535) {
        return Err(miette!(
            "explicit export version must be nonzero, with each component between 0 and 65535"
        ));
    }
    Ok(())
}

pub fn channel_uuid(original: &str, channel: &str) -> Result<String> {
    let original = Uuid::parse_str(original)
        .map_err(|error| miette!("invalid exported UUID `{original}`: {error}"))?;
    let digest =
        Sha256::digest(format!("salp.export-channel.v1\0{channel}\0{original}").as_bytes());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(Uuid::from_bytes(bytes).to_string())
}

/// Apply one explicit channel/version to the final mcaddon/world/template ZIP.
/// Header/module IDs stay stable within a channel; internal pack and embedded
/// world references follow the same identities. External dependencies stay exact.
pub fn rewrite_archive(bytes: &[u8], identity: &ExportIdentity) -> Result<Vec<u8>> {
    let mut files: BTreeMap<String, Vec<u8>> = crate::extract_zip_entries(bytes)?
        .into_iter()
        .map(|(path, bytes)| (path.to_string(), bytes))
        .into_map();
    rewrite_files(&mut files, identity)?;
    crate::write_zip(&files, zip::write::SimpleFileOptions::default())
}

/// [`rewrite_archive`] on archive entries, before they are zipped.
pub fn rewrite_files(
    files: &mut BTreeMap<String, Vec<u8>>,
    identity: &ExportIdentity,
) -> Result<()> {
    validate(identity)?;
    let mut manifests = BTreeMap::new();
    let mut headers = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for (path, bytes) in files.iter() {
        if path != "manifest.json" && !path.ends_with("/manifest.json") {
            continue;
        }
        let manifest: Value = crate::parse_manifest_value(bytes)
            .map_err(|error| miette!("invalid exported manifest `{path}`: {error}"))?;
        if !matches!(manifest["format_version"].as_u64(), Some(1 | 2)) {
            return Err(miette!(
                "explicit export channels currently support manifest formats 1 and 2 only: `{path}`"
            ));
        }
        let id = manifest["header"]["uuid"]
            .as_str()
            .ok_or_else(|| miette!("missing header UUID in `{path}`"))?;
        let id = Uuid::parse_str(id)
            .map_err(|error| miette!("invalid header UUID in `{path}`: {error}"))?
            .to_string();
        if !seen.insert(id.clone()) {
            return Err(miette!("duplicate exported header/module UUID `{id}`"));
        }
        headers.insert(id.clone(), channel_uuid(&id, &identity.channel)?);
        manifests.insert(path.clone(), manifest);
    }
    if manifests.is_empty() {
        return Err(miette!("export has no pack or template manifests"));
    }
    for (path, mut manifest) in manifests {
        let id = Uuid::parse_str(manifest["header"]["uuid"].as_str().unwrap())
            .unwrap()
            .to_string();
        manifest["header"]["uuid"] = Value::String(headers[&id].clone());
        manifest["header"]["version"] = serde_json::json!(identity.version);
        let modules = manifest["modules"]
            .as_array_mut()
            .ok_or_else(|| miette!("missing modules in `{path}`"))?;
        if modules.is_empty() {
            return Err(miette!("empty modules in `{path}`"));
        }
        for module in modules {
            let id = module["uuid"]
                .as_str()
                .ok_or_else(|| miette!("missing module UUID in `{path}`"))?;
            let id = Uuid::parse_str(id)
                .map_err(|error| miette!("invalid module UUID in `{path}`: {error}"))?
                .to_string();
            if !seen.insert(id.clone()) {
                return Err(miette!("duplicate exported header/module UUID `{id}`"));
            }
            module["uuid"] = Value::String(channel_uuid(&id, &identity.channel)?);
            module["version"] = serde_json::json!(identity.version);
        }
        if let Some(dependencies) = manifest
            .get_mut("dependencies")
            .and_then(Value::as_array_mut)
        {
            for dependency in dependencies {
                if dependency.get("module_name").is_some() {
                    continue;
                }
                let mapped = dependency["uuid"]
                    .as_str()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    .and_then(|id| headers.get(&id.to_string()));
                if let Some(mapped) = mapped {
                    dependency["uuid"] = Value::String(mapped.clone());
                    dependency["version"] = serde_json::json!(identity.version);
                }
            }
        }
        files.insert(
            path,
            serde_json::to_vec_pretty(&manifest).map_err(|error| miette!("{error}"))?,
        );
    }
    for (path, bytes) in files.iter_mut() {
        if !["world_behavior_packs.json", "world_resource_packs.json"].contains(&path.as_str()) {
            continue;
        }
        let mut references: Value = crate::parse_manifest_value(bytes)
            .map_err(|error| miette!("invalid exported world pack references: {error}"))?;
        let references = references
            .as_array_mut()
            .ok_or_else(|| miette!("world pack references must be an array"))?;
        for reference in references.iter_mut() {
            let mapped = reference["pack_id"]
                .as_str()
                .and_then(|id| Uuid::parse_str(id).ok())
                .and_then(|id| headers.get(&id.to_string()));
            if let Some(mapped) = mapped {
                reference["pack_id"] = Value::String(mapped.clone());
                reference["version"] = serde_json::json!(identity.version);
            }
        }
        *bytes = serde_json::to_vec_pretty(references).map_err(|error| miette!("{error}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const BP: &str = "11111111-1111-4111-8111-111111111111";
    const RP: &str = "22222222-2222-4222-8222-222222222222";
    fn source() -> Vec<u8> {
        let pack = |id, module, kind| {
            serde_json::to_vec(&serde_json::json!({
            "format_version":2,"header":{"uuid":id,"version":[1,0,0],"min_engine_version":[1,21,0]},
            "modules":[{"uuid":module,"type":kind,"version":[1,0,0]}],
            "dependencies":[{"uuid":RP,"version":[1,0,0]},{"module_name":"@minecraft/server","version":"1.9.0"},{"uuid":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","version":[4,5,6]}]
        })).unwrap()
        };
        crate::write_zip(
            &BTreeMap::from([
                (
                    "BP/manifest.json".into(),
                    pack(BP, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "data"),
                ),
                (
                    "RP/manifest.json".into(),
                    pack(RP, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "resources"),
                ),
                (
                    "world_behavior_packs.json".into(),
                    serde_json::to_vec(&serde_json::json!([{"pack_id":BP,"version":[1,0,0]}]))
                        .unwrap(),
                ),
                ("asset.bin".into(), vec![0, 255, 1]),
            ]),
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap()
    }
    fn unpack(bytes: &[u8]) -> BTreeMap<String, Vec<u8>> {
        crate::extract_zip_entries(bytes)
            .unwrap()
            .into_iter()
            .map(|(path, bytes)| (path.to_string(), bytes))
            .collect()
    }
    #[test]
    fn channel_ids_are_stable_across_versions_and_distinct_across_channels() {
        let source = source();
        let policy = |channel: &str, version| ExportIdentity {
            channel: channel.into(),
            version,
        };
        let first = rewrite_archive(&source, &policy("pr-42", [1, 0, 1])).unwrap();
        assert_eq!(
            first,
            rewrite_archive(&source, &policy("pr-42", [1, 0, 1])).unwrap()
        );
        let get = |bytes: &[u8]| {
            serde_json::from_slice::<Value>(&unpack(bytes)["BP/manifest.json"]).unwrap()
        };
        let a = get(&first);
        let b = get(&rewrite_archive(&source, &policy("pr-42", [1, 0, 2])).unwrap());
        let other = get(&rewrite_archive(&source, &policy("pr-43", [1, 0, 1])).unwrap());
        assert_eq!(a["header"]["uuid"], b["header"]["uuid"]);
        assert_eq!(a["modules"][0]["uuid"], b["modules"][0]["uuid"]);
        assert_ne!(a["header"]["uuid"], other["header"]["uuid"]);
        assert_ne!(a["header"]["uuid"], BP);
        assert_eq!(b["header"]["version"], serde_json::json!([1, 0, 2]));
        assert_eq!(b["modules"][0]["version"], serde_json::json!([1, 0, 2]));
    }
    #[test]
    fn dependencies_and_world_references_follow_copies_without_changing_external_data() {
        let original = source();
        let files = unpack(
            &rewrite_archive(
                &original,
                &ExportIdentity {
                    channel: "preview".into(),
                    version: [2, 3, 4],
                },
            )
            .unwrap(),
        );
        let bp: Value = serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        let rp: Value = serde_json::from_slice(&files["RP/manifest.json"]).unwrap();
        let refs: Value = serde_json::from_slice(&files["world_behavior_packs.json"]).unwrap();
        assert_eq!(bp["dependencies"][0]["uuid"], rp["header"]["uuid"]);
        assert_eq!(
            bp["dependencies"][0]["version"],
            serde_json::json!([2, 3, 4])
        );
        assert_eq!(
            bp["dependencies"][1],
            serde_json::json!({"module_name":"@minecraft/server","version":"1.9.0"})
        );
        assert_eq!(
            bp["dependencies"][2]["version"],
            serde_json::json!([4, 5, 6])
        );
        assert_eq!(
            bp["header"]["min_engine_version"],
            serde_json::json!([1, 21, 0])
        );
        assert_eq!(refs[0]["pack_id"], bp["header"]["uuid"]);
        assert_eq!(refs[0]["version"], serde_json::json!([2, 3, 4]));
        assert_eq!(files["asset.bin"], vec![0, 255, 1]);
    }
    #[test]
    fn invalid_channel_versions_and_duplicate_ids_are_refused() {
        for (channel, version) in [
            ("", [1, 0, 0]),
            ("../x", [1, 0, 0]),
            ("preview", [0, 0, 0]),
            ("preview", [65_536, 0, 0]),
        ] {
            assert!(rewrite_archive(
                &source(),
                &ExportIdentity {
                    channel: channel.into(),
                    version
                }
            )
            .is_err());
        }
        let mut files = unpack(&source());
        files.insert(
            "Other/manifest.json".into(),
            files["BP/manifest.json"].clone(),
        );
        let bytes = crate::write_zip(&files, zip::write::SimpleFileOptions::default()).unwrap();
        assert!(rewrite_archive(
            &bytes,
            &ExportIdentity {
                channel: "preview".into(),
                version: [1, 0, 0]
            }
        )
        .unwrap_err()
        .to_string()
        .contains("duplicate"));
    }
}
