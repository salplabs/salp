//! The members and items below a property, as deep as a budget allows.
use super::*;
use std::collections::VecDeque;

/// A property without its members and items, which are nodes of their own.
struct Node {
    property: BedrockSchemaProperty,
    parent: usize,
    is_item: bool,
    /// The shared parts that describe it already.
    parts: Visited,
}

/// A schema that describes a node.
struct Part<'s> {
    node: usize,
    schema: Schema<'s>,
    base: &'s str,
    depth: usize,
}

struct Shape<'s> {
    catalog: &'s BedrockCatalog,
    /// Parents come before what they contain.
    nodes: Vec<Node>,
    /// The node of a member, or of the items, by its parent.
    names: HashMap<(usize, Option<&'s str>), usize>,
    queue: VecDeque<Part<'s>>,
    budget: usize,
    stopped: Option<Stopped<'s>>,
}

/// Adds what is below `property`. Every member, item and shared part takes one from the budget, and
/// near ones come before deep ones. Otherwise a schema that contains itself, like filters, would
/// use up all of it and hide what comes after.
pub(super) fn grow<'s>(
    catalog: &'s BedrockCatalog,
    property: BedrockSchemaProperty,
    schema: Schema<'s>,
    base: &'s str,
    depth: usize,
    budget: &mut usize,
    stopped: Option<Stopped<'s>>,
) -> BedrockSchemaProperty {
    let mut shape = Shape {
        catalog,
        nodes: vec![Node {
            property,
            parent: 0,
            is_item: false,
            parts: HashSet::default(),
        }],
        names: HashMap::new(),
        queue: VecDeque::from([Part {
            node: 0,
            schema,
            base,
            depth,
        }]),
        budget: *budget - 1,
        stopped,
    };
    while let Some(part) = shape.queue.pop_front() {
        shape.describe(part);
    }
    *budget = shape.budget;
    shape.into_property()
}

impl<'s> Shape<'s> {
    fn describe(&mut self, part: Part<'s>) {
        let catalog = self.catalog;
        let Part {
            node,
            schema,
            base,
            depth,
        } = part;
        if self.stopped.is_some_and(|stopped| stopped()) {
            self.budget = 0;
            self.queue.clear();
        }
        if self.budget == 0
            || depth >= MAX_RECURSIVE_SCHEMA_SHAPE_DEPTH
            || !catalog.admits_format(schema)
        {
            return;
        }
        let required = schema.get("required").and_then(Schema::as_array);
        for (name, member) in schema
            .get("properties")
            .and_then(Schema::as_object)
            .into_iter()
            .flatten()
        {
            let is_required = required
                .into_iter()
                .flatten()
                .any(|required| required.as_str() == Some(name));
            self.add(node, Some(name), member, base, depth + 1, is_required);
        }
        let item = schema
            .get("items")
            .and_then(|items| match items.as_array() {
                Some(tuple) => tuple.first(),
                None => Some(items),
            });
        if let Some(item) = item {
            self.add(node, None, item, base, depth + 1, false);
        }
        if let Some((base, id, target)) = schema
            .get("$ref")
            .and_then(Schema::as_str)
            .and_then(|reference| catalog.resolve_schema_ref(base, reference))
        {
            if self.nodes[node].parts.insert((id, WHOLE)) {
                self.follow(node, target, base, depth);
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            for branch in schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                self.follow(node, branch, base, depth);
            }
        }
        // A shape is of a value that nobody has written yet, so conditions are those of an empty
        // object. The members of an event, for example, depend on a target that has a default.
        let way = catalog.format_branch(schema).unwrap_or_else(|| {
            schema
                .get("if")
                .filter(|_| !base.ends_with("/filter.json"))
                .and_then(applies_to_empty_object)
                .and_then(|applies| schema.get(if applies { "then" } else { "else" }))
        });
        if let Some(way) = way {
            self.follow(node, way, base, depth);
        }
    }

    /// Reads another schema of the same value.
    fn follow(&mut self, node: usize, schema: Schema<'s>, base: &'s str, depth: usize) {
        if self.budget == 0 {
            return;
        }
        self.budget -= 1;
        self.describe(Part {
            node,
            schema,
            base,
            depth: depth + 1,
        });
    }

    /// Adds a member, or the items without a name.
    fn add(
        &mut self,
        parent: usize,
        name: Option<&'s str>,
        schema: Schema<'s>,
        base: &'s str,
        depth: usize,
        is_required: bool,
    ) {
        if self.budget == 0 {
            return;
        }
        self.budget -= 1;
        let mut property = self.catalog.schema_property_depth_checked(
            name.unwrap_or("[]"),
            schema,
            base,
            depth,
            &mut 0,
            self.stopped,
        );
        property.required = is_required;
        let node = match self.names.entry((parent, name)) {
            std::collections::hash_map::Entry::Occupied(known) => {
                let node = *known.get();
                merge_schema_property_value(&mut self.nodes[node].property, property);
                node
            }
            std::collections::hash_map::Entry::Vacant(place) => {
                self.nodes.push(Node {
                    property,
                    parent,
                    is_item: name.is_none(),
                    parts: HashSet::default(),
                });
                *place.insert(self.nodes.len() - 1)
            }
        };
        let schema = match self.catalog.bounded_member(schema) {
            Some(BoundedMember::Live(live)) => live,
            Some(BoundedMember::Absent) => return,
            None => schema,
        };
        self.queue.push_back(Part {
            node,
            schema,
            base,
            depth,
        });
    }

    fn into_property(mut self) -> BedrockSchemaProperty {
        loop {
            let mut node = self.nodes.pop().expect("the root is the first node");
            // The last member was the first to be put into its parent.
            node.property.properties.reverse();
            let Some(parent) = self.nodes.get_mut(node.parent) else {
                return node.property;
            };
            if node.is_item {
                parent.property.items = Some(Box::new(node.property));
            } else {
                parent.property.properties.push(node.property);
            }
        }
    }
}

/// Whether a condition on members holds while there are none, or `None` for any other condition.
fn applies_to_empty_object(condition: Schema<'_>) -> Option<bool> {
    let object = condition.as_object()?;
    if object
        .iter()
        .any(|(key, _)| !matches!(key, "properties" | "required" | "anyOf"))
    {
        return None;
    }
    let required = condition.get("required").and_then(Schema::as_array);
    if required.is_some_and(|names| names.first().is_some()) {
        return Some(false);
    }
    match condition.get("anyOf").and_then(Schema::as_array) {
        Some(branches) => branches
            .iter()
            .map(applies_to_empty_object)
            .reduce(|any, next| match (any, next) {
                (Some(true), _) | (_, Some(true)) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            })
            .flatten(),
        None => object.contains_key("properties").then_some(true),
    }
}
