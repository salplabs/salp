//! Property menus: what an object at a place offers, read from the menus the
//! bundle compiler merged and sorted ([`schema_ir::menus`]).
//!
//! A request follows the path to the schema nodes that apply there, evaluates
//! the few conditions of their menus once each, and passes over the entries.
//! What it returns names records of the bundle, whose texts nobody copies.
//! Only names and values a project gives, and schemas no bundle has, are read
//! here.

use super::*;
use crate::schema_ir::bundle::VANILLA_NAMES;
use crate::schema_ir::menus::{GroupKind, Menus, Part, Record};
use crate::schema_ir::{menus as table, Chunk};
use salp_json::FuzzyQuery;

#[cfg(any(test, feature = "compile"))]
pub(crate) mod compile;
#[cfg(test)]
mod tests;

/// The names that fit what is typed, sorted by name until
/// [`Self::sort_by_score`].
#[derive(Default)]
pub struct PropertyMatches {
    /// The definition's chunk and the common one.
    tables: [Option<&'static Chunk>; 2],
    live: Vec<LiveProperty>,
    found: Vec<Match>,
}

#[derive(Debug, Clone, Copy)]
struct Match {
    score: i32,
    /// A record with [`table::COMMON`] and [`table::REQUIRED`] as an entry
    /// has them, or a place in `live` with [`LIVE`].
    at: u32,
}

const LIVE: u32 = 1 << 31;
/// Not offered, and neither is what a later schema says about the name.
const HIDDEN: u32 = 1 << 30;

/// A property as the project's files make it.
#[derive(Debug, Default)]
struct LiveProperty {
    name: String,
    title: Option<String>,
    description: Option<String>,
    markdown: Option<String>,
    sort_text: Option<String>,
    snippet: Cow<'static, str>,
    starter: String,
    deprecated: bool,
    hidden: bool,
}

/// One of [`PropertyMatches`].
#[derive(Clone, Copy)]
pub struct PropertyMatch<'a>(Source<'a>);

