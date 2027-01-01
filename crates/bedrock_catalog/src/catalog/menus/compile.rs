//! Compiles the property menus of the bundled schemas, for
//! `cargo bedrock-data`: one table per chunk, for every schema an object at
//! some path can have.
//!
//! A menu is the walk a request would make, made once. Where that walk asks
//! something, what it leads to gets a slot; format versions are only told
//! apart where a bound changes something, as sets of [`Mask`] bits.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

mod conditions;
mod encode;
mod variants;
mod walk;

use super::*;
use crate::schema_ir::{word, Tag, Word};
use crate::schema_keywords::FormatRequirement;
use encode::Records;
use std::cell::RefCell;
use std::rc::Rc;

/// The format versions something applies to; see [`Menus::band`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
struct Mask([u64; 4]);

impl Mask {
    #[inline]
    fn one(bit: usize) -> Self {
        let mut mask = Self::default();
        mask.0[bit / 64] |= 1 << (bit % 64);
        mask
    }

    #[inline]
    fn and(self, other: Self) -> Self {
        Self(std::array::from_fn(|at| self.0[at] & other.0[at]))
    }

    #[inline]
    fn or(self, other: Self) -> Self {
        Self(std::array::from_fn(|at| self.0[at] | other.0[at]))
    }

    #[inline]
    fn without(self, other: Self) -> Self {
        Self(std::array::from_fn(|at| self.0[at] & !other.0[at]))
    }

    #[inline]
    fn is_empty(self) -> bool {
        self == Self::default()
    }

    #[inline]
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
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.0.id() == other.0.id() && self.2 == other.2
    }
}

/// `node` of the process's bundle, for as long as that is there.
#[inline]
fn lasting(bundle: &'static SchemaBundle, node: Schema<'_>) -> Option<Node> {
    let node = node.canonical();
    Some(bundle.same_chunk(node.chunk())?.node(node.word()))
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
    #[inline]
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
            let columns = if place == 0 {
                shared.columns(&compiler, menus, None)?
            } else {
                Records::new(chunk(place)?).columns(&compiler, menus, Some(&mut shared))?
            };
            outputs.push((bundle.name(place).to_owned(), columns.encode()));
        }
        Ok(outputs)
    }
}

/// The subschemas of `node` in the positions [`schema_ir`] projects.
#[inline]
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
    #[inline]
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

    /// The versions that meet `requirement`.
    #[inline]
    fn admitted(&self, requirement: FormatRequirement) -> Mask {
        (self.bands.iter().enumerate())
            .filter(|(_, (version, _))| requirement.admits_version(*version))
            .fold(Mask::default(), |mask, (bit, _)| mask.or(Mask::one(bit)))
    }

    #[inline]
    fn bound(&self, node: Node) -> Mask {
        crate::schema_keywords::format_requirement(node)
            .map_or(self.all, |requirement| self.admitted(requirement))
    }

    /// The document and the node a reference of `document` names.
    #[inline]
    fn follow(&self, document: &str, reference: &str) -> Option<(&'static str, Node)> {
        let (name, fragment) = reference.split_once('#').unwrap_or((reference, ""));
        let key = self.catalog.reference_document(document, name)?;
        let root = self.catalog.schemas.raw(key).ok()?;
        let node = lasting(self.bundle, root.pointer(fragment)?)?;
        Some((self.bundle.key(key)?, node))
    }

    /// Every schema a path can end at, with a document that has it.
    #[inline]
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

    /// The other schemas that have all `node` offers, at most one of them in
    /// any version; `None` if it has something of its own or merges some.
    #[inline]
    fn linked(&self, node: Node, document: &'static str) -> Option<Vec<Link>> {
        let links = self.offered(node, document, self.all, &mut Vec::new());
        (!links.iter().any(|link| link.1.id() == node.id())).then_some(links)
    }

    /// The schemas with what `node` offers in the versions of `mask`: itself,
    /// unless each version leads to one other.
    #[inline]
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
    #[inline]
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
    #[inline]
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
}

/// A schema that has a menu, with its document, for some versions.
type Link = (Mask, Node, &'static str);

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
#[inline]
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

/// Whether projection adds `properties` the project names.
#[inline]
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
#[inline]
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

#[cfg(test)]
impl BedrockCatalog {
    /// Every schema an object can have, with a document that has it, and a
    /// format version for each side of every bound.
    #[inline]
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
