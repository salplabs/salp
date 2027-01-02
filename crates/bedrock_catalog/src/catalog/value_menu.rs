//! The values a menu offers, ranked where they are stored.
//!
//! A walk over the schemas of a value only notes where their values are. Large
//! `enum`s carry an index in text order from the bundle compiler, and project
//! reference sets are sorted, so a page reads each of them as a sorted run,
//! keeps no more of it than the page has room for, and copies text only for
//! the values it returns. Nothing outlives the request.

use super::menus::lists_choices;
use super::*;
use crate::schema_ir::NodeId;
use salp_json::FuzzyQuery;
use std::cmp::Ordering;

/// Values some schemas offer, borrowed from them and the project's sets.
#[derive(Default)]
pub(super) struct ValueMenu<'s> {
    sources: Vec<Source<'s>>,
    /// Values that are no strings, each once.
    literals: Vec<Literal<'s>>,
    literal_index: ValueIndex,
    /// Nodes read already, by document: they would add nothing.
    walked: salp_syntax::FastSet<(usize, NodeId)>,
    description: Option<&'s str>,
    types: BTreeSet<&'s str>,
    /// Where the sources of the schema being read start.
    schema_start: usize,
}

/// Where one or more values are, in the order schemas offer them.
enum Source<'s> {
    Text {
        text: &'s str,
        description: Option<Schema<'s>>,
    },
    /// An entry of [`ValueMenu::literals`].
    Literal(u32),
    /// Strings with an index in text order.
    Enum(EnumValues<'s>),
    /// A project reference set: sorted, without repetition.
    Names {
        values: crate::Names,
        descriptions: ReferenceDescriptions,
    },
    /// Other names of the project, sorted.
    Others(&'s [String]),
}

struct Literal<'s> {
    value: Schema<'s>,
    description: Option<Schema<'s>>,
    display: String,
}

/// How many values a menu shows at once. Editors ask again while more fit.
pub const MENU_PAGE: usize = 512;

/// A menu includes names local to the command. Resolve looks up one
/// catalog entry before the provider checks those local names.
pub enum NameRequest<'a> {
    Page {
        typed: &'a str,
        limit: usize,
        others: Vec<String>,
    },
    Exact(&'a str),
}

/// A page of values, best first, and whether more fit.
#[derive(Debug, Default)]
pub struct ValuePage {
    pub options: Vec<BedrockSchemaValue>,
    pub has_more: bool,
}

impl ValuePage {
    /// The best `limit` of `names` that fit `typed`. `None` without names.
    pub fn of_names(mut names: Vec<String>, typed: &str, limit: usize) -> Option<Self> {
        names.sort_unstable();
        let mut menu = ValueMenu::default();
        menu.add_names(&names);
        (!menu.is_empty()).then(|| menu.page(typed, limit))
    }
}

/// A value that fits what is typed.
#[derive(Clone, Copy)]
struct Found<'a> {
    score: i32,
    source: u32,
    /// The place in text order within the source.
    position: u32,
    display: &'a str,
}

impl<'s> SchemaMetadataSink<'s> for ValueMenu<'s> {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataRequest::value_completion()
    }

    fn enter(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        self.walked
            .insert((schema_path.as_ptr() as usize, schema.id()))
    }

    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
        match field {
            SchemaMetadataField::Description(value) if self.description.is_none() => {
                self.description = Some(value);
            }
            SchemaMetadataField::Type(value) => {
                self.types.insert(value);
            }
            SchemaMetadataField::Default(value)
            | SchemaMetadataField::DefaultSnippet(value)
            | SchemaMetadataField::Example(value)
                if !(value.is_array() && lists_choices(&value.to_value())) =>
            {
                self.add(value, None);
            }
            _ => {}
        }
    }

    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>) {
        self.add(value, description);
    }

    fn record_enum(&mut self, values: EnumValues<'s>) {
        if !values.values.is_sorted_strings() {
            for (index, value) in values.values.iter().enumerate() {
                self.add(value, values.description(index));
            }
            return;
        }
        let known = self
            .sources
            .iter()
            .any(|source| matches!(source, Source::Enum(known) if known.same(values)));
        if !known {
            self.sources.push(Source::Enum(values));
        }
    }

    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions) {
        let known = self.sources.iter().any(
            |source| matches!(source, Source::Names { values: known, .. } if known.is(&values)),
        );
        if !known {
            self.sources.push(Source::Names {
                values,
                descriptions,
            });
        }
    }
}

