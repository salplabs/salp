//! Molang language and evaluation version mapping.
//!
//! Bedrock versions Molang semantics independently from individual JSON schema
//! revisions, driven by pack `format_version` / `min_engine_version` or an
//! explicit per-expression object (`{"expression": "...", "version": N}`).

/// Molang language version (`-1` through `13`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(i16)]
pub enum MolangVersion {
    /// Invalid / negative raw version.
    ///
    /// Uses [`Self::V0`] parser and evaluation rules. Under strict catalog
    /// checks, no standard queries or version-gated built-ins resolve.
    Invalid = -1,
    /// `< 1.17.0`
    V0 = 0,
    /// `1.17.0`
    V1 = 1,
    /// `1.17.30`
    V2 = 2,
    /// Raw version `3` only (`1.17.40` maps to [`Self::V4`]).
    V3 = 3,
    /// `1.17.40`
    V4 = 4,
    /// `1.18.10`
    V5 = 5,
    /// `1.18.20`
    V6 = 6,
    /// `1.19.60`
    V7 = 7,
    /// `1.20.0`
    V8 = 8,
    /// `1.20.10`
    V9 = 9,
    /// `1.20.40`
    V10 = 10,
    /// `1.20.50`
    V11 = 11,
    /// `1.20.70`
    V12 = 12,
    /// `1.21.100`
    V13 = 13,
}

impl Default for MolangVersion {
    fn default() -> Self {
        Self::LATEST
    }
}

impl MolangVersion {
    /// Most recent Molang version supported by Bedrock.
    pub const LATEST: Self = Self::V13;

    /// Raw integer value (`-1..=13`).
    #[inline]
    pub const fn as_raw(self) -> i16 {
        self as i16
    }

    /// Map a raw version integer, clamping `< 0` to [`Self::Invalid`] and
    /// `> 13` to [`Self::LATEST`].
    #[inline]
    pub const fn from_raw(raw: i16) -> Self {
        match raw {
            ..0 => Self::Invalid,
            0 => Self::V0,
            1 => Self::V1,
            2 => Self::V2,
            3 => Self::V3,
            4 => Self::V4,
            5 => Self::V5,
            6 => Self::V6,
            7 => Self::V7,
            8 => Self::V8,
            9 => Self::V9,
            10 => Self::V10,
            11 => Self::V11,
            12 => Self::V12,
            13.. => Self::LATEST,
        }
    }

    /// Map a release `(major, minor, patch)` engine/format version to its
    /// [`MolangVersion`].
    #[inline]
    pub const fn from_engine_version(major: u32, minor: u32, patch: u32) -> Self {
        Self::from_engine_version_parts(major, minor, patch, false)
    }

    const fn from_engine_version_parts(
        major: u32,
        minor: u32,
        patch: u32,
        prerelease: bool,
    ) -> Self {
        // A pre-release sorts below its corresponding release version.
        const fn at_least(
            major: u32,
            minor: u32,
            patch: u32,
            prerelease: bool,
            min_major: u32,
            min_minor: u32,
            min_patch: u32,
        ) -> bool {
            if major != min_major {
                return major > min_major;
            }
            if minor != min_minor {
                return minor > min_minor;
            }
            if patch != min_patch {
                return patch > min_patch;
            }
            !prerelease
        }

        if at_least(major, minor, patch, prerelease, 1, 21, 100) {
            Self::V13
        } else if at_least(major, minor, patch, prerelease, 1, 20, 70) {
            Self::V12
        } else if at_least(major, minor, patch, prerelease, 1, 20, 50) {
            Self::V11
        } else if at_least(major, minor, patch, prerelease, 1, 20, 40) {
            Self::V10
        } else if at_least(major, minor, patch, prerelease, 1, 20, 10) {
            Self::V9
        } else if at_least(major, minor, patch, prerelease, 1, 20, 0) {
            Self::V8
        } else if at_least(major, minor, patch, prerelease, 1, 19, 60) {
            Self::V7
        } else if at_least(major, minor, patch, prerelease, 1, 18, 20) {
            Self::V6
        } else if at_least(major, minor, patch, prerelease, 1, 18, 10) {
            Self::V5
        } else if at_least(major, minor, patch, prerelease, 1, 17, 40) {
            Self::V4
        } else if at_least(major, minor, patch, prerelease, 1, 17, 30) {
            Self::V2
        } else if at_least(major, minor, patch, prerelease, 1, 17, 0) {
            Self::V1
        } else {
            Self::V0
        }
    }

