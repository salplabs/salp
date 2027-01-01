//! Runtime globals and validation over declarations supplied by the host.
use salp_revision::Revision;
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

pub(crate) fn manifest_version_matches(actual: &str, selected: &str) -> bool {
    actual == selected || (selected.contains('-') && actual.starts_with(&format!("{selected}.")))
}

pub(super) fn inject(files: &mut BTreeMap<String, Revision>) -> Vec<crate::TypeCheckDiagnostic> {
    let mut diagnostics = Vec::new();
    for (path, source) in files.iter().filter(|(path, _)| {
        path.ends_with("/manifest.json") && !path.split('/').any(|part| part == "node_modules")
    }) {
        let Ok(document) = salp_json::JsonDocument::parse_strict(source.clone(), None) else {
            continue;
        };
        let Some(manifest) = document.root() else {
            continue;
        };
        for dependency in manifest
            .get("dependencies")
            .and_then(salp_json::JsonNode::as_array)
            .into_iter()
            .flatten()
        {
            let (Some(name), Some(selected)) = (
                dependency
                    .get("module_name")
                    .and_then(salp_json::JsonNode::as_str),
                dependency
                    .get("version")
                    .and_then(salp_json::JsonNode::as_str),
            ) else {
                continue;
            };
            let Some(root) = package_root(files, path, name) else {
                continue;
            };
            let actual = files
                .get(&format!("{root}/package.json"))
                .and_then(|text| salp_json::JsonDocument::parse_strict(text.clone(), None).ok())
                .and_then(|document| {
                    document
                        .root()?
                        .get("version")
                        .and_then(salp_json::JsonNode::as_str)
                        .map(str::to_owned)
                });
            if let Some(actual) =
                actual.filter(|actual| !manifest_version_matches(actual, selected))
            {
                diagnostics.push(crate::TypeCheckDiagnostic { path: Some(path.trim_start_matches('/').to_owned()), diagnostic: lsp_types::Diagnostic {
                    severity: Some(lsp_types::DiagnosticSeverity::ERROR), source: Some("tsrs".into()),
                    code: Some(lsp_types::NumberOrString::String("salp.typescript.api-version".into())),
                    message: format!("The manifest selects {name}@{selected}; installed declarations select {actual}. Install matching {name}@{selected} declarations in this project to check that API version."),
                    ..Default::default()
                }});
            }
        }
    }
    files.entry("/.salp-script-runtime.d.ts".into()).or_insert_with(|| "declare const console: { log(...data: unknown[]): void; warn(...data: unknown[]): void; error(...data: unknown[]): void; info(...data: unknown[]): void; debug(...data: unknown[]): void };".into());
    diagnostics
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_embedded_declarations_and_nearest_installed_version_wins() {
        let mut files = BTreeMap::from([
            (
                "/BP/manifest.json".into(),
                r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#
                    .into(),
            ),
            (
                "/node_modules/@minecraft/server/package.json".into(),
                r#"{"version":"2.10.0"}"#.into(),
            ),
            (
                "/BP/node_modules/@minecraft/server/package.json".into(),
                r#"{"version":"1.18.0"}"#.into(),
            ),
        ]);
        assert!(inject(&mut files).is_empty());
        assert!(!files.contains_key("/node_modules/@minecraft/server/index.d.ts"));
        files.remove("/BP/node_modules/@minecraft/server/package.json");
        let mismatch = inject(&mut files);
        assert_eq!(mismatch.len(), 1);
        assert!(mismatch[0]
            .diagnostic
            .message
            .contains("installed declarations select 2.10.0"));
        files.remove("/node_modules/@minecraft/server/package.json");
        assert!(inject(&mut files).is_empty());
    }

    #[test]
    fn prerelease_manifest_prefixes_do_not_accept_other_stable_versions() {
        assert!(manifest_version_matches(
            "2.0.0-beta.1.21.0-stable",
            "2.0.0-beta"
        ));
        assert!(!manifest_version_matches("1.18.0.1", "1.18.0"));
    }
}
