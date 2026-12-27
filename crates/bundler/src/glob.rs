//! Build-time eager glob expansion. Filesystem discovery stays in prepare.
//!
//! Call sites are extracted during the single Oxc scan inside `ModuleOptions::compile`,
//! so modules without `import.meta.glob*` never parse again.
use super::{chunks, maps, BundleContext, BundleError};
use camino::{Utf8Path, Utf8PathBuf};
use oxc::ast::ast::*;
use salp_fs::ProjectFs;
use std::collections::BTreeSet;

/// A validated `import.meta.glob` / `import.meta.globEager` call site.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct GlobCall {
    pub start: u32,
    pub end: u32,
    pub patterns: Vec<String>,
    pub import: Option<String>,
}

/// Parse an `import.meta.glob` / `import.meta.globEager` call expression if
/// `node` is one. Returns `None` for any other call expression.
pub(super) fn parse_call(node: &CallExpression<'_>) -> Option<Result<GlobCall, String>> {
    let Expression::StaticMemberExpression(member) = &node.callee else {
        return None;
    };
    if !matches!(member.object, Expression::ImportMeta(_))
        || !matches!(member.property.name.as_str(), "globEager" | "glob")
    {
        return None;
    }
    Some((|| {
        let mut patterns = vec![];
        match node.arguments.first() {
            Some(Argument::StringLiteral(value)) => patterns.push(
                value
                    .value
                    .as_str()
                    .ok_or("glob strings must not contain lone surrogates")?
                    .to_owned(),
            ),
            Some(Argument::ArrayExpression(array)) => {
                for element in &array.elements {
                    if let ArrayExpressionElement::StringLiteral(value) = element {
                        patterns.push(
                            value
                                .value
                                .as_str()
                                .ok_or("glob strings must not contain lone surrogates")?
                                .to_owned(),
                        );
                    } else {
                        return Err("glob patterns must be string literals".to_owned());
                    }
                }
            }
            _ => return Err("glob patterns must be string literals".to_owned()),
        }
        let mut eager = member.property.name == "globEager";
        let mut import = None;
        if let Some(options) = node.arguments.get(1) {
            let Argument::ObjectExpression(options) = options else {
                return Err("glob options must be a literal object".to_owned());
            };
            for property in &options.properties {
                let property = match property {
                    ObjectPropertyKind::ObjectProperty(property) => property,
                    ObjectPropertyKind::MethodProperty(_) => {
                        return Err("glob options must be literal properties".to_owned());
                    }
                    ObjectPropertyKind::SpreadProperty(_) => {
                        return Err("glob option spreads are unsupported".to_owned());
                    }
                };
                if property.key.is_computed() || property.shorthand {
                    return Err("glob options must be literal properties".to_owned());
                }
                let key = property.key.static_name();
                match (key.as_ref().and_then(|key| key.as_str()), &property.value) {
                    (Some("eager"), Expression::BooleanLiteral(value)) => eager = value.value,
                    (Some("import"), Expression::StringLiteral(value)) => {
                        import = Some(
                            value
                                .value
                                .as_str()
                                .ok_or("glob strings must not contain lone surrogates")?
                                .to_owned(),
                        )
                    }
                    _ => {
                        return Err(
                            "supported glob options are eager: true and import: a string literal"
                                .to_owned(),
                        )
                    }
                }
            }
        }
        if node.arguments.len() > 2 || !eager {
            return Err(
                "only eager glob imports are supported; use globEager or glob with { eager: true }"
                    .to_owned(),
            );
        }
        if import.as_deref() == Some("*") {
            import = None;
        }
        Ok(GlobCall {
            start: node.span.start,
            end: node.span.end,
            patterns,
            import,
        })
    })())
}

pub(super) struct ExpandedGlobs {
    pub code: String,
    pub edit_map: Option<oxc_sourcemap::SourceMap<'static>>,
    pub observed_roots: Vec<Utf8PathBuf>,
}

