use super::*;

/// Keywords that can report a value; every other key is an annotation.
pub(super) fn asserts(keyword: &str) -> bool {
    matches!(
        keyword,
        "$ref"
            | "type"
            | "enum"
            | "const"
            | "minimum"
            | "maximum"
            | "exclusiveMinimum"
            | "exclusiveMaximum"
            | "multipleOf"
            | "minLength"
            | "maxLength"
            | "pattern"
            | "format"
            | "items"
            | "additionalItems"
            | "minItems"
            | "maxItems"
            | "uniqueItems"
            | "contains"
            | "properties"
            | "patternProperties"
            | "additionalProperties"
            | "required"
            | "minProperties"
            | "maxProperties"
            | "dependencies"
            | "propertyNames"
            | "allOf"
            | "anyOf"
            | "oneOf"
            | "not"
            | "if"
            | "x-salp-requires"
            | "deprecationMessage"
            | REMOVED_KEYWORD
            | REFERENCE_SET_KEYWORD
    )
}

/// `Some(true)` for a schema that accepts everything, `Some(false)` for one
/// that accepts nothing, without compiling it.
fn constant(schema: Schema<'_>) -> Option<bool> {
    match schema.kind() {
        Shape::Bool(value) => Some(value),
        Shape::Object(map) => {
            let mut accepts_all = true;
            for (keyword, value) in map {
                if keyword == "not" && constant(value) == Some(true) {
                    // A Draft-07 reference ignores all its siblings.
                    return map
                        .get("$ref")
                        .and_then(Schema::as_str)
                        .is_none()
                        .then_some(false);
                }
                accepts_all &= !asserts(keyword);
            }
            accepts_all.then_some(true)
        }
        _ => Some(true),
    }
}

fn is_removed(schema: Object<'_>) -> bool {
    schema.get(REMOVED_KEYWORD).and_then(Schema::as_bool) == Some(true)
}

impl Node {
    /// The node for `schema`: a shared one when `schema` is a node of a
    /// bundled chunk, which reads the same for every validator.
    pub(super) fn compile(schema: Schema<'static>, base: Base) -> Self {
        let schema = schema.canonical();
        if schema.chunk().is_bundled() && matches!(schema.kind(), Shape::Object(_)) {
            return Self::Shared(shared::node(schema, base));
        }
        Self::compile_with(schema, base, false)
    }

    pub(super) fn compile_with(schema: Schema<'static>, base: Base, shared: bool) -> Self {
        let map = match schema.kind() {
            Shape::Object(map) => map,
            Shape::Bool(false) => return Self::Unavailable(None),
            _ => return Self::Any,
        };
        if let Some(reference) = map.get("$ref").and_then(Schema::as_str) {
            return Self::Reference(Reference {
                reference,
                base,
                target: OnceLock::new(),
                shared: shared.then(shared::slot),
                contextual: AtomicBool::new(false),
            });
        }
        match constant(schema) {
            Some(true) => return Self::Any,
            Some(false) if map.get("x-salp-requires").is_some() => {
                let otherwise = Self::compile_checks(schema, map, base, shared, true);
                return Self::Unavailable(Some(Box::new(otherwise)));
            }
            Some(false) => return Self::Never,
            None => {}
        }
        Self::compile_checks(schema, map, base, shared, false)
    }