impl<'s> ValueMenu<'s> {
    fn add(&mut self, value: Schema<'s>, description: Option<Schema<'s>>) {
        if let Some(text) = value.as_str() {
            self.sources.push(Source::Text { text, description });
            return;
        }
        let value_of = MetadataValue::Node(value);
        let hash = value_of.hash();
        let literals = &self.literals;
        let known = self
            .literal_index
            .find(hash, |index| literals[index].value.same(value));
        if let Some(index) = known {
            let literal = &mut self.literals[index];
            literal.description = literal.description.or(description);
            return;
        }
        let index = self.literals.len();
        self.literal_index.insert(hash, index);
        self.literals.push(Literal {
            value,
            description,
            display: value_of.display().into_owned(),
        });
        self.sources.push(Source::Literal(index as u32));
    }

    /// Adds names of the project that no schema has. They have to be sorted.
    pub(super) fn add_names(&mut self, names: &'s [String]) {
        self.sources.push(Source::Others(names));
    }

    /// Whether nothing is offered, whatever is typed.
    pub(super) fn is_empty(&self) -> bool {
        self.sources.iter().all(|source| match source {
            Source::Names { values, .. } => values.is_empty(),
            Source::Enum(values) => values.values.is_empty(),
            Source::Others(names) => names.is_empty(),
            Source::Text { .. } | Source::Literal(_) => false,
        })
    }

    /// Ends the schema being read. Its own values come before the project's
    /// sets, so a name both have keeps the description the schema gives it.
    pub(super) fn end_schema(&mut self) {
        self.sources[self.schema_start..]
            .sort_by_key(|source| matches!(source, Source::Names { .. }));
        self.schema_start = self.sources.len();
    }

