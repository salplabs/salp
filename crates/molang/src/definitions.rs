//! Pinned Bedrock.dev Molang built-in definitions.
//!
//! The signature catalog is intentionally plain text so it can be
//! refreshed from the Bedrock documentation without editing Rust code. The
//! language service parses it once and never accesses the network at runtime.

use std::collections::{BTreeSet, HashMap};
use std::sync::OnceLock;

use salp_project_config::latest_stable;

const SIGNATURES: &str = include_str!("../data/molang_signatures.txt");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueKind {
    Number,
    String,
    Array,
    Scalar,
    Any,
}

impl ValueKind {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Number => "number",
            Self::String => "string",
            Self::Array => "array",
            Self::Scalar => "number or string",
            Self::Any => "any",
        }
    }

    pub(crate) fn accepts(self, actual: Self) -> bool {
        self == Self::Any
            || self == actual
            || (self == Self::Scalar && matches!(actual, Self::Number | Self::String))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parameter {
    pub name: &'static str,
    pub kind: ValueKind,
    pub source: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signature {
    pub name: &'static str,
    pub documentation: &'static str,
    pub parameters: Vec<Parameter>,
    pub minimum_arguments: usize,
    pub variadic: bool,
    pub return_kind: ValueKind,
    pub constant: bool,
    pub minimum_version: Option<[u32; 3]>,
    /// First engine version in which the query is unavailable.
    pub removed_version: Option<[u32; 3]>,
    pub requires: BTreeSet<String>,
}

static PARSED: OnceLock<Vec<Signature>> = OnceLock::new();
static BY_NAME: OnceLock<HashMap<&'static str, &'static Signature>> = OnceLock::new();

pub fn signatures() -> &'static [Signature] {
    PARSED.get_or_init(|| parse_catalog(SIGNATURES))
}

fn by_name() -> &'static HashMap<&'static str, &'static Signature> {
    BY_NAME.get_or_init(|| {
        signatures()
            .iter()
            .map(|signature| (signature.name, signature))
            .collect()
    })
}

/// A concise, Molang-formatted title for hovers and signature help.
pub(crate) fn signature_title(signature: &Signature) -> String {
    let call = if signature.constant {
        signature.name.to_owned()
    } else {
        let parameters = signature
            .parameters
            .iter()
            .map(|parameter| match parameter.kind {
                ValueKind::Any => parameter.name.to_owned(),
                kind => format!("{}: {}", parameter.name, kind.name()),
            })
            .collect::<Vec<_>>();
        let parameters = if signature.variadic && parameters.is_empty() {
            "...".into()
        } else {
            parameters.join(", ")
        };
        format!("{}({parameters})", signature.name)
    };
    format!("{call} → {}", signature.return_kind.name())
}

/// Markdown displayed by the hover provider for a documented built-in.
pub(crate) fn hover_documentation(signature: &Signature) -> String {
    format!(
        "### `{}`\n\n{}",
        signature_title(signature),
        signature.documentation
    )
}

/// Active version constraint for built-in catalog resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VersionCheck<'a> {
    /// No version constraint: all catalog entries are available.
    Unconstrained,
    /// Exact engine version string (e.g. from project `target_version`).
    Engine(&'a str, [u32; 3]),
    /// Explicit [`crate::MolangVersion`] (from `parse_with_version`,
    /// `format_version`, or a versioned JSON expression object).
    Molang(crate::MolangVersion),
}

impl<'a> VersionCheck<'a> {
    pub(crate) fn from_target(target: Option<&'a str>) -> Self {
        match target.and_then(|value| version_parts(value).map(|parts| (value, parts))) {
            Some((label, parts)) => Self::Engine(label, parts),
            None => Self::Unconstrained,
        }
    }

    pub(crate) fn for_expression(expr: &crate::MolangDocument, target: Option<&'a str>) -> Self {
        if let Some(version) = expr.version_override() {
            if let Some(target_str) = target {
                if crate::MolangVersion::from_engine_version_str(target_str) == Some(version) {
                    if let Some(parts) = version_parts(target_str) {
                        return Self::Engine(target_str, parts);
                    }
                }
            }
            return Self::Molang(version);
        }
        Self::from_target(target)
    }

    pub(crate) fn label(self) -> Option<&'a str> {
        match self {
            Self::Unconstrained => None,
            Self::Engine(label, _) => Some(label),
            Self::Molang(version) => Some(version.engine_version_str().unwrap_or("-1")),
        }
    }
}

pub fn query_signature(name: &str, target: Option<&str>) -> Option<&'static Signature> {
    let full = name.strip_prefix("query.").unwrap_or(name);
    let name = format!("query.{full}");
    let signature = by_name().get(name.as_str()).copied()?;
    is_available(signature, target).then_some(signature)
}

pub fn query_signature_for_version(
    name: &str,
    version: crate::MolangVersion,
) -> Option<&'static Signature> {
    let full = name.strip_prefix("query.").unwrap_or(name);
    let name = format!("query.{full}");
    let signature = by_name().get(name.as_str()).copied()?;
    is_available_for(signature, VersionCheck::Molang(version)).then_some(signature)
}

