//! Stable keys and namespaces for persisted query results.
//! Domain crates own their payloads; this module has no query-engine dependency.

use crate::digest_hex;
use sha2::{Digest, Sha256};

/// Namespace root relative to the project (below `salp_cache::PROJECT_CACHE_ROOT`).
pub const DB_CACHE_ROOT: &str = "salp/.local/cache/db";

/// Bump when the on-disk envelope or key layout changes.
pub const DB_CACHE_FORMAT_VERSION: u8 = 1;

/// Lint findings memo blob name under [`DB_CACHE_ROOT`].
pub const LINT_MEMO_NAME: &str = "lint.json";

/// Stable key for one persisted query result.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PersistKey {
    pub query: &'static str,
    pub input_hash: String,
}

impl PersistKey {
    pub fn new(query: &'static str, input_parts: &[&[u8]]) -> Self {
        Self {
            query,
            input_hash: hash_inputs(input_parts),
        }
    }

    /// Key for the lint memo: per-file language and plugin findings are valid
    /// while the engine, `salp.check.rules` and the plugin rule set are unchanged.
    /// Entries inside the memo are further keyed by content hash and, for
    /// language findings, the project sweep fingerprint.
    pub fn for_lint(engine_version: &str, rules_key: &str, plugin_key: &str) -> Self {
        Self::new(
            "lint",
            &[
                engine_version.as_bytes(),
                rules_key.as_bytes(),
                plugin_key.as_bytes(),
            ],
        )
    }
}

/// Hash arbitrary input slices into a hex digest for cache keys.
pub(crate) fn hash_inputs(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part);
    }
    digest_hex(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_boundaries_are_part_of_the_key() {
        assert_ne!(hash_inputs(&[b"ab", b"c"]), hash_inputs(&[b"a", b"bc"]));
        assert_eq!(hash_inputs(&[b"ab", b"c"]), hash_inputs(&[b"ab", b"c"]));
    }
}
