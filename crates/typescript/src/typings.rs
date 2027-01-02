//! Finds installed packages like Node's module resolution does.
use std::collections::BTreeMap;

pub(crate) fn package_root<T>(
    files: &BTreeMap<String, T>,
    from: &str,
    name: &str,
) -> Option<String> {
    let directory = camino::Utf8Path::new(from)
        .parent()
        .map_or("", |p| p.as_str());
    package_root_from(directory, name, |key| files.contains_key(key))
}

pub(crate) fn package_root_from(
    mut directory: &str,
    name: &str,
    exists: impl Fn(&str) -> bool,
) -> Option<String> {
    let absolute = directory.starts_with('/');
    loop {
        let candidate = if directory.is_empty() || directory == "/" {
            format!("{}node_modules/{name}", if absolute { "/" } else { "" })
        } else {
            format!("{directory}/node_modules/{name}")
        };
        if exists(&format!("{candidate}/package.json"))
            || exists(&format!("{candidate}/index.d.ts"))
        {
            return Some(candidate);
        }
        if directory.is_empty() || directory == "/" {
            return None;
        }
        directory = directory.rsplit_once('/').map_or("", |(parent, _)| parent);
    }
}
