//! Builds of bridge. projects: Dash compiles the packs before the session
//! reads them. Projects without Dash plugins have no [`DashBuild`].

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_dash::{DashStage, Synced};
use salp_fs::{PathKey, ProjectFs};
use salp_project::{
    BuildChange, BuildError, BuildOptions, DiskChange, FileChange, ProjectBuildHost,
};
use salp_project_config::ProjectConfig;
use salp_protocol::HostError;
use salp_source::{EffectiveOutput, OutputList};
use salp_workspace::SourceContent;

use crate::error;

pub(crate) type Overlays = BTreeMap<PathKey, SourceContent>;

pub(crate) struct DashBuild {
    stage: DashStage,
    /// Unsaved edits in the packs, which Dash reads and the session must not:
    /// it only knows the compiled files.
    overlays: Overlays,
    /// Whether a folder changed, without saying which files in it.
    folder_changed: bool,
    /// Whether the session has to read all packs again in the next build.
    reread: bool,
    /// Whether warnings fail the build.
    strict: bool,
}

impl DashBuild {
    /// The stage `config` asks for, which reads the project from `fs`.
    pub(crate) fn new(
        fs: &Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        config_source: &Arc<str>,
        options: &BuildOptions,
    ) -> Option<Self> {
        config.runs_dash().then(|| Self {
            stage: DashStage::new(
                Arc::clone(fs),
                config,
                Arc::clone(config_source),
                options.mode,
            ),
            overlays: Overlays::new(),
            folder_changed: false,
            reread: false,
            strict: options.strict,
        })
    }

    /// The filesystem the session builds from.
    pub(crate) fn fs(&self) -> Arc<dyn ProjectFs> {
        self.stage.fs()
    }

    /// Take the unsaved edits Dash reads out of `overlays`.
    pub(super) fn take_overlays(&mut self, overlays: Overlays) -> Overlays {
        let (packs, rest) = overlays
            .into_iter()
            .partition(|(path, _)| self.stage.is_pack_source_path(path));
        self.overlays = packs;
        self.stage.mark_changed();
        rest
    }

    pub(super) fn overlays(&self) -> &Overlays {
        &self.overlays
    }

    /// Reread everything in the next build.
    pub(super) fn reread(&mut self) {
        self.reread = true;
        self.stage.mark_changed();
    }

    /// Whether the session knows the compiled packs of every change so far.
    pub(super) fn is_current(&self) -> bool {
        self.stage.is_current() && self.stage.changed().is_empty()
    }

    pub(super) fn set_options(&mut self, options: &BuildOptions) {
        self.stage.set_mode(options.mode);
        self.strict = options.strict;
    }

    pub(super) fn stages(&self, path: &Utf8Path) -> bool {
        self.stage.is_pack_source_path(path)
    }

    /// Apply the changes to the pack sources, which the Dash compiler reads,
    /// and remove them from `files`. The session gets the compiled files
    /// instead. Folders from `changes` are added to `files`, because a plugin
    /// can read folders without any file of the session. Returns the removed
    /// paths.
    pub(super) fn apply(
        &mut self,
        changes: &[BuildChange],
        files: &mut BTreeMap<PathKey, FileChange>,
    ) -> Vec<Utf8PathBuf> {
        for change in changes {
            if let BuildChange::Directory(path) = change {
                let folder = files.entry(path.into());
                folder.or_insert(DiskChange::Directory.into());
            }
        }
        let mut edited = Vec::new();
        for (path, file) in files.iter_mut() {
            if !self.stages(path) {
                // A plugin can read files outside the packs.
                self.stage.mark_changed();
                continue;
            }
            self.stage.saved(path);
            let save = matches!(file.disk, Some(DiskChange::Save | DiskChange::Observed(..)));
            if file.overlay.is_some() || !save {
                self.stage.mark_changed();
            }
            if matches!(file.disk, Some(DiskChange::Directory)) {
                self.folder_changed = true;
            } else if let Some(source) = file.overlay.take() {
                self.overlays.insert(path.clone(), source);
            } else {
                self.overlays.remove(path);
            }
            edited.push(path.to_path_buf());
        }
        for path in &edited {
            files.remove(salp_fs::PathStr::new(path.as_str()));
        }
        edited
    }

