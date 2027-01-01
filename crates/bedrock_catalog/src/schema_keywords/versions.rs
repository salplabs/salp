use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct VersionRange<'a> {
    #[serde(default, borrow)]
    pub(super) minimum: Option<&'a str>,
    #[serde(default)]
    pub(super) target: bool,
    #[serde(default, borrow)]
    pub(super) maximum: Option<&'a str>,
    #[serde(default, borrow)]
    pub(super) exclusive_maximum: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentVersionRange<'a> {
    #[serde(default, borrow)]
    minimum: Option<&'a str>,
    #[serde(default, borrow)]
    maximum: Option<&'a str>,
    #[serde(default, borrow)]
    exclusive_maximum: Option<&'a str>,
    #[serde(default)]
    include_beta: bool,
}

impl VersionRange<'_> {
    pub(super) fn matches(&self, version: &str) -> Option<bool> {
        let version = version_parts(version)?;
        for (bound, inclusive, lower) in [
            (self.minimum, true, true),
            (self.maximum, true, false),
            (self.exclusive_maximum, false, false),
        ] {
            if let Some(bound) = bound {
                let order = version.cmp(&version_parts(bound)?);
                if (lower && order.is_lt())
                    || (!lower && (order.is_gt() || (!inclusive && order.is_eq())))
                {
                    return Some(false);
                }
            }
        }
        Some(true)
    }
}

pub(crate) fn version_range_matches(spec: &Value, version: &str) -> Option<bool> {
    VersionRange::deserialize(spec).ok()?.matches(version)
}

fn version_parts(value: &str) -> Option<[u32; 3]> {
    match numeric_version(value)? {
        (version, 3) => Some(version),
        _ => None,
    }
}

/// `major.minor[.patch]` as numbers and the count of parts, read byte by
/// byte: versions are parsed on every bounded schema a traversal meets.
fn numeric_version(value: &str) -> Option<([u32; 3], usize)> {
    let mut version = [0u32; 3];
    let mut part = 0;
    let mut digits = 0;
    for byte in value.bytes() {
        match byte {
            b'0'..=b'9' => {
                version[part] = version[part]
                    .checked_mul(10)?
                    .checked_add(u32::from(byte - b'0'))?;
                digits += 1;
            }
            b'.' if digits > 0 && part < 2 => {
                part += 1;
                digits = 0;
            }
            _ => return None,
        }
    }
    (digits > 0).then_some((version, part + 1))
}

/// A document's `format_version`, parsed once for every bound it meets.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum DocumentVersion {
    /// Missing or not a version: numeric bounds stay open.
    #[default]
    Unknown,
    Beta,
    Numeric([u32; 3]),
}

impl DocumentVersion {
    /// Legacy two-part versions such as `1.10` have a patch of 0.
    pub(crate) fn parse(version: Option<&str>) -> Self {
        match version {
            Some("beta") => Self::Beta,
            Some(version) => match numeric_version(version) {
                Some((parts, 2 | 3)) => Self::Numeric(parts),
                _ => Self::Unknown,
            },
            None => Self::Unknown,
        }
    }
}

pub(crate) fn compare_versions(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    Some(version_parts(a)?.cmp(&version_parts(b)?))
}

/// An `x-salp-requires` `formatVersion` condition on the document's own
/// `format_version`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FormatRequirement {
    Beta,
    Numeric(FormatRange),
}

impl FormatRequirement {
    pub(super) fn parse(rule: &Value) -> Option<Self> {
        if rule.as_str() == Some("beta") {
            return Some(Self::Beta);
        }
        FormatRange::parse(rule).map(Self::Numeric)
    }

    #[cfg(test)]
    pub(crate) fn admits(self, version: Option<&str>) -> bool {
        self.admits_version(DocumentVersion::parse(version))
    }