    /// The assertions of `schema`; those besides its requirements if `unmet`.
    fn compile_checks(
        schema: Schema<'static>,
        map: Object<'static>,
        base: Base,
        shared: bool,
        unmet: bool,
    ) -> Self {
        let link = |schema: Schema<'static>| Link::new(schema, base);
        let links = |schemas: Array<'static>| schemas.iter().map(link).collect::<Box<[_]>>();
        let mut checks = Vec::new();
        let mut members = false;
        for (keyword, value) in map {
            let check =
                match keyword {
                    // Projecting an unmet requirement sets `not`.
                    "x-salp-requires" | "not" if unmet => None,
                    "type" => {
                        let types = match value.kind() {
                            Shape::String(name) => Types::named(name),
                            Shape::Array(names) => names
                                .iter()
                                .filter_map(Schema::as_str)
                                .fold(Types(0), |types, name| {
                                    Types(types.0 | Types::named(name).0)
                                }),
                            _ => Types(0),
                        };
                        (types.0 != 0).then_some(Check::Type(types))
                    }
                    "enum" => value.as_array().map(|options| {
                        let set = (options.len() > SCANNED_PROPERTIES
                            && options.iter().all(Schema::is_string))
                        .then(|| {
                            StringSet::new(options.iter().filter_map(Schema::as_str).collect())
                        })
                        .flatten();
                        match set {
                            Some(set) => Check::Strings(Box::new(Strings { options, set })),
                            None => Check::Enum(options),
                        }
                    }),
                    "const" => Some(Check::Const(value)),
                    "x-salp-requires" => format_requirement(schema).map(Check::FormatVersion),
                    // Beside `x-salp-removed`, the message explains that error.
                    "deprecationMessage" => value
                        .as_str()
                        .filter(|_| !is_removed(map))
                        .map(Check::Deprecated),
                    REMOVED_KEYWORD => is_removed(map).then(|| {
                        Check::Removed(map.get("deprecationMessage").and_then(Schema::as_str))
                    }),
                    REFERENCE_SET_KEYWORD => IndexQuery::deserialize(value).ok().map(|query| {
                        let key = crate::schema_keywords::query_key(&query);
                        Check::ReferenceSet(Box::new((query, key, value)))
                    }),
                    "minimum" | "exclusiveMinimum" => value
                        .as_number()
                        .and_then(|n| n.as_f64())
                        .map(|bound| Check::Minimum {
                            bound,
                            limit: value,
                            exclusive: keyword == "exclusiveMinimum",
                        }),
                    "maximum" | "exclusiveMaximum" => value
                        .as_number()
                        .and_then(|n| n.as_f64())
                        .map(|bound| Check::Maximum {
                            bound,
                            limit: value,
                            exclusive: keyword == "exclusiveMaximum",
                        }),
                    "multipleOf" => divisor(value).map(|_| Check::MultipleOf(value)),
                    "minLength" => count_limit(value).map(|_| Check::MinLength(value)),
                    "maxLength" => count_limit(value).map(Check::MaxLength),
                    "pattern" => value.as_str().and_then(|pattern| {
                        Some(Check::Pattern(
                            crate::pattern::compiled(pattern)?,
                            map.get("patternErrorMessage").and_then(Schema::as_str),
                        ))
                    }),
                    // Bundled schemas use `uri` and the unknown `color-hex`.
                    "format" => value
                        .as_str()
                        .filter(|format| *format == "uri")
                        .map(Check::Format),
                    "items" => match value.as_array() {
                        Some(items) => Some(Check::Tuple(Box::new(Tuple {
                            items: links(items),
                            additional: map
                                .get("additionalItems")
                                .filter(|additional| constant(*additional) != Some(true))
                                .map(link),
                        }))),
                        None => (constant(value) != Some(true)).then(|| Check::Items(link(value))),
                    },
                    "minItems" => count_limit(value).map(|_| Check::MinItems(value)),
                    "maxItems" => count_limit(value).map(Check::MaxItems),
                    "uniqueItems" => (value.as_bool() == Some(true)).then_some(Check::UniqueItems),
                    "contains" => Some(Check::Contains(link(value))),
                    "properties" | "patternProperties" | "additionalProperties" if !members => {
                        members = true;
                        Some(Check::Members(Box::new(Members::compile(map, base))))
                    }
                    "required" => value.as_array().map(|names| {
                        Check::Required(names.iter().filter_map(Schema::as_str).collect())
                    }),
                    "minProperties" => count_limit(value).map(|_| Check::MinProperties(value)),
                    "maxProperties" => count_limit(value).map(Check::MaxProperties),
                    "dependencies" => value.as_object().map(|dependencies| {
                        Check::Dependencies(
                            dependencies
                                .iter()
                                .map(|(name, dependency)| {
                                    let dependency = match dependency.as_array() {
                                        Some(names) => Dependency::Names(names),
                                        None => Dependency::Schema(link(dependency)),
                                    };
                                    (name, dependency)
                                })
                                .collect(),
                        )
                    }),
                    "propertyNames" => {
                        (constant(value) != Some(true)).then(|| Check::PropertyNames(link(value)))
                    }
                    "allOf" => {
                        for branch in value.as_array().into_iter().flatten() {
                            if constant(branch) != Some(true) {
                                checks.push(Check::Apply(link(branch)));
                            }
                        }
                        None
                    }
                    "anyOf" => value
                        .as_array()
                        .filter(|branches| {
                            !branches.iter().any(|branch| constant(branch) == Some(true))
                        })
                        .map(|branches| {
                            let gates: Option<Box<[FormatRequirement]>> =
                                branches.iter().map(format_requirement).collect();
                            match gates {
                                Some(gates) if !gates.is_empty() => {
                                    Check::VersionedAnyOf(Box::new(VersionedBranches {
                                        gates,
                                        branches: links(branches),
                                    }))
                                }
                                _ => Check::AnyOf(links(branches)),
                            }
                        }),
                    "oneOf" => value
                        .as_array()
                        .map(|branches| Check::OneOf(links(branches))),
                    "not" => match constant(value) {
                        Some(true) => Some(Check::Never),
                        Some(false) => None,
                        None => Some(Check::Not(link(value))),
                    },
                    "if" => {
                        let then = map.get("then");
                        let otherwise = map.get("else");
                        match constant(value) {
                            Some(true) => then.map(|then| Check::Apply(link(then))),
                            Some(false) => otherwise.map(|otherwise| Check::Apply(link(otherwise))),
                            None if then.is_some() || otherwise.is_some() => {
                                Some(Check::If(Box::new(Conditional {
                                    condition: link(value),
                                    then: then.map(link),
                                    otherwise: otherwise.map(link),
                                })))
                            }
                            None => None,
                        }
                    }
                    _ => None,
                };
            checks.extend(check);
        }
        if checks.is_empty() {
            Self::Any
        } else {
            Self::Checks(Checks {
                shared: shared.then(shared::slot),
                checks: checks.into(),
                flat: OnceLock::new(),
            })
        }
    }
}

impl Members {
    fn compile(map: Object<'static>, base: Base) -> Self {
        let known = map.get("properties").and_then(Schema::as_object);
        let mut properties: Box<[_]> = known
            .into_iter()
            .flatten()
            .map(|(name, schema)| (name, Link::new(schema, base)))
            .collect();
        let index = (properties.len() > SCANNED_PROPERTIES)
            .then(|| NameIndex::build(&mut properties, |(name, _)| name));
        let patterns = map
            .get("patternProperties")
            .and_then(Schema::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(pattern, schema)| {
                Some((crate::pattern::compiled(pattern)?, Link::new(schema, base)))
            })
            .collect();
        Self {
            properties,
            index,
            patterns,
            additional: map
                .get("additionalProperties")
                .map(|schema| Link::new(schema, base)),
            known,
        }
    }
}
