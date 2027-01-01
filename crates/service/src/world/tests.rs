use super::*;
use salp_protocol::WorldBlockEditInput;

mod world_edit_wire_tests {
    use super::*;

    #[test]
    fn explicit_erase_wire_operation_maps_to_air() {
        let input: WorldBlockEditInput = serde_json::from_value(serde_json::json!({
            "x": 4,
            "y": 8,
            "z": -2,
            "erase": true
        }))
        .expect("valid erase input");
        let edit = salp_world::WorldBlockEdit::try_from(&input).expect("valid edit");
        assert_eq!(edit.palette_index, salp_world::WorldBlockEdit::ANY);
        assert_eq!(
            edit.block
                .as_ref()
                .and_then(|block| block.compound.get("name")),
            Some(&salp_bedrock_formats::NbtTag::String(
                "minecraft:air".into()
            ))
        );
    }

    #[test]
    fn camel_case_palette_index_deserializes_from_service() {
        let input: WorldBlockEditInput = serde_json::from_value(serde_json::json!({
            "x": 4,
            "y": 8,
            "z": -2,
            "paletteIndex": 7
        }))
        .expect("valid palette edit input");
        assert_eq!(input.palette_index, Some(7));
    }

    #[test]
    fn plain_json_block_states_deserialize_from_service() {
        let input: WorldBlockEditInput = serde_json::from_value(serde_json::json!({
            "x": 4,
            "y": 8,
            "z": -2,
            "block": {
                "name": "minecraft:stone",
                "states": { "waterlogged_bit": false, "facing_direction": 2 },
                "version": 18168865
            }
        }))
        .expect("valid full-block edit input");
        let block = salp_bedrock_formats::McStructureBlock::try_from(
            input.block.as_ref().expect("block payload"),
        )
        .expect("valid states");
        assert_eq!(
            block.states.get("waterlogged_bit"),
            Some(&salp_bedrock_formats::NbtTag::Byte(0))
        );
        assert_eq!(
            block.states.get("facing_direction"),
            Some(&salp_bedrock_formats::NbtTag::Int(2))
        );
    }
}

mod closed_session_tests {
    use super::*;

    #[tokio::test]
    async fn compressed_structures_round_trip_through_service_helpers() {
        let created = structures::create_mcstructure(salp_protocol::StructureCreateRequest {
            size: [1, 1, 1],
            initial_block: None,
        })
        .unwrap();
        assert_eq!(
            salp_bedrock_formats::read_nbt(&created).unwrap()["compression"],
            salp_bedrock_formats::NbtTag::Int(1)
        );
        let fixture =
            include_bytes!("../../../bedrock_formats/tests/fixtures/zlib_structure.mcstructure")
                .to_vec();
        let parsed = structures::parse_mcstructure(&fixture).unwrap();
        assert_eq!(parsed.size.x, 2);
        let state = WorldStores::default();
        let opened = structures::open_mcstructure_session(&state, &fixture).unwrap();
        let session_id = opened.session_id.clone();
        structures::apply_mcstructure_session_edits(
            &state,
            salp_protocol::StructureSessionEditsRequest {
                session_id: session_id.clone(),
                edits: vec![salp_protocol::StructureEditInput {
                    voxel_data: None,
                    x: 1,
                    y: 0,
                    z: 0,
                    palette_index: 0,
                    layer: Default::default(),
                    block: None,
                    jigsaw: None,
                }],
            },
        )
        .unwrap();
        let bytes = structures::save_mcstructure_session(
            &state,
            salp_protocol::SessionIdRequest {
                session_id: session_id.clone(),
            },
        )
        .unwrap();
        assert!(!bytes.is_empty());
        structures::close_mcstructure_session(
            &state,
            salp_protocol::SessionIdRequest { session_id },
        )
        .await
        .unwrap();
        assert!(!opened.scene.is_empty());
    }
}

mod jigsaw_structure_tests {
    use super::*;

