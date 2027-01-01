//! Builds straight into a game label pack names and icons like exports do,
//! in every kind of build and after every kind of edit.
#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use camino::Utf8PathBuf;
use salp_fs::NativeFs;
use salp_project::{BuildChange, BuildOptions, BuildStats, MemoryOutputState, ProjectBuildHost};
use salp_project_config::target::ChannelIdentity;
use salp_project_config::{
    parse_project_config, TargetEntry, TargetName, TargetPlan, TargetResolver,
};
use salp_std::BuiltinPipeline;

const BP: &str = "mojang/development_behavior_packs/demo_BP";
const RP: &str = "mojang/development_resource_packs/demo_RP";
const SERVER_BP: &str = "server/development_behavior_packs/demo_BP";
const SERVER_RP: &str = "server/development_resource_packs/demo_RP";
const ICON: &[u8] = include_bytes!("../../../apps/desktop/src-tauri/icons/64x64.png");
const OTHER_ICON: &[u8] = include_bytes!("../../../apps/desktop/src-tauri/icons/32x32.png");

struct Games(Utf8PathBuf);

impl TargetResolver for Games {
    fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf> {
        match name {
            TargetName::Minecraft => Some("mojang".into()),
            TargetName::Server => Some("server".into()),
            _ => None,
        }
    }

    fn identity(&self, name: TargetName) -> Option<ChannelIdentity> {
        (name == TargetName::Server).then(|| ChannelIdentity {
            label: "bds".into(),
            ledger: self.0.join("state/authority.json"),
            receipt: self.0.join("state/receipt.json"),
        })
    }
}

/// A project on disk, whose files were last written well before each build.
struct Project {
    dir: tempfile::TempDir,
    /// Whether it also builds into a server, which versions its packs.
    server: bool,
}

impl Project {
    fn empty(server: bool) -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            server,
        }
    }

    fn new(server: bool) -> Self {
        let project = Self::empty(server);
        project.write("BP/manifest.json", manifest("Mobs", "data", 1));
        for index in 0..20 {
            project.write(
                &format!("BP/entities/{index}.json"),
                format!("{{\"v\":{index}}}"),
            );
        }
        project.write("RP/manifest.json", manifest("pack.title", "resources", 2));
        project.write("RP/pack_icon.png", ICON);
        project.write("RP/texts/de_DE.lang", "pack.name=Kunst\n");
        project.write("RP/texts/en_US.lang", "pack.title=Art\t## name\r\na=b\n");
        project
    }

    fn root(&self) -> &Path {
        self.dir.path()
    }

    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        let path = self.root().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        // Later edits are newer, so their times always differ.
        static EDITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let edit = EDITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(100_000 - edit))
            .unwrap();
    }

    fn read(&self, path: &str) -> Vec<u8> {
        std::fs::read(self.root().join(path)).unwrap_or_else(|error| panic!("{path}: {error}"))
    }

    fn name(&self, pack: &str) -> String {
        let manifest = self.read(&format!("{pack}/manifest.json"));
        let manifest: serde_json::Value = serde_json::from_slice(&manifest).unwrap();
        manifest["header"]["name"].as_str().unwrap().to_owned()
    }

    fn text(&self, path: &str) -> String {
        String::from_utf8(self.read(path)).unwrap()
    }

    fn targets(&self, label: Option<&str>) -> TargetPlan {
        let root = Utf8PathBuf::from_path_buf(self.root().to_owned()).unwrap();
        let mut entries = vec![
            TargetEntry::Path("out".into()),
            TargetEntry::Named(TargetName::Minecraft),
            TargetEntry::Named(TargetName::Device),
        ];
        if self.server {
            entries.push(TargetEntry::Named(TargetName::Server));
        }
        TargetPlan {
            entries,
            label: label.map(str::to_owned),
            resolver: Arc::new(Games(root)),
            ..TargetPlan::default()
        }
    }

    async fn open(&self, label: Option<&str>, memory: bool) -> ProjectBuildHost {
        let fs = Arc::new(NativeFs::new(self.root()));
        ProjectBuildHost::open(
            fs.clone(),
            fs,
            &parse_project_config(
                r#"{"name":"demo","packs":{"behaviorPack":"./BP","resourcePack":"RP"}}"#,
            )
            .unwrap(),
            BuildOptions {
                targets: self.targets(label),
                memory_outputs: memory.then(|| Arc::new(MemoryOutputState::default())),
                ..Default::default()
            },
        )
        .await
        .unwrap()
    }

    async fn build(&self, label: Option<&str>) -> BuildStats {
        let mut session = self.open(label, false).await;
        session.build(&BuiltinPipeline::new()).await.unwrap()
    }

    /// Every published file, except what a server's versions change.
    fn published(&self) -> BTreeMap<String, Vec<u8>> {
        let mut files = BTreeMap::new();
        for folder in ["out", "mojang", "target/device", "server"] {
            collect(self.root(), Path::new(folder), &mut files);
        }
        files.retain(|path, _| !(path.starts_with("server/") && path.ends_with("/manifest.json")));
        files
    }

    /// Everything published is what a first build of these sources publishes.
    async fn assert_like_a_first_build(&self, label: Option<&str>, step: &str) {
        let fresh = Self::empty(self.server);
        let mut sources = BTreeMap::new();
        for pack in ["BP", "RP"] {
            collect(self.root(), Path::new(pack), &mut sources);
        }
        for (path, bytes) in sources {
            fresh.write(&path, bytes);
        }
        fresh.build(label).await;
        let (found, expected) = (self.published(), fresh.published());
        assert_eq!(
            found.keys().collect::<Vec<_>>(),
            expected.keys().collect::<Vec<_>>(),
            "{step}"
        );
        for (path, bytes) in &expected {
            assert!(found[path] == *bytes, "{step}: {path} differs");
        }
        for (server, game) in [(SERVER_BP, BP), (SERVER_RP, RP)] {
            if !self.server {
                break;
            }
            assert_eq!(self.name(server), self.name(game), "{step}");
        }
    }
}

