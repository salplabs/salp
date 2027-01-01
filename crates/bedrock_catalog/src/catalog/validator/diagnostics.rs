use super::*;
use std::fmt::Write as _;

fn minimum_count(limit: Schema<'_>, noun: &str) -> String {
    let n = count_limit(limit).unwrap();
    if n == u64::MAX {
        return match noun {
            "property" => format!("{limit} properties"),
            _ => format!("{limit} {noun}s"),
        };
    }
    count(n, noun)
}

impl<'v> Failure<'v, '_> {
    pub(super) fn is_unshared(&self) -> bool {
        matches!(self.kind, Kind::Unshared { .. })
    }

    pub(super) fn pointer(&self) -> String {
        let mut pointer = String::new();
        for segment in self.path.iter() {
            pointer.push('/');
            match segment {
                Segment::Key(key, _) => {
                    pointer.push_str(&salp_json::escape_pointer_segment_cow(key))
                }
                Segment::Index(index) => {
                    let _ = write!(pointer, "{index}");
                }
            }
        }
        pointer
    }

    /// The instance as messages quote it.
    fn found(&self) -> String {
        describe(self.node)
    }

    pub(super) fn diagnostic(self, spellings: &mut Spellings<'v>) -> BedrockSchemaDiagnostic {
        let pointer = self.pointer();
        let found = self.found();
        let node_span = self.node.span();
        let pointer_span = match self.kind {
            Kind::Unknown { .. }
            | Kind::Forbidden(_)
            | Kind::Name { .. }
            | Kind::NamePattern { .. }
            | Kind::Unshared { .. } => self.span,
            _ => match self.path.last() {
                Some(Segment::Key(_, key_span)) => *key_span,
                _ => {
                    if self.node.is_object() || self.node.is_array() {
                        Span::new(node_span.start, node_span.start + 1)
                    } else {
                        node_span
                    }
                }
            },
        };
        let existing_target = Some(BedrockSchemaFixTarget::Existing {
            key_start: pointer_span.start,
            value: node_span,
        });
        let (code, message, fixes): (&str, String, Vec<BedrockSchemaFix>) = match &self.kind {
            Kind::False => (
                "validation",
                "This value is not allowed here.".into(),
                Vec::new(),
            ),
            Kind::Unavailable { .. } => (
                "unavailable",
                "This is not available with the project's `targetVersion` and experiments.".into(),
                Vec::new(),
            ),
            Kind::Type(types) => {
                let names = types.names().collect::<Vec<_>>();
                // An object or nothing replaces the value, and every other type keeps its meaning.
                let (keeping, replacing): (Vec<_>, Vec<_>) = names
                    .iter()
                    .partition(|name| !matches!(**name, "object" | "null"));
                let fixes = keeping
                    .into_iter()
                    .chain(replacing)
                    .filter_map(|name| crate::catalog::convert_value(self.node, name))
                    .take(MAX_SCHEMA_FIXES)
                    .map(|value| crate::catalog::set_fix(&pointer, value, existing_target))
                    .collect();
                (
                    "type",
                    format!(
                        "Expected {}, found {}.",
                        list(&names, "or"),
                        a_kind(self.node)
                    ),
                    fixes,
                )
            }
            // The closest spelling of a too new version is an unrelated one.
            Kind::Enum(options) if newest_below(options, self.node).is_some() => {
                let newest = newest_below(options, self.node).unwrap_or_default();
                (
                    "newer-version",
                    format!("Expected a version up to `{newest}`; found {found}."),
                    vec![crate::catalog::set_fix(
                        &pointer,
                        newest.into(),
                        existing_target,
                    )],
                )
            }
            Kind::Reference(options, missing) if missing.unseen => {
                let current = self.node.text();
                let written = current.unwrap_or_default();
                let candidates = spellings.candidates(options, written);
                (
                    "undeclared",
                    did_you_mean(
                        format!("Nothing in this project defines {found}."),
                        suggestion(written, &candidates),
                    ),
                    offered(options, current, &candidates)
                        .into_iter()
                        .map(|value| crate::catalog::set_fix(&pointer, value, existing_target))
                        .collect(),
                )
            }
            Kind::Reference(options, _) if options.len() == 0 => (
                "reference",
                format!("{found} is not defined in this project."),
                Vec::new(),
            ),
            Kind::Enum(options) | Kind::Reference(options, _) => {
                let mut message =
                    format!("Expected one of {}; found {found}.", options_text(options));
                let current = self.node.text();
                let candidates =
                    current.map_or_else(Vec::new, |current| spellings.candidates(options, current));
                message = did_you_mean(
                    message,
                    current.and_then(|current| suggestion(current, &candidates)),
                );
                let fixes = offered(options, current, &candidates)
                    .into_iter()
                    .map(|value| crate::catalog::set_fix(&pointer, value, existing_target))
                    .collect();
                let code = if matches!(self.kind, Kind::Reference(..)) {
                    "reference"
                } else {
                    "enum"
                };
                (code, message, fixes)
            }
            Kind::Const(expected) => (
                "enum",
                format!("Expected {expected}; found {found}."),
                vec![crate::catalog::set_fix(
                    &pointer,
                    expected.to_value(),
                    existing_target,
                )],
            ),
            Kind::Required(name) => (
                "required",
                format!("Missing required property `{name}`."),
                vec![BedrockSchemaFix {
                    title: format!("Add `{name}`"),
                    pointer: format!("{pointer}/{}", salp_json::escape_pointer_segment(name)),
                    // Editors fill in the property's starter value.
                    value: Some(Value::Null),
                    rename: None,
                    target: Some(BedrockSchemaFixTarget::InsertInto { parent: node_span }),
                }],
            ),
            Kind::Unknown { name, known } => {
                let known = known.iter().flat_map(|properties| properties.keys());
                let suggestion = suggest(name, known);
                (
                    "unknown-property",
                    did_you_mean(format!("Unknown property `{name}`."), suggestion),
                    name_fixes(&pointer, name, suggestion, existing_target),
                )
            }
            Kind::Forbidden(name) => (
                "forbidden-property",
                format!("Property `{name}` is not allowed here."),
                vec![remove_fix(&pointer, name, existing_target)],
            ),
            Kind::Name {
                name,
                options,
                reference,
            } => {
                let suggestion = options
                    .as_ref()
                    .and_then(|options| suggestion(name, &spellings.candidates(options, name)));
                (
                    match reference {
                        Some(missing) if missing.unseen => "undeclared",
                        Some(_) => "reference-name",
                        None => "property-name",
                    },
                    did_you_mean(
                        format!("Property name `{name}` is not allowed here."),
                        suggestion,
                    ),
                    name_fixes(&pointer, name, suggestion, existing_target),
                )
            }
            Kind::NamePattern {
                name,
                pattern,
                message,
            } => (
                "property-name",
                match message {
                    Some(message) => format!("`{name}` is not a valid name. {message}"),
                    None => format!("Property name `{name}` must match `{pattern}`."),
                },
                vec![remove_fix(&pointer, name, existing_target)],
            ),
            Kind::Minimum { limit, exclusive } => (
                "validation",
                format!(
                    "Expected a number {} {limit}; found {found}.",
                    if *exclusive {
                        "greater than"
                    } else {
                        "of at least"
                    }
                ),
                (!exclusive)
                    .then(|| crate::catalog::set_fix(&pointer, limit.to_value(), existing_target))
                    .into_iter()
                    .collect(),
            ),
            Kind::Maximum { limit, exclusive } => (
                "validation",
                format!(
                    "Expected a number {} {limit}; found {found}.",
                    if *exclusive {
                        "less than"
                    } else {
                        "of at most"
                    }
                ),
                (!exclusive)
                    .then(|| crate::catalog::set_fix(&pointer, limit.to_value(), existing_target))
                    .into_iter()
                    .collect(),
            ),
            Kind::MultipleOf(multiple) => (
                "validation",
                format!("Expected a multiple of {multiple}; found {found}."),
                Vec::new(),
            ),
            Kind::MinLength(limit) => (
                "validation",
                format!(
                    "Expected at least {}; found {found}.",
                    minimum_count(*limit, "character")
                ),
                Vec::new(),
            ),
            Kind::MaxLength(limit) => (
                "validation",
                format!(
                    "Expected at most {}; found {found}.",
                    count(*limit, "character")
                ),
                Vec::new(),
            ),
            Kind::Pattern { pattern, message } => (
                "validation",
                match message {
                    Some(message) => format!("{found} is not valid here. {message}"),
                    None => format!("Expected a string matching `{pattern}`; found {found}."),
                },
                Vec::new(),
            ),
            Kind::Format(format) => (
                "validation",
                format!("Expected a valid {format}; found {found}."),
                Vec::new(),
            ),
            Kind::MinItems(limit) => (
                "validation",
                format!(
                    "Expected at least {}; found {}.",
                    minimum_count(*limit, "item"),
                    self.node.as_array().map_or(0, JsonArray::len)
                ),
                Vec::new(),
            ),
            Kind::MaxItems(limit) => (
                "validation",
                format!(
                    "Expected at most {}; found {}.",
                    count(*limit, "item"),
                    self.node.as_array().map_or(0, JsonArray::len)
                ),
                Vec::new(),
            ),
            Kind::UniqueItems => (
                "validation",
                "Array items must be unique.".into(),
                Vec::new(),
            ),
            Kind::Contains => (
                "validation",
                "No item in this array has the required form.".into(),
                Vec::new(),
            ),
            Kind::MinProperties(limit) => (
                "validation",
                format!(
                    "Expected at least {}; found {}.",
                    minimum_count(*limit, "property"),
                    self.node.as_object().map_or(0, JsonObject::len)
                ),
                Vec::new(),
            ),
            Kind::MaxProperties(limit) => (
                "validation",
                format!(
                    "Expected at most {}; found {}.",
                    count(*limit, "property"),
                    self.node.as_object().map_or(0, JsonObject::len)
                ),
                Vec::new(),
            ),
            Kind::Not => (
                "validation",
                "This value has a form that is not allowed here.".into(),
                Vec::new(),
            ),
            Kind::FormatVersion(requirement, version) => {
                let actual = match version {
                    Some(version) => format!("this file uses {version}"),
                    None => "this file has no format version".into(),
                };
                (
                    "format-version",
                    format!("This requires `format_version` {requirement}; {actual}."),
                    Vec::new(),
                )
            }
            Kind::Deprecated(message) => ("deprecated", (*message).into(), Vec::new()),
            Kind::Unshared {
                name,
                definition,
                users,
            } => (
                "unshared",
                format!(
                    "`{name}` is missing from {}, which also {} `{definition}`.",
                    some_of(
                        &users
                            .iter()
                            .map(|user| format!("`{user}`"))
                            .collect::<Vec<_>>()
                    ),
                    if users.len() == 1 { "uses" } else { "use" }
                ),
                Vec::new(),
            ),
            Kind::Removed(message, version) => {
                let name = match self.path.last() {
                    Some(Segment::Key(name, _)) => Some(*name),
                    _ => None,
                };
                let subject = name.map_or_else(|| "This value".into(), |name| format!("`{name}`"));
                let mut text = format!("{subject} is not supported in `format_version` {version}.");
                if let Some(message) = message {
                    let _ = write!(text, " {message}");
                }
                let fixes = name
                    .map(|name| BedrockSchemaFix {
                        title: format!("Remove `{name}`"),
                        pointer: pointer.clone(),
                        value: None,
                        rename: None,
                        target: existing_target,
                    })
                    .into_iter()
                    .collect();
                ("removed", text, fixes)
            }
            Kind::Union(_) => (
                "union",
                "Value does not match any allowed schema form.".into(),
                Vec::new(),
            ),
            Kind::Ambiguous => (
                "union",
                "Value matches more than one allowed schema form.".into(),
                Vec::new(),
            ),
            Kind::Stopped => (
                "validation-limit",
                format!(
                    "Validation stopped here: the schema nests more than {MAX_DEPTH} levels, \
                     likely through a reference cycle. This value was not checked."
                ),
                Vec::new(),
            ),
        };
        let missing = match self.kind {
            Kind::Reference(_, missing) => self.node.text().map(|name| (name, missing)),
            Kind::Name {
                name,
                reference: Some(missing),
                ..
            } => Some((name, missing)),
            _ => None,
        };
        let declare = missing.and_then(|(name, missing)| {
            Some(UndeclaredName {
                list: missing.declare?.to_owned(),
                name: missing
                    .prefix
                    .and_then(|prefix| name.strip_prefix(prefix))
                    .unwrap_or(name)
                    .to_owned(),
            })
        });
        let unseen = missing.is_some_and(|(_, missing)| missing.unseen);
        BedrockSchemaDiagnostic {
            declare,
            accepts_string: matches!(self.kind, Kind::Type(types) if types.names().any(|name| name == "string")),
            severity: if unseen
                || matches!(
                    self.kind,
                    Kind::Stopped | Kind::Deprecated(_) | Kind::Unshared { .. }
                ) {
                Severity::Warning
            } else {
                Severity::Error
            },
            help: match self.kind {
                Kind::FormatVersion(FormatRequirement::Beta, _) => {
                    "Use `beta` as the file's `format_version`, or remove this value."
                }
                _ => help(code),
            },
            code,
            instance_path: pointer,
            message,
            fixes,
            span: Some(self.span),
            pointer_span: Some(pointer_span),
        }
    }
}

