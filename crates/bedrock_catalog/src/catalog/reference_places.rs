//! Every place below a location whose value refers to something, for example all places in the
//! components of an entity that trigger an event.
use super::*;

/// Deeper places are only reachable through objects that contain themselves.
const DEEPEST_PLACE: usize = 8;

struct Roots<'s>(BTreeMap<&'s str, (String, Schema<'s>)>);

impl<'s> RootPropertySink<'s> for Roots<'s> {
    fn add(
        &mut self,
        _catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        path: &'s str,
        _required: bool,
        _recursive: bool,
    ) {
        self.0
            .entry(name)
            .or_insert_with(|| (path.to_owned(), schema));
    }
}

/// Which keywords of a schema the walk needs, read in one pass over its members.
#[derive(Default)]
struct Parts<'s> {
    target: Option<&'s str>,
    title: Option<&'s str>,
    properties: Option<Schema<'s>>,
    items: Option<Schema<'s>>,
    combined: [Option<Schema<'s>>; 3],
    ways: [Option<Schema<'s>>; 2],
    reference: Option<Schema<'s>>,
    conditional: bool,
    versioned: bool,
    deprecated: bool,
}

impl<'s> Parts<'s> {
    fn of(schema: Schema<'s>) -> Self {
        let mut parts = Self::default();
        for (keyword, value) in schema.as_object().into_iter().flatten() {
            match keyword {
                "$ref" => parts.target = value.as_str(),
                "title" => parts.title = value.as_str(),
                "properties" => parts.properties = Some(value),
                "items" => parts.items = Some(value),
                "allOf" => parts.combined[0] = Some(value),
                "anyOf" => parts.combined[1] = Some(value),
                "oneOf" => parts.combined[2] = Some(value),
                "if" => parts.conditional = true,
                "then" => parts.ways[0] = Some(value),
                "else" => parts.ways[1] = Some(value),
                "x-salp-reference" => parts.reference = Some(value),
                "x-salp-requires" => parts.versioned = true,
                "deprecated" => parts.deprecated |= value.as_bool() == Some(true),
                "deprecationMessage" => parts.deprecated = true,
                _ => {}
            }
        }
        parts
    }
}

/// Walks a schema once. It shares most of what it consists of, and filters even contain
/// themselves, so a shared part that leads to nothing is not walked a second time.
struct Walk<'c> {
    catalog: &'c BedrockCatalog,
    kind: &'c str,
    key: &'c str,
    /// The shared parts that the walk is in.
    open: Vec<RefId>,
    /// Shared parts that lead to nothing.
    empty: HashSet<RefId>,
    /// Shared parts that lead to nothing as long as an open part they contain, given by its
    /// position, does not.
    undecided: Vec<(RefId, usize)>,
    path: Vec<&'c str>,
    titles: Vec<&'c str>,
    places: Vec<SchemaReferencePlace>,
    /// Where the places of the current member of the root start.
    first: usize,
}

/// What a part leads to. `NOTHING` as the outermost open part means that none was needed.
#[derive(Clone, Copy)]
struct Outcome {
    found: bool,
    /// The outermost open part that the walk came across again.
    outermost: usize,
}

const NOTHING: Outcome = Outcome {
    found: false,
    outermost: usize::MAX,
};

const FOUND: Outcome = Outcome {
    found: true,
    outermost: usize::MAX,
};

impl Outcome {
    fn add(&mut self, other: Outcome) {
        self.found |= other.found;
        self.outermost = self.outermost.min(other.outermost);
    }
}

impl<'c> Walk<'c> {
    fn visit(&mut self, schema: Schema<'c>, base: &str, stopped: Stopped<'_>) -> Outcome {
        self.visit_parts(schema, &Parts::of(schema), base, stopped)
    }

    fn visit_parts(
        &mut self,
        schema: Schema<'c>,
        parts: &Parts<'c>,
        base: &str,
        stopped: Stopped<'_>,
    ) -> Outcome {
        if parts.versioned && !self.catalog.admits_format(schema) {
            return NOTHING;
        }
        if parts.reference.is_some_and(|reference| {
            reference.get("kind").and_then(Schema::as_str) == Some(self.kind)
                && reference.get("key").and_then(Schema::as_str) == Some(self.key)
        }) {
            self.add_place();
            return FOUND;
        }
        let mut outcome = match parts.target {
            Some(reference) => self.follow(reference, base, stopped),
            None => NOTHING,
        };
        for (name, member) in parts
            .properties
            .and_then(Schema::as_object)
            .into_iter()
            .flatten()
        {
            outcome.add(self.enter(name, member, base, stopped));
        }
        let item = parts.items.and_then(|items| match items.as_array() {
            Some(tuple) => tuple.first(),
            None => Some(items),
        });
        if let Some(item) = item {
            outcome.add(self.enter("*", item, base, stopped));
        }
        for part in parts
            .combined
            .into_iter()
            .flatten()
            .filter_map(Schema::as_array)
            .flatten()
        {
            outcome.add(self.visit(part, base, stopped));
        }
        // Both ways of a condition are places, unless the format version decides it.
        let ways = match parts
            .conditional
            .then(|| self.catalog.format_branch(schema))
            .flatten()
        {
            Some(branch) => [branch, None],
            None => parts.ways,
        };
        for way in ways.into_iter().flatten() {
            outcome.add(self.visit(way, base, stopped));
        }
        outcome
    }

