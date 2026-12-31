//! Compiles the property menus of the bundled schemas, for
//! `cargo bedrock-data`: one table per chunk, for every schema an object at
//! some path can have.
//!
//! A menu is the walk a request would make, made once. Where that walk asks
//! something, what it leads to gets a slot; format versions are only told
//! apart where a bound changes something, as sets of [`Mask`] bits.

use super::*;
use crate::schema_ir::menus::{Columns, Group, GroupKind, Part, RecordWords};
use crate::schema_ir::{word, Tag, Word, NULL};
use crate::schema_keywords::FormatRequirement;
use std::cell::RefCell;
use std::rc::Rc;

/// Every condition a menu has, and every document it names, fits in these.
const MAX_SLOTS: usize = 1 << (32 - table::SLOT_SHIFT);
/// Requirements on the project's settings one property may have.
const MAX_SETTINGS: usize = 3;

thread_local! {
    static BOUNDS: RefCell<Option<Vec<FormatRequirement>>> = const { RefCell::new(None) };
}

/// Notes a format-version bound something read, for the record compiled now.
pub(crate) fn note_bound(requirement: FormatRequirement) {
    BOUNDS.with_borrow_mut(|bounds| {
        if let Some(bounds) = bounds {
            if !bounds.contains(&requirement) {
                bounds.push(requirement);
            }
        }
    });
}

/// The format versions something applies to; see [`Menus::band`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
struct Mask([u64; 4]);

impl Mask {
    fn one(bit: usize) -> Self {
        let mut mask = Self::default();
        mask.0[bit / 64] |= 1 << (bit % 64);
        mask
    }

    fn and(self, other: Self) -> Self {
        Self(std::array::from_fn(|at| self.0[at] & other.0[at]))
    }

    fn or(self, other: Self) -> Self {
        Self(std::array::from_fn(|at| self.0[at] | other.0[at]))
    }

    fn without(self, other: Self) -> Self {
        Self(std::array::from_fn(|at| self.0[at] & !other.0[at]))
    }

    fn is_empty(self) -> bool {
        self == Self::default()
    }

    fn has(self, other: Self) -> bool {
        self.and(other) == other
    }
}

type Node = Schema<'static>;

/// What a record shows, before its texts have words.
#[derive(Debug, Default, PartialEq, Eq, Hash)]
struct Text {
    texts: [Option<String>; 4],
    snippet: String,
    starter: String,
    deprecated: bool,
    hidden: bool,
    live: bool,
}

/// A property for some format versions and settings.
#[derive(Clone)]
struct Variant {
    mask: Mask,
    settings: Vec<Setting>,
    text: Rc<Text>,
}

/// A node with requirements, its document, and whether the project meets them.
#[derive(Clone, Copy)]
struct Setting(Node, &'static str, bool);

impl PartialEq for Setting {
    fn eq(&self, other: &Self) -> bool {
        self.0.id() == other.0.id() && self.2 == other.2
    }
}

/// A property's metadata, with what decided it.
struct Probe<'a> {
    metadata: CompletionPropertyMetadata,
    schemas: &'a EmbeddedSchemas,
    failing: &'a [String],
    settings: Vec<(String, Node, &'static str)>,
    /// A project value came before every known one.
    undecided: bool,
    /// The schema at hand is in a list of vanilla's names.
    in_names: bool,
    /// The first value is one of vanilla's names.
    has_name: bool,
}

impl Probe<'_> {
    fn authored(&self, schema: Schema<'_>) -> Option<Node> {
        let authored = schema.chunk().authored(schema);
        lasting(self.schemas.bundle, authored)
    }
}

/// `node` of the process's bundle, for as long as that is there.
fn lasting(bundle: &'static SchemaBundle, node: Schema<'_>) -> Option<Node> {
    let node = node.canonical();
    Some(bundle.same_chunk(node.chunk())?.node(node.word()))
}

/// The settings `schema`, as authored, requires of a project.
fn required_settings(schema: Node) -> Option<String> {
    let mut requires = schema.get("x-salp-requires")?.to_value();
    let object = requires.as_object_mut()?;
    object.remove("formatVersion");
    (!object.is_empty()).then(|| requires.to_string())
}

impl<'s> SchemaMetadataSink<'s> for Probe<'_> {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataSink::request(&self.metadata)
    }

    fn enter(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        self.in_names = schema_path.starts_with(VANILLA_NAMES);
        let varies = |schema: Node| {
            schema.get("x-salp-reference").is_some()
                || schema.get("x-salp-completion").is_some()
                || schema
                    .get("x-salp-version")
                    .is_some_and(|range| range.get("target").is_some())
        };
        if self.metadata.wants_values() && self.authored(schema).is_some_and(varies) {
            self.undecided = true;
        }
        true
    }

    fn hides(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        let Some(authored) = self.authored(schema) else {
            return schema.get("doNotSuggest").and_then(Schema::as_bool) == Some(true);
        };
        if authored.get("doNotSuggest").and_then(Schema::as_bool) == Some(true) {
            return true;
        }
        let Some(settings) = required_settings(authored) else {
            return false;
        };
        let fails = self.failing.contains(&settings);
        if !self.settings.iter().any(|(known, ..)| *known == settings) {
            let path = self.schemas.bundle.key(schema_path);
            let path = path.expect("bundled schemas are in documents");
            self.settings.push((settings, authored, path));
        }
        fails
    }

    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
        self.metadata.record_field(field);
    }

    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>, is_const: bool) {
        self.has_name |= self.in_names && self.metadata.first_value_option.is_none();
        self.metadata.record_value(value, description, is_const);
    }

    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions) {
        self.metadata.record_value_set(values, descriptions);
    }

    fn wants_values(&self) -> bool {
        self.metadata.wants_values()
    }

    fn wants_descriptions(&self) -> bool {
        false
    }
}

/// Where a walk is: below a slot, in the format versions of a mask.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Scope {
    slot: usize,
    mask: Mask,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Ask {
    Version(Mask),
    If(Word),
    Union(Word),
    Has(Word),
    Settings(Word),
}

struct Condition {
    ask: Ask,
    document: &'static str,
    parent: usize,
    slots: usize,
}