#[derive(Clone, Copy)]
enum Source<'a> {
    Record(Record<'static>),
    Live(&'a LiveProperty),
}

macro_rules! read {
    ($($(#[$doc:meta])* $name:ident: $type:ty = $record:ident => $live:expr;)*) => {
        $($(#[$doc])*
        pub fn $name(self) -> $type {
            match self.0 {
                Source::Record($record) => $record.$name(),
                Source::Live($record) => $live,
            }
        })*
    };
}

impl<'a> PropertyMatch<'a> {
    read! {
        name: &'a str = it => &it.name;
        title: Option<&'a str> = it => it.title.as_deref();
        description: Option<&'a str> = it => it.description.as_deref();
        markdown: Option<&'a str> = it => it.markdown.as_deref();
        sort_text: Option<&'a str> = it => it.sort_text.as_deref();
        /// The snippet that inserts a first value.
        snippet: &'a str = it => &it.snippet;
    }

    /// A first value, as JSON.
    pub fn starter(self) -> Cow<'a, str> {
        match self.0 {
            Source::Record(record) => match record.starter() {
                "" => starter(record.snippet()).into(),
                starter => starter.into(),
            },
            Source::Live(live) => live.starter.as_str().into(),
        }
    }

    pub fn deprecated(self) -> bool {
        match self.0 {
            Source::Record(record) => record.flags() & table::DEPRECATED != 0,
            Source::Live(live) => live.deprecated,
        }
    }

    /// Whether the name is the same inside a JSON string and a snippet.
    pub fn is_plain(self) -> bool {
        match self.0 {
            Source::Record(record) => record.flags() & table::PLAIN != 0,
            Source::Live(live) => is_plain(&live.name),
        }
    }
}

/// The value `snippet` inserts, without its stops and its layout.
fn starter(snippet: &str) -> String {
    match snippet.split_once("${1") {
        Some((before, stop)) => {
            let (value, after) = stop.split_once('}').unwrap_or((stop, ""));
            let value = value.strip_prefix(':').unwrap_or(value);
            match [before, value, after].concat() {
                empty if empty.is_empty() => "null".to_owned(),
                value => value,
            }
        }
        None => salp_json::minify_json(snippet),
    }
}

fn is_plain(name: &str) -> bool {
    // Without an early exit, this compiles to vector instructions.
    !name.bytes().fold(false, |found, byte| {
        found | (byte < 0x20) | matches!(byte, b'"' | b'\\' | b'$' | b'}')
    })
}

impl std::fmt::Debug for PropertyMatches {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list()
            .entries(self.iter().map(PropertyMatch::name))
            .finish()
    }
}

impl PropertyMatches {
    pub fn len(&self) -> usize {
        self.found.len()
    }

    pub fn is_empty(&self) -> bool {
        self.found.is_empty()
    }

    #[inline]
    fn menus(&self, at: u32) -> Menus<'static> {
        self.tables[usize::from(at & table::COMMON != 0)]
            .and_then(Chunk::menus)
            .expect("matches name records of their tables")
    }

    pub fn get(&self, index: usize) -> PropertyMatch<'_> {
        let at = self.found[index].at;
        PropertyMatch(if at & LIVE != 0 {
            Source::Live(&self.live[(at & table::RECORD) as usize])
        } else {
            Source::Record(self.menus(at).record(at & table::RECORD))
        })
    }

    /// Whether a schema that applies requires the name.
    pub fn is_required(&self, index: usize) -> bool {
        self.found[index].at & table::REQUIRED != 0
    }

    pub fn iter(&self) -> impl ExactSizeIterator<Item = PropertyMatch<'_>> {
        (0..self.found.len()).map(|index| self.get(index))
    }

    /// Hides the match `name`, for [`Self::drop_hidden`]. The matches have to
    /// be sorted by name still. Whether it was there.
    pub fn hide(&mut self, name: &str) -> bool {
        let (mut low, mut high) = (0, self.found.len());
        while low < high {
            let middle = (low + high) / 2;
            match self.get(middle).name().cmp(name) {
                std::cmp::Ordering::Less => low = middle + 1,
                std::cmp::Ordering::Greater => high = middle,
                std::cmp::Ordering::Equal => {
                    let at = &mut self.found[middle].at;
                    return std::mem::replace(at, *at | HIDDEN) & HIDDEN == 0;
                }
            }
        }
        false
    }

    pub fn drop_hidden(&mut self) {
        self.found.retain(|found| found.at & HIDDEN == 0);
    }

    /// Best first, and by name where names fit equally well.
    pub fn sort_by_score(&mut self) {
        self.found
            .sort_by_key(|found| std::cmp::Reverse(found.score));
    }

    pub fn truncate(&mut self, length: usize) {
        self.found.truncate(length);
    }

    fn push_live(&mut self, live: LiveProperty, score: i32, required: bool) {
        let hidden = if live.hidden { HIDDEN } else { 0 };
        let required = if required { table::REQUIRED } else { 0 };
        self.found.push(Match {
            score,
            at: LIVE | self.live.len() as u32 | hidden | required,
        });
        self.live.push(live);
    }

    /// Merges the sorted runs of several menus: the first has a name.
    fn merge(&mut self) {
        let mut found = std::mem::take(&mut self.found);
        let menus = self.tables[0].or(self.tables[1]).and_then(Chunk::menus);
        let order = |left: u32, right: u32| match menus {
            Some(menus) if (left | right) & LIVE == 0 => menus.rank(left).cmp(&menus.rank(right)),
            _ => self.name(left).cmp(self.name(right)),
        };
        found.sort_by(|left, right| order(left.at, right.at));
        found.dedup_by(|later, first| {
            let same = order(later.at, first.at).is_eq();
            // A later schema can only make the name required.
            first.at |= if same { later.at & table::REQUIRED } else { 0 };
            same
        });
        self.found = found;
    }

    fn name(&self, at: u32) -> &str {
        if at & LIVE != 0 {
            &self.live[(at & table::RECORD) as usize].name
        } else {
            self.menus(at).record(at & table::RECORD).name()
        }
    }

    /// The records of `chunk`, as a bit of an entry.
    fn table(&mut self, chunk: &'static Chunk) -> u32 {
        // A definition's chunk links to the common one, which links to none.
        match chunk.links().first() {
            Some(common) => {
                let is_same = |table: &Chunk| std::ptr::eq(table, chunk);
                debug_assert!(
                    self.tables[0].is_none_or(is_same),
                    "a place has menus of two definitions"
                );
                self.tables[0] = Some(chunk);
                // The bundle keeps the common chunk as long as this one.
                let common: &'static Arc<Chunk> = common;
                self.tables[1] = Some(common);
                0
            }
            None => {
                self.tables[1] = Some(chunk);
                table::COMMON
            }
        }
    }
}

/// How names are matched: nothing typed fits every name alike.
struct Typed<'a> {
    query: Option<FuzzyQuery<'a>>,
    letters: u32,
}

impl<'a> Typed<'a> {
    fn new(prefix: &'a str) -> Self {
        Self {
            query: (!prefix.is_empty()).then(|| FuzzyQuery::new(prefix)),
            letters: salp_json::ascii_letters(prefix).unwrap_or(0),
        }
    }

    #[inline]
    fn score(&self, name: &str) -> Option<i32> {
        match &self.query {
            None => Some(0),
            Some(query) => query.score(name),
        }
    }
}

/// Which slots of a menu hold.
type Slots = smallvec::SmallVec<[u64; 4]>;

fn holds(slots: &Slots, slot: u32) -> bool {
    slots[slot as usize / 64] >> (slot % 64) & 1 != 0
}

fn hold(slots: &mut Slots, slot: u32) {
    slots[slot as usize / 64] |= 1 << (slot % 64);
}

