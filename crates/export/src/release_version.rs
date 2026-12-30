//! The version a project's packs are released with, which their manifests hold.
//! Edits replace only the version's own text, so comments and formatting stay.

use salp_syntax::Order as _;
use std::collections::BTreeSet;

use miette::{miette, Result};
use salp_json::{JsonDocument, JsonNode};
use uuid::Uuid;

/// A pack's manifest as written.
pub struct SourceManifest {
    document: JsonDocument,
    /// The pack's header UUID.
    pub id: Uuid,
    pub version: [u32; 3],
}

impl SourceManifest {
    pub fn parse(source: &str) -> Result<Self> {
        let document = crate::parse_manifest(source.as_bytes()).map_err(|error| miette!(error))?;
        let header = document.root().and_then(|root| root.get("header"));
        let id = header
            .and_then(|header| header.get("uuid"))
            .and_then(pack_id)
            .ok_or_else(|| miette!("the header has no valid UUID"))?;
        let version = header
            .and_then(|header| header.get("version"))
            .and_then(read_version)
            .ok_or_else(|| miette!("the header has no version of three numbers up to 65535"))?;
        Ok(Self {
            document,
            id,
            version,
        })
    }

    /// Read a pack ID from a project manifest or a world reference.
    pub fn parse_id(text: &str) -> Option<Uuid> {
        Uuid::parse_str(text).ok()
    }

    /// Inspect other fields alongside the validated pack ID and version.
    pub fn document(&self) -> &JsonDocument {
        &self.document
    }

    /// The manifest's text with `version` on the pack, its modules and its
    /// dependencies on `packs`, the project's own; others stay exact.
    pub fn with_version(&self, version: [u32; 3], packs: &BTreeSet<Uuid>) -> String {
        let root = self.document.root();
        let list = |key| {
            root.and_then(|root| root.get(key))
                .and_then(JsonNode::as_array)
                .into_iter()
                .flatten()
        };
        let own = list("dependencies").filter(|dependency| {
            dependency
                .get("uuid")
                .and_then(pack_id)
                .is_some_and(|id| packs.contains(&id))
        });
        let mut edits = root
            .and_then(|root| root.get("header"))
            .into_iter()
            .chain(list("modules"))
            .chain(own)
            .filter_map(|holder| holder.get("version"))
            .flat_map(|node| version_edits(node, version))
            .collect::<Vec<_>>();
        edits.order_by_key(|(start, ..)| std::cmp::Reverse(*start));
        let mut source = self.document.source().to_owned();
        for (start, end, text) in edits {
            source.replace_range(start..end, &text);
        }
        source
    }
}

fn pack_id(node: JsonNode<'_>) -> Option<Uuid> {
    SourceManifest::parse_id(node.as_str()?)
}

/// `A.B.C`, each part a number Minecraft takes.
pub fn parse_version(version: &str) -> Option<[u32; 3]> {
    version
        .split('.')
        .map(|part| part.parse::<u16>().ok().map(u32::from))
        .collect::<Option<Vec<_>>>()?
        .try_into()
        .ok()
}

/// `[1, 0, 0]`, or `"1.0.0"` as newer manifests write it.
pub(crate) fn read_version(node: JsonNode<'_>) -> Option<[u32; 3]> {
    match node.as_str() {
        Some(text) => parse_version(text),
        None => salp_json::from_node::<[u16; 3]>(node)
            .ok()
            .map(|version| version.map(u32::from)),
    }
}

/// The replacements that write `version` over `node` in the form it has.
fn version_edits(node: JsonNode<'_>, version: [u32; 3]) -> Vec<(usize, usize, String)> {
    let edit = |node: JsonNode<'_>, text| {
        let span = node.span();
        (span.start as usize, span.end as usize, text)
    };
    let [major, minor, patch] = version;
    if node.is_string() {
        return vec![edit(node, format!("\"{major}.{minor}.{patch}\""))];
    }
    let parts = node.as_array().into_iter().flatten().collect::<Vec<_>>();
    if parts.len() != version.len() {
        return vec![edit(node, format!("[{major}, {minor}, {patch}]"))];
    }
    // Number by number, which keeps how the list is laid out.
    parts
        .into_iter()
        .zip(version)
        .map(|(part, number)| edit(part, number.to_string()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_version_replaces_only_version_text_of_the_projects_packs() {
        let source = r#"{
    // Kept.
    "format_version": 2,
    "header": {
        "uuid": "11111111-1111-4111-8111-111111111111",
        "version": [
            1,
            9, // minor
            0
        ],
        "min_engine_version": [1, 21, 0]
    },
    "modules": [{ "type": "data", "version": [1,0,0] }, { "type": "script", "version": "1.0.0" }],
    "dependencies": [
        { "uuid": "22222222-2222-4222-8222-22222222222A", "version": [1, 0, 0] },
        { "uuid": "33333333-3333-4333-8333-333333333333", "version": [4, 5, 6] },
        { "module_name": "@minecraft/server", "version": "1.9.0" }
    ]
}
"#;
        let manifest = SourceManifest::parse(source).unwrap();
        assert_eq!(manifest.version, [1, 9, 0]);
        let packs = BTreeSet::from([
            manifest.id,
            Uuid::parse_str("22222222-2222-4222-8222-22222222222a").unwrap(),
        ]);
        let expected = source
            .replace("            9, // minor", "            10, // minor")
            .replace("\"version\": [1,0,0]", "\"version\": [1,10,0]")
            .replace("\"version\": \"1.0.0\"", "\"version\": \"1.10.0\"")
            .replace("\"version\": [1, 0, 0]", "\"version\": [1, 10, 0]");
        assert_eq!(manifest.with_version([1, 10, 0], &packs), expected);
    }

    #[test]
    fn reads_both_forms_and_refuses_what_is_no_version() {
        let parse = |version: &str| {
            SourceManifest::parse(&format!(
                r#"{{"header":{{"uuid":"11111111-1111-4111-8111-111111111111","version":{version}}}}}"#
            ))
            .map(|manifest| manifest.version)
        };
        assert_eq!(parse("[1, 2, 3]").unwrap(), [1, 2, 3]);
        assert_eq!(parse("\"1.2.3\"").unwrap(), [1, 2, 3]);
        for version in [
            "[1, 2]",
            "[4294967295, 0, 0]",
            "\"1.2\"",
            "\"1.2.3-beta\"",
            "\"70000.0.0\"",
            "null",
        ] {
            assert!(parse(version).is_err(), "{version}");
        }
        // Exports read the same forms, so a release tag is compared with either.
        let files = crate::ArchiveFiles::from([(
            "BP/manifest.json".into(),
            br#"{"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":"1.2.3"}}"#
                .to_vec(),
        )]);
        assert_eq!(crate::authored_version(&files).unwrap(), [1, 2, 3]);
    }
}