    /// The first description of the schemas themselves.
    pub(super) fn description(&self) -> Option<&'s str> {
        self.description
    }

    /// The types the schemas name, sorted.
    pub(super) fn types(&self) -> Vec<String> {
        self.types.iter().map(|&kind| kind.to_owned()).collect()
    }

    /// Resolve a string in source order, preserving the first description
    /// among duplicates just as a ranked page does.
    pub(super) fn exact(&self, name: &str) -> ValuePage {
        let mut matched = false;
        let mut description = None;
        for (index, source) in self.sources.iter().enumerate() {
            let position = match source {
                Source::Text { text, .. } if *text == name => 0,
                Source::Names { values, .. } if values.contains(name) => 0,
                Source::Enum(values) => {
                    let position = values.values.sorted_start(name);
                    if values.sorted_text(position) != Some(name) {
                        continue;
                    }
                    position
                }
                _ => continue,
            };
            matched = true;
            description = self.describe(&Found {
                source: index as u32,
                position: position as u32,
                display: name,
                score: 0,
            });
            if description.is_some() {
                break;
            }
        }
        let mut page = ValuePage::default();
        if matched {
            page.options.push(BedrockSchemaValue {
                value: Value::String(name.to_owned()),
                description,
            });
        }
        page
    }

    /// The best `limit` values that fit `prefix`: by score, then by text. With
    /// nothing typed the project's names come first, or a page would be full
    /// of vanilla's before it gets to them.
    pub(super) fn page(&self, prefix: &str, limit: usize) -> ValuePage {
        let query = FuzzyQuery::new(prefix);
        let starts = FuzzyQuery::new(prefix).only_starts();
        // Every name fits nothing typed equally well.
        let query = (!prefix.is_empty()).then_some(&query);
        // One more than fits tells whether there are more.
        let keep = limit.saturating_add(1);
        let mut found = Vec::new();
        for (at, source) in self.sources.iter().enumerate() {
            let at = at as u32;
            match source {
                Source::Text { text, .. } => rank_sorted([*text], at, query, keep, &mut found),
                Source::Literal(literal) => {
                    let display = self.literals[*literal as usize].display.as_str();
                    rank_sorted([display], at, query, keep, &mut found);
                }
                Source::Enum(values) => {
                    // Names that start with the text leave no room for others
                    // when there are enough of them.
                    let filled = query.is_some() && values.has_starts(prefix, keep);
                    let query = if filled { Some(&starts) } else { query };
                    let names = (0..values.values.len())
                        .map(|position| values.sorted_text(position).unwrap_or_default());
                    rank_sorted(names, at, query, keep, &mut found);
                }
                Source::Names { values, .. } => {
                    rank_sorted(values.iter(), at, query, keep, &mut found);
                }
                Source::Others(names) => {
                    let names = names.iter().map(String::as_str);
                    rank_sorted(names, at, query, keep, &mut found);
                }
            }
        }
        if query.is_none() {
            for name in &mut found {
                name.score = i32::from(self.is_project_name(name.display));
            }
        }
        found.sort_unstable_by(|left, right| self.compare(left, right));
        let mut options = Vec::with_capacity(found.len().min(limit));
        let mut rest = found.as_slice();
        while let Some(first) = rest.first() {
            if options.len() == limit {
                break;
            }
            let literal = self.literal(first);
            // The same string from several sources is one value.
            let copies = if literal.is_some() {
                1
            } else {
                rest.iter()
                    .take_while(|copy| {
                        copy.display == first.display && self.literal(copy).is_none()
                    })
                    .count()
            };
            let (group, others) = rest.split_at(copies);
            options.push(BedrockSchemaValue {
                value: literal.map_or_else(
                    || Value::String(first.display.to_owned()),
                    |literal| literal.value.to_value(),
                ),
                description: group.iter().find_map(|copy| self.describe(copy)),
            });
            rest = others;
        }
        ValuePage {
            options,
            has_more: !rest.is_empty(),
        }
    }

    fn is_project_name(&self, name: &str) -> bool {
        self.sources.iter().any(|source| match source {
            Source::Names { values, .. } => values.contains(name),
            Source::Others(names) => names
                .binary_search_by(|other| other.as_str().cmp(name))
                .is_ok(),
            Source::Text { .. } | Source::Literal(_) | Source::Enum(_) => false,
        })
    }

    fn literal(&self, found: &Found<'_>) -> Option<&Literal<'s>> {
        match self.sources[found.source as usize] {
            Source::Literal(literal) => Some(&self.literals[literal as usize]),
            _ => None,
        }
    }

    /// Best first. A string goes before another value that looks the same, and
    /// copies of one keep the order of their sources.
    fn compare(&self, left: &Found<'_>, right: &Found<'_>) -> Ordering {
        right.score.cmp(&left.score).then_with(|| {
            if left.source == right.source {
                return left.position.cmp(&right.position);
            }
            left.display
                .cmp(right.display)
                .then_with(|| {
                    let literal = |found: &Found<'_>| self.literal(found).is_some();
                    literal(left).cmp(&literal(right))
                })
                .then_with(|| left.source.cmp(&right.source))
        })
    }

    fn describe(&self, found: &Found<'_>) -> Option<String> {
        let text = |node: &Option<Schema<'s>>| node.and_then(Schema::as_str).map(str::to_owned);
        match &self.sources[found.source as usize] {
            Source::Text { description, .. } => text(description),
            Source::Literal(literal) => text(&self.literals[*literal as usize].description),
            Source::Enum(values) => values
                .sorted_description(found.position as usize)
                .map(str::to_owned),
            Source::Names { descriptions, .. } => descriptions.get(found.display),
            Source::Others(_) => None,
        }
    }
}