pub(crate) fn signature_for(name: &str, target: Option<&str>) -> Option<&'static Signature> {
    signature_for_version(name, VersionCheck::from_target(target))
}

pub(crate) fn signature_for_version(
    name: &str,
    check: VersionCheck<'_>,
) -> Option<&'static Signature> {
    let name = if name.bytes().any(|c| c.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(name.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(name)
    };
    let signature = by_name().get(name.as_ref()).copied()?;
    if (name.starts_with("math.") || name.starts_with("query.") || name.starts_with("variable."))
        && is_available_for(signature, check)
    {
        Some(signature)
    } else {
        None
    }
}

/// The engine variables: those the game sets, so no file defines them.
pub(crate) fn engine_variables() -> impl Iterator<Item = &'static Signature> {
    signatures()
        .iter()
        .filter(|signature| signature.name.starts_with("variable."))
}

/// The engine variable `label` names (`variable.particle_age` or
/// `v.particle_age`, in any case), whatever its context.
pub(crate) fn engine_variable_label(label: &str) -> Option<&'static Signature> {
    let (namespace, member) = label.split_once('.')?;
    if !namespace.eq_ignore_ascii_case("v") && !namespace.eq_ignore_ascii_case("variable") {
        return None;
    }
    engine_variable_named(member)
}

fn engine_variable_named(name: &str) -> Option<&'static Signature> {
    let name = format!("variable.{}", name.to_ascii_lowercase());
    by_name().get(name.as_str()).copied()
}

/// The engine variable `name`, the part after `variable.`, that the game
/// sets in `context`. An unknown environment sets none.
pub fn engine_variable(name: &str, context: &crate::MolangContext) -> Option<&'static Signature> {
    engine_variable_named(name).filter(|signature| engine_variable_allowed(signature, context))
}

/// Whether the game sets the engine variable `signature` in `context`.
pub(crate) fn engine_variable_allowed(
    signature: &Signature,
    context: &crate::MolangContext,
) -> bool {
    context
        .capabilities
        .as_ref()
        .is_some_and(|capabilities| signature.requires.is_subset(capabilities))
}

/// Query policy and environment requirements, independent of version filtering.
pub fn query_allowed(name: &str, context: &crate::MolangContext) -> bool {
    context.queries.allows(name)
        && context.capabilities.as_ref().is_none_or(|capabilities| {
            by_name()
                .get(name)
                .is_none_or(|signature| signature.requires.is_subset(capabilities))
        })
}

/// Check an already-resolved query without another catalog lookup.
pub(crate) fn signature_allowed(signature: &Signature, context: &crate::MolangContext) -> bool {
    context.queries.allows(signature.name)
        && context
            .capabilities
            .as_ref()
            .is_none_or(|capabilities| signature.requires.is_subset(capabilities))
}

pub fn is_known_query(name: &str) -> bool {
    name.starts_with("query.") && by_name().contains_key(name)
}

pub fn is_known_math(name: &str) -> bool {
    name.starts_with("math.") && by_name().contains_key(name)
}

pub(crate) fn is_known_query_for(name: &str, target: Option<&str>) -> bool {
    name.starts_with("query.")
        && by_name()
            .get(name)
            .is_some_and(|signature| is_available(signature, target))
}

/// Documentation for a built-in available in the project target version.
/// Not for an engine variable: the game sets it only in some contexts, so
/// only a lookup that knows the string's context ([`engine_variable`])
/// documents it.
pub(crate) fn documentation_for(name: &str, target: Option<&str>) -> Option<String> {
    documentation_for_version(name, VersionCheck::from_target(target))
}

