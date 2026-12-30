use std::collections::{BTreeMap, BTreeSet};

use lsp_types::{Location, Uri};
use salp_text::LineIndex;

use super::Searches;
use crate::documents::{
    byte_range_with_index, is_word_byte, json_string_values, word_starts_at, Language,
};
use crate::lang;
use crate::queries::{test_workspace, ProjectWorkspaceInput, SalpDatabase, SourceFile};
use crate::workspace::join_workspace_uri;

const ROOT: &str = "file:///workspace";

/// The eager per-file index that navigation used before search-first lookups.
#[derive(Default)]
struct EagerIndex {
    translation_references: BTreeMap<String, Vec<Location>>,
    words: BTreeMap<String, Vec<Location>>,
}

impl EagerIndex {
    fn new(file_uri: &str, source: &str) -> Self {
        let mut index = Self::default();
        let Ok(file_url) = file_uri.parse::<Uri>() else {
            return index;
        };
        let language = Language::detect(file_uri, "");
        if !language.is_supported() {
            return index;
        }
        let line_index = LineIndex::new(source);
        if language == Language::Lang {
            for entry in salp_bedrock::parse_lang(source).entries() {
                index
                    .translation_references
                    .entry(entry.key().to_owned())
                    .or_default()
                    .push(Location::new(
                        file_url.clone(),
                        lang::lsp_range_with_index(source, entry.key_range(), &line_index),
                    ));
            }
        } else if language == Language::Json {
            for (value, range) in json_string_values(source, None, None) {
                let value = value.into_owned();
                let Some(inner_range) = range
                    .start
                    .checked_add(1)
                    .and_then(|start| range.end.checked_sub(1).map(|end| start..end))
                else {
                    continue;
                };
                if inner_range.start > inner_range.end {
                    continue;
                }
                index
                    .translation_references
                    .entry(value)
                    .or_default()
                    .push(Location::new(
                        file_url.clone(),
                        byte_range_with_index(source, inner_range, &line_index),
                    ));
            }
        }
        let bytes = source.as_bytes();
        let mut cursor = 0;
        while cursor < bytes.len() {
            if !is_word_byte(bytes[cursor]) {
                cursor += 1;
                continue;
            }
            let start = cursor;
            while cursor < bytes.len() && is_word_byte(bytes[cursor]) {
                cursor += 1;
            }
            if !word_starts_at(language, bytes, start) {
                continue;
            }
            index
                .words
                .entry(source[start..cursor].to_owned())
                .or_default()
                .push(Location::new(
                    file_url.clone(),
                    byte_range_with_index(source, start..cursor, &line_index),
                ));
        }
        index
    }
}

fn workspace(db: &mut SalpDatabase, files: &[(String, String)]) -> ProjectWorkspaceInput {
    let files = files
        .iter()
        .map(|(path, source)| SourceFile::new(db, path.clone(), source.as_str().into(), false))
        .collect();
    test_workspace(db, files)
}

fn eager(files: &[(String, String)]) -> Vec<EagerIndex> {
    files
        .iter()
        .map(|(path, source)| EagerIndex::new(&join_workspace_uri(ROOT, path), source))
        .collect()
}

fn concat<'a>(
    indices: &'a [EagerIndex],
    get: impl Fn(&'a EagerIndex) -> Option<&'a Vec<Location>>,
) -> Vec<Location> {
    indices.iter().filter_map(get).flatten().cloned().collect()
}

/// Every word, `.lang` key and JSON string value in `files`, plus `extra`
/// needles, resolves exactly as the eager index did.
fn assert_parity(
    searches: &mut Searches,
    db: &SalpDatabase,
    input: ProjectWorkspaceInput,
    files: &[(String, String)],
    sample: usize,
) -> usize {
    let indices = eager(files);
    let extra = [
        "",
        " ",
        "a b",
        "é",
        "😀",
        "\\",
        "\"",
        "in\rner",
        "\nlast",
        "\u{feff}shared",
        "demo",
        "demo:",
        ":",
        ".",
        "-",
        "x\ny",
    ];
    let words = indices
        .iter()
        .flat_map(|index| index.words.keys().map(String::as_str))
        .chain(extra)
        .collect::<BTreeSet<_>>();
    let keys = indices
        .iter()
        .flat_map(|index| index.translation_references.keys().map(String::as_str))
        .chain(extra)
        .collect::<BTreeSet<_>>();
    let mut checked = 0;
    for word in words.iter().step_by(sample) {
        assert_eq!(
            searches.word_locations(db, input, word),
            concat(&indices, |index| index.words.get(*word)),
            "word {word:?}"
        );
        checked += 1;
    }
    for key in keys.iter().step_by(sample) {
        assert_eq!(
            searches.translation_locations(db, input, key),
            concat(&indices, |index| index.translation_references.get(*key)),
            "key {key:?}"
        );
        checked += 1;
    }
    checked
}

