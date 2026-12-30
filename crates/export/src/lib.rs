//! Shared export allocation, identity rewriting and archive helpers.
//!
//! Product ops are [`Channel::assign`] + [`finalize_files`]. Zip and
//! identity helpers stay here so BDS and other deploy paths never link the
//! build engine.

mod brand;
mod channel;
mod export_allocation;
pub mod export_identity;
mod icon;
mod manifest;
mod release_version;
mod zip;

/// Zip entry options, so callers choose how an archive is written without depending on `zip`.
pub use ::zip::write::SimpleFileOptions as ZipOptions;
pub use brand::{
    brand_files, brand_world, is_lang, names_pack, translated, LabeledNames, PackLabel,
};
pub use channel::{
    apply_identity, finalize_files, note_releases, Archive, Assigned, Channel, History,
};
#[cfg(not(target_arch = "wasm32"))]
pub use channel::{channels, still_latest};
pub use export_allocation::{
    authored_version, prepare_world_copy, validate_label, world_export_pack_ids, ArchiveFiles,
    PackRelease, WorldReceipt, MAX_EXPORT_RECEIPT_BYTES,
};
#[cfg(not(target_arch = "wasm32"))]
pub use export_allocation::{is_history_write, native_state_path};
pub use manifest::{parse_manifest, parse_manifest_value};
pub use release_version::{parse_version, SourceManifest};
pub use zip::{
    extract_zip_entries, extract_zip_entries_limited, is_windows_device_name, open_archive,
    safe_archive_path, same_file_key, validate_entry_paths, write_zip, write_zip_entries,
    ArchiveInput, ArchiveReader, UnpackLimits,
};