struct Slot {
    parent: usize,
    /// The format versions it can hold in.
    mask: Mask,
    condition: usize,
}

struct Entry {
    name: &'static str,
    key: Node,
    scope: Scope,
    slot: usize,
    is_required: bool,
    property: Node,
    document: &'static str,
    /// The `properties` that declare it.
    holder: Node,
    text: Rc<Text>,
}

enum Piece {
    List(Vec<Entry>),
    Source(Word, &'static str, usize),
    /// The menu of another node, for the versions of a mask.
    Link(Word, Mask),
}

struct Compiler<'c> {
    /// The catalog, whose context names no format version.
    catalog: &'c BedrockCatalog,
    bundle: &'static SchemaBundle,
    /// The catalog for a document of each version band.
    bands: Vec<(DocumentVersion, OnceLock<BedrockCatalog>)>,
    /// Every bound of a schema, packed.
    bounds: Vec<u32>,
    all: Mask,
    properties: RefCell<Variants>,
}

/// The variants of each property compiled so far, by its node and document.
type Variants = HashMap<(schema_ir::NodeId, usize), Rc<[Variant]>>;

/// Why a schema gets no menu: requests walk it instead.
type Unfit = &'static str;

impl BedrockCatalog {
    /// Each chunk's menu table, by the chunk's name, to follow its bytes.
    pub(crate) fn compile_menus(&self) -> Result<Vec<(String, Vec<u8>)>, String> {
        let error = |error: BedrockSchemaError| error.to_string();
        let bundle = self.schemas.bundle;
        let mut documents = Vec::new();
        for key in bundle.keys() {
            let root = self.schemas.raw(key).map_err(error)?;
            documents.push((
                key,
                lasting(bundle, root).ok_or("the bundle has no such chunk")?,
            ));
        }
        let compiler = Compiler::new(self, bundle, &documents)?;
        let mut tables: BTreeMap<usize, BTreeMap<Word, Menu>> = BTreeMap::new();
        let mut places = compiler.places(&documents);
        let mut known: HashSet<_> = places.iter().map(|(node, _)| node.id()).collect();
        let mut next = 0;
        while let Some(&(node, document)) = places.get(next) {
            next += 1;
            let place = node.chunk().bundle_place().ok_or("no bundled chunk")? as usize;
            let menu = match compiler.linked(node, document) {
                Some(links) => compiler.links(node, links, |target| {
                    if known.insert(target.0.id()) {
                        places.push(target);
                    }
                }),
                None => compiler.menu(node, document),
            };
            // A schema without a menu is walked.
            let Ok(Some(menu)) = menu else { continue };
            let place = tables.entry(place).or_default();
            place.insert(node.word(), menu);
        }
        let chunk = |place: usize| bundle.bundled(place).ok_or("a chunk is not loaded");
        let mut shared = Records::new(chunk(0)?);
        // Tables name records of the common chunk, so its own is last.
        tables.entry(0).or_default();
        let mut outputs = Vec::new();
        for (place, menus) in tables.into_iter().rev() {
            let mut own = Records::new(chunk(place)?);
            let numbers = own.number(&menus, &mut shared);
            let records = if place == 0 { &shared } else { &own };
            let columns = columns(&compiler, menus, numbers, records)?;
            outputs.push((bundle.name(place).to_owned(), columns.encode()));
        }
        Ok(outputs)
    }
}

/// The subschemas of `node` in the positions [`schema_ir`] projects.
fn children(node: Node) -> Vec<Node> {
    let mut found = Vec::new();
    for (keyword, value) in node.as_object().into_iter().flatten() {
        if schema_ir::SCHEMA_MAPS.contains(&keyword) {
            found.extend(value.as_object().into_iter().flatten().map(|it| it.1));
        } else if schema_ir::SCHEMA_KEYWORDS.contains(&keyword) {
            match value.as_array() {
                Some(items) => found.extend(items),
                None => found.push(value),
            }
        }
    }
    found.retain(|node| node.is_object());
    found
}