/// The menus that apply at a place, first ones first.
#[derive(Default)]
struct Opened<'s> {
    menus: Vec<OpenedMenu<'s>>,
    /// `propertyNames` may list more.
    lists_names: bool,
}

impl Opened<'_> {
    /// Whether matches can name records of `chunk` beside those of the menus
    /// so far: of one definition and the common chunk. Schemas no definition
    /// uses can lead to several, and all but the first are walked.
    fn has_tables_of(&self, chunk: &Chunk) -> bool {
        self.menus.iter().all(|menu| match menu {
            OpenedMenu::Compiled { chunk: other, .. } => {
                std::ptr::eq(*other, chunk) || other.links().is_empty() || chunk.links().is_empty()
            }
            OpenedMenu::Walked(_) => true,
        })
    }
}

enum OpenedMenu<'s> {
    Compiled {
        chunk: &'static Chunk,
        menu: usize,
        slots: Slots,
    },
    /// Schemas no bundle has: what the project adds, and overrides in tests.
    /// Also those of a second definition.
    Walked(Vec<Declared<'s>>),
}

struct Declared<'s> {
    name: &'s str,
    schema: Schema<'s>,
    path: &'s str,
    required: bool,
}

/// The schema nodes at the end of a path.
#[derive(Default)]
struct Places<'s> {
    found: Vec<(Schema<'s>, &'s str)>,
    lists_names: bool,
}

impl<'s> RootPropertySink<'s> for Places<'s> {
    fn takes(&mut self, schema: Schema<'s>, schema_path: &'s str) -> bool {
        self.found.push((schema, schema_path));
        true
    }

    fn may_list_names(&mut self) {
        self.lists_names = true;
    }

    fn add(&mut self, _: &BedrockCatalog, _: &'s str, _: Schema<'s>, _: &'s str, _: bool, _: bool) {
        unreachable!("the places take over every object");
    }
}

#[derive(Default)]
struct Walk<'s> {
    found: Vec<Declared<'s>>,
    lists_names: bool,
}

impl<'s> RootPropertySink<'s> for Walk<'s> {
    fn may_list_names(&mut self) {
        self.lists_names = true;
    }

    fn add(
        &mut self,
        _catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        path: &'s str,
        required: bool,
        _recursive: bool,
    ) {
        self.found.push(Declared {
            name,
            schema,
            path,
            required,
        });
    }
}

impl BedrockResolvedSchema<'_> {
    /// The properties of the object at `path` that fit `prefix`, as a menu
    /// lists them, sorted by name.
    pub fn property_matches<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        prefix: &str,
    ) -> Result<PropertyMatches, BedrockSchemaError> {
        if let Some(schema) = self.for_instance(instance) {
            return schema.property_matches(path, instance, prefix);
        }
        let opened = self.open_menus(path, instance)?;
        let typed = Typed::new(prefix);
        let mut matches = self.catalog.menu_matches(&opened, &typed)?;
        if opened.lists_names {
            let declared = matches.len();
            for name in self.listed_names(path, instance, &typed)? {
                matches.push_live(name.1, name.0, false);
            }
            // A property the schemas declare tells more than its name does.
            if matches.len() > declared {
                matches.merge();
            }
        }
        matches.drop_hidden();
        self.catalog.fill_in_project_values(&mut matches)?;
        Ok(matches)
    }

    /// The documentation of the property `name` at `path`.
    pub(super) fn property_documentation<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        name: &str,
    ) -> Result<Option<BedrockCompletionDocumentation>, BedrockSchemaError> {
        let opened = self.open_menus(path, instance)?;
        self.catalog.menu_documentation(&opened, name)
    }

    fn open_menus<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> Result<Opened<'_>, BedrockSchemaError> {
        let catalog: &BedrockCatalog = &self.catalog;
        let mut places = Places::default();
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        catalog.collect_properties_at_location(
            self.root_schema(false)?,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut places,
            &mut budget,
            false,
            0,
        );
        let object = path
            .iter()
            .try_fold(instance, |value, segment| {
                Some(value.and_then(|value| match segment {
                    JsonPathSegment::Property(name) => value.get(name),
                    JsonPathSegment::ArrayIndex(index) => value.at(*index),
                }))
            })
            .flatten();
        let mut opened = Opened {
            menus: Vec::with_capacity(places.found.len()),
            lists_names: places.lists_names,
        };
        let mut seen = smallvec::SmallVec::<[schema_ir::NodeId; 4]>::new();
        for (schema, schema_path) in places.found {
            let Some((schema, schema_path)) = catalog.behind_references(schema, schema_path) else {
                continue;
            };
            if !seen.contains(&schema.id()) {
                seen.push(schema.id());
                catalog.open_menu(schema, schema_path, object, &mut opened)?;
            }
        }
        Ok(opened)
    }
}

