//! Inventory hashing helpers for the build pipeline.

use salp_cache::ProjectFileState;

pub(crate) fn metadata_unchanged(
    state: &ProjectFileState,
    len: u64,
    modified_ns: Option<u128>,
) -> bool {
    state.length == len && state.modified_ns.is_some() && state.modified_ns == modified_ns
}

pub(crate) fn inventory_fingerprint(
    bytes: &[u8],
    modified_ns: Option<u128>,
    previous: Option<&ProjectFileState>,
) -> String {
    if let Some(old) = previous {
        if old.length == bytes.len() as u64
            && old.modified_ns.is_some()
            && old.modified_ns == modified_ns
        {
            return old.fingerprint.clone();
        }
    }
    salp_cache::hash(bytes)
}

/// Capture a changed source without requiring a contiguous representation.
pub(crate) fn source_state_from_source(
    source: &salp_fs::SharedSource,
    modified_ns: Option<u128>,
) -> ProjectFileState {
    match source {
        salp_fs::SharedSource::Text(text) => ProjectFileState {
            length: text.len() as u64,
            fingerprint: salp_cache::hash_revision(text),
            modified_ns,
        },
        salp_fs::SharedSource::Binary(bytes) => source_state_from_bytes(bytes, modified_ns, None),
    }
}

pub(crate) fn source_state_from_bytes(
    bytes: &[u8],
    modified_ns: Option<u128>,
    previous: Option<&ProjectFileState>,
) -> ProjectFileState {
    ProjectFileState {
        length: bytes.len() as u64,
        fingerprint: inventory_fingerprint(bytes, modified_ns, previous),
        modified_ns,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_fingerprint_reuses_hash_when_metadata_matches() {
        let previous = ProjectFileState {
            length: 4,
            fingerprint: "abc".into(),
            modified_ns: Some(42),
        };
        assert_eq!(
            inventory_fingerprint(b"test", Some(42), Some(&previous)),
            "abc"
        );
        assert_ne!(
            inventory_fingerprint(b"test!", Some(42), Some(&previous)),
            "abc"
        );
    }

    #[test]
    fn metadata_unchanged_requires_matching_mtime() {
        let state = ProjectFileState {
            length: 4,
            fingerprint: "abc".into(),
            modified_ns: Some(99),
        };
        assert!(metadata_unchanged(&state, 4, Some(99)));
        assert!(!metadata_unchanged(&state, 4, Some(100)));
        assert!(!metadata_unchanged(&state, 4, None));
    }
}
