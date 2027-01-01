//! Labels on packs that a game loads, so it shows development packs apart
//! from the release packs: "My Pack" becomes "My Pack [dev]", and its icon
//! says so too. An exported world's title gets one as well.

use salp_bedrock_formats::nbt::{read_level_dat, write_level_dat, NbtTag};

use std::collections::BTreeMap;

use crate::ArchiveFiles;

/// The names an export actually labeled, by file and translation key occurrence.
/// Files with a single name use the empty key.
pub type LabeledNames = BTreeMap<String, BTreeMap<String, String>>;

const MANIFEST: &str = "manifest.json";
const ICON: &str = "pack_icon.png";
const LEVEL_DAT: &str = "level.dat";
const LEVEL_NAME: &str = "levelname.txt";

/// A pack's label and where its name lives. The manifest and language files
/// decide that together: a name the language files define is a key looked up
/// there, any other is the name itself. Labeling a file twice changes nothing.
pub struct PackLabel<'a> {
    label: &'a str,
    suffix: String,
    /// The language key the manifest names, if it names one.
    key: Option<String>,
}

impl<'a> PackLabel<'a> {
    /// The label for a pack with this `manifest` and these language files.
    pub fn new<'f>(
        label: &'a str,
        manifest: Option<&[u8]>,
        langs: impl IntoIterator<Item = &'f [u8]>,
    ) -> Self {
        let name = manifest
            .and_then(pack_manifest)
            .and_then(|manifest| manifest["header"]["name"].as_str().map(str::to_owned));
        Self {
            label,
            suffix: suffix(label),
            key: name.filter(|name| {
                langs
                    .into_iter()
                    .any(|lang| std::str::from_utf8(lang).is_ok_and(|text| defines(text, name)))
            }),
        }
    }

    /// `inside`, a file of the pack, with the label; `None` when it stays as it is.
    pub fn file(&self, inside: &str, bytes: &[u8]) -> Option<Vec<u8>> {
        self.edit(inside, bytes, |_, name| self.rename(name))
    }

    fn edit(
        &self,
        inside: &str,
        bytes: &[u8],
        mut change: impl FnMut(&str, &str) -> Option<String>,
    ) -> Option<Vec<u8>> {
        match inside {
            MANIFEST => self.manifest(bytes, |name| change("", name)),
            ICON => crate::icon::label_icon(bytes, self.label),
            lang if is_lang(lang) => self.lang(bytes, change),
            _ => None,
        }
    }

    fn rename(&self, name: &str) -> Option<String> {
        (!name.ends_with(&self.suffix)).then(|| format!("{name}{}", self.suffix))
    }

    /// `manifest` with the label after its name, unless its name is a language
    /// key, already labeled, or no pack's.
    fn manifest(
        &self,
        manifest: &[u8],
        change: impl FnOnce(&str) -> Option<String>,
    ) -> Option<Vec<u8>> {
        if self.key.is_some() {
            return None;
        }
        let mut manifest = pack_manifest(manifest)?;
        let name = change(manifest["header"]["name"].as_str()?)?;
        manifest["header"]["name"] = name.into();
        serde_json::to_vec_pretty(&manifest).ok()
    }

    /// `lang` with the label after `pack.name` and the key the manifest names.
    fn lang(
        &self,
        lang: &[u8],
        mut change: impl FnMut(&str, &str) -> Option<String>,
    ) -> Option<Vec<u8>> {
        let text = std::str::from_utf8(lang).ok()?;
        let mut labeled = String::new();
        let mut copied = 0;
        let is_title = |key: &str| key == "pack.name" || self.key.as_deref() == Some(key);
        // A translation's spelling and comment survive branding. Count
        // repeated definitions together only when those also match.
        let mut occurrences = BTreeMap::new();
        let mut fields = Vec::new();
        let mut start = 0;
        for line in text.split_inclusive('\n') {
            let at = start;
            start += line.len();
            let Some((key, value)) = translation(line) else {
                continue;
            };
            if !is_title(key) {
                continue;
            }
            let value_start = at + line.len() - value.len();
            // The byte-order mark belongs to the file, not its first key.
            let prefix = text[at..value_start].trim_start_matches('\u{feff}');
            let value = value.trim_end_matches(['\r', '\n']);
            let value_end = value.find("\t#").unwrap_or(value.len());
            let (name, comment) = value.split_at(value_end);
            let occurrence = occurrences.entry((prefix, comment)).or_insert(0);
            *occurrence += 1;
            fields.push((value_start, prefix, comment, *occurrence, name));
        }
        for (value_start, prefix, comment, occurrence, value) in fields {
            let total = occurrences[&(prefix, comment)];
            let field = format!("{occurrence}/{total}:{prefix}{comment}");
            let Some(name) = change(&field, value) else {
                continue;
            };
            labeled.push_str(&text[copied..value_start]);
            labeled.push_str(&name);
            copied = value_start + value.len();
        }
        (copied > 0).then(|| {
            labeled.push_str(&text[copied..]);
            labeled.into_bytes()
        })
    }
}