fn collect(root: &Path, folder: &Path, files: &mut BTreeMap<String, Vec<u8>>) {
    let Ok(entries) = std::fs::read_dir(root.join(folder)) else {
        return;
    };
    for entry in entries {
        let path = folder.join(entry.unwrap().file_name());
        if root.join(&path).is_dir() {
            collect(root, &path, files);
        } else {
            let name = path.to_str().unwrap().replace('\\', "/");
            files.insert(name, std::fs::read(root.join(&path)).unwrap());
        }
    }
}

fn manifest(name: &str, kind: &str, id: u8) -> String {
    format!(
        r#"{{"format_version":2,"header":{{"name":"{name}","uuid":"{id}1111111-1111-4111-8111-111111111111","version":[1,0,0]}},"modules":[{{"type":"{kind}","uuid":"{id}2222222-2222-4222-8222-222222222222","version":[1,0,0]}}]}}"#
    )
}

/// The files a build wrote into Minecraft's folder.
fn written(stats: &BuildStats) -> Vec<&str> {
    let minecraft = stats
        .published
        .iter()
        .find(|destination| destination.id == "minecraft")
        .unwrap();
    let mut written = minecraft
        .written
        .iter()
        .map(|path| path.as_str().strip_prefix("mojang/").unwrap())
        .collect::<Vec<_>>();
    written.sort_unstable();
    written
}

/// How the files of a step reach the build.
enum Builds {
    /// One session that rebuilds what changed.
    Session(Box<ProjectBuildHost>),
    /// A new process each time.
    Processes,
}

impl Builds {
    async fn run(&mut self, project: &Project, changed: &[&str]) -> BuildStats {
        match self {
            Self::Session(session) => {
                let changed = changed.iter().map(Utf8PathBuf::from).collect::<Vec<_>>();
                let result = session.rebuild(&changed, &BuiltinPipeline::new()).await;
                result.unwrap().into()
            }
            Self::Processes => project.build(Some("dev")).await,
        }
    }
}