    /// Compile the packs if anything changed and tell `session` about it.
    /// `overlays` are all unsaved edits.
    pub(super) async fn run(
        &mut self,
        session: &mut ProjectBuildHost,
        overlays: Overlays,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<(), HostError> {
        let synced = self.compile(overlays, cancelled).await?;
        // A session reads everything in its first build.
        if synced != Synced::First {
            let told = if self.reread {
                session.refresh_saved_sources().await.map(drop)
            } else {
                session.apply_changes(&self.changes()).await.map(drop)
            };
            if let Err(error) = told {
                // The next build has to tell it again.
                self.stage.mark_changed();
                return Err(error::build(error));
            }
        }
        self.stage.told();
        self.folder_changed = false;
        self.reread = false;
        self.check_warnings()
    }

    /// What to tell a session that builds the compiled packs.
    fn changes(&self) -> Vec<BuildChange> {
        if self.folder_changed {
            return vec![BuildChange::Directory(Default::default())];
        }
        let changed = self.stage.changed().iter();
        changed
            .map(|path| BuildChange::Upsert(path.to_path_buf()))
            .collect()
    }

    pub(crate) async fn compile(
        &mut self,
        overlays: Overlays,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<Synced, HostError> {
        if !self.may_run_plugins().await? {
            return Err(error::build(BuildError::Other(
                salp_project_config::extension::SCRIPTS_BLOCKED.into(),
            )));
        }
        self.stage.sync(overlays, cancelled).await.map_err(|error| {
            error::build(if cancelled.load(Ordering::Acquire) {
                BuildError::Cancelled
            } else {
                BuildError::Other(format!("Dash cannot compile this project: {error}"))
            })
        })
    }

    /// Dash plugins run without a sandbox in browsers.
    async fn may_run_plugins(&self) -> Result<bool, HostError> {
        let fs = self.stage.fs();
        let needed = fs
            .installed_extensions()
            .is_some_and(|installed| installed.scripts_need_trust);
        if !needed {
            return Ok(true);
        }
        let found = salp_project_config::extension::project_extensions(&*fs)
            .await
            .map_err(error::fs)?;
        Ok(found.may_run_generators())
    }

    /// Fail a strict build that Dash warned about.
    pub(super) fn check_warnings(&self) -> Result<(), HostError> {
        let warnings = self.stage.warnings();
        if self.strict && !warnings.is_empty() {
            return Err(error::build(BuildError::Strict {
                warnings: warnings.to_vec(),
            }));
        }
        Ok(())
    }

    /// Put Dash's warnings before those of the build.
    pub(super) fn add_warnings(&self, warnings: &mut Vec<String>) {
        warnings.splice(0..0, self.stage.warnings().iter().cloned());
    }

    /// The outputs the language index reads: what Dash changed or added, and
    /// what the session `built` from that.
    pub(crate) fn effective_outputs(
        &self,
        built: &OutputList,
        saved: impl Fn(&Utf8Path) -> Option<salp_revision::Revision>,
    ) -> Vec<EffectiveOutput> {
        let mut outputs: BTreeMap<_, _> = self
            .stage
            .effective_outputs(saved)
            .into_iter()
            .map(|output| (output.path.clone(), output))
            .collect();
        for output in built.iter() {
            match outputs.get_mut(&output.path) {
                Some(compiled) => compiled.text = output.text.clone(),
                None => {
                    // The session's inputs are compiled files, which the index
                    // would compare with authored ones.
                    let output = EffectiveOutput {
                        path: output.path.clone(),
                        text: output.text.clone(),
                        authored: output.authored.clone(),
                        inputs: Vec::new(),
                        global: false,
                    };
                    outputs.insert(output.path.clone(), output);
                }
            }
        }
        outputs.into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use camino::Utf8Path;
    use salp_fs::ProjectFsExt;
    use salp_protocol::{
        BuildOptions as Options, BuildRunRequest, BuildSessionId, BuildStats, ChangeKind,
        ExportRequest, SessionChange,
    };

    use super::super::BuildSessions;
    use crate::host::ProjectAdmit;
    use crate::test_support::MemHost;

    const CONFIG: &str = r#"{"name":"Demo","namespace":"demo","packs":{"behaviorPack":"./BP"},"compiler":{"plugins":["generatorScripts","typeScript","customEntityComponents","simpleRewrite"]},"salp":{"profiles":{"dev":{"target":"out"},"release":{"target":"out"}}}}"#;
    const PIG: &str = r#"{"minecraft:entity":{"description":{"identifier":"demo:pig"},"components":{"demo:health":{}}}}"#;

    fn component(health: u32) -> String {
        format!("export default defineComponent(({{ name, template }}) => {{ name('demo:health'); template((_, {{ create }}) => create({{ 'minecraft:health': {{ value: {health} }} }}, 'minecraft:entity/components')) }})")
    }

    struct Project {
        host: MemHost,
        sessions: BuildSessions,
        id: BuildSessionId,
    }

    impl Project {
        async fn open(config: &str, options: Options) -> Self {
            let host = MemHost::new(&[
                ("config.json", config),
                (
                    "BP/manifest.json",
                    r#"{"header":{"name":"Demo","version":[1,0,0]}}"#,
                ),
                ("BP/components/entity/health.js", &component(5)),
                ("BP/entities/pig.json", PIG),
                ("BP/entities/cow.js", "export default { 'minecraft:entity': { description: { identifier: 'demo:cow' } } }"),
                ("BP/scripts/gametests/test.ts", "const a: number = 1"),
                ("BP/notes.txt", "notes"),
            ]);
            let sessions = BuildSessions::default();
            let id = sessions
                .open_session(&host, "/project".into(), None, options)
                .await
                .unwrap();
            Self { host, sessions, id }
        }

        async fn build(&self) -> Result<BuildStats, salp_protocol::HostError> {
            self.sessions.run(&self.host, self.id.clone().into()).await
        }

        fn request(&self, tracked: bool, full: bool) -> BuildRunRequest {
            BuildRunRequest {
                session_id: self.id.clone(),
                tracked: Some(tracked),
                full: Some(full),
            }
        }

        async fn save(&self, path: &str, text: Option<&str>) {
            let fs = self.host.admit_project("/project").unwrap().source_fs;
            let kind = match text {
                Some(text) => {
                    fs.write_string(Utf8Path::new(path), text).await.unwrap();
                    ChangeKind::Upsert
                }
                None => {
                    fs.remove_file(Utf8Path::new(path)).await.unwrap();
                    ChangeKind::Remove
                }
            };
            self.change(path, kind, None).await;
        }

        async fn change(&self, path: &str, kind: ChangeKind, source: Option<&str>) {
            let change = SessionChange::Entry {
                path: path.into(),
                kind: Some(kind),
                source: source.map(Into::into),
                bytes: None,
            };
            let delta = self.sessions.apply_changes(&self.id, vec![change]).await;
            assert_eq!(delta.unwrap().changed, [path]);
        }

        async fn output(&self, path: &str) -> Option<String> {
            let fs = self.host.admit_project("/project").unwrap().source_fs;
            fs.read_to_string(&Utf8Path::new("out").join(path))
                .await
                .ok()
        }

        async fn health(&self) -> serde_json::Value {
            let pig = self.output("BP/entities/pig.json").await.unwrap();
            let pig: serde_json::Value = serde_json::from_str(&pig).unwrap();
            pig["minecraft:entity"]["components"].clone()
        }
    }

    fn health(value: u32) -> serde_json::Value {
        serde_json::json!({ "minecraft:health": { "value": value } })
    }

    #[tokio::test]
    async fn edits_rebuild_what_dash_makes_of_them() {
        let project = Project::open(CONFIG, Options::default()).await;
        project.build().await.unwrap();
        assert_eq!(project.health().await, health(5));
        assert_eq!(project.output("BP/notes.txt").await.unwrap(), "notes");
        assert!(project.output("BP/entities/cow.json").await.is_some());
        assert!(project
            .output("BP/components/entity/health.js")
            .await
            .is_none());

        // A component's users change with it, and nothing else is written.
        let path = "BP/components/entity/health.js";
        project.save(path, Some(&component(6))).await;
        let stats = project.build().await.unwrap();
        assert_eq!(project.health().await, health(6));
        assert_eq!(stats.files_written, 1);
        assert_eq!(project.build().await.unwrap().files_written, 0);

        project.save("BP/entities/cow.js", None).await;
        project.build().await.unwrap();
        assert!(project.output("BP/entities/cow.json").await.is_none());

        // Unsaved edits reach Dash, and saved text returns without them.
        project
            .change(path, ChangeKind::Overlay, Some(&component(7)))
            .await;
        project.build().await.unwrap();
        assert_eq!(project.health().await, health(7));
        project.change(path, ChangeKind::OverlayRemove, None).await;
        project.build().await.unwrap();
        assert_eq!(project.health().await, health(6));

        let test = "BP/scripts/gametests/test.js";
        assert!(project.output(test).await.is_some());
        project
            .sessions
            .set_mode(
                &project.host,
                &project.id,
                salp_protocol::BuildMode::Production,
            )
            .await
            .unwrap();
        project.build().await.unwrap();
        assert!(project.output(test).await.is_none());
    }

    /// Without a sandbox, a plugin of a cloned project could read the
    /// user's data.
    #[tokio::test]
    async fn browsers_run_plugins_only_after_the_user_allowed_them() {
        use salp_project_config::extension::installed::PROJECT_ID;
        let build = |index: &'static str| async move {
            let files = salp_fs::MemFs::with_files([
                ("config.json", CONFIG),
                ("BP/entities/pig.json", PIG),
                (PROJECT_ID, "mine"),
            ]);
            let store = salp_fs::MemFs::with_files([("index.json", index)]);
            let host = crate::BrowserHost::new(|| 0);
            host.register_root(
                "project",
                std::sync::Arc::new(files.with_extensions(salp_fs::InstalledExtensions {
                    fs: std::sync::Arc::new(store),
                    scripts_need_trust: true,
                })),
            );
            let sessions = BuildSessions::default();
            let id = sessions
                .open_session(&host, "project".into(), None, Options::default())
                .await?;
            sessions.run(&host, id.into()).await
        };
        for index in ["{}", r#"{"projects":{"other":{"scripts":true}}}"#] {
            let error = build(index).await.unwrap_err();
            assert!(error.message.contains("haven't allowed"), "{error:?}");
        }
        let allowed = r#"{"projects":{"mine":{"scripts":true}}}"#;
        build(allowed).await.unwrap();
    }

    #[tokio::test]
    async fn full_builds_compile_again_and_keep_unsaved_edits() {
        let project = Project::open(CONFIG, Options::default()).await;
        let written = project.build().await.unwrap().files_written;
        let path = "BP/components/entity/health.js";
        project
            .change(path, ChangeKind::Overlay, Some(&component(7)))
            .await;
        // Nothing hears of this change.
        let fs = project.host.admit_project("/project").unwrap().source_fs;
        fs.write_string(Utf8Path::new("BP/notes.txt"), "new notes")
            .await
            .unwrap();
        let stats = project
            .sessions
            .run(&project.host, project.request(false, true))
            .await
            .unwrap();
        assert_eq!(stats.files_written, written);
        assert_eq!(project.health().await, health(7));
        assert_eq!(project.output("BP/notes.txt").await.unwrap(), "new notes");
        assert_eq!(project.build().await.unwrap().files_written, 0);
    }

    #[tokio::test]
    async fn tracked_builds_of_saved_only_sessions_compile_reported_changes() {
        let options = Options {
            saved_only: Some(true),
            ..Options::default()
        };
        let project = Project::open(CONFIG, options).await;
        let build = || async {
            project
                .sessions
                .run(&project.host, project.request(true, false))
                .await
                .unwrap()
        };
        build().await;
        let fs = project.host.admit_project("/project").unwrap().source_fs;
        let path = "BP/components/entity/health.js";
        fs.write_string(Utf8Path::new(path), &component(8))
            .await
            .unwrap();
        // No plugin reads the notes, so Dash doesn't run again for them.
        project.save("BP/notes.txt", Some("more notes")).await;
        assert_eq!(build().await.files_written, 1);
        assert_eq!(project.output("BP/notes.txt").await.unwrap(), "more notes");
        assert_eq!(project.health().await, health(5));

        project.change(path, ChangeKind::Upsert, None).await;
        assert_eq!(build().await.files_written, 1);
        assert_eq!(project.health().await, health(8));
        assert_eq!(build().await.files_written, 0);
    }

    #[tokio::test]
    async fn a_removed_file_outside_the_packs_runs_the_plugins_that_read_it() {
        let config = CONFIG.replace("[\"generatorScripts\"", "[\"probe\",\"generatorScripts\"");
        let options = Options {
            saved_only: Some(true),
            ..Options::default()
        };
        let project = Project::open(&config, options).await;
        let fs = project.host.admit_project("/project").unwrap().source_fs;
        for (path, text) in [
            (
                ".bridge/extensions/Probe/manifest.json",
                r#"{"compiler":{"plugins":{"probe":"probe.js"}}}"#,
            ),
            (
                ".bridge/extensions/Probe/probe.js",
                "export default ({ fileSystem, outputFileSystem }) => ({ async buildEnd() {
                    const read = fileSystem.readFile('extra.txt')
                    const text = await read.then(file => file.text(), () => 'missing')
                    await outputFileSystem.writeFile('BP/made.txt', text)
                } })",
            ),
            ("extra.txt", "extra"),
        ] {
            fs.write_string(Utf8Path::new(path), text).await.unwrap();
        }
        project.build().await.unwrap();
        assert_eq!(project.output("BP/made.txt").await.unwrap(), "extra");

