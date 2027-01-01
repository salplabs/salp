//! Export allocation flows that still need project scaffolding/templates.

use std::collections::BTreeMap;

use salp_export::{extract_zip_entries, ArchiveFiles};
use salp_protocol::ExportAllocation;

fn files(archive: &[u8]) -> ArchiveFiles {
    extract_zip_entries(archive)
        .unwrap()
        .into_iter()
        .map(|(path, bytes)| (path.to_string(), bytes))
        .collect()
}

struct Reservation {
    allocation: ExportAllocation,
    ledger: String,
}

fn allocate(
    archive: &[u8],
    label: &str,
    ledger: Option<&str>,
    minimum: Option<[u32; 3]>,
) -> Result<Reservation, miette::Report> {
    let mut assigned = salp_export::Channel {
        label,
        history: salp_export::History::State(ledger),
        minimum,
    }
    .assign(&[&files(archive)])?;
    Ok(Reservation {
        allocation: assigned.allocations.remove(0),
        ledger: assigned.history.expect("the packs changed"),
    })
}

/// The archive's entries, versioned and zipped as an export delivers them.
fn publish(
    archive: &[u8],
    allocation: &salp_protocol::ExportAllocation,
    receipt: bool,
) -> Result<Vec<u8>, miette::Report> {
    salp_export::write_zip(
        &salp_export::finalize_files(
            files(archive),
            allocation,
            receipt.then(salp_export::WorldReceipt::default),
        )?,
        salp_export::ZipOptions::default(),
    )
}

fn archive(version: [u32; 3]) -> Vec<u8> {
    let manifest = serde_json::to_vec(&serde_json::json!({
        "format_version": 2,
        "header": {
            "uuid": "11111111-1111-4111-8111-111111111111",
            "version": version
        },
        "modules": [{
            "type": "data",
            "uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "version": version
        }]
    }))
    .unwrap();
    salp_export::write_zip(
        &BTreeMap::from([
            ("BP/manifest.json".into(), manifest),
            ("BP/pixels.bin".into(), vec![0, 255, 1]),
        ]),
        zip::write::SimpleFileOptions::default(),
    )
    .unwrap()
}

#[test]
fn jsonc_world_manifests_survive_allocation_receipts_and_reexport() {
    fn comment_manifests(files: &mut BTreeMap<String, Vec<u8>>) {
        for (path, bytes) in files {
            if path == "manifest.json"
                || path.ends_with("/manifest.json")
                || path == "world_behavior_packs.json"
            {
                *bytes = [b"// preserved world comment\n".as_slice(), bytes].concat();
            }
        }
    }
    fn unpack(bytes: &[u8]) -> BTreeMap<String, Vec<u8>> {
        extract_zip_entries(bytes)
            .unwrap()
            .into_iter()
            .map(|(p, b)| (p.to_string(), b))
            .collect()
    }
    let mut built = unpack(&archive([1, 0, 0]));
    comment_manifests(&mut built);
    let original = built.clone();
    let metadata = crate::MctemplateMetadata {
        project_name: "Demo".into(),
        description: None,
        authors: vec![],
        target_version: None,
        world_name: "Test".into(),
        version: None,
    };
    let raw = crate::mctemplate::create_mctemplate(
        BTreeMap::from([("level.dat".into(), b"level".to_vec())]),
        &built,
        &metadata,
    )
    .unwrap()
    .bytes;
    let mut world = unpack(&raw);
    comment_manifests(&mut world);
    let raw = salp_export::write_zip(&world, zip::write::SimpleFileOptions::default()).unwrap();
    let first = allocate(&raw, "local", None, None).unwrap();
    let mut exported = unpack(&publish(&raw, &first.allocation, true).unwrap());
    let receipt: serde_json::Value = serde_json::from_slice(&exported["salp-export.json"]).unwrap();
    assert_eq!(
        receipt["authoredManifests"]["behavior_packs/BP/manifest.json"]["header"]["version"],
        serde_json::json!([1, 0, 0])
    );
    let previous: serde_json::Value =
        serde_json::from_slice(&exported["behavior_packs/BP/manifest.json"]).unwrap();
    // Imported world manifests/references may gain comments before reexport.
    comment_manifests(&mut exported);
    let next = crate::mctemplate::create_mctemplate(exported, &built, &metadata)
        .unwrap()
        .bytes;
    let second = allocate(&next, "local", Some(&first.ledger), None).unwrap();
    let result = unpack(&publish(&next, &second.allocation, true).unwrap());
    let current: serde_json::Value =
        serde_json::from_slice(&result["behavior_packs/BP/manifest.json"]).unwrap();
    assert_eq!(current["header"]["uuid"], previous["header"]["uuid"]);
    assert_eq!(current["header"]["version"], serde_json::json!([1, 0, 2]));
    assert_eq!(
        result
            .keys()
            .filter(|p| p.starts_with("behavior_packs/") && p.ends_with("/manifest.json"))
            .count(),
        1
    );
    assert_eq!(built, original);
}