impl BedrockCatalog {
    /// Adds the menu of `object`, which has `schema`.
    fn open_menu<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &'s str,
        object: Option<I>,
        opened: &mut Opened<'s>,
    ) -> Result<(), BedrockSchemaError> {
        let compiled = self.compiled_menu(schema);
        if let Some((menus, menu)) = compiled.filter(|it| opened.has_tables_of(it.0.chunk)) {
            opened.lists_names |= menus.flags(menu) & table::LISTS_NAMES != 0;
            opened.menus.push(OpenedMenu::Compiled {
                slots: self.menu_slots(menus, menu, object)?,
                chunk: menus.chunk,
                menu,
            });
            return Ok(());
        }
        let mut walk = Walk::default();
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        self.collect_root_properties_for_instance(
            schema,
            schema_path,
            object,
            &mut HashSet::default(),
            &mut walk,
            &mut budget,
            false,
            0,
        );
        opened.lists_names |= walk.lists_names;
        if !walk.found.is_empty() {
            walk.found.sort_by_key(|declared| declared.name);
            opened.menus.push(OpenedMenu::Walked(walk.found));
        }
        Ok(())
    }

    /// `schema`, or what it leads to while it is only a reference. `None` if
    /// that is nothing.
    fn behind_references<'s>(
        &'s self,
        mut schema: Schema<'s>,
        mut path: &'s str,
    ) -> Option<(Schema<'s>, &'s str)> {
        // References can form a circle, which offers nothing.
        for _ in 0..MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
            let Some(reference) = only_reference(schema) else {
                return Some((schema, path));
            };
            let (to, _, referenced) = self.resolve_schema_ref(path, reference)?;
            (schema, path) = (referenced, to);
        }
        None
    }

    /// The compiled menu of `schema`, projected or not.
    fn compiled_menu(&self, schema: Schema<'_>) -> Option<(Menus<'static>, usize)> {
        // At a place, conditions on an owner have another answer.
        if self.schemas.context.place.is_some() {
            return None;
        }
        let authored = schema.chunk().authored(schema);
        let mut menus = self.schemas.menu_chunk(authored.chunk())?.menus()?;
        let mut menu = menus.find(authored.word())?;
        // A menu that is another one's, depending on the version alone.
        while let Some(Part::Link { .. }) = menus.parts(menu).first() {
            let band = menus.band(self.schemas.context.document_version());
            let node = menus.parts(menu).iter().find_map(|part| match part {
                Part::Link { node, mask } if menus.mask_has(*mask, band) => Some(*node),
                _ => None,
            })?;
            let node = menus.chunk.node(node).canonical();
            menus = node.chunk().menus()?;
            menu = menus.find(node.word())?;
        }
        Some((menus, menu))
    }

    /// `schema`, a node of document `path` as authored, in this context.
    fn in_context<'s>(
        &'s self,
        schema: Schema<'static>,
        path: &str,
    ) -> Result<Schema<'s>, BedrockSchemaError> {
        if !schema.has_dynamic() {
            return Ok(schema);
        }
        let projection = self.schemas.projected(path, false)?.chunk();
        Ok(projection.projected(schema).unwrap_or(schema))
    }

    /// The slots of `menu` that hold for `object`, each condition evaluated
    /// once.
    fn menu_slots<'v, I: JsonRead<'v>>(
        &self,
        menus: Menus<'static>,
        menu: usize,
        object: Option<I>,
    ) -> Result<Slots, BedrockSchemaError> {
        let mut slots = Slots::from_elem(0, 1);
        hold(&mut slots, 0);
        let mut next = 1;
        let mut band = None;
        for group in menus.groups(menu) {
            let first = next;
            next += group.slots;
            slots.resize((next as usize).div_ceil(64), 0);
            if !holds(&slots, group.parent) {
                continue;
            }
            let operand = || {
                let document = self.schemas.bundle.key_at(group.document);
                self.in_context(menus.chunk.node(group.operand), document)
                    .map(|schema| (schema, document))
            };
            match group.kind {
                GroupKind::Version => {
                    let band = *band
                        .get_or_insert_with(|| menus.band(self.schemas.context.document_version()));
                    if menus.mask_has(group.operand, band) {
                        hold(&mut slots, first);
                    }
                }
                GroupKind::If => {
                    let matches = self.condition_matches(operand()?.0, object);
                    if matches != Some(false) {
                        hold(&mut slots, first);
                    }
                    if matches != Some(true) {
                        hold(&mut slots, first + 1);
                    }
                }
                GroupKind::Union => {
                    let (union, document) = operand()?;
                    let branches = union.as_array().expect("unions are arrays");
                    let selected = object.map(|object| {
                        self.select_union_branches_for_completion(branches, document, Some(object))
                    });
                    for (slot, branch) in (first..).zip(branches) {
                        let applies = selected.as_ref().is_none_or(|selected| {
                            selected.iter().any(|known| known.word() == branch.word())
                        });
                        if applies {
                            hold(&mut slots, slot);
                        }
                    }
                }
                GroupKind::Has => {
                    let name = menus.chunk.node(group.operand).as_str().unwrap_or_default();
                    if object.is_some_and(|object| object.get(name).is_some()) {
                        hold(&mut slots, first);
                    }
                }
                GroupKind::Settings => {
                    let hidden = operand()?.0.get("doNotSuggest").and_then(Schema::as_bool);
                    hold(&mut slots, first + u32::from(hidden == Some(true)));
                }
            }
        }
        Ok(slots)
    }

    /// The properties only the project adds to `schema`, a node of document
    /// `path` as authored, sorted by name.
    fn project_properties(
        &self,
        schema: Schema<'static>,
        path: &'static str,
    ) -> Result<Vec<Declared<'_>>, BedrockSchemaError> {
        let projected = self.in_context(schema, path)?;
        let own = schema.get("properties").and_then(Schema::as_object);
        let required = projected.get("required").and_then(Schema::as_array);
        let mut added: Vec<_> = projected
            .get("properties")
            .and_then(Schema::as_object)
            .into_iter()
            .flatten()
            .filter(|(name, property)| {
                // What the schema has is in its menu, unless the project
                // says more about it.
                own.and_then(|own| own.get(name)).is_none_or(|own| {
                    projected.chunk().projected(own).unwrap_or(own).id() != property.id()
                })
            })
            .map(|(name, schema)| Declared {
                name,
                schema,
                path,
                required: required.is_some_and(|required| required.contains_str(name)),
            })
            .collect();
        added.sort_by_key(|declared| declared.name);
        Ok(added)
    }

    fn menu_matches(
        &self,
        opened: &Opened<'_>,
        typed: &Typed<'_>,
    ) -> Result<PropertyMatches, BedrockSchemaError> {
        let mut matches = PropertyMatches::default();
        let mut runs = 0;
        for menu in &opened.menus {
            let (chunk, menu, slots) = match menu {
                OpenedMenu::Compiled { chunk, menu, slots } => (*chunk, *menu, slots),
                OpenedMenu::Walked(declared) => {
                    runs += self.match_declared(declared, typed, &mut matches);
                    continue;
                }
            };
            let menus = chunk.menus().expect("it has the menu");
            let table = matches.table(chunk);
            for part in menus.parts(menu) {
                match *part {
                    Part::Source {
                        node,
                        slot,
                        document,
                    } if holds(slots, slot) => {
                        let document = self.schemas.bundle.key_at(document);
                        let added = self.project_properties(menus.chunk.node(node), document)?;
                        runs += self.match_declared(&added, typed, &mut matches);
                    }
                    Part::List(list) => {
                        let start = matches.found.len();
                        matches.match_entries(menus.entries(list), slots, table, typed);
                        runs += usize::from(matches.found.len() > start);
                    }
                    _ => {}
                }
            }
        }
        if runs > 1 {
            matches.merge();
        }
        if let Some(query) = &typed.query {
            matches.score_records(query);
        }
        Ok(matches)
    }

    /// Adds those of `declared` that fit; whether any does.
    fn match_declared(
        &self,
        declared: &[Declared<'_>],
        typed: &Typed<'_>,
        matches: &mut PropertyMatches,
    ) -> usize {
        let mut added = 0;
        for copies in declared.chunk_by(|left, right| left.name == right.name) {
            let first = &copies[0];
            if let Some(score) = typed.score(first.name) {
                let live = self.live_property(first.name, first.schema, first.path);
                matches.push_live(live, score, copies.iter().any(|copy| copy.required));
                added = 1;
            }
        }
        added
    }

    /// What the bundle does not know of `matches`: the first of the names the
    /// project has for a value.
    fn fill_in_project_values(
        &self,
        matches: &mut PropertyMatches,
    ) -> Result<(), BedrockSchemaError> {
        for index in 0..matches.found.len() {
            let at = matches.found[index].at;
            if at & LIVE != 0 {
                continue;
            }
            let menus = matches.menus(at);
            let record = menus.record(at & table::RECORD);
            if record.flags() & table::LIVE == 0 {
                continue;
            }
            let (schema, document) = menus
                .live(at & table::RECORD)
                .expect("project values say where they are from");
            let document = self.schemas.bundle.key_at(document);
            let schema = self.in_context(schema, document)?;
            let live = if record.snippet().is_empty() {
                self.live_property(record.name(), schema, document)
            } else if let Some(value) = self.project_value(schema, document) {
                LiveProperty {
                    name: record.name().to_owned(),
                    title: record.title().map(str::to_owned),
                    description: record.description().map(str::to_owned),
                    markdown: record.markdown().map(str::to_owned),
                    sort_text: record.sort_text().map(str::to_owned),
                    deprecated: record.flags() & table::DEPRECATED != 0,
                    ..value
                }
            } else {
                // The record has the first of vanilla's names.
                continue;
            };
            matches.found[index].at = LIVE | matches.live.len() as u32 | at & table::REQUIRED;
            matches.live.push(live);
        }
        Ok(())
    }

    fn live_property(&self, name: &str, schema: Schema<'_>, path: &str) -> LiveProperty {
        let mut metadata = CompletionPropertyMetadata::default();
        let objectish = self.completion_metadata(schema, path, &mut metadata);
        metadata.into_live(name, objectish)
    }

    /// What inserts the first name the project has for `schema`, without
    /// loading vanilla's names.
    fn project_value(&self, schema: Schema<'_>, path: &str) -> Option<LiveProperty> {
        let mut found = ProjectValue::default();
        self.collect_property_metadata(schema, path, &mut found)?;
        found.metadata.first_value_option.as_ref()?;
        Some(found.metadata.into_live("", Some(false)))
    }

    fn menu_documentation(
        &self,
        opened: &Opened<'_>,
        name: &str,
    ) -> Result<Option<BedrockCompletionDocumentation>, BedrockSchemaError> {
        let mut found = CompletionDocumentationBuilder::new(BedrockCompletionTarget::Property {
            name: name.to_owned(),
            include_values: false,
        });
        let document = |declared: &[Declared<'_>], found: &mut CompletionDocumentationBuilder| {
            for declared in declared.iter().filter(|declared| declared.name == name) {
                self.collect_schema_metadata(
                    declared.schema,
                    declared.path,
                    &mut HashSet::default(),
                    found,
                );
            }
        };
        for menu in &opened.menus {
            let (chunk, menu, slots) = match menu {
                OpenedMenu::Compiled { chunk, menu, slots } => (*chunk, *menu, slots),
                OpenedMenu::Walked(declared) => {
                    document(declared, &mut found);
                    continue;
                }
            };
            let menus = chunk.menus().expect("it has the menu");
            let common = chunk.links().first().and_then(|common| common.menus());
            for part in menus.parts(menu) {
                let list = match *part {
                    Part::Source {
                        node,
                        slot,
                        document: path,
                    } if holds(slots, slot) => {
                        let path = self.schemas.bundle.key_at(path);
                        let added = self.project_properties(menus.chunk.node(node), path)?;
                        document(&added, &mut found);
                        continue;
                    }
                    Part::List(list) => list,
                    _ => continue,
                };
                for entry in menus.entries(list) {
                    let menus = if entry & table::COMMON == 0 {
                        menus
                    } else {
                        common.expect("the common chunk has what entries name")
                    };
                    let record = menus.record(entry & table::RECORD);
                    if record.name() != name || !holds(slots, entry >> table::SLOT_SHIFT) {
                        continue;
                    }
                    for (field, text) in [
                        (SchemaMetadataField::Title as fn(_) -> _, record.title()),
                        (SchemaMetadataField::Description, record.description()),
                        (SchemaMetadataField::MarkdownDescription, record.markdown()),
                    ] {
                        if let Some(text) = text {
                            found.record_field(field(text));
                        }
                    }
                }
            }
        }
        Ok(found.finish())
    }
}

