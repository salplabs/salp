use super::*;

pub(crate) fn normalize_git_path(path: &str) -> Result<String, AppError> {
    let path = salp_fs::normalize_slashes(path);
    let bytes = path.as_bytes();
    let windows_absolute =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/';
    if path.is_empty()
        || path.contains('\0')
        || path.starts_with('/')
        || windows_absolute
        || path.split('/').any(|part| part == "..")
    {
        return Err(format!("Invalid project-relative Git path: {path}").into());
    }
    Ok(path)
}

pub(crate) fn validate_paths(paths: &[String]) -> Result<Vec<String>, AppError> {
    if paths.is_empty() {
        return Err("Select at least one file.".into());
    }
    paths.iter().map(|path| normalize_git_path(path)).collect()
}