/// Fixes for a property whose name isn't accepted: the `suggestion` first.
fn name_fixes(
    pointer: &str,
    name: &str,
    suggestion: Option<&str>,
    target: Option<BedrockSchemaFixTarget>,
) -> Vec<BedrockSchemaFix> {
    suggestion
        .map(|suggestion| crate::catalog::rename_fix(pointer, name, suggestion, target))
        .into_iter()
        .chain([remove_fix(pointer, name, target)])
        .collect()
}

fn remove_fix(
    pointer: &str,
    name: &str,
    target: Option<BedrockSchemaFixTarget>,
) -> BedrockSchemaFix {
    BedrockSchemaFix {
        title: format!("Remove `{name}`"),
        pointer: format!("{pointer}/{}", salp_json::escape_pointer_segment(name)),
        value: None,
        rename: None,
        target,
    }
}

/// What to do about a name only something Salp cannot see may define.
pub const UNDECLARED_HELP: &str = "Check the spelling. If a script or another add-on defines it, list it in `salp.check.definedElsewhere` in config.json.";

fn help(code: &str) -> &'static str {
    match code {
        "unknown-property" => "Remove or rename the unsupported property.",
        "forbidden-property" => "Remove this property.",
        "property-name" => "Rename or remove this property.",
        "reference" | "reference-name" => "Check the spelling, or add what this name refers to.",
        "undeclared" => UNDECLARED_HELP,
        "unshared" => {
            "Add the name there too. If it is never needed there, ignore this or turn the rule off."
        }
        "unavailable" => "Remove this, or check the project's `targetVersion` and experiments.",
        "required" => "Add the required property to this object.",
        "enum" | "newer-version" => "Replace the highlighted value with one of the allowed values.",
        "type" => "Change the highlighted value to the expected JSON type.",
        "validation-limit" => "Break the schema's reference cycle; values here were not validated.",
        "deprecated" => "Use the replacement, or remove this. Newer versions may reject it.",
        "removed" => "Use the replacement, or remove this. Minecraft rejects or ignores it.",
        "format-version" => "Use a compatible `format_version`, or remove this value.",
        _ => "Check the highlighted value against the Bedrock field documentation.",
    }
}