#[tokio::test]
async fn scaffolded_skin_packs_export_with_stable_versioned_format_one_identities() {
    let fs = salp_fs::MemFs::new();
    let mut options = crate::ScaffoldOptions::new("skin-export");
    options.pack_types = [
        crate::ScaffoldPackType::BehaviorPack,
        crate::ScaffoldPackType::ResourcePack,
        crate::ScaffoldPackType::SkinPack,
    ]
    .into();
    crate::scaffold_project(&fs, &options).await.unwrap();
    let source = crate::create_mcaddon(&fs, camino::Utf8Path::new(""))
        .await
        .unwrap();
    let first = allocate(&source, "local", None, None).unwrap();
    // The floor raises the version of unchanged packs.
    let second = allocate(&source, "local", Some(&first.ledger), Some([0, 0, 3])).unwrap();
    let mut previous: Option<serde_json::Value> = None;
    for reservation in [&first, &second] {
        let files: BTreeMap<_, _> =
            extract_zip_entries(&publish(&source, &reservation.allocation, false).unwrap())
                .unwrap()
                .into_iter()
                .collect();
        let manifest: serde_json::Value =
            serde_json::from_slice(&files[camino::Utf8Path::new("SP/manifest.json")]).unwrap();
        assert_eq!(manifest["format_version"], 1);
        assert_eq!(manifest["modules"][0]["type"], "skin_pack");
        assert_eq!(
            manifest["header"]["version"],
            serde_json::json!(reservation.allocation.identity.version)
        );
        assert_eq!(
            manifest["modules"][0]["version"],
            manifest["header"]["version"]
        );
        if let Some(previous) = &previous {
            assert_eq!(manifest["header"]["uuid"], previous["header"]["uuid"]);
            assert_eq!(
                manifest["modules"][0]["uuid"],
                previous["modules"][0]["uuid"]
            );
        }
        previous = Some(manifest);
    }
    assert_eq!(first.allocation.identity.version, [0, 0, 2]);
    assert_eq!(second.allocation.identity.version, [0, 0, 3]);
    assert_eq!(
        crate::create_mcaddon(&fs, camino::Utf8Path::new(""))
            .await
            .unwrap(),
        source
    );
}

#[test]
fn reexporting_an_imported_template_preserves_identities_and_replaces_its_owned_packs() {
    let source = archive([1, 0, 0]);
    let mut built: BTreeMap<String, Vec<u8>> = extract_zip_entries(&source)
        .unwrap()
        .into_iter()
        .map(|(p, b)| (p.to_string(), b))
        .collect();
    let mut other: serde_json::Value = serde_json::from_slice(&built["BP/manifest.json"]).unwrap();
    other["header"]["uuid"] = serde_json::json!("44444444-4444-4444-8444-444444444444");
    other["modules"][0]["uuid"] = serde_json::json!("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    let world = BTreeMap::from([
        ("level.dat".into(), b"level".to_vec()),
        (
            "behavior_packs/Other/manifest.json".into(),
            serde_json::to_vec(&other).unwrap(),
        ),
        ("behavior_packs/Other/keep.bin".into(), vec![4, 5]),
    ]);
    let metadata = crate::MctemplateMetadata {
        project_name: "Demo".into(),
        description: None,
        authors: vec![],
        target_version: None,
        world_name: "Test".into(),
        version: None,
    };
    let raw = crate::mctemplate::create_mctemplate(world, &built, &metadata)
        .unwrap()
        .bytes;
    let first = allocate(&raw, "local", None, None).unwrap();
    let bytes = publish(&raw, &first.allocation, true).unwrap();
    let world: BTreeMap<String, Vec<u8>> = extract_zip_entries(&bytes)
        .unwrap()
        .into_iter()
        .map(|(p, b)| (p.to_string(), b))
        .collect();
    let before = world.clone();
    built.insert("BP/pixels.bin".into(), vec![8, 9]);
    let next = crate::mctemplate::create_mctemplate(world, &built, &metadata)
        .unwrap()
        .bytes;
    let second = allocate(&next, "local", Some(&first.ledger), None).unwrap();
    let result: BTreeMap<String, Vec<u8>> =
        extract_zip_entries(&publish(&next, &second.allocation, true).unwrap())
            .unwrap()
            .into_iter()
            .map(|(p, b)| (p.to_string(), b))
            .collect();
    for path in [
        "manifest.json",
        "behavior_packs/BP/manifest.json",
        "behavior_packs/Other/manifest.json",
    ] {
        let a: serde_json::Value = serde_json::from_slice(&before[path]).unwrap();
        let b: serde_json::Value = serde_json::from_slice(&result[path]).unwrap();
        assert_eq!(a["header"]["uuid"], b["header"]["uuid"]);
        assert_eq!(a["modules"][0]["uuid"], b["modules"][0]["uuid"]);
    }
    assert_eq!(result["behavior_packs/BP/pixels.bin"], vec![8, 9]);
    assert_eq!(result["behavior_packs/Other/keep.bin"], vec![4, 5]);
    assert_eq!(
        result
            .keys()
            .filter(|path| path.starts_with("behavior_packs/") && path.ends_with("/manifest.json"))
            .count(),
        2
    );
    assert!(second.allocation.identity.version > first.allocation.identity.version);
}