impl PropertyMatches {
    /// Adds the entries whose slots hold and whose names can fit, as a sorted
    /// run for [`Self::score_records`].
    fn match_entries(&mut self, entries: &[u32], slots: &Slots, table: u32, typed: &Typed<'_>) {
        // Whether the name at hand has an entry, and a place in the run.
        let mut taken = false;
        let mut matched = false;
        let own = self.menus(table);
        let common = self.menus(table::COMMON);
        let letters = match typed.query {
            Some(_) => [own.letters(), common.letters()],
            None => [&[][..]; 2],
        };
        self.found.reserve(entries.len());
        for &entry in entries {
            if entry & table::SAME_NAME == 0 {
                taken = false;
                matched = false;
            }
            if !holds(slots, entry >> table::SLOT_SHIFT) {
                continue;
            }
            if taken {
                if matched {
                    let last = self.found.last_mut().expect("the match at hand");
                    last.at |= entry & table::REQUIRED;
                }
                continue;
            }
            taken = true;
            let at = entry & (table::RECORD | table::COMMON | table::REQUIRED) | table;
            let is_common = at & table::COMMON != 0;
            let place = (entry & table::RECORD) as usize;
            // Most names lack a letter, and need not be read to know that.
            if let Some(letters) = letters[usize::from(is_common)].get(place) {
                if typed.letters & !letters != 0 {
                    continue;
                }
            }
            matched = true;
            let record = if is_common { common } else { own }.record(place as u32);
            let hidden = record.flags() & table::HIDDEN != 0;
            self.found.push(Match {
                score: 0,
                at: at | if hidden { HIDDEN } else { 0 },
            });
        }
    }

