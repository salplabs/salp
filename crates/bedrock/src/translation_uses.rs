//! Translation keys of `.lang` files nothing is known to use.
//!
//! The game reads many keys on its own, and no list of them is bundled, so
//! only keys that are certainly the project's are checked: those with a
//! namespaced identifier (`item.demo:sword.name`) and those with the
//! project's namespace as a segment (`demo.quest.title`). One is used when
//!
//! - any other project file writes the whole key, or its start as the end of
//!   a string something is appended to (`'demo.quest.' + id`);
//! - the game builds it from the identifier of content the project defines.
//!   Entities, items and blocks come from the index; while a build may add
//!   more of them, their keys count as used. For other kinds of keys
//!   (`biome.demo:void.name`) any file's text counts.

use crate::name_words::{is_separator, is_word, NameWords, WordCounts};
use salp_bedrock_catalog::Names;
use std::sync::Arc;

/// Names the game builds from manifests and `skins.json`.
const PACK_KEYS: &[&str] = &["pack", "skinpack", "skin"];

/// Whether the text of the file at `path` counts as using what it names.
pub(crate) fn names_translations(path: &str) -> bool {
    use crate::project_index::{ends_with_ignore_ascii_case, is_runtime_script, is_script_path};
    // Keys in config.json are in `salp.check.usedElsewhere`, which is no use of them.
    path != "config.json"
        && !ends_with_ignore_ascii_case(path, ".lang")
        && (!is_script_path(path) || is_runtime_script(path))
        && !path.split('/').any(|part| part == "node_modules")
}

/// Content whose translation keys the game builds from its identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ContentKind {
    Entity,
    Item,
    Block,
}

impl ContentKind {
    /// The kind keys starting with `prefix` and an identifier name.
    fn of_prefix(prefix: &str) -> Option<Self> {
        match prefix {
            "entity." | "item.spawn_egg.entity." | "action.hint.exit." => Some(Self::Entity),
            "item." => Some(Self::Item),
            "tile." => Some(Self::Block),
            _ => None,
        }
    }

    /// File types whose `identifier` is content of this kind. A block has an
    /// item, and pack files of one side may stand for the other's.
    pub(crate) fn file_types(self) -> &'static [&'static str] {
        match self {
            Self::Entity => &["entity", "clientEntity"],
            Self::Item => &["item", "clientItem", "attachable", "block"],
            Self::Block => &["block"],
        }
    }
}

impl crate::TypedSymbol {
    /// Translation keys the game derives from this identifier. Use the whole
    /// rename group so references and declarations select the same templates.
    pub fn translation_key_templates<'a>(
        &self,
        catalog: &'a salp_bedrock_catalog::BedrockCatalog,
    ) -> Vec<&'a str> {
        let tables = crate::pack_spider::symbols::group_tables();
        let mut keys = Vec::new();
        for &node in tables.nodes_in_group(self.group) {
            let node = node as usize;
            if &*tables.cache_keys[node] != "identifier" {
                continue;
            }
            let kind = &*tables.file_types[node];
            if let Some(rule) = catalog.duplication(kind) {
                keys.extend(
                    rule.name_key
                        .iter()
                        .chain(&rule.related_name_keys)
                        .map(String::as_str),
                );
            }
            // The game also reads keys outside the feature's display names.
            match kind {
                "entity" => keys.extend([
                    "action.hint.exit.{identifier}",
                    "item.{identifier}_spawn_egg.name",
                ]),
                "item" => keys.extend(["item.{identifier}", "item.{identifier}.name"]),
                _ => {}
            }
        }
        keys.sort_unstable();
        keys.dedup();
        keys
    }
}

/// Identifiers of the content a project defines, by kind; `None` when there
/// may be more than the index holds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ContentIdentifiers {
    pub(crate) entities: Option<Vec<Names>>,
    pub(crate) items: Option<Vec<Names>>,
    pub(crate) blocks: Option<Vec<Names>>,
}

/// What translation keys are looked up in.
pub(crate) struct KeyUses<'a> {
    /// The words of the project's files.
    pub(crate) counts: &'a WordCounts,
    /// Those of build outputs the project's files lack. The next build likely
    /// still names what a stale one did.
    pub(crate) outputs: &'a [Arc<NameWords>],
    pub(crate) content: &'a ContentIdentifiers,
}