fn corpus() -> Vec<(String, String)> {
    [
        ("RP/texts/en_US.lang", "\u{feff}shared=First\r\nfirst=😀 demo:zombie\r\n## comment\nshared=Dup\n  spaced.key  =  v\nbad key=x\n=empty\nno_equals\nitem.demo:e.name=😀😀 demo:e\nvalue=shared shared\tshared=x\nin\rner=1\n\u{feff}shared=bom\n\u{feff}=x\nlast=shared"),
        ("RP/texts/de_DE.lang", "shared=Second\nsecond=Other\n"),
        ("BP/entities/a.json", "{\n  // comment demo:zombie\n  \"shared\": \"shared\",\n  \"emoji\": \"😀 item.demo:e.name\",\n  \"value\": \"item.demo:e.name\",\n  \"escaped\": \"\\u0073hared\",\n  \"quote\": \"a\\\"b\",\n  \"slash\": \"\\\\\",\n  \"empty\": \"\",\n  \"list\": [\"demo:zombie\", \"demo:zombie\", 1, true],\n  \"tab\": \"has\ttab\"\n}\n"),
        ("BP/entities/broken.json", "{\"a\": \"demo:zombie\", \"b\": \"unterminated"),
        ("BP/a b/x#y.json", "{\"k\": \"shared\"}"),
        ("BP/functions/f.mcfunction", "summon demo:zombie ~ ~ ~\nfunction demo/sub-fn\nsay 😀 demo:zombie.demo:zombie\nsaydemo:zombie\n"),
        ("BP/scripts/main.ts", "const id = 'demo:zombie' // shared\n"),
        ("RP/animations/a.molang", "v.x = q.demo;\n"),
        ("RP/textures/t.png", "shared demo:zombie"),
        ("notes.txt", "shared"),
        ("BP/texts/en_US.lang", "shared=Behavior\n"),
    ]
    .into_iter()
    .map(|(path, source)| (path.to_owned(), source.to_owned()))
    .collect()
}