impl<'c> Compiler<'c> {
    fn new(
        catalog: &'c BedrockCatalog,
        bundle: &'static SchemaBundle,
        documents: &[(&'static str, Node)],
    ) -> Result<Self, String> {
        let mut bounds = BTreeSet::new();
        let mut seen = HashSet::new();
        let mut stack: Vec<Node> = documents.iter().map(|(_, root)| *root).collect();
        while let Some(node) = stack.pop() {
            if !seen.insert(node.id()) {
                continue;
            }
            let range = node
                .get("x-salp-requires")
                .and_then(|requires| requires.get("formatVersion"));
            for bound in ["minimum", "maximum", "exclusiveMaximum"] {
                let bound = range.and_then(|range| range.get(bound)?.as_str());
                if let DocumentVersion::Numeric(version) = DocumentVersion::parse(bound) {
                    bounds.insert(
                        table::pack_version(version)
                            .ok_or_else(|| format!("{version:?} is no format version"))?,
                    );
                }
            }
            stack.extend(children(node));
        }
        let bounds: Vec<u32> = bounds.into_iter().collect();
        let mut versions = Vec::new();
        for bound in &bounds {
            let version = [bound >> 24, bound >> 12 & 0xfff, bound & 0xfff];
            versions.push(DocumentVersion::Numeric(match version {
                [0, 0, 0] => [0, 0, 0],
                [major, 0, 0] => [major - 1, u32::MAX, u32::MAX],
                [major, minor, 0] => [major, minor - 1, u32::MAX],
                [major, minor, patch] => [major, minor, patch - 1],
            }));
            versions.push(DocumentVersion::Numeric(version));
        }
        versions.push(DocumentVersion::Numeric([u32::MAX; 3]));
        versions.push(DocumentVersion::Beta);
        versions.push(DocumentVersion::Unknown);
        if versions.len() > 256 {
            return Err("the schemas have too many format version bounds".into());
        }
        Ok(Self {
            catalog,
            bundle,
            all: (0..versions.len()).fold(Mask::default(), |all, bit| all.or(Mask::one(bit))),
            bands: versions
                .into_iter()
                .map(|version| (version, OnceLock::new()))
                .collect(),
            bounds,
            properties: RefCell::default(),
        })
    }

    fn band(&self, band: usize) -> &BedrockCatalog {
        let (version, catalog) = &self.bands[band];
        catalog.get_or_init(|| {
            let mut catalog = self.catalog.clone();
            catalog.schemas.context =
                Arc::new(catalog.schemas.context.with_document_version(*version));
            catalog
        })
    }

    /// The versions that meet `requirement`.
    fn admitted(&self, requirement: FormatRequirement) -> Mask {
        (self.bands.iter().enumerate())
            .filter(|(_, (version, _))| requirement.admits_version(*version))
            .fold(Mask::default(), |mask, (bit, _)| mask.or(Mask::one(bit)))
    }

    fn bound(&self, node: Node) -> Mask {
        crate::schema_keywords::format_requirement(node)
            .map_or(self.all, |requirement| self.admitted(requirement))
    }

    /// The document and the node a reference of `document` names.
    fn follow(&self, document: &str, reference: &str) -> Option<(&'static str, Node)> {
        let (name, fragment) = reference.split_once('#').unwrap_or((reference, ""));
        let key = self.catalog.reference_document(document, name)?;
        let root = self.catalog.schemas.raw(key).ok()?;
        let node = lasting(self.bundle, root.pointer(fragment)?)?;
        Some((self.bundle.key(key)?, node))
    }

    /// Every schema a path can end at, with a document that has it.
    fn places(&self, documents: &[(&'static str, Node)]) -> Vec<(Node, &'static str)> {
        let mut places = Vec::new();
        let mut known = HashSet::new();
        let mut add = |mut node: Node, mut document: &'static str| {
            for _ in 0..MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
                let Some(reference) = only_reference(node) else {
                    if node.is_object() && known.insert(node.id()) {
                        places.push((node.canonical(), document));
                    }
                    return;
                };
                let Some((to, referenced)) = self.follow(document, reference) else {
                    return;
                };
                (document, node) = (to, referenced);
            }
        };
        let mut seen = HashSet::new();
        for &(document, root) in documents {
            add(root, document);
            let mut stack = vec![root];
            while let Some(node) = stack.pop() {
                if !seen.insert(node.id()) {
                    continue;
                }
                for keyword in ["properties", "patternProperties"] {
                    let members = node.get(keyword).and_then(Schema::as_object);
                    for (_, child) in members.into_iter().flatten() {
                        add(child, document);
                    }
                }
                for keyword in ["additionalProperties", "items"] {
                    if let Some(child) = node.get(keyword) {
                        match child.as_array() {
                            Some(tuple) => tuple.iter().for_each(|child| add(child, document)),
                            None => add(child, document),
                        }
                    }
                }
                stack.extend(children(node));
            }
        }
        places
    }

    /// The property `node` of `document` in every version and with all
    /// settings that make a difference.
    fn variants(&self, node: Node, document: &'static str) -> Result<Rc<[Variant]>, Unfit> {
        let key = (node.id(), document.as_ptr() as usize);
        if let Some(known) = self.properties.borrow().get(&key) {
            return Ok(Rc::clone(known));
        }
        let unknown = self.bands.len() - 1;
        let mut bounds = Vec::new();
        let mut read: Vec<Option<Rc<Read>>> = vec![None; self.bands.len()];
        read[unknown] = Some(Rc::new(self.read(unknown, node, document, &mut bounds)?));
        // A version can lead to more bounds.
        let mut classes: HashMap<Vec<bool>, (usize, Mask)>;
        loop {
            let known = bounds.len();
            classes = HashMap::new();
            for (band, (version, _)) in self.bands.iter().enumerate().rev() {
                let answers = bounds.iter().map(|bound| bound.admits_version(*version));
                let class = classes
                    .entry(answers.collect())
                    .or_insert((band, Mask::default()));
                class.1 = class.1.or(Mask::one(band));
            }
            for (band, _) in classes.values() {
                if read[*band].is_none() {
                    read[*band] = Some(Rc::new(self.read(*band, node, document, &mut bounds)?));
                }
            }
            if bounds.len() == known {
                break;
            }
        }
        let mut found: Vec<(Mask, Rc<Read>)> = Vec::new();
        for (band, mask) in classes.into_values() {
            let read = read[band].clone().expect("every class was read");
            match found.iter_mut().find(|(_, known)| *known == read) {
                Some((known, _)) => *known = known.or(mask),
                None => found.push((mask, read)),
            }
        }
        found.sort_by_key(|(mask, _)| std::cmp::Reverse(*mask));
        let variants: Rc<[Variant]> = found
            .into_iter()
            .flat_map(|(mask, read)| {
                read.0
                    .iter()
                    .map(|(settings, text)| Variant {
                        mask,
                        settings: settings.clone(),
                        text: Rc::clone(text),
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        self.properties
            .borrow_mut()
            .insert(key, Rc::clone(&variants));
        Ok(variants)
    }

    /// The property in one version, for every combination of the settings it
    /// asks for.
    fn read(
        &self,
        band: usize,
        node: Node,
        document: &'static str,
        bounds: &mut Vec<FormatRequirement>,
    ) -> Result<Read, Unfit> {
        let catalog = self.band(band);
        let live = catalog
            .in_context(node, document)
            .map_err(|_| "a schema has no projection")?;
        let mut read = |failing: &[String]| {
            let mut probe = Probe {
                metadata: Default::default(),
                schemas: &catalog.schemas,
                failing,
                settings: Vec::new(),
                undecided: false,
                in_names: false,
                has_name: false,
            };
            let before = BOUNDS.replace(Some(std::mem::take(bounds)));
            let objectish = catalog.completion_metadata(live, document, &mut probe);
            *bounds = BOUNDS.replace(before).unwrap_or_default();
            let is_live = probe.undecided && probe.metadata.default.is_none();
            let is_open = is_live && !probe.has_name;
            let property = probe.metadata.into_live("", objectish);
            let text = if property.hidden {
                Text {
                    texts: [
                        property.title,
                        property.description,
                        property.markdown,
                        None,
                    ],
                    hidden: true,
                    ..Default::default()
                }
            } else {
                Text {
                    texts: [
                        property.title,
                        property.description,
                        property.markdown,
                        property.sort_text,
                    ],
                    // What the project has is not in the bundle, but what
                    // vanilla has instead is.
                    snippet: if is_open {
                        String::new()
                    } else {
                        property.snippet.into_owned()
                    },
                    starter: if is_open {
                        String::new()
                    } else {
                        property.starter
                    },
                    deprecated: property.deprecated,
                    hidden: false,
                    live: is_live,
                }
            };
            (Rc::new(text), probe.settings)
        };
        // Settings that fail can lead to more of them.
        let mut asked: Vec<(String, Node, &'static str)> = Vec::new();
        loop {
            let known = asked.len();
            let mut found = Vec::new();
            for failing in 0..1usize << known {
                let fails = |at: &usize| failing >> at & 1 != 0;
                let names: Vec<String> = (0..known)
                    .filter(fails)
                    .map(|at| asked[at].0.clone())
                    .collect();
                let (text, settings) = read(&names);
                let settled: Vec<Setting> = (0..known)
                    .map(|at| Setting(asked[at].1, asked[at].2, !fails(&at)))
                    .collect();
                found.push((settled, text));
                for setting in settings {
                    if !asked.iter().any(|(known, ..)| *known == setting.0) {
                        asked.push(setting);
                    }
                }
            }
            if asked.len() > MAX_SETTINGS {
                return Err("a property requires too many settings");
            }
            if asked.len() == known {
                if found.iter().all(|(_, text)| *text == found[0].1) {
                    found.truncate(1);
                    found[0].0.clear();
                }
                return Ok(Read(found));
            }
        }
    }

    /// Whether `propertyNames` of `node` can list names.
    fn may_list(&self, node: Node, document: &str, depth: usize) -> bool {
        const LISTS: [&str; 5] = [
            "enum",
            "const",
            "x-salp-reference",
            "x-salp-completion",
            "x-salp-version",
        ];
        if depth > 16 || LISTS.iter().any(|keyword| node.get(keyword).is_some()) {
            return true;
        }
        let referenced = (node.get("$ref").and_then(Schema::as_str))
            .and_then(|reference| self.follow(document, reference));
        referenced.is_some_and(|(to, node)| self.may_list(node, to, depth + 1))
            || ["allOf", "anyOf", "oneOf"]
                .iter()
                .filter_map(|keyword| node.get(keyword)?.as_array())
                .flatten()
                .chain(["if", "then", "else"].iter().filter_map(|it| node.get(it)))
                .any(|branch| self.may_list(branch, document, depth + 1))
    }

    /// The other schemas that have all `node` offers, at most one of them in
    /// any version; `None` if it has something of its own or merges some.
    fn linked(&self, node: Node, document: &'static str) -> Option<Vec<Link>> {
        let links = self.offered(node, document, self.all, &mut Vec::new());
        (!links.iter().any(|link| link.1.id() == node.id())).then_some(links)
    }

    /// The schemas with what `node` offers in the versions of `mask`: itself,
    /// unless each version leads to one other.
    fn offered(
        &self,
        node: Node,
        document: &'static str,
        mask: Mask,
        above: &mut Vec<schema_ir::NodeId>,
    ) -> Vec<Link> {
        const OWN: [&str; 4] = [
            "properties",
            "propertyNames",
            "dependentSchemas",
            "dependencies",
        ];
        let mask = mask.and(self.bound(node));
        if mask.is_empty() || is_plain_value(node) || above.contains(&node.id()) {
            return Vec::new();
        }
        let itself = || match self.menu(node, document) {
            Ok(None) => Vec::new(),
            _ => vec![(mask, node.canonical(), document)],
        };
        if names_properties(node) || OWN.iter().any(|keyword| node.get(keyword).is_some()) {
            return itself();
        }
        let mut ways = Vec::new();
        if let Some(reference) = node.get("$ref").and_then(Schema::as_str) {
            let to = self.follow(document, reference);
            ways.extend(to.map(|(document, node)| (mask, node, document)));
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            let branches = node.get(keyword).and_then(Schema::as_array);
            let Some(branches) = branches else { continue };
            let offers = |branch: Node| !is_plain_value(branch);
            if keyword != "allOf" && !self.is_choice(branches, mask) && branches.iter().any(offers)
            {
                return itself();
            }
            ways.extend(branches.iter().map(|branch| (mask, branch, document)));
        }
        if let Some(condition) = node.get("if") {
            let Some(masks) = self.known_ways(condition, mask) else {
                return itself();
            };
            for (keyword, mask) in ["then", "else"].into_iter().zip(masks) {
                ways.extend(node.get(keyword).map(|way| (mask, way, document)));
            }
        }
        above.push(node.id());
        let mut links: Vec<Link> = Vec::new();
        let mut is_merged = false;
        for (mask, way, document) in ways {
            for link in self.offered(way, document, mask, above) {
                is_merged |= links.iter().any(|known| !known.0.and(link.0).is_empty());
                match links.iter_mut().find(|known| known.1.id() == link.1.id()) {
                    Some(known) => known.0 = known.0.or(link.0),
                    None => links.push(link),
                }
            }
        }
        above.pop();
        if is_merged {
            return itself();
        }
        links
    }

    /// Whether each of `branches` bounds the version and at most one is met
    /// by any of `mask`: such a union has no other choice to make.
    fn is_choice(&self, branches: schema_ir::Array<'static>, mask: Mask) -> bool {
        let mut met = Mask::default();
        branches.iter().all(|branch| {
            let bound = self.bound(branch).and(mask);
            let is_apart = met.and(bound).is_empty();
            met = met.or(bound);
            branch.has_format_bound() && is_apart
        })
    }

    /// The versions of `mask` in which `condition` holds and in which it does
    /// not, if no object decides that.
    fn known_ways(&self, condition: Node, mask: Mask) -> Option<[Mask; 2]> {
        let bound = self.bound(condition);
        // Without a place, no owner is known.
        let holds = if self.catalog.knows_owner(condition, 0).is_some() {
            true
        } else if condition.has_dynamic() {
            return None;
        } else {
            schema_condition_matches(condition, None::<&Value>)?
        };
        Some(if holds {
            [mask.and(bound), mask.without(bound)]
        } else {
            [Mask::default(), mask]
        })
    }

    fn links(
        &self,
        node: Node,
        links: Vec<Link>,
        mut add: impl FnMut((Node, &'static str)),
    ) -> Result<Option<Menu>, Unfit> {
        let mut parts = Vec::new();
        for (mask, target, document) in links {
            add((target, document));
            let word = word_in(node.chunk(), target).ok_or("a schema is in another chunk")?;
            parts.push(Piece::Link(word, mask));
        }
        Ok((!parts.is_empty()).then_some(Menu {
            parts,
            conditions: Vec::new(),
            lists_names: false,
        }))
    }

    fn menu(&self, node: Node, document: &'static str) -> Result<Option<Menu>, Unfit> {
        let mut walk = MenuWalk {
            compiler: self,
            chunk: node.chunk(),
            slots: vec![Slot {
                parent: 0,
                mask: self.all,
                condition: usize::MAX,
            }],
            conditions: Vec::new(),
            asked: HashMap::new(),
            parts: Vec::new(),
            visited: HashMap::new(),
            lists_names: false,
        };
        let scope = Scope {
            slot: 0,
            mask: self.all,
        };
        walk.walk(node, document, scope, 0)?;
        walk.finish()
    }
}

/// A schema that has a menu, with its document, for some versions.
type Link = (Mask, Node, &'static str);

/// A property's texts by the settings it asks for.
#[derive(PartialEq)]
struct Read(Vec<(Vec<Setting>, Rc<Text>)>);

struct MenuWalk<'m, 'c> {
    compiler: &'m Compiler<'c>,
    chunk: &'static Chunk,
    slots: Vec<Slot>,
    conditions: Vec<Condition>,
    /// Each condition's first slot, by its question and the slot it is in.
    asked: HashMap<(Ask, usize), usize>,
    parts: Vec<Piece>,
    visited: HashMap<schema_ir::NodeId, Vec<Scope>>,
    lists_names: bool,
}

/// `node` as a word of `chunk`.
fn word_in(chunk: &Chunk, node: Schema<'_>) -> Option<Word> {
    let node = node.canonical();
    if matches!(node.tag(), Tag::Const | Tag::Int | Tag::Keyword)
        || std::ptr::eq(node.chunk(), chunk)
    {
        return Some(node.word());
    }
    let link = (chunk.links().iter()).position(|link| std::ptr::eq(&**link, node.chunk()))?;
    let (_, at) = node.position();
    Some(word(node.tag(), link + 1, at as usize))
}

impl MenuWalk<'_, '_> {
    fn operand(&self, node: Node) -> Result<Word, Unfit> {
        word_in(self.chunk, node).ok_or("a condition is in another chunk")
    }

    /// The first slot of a condition below `slot`.
    fn ask(&mut self, ask: Ask, document: &'static str, scope: Scope, count: usize) -> usize {
        let parent = scope.slot;
        if let Some(&first) = self.asked.get(&(ask, parent)) {
            return first;
        }
        let first = self.slots.len();
        let mask = match ask {
            Ask::Version(mask) => mask,
            _ => self.slots[parent].mask,
        };
        for _ in 0..count {
            self.slots.push(Slot {
                parent,
                mask,
                condition: self.conditions.len(),
            });
        }
        self.conditions.push(Condition {
            ask,
            document,
            parent,
            slots: count,
        });
        self.asked.insert((ask, parent), first);
        first
    }

    /// The slot that holds exactly in `scope`.
    fn slot(&mut self, scope: Scope) -> usize {
        let within = scope.mask.and(self.slots[scope.slot].mask);
        if within == self.slots[scope.slot].mask {
            return scope.slot;
        }
        self.ask(Ask::Version(within), "", scope, 1)
    }

    /// `scope` with its versions checked, to ask something in.
    fn settled(&mut self, scope: Scope) -> Scope {
        Scope {
            slot: self.slot(scope),
            ..scope
        }
    }

    /// Whether `known` holds wherever `scope` does.
    fn implies(&self, scope: Scope, known: Scope) -> bool {
        let mut slot = scope.slot;
        while slot != known.slot {
            if slot == 0 {
                return false;
            }
            slot = self.slots[slot].parent;
        }
        known.mask.has(scope.mask.and(self.slots[scope.slot].mask))
    }

    fn walk(
        &mut self,
        node: Node,
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let compiler = self.compiler;
        let scope = Scope {
            mask: scope.mask.and(compiler.bound(node)),
            ..scope
        };
        if scope.mask.and(self.slots[scope.slot].mask).is_empty() || !node.is_object() {
            return Ok(());
        }
        if depth > MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
            return Err("a schema is too deep");
        }
        if let Some(names) = node.get("propertyNames") {
            self.lists_names |= compiler.may_list(names, document, 0);
        }
        if names_properties(node) {
            let slot = self.slot(scope);
            let word = self.operand(node)?;
            self.parts.push(Piece::Source(word, document, slot));
        }
        if let Some(holder) = node.get("properties") {
            self.properties(node, holder, document, scope)?;
        }
        // Projection moves the reference of a schema with requirements to the
        // end of its `allOf`.
        let is_last = node.tag() == Tag::Dynamic && node.get("x-salp-requires").is_some();
        if !is_last {
            self.reference(node, document, scope, depth)?;
        }
        for branch in node
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            self.walk(branch, document, scope, depth + 1)?;
        }
        if is_last {
            self.reference(node, document, scope, depth)?;
        }
        for keyword in ["anyOf", "oneOf"] {
            if let Some(union) = node.get(keyword).filter(|union| union.is_array()) {
                self.union(union, document, scope, depth)?;
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            let Some(dependents) = node.get(keyword).and_then(Schema::as_object) else {
                continue;
            };
            for member in 0..dependents.len() {
                let (_, branch) = dependents.member(member).expect("in range");
                if branch.is_object() {
                    let name = self.operand(dependents.key_node(member))?;
                    let within = self.settled(scope);
                    let slot = self.ask(Ask::Has(name), "", within, 1);
                    self.walk(branch, document, Scope { slot, ..scope }, depth + 1)?;
                }
            }
        }
        if let Some(condition) = node.get("if") {
            let ways = ["then", "else"].map(|keyword| node.get(keyword));
            self.condition(condition, ways, document, scope, depth)?;
        }
        Ok(())
    }

    fn reference(
        &mut self,
        node: Node,
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let referenced = (node.get("$ref").and_then(Schema::as_str))
            .and_then(|reference| self.compiler.follow(document, reference));
        let Some((to, referenced)) = referenced else {
            return Ok(());
        };
        let known = self.visited.get(&referenced.id());
        if known.is_some_and(|known| known.iter().any(|known| self.implies(scope, *known))) {
            return Ok(());
        }
        self.visited.entry(referenced.id()).or_default().push(scope);
        self.walk(referenced, to, scope, depth + 1)
    }

    fn union(
        &mut self,
        union: Node,
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let branches = union.as_array().expect("the caller checked");
        let within = scope.mask.and(self.slots[scope.slot].mask);
        let offers = |branch: Node| !is_plain_value(branch);
        if self.compiler.is_choice(branches, within) || !branches.iter().any(offers) {
            for branch in branches {
                self.walk(branch, document, scope, depth + 1)?;
            }
            return Ok(());
        }
        let operand = self.operand(union)?;
        let settled = self.settled(scope);
        let first = self.ask(Ask::Union(operand), document, settled, branches.len());
        for (slot, branch) in (first..).zip(branches) {
            self.walk(branch, document, Scope { slot, ..scope }, depth + 1)?;
        }
        Ok(())
    }

    fn condition(
        &mut self,
        condition: Node,
        ways: [Option<Node>; 2],
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let scopes = match self.compiler.known_ways(condition, scope.mask) {
            Some(ways) => ways.map(|mask| Scope { mask, ..scope }),
            None => {
                let operand = self.operand(condition)?;
                let settled = self.settled(scope);
                let first = self.ask(Ask::If(operand), document, settled, 2);
                [first, first + 1].map(|slot| Scope { slot, ..scope })
            }
        };
        for (way, scope) in ways.into_iter().zip(scopes) {
            if let Some(way) = way {
                self.walk(way, document, scope, depth + 1)?;
            }
        }
        Ok(())
    }

    fn properties(
        &mut self,
        node: Node,
        holder: Node,
        document: &'static str,
        scope: Scope,
    ) -> Result<(), Unfit> {
        let Some(properties) = holder.as_object() else {
            return Ok(());
        };
        let required = node.get("required").and_then(Schema::as_array);
        let mut entries = Vec::new();
        for member in 0..properties.len() {
            let (name, property) = properties.member(member).expect("in range");
            let is_required = required.is_some_and(|required| required.contains_str(name));
            for variant in self.compiler.variants(property, document)?.iter() {
                let mut scope = Scope {
                    mask: scope.mask.and(variant.mask),
                    ..scope
                };
                if scope.mask.and(self.slots[scope.slot].mask).is_empty() {
                    continue;
                }
                for &Setting(settings, path, holds) in &variant.settings {
                    let operand = self.operand(settings)?;
                    let settled = self.settled(scope);
                    let first = self.ask(Ask::Settings(operand), path, settled, 2);
                    scope.slot = first + usize::from(!holds);
                }
                entries.push(Entry {
                    name,
                    key: properties.key_node(member),
                    slot: self.slot(scope),
                    scope,
                    is_required,
                    property: property.canonical(),
                    document,
                    holder: holder.canonical(),
                    text: Rc::clone(&variant.text),
                });
            }
        }
        match self.parts.last_mut() {
            Some(Piece::List(list)) => list.extend(entries),
            _ => self.parts.push(Piece::List(entries)),
        }
        Ok(())
    }

    /// Drops what changes nothing, and sorts the rest.
    fn finish(mut self) -> Result<Option<Menu>, Unfit> {
        struct Known {
            scope: Scope,
            is_required: bool,
            shows: [bool; 3],
        }
        let mut parts = std::mem::take(&mut self.parts);
        let mut known: HashMap<&'static str, Vec<Known>> = HashMap::new();
        for part in &mut parts {
            let Piece::List(entries) = part else { continue };
            entries.retain(|entry| {
                let first = known.entry(entry.name).or_default();
                let mut before = first
                    .iter()
                    .filter(|known| self.implies(entry.scope, known.scope))
                    .peekable();
                let shows = [0, 1, 2].map(|text| entry.text.texts[text].is_some());
                let mut adds = before.peek().is_none();
                let (mut requires, mut shown) = (false, [false; 3]);
                for known in before {
                    requires |= known.is_required;
                    shown = std::array::from_fn(|text| shown[text] || known.shows[text]);
                }
                adds |= entry.is_required && !requires;
                // The description stands in for a title or a Markdown one.
                adds |= shows[0] && !shown[0] || shows[2] && !shown[2];
                adds |= shows[1] && !shown[1] && !(shown[0] && shown[2]);
                if adds {
                    first.push(Known {
                        scope: entry.scope,
                        is_required: entry.is_required,
                        shows,
                    });
                }
                adds
            });
        }
        parts.retain(|part| !matches!(part, Piece::List(entries) if entries.is_empty()));
        if parts.is_empty() && !self.lists_names {
            return Ok(None);
        }
        // Keep the conditions something needs, and number their slots anew.
        let mut used = vec![false; self.conditions.len()];
        let slots = parts.iter().flat_map(|part| match part {
            Piece::List(entries) => entries.iter().map(|entry| entry.slot).collect(),
            Piece::Source(_, _, slot) => vec![*slot],
            Piece::Link(..) => Vec::new(),
        });
        for mut slot in slots.collect::<Vec<_>>() {
            while slot != 0 {
                used[self.slots[slot].condition] = true;
                slot = self.slots[slot].parent;
            }
        }
        // In an order of their own, so that menus that differ in the order of
        // their schemas alone are one.
        let mut conditions: Vec<(usize, Condition)> = std::mem::take(&mut self.conditions)
            .into_iter()
            .enumerate()
            .filter(|(condition, _)| used[*condition])
            .collect();
        let depth = |mut slot: usize| {
            let mut depth = 0;
            while slot != 0 {
                slot = self.slots[slot].parent;
                depth += 1;
            }
            depth
        };
        conditions.sort_by_cached_key(|(_, condition)| (depth(condition.parent), condition.ask));
        let mut firsts = vec![0; used.len()];
        let mut next = 1;
        for (at, condition) in &conditions {
            firsts[*at] = next;
            next += condition.slots;
        }
        if next > MAX_SLOTS {
            return Err("a menu has too many conditions");
        }
        let mut places = vec![0; self.slots.len()];
        for (slot, place) in places.iter_mut().enumerate().skip(1) {
            let condition = self.slots[slot].condition;
            if used[condition] {
                *place = firsts[condition];
                firsts[condition] += 1;
            }
        }
        let mut conditions: Vec<_> = conditions.into_iter().map(|it| it.1).collect();
        for condition in &mut conditions {
            condition.parent = places[condition.parent];
        }
        for part in &mut parts {
            match part {
                Piece::List(entries) => {
                    for entry in entries {
                        entry.slot = places[entry.slot];
                    }
                }
                Piece::Source(_, _, slot) => *slot = places[*slot],
                Piece::Link(..) => {}
            }
        }
        Ok(Some(Menu {
            parts,
            conditions,
            lists_names: self.lists_names,
        }))
    }
}

/// Whether projection adds `properties` the project names.
fn names_properties(node: Node) -> bool {
    if node.tag() != Tag::Dynamic {
        return false;
    }
    let is_properties = |spec: Node, output: &str| {
        spec.get("provider").is_some()
            || spec.get(output).and_then(Schema::as_str) == Some("properties")
    };
    ["x-salp-reference", "x-salp-completion"]
        .iter()
        .filter_map(|keyword| node.get(keyword))
        .any(|spec| {
            let mut stack = vec![spec];
            while let Some(spec) = stack.pop() {
                if is_properties(spec, "output") {
                    return true;
                }
                stack.extend(spec.as_object().into_iter().flatten().map(|it| it.1));
            }
            false
        })
}

/// Whether a branch is only about values that are no objects.
fn is_plain_value(branch: Node) -> bool {
    const OFFERS: [&str; 10] = [
        "$ref",
        "allOf",
        "anyOf",
        "oneOf",
        "if",
        "properties",
        "propertyNames",
        "dependentSchemas",
        "dependencies",
        "x-salp-reference",
    ];
    !branch.is_object()
        || !OFFERS.iter().any(|keyword| branch.get(keyword).is_some())
            && branch.get("x-salp-completion").is_none()
}

struct Menu {
    parts: Vec<Piece>,
    conditions: Vec<Condition>,
    lists_names: bool,
}

/// A record to write; two are one if all of this is equal.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Row {
    words: RecordWords,
    /// Its snippet and its first value.
    value: [String; 2],
    /// The property and its document, where the project has a say.
    live: Option<(Word, &'static str)>,
}

/// The records of one chunk, numbered as they come.
struct Records {
    words: HashMap<&'static str, Word>,
    chunk: &'static Chunk,
    ids: HashMap<Row, u32>,
    rows: Vec<Row>,
}

impl Records {
    fn new(chunk: &'static Chunk) -> Self {
        let mut words = HashMap::new();
        for text in chunk.strings() {
            words.insert(text.as_str().expect("a string"), text.word());
        }
        for common in chunk.links() {
            let common: &'static Arc<Chunk> = common;
            for text in common.strings() {
                let word = word_in(chunk, text).expect("a linked string");
                words
                    .entry(text.as_str().expect("a string"))
                    .or_insert(word);
            }
        }
        for text in schema_ir::keywords::KEYWORDS {
            let id = schema_ir::keywords::keyword_id(text).expect("a keyword");
            words
                .entry(text)
                .or_insert(schema_ir::keywords::keyword_word(id));
        }
        Self {
            words,
            chunk,
            ids: HashMap::new(),
            rows: Vec::new(),
        }
    }

    /// The number of the record, or `None` if this chunk lacks its texts.
    fn add(&mut self, entry: &Entry) -> Option<u32> {
        let text = &entry.text;
        let mut words = [NULL; 5];
        words[0] = word_in(self.chunk, entry.key)?;
        for (word, text) in words[1..].iter_mut().zip(&text.texts) {
            if let Some(text) = text {
                *word = *self.words.get(text.as_str())?;
            }
        }
        let live = if text.live {
            Some((word_in(self.chunk, entry.property)?, entry.document))
        } else {
            None
        };
        let flag = |flag: u8, is_set: bool| if is_set { flag } else { 0 };
        // The first value is what the snippet inserts, most of the time.
        let starter = if starter(&text.snippet) == text.starter {
            String::new()
        } else {
            text.starter.clone()
        };
        let row = Row {
            words: RecordWords {
                words,
                flags: flag(table::DEPRECATED, text.deprecated)
                    | flag(table::HIDDEN, text.hidden)
                    | flag(table::LIVE, text.live)
                    | flag(table::PLAIN, is_plain(entry.name)),
                ..Default::default()
            },
            value: [text.snippet.clone(), starter],
            live,
        };
        let next = self.rows.len() as u32;
        let rows = &mut self.rows;
        Some(*self.ids.entry(row).or_insert_with_key(|row| {
            rows.push(row.clone());
            next
        }))
    }

    /// The record of each entry of `menus`, in their order, here or in the
    /// common chunk: as an entry has it, without a slot.
    fn number(&mut self, menus: &BTreeMap<Word, Menu>, shared: &mut Self) -> Vec<u32> {
        let is_common = std::ptr::eq(self.chunk, shared.chunk);
        let entries = menus.values().flat_map(|menu| &menu.parts);
        let entries = entries.flat_map(|part| match part {
            Piece::List(entries) => entries.as_slice(),
            Piece::Source(..) | Piece::Link(..) => &[],
        });
        let number = |entry: &Entry| {
            if is_common {
                return shared.add(entry).expect("the common chunk has its texts");
            }
            if std::ptr::eq(entry.holder.chunk(), shared.chunk) {
                if let Some(number) = shared.add(entry) {
                    return number | table::COMMON;
                }
            }
            self.add(entry).expect("a chunk has its texts")
        };
        entries.map(number).collect()
    }
}

/// Numbers equal values once.
struct Pool<T>(HashMap<T, u32>, Vec<T>);

impl<T: Clone + Eq + Hash> Pool<T> {
    fn new() -> Self {
        Self(HashMap::new(), Vec::new())
    }

    fn add(&mut self, value: &T) -> u32 {
        if let Some(&at) = self.0.get(value) {
            return at;
        }
        let next = self.1.len() as u32;
        self.0.insert(value.clone(), next);
        self.1.push(value.clone());
        next
    }
}

/// The table of `menus`, whose entries have the records `numbers`.
fn columns(
    compiler: &Compiler<'_>,
    menus: BTreeMap<Word, Menu>,
    numbers: Vec<u32>,
    records: &Records,
) -> Result<Columns, String> {
    let mut masks = Pool::<Mask>::new();
    let mut lists = Pool::<Vec<u32>>::new();
    let mut unique = Pool::<(Vec<Part>, Vec<Group>, u8)>::new();
    let mut values = Pool::<[String; 2]>::new();
    let mut words = Vec::new();
    for row in &records.rows {
        let value = values.add(&row.value);
        let value = u16::try_from(value).map_err(|_| "a menu table has too many values")?;
        words.push(RecordWords {
            value,
            ..row.words.clone()
        });
    }
    let document = |document: &str| {
        let bundle = compiler.catalog.schemas.bundle;
        bundle.position(document).unwrap_or_default() as u32
    };
    let lives = (records.rows.iter())
        .filter_map(|row| row.live)
        .map(|(node, path)| (node, document(path)))
        .collect();
    if records.rows.len() > table::RECORD as usize {
        return Err("a menu table has too many records".into());
    }
    let mut numbers = numbers.into_iter();
    let mut nodes = Vec::new();
    for (node, menu) in menus {
        let parts = (menu.parts.iter()).map(|part| match part {
            Piece::Source(node, path, slot) => Part::Source {
                node: *node,
                slot: *slot as u32,
                document: document(path),
            },
            Piece::Link(node, mask) => Part::Link {
                node: *node,
                mask: masks.add(mask),
            },
            Piece::List(entries) => {
                let entries: Vec<_> = entries.iter().zip(numbers.by_ref()).collect();
                // One order for menus that differ in that of their schemas,
                // except that the first of a name stays the first.
                let mut places: HashMap<&str, u32> = HashMap::new();
                for (entry, number) in &entries {
                    let place = places.entry(entry.name).or_insert(*number);
                    *place = (*place).min(*number);
                }
                let mut list: Vec<(u32, u32)> = entries
                    .iter()
                    .map(|(entry, number)| {
                        let required = if entry.is_required {
                            table::REQUIRED
                        } else {
                            0
                        };
                        let slot = (entry.slot as u32) << table::SLOT_SHIFT;
                        (places[entry.name], number | required | slot)
                    })
                    .collect();
                list.sort_by_key(|(place, _)| *place);
                Part::List(lists.add(&list.into_iter().map(|it| it.1).collect()))
            }
        });
        let parts = parts.collect();
        let groups = (menu.conditions.iter()).map(|condition| {
            let (kind, operand) = match condition.ask {
                Ask::Version(mask) => (GroupKind::Version, masks.add(&mask)),
                Ask::If(node) => (GroupKind::If, node),
                Ask::Union(node) => (GroupKind::Union, node),
                Ask::Has(name) => (GroupKind::Has, name),
                Ask::Settings(node) => (GroupKind::Settings, node),
            };
            Group {
                kind,
                parent: condition.parent as u32,
                slots: condition.slots as u32,
                operand,
                document: document(condition.document),
            }
        });
        let groups = groups.collect();
        let flags = if menu.lists_names {
            table::LISTS_NAMES
        } else {
            0
        };
        nodes.push((node, unique.add(&(parts, groups, flags))));
    }
    debug_assert!(numbers.next().is_none());
    // Of the bounds, those that make a difference here.
    let has = |mask: &Mask, bit: usize| !mask.and(Mask::one(bit)).is_empty();
    let is_bound = |bound: &usize| {
        let bit = bound * 2;
        (masks.1.iter()).any(|mask| (1..3).any(|to| has(mask, bit) != has(mask, bit + to)))
    };
    let bounds: Vec<usize> = (0..compiler.bounds.len()).filter(is_bound).collect();
    let last = compiler.bounds.len() * 2;
    let bits: Vec<usize> = (bounds.iter())
        .flat_map(|bound| [bound * 2, bound * 2 + 1])
        .chain(last..last + 3)
        .collect();
    let masks = (masks.1.iter()).map(|mask| {
        let words = bits.chunks(32).map(|bits| {
            let bits = bits.iter().enumerate();
            bits.fold(0, |word, (at, bit)| word | u32::from(has(mask, *bit)) << at)
        });
        words.collect()
    });
    Ok(Columns {
        nodes,
        menus: unique.1,
        lists: lists.1,
        records: words,
        lives,
        masks: masks.collect(),
        bounds: bounds
            .into_iter()
            .map(|bound| compiler.bounds[bound])
            .collect(),
        texts: values.1.into_iter().flatten().collect(),
    })
}

#[cfg(test)]
impl BedrockCatalog {
    /// Every schema an object can have, with a document that has it, and a
    /// format version for each side of every bound.
    pub(super) fn menu_places(&self) -> (Vec<(Node, &'static str)>, Vec<DocumentVersion>) {
        let bundle = self.schemas.bundle;
        let documents: Vec<_> = (bundle.keys())
            .map(|key| {
                (
                    key,
                    lasting(bundle, self.schemas.raw(key).unwrap()).unwrap(),
                )
            })
            .collect();
        let compiler = Compiler::new(self, bundle, &documents).unwrap();
        let versions = compiler.bands.iter().map(|(version, _)| *version);
        (compiler.places(&documents), versions.collect())
    }
}
