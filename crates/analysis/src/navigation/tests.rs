use std::collections::{BTreeMap, BTreeSet};

use lsp_types::{Location, Uri};
use salp_text::LineIndex;

use super::{translation_locations, word_locations};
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

fn workspace(
    db: &mut crate::queries::IndexInputs,
    files: &[(String, String)],
) -> ProjectWorkspaceInput {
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
            word_locations(db, input, word),
            concat(&indices, |index| index.words.get(*word)),
            "word {word:?}"
        );
        checked += 1;
    }
    for key in keys.iter().step_by(sample) {
        assert_eq!(
            translation_locations(db, input, key),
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
    let files = corpus();
    let input = workspace(db.write(), &files);
    assert!(assert_parity(&db, input, &files, 1) > 50);
    // Spot checks that the corpus exercises the interesting paths.
    assert_eq!(translation_locations(&db, input, "shared").len(), 7);
    assert_eq!(word_locations(&db, input, "demo:zombie").len(), 7);
    assert!(word_locations(&db, input, "demo").is_empty());
    // A Unicode escape is part of the decoded translation, not a raw word.
    assert!(word_locations(&db, input, "u0073hared").is_empty());
    let literal = workspace(
        db.write(),
        &[("BP/literal.json".into(), r#"{"key":"\\u0073hared"}"#.into())],
    );
    assert_eq!(word_locations(&db, literal, "u0073hared").len(), 1);
}

#[test]
fn search_first_lookups_follow_file_changes() {
    let mut db = SalpDatabase::default();
    let mut files = corpus();
    files.extend((0..150).map(|index| {
        (
            format!("BP/functions/gen/f{index}.mcfunction"),
            format!("say demo:zombie shared\nfunction gen/f{}\n", index % 7),
        )
    }));
    let input = workspace(db.write(), &files);
    assert_eq!(word_locations(&db, input, "demo:zombie").len(), 157);
    assert_eq!(translation_locations(&db, input, "renamed"), Vec::new());
    let file = input.files(&db)[0];
    files[0].1 = "renamed=First\nshared=Again\n".into();
    file.set_revision(db.write(), files[0].1.as_str().into());
    assert_eq!(translation_locations(&db, input, "renamed").len(), 1);
    assert_parity(&db, input, &files, 1);
    let last = *input.files(&db).last().unwrap();
    files.last_mut().unwrap().1 = "say demo:zombie demo:zombie\n".into();
    last.set_revision(db.write(), files.last().unwrap().1.as_str().into());
    assert_eq!(word_locations(&db, input, "demo:zombie").len(), 157);
    assert_parity(&db, input, &files, 1);

    // A file that joins ahead of the others, one that leaves, and one that
    // comes back changed while it was away.
    let mut handles = input.files(&db).clone();
    let gone = (handles.remove(3), files.remove(3));
    let joined = ("BP/a.json".to_owned(), r#"{"k":"shared"}"#.to_owned());
    handles.insert(
        0,
        SourceFile::new(
            db.write(),
            joined.0.clone(),
            joined.1.as_str().into(),
            false,
        ),
    );
    files.insert(0, joined);
    input.set_files(db.write(), handles.clone());
    assert_parity(&db, input, &files, 1);
    gone.0
        .set_revision(db.write(), "{\"k\":\"shared demo:zombie\"}".into());
    assert_parity(&db, input, &files, 1);
    handles.insert(2, gone.0);
    files.insert(2, (gone.1 .0, "{\"k\":\"shared demo:zombie\"}".into()));
    input.set_files(db.write(), handles.clone());
    assert_parity(&db, input, &files, 1);

    // The input stays in the list under another path.
    handles[0].set_path(db.write(), "BP/a.txt".into());
    files[0].0 = "BP/a.txt".into();
    assert_parity(&db, input, &files, 1);

    handles.truncate(1);
    files.truncate(1);
    input.set_files(db.write(), handles);
    assert_parity(&db, input, &files, 1);
}

/// Strings that spell their characters in every way JSON has, in enough
/// files for a parallel search.
#[test]
fn escaped_keys_are_found_in_file_order_and_leave_no_parse() {
    let mut seed = 11_u64;
    let mut next = |limit: u64| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (seed >> 33) % limit
    };
    let keys = [
        "tile.a/b.name",
        "say \"hi\"",
        "back\\slash",
        "two\nlines\ttab",
        "\u{8}\u{c}\r",
        "é.name",
        "😀.name",
        "plain.key",
        "bad\u{FFFD}",
        "n",
        "u0061",
        "",
    ];
    let mut files = corpus();
    files.extend((0..4_300).map(|index| {
        let mut text = String::from("{ // a \\ comment \\\"\n /* \\*/");
        for item in 0..3 {
            text += &format!("\"k{item}\": \"");
            for c in keys[next(keys.len() as u64) as usize].chars() {
                let short = match c {
                    '"' => Some('"'),
                    '\\' => Some('\\'),
                    '/' => Some('/'),
                    '\u{8}' => Some('b'),
                    '\u{c}' => Some('f'),
                    '\n' => Some('n'),
                    '\r' => Some('r'),
                    '\t' => Some('t'),
                    _ => None,
                };
                match (next(4), short) {
                    (0, _) => {
                        for unit in c.encode_utf16(&mut [0; 2]) {
                            text += &format!("\\u{unit:04x}");
                        }
                    }
                    (1, _) if c == char::REPLACEMENT_CHARACTER => text += "\\u+061",
                    (2, _) if c == char::REPLACEMENT_CHARACTER => text += "\\q",
                    (1, None) | (2, None) | (3, None) => text.push(c),
                    (1, Some('/')) => text.push('/'),
                    (_, Some(short)) => text.extend(['\\', short]),
                    _ => unreachable!(),
                }
            }
            text += if item == 2 { "\"" } else { "\", " };
        }
        text += if index % 9 == 0 { "" } else { "}" };
        (format!("BP/items/{index:04}.json"), text)
    }));
    let mut db = SalpDatabase::default();
    let input = workspace(db.write(), &files);
    let indices = eager(&files);
    for key in keys {
        // Every file's parse, without a check of its text first.
        let expected = files
            .iter()
            .zip(&indices)
            .flat_map(|((path, source), index)| {
                let uri = join_workspace_uri(ROOT, path);
                if Language::detect(&uri, "") != Language::Json {
                    return index
                        .translation_references
                        .get(key)
                        .cloned()
                        .unwrap_or_default();
                }
                let matcher = super::TranslationMatcher {
                    key,
                    finder: memchr::memmem::Finder::new(key),
                    escapes: 0,
                };
                let ranges =
                    matcher.json_ranges(source, &salp_json::JsonDocument::parse(source.as_str()));
                let uri = uri.parse::<Uri>().unwrap();
                ranges
                    .into_iter()
                    .map(|range| Location::new(uri.clone(), range))
                    .collect()
            });
        let expected = expected.collect::<Vec<_>>();
        assert!(
            expected.len() > 200 || key == "u0061",
            "{key:?}: {}",
            expected.len()
        );
        assert_eq!(translation_locations(&db, input, key), expected, "{key:?}");
    }
    for word in ["plain.key", "demo:zombie", "k1"] {
        let expected = concat(&indices, |index| index.words.get(word));
        assert_eq!(word_locations(&db, input, word), expected, "{word:?}");
    }
    assert_eq!(parses_held(&db, input), 0);
}

#[test]
fn a_layer_leaves_no_parse_of_closed_files() {
    let files = [
        ("RP/blocks.json", r#"{"demo:a":{"textures":"a"}}"#),
        ("RP/models/a.geo.json", r#"{"minecraft:geometry":[]}"#),
    ];
    let mut analysis = crate::Analysis::try_new().unwrap();
    analysis
        .install_project(crate::tests::test_snapshot(ROOT, &files))
        .unwrap();
    analysis.pack_layer().unwrap();
    let input = analysis.project.as_ref().unwrap().input;
    assert_eq!(parses_held(&analysis.db, input), 0);
}

/// How many files the database keeps a parse of.
fn parses_held(db: &SalpDatabase, input: ProjectWorkspaceInput) -> usize {
    let files = input.files(db).iter();
    let held = files.filter(|file| {
        let read = || salp_source::json_read(db, **file);
        std::sync::Arc::ptr_eq(&read(), &read())
    });
    held.count()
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
    let input = workspace(db.write(), &files);
    let sample = std::env::var("SALP_NAVIGATION_PARITY_SAMPLE")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1009);
    let checked = assert_parity(&db, input, &files, sample);
    eprintln!("{} files, {checked} needles match", files.len());
}

/// `cargo test-crate salp_analysis --lib project_search_cost -- --ignored --nocapture`
#[test]
#[ignore = "prints timings"]
fn project_search_cost() {
    for count in [3_000usize, 16_384] {
        // About 2 KB each: one in five has escapes that no key contains, one
        // in fifty a colour code, and one in a hundred names the entity.
        let files = (0..count)
            .map(|index| {
                let text = match index {
                    _ if index % 50 == 0 => r"\u00a7lBold\u00a7r",
                    _ if index % 5 == 0 => r#"say \"hi\"\nnext"#,
                    _ => "plain",
                };
                let name = if index % 100 == 0 { "demo:needle" } else { "demo:other" };
                let rows = (0..24)
                    .map(|row| format!("    \"component_{row}\": {{ \"value\": {row}, \"text\": \"{text}\" }},\n"))
                    .collect::<String>();
                (
                    format!("BP/entities/{:03}/e{index}.json", index / 100),
                    format!("{{\n{rows}    \"id\": \"{name}\",\n    \"label\": \"entity.{index}.name\"\n}}\n"),
                )
            })
            .collect::<Vec<_>>();
        let mut db = SalpDatabase::default();
        let input = workspace(db.write(), &files);
        let bytes = files.iter().map(|(_, text)| text.len()).sum::<usize>();
        let best = |search: &mut dyn FnMut(usize)| {
            let mut times = (0..15)
                .map(|round| {
                    let start = std::time::Instant::now();
                    search(round);
                    start.elapsed().as_secs_f64() * 1e3
                })
                .collect::<Vec<_>>();
            let first = times[0];
            times.sort_by(f64::total_cmp);
            (first, times[0])
        };
        let word = best(&mut |round| {
            word_locations(&db, input, &format!("demo:absent{round}"));
        });
        let found = best(&mut |_| {
            assert_eq!(
                word_locations(&db, input, "demo:needle").len(),
                count.div_ceil(100)
            );
        });
        let repeat = best(&mut |_| {
            word_locations(&db, input, "demo:needle");
        });
        let key = best(&mut |round| {
            let key = format!("entity.{}.name", round * 100 + 1);
            assert_eq!(translation_locations(&db, input, &key).len(), 1);
        });
        let held = parses_held(&db, input);
        eprintln!(
            "{count} files, {bytes} bytes; ms (first, best): absent word {word:.3?}, \
             word {found:.3?}, same word again {repeat:.3?}, key {key:.3?}; {held} parses held"
        );
    }
}