#[test]
fn search_first_lookups_match_the_eager_index() {
    let mut db = SalpDatabase::default();
    let mut searches = Searches::default();
    let files = corpus();
    let input = workspace(&mut db, &files);
    assert!(assert_parity(&mut searches, &db, input, &files, 1) > 50);
    // Spot checks that the corpus exercises the interesting paths.
    assert_eq!(
        searches.translation_locations(&db, input, "shared").len(),
        7
    );
    assert_eq!(searches.word_locations(&db, input, "demo:zombie").len(), 7);
    assert!(searches.word_locations(&db, input, "demo").is_empty());
    // A Unicode escape is part of the decoded translation, not a raw word.
    assert!(searches.word_locations(&db, input, "u0073hared").is_empty());
    let literal = workspace(
        &mut db,
        &[("BP/literal.json".into(), r#"{"key":"\\u0073hared"}"#.into())],
    );
    assert_eq!(searches.word_locations(&db, literal, "u0073hared").len(), 1);
}

#[test]
fn search_first_lookups_follow_file_changes() {
    let mut db = SalpDatabase::default();
    let mut searches = Searches::default();
    let mut files = corpus();
    files.extend((0..150).map(|index| {
        (
            format!("BP/functions/gen/f{index}.mcfunction"),
            format!("say demo:zombie shared\nfunction gen/f{}\n", index % 7),
        )
    }));
    let input = workspace(&mut db, &files);
    assert_eq!(
        searches.word_locations(&db, input, "demo:zombie").len(),
        157
    );
    assert_eq!(
        searches.translation_locations(&db, input, "renamed"),
        Vec::new()
    );
    let file = input.files(&db)[0];
    files[0].1 = "renamed=First\nshared=Again\n".into();
    file.set_revision(&mut db, files[0].1.as_str().into());
    assert_eq!(
        searches.translation_locations(&db, input, "renamed").len(),
        1
    );
    assert_parity(&mut searches, &db, input, &files, 1);
    let last = *input.files(&db).last().unwrap();
    files.last_mut().unwrap().1 = "say demo:zombie demo:zombie\n".into();
    last.set_revision(&mut db, files.last().unwrap().1.as_str().into());
    assert_eq!(
        searches.word_locations(&db, input, "demo:zombie").len(),
        157
    );
    assert_parity(&mut searches, &db, input, &files, 1);

    // A file that joins ahead of the others, one that leaves, and one that
    // comes back changed while it was away.
    let mut handles = input.files(&db).clone();
    let gone = (handles.remove(3), files.remove(3));
    let joined = ("BP/a.json".to_owned(), r#"{"k":"shared"}"#.to_owned());
    handles.insert(
        0,
        SourceFile::new(&mut db, joined.0.clone(), joined.1.as_str().into(), false),
    );
    files.insert(0, joined);
    input.set_files(&mut db, handles.clone());
    assert_parity(&mut searches, &db, input, &files, 1);
    gone.0
        .set_revision(&mut db, "{\"k\":\"shared demo:zombie\"}".into());
    assert_parity(&mut searches, &db, input, &files, 1);
    handles.insert(2, gone.0);
    files.insert(2, (gone.1 .0, "{\"k\":\"shared demo:zombie\"}".into()));
    input.set_files(&mut db, handles.clone());
    assert_parity(&mut searches, &db, input, &files, 1);

    // The input stays in the list under another path.
    handles[0].set_path(&mut db, "BP/a.txt".into());
    files[0].0 = "BP/a.txt".into();
    assert_parity(&mut searches, &db, input, &files, 1);

    handles.truncate(1);
    files.truncate(1);
    input.set_files(&mut db, handles);
    assert_parity(&mut searches, &db, input, &files, 1);
}

#[test]
fn a_repeated_search_reads_only_changed_files_and_the_kept_ones_are_bounded() {
    let mut db = SalpDatabase::default();
    let mut searches = Searches::default();
    let files = (0..300)
        .map(|index| {
            (
                format!("BP/functions/f{index}.mcfunction"),
                "say name\n".into(),
            )
        })
        .collect::<Vec<_>>();
    let input = workspace(&mut db, &files);
    assert_eq!(searches.word_locations(&db, input, "name").len(), 300);
    let ranges = |searches: &Searches| {
        let matches = searches.kept[0].matches.iter();
        matches.map(|file| file.ranges.as_ptr()).collect::<Vec<_>>()
    };
    let before = ranges(&searches);
    let edited = input.files(&db)[150];
    edited.set_revision(&mut db, "say other name\n".into());
    assert_eq!(searches.word_locations(&db, input, "name").len(), 300);
    let after = ranges(&searches);
    for (at, (before, after)) in before.iter().zip(&after).enumerate() {
        assert_eq!(before == after, at != 150, "{at}");
    }
    for index in 0..200 {
        searches.word_locations(&db, input, &format!("w{index}"));
    }
    assert_eq!(searches.kept.len(), super::KEPT_SEARCHES);
}

/// `SALP_NAVIGATION_PARITY_DIR=<project> cargo test -p salp_analysis
/// navigation_parity_on_project -- --ignored`
#[test]
#[ignore = "needs a real project"]
fn navigation_parity_on_project() {
    let root = std::path::PathBuf::from(
        std::env::var("SALP_NAVIGATION_PARITY_DIR").expect("SALP_NAVIGATION_PARITY_DIR"),
    );
    let mut files = Vec::new();
    let mut pending = vec![root.clone()];
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy();
            if path.is_dir() {
                if !matches!(name.as_ref(), "node_modules" | ".git" | "target") {
                    pending.push(path);
                }
            } else if let Ok(source) = std::fs::read_to_string(&path) {
                let relative = path.strip_prefix(&root).unwrap().to_string_lossy();
                files.push((relative.replace('\\', "/"), source));
            }
        }
    }
    files.sort();
    let mut db = SalpDatabase::default();
    let mut searches = Searches::default();
    let input = workspace(&mut db, &files);
    let sample = std::env::var("SALP_NAVIGATION_PARITY_SAMPLE")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1009);
    let checked = assert_parity(&mut searches, &db, input, &files, sample);
    eprintln!("{} files, {checked} needles match", files.len());
}
