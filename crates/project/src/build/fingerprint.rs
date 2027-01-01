//! Inventory hashing helpers for the build pipeline.

use salp_cache::ProjectFileState;
use salp_fs::{FsMetadata, SharedSource};

pub(crate) fn metadata_unchanged(state: &ProjectFileState, found: &FsMetadata) -> bool {
    state.length == found.len
        && state.changed_ns.is_some()
        && state.changed_ns == found.change_time()
}

/// Capture a changed source without requiring a contiguous representation.
/// `file` is what it was read from, if not an editor.
pub(crate) fn source_state_from_source(
    source: &SharedSource,
    file: Option<&FsMetadata>,
) -> ProjectFileState {
    match source {
        SharedSource::Text(text) => state(text.len() as u64, salp_cache::hash_revision(text), file),
        SharedSource::Binary(bytes) => source_state_from_bytes(bytes, file),
    }
}

pub(crate) fn source_state_from_bytes(bytes: &[u8], file: Option<&FsMetadata>) -> ProjectFileState {
    state(bytes.len() as u64, salp_cache::hash(bytes), file)
}

fn state(length: u64, fingerprint: String, file: Option<&FsMetadata>) -> ProjectFileState {
    let mut state = ProjectFileState {
        length,
        fingerprint,
        ..Default::default()
    };
    state.set_times(file);
    state
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_unchanged_requires_a_matching_time() {
        let found = |modified_ns, changed_ns| FsMetadata {
            len: 4,
            modified_ns,
            changed_ns,
            ..Default::default()
        };
        let state = |file| source_state_from_bytes(b"test", Some(&file));
        let old = state(found(Some(99), None));
        assert!(metadata_unchanged(&old, &found(Some(99), None)));
        assert!(!metadata_unchanged(&old, &found(Some(100), None)));
        assert!(!metadata_unchanged(&old, &found(None, None)));
        assert!(!metadata_unchanged(
            &state(found(None, None)),
            &found(None, None)
        ));
        // Another file with the same modification time.
        let old = state(found(Some(99), Some(100)));
        assert!(metadata_unchanged(&old, &found(Some(99), Some(100))));
        assert!(!metadata_unchanged(&old, &found(Some(99), Some(101))));
    }
}