    /// Structure pieces are built through this path: create an empty volume,
    /// then apply block edits that carry jigsaw data.
    #[test]
    fn pieces_round_trip_blocks_and_jigsaw_connectors() {
        let empty = structures::create_mcstructure(
            serde_json::from_value(serde_json::json!({ "size": [3, 2, 1] })).unwrap(),
        )
        .unwrap();
        let edits: Vec<salp_protocol::StructureEditInput> =
            serde_json::from_value(serde_json::json!([
                {
                    "x": 0, "y": 0, "z": 0, "paletteIndex": -1,
                    "block": { "name": "minecraft:jigsaw", "states": { "facing_direction": 4, "rotation": 0 }, "version": 18168865 },
                    "jigsaw": {
                        "name": "demo:door", "target": "demo:door", "targetPool": "demo:halls",
                        "finalState": "minecraft:stone_bricks", "joint": "rollable",
                        "selectionPriority": 0, "placementPriority": 2
                    }
                },
                {
                    "x": 1, "y": 0, "z": 0, "paletteIndex": -1,
                    "block": { "name": "minecraft:lantern", "states": { "hanging": true }, "version": 18168865 }
                }
            ]))
            .unwrap();
        let bytes = structures::apply_mcstructure_edits(&empty, &edits).unwrap();

        let document = McStructureDocument::from_bytes(&bytes).unwrap();
        let jigsaws = document.jigsaws();
        assert_eq!(jigsaws.len(), 1);
        let door = &jigsaws[0];
        assert_eq!([door.x, door.y, door.z], [0, 0, 0]);
        assert_eq!(door.facing, salp_bedrock_formats::FaceDirection::West);
        assert_eq!(door.name, "demo:door");
        assert_eq!(door.target_pool, "demo:halls");
        assert_eq!(door.turns_into.name, "minecraft:stone_bricks");
        assert_eq!(door.placement_priority, 2);

        let lantern = document.block(1, 0, 0).unwrap().unwrap();
        assert_eq!(lantern.name, "minecraft:lantern");
        assert_eq!(
            lantern.states.get("hanging"),
            Some(&salp_bedrock_formats::NbtTag::Byte(1))
        );
        assert_eq!(
            document.block(2, 1, 0).unwrap().unwrap().name,
            "minecraft:air"
        );
    }

    #[test]
    fn connector_patches_preserve_previous_edits_and_omitted_nbt_fields() {
        let empty = structures::create_mcstructure(
            serde_json::from_value(serde_json::json!({ "size": [1, 1, 1] })).unwrap(),
        )
        .unwrap();
        let edits = serde_json::from_value::<Vec<salp_protocol::StructureEditInput>>(serde_json::json!([{
            "x": 0, "y": 0, "z": 0, "paletteIndex": -1,
            "block": { "name": "minecraft:jigsaw", "states": { "facing_direction": 5 }, "version": 18168865 },
            "jigsaw": { "name": "demo:door", "target": "demo:old", "targetPool": "demo:old_pool", "placementPriority": 4, "selectionPriority": 9, "joint": "aligned", "finalState": "minecraft:stone" }
        }])).unwrap();
        let initial = structures::apply_mcstructure_edits(&empty, &edits).unwrap();
        let mut bytes = initial;
        for patch in [
            serde_json::json!({ "targetPool": "demo:new_pool" }),
            serde_json::json!({ "target": "demo:new_target", "placementPriority": 0 }),
            serde_json::json!({ "name": "" }),
        ] {
            let edits = serde_json::from_value::<Vec<salp_protocol::StructureEditInput>>(
                serde_json::json!([{
                    "x": 0, "y": 0, "z": 0, "paletteIndex": -1, "jigsaw": patch
                }]),
            )
            .unwrap();
            bytes = structures::apply_mcstructure_edits(&bytes, &edits).unwrap();
        }
        let document = McStructureDocument::from_bytes(&bytes).unwrap();
        let connector = &document.jigsaws()[0];
        assert_eq!(connector.target_pool, "demo:new_pool");
        assert_eq!(connector.target, "demo:new_target");
        assert_eq!(connector.name, "");
        assert_eq!(connector.placement_priority, 0);
        assert_eq!(connector.selection_priority, 9);
        assert_eq!(connector.joint, "aligned");
        assert_eq!(connector.turns_into.name, "minecraft:stone");
        assert_eq!(connector.facing, salp_bedrock_formats::FaceDirection::East);
    }

