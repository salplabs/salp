//! Bounded schema traversal and dynamic property discovery.

use super::*;

/// What a walk for the dynamic keys of an object found besides their metadata.
#[derive(Default)]
pub(super) struct DynamicKeys<'s> {
    /// Whether the object takes dynamic keys at all.
    pub(super) any: bool,
    /// The `propertyNames` schemas of the keys, with their documents.
    pub(super) names: Vec<(String, Schema<'s>)>,
}

impl BedrockCatalog {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn collect_dynamic_properties_at_location<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        path: &[JsonPathSegment],
        instance: Option<I>,
        visited: &mut Visited,
        metadata: &mut BedrockDynamicProperty,
        found: &mut DynamicKeys<'s>,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        if path.is_empty() {
            self.collect_schema_dynamic_properties(
                schema,
                schema_path,
                instance,
                visited,
                metadata,
                found,
            );
            return;
        }

        match &path[0] {
            JsonPathSegment::ArrayIndex(index) => {
                if let Some(items) = schema.get("items") {
                    let child = match items.as_array() {
                        Some(tuple) => tuple.get(*index),
                        None => Some(items),
                    };
                    if let Some(child) = child {
                        self.collect_dynamic_properties_at_location(
                            child,
                            schema_path,
                            &path[1..],
                            instance.and_then(|value| value.at(*index)),
                            visited,
                            metadata,
                            found,
                        );
                    }
                }
            }
            JsonPathSegment::Property(name) => {
                let mut matched = false;
                if let Some(child) = schema
                    .get("properties")
                    .and_then(Schema::as_object)
                    .and_then(|properties| properties.get(name))
                {
                    matched = true;
                    self.collect_dynamic_properties_at_location(
                        child,
                        schema_path,
                        &path[1..],
                        instance.and_then(|value| value.get(name)),
                        visited,
                        metadata,
                        found,
                    );
                }
                if let Some(patterns) = schema.get("patternProperties").and_then(Schema::as_object)
                {
                    for (pattern, child) in patterns {
                        if self.pattern_matches(pattern, name) {
                            matched = true;
                            self.collect_dynamic_properties_at_location(
                                child,
                                schema_path,
                                &path[1..],
                                instance.and_then(|value| value.get(name)),
                                visited,
                                metadata,
                                found,
                            );
                        }
                    }
                }
                if !matched {
                    if let Some(child) = schema
                        .get("additionalProperties")
                        .filter(|value| value.is_object())
                    {
                        self.collect_dynamic_properties_at_location(
                            child,
                            schema_path,
                            &path[1..],
                            instance.and_then(|value| value.get(name)),
                            visited,
                            metadata,
                            found,
                        );
                    }
                }
            }
        }

        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, path.len())) {
                    self.collect_dynamic_properties_at_location(
                        referenced,
                        reference_path,
                        path,
                        instance,
                        visited,
                        metadata,
                        found,
                    );
                }
            }
        }
        self.collect_dynamic_union_at_location(
            schema,
            schema_path,
            path,
            instance,
            visited,
            metadata,
            found,
        );
        if instance.is_some() || !schema_path.ends_with("/filter.json") {
            if let Some(condition) = schema.get("if") {
                let branches: &[&str] = match self.condition_matches(condition, instance) {
                    Some(true) => &["then"],
                    Some(false) => &["else"],
                    None => &["then", "else"],
                };
                let certain = metadata.property_name_patterns.len();
                for keyword in branches {
                    if let Some(branch) = schema.get(keyword) {
                        self.collect_dynamic_properties_at_location(
                            branch,
                            schema_path,
                            path,
                            instance,
                            visited,
                            metadata,
                            found,
                        );
                    }
                }
                if branches.len() > 1 {
                    metadata.property_name_patterns.truncate(certain);
                }
            }
        }
    }

    pub(super) fn collect_schema_dynamic_properties<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        instance: Option<I>,
        visited: &mut Visited,
        metadata: &mut BedrockDynamicProperty,
        found: &mut DynamicKeys<'s>,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        let patterns = schema.get("patternProperties").and_then(Schema::as_object);
        let mut local_dynamic = false;
        if let Some(patterns) = patterns {
            for (pattern, child) in patterns {
                local_dynamic = true;
                metadata.key_patterns.push(pattern.to_owned());
                self.merge_dynamic_value_schema(child, schema_path, metadata);
            }
        }
        if let Some(property_names) = schema.get("propertyNames") {
            found.names.push((schema_path.to_owned(), property_names));
            local_dynamic |= self.collect_property_name_constraints(
                property_names,
                schema_path,
                &mut HashSet::default(),
                metadata,
            );
        }
        match schema
            .get("additionalProperties")
            .map(|value| (value, value.kind()))
        {
            Some((_, Kind::Bool(false))) => {
                if patterns.is_some_and(|patterns| !patterns.is_empty()) {
                    metadata.key_pattern_required = true;
                }
            }
            Some((_, Kind::Bool(true))) => local_dynamic = true,
            Some((value_schema, Kind::Object(_))) => {
                local_dynamic = true;
                self.merge_dynamic_value_schema(value_schema, schema_path, metadata);
            }
            None => {}
            _ => {}
        }
        found.any |= local_dynamic;

        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    self.collect_schema_dynamic_properties(
                        referenced,
                        reference_path,
                        instance,
                        visited,
                        metadata,
                        found,
                    );
                }
            }
        }
        self.collect_schema_union_dynamic_properties(
            schema,
            schema_path,
            instance,
            visited,
            metadata,
            found,
        );
        if instance.is_some() || !schema_path.ends_with("/filter.json") {
            if let Some(condition) = schema.get("if") {
                let branches: &[&str] = match self.condition_matches(condition, instance) {
                    Some(true) => &["then"],
                    Some(false) => &["else"],
                    None => &["then", "else"],
                };
                let certain = metadata.property_name_patterns.len();
                for keyword in branches {
                    if let Some(branch) = schema.get(keyword) {
                        self.collect_schema_dynamic_properties(
                            branch,
                            schema_path,
                            instance,
                            visited,
                            metadata,
                            found,
                        );
                    }
                }
                if branches.len() > 1 {
                    metadata.property_name_patterns.truncate(certain);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn collect_dynamic_union_at_location<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        path: &[JsonPathSegment],
        instance: Option<I>,
        visited: &mut Visited,
        metadata: &mut BedrockDynamicProperty,
        found: &mut DynamicKeys<'s>,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        let all_of = schema
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        let all_of_has_patterns = all_of.iter().any(|&branch| {
            self.schema_contains_keyword(
                branch,
                schema_path,
                "patternProperties",
                &mut HashSet::default(),
            )
        });
        let all_of_is_closed = all_of.iter().any(|&branch| {
            self.schema_contains_false_additional_properties(
                branch,
                schema_path,
                &mut HashSet::default(),
            )
        });
        if all_of_has_patterns && all_of_is_closed {
            metadata.key_pattern_required = true;
        }
        for branch in all_of.iter().copied() {
            self.collect_dynamic_properties_at_location(
                branch,
                schema_path,
                path,
                instance,
                visited,
                metadata,
                found,
            );
        }
        for keyword in ["anyOf", "oneOf"] {
            let Some(branches) = schema.get(keyword).and_then(Schema::as_array) else {
                continue;
            };
            let branches = self.select_union_branches(branches, schema_path, instance);
            let certain = metadata.property_name_patterns.len();
            for &branch in &branches {
                self.collect_dynamic_properties_at_location(
                    branch,
                    schema_path,
                    path,
                    instance,
                    visited,
                    metadata,
                    found,
                );
            }
            if branches.len() > 1 {
                metadata.property_name_patterns.truncate(certain);
            }
        }
    }

    pub(super) fn collect_schema_union_dynamic_properties<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        instance: Option<I>,
        visited: &mut Visited,
        metadata: &mut BedrockDynamicProperty,
        found: &mut DynamicKeys<'s>,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        let all_of = schema
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        let all_of_has_patterns = all_of.iter().any(|&branch| {
            self.schema_contains_keyword(
                branch,
                schema_path,
                "patternProperties",
                &mut HashSet::default(),
            )
        });
        let all_of_is_closed = all_of.iter().any(|&branch| {
            self.schema_contains_false_additional_properties(
                branch,
                schema_path,
                &mut HashSet::default(),
            )
        });
        if all_of_has_patterns && all_of_is_closed {
            metadata.key_pattern_required = true;
        }
        for branch in all_of.iter().copied() {
            self.collect_schema_dynamic_properties(
                branch,
                schema_path,
                instance,
                visited,
                metadata,
                found,
            );
        }
        for keyword in ["anyOf", "oneOf"] {
            let Some(branches) = schema.get(keyword).and_then(Schema::as_array) else {
                continue;
            };
            let branches = self.select_union_branches(branches, schema_path, instance);
            let certain = metadata.property_name_patterns.len();
            for &branch in &branches {
                self.collect_schema_dynamic_properties(
                    branch,
                    schema_path,
                    instance,
                    visited,
                    metadata,
                    found,
                );
            }
            if branches.len() > 1 {
                metadata.property_name_patterns.truncate(certain);
            }
        }
    }

    pub(super) fn select_union_branches<'a, 'v, I: JsonRead<'v>>(
        &self,
        branches: schema_ir::Array<'a>,
        schema_path: &str,
        instance: Option<I>,
    ) -> Vec<Schema<'a>> {
        self.select_union_branches_around(branches, schema_path, instance, &[])
    }

    /// [`Self::select_union_branches`] ignoring the value at `hole` below
    /// `instance`: the value being completed is unfinished, so it must not
    /// rule out the branches that would accept its completions.
    pub(super) fn select_union_branches_around<'a, 'v, I: JsonRead<'v>>(
        &self,
        branches: schema_ir::Array<'a>,
        schema_path: &str,
        instance: Option<I>,
        hole: &[JsonPathSegment],
    ) -> Vec<Schema<'a>> {
        // A union whose branches each bound the format version selects by
        // the document's version alone.
        if !branches.is_empty() && branches.iter().all(Schema::has_format_bound) {
            let mut active = branches.iter().filter(|branch| {
                crate::schema_keywords::format_requirement(*branch)
                    .is_none_or(|gate| self.schemas.context.admits_requirement(gate))
            });
            match (active.next(), active.next()) {
                (Some(branch), None) => return vec![branch],
                (None, _) => return Vec::new(),
                _ => {}
            }
        }
        let Some(instance) = instance else {
            return branches.iter().collect();
        };
        let evaluations = branches
            .iter()
            .map(|branch| {
                let mut budget = 512usize;
                self.schema_matches_instance_bounded(
                    branch,
                    schema_path,
                    instance,
                    hole,
                    &mut HashSet::default(),
                    2,
                    &mut budget,
                )
            })
            .collect::<Vec<_>>();
        let matching = branches
            .iter()
            .zip(evaluations.iter())
            .filter_map(|(branch, matches)| {
                matches.is_some_and(|matches| matches).then_some(branch)
            })
            .collect::<Vec<_>>();
        if !matching.is_empty() {
            return matching;
        }
        if evaluations.iter().all(Option::is_none) {
            return branches.iter().collect();
        }
        Vec::new()
    }

    pub(super) fn select_union_branches_for_completion<'a, 'v, I: JsonRead<'v>>(
        &self,
        branches: schema_ir::Array<'a>,
        schema_path: &str,
        instance: Option<I>,
    ) -> Vec<Schema<'a>> {
        // An empty object is the normal recovered value while the user is
        // starting a union member (`{"with": {`). It does not provide enough
        // information to select a branch, so keep every branch available for
        // completion. Validation and other schema consumers retain strict
        // branch selection through `select_union_branches`.
        if instance.is_some_and(|value| value.object_len() == Some(0)) {
            return branches.iter().collect();
        }
        let selected = self.select_union_branches(branches, schema_path, instance);
        if !selected.is_empty() {
            return selected;
        }
        // No branch accepts an unfinished member (`{"test": ""}`): offer the
        // branches of the value's shape, ignoring the members' values.
        let Some(instance) = instance else {
            return selected;
        };
        branches
            .iter()
            .filter(|branch| {
                let mut budget = 512usize;
                self.schema_matches_instance_bounded(
                    *branch,
                    schema_path,
                    instance,
                    &[],
                    &mut HashSet::default(),
                    0,
                    &mut budget,
                )
                .is_none_or(|matches| matches)
            })
            .collect()
    }

    pub(super) fn schema_contains_keyword<'s>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        keyword: &str,
        visited: &mut Visited,
    ) -> bool {
        if schema
            .get(keyword)
            .is_some_and(|value| value.is_object() || value.is_array())
        {
            return true;
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE))
                    && self.schema_contains_keyword(referenced, reference_path, keyword, visited)
                {
                    return true;
                }
            }
        }
        ["allOf", "anyOf", "oneOf"].iter().any(|name| {
            schema
                .get(name)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
                .any(|branch| self.schema_contains_keyword(branch, schema_path, keyword, visited))
        })
    }

    pub(super) fn schema_contains_false_additional_properties<'s>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        visited: &mut Visited,
    ) -> bool {
        if schema
            .get("additionalProperties")
            .is_some_and(|value| value.as_bool() == Some(false))
        {
            return true;
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE))
                    && self.schema_contains_false_additional_properties(
                        referenced,
                        reference_path,
                        visited,
                    )
                {
                    return true;
                }
            }
        }
        ["allOf", "anyOf", "oneOf"].iter().any(|name| {
            schema
                .get(name)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
                .any(|branch| {
                    self.schema_contains_false_additional_properties(branch, schema_path, visited)
                })
        })
    }

    #[cfg(test)]
    pub(super) fn schema_matches_instance<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        instance: I,
        visited: &mut Visited,
    ) -> Option<bool> {
        let mut budget = 512usize;
        self.schema_matches_instance_bounded(
            schema,
            schema_path,
            instance,
            &[],
            visited,
            2,
            &mut budget,
        )
    }

    /// Completion branch selection only needs nearby discriminators. Fully
    /// validating a partially typed entity here recursively expands the whole
    /// component catalog and can turn a keystroke into seconds of work. The
    /// value at `hole` below `instance` matches anything.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn schema_matches_instance_bounded<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        instance: I,
        hole: &[JsonPathSegment],
        visited: &mut Visited,
        depth: usize,
        budget: &mut usize,
    ) -> Option<bool> {
        if !self.admits_format(schema) {
            return Some(false);
        }
        if *budget == 0 {
            return None;
        }
        *budget -= 1;
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            let (reference_path, reference_id, referenced) =
                self.resolve_schema_ref(schema_path, reference)?;
            if !visited.insert((reference_id, WHOLE)) {
                return None;
            }
            return self.schema_matches_instance_bounded(
                referenced,
                reference_path,
                instance,
                hole,
                visited,
                depth,
                budget,
            );
        }
        let mut known = false;
        if let Some(kind) = schema.get("type") {
            known = true;
            let matches = match kind.kind() {
                Kind::String(kind) => json_type_matches(kind, instance),
                Kind::Array(kinds) => kinds
                    .iter()
                    .filter_map(Schema::as_str)
                    .any(|kind| json_type_matches(kind, instance)),
                _ => true,
            };
            if !matches {
                return Some(false);
            }
        }
        if let Some(values) = schema
            .get("enum")
            .filter(|_| {
                schema.get("x-salp-completion").is_none()
                    && schema
                        .get("x-salp-reference")
                        .is_none_or(|reference| reference.get("check").is_some())
            })
            .and_then(Schema::as_array)
        {
            known = true;
            if !values
                .iter()
                .any(|value| schema_ir::instance_equals(instance, value))
            {
                return Some(false);
            }
        }
        // A checked project reference projects to a shared set, not an `enum`.
        if let Some(values) = schema
            .get("x-salp-reference")
            .filter(|reference| reference.get("check").is_some())
            .and_then(|_| self.reference_set_at(schema))
        {
            known = true;
            let member = instance.as_str().is_some_and(|text| {
                values
                    .binary_search_by(|value| value.as_str().cmp(text))
                    .is_ok()
            });
            if !member {
                return Some(false);
            }
        }
        if let Some(value) = schema.get("const") {
            known = true;
            if !schema_ir::instance_equals(instance, value) {
                return Some(false);
            }
        }
        if let Some(required) = schema.get("required").and_then(Schema::as_array) {
            known = true;
            if !instance.is_object() {
                return Some(false);
            }
            if required
                .iter()
                .filter_map(Schema::as_str)
                .any(|name| instance.get(name).is_none())
            {
                return Some(false);
            }
        }
        if depth > 0 {
            if let Some(properties) = schema.get("properties").and_then(Schema::as_object) {
                if instance.is_object() {
                    for (name, child_schema) in properties {
                        let Some(child) = instance.get(name) else {
                            continue;
                        };
                        let child_hole = match hole {
                            [JsonPathSegment::Property(key), rest @ ..] if key == name => {
                                if rest.is_empty() {
                                    continue;
                                }
                                rest
                            }
                            _ => &[],
                        };
                        known = true;
                        if self
                            .schema_matches_instance_bounded(
                                child_schema,
                                schema_path,
                                child,
                                child_hole,
                                visited,
                                depth - 1,
                                budget,
                            )
                            .is_some_and(|matches| !matches)
                        {
                            return Some(false);
                        }
                    }
                }
            }
        }
        let all_of = schema.get("allOf").and_then(Schema::as_array);
        if all_of.is_some_and(|branches| !branches.is_empty()) {
            known = true;
            if all_of.into_iter().flatten().any(|branch| {
                self.schema_matches_instance_bounded(
                    branch,
                    schema_path,
                    instance,
                    hole,
                    visited,
                    depth.saturating_sub(1),
                    budget,
                )
                .is_some_and(|matches| !matches)
            }) {
                return Some(false);
            }
        }
        for keyword in ["anyOf", "oneOf"] {
            let Some(branches) = schema.get(keyword).and_then(Schema::as_array) else {
                continue;
            };
            known = true;
            let matches = branches
                .iter()
                .filter_map(|branch| {
                    self.schema_matches_instance_bounded(
                        branch,
                        schema_path,
                        instance,
                        hole,
                        visited,
                        depth.saturating_sub(1),
                        budget,
                    )
                })
                .filter(|matches| *matches)
                .count();
            if keyword == "oneOf" {
                if matches != 1 {
                    return Some(false);
                }
            } else if matches == 0 {
                return Some(false);
            }
        }
        known.then_some(true)
    }

    pub(super) fn collect_property_name_constraints<'s>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        visited: &mut Visited,
        metadata: &mut BedrockDynamicProperty,
    ) -> bool {
        if !self.admits_format(schema) {
            return false;
        }
        let mut found = false;
        if let Some(pattern) = schema.get("pattern").and_then(Schema::as_str) {
            metadata
                .property_name_patterns
                .push(BedrockPropertyNamePattern {
                    pattern: pattern.to_owned(),
                    message: schema
                        .get("patternErrorMessage")
                        .and_then(Schema::as_str)
                        .map(str::to_owned),
                });
            found = true;
        }
        if let Some(values) = schema.get("enum").and_then(Schema::as_array) {
            metadata
                .property_name_values
                .extend(values.iter().filter_map(Schema::as_str).map(str::to_owned));
            found = true;
        }
        if let Some(value) = schema.get("const").and_then(Schema::as_str) {
            metadata.property_name_values.push(value.to_owned());
            found = true;
        }
        if let Some(values) = self.value_names_at(schema) {
            metadata.property_name_values.extend(values.iter().cloned());
            found = true;
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    found |= self.collect_property_name_constraints(
                        referenced,
                        reference_path,
                        visited,
                        metadata,
                    );
                }
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            let certain = metadata.property_name_patterns.len();
            for branch in schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                found |=
                    self.collect_property_name_constraints(branch, schema_path, visited, metadata);
            }
            if keyword != "allOf" {
                metadata.property_name_patterns.truncate(certain);
            }
        }
        if let Some(branch) = self.owner_branch(schema) {
            found |= self.collect_property_name_constraints(branch, schema_path, visited, metadata);
        }
        found
    }

    pub(super) fn merge_dynamic_value_schema<'s>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        metadata: &mut BedrockDynamicProperty,
    ) {
        let mut property = SchemaMetadata::default();
        self.collect_schema_metadata(schema, schema_path, &mut HashSet::default(), &mut property);
        metadata.value_types.extend(property.types);
        metadata.values.extend(
            property
                .value_options
                .iter()
                .filter_map(|option| option.value.as_str().map(str::to_owned)),
        );
        metadata.value_literals.extend(
            property
                .value_options
                .into_iter()
                .map(|option| option.value),
        );
        if metadata.default.is_none() {
            metadata.default = property.default;
        }
        metadata.default_snippets.extend(property.default_snippets);
        if metadata.title.is_none() {
            metadata.title = property.title;
        }
        if metadata.description.is_none() {
            metadata.description = property.description;
        }
    }

    pub(super) fn collect_value_schemas_at_location<'s, 'v, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        path: &[JsonPathSegment],
        instance: Option<I>,
        visited: &mut Visited,
        schemas: &mut Vec<(String, Schema<'s>)>,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        if path.is_empty() {
            schemas.push((schema_path.to_owned(), schema));
        } else {
            match &path[0] {
                JsonPathSegment::ArrayIndex(index) => {
                    if let Some(items) = schema.get("items") {
                        match items.as_array() {
                            Some(tuple) => {
                                if let Some(item) = tuple.get(*index) {
                                    self.collect_value_schemas_at_location(
                                        item,
                                        schema_path,
                                        &path[1..],
                                        instance.and_then(|value| value.at(*index)),
                                        visited,
                                        schemas,
                                    );
                                }
                            }
                            None => self.collect_value_schemas_at_location(
                                items,
                                schema_path,
                                &path[1..],
                                instance.and_then(|value| value.at(*index)),
                                visited,
                                schemas,
                            ),
                        }
                    }
                }
                JsonPathSegment::Property(name) => {
                    if let Some(child) = schema
                        .get("properties")
                        .and_then(Schema::as_object)
                        .and_then(|properties| properties.get(name))
                    {
                        self.collect_value_schemas_at_location(
                            child,
                            schema_path,
                            &path[1..],
                            instance.and_then(|value| value.get(name)),
                            visited,
                            schemas,
                        );
                    }
                    let mut matched = false;
                    if let Some(patterns) =
                        schema.get("patternProperties").and_then(Schema::as_object)
                    {
                        for (pattern, child) in patterns {
                            if self.pattern_matches(pattern, name) {
                                matched = true;
                                self.collect_value_schemas_at_location(
                                    child,
                                    schema_path,
                                    &path[1..],
                                    instance.and_then(|value| value.get(name)),
                                    visited,
                                    schemas,
                                );
                            }
                        }
                    }
                    let explicit = schema
                        .get("properties")
                        .and_then(Schema::as_object)
                        .is_some_and(|properties| properties.contains_key(name));
                    if !explicit && !matched {
                        if let Some(child) = schema
                            .get("additionalProperties")
                            .filter(|value| value.is_object())
                        {
                            self.collect_value_schemas_at_location(
                                child,
                                schema_path,
                                &path[1..],
                                instance.and_then(|value| value.get(name)),
                                visited,
                                schemas,
                            );
                        }
                    }
                }
            }
        }

        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, path.len())) {
                    self.collect_value_schemas_at_location(
                        referenced,
                        reference_path,
                        path,
                        instance,
                        visited,
                        schemas,
                    );
                }
            }
        }
        for branch in schema
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            self.collect_value_schemas_at_location(
                branch,
                schema_path,
                path,
                instance,
                visited,
                schemas,
            );
        }
        for keyword in ["anyOf", "oneOf"] {
            let Some(branches) = schema.get(keyword).and_then(Schema::as_array) else {
                continue;
            };
            for branch in self.select_union_branches_around(branches, schema_path, instance, path) {
                self.collect_value_schemas_at_location(
                    branch,
                    schema_path,
                    path,
                    instance,
                    visited,
                    schemas,
                );
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            if let Some(dependents) = schema.get(keyword).and_then(Schema::as_object) {
                for (name, branch) in dependents {
                    if branch.is_object() && instance.is_some_and(|value| value.get(name).is_some())
                    {
                        self.collect_value_schemas_at_location(
                            branch,
                            schema_path,
                            path,
                            instance,
                            visited,
                            schemas,
                        );
                    }
                }
            }
        }
        if instance.is_some() || !schema_path.ends_with("/filter.json") {
            if let Some(condition) = schema.get("if") {
                let branches: &[&str] = match self.condition_matches(condition, instance) {
                    Some(true) => &["then"],
                    Some(false) => &["else"],
                    None => &["then", "else"],
                };
                for keyword in branches {
                    if let Some(branch) = schema.get(keyword) {
                        self.collect_value_schemas_at_location(
                            branch,
                            schema_path,
                            path,
                            instance,
                            visited,
                            schemas,
                        );
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn collect_properties_at_location<
        's,
        'v,
        S: RootPropertySink<'s>,
        I: JsonRead<'v>,
    >(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        path: &[JsonPathSegment],
        instance: Option<I>,
        visited: &mut Visited,
        properties: &mut S,
        budget: &mut usize,
        recursive: bool,
        depth: usize,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        if properties.stopped() {
            *budget = 0;
            return;
        }
        if !consume_schema_property_traversal_budget(budget, depth) {
            properties.may_list_names();
            return;
        }
        if path.is_empty() {
            self.collect_root_properties_for_instance(
                schema,
                schema_path,
                instance,
                visited,
                properties,
                budget,
                recursive,
                depth + 1,
            );
            return;
        }
        match &path[0] {
            JsonPathSegment::ArrayIndex(index) => {
                if let Some(items) = schema.get("items") {
                    match items.as_array() {
                        Some(tuple) => {
                            if let Some(item) = tuple.get(*index) {
                                self.collect_properties_at_location(
                                    item,
                                    schema_path,
                                    &path[1..],
                                    instance.and_then(|value| value.at(*index)),
                                    visited,
                                    properties,
                                    budget,
                                    recursive,
                                    depth + 1,
                                );
                            }
                        }
                        None => self.collect_properties_at_location(
                            items,
                            schema_path,
                            &path[1..],
                            instance.and_then(|value| value.at(*index)),
                            visited,
                            properties,
                            budget,
                            recursive,
                            depth + 1,
                        ),
                    }
                }
            }
            JsonPathSegment::Property(name) => {
                if let Some(child) = schema
                    .get("properties")
                    .and_then(Schema::as_object)
                    .and_then(|properties| properties.get(name))
                {
                    self.collect_properties_at_location(
                        child,
                        schema_path,
                        &path[1..],
                        instance.and_then(|value| value.get(name)),
                        visited,
                        properties,
                        budget,
                        recursive,
                        depth + 1,
                    );
                }
                let mut matched = false;
                if let Some(patterns) = schema.get("patternProperties").and_then(Schema::as_object)
                {
                    for (pattern, child) in patterns {
                        if self.pattern_matches(pattern, name) {
                            matched = true;
                            self.collect_properties_at_location(
                                child,
                                schema_path,
                                &path[1..],
                                instance.and_then(|value| value.get(name)),
                                visited,
                                properties,
                                budget,
                                recursive,
                                depth + 1,
                            );
                        }
                    }
                }
                let explicit = schema
                    .get("properties")
                    .and_then(Schema::as_object)
                    .is_some_and(|properties| properties.contains_key(name));
                if !explicit && !matched {
                    if let Some(child) = schema
                        .get("additionalProperties")
                        .filter(|value| value.is_object())
                    {
                        self.collect_properties_at_location(
                            child,
                            schema_path,
                            &path[1..],
                            instance.and_then(|value| value.get(name)),
                            visited,
                            properties,
                            budget,
                            recursive,
                            depth + 1,
                        );
                    }
                }
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, path.len())) {
                    self.collect_properties_at_location(
                        referenced,
                        reference_path,
                        path,
                        instance,
                        visited,
                        properties,
                        budget,
                        recursive,
                        depth + 1,
                    );
                }
            }
        }
        for branch in schema
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            self.collect_properties_at_location(
                branch,
                schema_path,
                path,
                instance,
                visited,
                properties,
                budget,
                recursive,
                depth + 1,
            );
        }
        for keyword in ["anyOf", "oneOf"] {
            let Some(branches) = schema.get(keyword).and_then(Schema::as_array) else {
                continue;
            };
            let selected = instance.map_or_else(
                || branches.iter().collect(),
                |current| {
                    self.select_union_branches_for_completion(branches, schema_path, Some(current))
                },
            );
            for branch in selected {
                self.collect_properties_at_location(
                    branch,
                    schema_path,
                    path,
                    instance,
                    visited,
                    properties,
                    budget,
                    recursive,
                    depth + 1,
                );
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            if let Some(dependents) = schema.get(keyword).and_then(Schema::as_object) {
                for (name, branch) in dependents {
                    if branch.is_object() && instance.is_some_and(|value| value.get(name).is_some())
                    {
                        self.collect_properties_at_location(
                            branch,
                            schema_path,
                            path,
                            instance,
                            visited,
                            properties,
                            budget,
                            recursive,
                            depth + 1,
                        );
                    }
                }
            }
        }
        if instance.is_some() || !schema_path.ends_with("/filter.json") {
            if let Some(condition) = schema.get("if") {
                let branches: &[&str] = match self.condition_matches(condition, instance) {
                    Some(true) => &["then"],
                    Some(false) => &["else"],
                    None => &["then", "else"],
                };
                for keyword in branches {
                    if let Some(branch) = schema.get(keyword) {
                        self.collect_properties_at_location(
                            branch,
                            schema_path,
                            path,
                            instance,
                            visited,
                            properties,
                            budget,
                            recursive,
                            depth + 1,
                        );
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn collect_properties_at_path<'s, 'v, S: RootPropertySink<'s>, I: JsonRead<'v>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        path: &[String],
        instance: Option<I>,
        visited: &mut Visited,
        properties: &mut S,
        budget: &mut usize,
        depth: usize,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        if !consume_schema_property_traversal_budget(budget, depth) {
            return;
        }
        if path.is_empty() {
            self.collect_root_properties_for_instance(
                schema,
                schema_path,
                instance,
                visited,
                properties,
                budget,
                false,
                depth + 1,
            );
        }
        // Array positions are deliberately omitted from editor paths. Enter
        // `items` without consuming the next object-property segment.
        if let Some(items) = schema.get("items") {
            match items.as_array() {
                Some(tuple) => {
                    for item in tuple {
                        self.collect_properties_at_path(
                            item,
                            schema_path,
                            path,
                            instance,
                            visited,
                            properties,
                            budget,
                            depth + 1,
                        );
                    }
                }
                None => self.collect_properties_at_path(
                    items,
                    schema_path,
                    path,
                    instance,
                    visited,
                    properties,
                    budget,
                    depth + 1,
                ),
            }
        }
        if path.is_empty() {
            return;
        }
        if let Some(object) = schema.get("properties").and_then(Schema::as_object) {
            if let Some(child) = object.get(&path[0]) {
                self.collect_properties_at_path(
                    child,
                    schema_path,
                    &path[1..],
                    instance.and_then(|value| value.get(&path[0])),
                    visited,
                    properties,
                    budget,
                    depth + 1,
                );
            }
        }
        if let Some(patterns) = schema.get("patternProperties").and_then(Schema::as_object) {
            for (pattern, child) in patterns {
                if self.pattern_matches(pattern, &path[0]) {
                    self.collect_properties_at_path(
                        child,
                        schema_path,
                        &path[1..],
                        instance.and_then(|value| value.get(&path[0])),
                        visited,
                        properties,
                        budget,
                        depth + 1,
                    );
                }
            }
        }
        if !schema
            .get("properties")
            .and_then(Schema::as_object)
            .is_some_and(|properties| properties.contains_key(&path[0]))
            && !schema
                .get("patternProperties")
                .and_then(Schema::as_object)
                .is_some_and(|patterns| {
                    patterns
                        .keys()
                        .any(|pattern| self.pattern_matches(pattern, &path[0]))
                })
        {
            if let Some(child) = schema
                .get("additionalProperties")
                .filter(|value| value.is_object())
            {
                self.collect_properties_at_path(
                    child,
                    schema_path,
                    &path[1..],
                    instance.and_then(|value| value.get(&path[0])),
                    visited,
                    properties,
                    budget,
                    depth + 1,
                );
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, path.len())) {
                    self.collect_properties_at_path(
                        referenced,
                        reference_path,
                        path,
                        instance,
                        visited,
                        properties,
                        budget,
                        depth + 1,
                    );
                }
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            for branch in schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                self.collect_properties_at_path(
                    branch,
                    schema_path,
                    path,
                    instance,
                    visited,
                    properties,
                    budget,
                    depth + 1,
                );
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            if let Some(dependents) = schema.get(keyword).and_then(Schema::as_object) {
                for (name, branch) in dependents {
                    if branch.is_object() && instance.is_some_and(|value| value.get(name).is_some())
                    {
                        self.collect_properties_at_path(
                            branch,
                            schema_path,
                            path,
                            instance,
                            visited,
                            properties,
                            budget,
                            depth + 1,
                        );
                    }
                }
            }
        }
        if instance.is_some() || !schema_path.ends_with("/filter.json") {
            if let Some(condition) = schema.get("if") {
                match self.condition_matches(condition, instance) {
                    Some(true) => {
                        if let Some(branch) = schema.get("then") {
                            self.collect_properties_at_path(
                                branch,
                                schema_path,
                                path,
                                instance,
                                visited,
                                properties,
                                budget,
                                depth + 1,
                            );
                        }
                    }
                    Some(false) => {
                        if let Some(branch) = schema.get("else") {
                            self.collect_properties_at_path(
                                branch,
                                schema_path,
                                path,
                                instance,
                                visited,
                                properties,
                                budget,
                                depth + 1,
                            );
                        }
                    }
                    None => {
                        for keyword in ["then", "else"] {
                            if let Some(branch) = schema.get(keyword) {
                                self.collect_properties_at_path(
                                    branch,
                                    schema_path,
                                    path,
                                    instance,
                                    visited,
                                    properties,
                                    budget,
                                    depth + 1,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    pub(super) fn collect_root_properties<'s>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        visited: &mut Visited,
        properties: &mut BTreeMap<String, BedrockSchemaProperty>,
        budget: &mut usize,
    ) {
        self.collect_root_properties_for_instance(
            schema,
            schema_path,
            None::<&Value>,
            visited,
            properties,
            budget,
            false,
            0,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn collect_root_properties_for_instance<
        's,
        'v,
        S: RootPropertySink<'s>,
        I: JsonRead<'v>,
    >(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        instance: Option<I>,
        visited: &mut Visited,
        properties: &mut S,
        budget: &mut usize,
        recursive: bool,
        depth: usize,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        if properties.stopped() {
            *budget = 0;
            return;
        }
        if !consume_schema_property_traversal_budget(budget, depth) {
            properties.may_list_names();
            return;
        }
        if schema.get("propertyNames").is_some() {
            properties.may_list_names();
        }
        if let Some(object) = schema.get("properties").and_then(Schema::as_object) {
            // Required lists are short; scanning one beats hashing every name.
            let required = schema
                .get("required")
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
                .filter_map(Schema::as_str)
                .collect::<Vec<_>>();
            let by_name = properties.sorts_by_name();
            let mut add = |(name, property)| {
                properties.add(
                    self,
                    name,
                    property,
                    schema_path,
                    required.contains(&name),
                    recursive,
                );
            };
            if by_name {
                object.iter_by_key().for_each(&mut add);
            } else {
                object.iter().for_each(&mut add);
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    self.collect_root_properties_for_instance(
                        referenced,
                        reference_path,
                        instance,
                        visited,
                        properties,
                        budget,
                        recursive,
                        depth + 1,
                    );
                }
            }
        }
        for branch in schema
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            self.collect_root_properties_for_instance(
                branch,
                schema_path,
                instance,
                visited,
                properties,
                budget,
                recursive,
                depth + 1,
            );
        }
        for keyword in ["anyOf", "oneOf"] {
            let Some(branches) = schema.get(keyword).and_then(Schema::as_array) else {
                continue;
            };
            let selected = instance.map_or_else(
                || branches.iter().collect(),
                |current| {
                    self.select_union_branches_for_completion(branches, schema_path, Some(current))
                },
            );
            for branch in selected {
                self.collect_root_properties_for_instance(
                    branch,
                    schema_path,
                    instance,
                    visited,
                    properties,
                    budget,
                    recursive,
                    depth + 1,
                );
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            if let Some(dependents) = schema.get(keyword).and_then(Schema::as_object) {
                for (name, branch) in dependents {
                    if branch.is_object() && instance.is_some_and(|value| value.get(name).is_some())
                    {
                        self.collect_root_properties_for_instance(
                            branch,
                            schema_path,
                            instance,
                            visited,
                            properties,
                            budget,
                            recursive,
                            depth + 1,
                        );
                    }
                }
            }
        }
        if let Some(condition) = schema.get("if") {
            let keywords: &[&str] = match self.condition_matches(condition, instance) {
                Some(true) => &["then"],
                Some(false) => &["else"],
                None => &["then", "else"],
            };
            for keyword in keywords {
                if let Some(branch) = schema.get(keyword) {
                    self.collect_root_properties_for_instance(
                        branch,
                        schema_path,
                        instance,
                        visited,
                        properties,
                        budget,
                        recursive,
                        depth + 1,
                    );
                }
            }
        }
    }
}