impl KeyUses<'_> {
    fn writes(&self, name: &str) -> bool {
        self.counts.writes(name) || self.outputs.iter().any(|text| text.writes(name))
    }

    fn appends_to(&self, prefix: &str) -> bool {
        self.counts.appends_to(prefix) || self.outputs.iter().any(|text| text.appends_to(prefix))
    }

    fn has_prefixes(&self) -> bool {
        self.counts.has_prefixes() || self.outputs.iter().any(|text| text.has_prefixes())
    }
}

/// A key that is certainly the project's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AuthoredKey<'a> {
    key: &'a str,
    /// Where the namespace and its separator end.
    namespace_end: usize,
    /// Where the namespaced identifier starts and where its colon ends, when
    /// the key has one.
    identifier: Option<(usize, usize)>,
}

impl<'a> AuthoredKey<'a> {
    pub(crate) fn new(key: &'a str, namespace: Option<&str>) -> Option<Self> {
        // Text is split into words, so other keys could not be looked up.
        if !key.chars().all(is_word) || PACK_KEYS.contains(&key.split('.').next()?) {
            return None;
        }
        let project_end = namespace
            .filter(|name| !name.is_empty() && *name != "minecraft")
            .and_then(|namespace| {
                let mut start = 0;
                key.split('.').find_map(|segment| {
                    let end = start + segment.len();
                    start = end + 1;
                    (segment == namespace).then_some(start.min(key.len()))
                })
            });
        if let Some(colon) = key.find(':') {
            let start = key[..colon].rfind('.').map_or(0, |dot| dot + 1);
            return (start < colon && &key[start..colon] != "minecraft").then_some(Self {
                key,
                // The project's namespace may come before the identifier.
                namespace_end: project_end.map_or(colon + 1, |end| end.min(colon + 1)),
                identifier: Some((start, colon + 1)),
            });
        }
        // Words without a separator are not kept, so uses of a key that is
        // only the namespace could not be found.
        project_end
            .filter(|_| key.contains('.'))
            .map(|namespace_end| Self {
                key,
                namespace_end,
                identifier: None,
            })
    }

    pub(crate) fn used(self, uses: &KeyUses<'_>) -> bool {
        // Check O(log N) content-identifier tables before scanning text chunks:
        // most authored keys (`entity.*`, `item.*`, `tile.*`) resolve here in one lookup.
        if let Some((start, colon_end)) = self.identifier {
            if ContentKind::of_prefix(&self.key[..start]).is_some()
                && self.names_content(start, colon_end, uses)
            {
                return true;
            }
        }
        if uses.writes(self.key) {
            return true;
        }
        if uses.has_prefixes()
            && self
                .starts(0, self.namespace_end)
                .any(|prefix| uses.appends_to(prefix))
        {
            return true;
        }
        self.identifier.is_some_and(|(start, colon_end)| {
            ContentKind::of_prefix(&self.key[..start]).is_none()
                && self.names_content(start, colon_end, uses)
        })
    }

    /// Whether the key's identifier, from `start` and with its namespace up to
    /// `colon_end`, is of defined content.
    fn names_content(self, start: usize, colon_end: usize, uses: &KeyUses<'_>) -> bool {
        // What follows the identifier starts at some dot, or nothing does.
        let mut identifiers = self.key[colon_end..]
            .match_indices('.')
            .map(|(dot, _)| &self.key[start..colon_end + dot])
            .chain([&self.key[start..]]);
        let content = uses.content;
        let defined = |tables: &Option<Vec<Names>>, name: &str| {
            tables
                .as_ref()
                .is_none_or(|tables| tables.iter().any(|names| names.contains(name)))
        };
        match ContentKind::of_prefix(&self.key[..start]) {
            Some(ContentKind::Entity) => identifiers.any(|name| defined(&content.entities, name)),
            Some(ContentKind::Block) => identifiers.any(|name| defined(&content.blocks, name)),
            Some(ContentKind::Item) => identifiers.any(|name| {
                // The game adds `<entity>_spawn_egg` items.
                defined(&content.items, name)
                    || name
                        .strip_suffix("_spawn_egg")
                        .is_some_and(|entity| defined(&content.entities, entity))
            }),
            None => {
                identifiers.any(|name| uses.writes(name))
                    || (uses.has_prefixes()
                        && self
                            .starts(start, colon_end)
                            .any(|prefix| uses.appends_to(prefix)))
            }
        }
    }

    /// Beginnings of the key from `from` that end in a separator, at
    /// `namespace_end` or later: less (`item.`) says nothing about this key.
    fn starts(self, from: usize, namespace_end: usize) -> impl Iterator<Item = &'a str> {
        self.key
            .char_indices()
            .filter(move |(at, c)| at + 1 >= namespace_end && is_separator(*c))
            .map(move |(at, _)| &self.key[from..=at])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::name_words::Named;