/// What a label adds to a name.
fn suffix(label: &str) -> String {
    format!(" [{label}]")
}

/// Label the title of the world at the top of `files`, if there is one.
/// Returns the names that changed.
pub fn brand_world(files: &mut ArchiveFiles, label: &str) -> LabeledNames {
    let suffix = suffix(label);
    let mut names = LabeledNames::new();
    retitle_world(files, |path, title| {
        if title.is_empty() || title.ends_with(&suffix) {
            return None;
        }
        let name = format!("{title}{suffix}");
        names
            .entry(path.to_owned())
            .or_default()
            .insert(String::new(), name.clone());
        Some(name)
    });
    names
}

/// A name changed since export or already labeled by the author stays as it is.
fn original_name(
    names: &LabeledNames,
    path: &str,
    key: &str,
    name: &str,
    suffix: &str,
) -> Option<String> {
    if names.get(path)?.get(key)? != name {
        return None;
    }
    name.strip_suffix(suffix).map(str::to_owned)
}

pub(crate) fn unbrand_world(files: &mut ArchiveFiles, label: &str, names: &LabeledNames) {
    let suffix = suffix(label);
    retitle_world(files, |path, title| {
        original_name(names, path, "", title, &suffix)
    });
}

/// Take the export's label off the names it changed in the template.
pub(crate) fn unbrand_template(files: &mut ArchiveFiles, label: &str, names: &LabeledNames) {
    let langs = files.iter().filter(|(path, _)| is_lang(path));
    let pack = PackLabel::new(
        label,
        files.get(MANIFEST).map(Vec::as_slice),
        langs.map(|(_, bytes)| bytes.as_slice()),
    );
    for (path, bytes) in files.iter_mut().filter(|(path, _)| names_pack(path)) {
        if let Some(bare) = pack.edit(path, bytes, |key, name| {
            original_name(names, path, key, name, &pack.suffix)
        }) {
            *bytes = bare;
        }
    }
}

/// Change the title in both files that hold it. One that is missing or can't
/// be read stays as it is, as does a title `change` returns `None` for.
fn retitle_world(files: &mut ArchiveFiles, mut change: impl FnMut(&str, &str) -> Option<String>) {
    if let Some(bytes) = files.get_mut(LEVEL_NAME) {
        let changed = std::str::from_utf8(bytes).ok().and_then(|text| {
            let line = text.lines().next()?;
            let title = line.trim_end();
            Some(change(LEVEL_NAME, title)? + &text[title.len()..])
        });
        if let Some(changed) = changed {
            *bytes = changed.into_bytes();
        }
    }
    if let Some(bytes) = files.get_mut(LEVEL_DAT) {
        let changed = read_level_dat(bytes).ok().and_then(|(version, mut root)| {
            let title = root.get_mut("LevelName")?;
            *title = NbtTag::String(change(LEVEL_DAT, title.as_str()?.trim_end())?);
            write_level_dat(version, &root).ok()
        });
        if let Some(changed) = changed {
            *bytes = changed;
        }
    }
}