pub(crate) fn documentation_for_version(name: &str, check: VersionCheck<'_>) -> Option<String> {
    let name = if name.bytes().any(|c| c.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(name.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(name)
    };
    if name.starts_with("variable.") {
        return None;
    }
    if let Some(signature) = signature_for_version(&name, check) {
        if signature.name != "query.unknown" {
            return Some(hover_documentation(signature));
        }
    }
    (name.starts_with("query.")
        && by_name()
            .get(name.as_ref())
            .is_some_and(|signature| is_available_for(signature, check)))
    .then(|| {
        format!(
            "### `{name}`\n\nDocumented Bedrock Molang query (catalog {}).\n\n[Bedrock.dev](https://bedrock.dev/docs/stable/Molang#{name})",
            latest_stable().unwrap_or_default()
        )
    })
}

pub fn documentation(name: &str) -> Option<String> {
    documentation_for(name, None)
}

fn parse_catalog(source: &'static str) -> Vec<Signature> {
    source
        .lines()
        .enumerate()
        .filter_map(|(line_number, line)| {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            parse_signature(line).or_else(|| {
                debug_assert!(false, "invalid Molang signature catalog line {line_number}");
                None
            })
        })
        .collect()
}

fn parse_signature(line: &'static str) -> Option<Signature> {
    let mut fields = line.splitn(5, '|');
    let name = fields.next()?.trim();
    let parameters = fields.next()?.trim();
    let return_kind = parse_kind(fields.next()?.trim())?;
    let flags = fields.next()?.trim();
    let documentation = fields.next()?.trim();
    let mut minimum_arguments = 0;
    let mut explicit_minimum = false;
    let mut variadic = false;
    let mut constant = false;
    let mut minimum_version = None;
    let mut removed_version = None;
    let mut requires = BTreeSet::new();
    for flag in flags
        .split(',')
        .map(str::trim)
        .filter(|flag| !flag.is_empty())
    {
        match flag {
            "function" => {}
            "variadic" => variadic = true,
            "constant" => constant = true,
            "unknown" => variadic = true,
            flag if flag.starts_with("min=") => {
                minimum_arguments = flag.strip_prefix("min=")?.parse().ok()?;
                explicit_minimum = true;
            }
            flag if flag.starts_with("requires=") => {
                requires.extend(
                    flag.strip_prefix("requires=")?
                        .split('+')
                        .map(str::to_owned),
                );
            }
            flag if flag.starts_with("removed=") => {
                removed_version = Some(version_parts(flag.strip_prefix("removed=")?)?);
            }
            flag if flag.starts_with("since=") => {
                minimum_version = Some(version_parts(flag.strip_prefix("since=")?)?);
            }
            _ => return None,
        }
    }
    let parameters = parameters
        .split(',')
        .filter(|parameter| !parameter.trim().is_empty())
        .map(parse_parameter)
        .collect::<Option<Vec<_>>>()?;
    if !variadic && !constant && !explicit_minimum {
        minimum_arguments = parameters.len();
    }
    Some(Signature {
        name,
        documentation,
        parameters,
        minimum_arguments,
        variadic,
        return_kind,
        constant,
        minimum_version,
        removed_version,
        requires,
    })
}

fn parse_parameter(parameter: &'static str) -> Option<Parameter> {
    let (name, kind) = parameter.trim().split_once(':')?;
    let (kind, source) = kind
        .split_once('@')
        .map_or((kind, None), |(kind, source)| (kind, Some(source)));
    Some(Parameter {
        name: name.trim(),
        kind: parse_kind(kind.trim())?,
        source,
    })
}

fn parse_kind(kind: &str) -> Option<ValueKind> {
    match kind {
        "number" => Some(ValueKind::Number),
        "string" => Some(ValueKind::String),
        "array" => Some(ValueKind::Array),
        "scalar" => Some(ValueKind::Scalar),
        "any" => Some(ValueKind::Any),
        _ => None,
    }
}

/// Without a target any version may be meant, so every query is available, as
/// in the schemas.
fn is_available(signature: &Signature, target: Option<&str>) -> bool {
    is_available_for(signature, VersionCheck::from_target(target))
}

pub(crate) fn is_available_for(signature: &Signature, check: VersionCheck<'_>) -> bool {
    match check {
        VersionCheck::Unconstrained => true,
        VersionCheck::Engine(_, target) => {
            signature
                .minimum_version
                .is_none_or(|minimum| minimum <= target)
                && signature
                    .removed_version
                    .is_none_or(|removed| target < removed)
        }
        VersionCheck::Molang(version) => match version.engine_version() {
            None => {
                // `MolangVersion::Invalid` resolves no standard queries or
                // version-gated built-ins under strict checks.
                !signature.name.starts_with("query.")
                    && signature.minimum_version.is_none()
                    && signature.removed_version.is_none()
            }
            Some(target) => {
                let min_ok = version.next_engine_version().is_none_or(|next| {
                    signature
                        .minimum_version
                        .is_none_or(|minimum| minimum < next)
                });
                let removed_ok = signature
                    .removed_version
                    .is_none_or(|removed| target < removed);
                min_ok && removed_ok
            }
        },
    }
}

fn version_parts(version: &str) -> Option<[u32; 3]> {
    let version = version.split('+').next()?.split('-').next()?;
    let mut values = version.split('.').map(str::parse::<u32>);
    Some([
        values.next()?.ok()?,
        values.next()?.ok()?,
        values.next().and_then(Result::ok).unwrap_or(0),
    ])
}

#[cfg(test)]
mod refresh_tests {
    use super::*;

    #[test]
    fn new_queries_follow_their_documented_release_boundaries() {
        for name in [
            "query.has_all_biome_tags",
            "query.has_any_biome_tags",
            "query.head_is_in_water",
        ] {
            assert!(query_signature(name, Some("1.26.40")).is_none());
            assert!(query_signature(name, Some("1.26.50")).is_some());
        }
        assert!(query_signature("query.fuse_time", Some("1.26.20")).is_none());
        assert!(query_signature("query.fuse_time", Some("1.26.30")).is_some());
        assert!(query_signature("query.is_laying", Some("1.26.60")).is_none());
        assert!(query_signature("query.is_laying", Some("1.26.70")).is_some());
    }
}