    /// Scores the records, once where several menus had a name, and drops
    /// those that do not fit.
    fn score_records(&mut self, query: &FuzzyQuery<'_>) {
        let mut found = std::mem::take(&mut self.found);
        found.retain_mut(|found| {
            // Names of the project have their score.
            if found.at & LIVE != 0 {
                return true;
            }
            let score = query.score(self.name(found.at));
            found.score = score.unwrap_or_default();
            score.is_some()
        });
        self.found = found;
    }
}

/// Reads the first value of a property up to the names vanilla has.
#[derive(Default)]
struct ProjectValue {
    metadata: CompletionPropertyMetadata,
    /// Vanilla's names come next: a value after them is not the first.
    is_past: bool,
}

impl<'s> SchemaMetadataSink<'s> for ProjectValue {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataSink::request(&self.metadata)
    }

    fn follows(&mut self, document: &str) -> bool {
        let names = document.starts_with(VANILLA_NAMES);
        self.is_past |= names;
        !names
    }

    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
        self.metadata.record_field(field);
    }

    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>, is_const: bool) {
        self.metadata.record_value(value, description, is_const);
    }

    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions) {
        self.metadata.record_value_set(values, descriptions);
    }

    fn wants_values(&self) -> bool {
        !self.is_past && self.metadata.wants_values()
    }

    fn wants_descriptions(&self) -> bool {
        false
    }
}