/// Label every pack in `files`: its name, `pack.name` in its language files
/// and its icon. Returns the names changed at the top of `files`, for example
/// those belonging to a world template.
pub fn brand_files(files: &mut ArchiveFiles, label: &str) -> LabeledNames {
    let mut named_top = LabeledNames::new();
    // Pack folders: ones with a pack's manifest, and ones with language files.
    let roots = files
        .iter()
        .filter_map(|(path, bytes)| {
            if let Some(root) = path.strip_suffix(MANIFEST) {
                let packs = root.is_empty() || root.ends_with('/');
                return (packs && pack_manifest(bytes).is_some()).then_some(root);
            }
            let (root, _) = path.rsplit_once("texts/")?;
            ((root.is_empty() || root.ends_with('/')) && is_lang(&path[root.len()..]))
                .then_some(root)
        })
        .map(str::to_owned)
        .collect::<std::collections::BTreeSet<_>>();
    for root in roots {
        let manifest = files.get(&format!("{root}{MANIFEST}"));
        let langs = files
            .iter()
            .filter(|(path, _)| path.strip_prefix(&root).is_some_and(is_lang));
        let pack = PackLabel::new(
            label,
            manifest.map(Vec::as_slice),
            langs.map(|(_, bytes)| bytes.as_slice()),
        );
        let is_pack = manifest.is_some_and(|bytes| pack_manifest(bytes).is_some());
        let labeled = files
            .iter()
            .filter_map(|(path, bytes)| {
                let inside = path.strip_prefix(&root)?;
                // An image beside language files alone is no pack's icon.
                let labels = is_pack || inside != ICON;
                let changed = pack.edit(inside, bytes, |key, name| {
                    let labeled = pack.rename(name)?;
                    if root.is_empty() {
                        named_top
                            .entry(path.clone())
                            .or_default()
                            .insert(key.to_owned(), labeled.clone());
                    }
                    Some(labeled)
                })?;
                labels.then(|| (path.clone(), changed))
            })
            .collect::<Vec<_>>();
        files.extend(labeled);
    }
    named_top
}

/// Whether the pack's name can live in `inside`, a path inside a pack folder.
pub fn names_pack(inside: &str) -> bool {
    inside == MANIFEST || is_lang(inside)
}

/// Whether `inside`, a path inside a pack folder, is one of its language files.
pub(crate) fn is_lang(inside: &str) -> bool {
    inside
        .strip_prefix("texts/")
        .is_some_and(|file| file.ends_with(".lang") && !file.contains('/'))
}

/// A pack's manifest: a `header` with a UUID. Other files named so are data.
fn pack_manifest(bytes: &[u8]) -> Option<serde_json::Value> {
    crate::parse_manifest_value(bytes)
        .ok()
        .filter(|manifest| manifest["header"]["uuid"].is_string())
}

/// Whether a line of the language file `text` gives `key` a value.
fn defines(text: &str, key: &str) -> bool {
    text.lines()
        .filter_map(translation)
        .any(|(name, _)| name == key)
}

/// What the language file `text` shows for `key`.
pub fn translated<'t>(text: &'t str, key: &str) -> Option<&'t str> {
    let (_, value) = text
        .lines()
        .filter_map(translation)
        .find(|(name, _)| *name == key)?;
    let name = value.split("\t#").next().unwrap_or(value).trim();
    (!name.is_empty()).then_some(name)
}