    /// Parse a Bedrock engine or format version string (`"1.18.10"`,
    /// `"1.21.100-beta"`, `"1.21.100+build"`, `"*"`) into a [`MolangVersion`].
    ///
    /// Pre-release suffixes sort below their release version, build metadata
    /// after `+` is ignored, and `"*"` maps to [`Self::LATEST`].
    pub fn from_engine_version_str(version: &str) -> Option<Self> {
        let version = version.trim();
        if version.is_empty() {
            return None;
        }
        if version == "*" {
            return Some(Self::LATEST);
        }
        let without_build = match version.split_once('+') {
            Some((prefix, build)) if !build.is_empty() => prefix,
            Some(_) => return None,
            None => version,
        };
        let (core, prerelease) = match without_build.split_once('-') {
            Some((prefix, pre)) if !pre.is_empty() => (prefix, true),
            Some(_) => return None,
            None => (without_build, false),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u32>().ok()?;
        let minor = parts.next()?.parse::<u32>().ok()?;
        let patch = match parts.next() {
            Some(part) => part.parse::<u32>().ok()?,
            None => 0,
        };
        // Accept an optional fourth revision component, rejecting anything else.
        if let Some(revision) = parts.next() {
            revision.parse::<u32>().ok()?;
            if parts.next().is_some() {
                return None;
            }
        }
        Some(Self::from_engine_version_parts(
            major, minor, patch, prerelease,
        ))
    }

    /// Representative minimum engine version `[major, minor, patch]` for this
    /// Molang version, or `None` for [`Self::Invalid`].
    #[inline]
    pub const fn engine_version(self) -> Option<[u32; 3]> {
        match self {
            Self::Invalid => None,
            Self::V0 => Some([1, 16, 0]),
            Self::V1 => Some([1, 17, 0]),
            Self::V2 | Self::V3 => Some([1, 17, 30]),
            Self::V4 => Some([1, 17, 40]),
            Self::V5 => Some([1, 18, 10]),
            Self::V6 => Some([1, 18, 20]),
            Self::V7 => Some([1, 19, 60]),
            Self::V8 => Some([1, 20, 0]),
            Self::V9 => Some([1, 20, 10]),
            Self::V10 => Some([1, 20, 40]),
            Self::V11 => Some([1, 20, 50]),
            Self::V12 => Some([1, 20, 70]),
            Self::V13 => Some([1, 21, 100]),
        }
    }

    /// Human-readable representative engine version string, or `None` for
    /// [`Self::Invalid`].
    #[inline]
    pub const fn engine_version_str(self) -> Option<&'static str> {
        match self {
            Self::Invalid => None,
            Self::V0 => Some("1.16.0"),
            Self::V1 => Some("1.17.0"),
            Self::V2 | Self::V3 => Some("1.17.30"),
            Self::V4 => Some("1.17.40"),
            Self::V5 => Some("1.18.10"),
            Self::V6 => Some("1.18.20"),
            Self::V7 => Some("1.19.60"),
            Self::V8 => Some("1.20.0"),
            Self::V9 => Some("1.20.10"),
            Self::V10 => Some("1.20.40"),
            Self::V11 => Some("1.20.50"),
            Self::V12 => Some("1.20.70"),
            Self::V13 => Some("1.21.100"),
        }
    }

    /// Exclusive upper engine version `[major, minor, patch]` covered by this
    /// Molang version bucket, or `None` for [`Self::LATEST`] and
    /// [`Self::Invalid`].
    #[inline]
    pub const fn next_engine_version(self) -> Option<[u32; 3]> {
        match self {
            Self::Invalid | Self::V13 => None,
            Self::V0 => Some([1, 17, 0]),
            Self::V1 => Some([1, 17, 30]),
            Self::V2 | Self::V3 => Some([1, 17, 40]),
            Self::V4 => Some([1, 18, 10]),
            Self::V5 => Some([1, 18, 20]),
            Self::V6 => Some([1, 19, 60]),
            Self::V7 => Some([1, 20, 0]),
            Self::V8 => Some([1, 20, 10]),
            Self::V9 => Some([1, 20, 40]),
            Self::V10 => Some([1, 20, 50]),
            Self::V11 => Some([1, 20, 70]),
            Self::V12 => Some([1, 21, 100]),
        }
    }

    /// Report expression type errors such as strings in arithmetic (`'text' + 1`).
    #[inline]
    pub const fn reports_expression_errors(self) -> bool {
        (self as i16) >= (Self::V3 as i16)
    }

    /// Report empty expressions (`""`) and unexpected operators.
    #[inline]
    pub const fn reports_unexpected_operators(self) -> bool {
        (self as i16) >= (Self::V4 as i16)
    }

    /// Group chained ternaries right-associatively (`a ? b : (c ? d : e)`).
    /// Below V5, ternaries group left-associatively (`(a ? b : c) ? d : e`).
    #[inline]
    pub const fn right_assoc_ternary(self) -> bool {
        (self as i16) >= (Self::V5 as i16)
    }