fn count(count: u64, noun: &str) -> String {
    match (count, noun) {
        (1, _) => format!("1 {noun}"),
        (_, "property") => format!("{count} properties"),
        _ => format!("{count} {noun}s"),
    }
}

/// The first few `names`, and how many more there are.
pub(crate) fn some_of<S: AsRef<str>>(names: &[S]) -> String {
    const SHOWN: usize = 3;
    let mut shown: Vec<&str> = names.iter().take(SHOWN).map(S::as_ref).collect();
    let more = count(names.len().saturating_sub(SHOWN) as u64, "other");
    if names.len() > SHOWN {
        shown.push(&more);
    }
    list(&shown, "and")
}

fn list(items: &[&str], conjunction: &str) -> String {
    match items {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [init @ .., last] => format!("{} {conjunction} {last}", init.join(", ")),
    }
}

fn a_kind(node: JsonNode<'_>) -> &'static str {
    match node.kind() {
        JsonKind::Object => "an object",
        JsonKind::Array => "an array",
        JsonKind::String | JsonKind::Key => "a string",
        JsonKind::Number => "a number",
        JsonKind::True | JsonKind::False => "a boolean",
        JsonKind::Null | JsonKind::Missing => "null",
    }
}

/// A scalar as written, or what kind of container it is.
fn describe(node: JsonNode<'_>) -> String {
    match node.kind() {
        JsonKind::Object | JsonKind::Array => a_kind(node).into(),
        JsonKind::Key => Value::String(node.text().unwrap_or_default().to_owned()).to_string(),
        _ => node.source_text().to_owned(),
    }
}

/// The first options, as messages list them.
fn options_text(options: &Options<'_>) -> String {
    const DISPLAYED: usize = 3;
    let total = options.len();
    let shown = if total <= DISPLAYED {
        total
    } else {
        DISPLAYED - 1
    };
    let mut text = String::new();
    for index in 0..shown {
        if index > 0 {
            text.push_str(if total <= DISPLAYED && index == shown - 1 {
                " or "
            } else {
                ", "
            });
        }
        text.push_str(&options.display(index));
    }
    if shown < total {
        let _ = write!(text, " or {} other candidates", total - shown);
    }
    text
}

/// The newest version among `options` when `node` is a newer one. Options that
/// are not versions, such as `beta`, do not count.
fn newest_below<'o>(options: &'o Options<'_>, node: JsonNode<'_>) -> Option<&'o str> {
    let written = node.text()?;
    // Most values are not versions at all.
    compare_versions(written, written)?;
    let mut newest: Option<&str> = None;
    for version in (0..options.len()).filter_map(|index| options.text(index)) {
        match compare_versions(written, version) {
            Some(order) if !order.is_gt() => return None,
            None => continue,
            Some(_) => {}
        }
        if newest.is_none_or(|newest| {
            compare_versions(version, newest).is_some_and(|order| order.is_gt())
        }) {
            newest = Some(version);
        }
    }
    newest
}

/// The values quick fixes offer for `current`, best first. `candidates` are the
/// options worth comparing it with.
pub(super) fn offered(
    options: &Options<'_>,
    current: Option<&str>,
    candidates: &[(usize, &str)],
) -> Vec<Value> {
    let total = options.len();
    let mut places = match current {
        Some(current) => closest(current, candidates.iter().copied()).collect(),
        None => Vec::new(),
    };
    if places.is_empty() && (current.is_none() || total <= MAX_SCHEMA_FIXES) {
        places = (0..total.min(MAX_SCHEMA_FIXES)).collect();
    }
    places.into_iter().map(|at| options.value(at)).collect()
}