fn translation(line: &str) -> Option<(&str, &str)> {
    let (key, value) = line.split_once('=')?;
    let key = key.trim_start_matches('\u{feff}').trim();
    (!key.is_empty() && !key.starts_with('#') && !key.starts_with("//")).then_some((key, value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_comments_cannot_turn_a_literal_title_into_a_key() {
        let manifest = br##"{"header":{"uuid":"x","name":"#1"}}"##;
        let label = PackLabel::new("dev", Some(manifest), [b"#1 = a comment\n".as_slice()]);
        let branded = label.file(MANIFEST, manifest).unwrap();
        assert_eq!(
            pack_manifest(&branded).unwrap()["header"]["name"],
            "#1 [dev]"
        );
    }

    #[test]
    fn whitespace_before_an_equals_sign_does_not_change_a_translation_key() {
        let manifest = br#"{"header":{"uuid":"x","name":"pack.name"}}"#;
        let mut files = ArchiveFiles::from([
            (MANIFEST.to_owned(), manifest.to_vec()),
            (
                "texts/en_US.lang".into(),
                b"pack.name =My World\r\n".to_vec(),
            ),
        ]);
        brand_files(&mut files, "dev");
        assert_eq!(files[MANIFEST], manifest);
        assert_eq!(files["texts/en_US.lang"], b"pack.name =My World [dev]\r\n");
    }

    #[test]
    fn brands_manifest_and_language_pack_names_once() {
        let mut files = ArchiveFiles::from([
            (
                "BP/manifest.json".to_owned(),
                br#"{"header":{"name":"Mobs","uuid":"x"}}"#.to_vec(),
            ),
            (
                "RP/texts/en_US.lang".to_owned(),
                b"pack.name=Mobs\r\npack.description=All mobs\n".to_vec(),
            ),
            (
                "BP/entities/pig.json".to_owned(),
                b"{\"name\":\"Pig\"}".to_vec(),
            ),
        ]);
        brand_files(&mut files, "dev");
        brand_files(&mut files, "dev");
        let manifest: serde_json::Value =
            serde_json::from_slice(&files["BP/manifest.json"]).unwrap();
        assert_eq!(manifest["header"]["name"], "Mobs [dev]");
        assert_eq!(
            files["RP/texts/en_US.lang"],
            b"pack.name=Mobs [dev]\r\npack.description=All mobs\n"
        );
        assert_eq!(files["BP/entities/pig.json"], b"{\"name\":\"Pig\"}");
    }

    #[test]
    fn a_world_title_takes_the_label_once_and_gives_it_back() {
        let level = |name: &str| {
            let root = [
                ("LevelName".to_owned(), NbtTag::String(name.into())),
                ("RandomSeed".to_owned(), NbtTag::Long(7)),
            ];
            write_level_dat(10, &root.into()).unwrap()
        };
        let source = ArchiveFiles::from([
            (LEVEL_NAME.to_owned(), b"My World\r\n".to_vec()),
            (LEVEL_DAT.to_owned(), level("My World")),
        ]);
        let mut files = source.clone();
        let names = brand_world(&mut files, "PR 42");
        assert!(!names.is_empty());
        assert!(brand_world(&mut files, "PR 42").is_empty());
        assert_eq!(files[LEVEL_NAME], b"My World [PR 42]\r\n");
        assert_eq!(files[LEVEL_DAT], level("My World [PR 42]"));
        unbrand_world(&mut files, "dev", &names);
        assert_eq!(files[LEVEL_NAME], b"My World [PR 42]\r\n");
        unbrand_world(&mut files, "PR 42", &names);
        assert_eq!(files, source);
    }

    #[test]
    fn a_template_gives_its_label_back() {
        for (name, lang) in [
            ("pack.name", "pack.name=My World\r\n"),
            ("My World", "a=b\n"),
        ] {
            let manifest = serde_json::json!({"header": {"name": name, "uuid": "x"}});
            let source = ArchiveFiles::from([
                (
                    MANIFEST.to_owned(),
                    serde_json::to_vec_pretty(&manifest).unwrap(),
                ),
                ("texts/en_US.lang".to_owned(), lang.as_bytes().to_vec()),
            ]);
            let mut files = source.clone();
            let names = brand_files(&mut files, "dev");
            assert!(!names.is_empty());
            assert_ne!(files, source);
            assert!(brand_files(&mut files, "dev").is_empty());
            unbrand_template(&mut files, "dev", &names);
            assert_eq!(files, source);
        }
    }

    #[test]
    fn world_files_without_a_readable_title_stay_as_they_are() {
        let source = ArchiveFiles::from([
            (LEVEL_NAME.to_owned(), b"\n".to_vec()),
            (LEVEL_DAT.to_owned(), b"not a level".to_vec()),
        ]);
        let mut files = source.clone();
        brand_world(&mut files, "dev");
        assert_eq!(files, source);
    }

    #[test]
    fn every_labeled_pack_with_an_icon_shows_the_label_on_it() {
        let icon = include_bytes!("../../../apps/desktop/src-tauri/icons/64x64.png");
        let manifest = br#"{"header":{"name":"Mobs","uuid":"x"}}"#;
        let mut files = ArchiveFiles::from([
            ("BP/manifest.json".to_owned(), manifest.to_vec()),
            ("BP/pack_icon.png".to_owned(), icon.to_vec()),
            ("RP/manifest.json".to_owned(), manifest.to_vec()),
            // Not a pack's icon.
            ("RP/textures/pack_icon.png".to_owned(), icon.to_vec()),
        ]);
        brand_files(&mut files, "dev");
        assert!(files["BP/pack_icon.png"] != icon);
        assert!(files["RP/textures/pack_icon.png"] == icon);
        assert!(!files.contains_key("RP/pack_icon.png"));
    }

    #[test]
    fn language_keys_bom_lines_and_comments_keep_working() {
        let mut files = ArchiveFiles::from([
            (
                "RP/manifest.json".to_owned(),
                br#"{"header":{"name":"pack.name","uuid":"x"}}"#.to_vec(),
            ),
            (
                "RP/texts/en_US.lang".to_owned(),
                "\u{feff}pack.name=Mobs\t## title\n".as_bytes().to_vec(),
            ),
        ]);
        brand_files(&mut files, "dev");
        let manifest: serde_json::Value =
            serde_json::from_slice(&files["RP/manifest.json"]).unwrap();
        assert_eq!(manifest["header"]["name"], "pack.name");
        assert_eq!(
            std::str::from_utf8(&files["RP/texts/en_US.lang"]).unwrap(),
            "\u{feff}pack.name=Mobs [dev]\t## title\n"
        );
    }

    #[test]
    fn names_are_keys_only_where_language_files_define_them() {
        let mut files = ArchiveFiles::from([
            (
                "BP/manifest.json".to_owned(),
                br#"{"header":{"name":"Mobs_v1.2","uuid":"a"}}"#.to_vec(),
            ),
            (
                "RP/manifest.json".to_owned(),
                br#"{"header":{"name":"pack.title","uuid":"b"}}"#.to_vec(),
            ),
            (
                "RP/texts/en_US.lang".to_owned(),
                b"pack.title=Mob Art\n".to_vec(),
            ),
            // Tool data that happens to share the name isn't a pack manifest.
            (
                "RP/textures/ui/manifest.json".to_owned(),
                b"not json".to_vec(),
            ),
        ]);
        brand_files(&mut files, "dev");
        let name = |path: &str| {
            serde_json::from_slice::<serde_json::Value>(&files[path]).unwrap()["header"]["name"]
                .clone()
        };
        assert_eq!(name("BP/manifest.json"), "Mobs_v1.2 [dev]");
        assert_eq!(name("RP/manifest.json"), "pack.title");
        assert_eq!(files["RP/texts/en_US.lang"], b"pack.title=Mob Art [dev]\n");
        assert_eq!(files["RP/textures/ui/manifest.json"], b"not json");
    }
}