    #[test]
    fn a_retained_session_edits_connectors_as_one_undo_step() {
        let empty = structures::create_mcstructure(
            serde_json::from_value(serde_json::json!({ "size": [2, 1, 1] })).unwrap(),
        )
        .unwrap();
        let door = serde_json::from_value::<Vec<salp_protocol::StructureEditInput>>(serde_json::json!([{
            "x": 1, "y": 0, "z": 0, "paletteIndex": -1,
            "block": { "name": "minecraft:jigsaw", "states": { "facing_direction": 5 }, "version": 18168865 },
            "jigsaw": { "name": "demo:door", "targetPool": "demo:old_pool" }
        }]))
        .unwrap();
        let bytes = structures::apply_mcstructure_edits(&empty, &door).unwrap();
        // Turning the block adds a palette entry, which undo has to take back.
        let turn = serde_json::json!([{
            "x": 1, "y": 0, "z": 0, "paletteIndex": -1,
            "jigsaw": { "targetPool": "demo:new_pool", "facing": "west" }
        }]);
        let state = WorldStores::default();
        let session_id = structures::open_mcstructure_session(&state, &bytes)
            .unwrap()
            .session_id;
        let request = || salp_protocol::SessionIdRequest {
            session_id: session_id.clone(),
        };
        let written = || structures::save_mcstructure_session(&state, request()).unwrap();
        let before = written();
        structures::apply_mcstructure_session_edits(
            &state,
            salp_protocol::StructureSessionEditsRequest {
                session_id: session_id.clone(),
                edits: serde_json::from_value(turn.clone()).unwrap(),
            },
        )
        .unwrap();

        let after = written();
        let edits: Vec<salp_protocol::StructureEditInput> = serde_json::from_value(turn).unwrap();
        assert_eq!(
            after,
            structures::apply_mcstructure_edits(&bytes, &edits).unwrap()
        );
        let connector = McStructureDocument::from_bytes(&after).unwrap().jigsaws()[0].clone();
        assert_eq!(connector.name, "demo:door");
        assert_eq!(connector.target_pool, "demo:new_pool");
        assert_eq!(connector.facing, salp_bedrock_formats::FaceDirection::West);

        assert!(structures::undo_mcstructure_session(&state, request())
            .unwrap()
            .is_some());
        assert_eq!(written(), before);
        assert!(structures::redo_mcstructure_session(&state, request())
            .unwrap()
            .is_some());
        assert_eq!(written(), after);
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod native_open_lifetime_tests {
    use super::*;
    use crate::host::{HostFs, ProjectAdmit};
    use futures_util::FutureExt;
    use tokio::sync::Notify;

    struct PausedOpenHost {
        inner: crate::test_support::MemHost,
        entered: Arc<Notify>,
        finished: Arc<Notify>,
        release: Arc<Mutex<std::sync::mpsc::Receiver<()>>>,
    }
    impl ProjectAdmit for PausedOpenHost {
        fn admit_project(&self, root: &str) -> Result<crate::host::AdmittedProject, HostError> {
            self.inner.admit_project(root)
        }
    }

    impl HostFs for PausedOpenHost {}

    impl Host for PausedOpenHost {
        fn now_millis(&self) -> u64 {
            0
        }

        fn spawn_blocking<F, R>(
            &self,
            f: F,
        ) -> crate::host::BoxFuture<'static, Result<R, HostError>>
        where
            F: FnOnce() -> Result<R, HostError> + Send + 'static,
            R: Send + 'static,
        {
            let entered = Arc::clone(&self.entered);
            let finished = Arc::clone(&self.finished);
            let release = Arc::clone(&self.release);
            let task = tokio::task::spawn_blocking(move || {
                entered.notify_one();
                release
                    .lock()
                    .unwrap()
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .unwrap();
                let result = f();
                finished.notify_one();
                result
            });
            Box::pin(async move { task.await.map_err(crate::error::internal)? })
        }

        fn config(&self) -> &crate::HostConfig {
            self.inner.config()
        }
        fn emit(&self, _: salp_protocol::Event) {}
    }

    #[tokio::test]
    async fn a_damaged_world_opens_read_only() {
        let project = tempfile::tempdir().unwrap();
        let world_dir = project.path().join("worlds/demo/db");
        std::fs::create_dir_all(&world_dir).unwrap();
        let edit = |x| {
            salp_world::WorldBlockEdit::new(x, 0, 0).with_block(
                "minecraft:stone",
                1,
                Default::default(),
            )
        };
        let mut db = salp_world::WorldDb::open(&world_dir).unwrap();
        db.apply_edits(0, &[edit(0)]).unwrap();
        db.apply_edits(0, &[edit(100)]).unwrap();
        drop(db);
        // Each edit is a log of its own.
        let log = std::fs::read_dir(&world_dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "log"))
            .max()
            .unwrap();
        let mut bytes = std::fs::read(&log).unwrap();
        // A broken record is only damage, and not a write that was cut off, if
        // there is one behind it.
        bytes.extend_from_within(..);
        bytes[20] ^= 1;
        std::fs::write(&log, bytes).unwrap();

        let host = crate::test_support::MemHost::new(&[]);
        let state = Arc::new(WorldStores::default());
        let request = salp_protocol::WorldProjectPathRequest {
            project_path: project.path().to_str().unwrap().into(),
            world_path: "worlds/demo".into(),
        };
        let opened = preview::open_world_session(&state, &host, request)
            .await
            .unwrap();
        assert!(opened.damage.unwrap().contains("log cannot be read"));
        let session = world_preview_session(&state, &opened.session_id).unwrap();
        let columns = session.lock().unwrap().db.list_sub_chunk_columns(None);
        assert_eq!(columns, [((0, 0), 1)]);
        let edits = salp_protocol::WorldSessionEditsRequest {
            session_id: opened.session_id,
            dimension: Some(0),
            edits: vec![
                serde_json::from_value(serde_json::json!({"x": 0, "y": 0, "z": 0})).unwrap(),
            ],
        };
        let error = preview::apply_world_edits(&state, edits).await.unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::PermissionDenied);
        assert!(error.message.contains("read only"), "{}", error.message);
    }