/// The target of a schema that is nothing but a reference.
fn only_reference(schema: Schema<'_>) -> Option<&str> {
    let object = schema.as_object().filter(|object| object.len() == 1)?;
    object.get("$ref")?.as_str()
}

impl CompletionPropertyMetadata {
    /// The property as a menu has it; see
    /// [`BedrockCatalog::completion_metadata`] for `objectish`.
    fn into_live(self, name: &str, objectish: Option<bool>) -> LiveProperty {
        let mut types: Vec<String> = self.types.into_iter().collect();
        if objectish == Some(true) && !types.iter().any(|kind| kind == "object") {
            types.push("object".to_owned());
        }
        let value = self.first_value_option.map(|option| option.value);
        let snippet = value_snippet(
            self.first_default_snippet
                .as_ref()
                .or(self.default.as_ref())
                .or(value.as_ref()),
            &types,
        );
        let first = self.default.or(value);
        let starter = match first.filter(|value| !lists_choices(value)) {
            Some(value) => value.to_string(),
            None => match types.first().map(String::as_str) {
                Some("object") => "{}",
                Some("array") => "[]",
                Some("boolean") => "false",
                Some("number" | "integer") => "0",
                Some("string") => "\"\"",
                _ => "null",
            }
            .to_owned(),
        };
        LiveProperty {
            name: name.to_owned(),
            title: self.title,
            description: self.description,
            markdown: self.markdown_description,
            sort_text: self.sort_text,
            snippet,
            starter,
            deprecated: self.deprecated,
            hidden: self.do_not_suggest || objectish.is_none(),
        }
    }
}

impl BedrockResolvedSchema<'_> {
    #[cfg(test)]
    pub(super) fn listed_name_texts<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> Vec<String> {
        let listed = self.listed_names(path, instance, &Typed::new("")).unwrap();
        listed.into_iter().map(|(_, live)| live.name).collect()
    }

    /// The names `propertyNames` lists for the object at `path`, such as the
    /// animations a controller state maps to conditions. Each has the metadata
    /// of the value it takes, and says as its title where the name is from.
    fn listed_names<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        typed: &Typed<'_>,
    ) -> Result<Vec<(i32, LiveProperty)>, BedrockSchemaError> {
        let (metadata, found) = self.dynamic_keys(path, instance)?;
        if metadata.property_name_values.is_empty() {
            return Ok(Vec::new());
        }
        if self.catalog.schemas.context.place.is_none() {
            return self
                .at_place(path, instance)
                .listed_names(path, instance, typed);
        }
        let names = self
            .catalog
            .value_completions_from_schemas(found.names, "", usize::MAX)?;
        // Every name takes the same value.
        let mut value = CompletionPropertyMetadata {
            types: metadata.value_types.into_iter().collect(),
            default: metadata.default,
            first_default_snippet: metadata.default_snippets.into_iter().next(),
            ..Default::default()
        }
        .into_live("", Some(false));
        value.description = metadata.description;
        Ok(names
            .options
            .into_iter()
            .filter_map(|option| match option.value {
                Value::String(name) => Some((
                    typed.score(&name)?,
                    LiveProperty {
                        name,
                        title: option.description.or_else(|| metadata.title.clone()),
                        description: value.description.clone(),
                        snippet: value.snippet.clone(),
                        starter: value.starter.clone(),
                        ..Default::default()
                    },
                )),
                _ => None,
            })
            .collect())
    }
}

/// The snippet that inserts a first value for `property`.
pub fn schema_value_snippet(property: &BedrockSchemaProperty) -> Cow<'static, str> {
    let value = property
        .default_snippets
        .first()
        .or(property.default.as_ref())
        .or_else(|| property.value_options.first().map(|option| &option.value));
    value_snippet(value, &property.types)
}