        // Watchers can report a removed file as a folder to scan.
        fs.remove_file(Utf8Path::new("extra.txt")).await.unwrap();
        project.change("extra.txt", ChangeKind::Rescan, None).await;
        project
            .sessions
            .run(&project.host, project.request(true, false))
            .await
            .unwrap();
        assert_eq!(project.output("BP/made.txt").await.unwrap(), "missing");
    }

    #[tokio::test]
    async fn saved_only_sessions_read_the_project_anew_in_every_build() {
        let options = Options {
            saved_only: Some(true),
            ..Options::default()
        };
        let project = Project::open(CONFIG, options).await;
        project.build().await.unwrap();
        let fs = project.host.admit_project("/project").unwrap().source_fs;
        let path = Utf8Path::new("BP/components/entity/health.js");
        fs.write_string(path, &component(8)).await.unwrap();
        project.build().await.unwrap();
        assert_eq!(project.health().await, health(8));

        let sources = &project.sessions;
        let artifacts = sources.artifacts.get("/project").unwrap().outputs();
        let listed: Vec<_> = artifacts
            .outputs
            .iter()
            .filter(|output| output.path.starts_with("BP/entities/"))
            .map(|output| (output.path.as_str(), output.authored.as_deref()))
            .collect();
        assert_eq!(
            listed,
            [
                ("BP/entities/cow.json", None),
                ("BP/entities/pig.json", Some(PIG))
            ]
        );
    }

    #[tokio::test]
    async fn saves_and_removals_replace_unsaved_text() {
        let project = Project::open(CONFIG, Options::default()).await;
        let path = "BP/components/entity/health.js";
        let unsaved = component(7);
        project
            .change(path, ChangeKind::Overlay, Some(&unsaved))
            .await;
        project.save(path, Some(&component(6))).await;
        project.build().await.unwrap();
        assert_eq!(project.health().await, health(6));

        project
            .change("BP/notes.txt", ChangeKind::Overlay, Some("unsaved"))
            .await;
        project.save("BP/notes.txt", None).await;
        project.build().await.unwrap();
        assert!(project.output("BP/notes.txt").await.is_none());
    }

    #[tokio::test]
    async fn exports_reuse_built_packs_only_while_they_are_current() {
        let project = Project::open(CONFIG, Options::default()).await;
        let built = || async {
            let sources = project.sessions.export_sources(&project.id).await;
            sources.unwrap().built.is_some()
        };
        project.build().await.unwrap();
        assert!(built().await);
        // Dash runs for the first, and only the session for the second.
        for path in ["BP/components/entity/health.js", "BP/notes.txt"] {
            project.save(path, Some(&component(6))).await;
            assert!(!built().await, "{path}");
            project.build().await.unwrap();
            assert!(built().await, "{path}");
        }
    }

    #[tokio::test]
    async fn events_lost_right_before_a_build_keep_reported_changes() {
        let options = Options {
            saved_only: Some(true),
            ..Options::default()
        };
        let project = Project::open(CONFIG, options).await;
        project.build().await.unwrap();
        project.save("BP/notes.txt", Some("more notes")).await;
        let refresh = || {
            project
                .sessions
                .refresh_for_run(&project.host, project.request(true, false))
        };
        let plan = refresh().await.unwrap();
        let actor = project.sessions.lookup(&project.id).unwrap().actor.clone();
        let lose_events =
            actor.call(|entry| Box::pin(async move { entry.refresh.request_reread() }));
        lose_events.await.unwrap();
        plan.build().await.unwrap();
        assert_eq!(project.output("BP/notes.txt").await.unwrap(), "more notes");

        // The build after it still reads everything.
        let fs = project.host.admit_project("/project").unwrap().source_fs;
        fs.write_string(Utf8Path::new("BP/notes.txt"), "unseen")
            .await
            .unwrap();
        let plan = refresh().await.unwrap();
        plan.build().await.unwrap();
        assert_eq!(project.output("BP/notes.txt").await.unwrap(), "unseen");
    }

    #[tokio::test]
    async fn a_failed_run_is_tried_again() {
        let project = Project::open(CONFIG, Options::default()).await;
        let path = "BP/components/entity/health.js";
        project.save(path, Some("export default 1")).await;
        let error = project.build().await.unwrap_err();
        assert!(error.message.contains(path), "{}", error.message);
        assert!(project.build().await.is_err());
        project.save(path, Some(&component(5))).await;
        project.build().await.unwrap();
        assert_eq!(project.health().await, health(5));
    }

    #[tokio::test]
    async fn warnings_reach_the_build_and_fail_a_strict_one() {
        for strict in [false, true] {
            let options = Options {
                strict: Some(strict),
                ..Options::default()
            };
            let project = Project::open(CONFIG, options).await;
            project.save("BP/entities/pig.json", Some("{")).await;
            match project.build().await {
                Ok(stats) => {
                    assert!(!strict);
                    assert_eq!(stats.warnings.len(), 1, "{:?}", stats.warnings);
                    assert_eq!(project.output("BP/entities/pig.json").await.unwrap(), "{");
                }
                Err(_) => assert!(strict),
            }
            // A strict failure must not hide the edit that fixes it.
            project.save("BP/entities/pig.json", Some(PIG)).await;
            assert_eq!(project.build().await.unwrap().warnings, [] as [&str; 0]);
            assert_eq!(project.health().await, health(5));
        }
    }

    #[tokio::test]
    async fn the_config_turns_dash_on_and_off() {
        let off = CONFIG.replace(r#""salp":{"#, r#""salp":{"build":{"dash":false},"#);
        let project = Project::open(&off, Options::default()).await;
        project.build().await.unwrap();
        assert!(project.output("BP/entities/cow.js").await.is_some());
        for (config, compiled) in [(CONFIG, true), (off.as_str(), false)] {
            project.save("config.json", Some(config)).await;
            project.sessions.sources.get("/project").unwrap().set_saved(
                "config.json".into(),
                Some(config.to_owned().into_bytes().into()),
            );
            project.build().await.unwrap();
            assert_eq!(
                project.output("BP/entities/cow.json").await.is_some(),
                compiled
            );
            assert_eq!(
                project.output("BP/entities/cow.js").await.is_none(),
                compiled
            );
        }
    }

    #[tokio::test]
    async fn exports_package_the_compiled_packs() {
        let project = Project::open(CONFIG, Options::default()).await;
        let build = crate::build_exports(
            &project.host,
            &ExportRequest {
                path: "/project".into(),
                ..ExportRequest::default()
            },
        )
        .await
        .unwrap();
        assert!(build.inputs.is_none());
        let files = build.package(0, None).await.unwrap().files;
        let names: Vec<_> = files
            .keys()
            .filter(|path| path.contains("entities"))
            .collect();
        assert_eq!(names, ["BP/entities/cow.json", "BP/entities/pig.json"]);
        assert!(!files.keys().any(|path| path.contains("gametests")));
    }

    #[tokio::test]
    async fn a_file_can_replace_a_folder() {
        let project = Project::open(CONFIG, Options::default()).await;
        project.save("BP/extra/x.txt", Some("x")).await;
        project.build().await.unwrap();
        assert_eq!(project.output("BP/extra/x.txt").await.unwrap(), "x");
        let fs = project.host.admit_project("/project").unwrap().source_fs;
        fs.remove_dir_all(Utf8Path::new("BP/extra")).await.unwrap();
        project.save("BP/extra", Some("file")).await;
        project.build().await.unwrap();
        assert_eq!(project.output("BP/extra").await.unwrap(), "file");
        assert!(project.output("BP/extra/x.txt").await.is_none());
    }

    #[tokio::test]
    async fn saves_rebuild_only_what_changed() {
        let project = Project::open(CONFIG, Options::default()).await;
        project.build().await.unwrap();
        // Plugins read neither or make the same of it.
        for (path, text) in [
            ("BP/notes.txt", "new notes".to_owned()),
            ("BP/entities/pig.json", format!("{PIG} ")),
            ("BP/components/entity/health.js", component(5) + " "),
        ] {
            project.save(path, Some(&text)).await;
            let stats = project.build().await.unwrap();
            assert!(stats.files_written <= 1, "{path}: {}", stats.files_written);
        }
        assert_eq!(project.output("BP/notes.txt").await.unwrap(), "new notes");
        assert_eq!(project.health().await, health(5));

        project.save("BP/notes.txt", None).await;
        project.build().await.unwrap();
        assert!(project.output("BP/notes.txt").await.is_none());
    }
}