    /// Walks a member or an item, which is a step deeper into the value.
    fn enter(
        &mut self,
        name: &'c str,
        schema: Schema<'c>,
        base: &str,
        stopped: Stopped<'_>,
    ) -> Outcome {
        let parts = Parts::of(schema);
        if parts.deprecated {
            return NOTHING;
        }
        if self.path.len() == DEEPEST_PLACE {
            // Not looked at, so nothing may be concluded from it.
            return FOUND;
        }
        let title = match (name, parts.title, parts.target) {
            ("*", ..) => "",
            (_, Some(title), _) => title,
            (_, None, Some(reference)) => self.title_of(reference, base),
            _ => "",
        };
        self.path.push(name);
        self.titles.push(title);
        let outcome = self.visit_parts(schema, &parts, base, stopped);
        self.path.pop();
        self.titles.pop();
        outcome
    }

    fn follow(&mut self, reference: &str, base: &str, stopped: Stopped<'_>) -> Outcome {
        let catalog = self.catalog;
        let Some((base, id, target)) = catalog.resolve_schema_ref(base, reference) else {
            return NOTHING;
        };
        if let Some(outermost) = self.open.iter().position(|open| *open == id) {
            return Outcome {
                found: false,
                outermost,
            };
        }
        if self.empty.contains(&id) {
            return NOTHING;
        }
        if let Some((_, outermost)) = self.undecided.iter().find(|(part, _)| *part == id) {
            return Outcome {
                found: false,
                outermost: *outermost,
            };
        }
        if stopped() {
            return NOTHING;
        }
        let depth = self.open.len();
        let undecided = self.undecided.len();
        self.open.push(id);
        let mut outcome = self.visit(target, base, stopped);
        self.open.pop();
        if outcome.found {
            // What was undecided may contain this part, which does lead somewhere.
            self.undecided.truncate(undecided);
        } else if outcome.outermost < depth {
            self.undecided.push((id, outcome.outermost));
        } else {
            self.empty.insert(id);
            let decided = self.undecided.drain(undecided..);
            self.empty.extend(decided.map(|(part, _)| part));
        }
        if outcome.outermost >= depth {
            outcome.outermost = usize::MAX;
        }
        outcome
    }

    fn title_of(&self, reference: &str, base: &str) -> &'c str {
        let catalog = self.catalog;
        catalog
            .resolve_schema_ref(base, reference)
            .and_then(|(_, _, target)| target.get("title"))
            .and_then(Schema::as_str)
            .unwrap_or_default()
    }

    /// Alternatives often describe the same place.
    fn add_place(&mut self) {
        let known = self.places[self.first..].iter().any(|place| {
            place.path.len() == self.path.len()
                && place.path.iter().zip(&self.path).all(|(a, b)| a == b)
        });
        if !known {
            let owned = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
            self.places.push(SchemaReferencePlace {
                path: owned(&self.path),
                titles: owned(&self.titles),
            });
        }
    }
}

impl BedrockResolvedSchema<'_> {
    /// Every place below `path` that refers to a kind of name, whether the document has it or not.
    /// `None` once `stopped` says so.
    pub fn reference_places<'c, 'v, I: JsonRead<'v>>(
        &'c self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        kind: &'c str,
        key: &'c str,
        stopped: Stopped<'_>,
    ) -> Result<Option<Vec<SchemaReferencePlace>>, BedrockSchemaError> {
        let catalog = &self.catalog;
        let mut roots = Roots(BTreeMap::new());
        catalog.collect_properties_at_location(
            self.root_schema(false)?,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut roots,
            &mut MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES.clone(),
            false,
            0,
        );
        let mut walk = Walk {
            catalog,
            kind,
            key,
            open: Vec::new(),
            empty: HashSet::new(),
            undecided: Vec::new(),
            path: Vec::with_capacity(DEEPEST_PLACE),
            titles: Vec::with_capacity(DEEPEST_PLACE),
            places: Vec::new(),
            first: 0,
        };
        for (name, (base, schema)) in roots.0 {
            if stopped() {
                return Ok(None);
            }
            walk.first = walk.places.len();
            walk.enter(name, schema, &base, stopped);
        }
        Ok((!stopped()).then_some(walk.places))
    }
}