/// Whether `value` is a filled list of names or objects. Authors pick its items
/// one by one, so no menu offers or inserts the whole list. Numbers in a list
/// are the parts of one value, such as a size or a color.
pub(crate) fn lists_choices(value: &Value) -> bool {
    let is_choice = |item: &Value| item.is_string() || item.is_object();
    value
        .as_array()
        .is_some_and(|items| items.iter().any(is_choice))
}

/// A JSON starter snippet. Complex literals are kept out of placeholder
/// defaults, and literals containing snippet metacharacters fall back to an
/// empty container. Non-empty containers are written over several lines with
/// tab indentation, which clients re-indent from the insertion line. Empty
/// containers get an inner tab stop; safe scalar literals retain the selected
/// default.
fn value_snippet(value: Option<&Value>, types: &[String]) -> Cow<'static, str> {
    let value = value.filter(|value| !lists_choices(value));
    let special = |text: &str| text.contains(['\\', '$']);
    Cow::Borrowed(match value {
        None => match types {
            [kind] => match kind.as_str() {
                "object" => "{${1}}",
                "array" => "[${1}]",
                "string" => "\"${1}\"",
                "number" | "integer" => "${1:0}",
                "boolean" => "${1:false}",
                "null" => "${1:null}",
                _ => "${1}",
            },
            // The value's type is open; leave a stop where completion reopens.
            _ => "${1}",
        },
        Some(Value::String(value))
            if value.chars().all(|character| {
                !character.is_control() && !matches!(character, '"' | '\\' | '$' | '}')
            }) =>
        {
            return Cow::Owned(format!("\"${{1:{value}}}\""))
        }
        Some(Value::String(_)) => "\"${1}\"",
        Some(Value::Bool(true)) => "${1:true}",
        Some(Value::Bool(false)) => "${1:false}",
        Some(value @ (Value::Object(_) | Value::Array(_))) => {
            let empty = match value {
                Value::Object(object) => object.is_empty(),
                Value::Array(array) => array.is_empty(),
                _ => false,
            };
            if !empty {
                let encoded = pretty_json_with_tabs(value);
                if !special(&encoded) {
                    return Cow::Owned(encoded);
                }
            }
            if value.is_object() {
                "{${1}}"
            } else {
                "[${1}]"
            }
        }
        // `null` and numbers have nothing to escape.
        Some(value) => return Cow::Owned(format!("${{1:{value}}}")),
    })
}

fn pretty_json_with_tabs(value: &Value) -> String {
    let mut buffer = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b"\t");
    let mut serializer = serde_json::Serializer::with_formatter(&mut buffer, formatter);
    serde::Serialize::serialize(value, &mut serializer)
        .ok()
        .and_then(|_| String::from_utf8(buffer).ok())
        .unwrap_or_default()
}

#[test]
fn snippets_are_safe_json_starters() {
    let object = BedrockSchemaProperty {
        name: "value".into(),
        types: vec!["object".into(), "string".into()],
        ..Default::default()
    };
    // An open type still leaves a tab stop for the value.
    assert_eq!(schema_value_snippet(&object), "${1}");
    let nested = BedrockSchemaProperty {
        default: Some(serde_json::json!({"min": 1, "max": [2, 3]})),
        types: vec!["object".into()],
        ..object.clone()
    };
    assert_eq!(
        schema_value_snippet(&nested),
        "{\n\t\"min\": 1,\n\t\"max\": [\n\t\t2,\n\t\t3\n\t]\n}"
    );
    let string = BedrockSchemaProperty {
        default: Some(serde_json::json!("a}b")),
        types: vec!["string".into()],
        ..object
    };
    assert_eq!(schema_value_snippet(&string), "\"${1}\"");
}

#[test]
fn a_new_property_starts_without_a_list_of_choices() {
    let property = |default: Value, types: &[&str]| BedrockSchemaProperty {
        default: Some(default),
        types: types.iter().map(|kind| (*kind).to_owned()).collect(),
        ..Default::default()
    };
    let choices = serde_json::json!(["campfire", "fire"]);
    let list = property(choices.clone(), &["array"]);
    assert_eq!(schema_value_snippet(&list), "[${1}]");
    let open = property(choices.clone(), &["array", "string"]);
    assert_eq!(schema_value_snippet(&open), "${1}");
    let size = property(serde_json::json!([16, 16]), &["array"]);
    assert_eq!(schema_value_snippet(&size), "[\n\t16,\n\t16\n]");
    let live = CompletionPropertyMetadata {
        types: ["array".to_owned()].into_iter().collect(),
        default: Some(choices),
        ..Default::default()
    }
    .into_live("", Some(false));
    assert_eq!((&*live.snippet, &*live.starter), ("[${1}]", "[]"));
}
