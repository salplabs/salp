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
    checkpoint: &'a dyn Fn(),
}
impl<'s> RootPropertySink<'s> for ModelSchemas<'_, 's> {
    fn checkpoint(&self) {
        (self.checkpoint)();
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
        self.checkpoint();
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
    #[allow(clippy::too_many_arguments)]
    pub fn project_properties<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
        recursive: bool,
        max_nodes: usize,
        checkpoint: &dyn Fn(),
    ) -> Result<BedrockPropertyProjection, BedrockSchemaError> {
        let catalog = &self.catalog;
        let schema = self.root_schema(false)?;
        let mut roots = ModelSchemas {
            roots: BTreeMap::new(),
            limit: max_nodes,
            truncated: false,
            checkpoint,
        };
        let mut traversal = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        catalog.collect_properties_at_location(
            schema,
            &self.key,
            path,
            instance,
            &mut HashSet::new(),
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
            checkpoint();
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
                &mut HashSet::new(),
                &mut shape,
                Some(checkpoint),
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
        Ok(BedrockPropertyProjection {
            properties,
            nodes: max_nodes - remaining,
            truncated,
            root_limit_exceeded,
        })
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