/// Expand pre-scanned `import.meta.glob*` calls against `fs` and `ctx` sources.
pub(super) async fn expand_calls(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    code: &str,
    calls: &[GlobCall],
    ctx: &BundleContext<'_>,
) -> Result<ExpandedGlobs, BundleError> {
    let mut prefix = "__salp_glob_".to_owned();
    while code.contains(&prefix) {
        prefix.push('_');
    }
    let mut imports = String::new();
    let mut edits = vec![];
    let mut observed_roots = Vec::new();
    let mut index = 0;
    for call in calls {
        let mut includes = vec![];
        let mut excludes = vec![];
        let mut candidates = BTreeSet::new();
        for pattern in &call.patterns {
            let (negative, pattern) = pattern
                .strip_prefix('!')
                .map_or((false, pattern.as_str()), |p| (true, p));
            let matcher = globset::GlobBuilder::new(pattern)
                .literal_separator(true)
                .build()
                .map_err(|error| {
                    BundleError::other(format!("{path}: invalid glob `{pattern}`: {error}"))
                })?
                .compile_matcher();
            if negative {
                excludes.push(matcher);
                continue;
            }
            if !pattern.starts_with("./")
                && !pattern.starts_with("../")
                && !pattern.starts_with('/')
            {
                return Err(BundleError::other(format!(
                    "{path}: glob must start with ./, ../ or /: `{pattern}`"
                )));
            }
            let fixed = pattern.split(['*', '?', '[', '{']).next().unwrap();
            let directory = fixed
                .rsplit_once('/')
                .map_or(".", |(directory, _)| directory);
            let root = if pattern.starts_with('/') {
                chunks::dynamic_root(Utf8Path::new("entry.js"), directory.trim_start_matches('/'))?
            } else {
                chunks::dynamic_root(path, directory)?
            };
            observed_roots.push(root.clone());
            candidates.extend(chunks::candidates(fs, &root).await?);
            if let Some(compiler) = ctx.compiler {
                candidates.extend(compiler.source_paths_under(&root));
            } else if let Some(sources) = ctx.sources {
                candidates.extend(sources.paths().into_iter().filter(|p| p.starts_with(&root)));
            }
            includes.push(matcher);
        }
        let mut entries = std::collections::BTreeMap::new();
        for candidate in candidates {
            if !chunks::is_script(&candidate) {
                continue;
            }
            let relative = chunks::relative(path, &candidate);
            let absolute = format!("/{candidate}");
            // Keys preserve authored paths, rather than dynamic-import extension aliases.
            let key = [&relative, &absolute]
                .into_iter()
                .find(|key| includes.iter().any(|m| m.is_match(key)));
            if let Some(key) = key {
                if excludes
                    .iter()
                    .any(|m| m.is_match(&relative) || m.is_match(&absolute))
                {
                    continue;
                }
                entries.insert(key.clone(), relative);
            }
        }
        let mut values = vec![];
        for (key, specifier) in entries {
            let binding = format!("{prefix}{index}");
            index += 1;
            let specifier = serde_json::to_string(&specifier).unwrap();
            if let Some(name) = &call.import {
                imports.push_str(&format!(
                    "import {{ {} as {binding} }} from {specifier};\n",
                    serde_json::to_string(name).unwrap()
                ));
            } else {
                imports.push_str(&format!("import * as {binding} from {specifier};\n"));
            }
            values.push(format!(
                "[{}]: {binding}",
                serde_json::to_string(&key).unwrap()
            ));
        }
        edits.push(maps::Edit::new(
            call.start,
            call.end,
            format!("({{{}}})", values.join(",")),
        ));
    }
    let (expanded, map) = maps::edit(code, path.as_str(), edits, ctx.mapped);
    let (expanded, header_map) = maps::edit(
        &expanded,
        path.as_str(),
        vec![maps::Edit::new(0, 0, imports)],
        ctx.mapped,
    );
    Ok(ExpandedGlobs {
        code: expanded,
        edit_map: header_map
            .zip(map)
            .map(|(header, map)| maps::compose(&header, &map)),
        observed_roots,
    })
}
