//! One bounded, cancellable projection for an editor-model request.
use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BedrockPropertyProjection {
    pub properties: Vec<BedrockSchemaProperty>,
    pub nodes: usize,
    pub truncated: bool,
    /// The caller must reject this projection instead of hiding shallow catalog identities.
    pub root_limit_exceeded: bool,
}

struct ModelSchemas<'a, 's> {
    roots: BTreeMap<String, (String, Schema<'s>, bool)>,
    limit: usize,
    truncated: bool,
    stopped: Stopped<'a>,
}
impl<'s> RootPropertySink<'s> for ModelSchemas<'_, 's> {
    fn stopped(&self) -> bool {
        (self.stopped)()
    }
    fn add(
        &mut self,
        _catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        path: &str,
        required: bool,
        _recursive: bool,
    ) {
        if let Some(existing) = self.roots.get_mut(name) {
            existing.2 |= required;
            return;
        }
        if self.roots.len() == self.limit {
            self.truncated = true;
            return;
        }
        self.roots
            .insert(name.to_owned(), (path.to_owned(), schema, required));
    }
}

impl BedrockResolvedSchema<'_> {
    /// Every top-level property shares the same finite projection budget.
    /// Collect shallow identities first so one large component cannot hide all later names.
    /// `None` once `stopped` says so.
    #[allow(clippy::too_many_arguments)]
    pub fn project_properties<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        recursive: bool,
        max_nodes: usize,
        stopped: Stopped<'_>,
    ) -> Result<Option<BedrockPropertyProjection>, BedrockSchemaError> {
        let catalog = &self.catalog;
        let schema = self.root_schema(false)?;
        let mut roots = ModelSchemas {
            roots: BTreeMap::new(),
            limit: max_nodes,
            truncated: false,
            stopped,
        };
        let mut traversal = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        catalog.collect_properties_at_location(
            schema,
            &self.key,
            path,
            instance,
            &mut HashSet::default(),
            &mut roots,
            &mut traversal,
            false,
            0,
        );
        let mut remaining = max_nodes;
        let mut left = roots.roots.len();
        let mut properties = Vec::with_capacity(left);
        let root_limit_exceeded = roots.truncated || traversal == 0;
        let mut truncated = root_limit_exceeded;
        for (name, (path, schema, required)) in roots.roots {
            if stopped() {
                return Ok(None);
            }
            let share = remaining / left;
            left -= 1;
            let mut shape = if recursive {
                share.min(MAX_RECURSIVE_SCHEMA_SHAPE_NODES)
            } else {
                0
            };
            let mut property = catalog.schema_property_depth_checked(
                &name,
                schema,
                &path,
                0,
                &mut shape,
                Some(stopped),
            );
            property.required = required;
            if recursive && shape == 0 {
                truncated = true;
            }
            let mut allowance = share;
            retain_nodes(&mut property, &mut allowance, &mut truncated);
            remaining -= share - allowance;
            properties.push(property);
        }
        if stopped() {
            return Ok(None);
        }
        Ok(Some(BedrockPropertyProjection {
            properties,
            nodes: max_nodes - remaining,
            truncated,
            root_limit_exceeded,
        }))
    }
}

fn retain_nodes(property: &mut BedrockSchemaProperty, remaining: &mut usize, truncated: &mut bool) {
    *remaining -= 1;
    property.properties.retain_mut(|child| {
        if *remaining == 0 {
            *truncated = true;
            return false;
        }
        retain_nodes(child, remaining, truncated);
        true
    });
    if let Some(item) = property.items.as_mut() {
        if *remaining == 0 {
            property.items = None;
            *truncated = true;
        } else {
            retain_nodes(item, remaining, truncated);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// Stopping at any point answers nothing, and leaves nothing half-described
    /// behind for the next request.
    #[test]
    fn a_stopped_walk_answers_nothing_and_leaves_later_answers_whole() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let schema = catalog.resolve_schema("entity", None).unwrap();
        let path =
            ["minecraft:entity", "components"].map(|name| JsonPathSegment::Property(name.into()));
        let none = None::<salp_json::JsonNode<'_>>;
        let project = |recursive, stopped: Stopped<'_>| {
            schema
                .project_properties(&path, none, recursive, 2048, stopped)
                .unwrap()
        };
        let places = |stopped: Stopped<'_>| {
            schema
                .reference_places(&path, none, "entity", "event", stopped)
                .unwrap()
        };
        // Count the checks of a whole walk, then stop at some of them.
        let after = |limit: usize, checks: &Cell<usize>| {
            checks.set(checks.get() + 1);
            checks.get() > limit
        };
        for recursive in [false, true] {
            let checks = Cell::new(0);
            let whole = project(recursive, &|| after(usize::MAX, &checks));
            assert!(whole.is_some());
            let total = checks.get();
            for limit in (0..total).step_by((total / 16).max(1)) {
                let checks = Cell::new(0);
                assert!(project(recursive, &|| after(limit, &checks)).is_none());
                assert!(checks.get() <= limit + 64, "{limit}: {}", checks.get());
            }
            assert_eq!(project(recursive, &|| false), whole);
        }
        let checks = Cell::new(0);
        let whole = places(&|| after(usize::MAX, &checks));
        assert!(!whole.as_ref().unwrap().is_empty());
        let total = checks.get();
        for limit in (0..total).step_by((total / 16).max(1)) {
            let checks = Cell::new(0);
            assert!(places(&|| after(limit, &checks)).is_none());
        }
        assert_eq!(places(&|| false), whole);
    }
}
