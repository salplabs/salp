//! Shared pack-relative path helpers.

/// [`salp_fs::is_within`], except that a pack at the project root holds no
/// path that climbs out of it with `..`.
pub fn is_under_pack(file_path: &str, pack_root: &str) -> bool {
    if pack_root.is_empty() || pack_root == "." {
        return !file_path.split('/').any(|part| part == "..");
    }
    salp_fs::is_within(file_path, pack_root)
}