    pub(crate) fn admits_version(self, version: DocumentVersion) -> bool {
        match self {
            Self::Beta => version == DocumentVersion::Beta,
            Self::Numeric(range) => range.admits(version),
        }
    }
}

impl std::fmt::Display for FormatRequirement {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Beta => f.write_str("\"beta\""),
            Self::Numeric(range) => range.fmt(f),
        }
    }
}

/// A numeric range on the document's own
/// `format_version`, written like `x-salp-version`
/// (`{"minimum": "1.20.10", "exclusiveMaximum": "1.21.0"}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FormatRange {
    minimum: Option<[u32; 3]>,
    maximum: Option<[u32; 3]>,
    exclusive_maximum: Option<[u32; 3]>,
    include_beta: bool,
}

impl FormatRange {
    fn new(
        minimum: Option<&str>,
        maximum: Option<&str>,
        exclusive_maximum: Option<&str>,
        include_beta: bool,
    ) -> Option<Self> {
        // An invalid bound is an error, not an open one.
        let bound = |bound: Option<&str>| match bound {
            None => Some(None),
            Some(bound) => version_parts(bound).map(Some),
        };
        let range = Self {
            minimum: bound(minimum)?,
            maximum: bound(maximum)?,
            exclusive_maximum: bound(exclusive_maximum)?,
            include_beta,
        };
        (range.minimum.is_some() || range.maximum.is_some() || range.exclusive_maximum.is_some())
            .then_some(range)
    }

    fn parse(rule: &Value) -> Option<Self> {
        let range = DocumentVersionRange::deserialize(rule).ok()?;
        Self::new(
            range.minimum,
            range.maximum,
            range.exclusive_maximum,
            range.include_beta,
        )
    }

    /// Numeric ranges can explicitly include the independent beta format.
    /// Missing versions leave numeric ranges open, and legacy two-part
    /// versions such as `1.10` have a patch of 0.
    pub(crate) fn admits(self, version: DocumentVersion) -> bool {
        let version = match version {
            DocumentVersion::Beta => return self.include_beta,
            DocumentVersion::Unknown => return true,
            DocumentVersion::Numeric(version) => version,
        };
        self.minimum.is_none_or(|minimum| version >= minimum)
            && self.maximum.is_none_or(|maximum| version <= maximum)
            && self
                .exclusive_maximum
                .is_none_or(|maximum| version < maximum)
    }
}

impl std::fmt::Display for FormatRange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let version = |[major, minor, patch]: [u32; 3]| format!("{major}.{minor}.{patch}");
        let bounds: Vec<String> = [
            self.minimum.map(|bound| format!(">= {}", version(bound))),
            self.maximum.map(|bound| format!("<= {}", version(bound))),
            self.exclusive_maximum
                .map(|bound| format!("< {}", version(bound))),
        ]
        .into_iter()
        .flatten()
        .collect();
        f.write_str(&bounds.join(" and "))?;
        if self.include_beta {
            f.write_str(" or \"beta\"")?;
        }
        Ok(())
    }
}

/// The `x-salp-requires` `formatVersion` of a schema object: a range of the
/// document's own `format_version`. Unlike the other requirements it is not
/// projected; validators and schema traversals check it where they read the
/// document, so gated objects stay shared across contexts.
pub(crate) fn format_requirement(
    schema: crate::schema_ir::Schema<'_>,
) -> Option<FormatRequirement> {
    if !schema.has_format_bound() {
        return None;
    }
    let range = schema.get("x-salp-requires")?.get("formatVersion")?;
    if range.as_str() == Some("beta") {
        return Some(FormatRequirement::Beta);
    }
    let bound = |name| range.get(name).and_then(|bound| bound.as_str());
    FormatRange::new(
        bound("minimum"),
        bound("maximum"),
        bound("exclusiveMaximum"),
        range.get("includeBeta").and_then(|value| value.as_bool()) == Some(true),
    )
    .map(FormatRequirement::Numeric)
}