    #[tokio::test]
    async fn cancelled_open_releases_capacity_while_blocking_initialization_finishes() {
        let project = tempfile::tempdir().unwrap();
        let world_dir = project.path().join("worlds/demo/db");
        std::fs::create_dir_all(&world_dir).unwrap();
        drop(salp_world::WorldDb::open(&world_dir).unwrap());
        let (release, held) = std::sync::mpsc::channel();
        let host = PausedOpenHost {
            inner: crate::test_support::MemHost::new(&[]),
            entered: Arc::default(),
            finished: Arc::default(),
            release: Arc::new(Mutex::new(held)),
        };
        let state = Arc::new(WorldStores::default());
        let request = WorldRequest::OpenSession(salp_protocol::WorldProjectPathRequest {
            project_path: project.path().to_str().unwrap().into(),
            world_path: "worlds/demo".into(),
        });
        let mut opening = Box::pin(super::handle(&host, &state, request));
        assert!(opening.as_mut().now_or_never().is_none());
        host.entered.notified().await;
        drop(opening);
        // Reusing this exact key proves the canceled reservation was removed
        // before the still-running initializer returns its database snapshot.
        let replacement = state
            .world_previews
            .sessions
            .reserve("world-1".into())
            .unwrap();
        drop(replacement);
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), host.finished.notified())
            .await
            .unwrap();
        assert!(state
            .world_previews
            .sessions
            .lease("world-1")
            .unwrap()
            .is_none());
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod partitioned_world_preview_tests {
    use super::*;

    async fn overlapping_columns() -> (tempfile::TempDir, Arc<WorldStores>, String) {
        let project = tempfile::tempdir().unwrap();
        let path = project.path().join("worlds/demo/db");
        std::fs::create_dir_all(&path).unwrap();
        let mut db = salp_world::WorldDb::open(&path).unwrap();
        let stone = |x, y| {
            salp_world::WorldBlockEdit::new(x, y, 0).with_block(
                "minecraft:stone",
                1,
                Default::default(),
            )
        };
        db.apply_edits(0, &[stone(0, 0), stone(16, 0), stone(128, 0)])
            .unwrap();
        db.apply_edits(1, &[stone(0, 0), stone(0, 16), stone(0, 32)])
            .unwrap();
        drop(db);
        let state = Arc::new(WorldStores::default());
        let opened = preview::open_world_session(
            &state,
            &crate::test_support::MemHost::new(&[]),
            salp_protocol::WorldProjectPathRequest {
                project_path: project.path().to_str().unwrap().into(),
                world_path: "worlds/demo".into(),
            },
        )
        .await
        .unwrap();
        (project, state, opened.session_id)
    }

    #[tokio::test]
    async fn all_dimensions_list_matching_columns_separately() {
        let (_project, state, session_id) = overlapping_columns().await;
        let counts = async |dimension| {
            let listed = preview::list_world_chunks(
                &state,
                salp_protocol::SessionDimensionRequest {
                    session_id: session_id.clone(),
                    dimension,
                },
            )
            .await
            .unwrap();
            let mut counts = listed
                .iter()
                .filter(|c| (c.x, c.z) == (0, 0))
                .map(|c| c.sub_chunks)
                .collect::<Vec<_>>();
            counts.sort_unstable();
            counts
        };
        assert_eq!(counts(Some(0)).await, [1]);
        assert_eq!(counts(Some(1)).await, [3]);
        assert_eq!(counts(None).await, [1, 3]);
    }

    #[tokio::test]
    async fn repeated_columns_keep_the_unsaved_edit_in_the_preview_cache() {
        let (_project, state, session_id) = overlapping_columns().await;
        let request = |chunks| salp_protocol::SessionRequest {
            session_id: session_id.clone(),
            request: WorldChunkRequest {
                chunks,
                dimension: Some(0),
                generation: 0,
            },
        };
        let single = || preview::load_world_chunks(&state, request(vec![[0, 0]]));
        let before = single().await.unwrap();
        preview::apply_world_edits(
            &state,
            salp_protocol::WorldSessionEditsRequest {
                session_id: session_id.clone(),
                dimension: Some(0),
                edits: vec![serde_json::from_value(
                    serde_json::json!({"x":0,"y":0,"z":0,"erase":true}),
                )
                .unwrap()],
            },
        )
        .await
        .unwrap();
        let repeated = preview::load_world_chunks(&state, request(vec![[0, 0], [0, 0]]))
            .await
            .unwrap();
        assert_eq!(u32::from_le_bytes(repeated[4..8].try_into().unwrap()), 2);
        let after = single().await.unwrap();
        assert_ne!(&before[8..], &after[8..], "the staged erase must survive");
        assert_eq!(&repeated[8..], [&after[8..], &after[8..]].concat());
    }

    #[tokio::test]
    async fn partitioned_streaming_reuses_unaffected_sections_and_returns_empty_deletions() {
        let source = tempfile::tempdir().unwrap();
        let mut db = salp_world::WorldDb::open(source.path()).unwrap();
        db.apply_edits(
            0,
            &[[8, 8, 8], [8, 40, 8], [72, 8, 8]].map(|[x, y, z]| {
                salp_world::WorldBlockEdit::new(x, y, z).with_block(
                    "minecraft:stone",
                    1,
                    Default::default(),
                )
            }),
        )
        .unwrap();
        drop(db);
        let db = salp_world::WorldDbSnapshot::open(
            source.path(),
            &salp_world::WorldSnapshotCache::default(),
        )
        .unwrap();
        let spatial = build_world_spatial_index(&db);
        let state = Arc::new(WorldStores::default());
        let session_id = "partitioned-test".to_string();
        state
            .world_previews
            .sessions
            .reserve(session_id.clone())
            .unwrap()
            .publish(WorldPreviewEntry {
                session: Arc::new(BlockingSession::new(WorldPreviewSession {
                    db,
                    source_db_path: source.path().to_owned(),
                    staged_records: BTreeMap::new(),
                    save_state: Default::default(),
                    spatial,
                    content_revision: 0,
                    region_meshes: salp_world::RegionMeshCache::new(WORLD_REGION_MESH_CACHE_BUDGET),
                })),
                generation: Arc::new(AtomicU64::new(0)),
            })
            .unwrap();
        // The browser artifact exercises this same fixture and wire contract.
        let descriptor = preview::describe_world_dimension(
            &state,
            salp_protocol::SessionDimensionRequest {
                session_id: session_id.clone(),
                dimension: Some(0),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(descriptor).unwrap(),
            serde_json::json!({
                "columnCount": 2, "minX": 0, "maxX": 4, "minZ": 0, "maxZ": 0,
                "anchorX": 0, "anchorZ": 0,
            })
        );
        let occupancy = preview::list_world_region_occupancy(
            &state,
            salp_protocol::SessionRequest {
                session_id: session_id.clone(),
                request: WorldRegionOccupancyRequest {
                    center_x: 0,
                    center_z: 0,
                    radius: 1,
                    dimension: Some(0),
                },
            },
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(occupancy).unwrap(),
            serde_json::json!([
                {"regionX": 0, "regionZ": 0, "columnMask": 1},
                {"regionX": 1, "regionZ": 0, "columnMask": 1},
            ])
        );
        let request = |regions, sections| salp_protocol::SessionRequest {
            session_id: session_id.clone(),
            request: WorldRegionRequest {
                regions,
                sections,
                partitioned: true,
                lod: 0,
                dimension: Some(0),
                generation: 0,
            },
        };
        let bytes = preview::load_world_regions(&state, request(vec![[0, 0], [1, 0]], Vec::new()))
            .await
            .unwrap();
        assert_eq!(&bytes[..4], b"SWRA");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 3);
        let read_mesh = |x, z, y| {
            let admitted = world_preview_session(&state, &session_id).unwrap();
            let mut session = admitted.lock().unwrap();
            session
                .region_meshes
                .get(
                    Dimension::Overworld,
                    x,
                    z,
                    salp_world::WorldRegionPart::Section(y),
                )
                .unwrap()
        };
        let (build_revision, stale_column) = {
            let admitted = world_preview_session(&state, &session_id).unwrap();
            let mut session = admitted.lock().unwrap();
            (
                session.content_revision,
                session
                    .db
                    .cached_decoded_column(Dimension::Overworld, 0, 0)
                    .unwrap(),
            )
        };
        let edited = read_mesh(0, 0, 0);
        let above = read_mesh(0, 0, 1);
        let neighboring = read_mesh(1, 0, 0);
        preview::apply_world_edits(
            &state,
            salp_protocol::WorldSessionEditsRequest {
                session_id: session_id.clone(),
                dimension: Some(0),
                edits: vec![serde_json::from_value(
                    serde_json::json!({"x":8,"y":8,"z":8,"erase":true}),
                )
                .unwrap()],
            },
        )
        .await
        .unwrap();
        {
            // Simulate a decoder/mesher that captured its inputs before the edit
            // and reaches publication only after the edited caches were removed.
            let admitted = world_preview_session(&state, &session_id).unwrap();
            let mut session = admitted.lock().unwrap();
            let result = session.with_content_revision(build_revision, |session| {
                session.db.cache_decoded_column(
                    Dimension::Overworld,
                    0,
                    0,
                    Arc::clone(&stale_column),
                );
                session.region_meshes.insert(
                    Dimension::Overworld,
                    0,
                    0,
                    salp_world::WorldRegionPart::Section(0),
                    Arc::clone(&edited),
                );
            });
            assert_eq!(
                result.unwrap_err().code,
                salp_protocol::ErrorCode::Cancelled
            );
            assert!(session
                .region_meshes
                .get(
                    Dimension::Overworld,
                    0,
                    0,
                    salp_world::WorldRegionPart::Section(0)
                )
                .is_none());
            assert!(session
                .db
                .cached_decoded_column(Dimension::Overworld, 0, 0)
                .is_none());
        }
        assert!(Arc::ptr_eq(&above, &read_mesh(0, 0, 1)));
        assert!(Arc::ptr_eq(&neighboring, &read_mesh(1, 0, 0)));
        let bytes = preview::load_world_regions(&state, request(Vec::new(), vec![[0, 0, 0]]))
            .await
            .unwrap();
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 1);
        let empty = read_mesh(0, 0, 0);
        assert!(!Arc::ptr_eq(&edited, &empty));
        // A hit returns the identical bytes, including the empty replacement.
        let hit = preview::load_world_regions(&state, request(Vec::new(), vec![[0, 0, 0]]))
            .await
            .unwrap();
        assert_eq!(&bytes[..], &hit[..]);
        let admitted = world_preview_session(&state, &session_id).unwrap();
        let column = admitted
            .lock()
            .unwrap()
            .db
            .cached_decoded_column(Dimension::Overworld, 0, 0)
            .unwrap();
        let decoded = salp_world::WorldRegionSource::new(0, 0, &[column.as_ref()])
            .unwrap()
            .mesh_part(salp_world::WorldRegionPart::Section(0))
            .unwrap();
        assert!(decoded.rects.is_empty());
        assert!(decoded.crosses.is_empty());
        assert!(decoded.groups.is_empty());
        assert!(decoded.model_instances.is_empty());
        assert!(decoded
            .pick_columns
            .iter()
            .all(|column| column.picks.is_empty()));
        assert_eq!(
            *empty,
            salp_world::EncodedRegionMesh::new(&decoded).unwrap()
        );
        assert!(Arc::ptr_eq(&above, &read_mesh(0, 0, 1)));
        let session = world_preview_session(&state, &session_id).unwrap();
        let session = session.lock().unwrap();
        assert_eq!(
            session.region_meshes.bytes(),
            empty.estimated_bytes() + above.estimated_bytes() + neighboring.estimated_bytes()
        );
    }
}
