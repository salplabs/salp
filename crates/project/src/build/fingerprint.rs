//! Inventory hashing helpers for the build pipeline.

use salp_cache::ProjectFileState;
use salp_fs::{FsMetadata, SharedSource};

pub(crate) fn metadata_unchanged(state: &ProjectFileState, found: &FsMetadata) -> bool {
    state.length == found.len && state.version.is_some() && state.version == found.version()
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
    use salp_fs::FileVersion;

    #[test]
    fn metadata_unchanged_requires_a_matching_time() {
        let found = |modified_ns, version| FsMetadata {
            len: 4,
            modified_ns,
            version,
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
        // Other files with the same modification time.
        let version = |time, number| found(Some(99), Some(FileVersion::new(time, number)));
        let old = state(version(100, 1));
        assert!(metadata_unchanged(&old, &version(100, 1)));
        assert!(!metadata_unchanged(&old, &version(101, 1)));
        assert!(!metadata_unchanged(&old, &version(100, 2)));
    }
}