#[tokio::test]
async fn every_edit_keeps_names_and_icons_labeled() {
    for (how, server) in [
        ("session", false),
        ("in-memory session", false),
        ("processes", false),
        ("server session", true),
        ("server processes", true),
    ] {
        let project = Project::new(server);
        let mut session = project.open(Some("dev"), how == "in-memory session").await;
        session.build(&BuiltinPipeline::new()).await.unwrap();
        let mut builds = match how {
            "processes" | "server processes" => Builds::Processes,
            _ => Builds::Session(Box::new(session)),
        };
        let check = |step: &str| format!("{how}, {step}");

        assert_eq!(project.name(BP), "Mobs [dev]");
        // A name the language files define is labeled there.
        assert_eq!(project.name(RP), "pack.title");
        assert_eq!(
            project.text(&format!("{RP}/texts/en_US.lang")),
            "pack.title=Art [dev]\t## name\r\na=b\n"
        );
        assert_eq!(
            project.text(&format!("{RP}/texts/de_DE.lang")),
            "pack.name=Kunst [dev]\n"
        );
        let icon = project.read(&format!("{RP}/pack_icon.png"));
        assert!(icon != ICON);
        assert!(project.read("target/device/RP/pack_icon.png") == icon);
        assert_eq!(project.name("target/device/BP"), "Mobs [dev]");
        if server {
            assert_eq!(project.name(SERVER_BP), "Mobs [dev]");
        }
        // A plain folder holds what the project says.
        assert!(project.read("out/RP/pack_icon.png") == ICON);
        assert_eq!(project.name("out/BP"), "Mobs");
        assert!(!project.root().join(BP).join("pack_icon.png").exists());

        project.write("BP/entities/0.json", r#"{"v":"edited"}"#);
        let stats = builds.run(&project, &["BP/entities/0.json"]).await;
        assert_eq!(
            written(&stats),
            ["development_behavior_packs/demo_BP/entities/0.json"],
            "{how}"
        );
        project
            .assert_like_a_first_build(Some("dev"), &check("entity"))
            .await;

        project.write("BP/manifest.json", manifest("Beasts", "data", 1));
        builds.run(&project, &["BP/manifest.json"]).await;
        assert_eq!(project.name(BP), "Beasts [dev]", "{how}");
        project
            .assert_like_a_first_build(Some("dev"), &check("manifest"))
            .await;

        // Only the file that changed is written again.
        project.write("RP/texts/en_US.lang", "pack.title=Pictures\n");
        let stats = builds.run(&project, &["RP/texts/en_US.lang"]).await;
        assert_eq!(
            written(&stats),
            ["development_resource_packs/demo_RP/texts/en_US.lang"],
            "{how}"
        );
        project
            .assert_like_a_first_build(Some("dev"), &check("language file"))
            .await;

        // The name stops being a language key, so the manifest shows it.
        project.write("RP/texts/en_US.lang", "a=b\n");
        builds.run(&project, &["RP/texts/en_US.lang"]).await;
        assert_eq!(project.name(RP), "pack.title [dev]", "{how}");
        project
            .assert_like_a_first_build(Some("dev"), &check("key removed"))
            .await;

        // A manifest can start naming a key of a file that didn't change.
        project.write("RP/manifest.json", manifest("a", "resources", 2));
        builds.run(&project, &["RP/manifest.json"]).await;
        assert_eq!(project.name(RP), "a", "{how}");
        assert_eq!(
            project.text(&format!("{RP}/texts/en_US.lang")),
            "a=b [dev]\n",
            "{how}"
        );
        project
            .assert_like_a_first_build(Some("dev"), &check("key named"))
            .await;

        std::fs::remove_file(project.root().join("RP/texts/en_US.lang")).unwrap();
        builds.run(&project, &["RP/texts/en_US.lang"]).await;
        assert_eq!(project.name(RP), "a [dev]", "{how}");
        project
            .assert_like_a_first_build(Some("dev"), &check("language file removed"))
            .await;

        project.write("RP/pack_icon.png", OTHER_ICON);
        let stats = builds.run(&project, &["RP/pack_icon.png"]).await;
        assert_eq!(
            written(&stats),
            ["development_resource_packs/demo_RP/pack_icon.png"],
            "{how}"
        );
        assert!(project.read(&format!("{RP}/pack_icon.png")) != icon);
        project
            .assert_like_a_first_build(Some("dev"), &check("icon"))
            .await;

        // Exports package the built files, which never carry the label.
        if let Builds::Session(session) = &builds {
            let built = session.built_files().unwrap();
            assert!(built["RP/pack_icon.png"].as_ref() == OTHER_ICON, "{how}");
            let manifest = String::from_utf8(built["BP/manifest.json"].to_vec()).unwrap();
            assert!(!manifest.contains("[dev]"), "{how}");
        }
    }
}

#[tokio::test]
async fn changing_the_label_relabels_and_removing_it_restores_the_built_files() {
    let project = Project::new(true);
    project.build(Some("dev")).await;
    // Unchanged packs are reused, labels included.
    assert_eq!(project.build(Some("dev")).await.files_written, 0);
    project.build(Some("beta")).await;
    assert_eq!(project.name(BP), "Mobs [beta]");
    project
        .assert_like_a_first_build(Some("beta"), "other label")
        .await;
    let stats = project.build(None).await;
    // Only what was labeled is written: the manifest, two languages and the icon.
    assert_eq!(written(&stats).len(), 4);
    for (published, pack) in [(BP, "BP"), (RP, "RP")] {
        for (path, bytes) in project.published() {
            if let Some(file) = path.strip_prefix(published) {
                assert!(
                    bytes == project.read(&format!("out/{pack}{file}")),
                    "{path}"
                );
            }
        }
    }
    assert!(project.read(&format!("{RP}/pack_icon.png")) == ICON);

    // The same within one session.
    let mut session = project.open(None, false).await;
    let pipeline = BuiltinPipeline::new();
    session.build(&pipeline).await.unwrap();
    for (label, name) in [(Some("dev"), "Mobs [dev]"), (None, "Mobs")] {
        let output = Arc::new(NativeFs::new(project.root()));
        session.set_targets(project.targets(label), output);
        session.build(&pipeline).await.unwrap();
        assert_eq!(project.name(BP), name);
        project.assert_like_a_first_build(label, "session").await;
    }
}

#[tokio::test]
async fn a_server_keeps_its_version_until_its_clients_need_a_new_one() {
    let project = Project::new(true);
    let version = || {
        let manifest: serde_json::Value =
            serde_json::from_slice(&project.read(&format!("{SERVER_RP}/manifest.json"))).unwrap();
        manifest["header"]["version"].clone()
    };
    let pipeline = BuiltinPipeline::new();
    let mut session = project.open(Some("dev"), false).await;
    session.build(&pipeline).await.unwrap();
    let first = version();
    project.write("BP/entities/0.json", "{}");
    let changed = [Utf8PathBuf::from("BP/entities/0.json")];
    session.rebuild(&changed, &pipeline).await.unwrap();
    assert_eq!(version(), first);
    project.write("BP/entities/1.json", "{}");
    project.build(Some("dev")).await;
    assert_eq!(version(), first);

    // An abandoned build's language files count for the next one.
    let mut session = project.open(Some("dev"), false).await;
    session.build(&pipeline).await.unwrap();
    project.write("RP/texts/en_US.lang", "a=b\n");
    session
        .apply_changes(&[BuildChange::Upsert("RP/texts/en_US.lang".into())])
        .await
        .unwrap();
    session.prepare_build(&pipeline).await.unwrap();
    project.write("BP/entities/0.json", r#"{"v":2}"#);
    session
        .apply_changes(&[BuildChange::Upsert("BP/entities/0.json".into())])
        .await
        .unwrap();
    let permit = session
        .prepare_build(&pipeline)
        .await
        .unwrap()
        .into_permit();
    session.commit_build(permit, &pipeline).await.unwrap();
    assert_eq!(project.name(SERVER_RP), "pack.title [dev]");
    assert_ne!(version(), first);
    project
        .assert_like_a_first_build(Some("dev"), "prepared twice")
        .await;
}

#[tokio::test]
async fn a_large_icon_is_labeled_instead_of_cloned() {
    let project = Project::new(true);
    // Data after the image makes it large enough to clone.
    let mut icon = ICON.to_vec();
    icon.resize(2 * 1024 * 1024, 0);
    project.write("RP/pack_icon.png", &icon);
    project.build(Some("dev")).await;
    assert!(project.read(&format!("{RP}/pack_icon.png")) != icon);
    assert!(project.read("out/RP/pack_icon.png") == icon);
    // An image that can't be read stays as it is.
    project.write("RP/pack_icon.png", "not an image");
    project.build(Some("dev")).await;
    assert_eq!(project.text(&format!("{RP}/pack_icon.png")), "not an image");
}