    /// Whether `key` is used by `text` in a project that defines one entity,
    /// item and block.
    fn used(key: &str, text: &str) -> bool {
        let names = |name| Some(vec![[name].into_iter().collect()]);
        used_with(
            key,
            text,
            &ContentIdentifiers {
                entities: names("demo:cow"),
                items: names("demo:sword"),
                blocks: names("demo:lamp"),
            },
        )
    }

    fn used_with(key: &str, text: &str, content: &ContentIdentifiers) -> bool {
        let key = AuthoredKey::new(key, Some("demo")).unwrap_or_else(|| panic!("{key} is checked"));
        let mut counts = WordCounts::new(Named::Translations);
        counts.change(None, Some(&text.into()));
        let none = WordCounts::new(Named::Translations);
        let used = |counts, outputs: &[Arc<NameWords>]| {
            key.used(&KeyUses {
                counts,
                outputs,
                content,
            })
        };
        // A stale output's words count like those of a project file.
        let by_file = used(&counts, &[]);
        assert_eq!(by_file, used(&none, &[Arc::new(NameWords::of(text))]));
        by_file
    }

    #[test]
    fn only_keys_of_the_project_are_checked() {
        for key in [
            "item.apple.name",
            "tile.minecraft:stone.name",
            "pack.demo.name",
            "skin.demo.steve",
            "options.demonstration",
            "demo.quest title",
            "demo",
        ] {
            assert_eq!(AuthoredKey::new(key, Some("demo")), None, "{key}");
        }
        assert_eq!(AuthoredKey::new("demo.title", None), None);
        assert!(AuthoredKey::new("item.other:sword", None).is_some());
    }

    #[test]
    fn identifiers_must_be_of_defined_content_of_the_kind() {
        for key in [
            "entity.demo:cow.name",
            "item.spawn_egg.entity.demo:cow.name",
            "item.demo:cow_spawn_egg.name",
            "action.hint.exit.demo:cow",
            "item.demo:sword",
            "item.demo:sword.name",
            "tile.demo:lamp.name",
        ] {
            assert!(used(key, ""), "{key}");
        }
        for key in [
            "entity.demo:sword.name",
            "tile.demo:sword.name",
            "item.demo:gone.name",
            "item.demo:gone_spawn_egg.name",
        ] {
            // A leftover mention, or a dynamic property, defines nothing.
            let text = "give @s demo:gone; 'demo:' + name; demo:sword";
            assert!(!used(key, text), "{key}");
        }
    }

    #[test]
    fn content_the_index_may_miss_uses_its_keys() {
        let content = ContentIdentifiers {
            entities: None,
            ..ContentIdentifiers::default()
        };
        assert!(used_with("entity.demo:gone.name", "", &content));
        let content = ContentIdentifiers {
            items: Some(Vec::new()),
            ..content
        };
        assert!(!used_with("item.demo:gone.name", "", &content));
        assert!(used_with("item.demo:gone_spawn_egg.name", "", &content));
    }

    #[test]
    fn whole_keys_appended_strings_and_other_identifiers_are_uses() {
        for (key, text) in [
            ("demo.title", r#"{"text":"%demo.title"}"#),
            ("quest.demo", r#"{"translate":"quest.demo"}"#),
            ("item.demo:gone.name", r#""item.demo:gone.name""#),
            ("demo:group.name.tools", r#""demo:group.name.tools""#),
            ("biome.demo:void.name", r#""identifier":"demo:void""#),
            ("biome.demo:red_void.name", "`demo:${color}_void`"),
            ("demo.quest.one", "const key = 'demo.quest.' + id"),
            ("demo.quest.stage:one", "'demo.quest.' + id"),
            ("demo.quest_one", "`demo.quest_${id}`"),
            ("item.demo:gone.name", "'item.demo:' + id + '.name'"),
        ] {
            assert!(used(key, text), "{key} in {text}");
        }
        for (key, text) in [
            ("demo.title", r#""demo.title.long" "demo.titles""#),
            ("biome.demo:void.name", r#""demo:voids" "other:void""#),
            ("item.demo:gone.name", "'item.' + id + '.name'"),
            ("demo.quest.one", "'demo.quests.' + id"),
            ("demo.quest.stage:one", "'demo.quests.' + id"),
        ] {
            assert!(!used(key, text), "{key} in {text}");
        }
    }
}