/// Adds the best `keep` of `names`, which are sorted, to `found`. Without a
/// query those are the first ones, and the others are not read.
fn rank_sorted<'a>(
    names: impl IntoIterator<Item = &'a str>,
    source: u32,
    query: Option<&FuzzyQuery<'_>>,
    keep: usize,
    found: &mut Vec<Found<'a>>,
) {
    let start = found.len();
    let mut previous = None;
    for (position, display) in names.into_iter().enumerate() {
        let Some(score) = query.map_or(Some(0), |query| query.score(display)) else {
            continue;
        };
        // Copies of a string are next to each other.
        if previous.replace(display) == Some(display) {
            continue;
        }
        found.push(Found {
            score,
            source,
            position: position as u32,
            display,
        });
        let kept = found.len() - start;
        if query.is_none() && kept == keep {
            return;
        }
        // Dropping half at a time reads each name a constant number of times.
        if kept >= keep.saturating_mul(2) {
            keep_best(found, start, keep);
        }
    }
    if found.len() - start > keep {
        keep_best(found, start, keep);
    }
}

/// Drops all but the best `keep` of a run's names from `start` on. Within a run
/// the position stands for the text.
fn keep_best(found: &mut Vec<Found<'_>>, start: usize, keep: usize) {
    found[start..].select_nth_unstable_by(keep - 1, |left, right| {
        right
            .score
            .cmp(&left.score)
            .then(left.position.cmp(&right.position))
    });
    found.truncate(start + keep);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(schemas: &[Value], prefix: &str, limit: usize) -> ValuePage {
        let catalog = BedrockCatalog::bundled().unwrap();
        let nodes: Vec<_> = schemas.iter().map(SchemaArc::from_value).collect();
        let mut menu = ValueMenu::default();
        for node in &nodes {
            catalog.collect_schema_metadata(
                node.get(),
                "bedrock/schema/animation/main.json",
                &mut Visited::default(),
                &mut menu,
            );
            menu.end_schema();
        }
        menu.page(prefix, limit)
    }

    fn entries(page: ValuePage) -> Vec<(Value, Option<String>)> {
        page.options
            .into_iter()
            .map(|option| (option.value, option.description))
            .collect()
    }

    /// What a page must be: every value scored, sorted and cut afterwards.
    fn expected(names: &[String], prefix: &str, limit: usize) -> (Vec<Value>, bool) {
        let mut ranked: Vec<_> = names
            .iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .filter_map(|name| Some((FuzzyQuery::new(prefix).score(name)?, name)))
            .collect();
        ranked.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
        let more = ranked.len() > limit;
        let values = ranked.into_iter().take(limit);
        (values.map(|(_, name)| json!(name)).collect(), more)
    }

    #[test]
    fn pages_match_a_full_sort_across_overlapping_unsorted_enums() {
        let names = |range: std::ops::Range<usize>, step: usize| -> Vec<String> {
            range
                .map(|index| {
                    let index = index * step % 997;
                    format!("demo:{}_{index}", ["stone", "Sand", "é_glass"][index % 3])
                })
                .collect()
        };
        let mut first = names(0..700, 31);
        // An authored repetition counts once.
        first.push(first[3].clone());
        let second = names(300..900, 17);
        let small = names(0..9, 5);
        // Some start with `stone`, in several ways, and others only have it.
        let starts: Vec<String> = (0..300)
            .map(|index| match index % 5 {
                0 => format!("stone_{index}{}", "_long".repeat(index)),
                1 => format!("demo:stone_{index}"),
                2 => format!("STONE_{index}"),
                3 => format!("sandstone_{index}"),
                _ => format!("stone{index}"),
            })
            .collect();
        let schemas = [&first, &second, &small, &starts].map(|names| json!({"enum": names}));
        let all = [first, second, small, starts].concat();
        for prefix in ["", "demo:", "stone", "sand_1", "é", "dst", "missing"] {
            for limit in [0, 1, 7, 128, 512, 2_000, usize::MAX] {
                let page = page(&schemas, prefix, limit);
                let more = page.has_more;
                let values: Vec<_> = page
                    .options
                    .into_iter()
                    .map(|option| option.value)
                    .collect();
                assert_eq!(
                    (values, more),
                    expected(&all, prefix, limit),
                    "{prefix:?} limited to {limit}"
                );
            }
        }
    }

    #[test]
    fn a_list_of_choices_is_never_one_value() {
        let list = json!(["fire", "lava"]);
        let schemas = [json!({
            "default": list,
            "examples": [list, [{"test": "is_family"}], [16, 16], []],
            "defaultSnippets": [{"body": list}, {"body": [255, 255, 255, 255]}],
            "enum": ["fire", "lava", "magma"]
        })];
        let values = |prefix| {
            let page = page(&schemas, prefix, 16).options.into_iter();
            page.map(|option| option.value).collect::<Vec<_>>()
        };
        assert_eq!(
            values(""),
            [
                json!([16, 16]),
                json!([255, 255, 255, 255]),
                json!([]),
                json!("fire"),
                json!("lava"),
                json!("magma"),
            ]
        );
        assert_eq!(values("fire"), [json!("fire")]);
    }

    #[test]
    fn each_value_keeps_its_first_description() {
        let schemas = [
            json!({
                "default": "b",
                "examples": [1, "1", 1.0, {"x": 1, "y": 2}],
                "enum": ["a", "b", {"y": 2, "x": 1}],
                "enumDescriptions": ["first a", "b, described later", "same object"]
            }),
            json!({"description": "the schema", "enum": ["a", 1]}),
        ];
        let entry =
            |value: Value, description: Option<&str>| (value, description.map(str::to_owned));
        assert_eq!(
            entries(page(&schemas, "", 16)),
            [
                entry(json!("1"), None),
                entry(json!(1), Some("the schema")),
                entry(json!(1.0), None),
                entry(json!("a"), Some("first a")),
                entry(json!("b"), Some("b, described later")),
                entry(json!({"x": 1, "y": 2}), Some("same object")),
            ]
        );
    }

    #[test]
    fn descriptions_of_large_enums_follow_the_authored_order() {
        // Authored backwards, so text order differs from it.
        let mut names: Vec<_> = (0..40)
            .rev()
            .map(|index| format!("name_{index:02}"))
            .collect();
        let mut descriptions: Vec<_> = names
            .iter()
            .map(|name| json!(format!("is {name}")))
            .collect();
        // A copy only describes a string whose first one has no description.
        descriptions[0] = Value::Null;
        names.push("name_39".into());
        descriptions.push(json!("the copy"));
        let schema = json!({"enum": names, "enumDescriptions": descriptions});
        let found = entries(page(&[schema], "name_3", 10));
        assert_eq!(found.len(), 10);
        for (value, description) in found {
            let name = value.as_str().unwrap();
            let expected = match name {
                "name_39" => "the copy".to_owned(),
                name => format!("is {name}"),
            };
            assert_eq!(description, Some(expected), "{name}");
        }
    }

    #[test]
    fn project_sets_are_shared_and_yield_to_descriptions_of_the_schema() {
        let node = SchemaArc::from_value(&json!({"enum": ["b"], "description": "of the schema"}));
        let values: crate::Names = ["a", "b", "c"].into_iter().collect();
        let mut menu = ValueMenu::default();
        menu.record_value_set(values.clone(), Default::default());
        menu.record_value_set(values.clone(), Default::default());
        menu.record_enum(EnumValues::of(node.get()).unwrap());
        menu.end_schema();
        assert_eq!(menu.sources.len(), 2);
        // No copy was made.
        assert!(matches!(&menu.sources[1], Source::Names { values: held, .. } if held.is(&values)));
        let page = menu.page("", 2);
        assert!(page.has_more);
        assert_eq!(
            entries(page),
            [
                (json!("a"), None),
                (json!("b"), Some("of the schema".to_owned())),
            ]
        );
    }
}
