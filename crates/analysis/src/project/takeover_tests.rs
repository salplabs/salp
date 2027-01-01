//! Taking over only the outputs that changed must leave the same project as
//! reading all of them.

use crate::analysis::Analysis;
use crate::workspace::WorkspaceSnapshot;
use salp_source::{ArtifactStore, EffectiveOutput, OutputList, OutputProvenance};
use std::collections::BTreeMap;
use std::sync::Arc;

const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#;
const GENERATOR: &str = "BP/entities/made.gen.js";
const BASE: &str = "BP/entities/base.json";
/// `Cow.json` and `cow.json` are one file on a host that ignores case.
const PATHS: [&str; 6] = [
    "BP/entities/Cow.json",
    "BP/entities/cow.json",
    "BP/entities/pig.json",
    "BP/entities/made.json",
    BASE,
    GENERATOR,
];
const TEXTS: [&str; 4] = [
    r#"{"minecraft:entity":{}}"#,
    r#"{"$extend":"./base.json"}"#,
    r#"{"minecraft:entity":{"components":{}}}"#,
    "{",
];

type Sources = BTreeMap<&'static str, &'static str>;

#[test]
fn config_changes_publish_all_settings_and_keep_membership_until_roots_change() {
    let mut analysis = Editor::new(false).analysis;
    let project = analysis.project.as_mut().unwrap();
    let db = analysis.db.write();
    let input = project.input;
    let before = input.membership_generation(db);
    let mut config = super::ProjectConfig::parse(CONFIG, &Default::default()).unwrap();
    config.settings.namespace = Some("new".into());
    config
        .settings
        .experimental_gameplay
        .insert("feature".into(), true);
    config.keep.push("RP/textures/kept.png".into());
    project.set_config(db, &config);
    assert_eq!(input.settings(db), &config.settings);
    assert_eq!(input.keep(db), &config.keep);
    assert_eq!(input.membership_generation(db), before);

    config.pack_roots.behavior_pack = Some("other".into());
    config.pack_roots.resource_pack = Some("textures".into());
    project.set_config(db, &config);
    assert_eq!(input.pack_roots(db), &config.pack_roots);
    assert_ne!(input.membership_generation(db), before);
}

/// What a build makes of `path`, in the way real ones do: a copy, a file that
/// takes in another one, or a file from a generator.
fn output(sources: &Sources, path: &str, upper_case: bool) -> Option<EffectiveOutput> {
    let input = |path: &str| Some((path.to_owned(), (*sources.get(path)?).into()));
    let authored = sources.get(path).copied();
    let (text, inputs) = match authored {
        _ if path == GENERATOR => return None,
        None if path == "BP/entities/made.json" => (TEXTS[0].into(), vec![input(GENERATOR)?]),
        Some(text) if text.contains("$extend") => {
            let inputs: Vec<_> = input(BASE).into_iter().chain(input("lib/x.json")).collect();
            (format!(r#"{{"from":{}}}"#, inputs.len()), inputs)
        }
        text => (text?.to_owned(), Vec::new()),
    };
    Some(EffectiveOutput {
        path: match upper_case {
            true => path.replace("cow", "COW"),
            false => path.to_owned(),
        },
        text: text.as_str().into(),
        authored: authored.map(Into::into),
        inputs,
        global: false,
    })
}

/// A project that follows builds.
struct Editor {
    analysis: Analysis,
    store: Arc<ArtifactStore>,
}

impl Editor {
    fn new(fold_case: bool) -> Self {
        let mut analysis = Analysis::try_new().unwrap();
        let store = ArtifactStore::new();
        analysis.set_case_insensitive_paths(fold_case);
        analysis.share_artifacts(Arc::clone(&store), None);
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: CONFIG.into(),
                files: Vec::new(),
                revision: 0,
            })
            .unwrap();
        Self { analysis, store }
    }

    fn take_over(&mut self, outputs: &OutputList) {
        let provenance = OutputProvenance::Development {
            config: CONFIG.into(),
            editor: None,
        };
        let ticket = self.store.begin_outputs();
        self.store
            .publish_outputs(ticket, provenance, outputs.clone());
        self.analysis.adopt_effective_outputs();
    }

    /// Everything the index is told about the project.
    fn published(&self) -> String {
        let db = &self.analysis.db;
        let project = self.analysis.project.as_ref().unwrap();
        let show = |files: &[crate::queries::SourceFile]| -> Vec<_> {
            let files = files.iter();
            files
                .map(|file| (file.path(db).clone(), file.revision(db).to_string()))
                .collect()
        };
        let fragments = project.input.fragments(db).iter();
        let fragments: Vec<_> = fragments.map(|(path, users)| (path, show(users))).collect();
        format!(
            "files {:#?}\noutputs {:#?}\nfragments {fragments:#?}\nbuilt {:?}\nread {:?} {:?}",
            show(project.input.files(db)),
            show(project.input.built_outputs(db)),
            project.input.built(db),
            project.effective.read,
            project.effective.untracked.keys(),
        )
    }
}

#[test]
fn sharing_edits_tickets_only_the_paths_changed_since_the_last_batch() {
    let mut editor = Editor::new(false);
    let project = editor.analysis.project.as_mut().unwrap();
    project.note_edit(BASE);
    project.note_edit(GENERATOR);
    project.note_edit(BASE);
    project.share_edits(|| 1);
    project.share_edits(|| panic!("nothing to share"));
    project.note_edit(BASE);
    assert_eq!(project.effective.edits[BASE], u64::MAX);
    project.share_edits(|| 2);
    assert_eq!(project.effective.edits[BASE], 2);
    assert_eq!(project.effective.edits[GENERATOR], 1);
}

#[test]
fn changed_outputs_leave_the_project_as_all_outputs_do() {
    let mut seed = 0x2545_f491_u32;
    let mut random = move |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % bound
    };
    let mut in_place = 0;
    for round in 0..60 {
        let fold_case = round % 2 == 0;
        let (mut quick, mut whole) = (Editor::new(fold_case), Editor::new(fold_case));
        let mut sources = Sources::new();
        let mut outputs = OutputList::default();
        for step in 0..60 {
            let path = PATHS[random(PATHS.len())];
            let text = (random(6) != 0).then(|| TEXTS[random(TEXTS.len())]);
            match text {
                Some(text) => sources.insert(path, text),
                None => sources.remove(path),
            };
            for editor in [&mut quick, &mut whole] {
                editor
                    .analysis
                    .apply_workspace_file_change(path, text, None);
            }
            if random(3) != 0 {
                // As a rebuild does: the edited file and those that read it.
                for (place, output_path) in PATHS.iter().enumerate() {
                    let made = output(&sources, output_path, random(9) == 0);
                    if *output_path == path || made.as_ref().is_some_and(|o| !o.inputs.is_empty()) {
                        outputs.set(place, made);
                    }
                }
                let relisted = quick.analysis.project.as_ref().unwrap().effective.relisted;
                in_place += usize::from(!relisted);
                whole.analysis.project.as_mut().unwrap().effective.relisted = true;
                quick.take_over(&outputs);
                whole.take_over(&outputs);
            }
            assert_eq!(
                quick.published(),
                whole.published(),
                "{round}, {step}: {path} {text:?}"
            );
        }
    }
    assert!(
        in_place > 500,
        "only {in_place} builds left the files alone"
    );
}