    /// Use C-like logical and comparison precedence (`&&` tighter than `||`,
    /// relational `< <= > >=` tighter than equality `== !=`).
    ///
    /// Below V6, `||` binds tighter than `&&` and comparisons have six distinct
    /// levels (`<`, `==`, `>=`, `>`, `<=`, `!=`).
    #[inline]
    pub const fn c_like_logic_precedence(self) -> bool {
        (self as i16) >= (Self::V6 as i16)
    }

    /// Divide by the signed divisor `d`. Below V7, `/` divides by `|d|`
    /// (`5 / -1 == 5`).
    #[inline]
    pub const fn signed_division_fix(self) -> bool {
        (self as i16) >= (Self::V7 as i16)
    }
}

#[cfg(test)]
mod tests {
    use super::MolangVersion;

    #[test]
    fn raw_version_clamps_bounds_and_round_trips() {
        assert_eq!(MolangVersion::from_raw(i16::MIN), MolangVersion::Invalid);
        assert_eq!(MolangVersion::from_raw(-2), MolangVersion::Invalid);
        assert_eq!(MolangVersion::from_raw(-1), MolangVersion::Invalid);
        assert_eq!(MolangVersion::from_raw(0), MolangVersion::V0);
        assert_eq!(MolangVersion::from_raw(3), MolangVersion::V3);
        assert_eq!(MolangVersion::from_raw(13), MolangVersion::V13);
        assert_eq!(MolangVersion::from_raw(14), MolangVersion::LATEST);
        assert_eq!(MolangVersion::from_raw(i16::MAX), MolangVersion::LATEST);
        for raw in -1..=13 {
            assert_eq!(MolangVersion::from_raw(raw).as_raw(), raw);
        }
    }

    #[test]
    fn engine_version_strings_map_all_thresholds_and_semver_suffixes() {
        let cases = [
            ("1.8.0", Some(MolangVersion::V0)),
            ("1.10", Some(MolangVersion::V0)),
            ("1.16.220", Some(MolangVersion::V0)),
            ("1.17.0-beta", Some(MolangVersion::V0)),
            ("1.17.0", Some(MolangVersion::V1)),
            ("1.17.10", Some(MolangVersion::V1)),
            ("1.17.30", Some(MolangVersion::V2)),
            ("1.17.40-beta", Some(MolangVersion::V2)),
            ("1.17.40", Some(MolangVersion::V4)),
            ("1.18.0", Some(MolangVersion::V4)),
            ("1.18.10", Some(MolangVersion::V5)),
            ("1.18.20", Some(MolangVersion::V6)),
            ("1.19.50", Some(MolangVersion::V6)),
            ("1.19.60", Some(MolangVersion::V7)),
            ("1.20.0", Some(MolangVersion::V8)),
            ("1.20.10", Some(MolangVersion::V9)),
            ("1.20.30", Some(MolangVersion::V9)),
            ("1.20.40", Some(MolangVersion::V10)),
            ("1.20.50", Some(MolangVersion::V11)),
            ("1.20.70", Some(MolangVersion::V12)),
            ("1.21.100-beta", Some(MolangVersion::V12)),
            ("1.21.100-beta.1+build.42", Some(MolangVersion::V12)),
            ("1.21.100", Some(MolangVersion::V13)),
            ("1.21.100+build", Some(MolangVersion::V13)),
            ("1.26.70", Some(MolangVersion::V13)),
            ("*", Some(MolangVersion::LATEST)),
            ("", None),
            ("1", None),
            ("1.21.100-", None),
            ("1.21.100+", None),
            ("invalid", None),
        ];
        for (input, expected) in cases {
            assert_eq!(
                MolangVersion::from_engine_version_str(input),
                expected,
                "{input}"
            );
        }
    }

    #[test]
    fn feature_gates_match_exact_version_boundaries() {
        assert!(!MolangVersion::Invalid.reports_expression_errors());
        assert!(!MolangVersion::V2.reports_expression_errors());
        assert!(MolangVersion::V3.reports_expression_errors());

        assert!(!MolangVersion::V3.reports_unexpected_operators());
        assert!(MolangVersion::V4.reports_unexpected_operators());

        assert!(!MolangVersion::V4.right_assoc_ternary());
        assert!(MolangVersion::V5.right_assoc_ternary());

        assert!(!MolangVersion::V5.c_like_logic_precedence());
        assert!(MolangVersion::V6.c_like_logic_precedence());

        assert!(!MolangVersion::V6.signed_division_fix());
        assert!(MolangVersion::V7.signed_division_fix());
    }
}
