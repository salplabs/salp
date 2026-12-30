//! Pure builtin transformations shared by the registry and direct graph evaluation.
use crate::{ArrayMerge, ContentKind, ModuleContent, TransformCx};
use salp_json::EditedValue;
use salp_project_config::builtins::BuiltinTransformer;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct TransformError(pub String);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BuiltinTransform {
    Import,
    Extend,
    Omit,
}
impl BuiltinTransform {
    pub fn from_name(name: &str) -> Option<Self> {
        let builtin = BuiltinTransformer::from_name(name)?;
        if !builtin.query_owned() {
            return None;
        }
        match builtin {
            BuiltinTransformer::Import => Some(Self::Import),
            BuiltinTransformer::Extend => Some(Self::Extend),
            BuiltinTransformer::Omit => Some(Self::Omit),
            BuiltinTransformer::Debug => None,
        }
    }
    pub fn apply(
        self,
        content: ModuleContent,
        cx: &mut TransformCx<'_>,
    ) -> Result<ModuleContent, TransformError> {
        match self {
            Self::Import => import(content, cx),
            Self::Extend => extend(content, cx),
            Self::Omit => omit(content, cx),
        }
    }

    /// Run this builtin transform directly against borrowed dependency
    /// contents without building a `HashMap` or cloning dependency values.
    pub fn apply_direct<'a, D, F>(
        self,
        content: ModuleContent,
        options: &BTreeMap<String, Value>,
        deps: D,
        omit_file: &mut bool,
        on_omit_dep: F,
    ) -> Result<ModuleContent, TransformError>
    where
        D: IntoIterator<Item = (&'a str, &'a ModuleContent)>,
        F: FnMut(&'a str),
    {
        match self {
            Self::Import => match content.kind() {
                ContentKind::Lang => import_lang_direct(content, options, deps, on_omit_dep),
                _ => json_merge_direct(content, options, deps, false, on_omit_dep),
            },
            Self::Extend => json_merge_direct(content, options, deps, true, on_omit_dep),
            Self::Omit => {
                *omit_file = true;
                Ok(content)
            }
        }
    }
}

/// `@import`: merge dependencies under the file (JSON) or append them (lang).
pub fn import(
    content: ModuleContent,
    ctx: &mut TransformCx<'_>,
) -> Result<ModuleContent, TransformError> {
    match content.kind() {
        ContentKind::Lang => import_lang(content, ctx),
        _ => json_merge(content, ctx, false),
    }
}

/// `@extend`: merge the file over its dependencies.
pub fn extend(
    content: ModuleContent,
    ctx: &mut TransformCx<'_>,
) -> Result<ModuleContent, TransformError> {
    json_merge(content, ctx, true)
}

/// `@omit`: keep the module as a dependency but do not write it.
pub fn omit(
    content: ModuleContent,
    ctx: &mut TransformCx<'_>,
) -> Result<ModuleContent, TransformError> {
    ctx.omit_file();
    Ok(content)
}

fn array_merge_from_options(options: &BTreeMap<String, Value>) -> ArrayMerge {
    let opt = options
        .get("array")
        .or_else(|| options.get("replace_arrays"));
    match opt {
        Some(Value::Bool(true)) => ArrayMerge::Replace,
        Some(Value::String(s)) if s == "replace" || s == "true" => ArrayMerge::Replace,
        _ => ArrayMerge::Concat,
    }
}

fn should_omit(options: &BTreeMap<String, Value>) -> bool {
    match options.get("omit") {
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) if s == "true" => true,
        _ => false,
    }
}

fn json_merge(
    content: ModuleContent,
    ctx: &mut TransformCx<'_>,
    base_first: bool,
) -> Result<ModuleContent, TransformError> {
    let mut omitted = Vec::new();
    let result = {
        let deps = ctx
            .args
            .iter()
            .filter_map(|arg| ctx.get_dependency(arg).map(|dep| (arg.as_str(), dep)));
        json_merge_direct(content, ctx.options, deps, base_first, |arg| {
            omitted.push(arg.to_owned());
        })?
    };
    for dep in omitted {
        ctx.omit_dependency(&dep);
    }
    Ok(result)
}

fn json_merge_direct<'a, M, D, F>(
    content: ModuleContent,
    options: &BTreeMap<String, Value>,
    deps: D,
    base_first: bool,
    mut on_omit_dep: F,
) -> Result<ModuleContent, TransformError>
where
    M: std::borrow::Borrow<ModuleContent>,
    D: IntoIterator<Item = (&'a str, M)>,
    F: FnMut(&'a str),
{
    if content.kind() != crate::ContentKind::Json {
        return Err(TransformError("expected JSON content".into()));
    }
    let replace_arrays = array_merge_from_options(options) == ArrayMerge::Replace;
    let omit_deps = should_omit(options);

    // Deno: result = baseFirst ? {} : merge({}, fileContent). The file is
    // the target only when it comes first; otherwise it is read in place
    // like the dependencies. Either way only containers both sides hold are
    // opened, and inserted document subtrees are shared, not copied.
    let (mut result, file) = if base_first {
        (EditedValue::empty_object(), Some(content))
    } else {
        let edited = content
            .into_edited()
            .unwrap_or(EditedValue::Value(Value::Null));
        (edited, None)
    };

    for (arg, dep) in deps {
        let Some(source) = dep.borrow().open_json() else {
            continue;
        };
        result.merge(source.edit_source(), replace_arrays);
        if omit_deps {
            on_omit_dep(arg);
        }
    }

    if let Some(source) = file.as_ref().and_then(ModuleContent::open_json) {
        result.merge(source.edit_source(), replace_arrays);
    }

    Ok(ModuleContent::edited(result))
}

fn import_lang(
    content: ModuleContent,
    ctx: &mut TransformCx<'_>,
) -> Result<ModuleContent, TransformError> {
    let mut omitted = Vec::new();
    let result = {
        let deps = ctx
            .args
            .iter()
            .filter_map(|arg| ctx.get_dependency(arg).map(|dep| (arg.as_str(), dep)));
        import_lang_direct(content, ctx.options, deps, |arg| {
            omitted.push(arg.to_owned());
        })?
    };
    for dep in omitted {
        ctx.omit_dependency(&dep);
    }
    Ok(result)
}

fn import_lang_direct<'a, M, D, F>(
    content: ModuleContent,
    options: &BTreeMap<String, Value>,
    deps: D,
    mut on_omit_dep: F,
) -> Result<ModuleContent, TransformError>
where
    M: std::borrow::Borrow<ModuleContent>,
    D: IntoIterator<Item = (&'a str, M)>,
    F: FnMut(&'a str),
{
    let ModuleContent::Lang(mut file_str) = content else {
        return Err(TransformError("expected lang content".into()));
    };
    let omit_deps = should_omit(options);
    for (arg, dep) in deps {
        let file_text = Arc::make_mut(&mut file_str);
        if !file_text.ends_with('\n') {
            file_text.push_newline();
        }
        // A lang dependency is appended by reference; JSON serializes once.
        match dep.borrow() {
            ModuleContent::Lang(text) => file_text.extend(text),
            other => file_text.push_str(
                &other
                    .open_json()
                    .and_then(|json| serde_json::to_string(&json.view()).ok())
                    .unwrap_or_default(),
            ),
        }
        if omit_deps {
            on_omit_dep(arg);
        }
    }
    Ok(ModuleContent::Lang(file_str))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TransformSession;
    use std::collections::{BTreeSet, HashMap};

    /// `apply_direct` must match `apply` for every builtin, content kind and
    /// `omit` option, skipping arguments that name no module.
    #[test]
    fn direct_application_matches_context_application() {
        let base = ModuleContent::json(serde_json::json!({"base": 1, "list": [1]}));
        let args = vec!["base.json".to_owned(), "missing.json".to_owned()];
        let mode = salp_project_config::BuildMode::Debug;
        for operation in [
            BuiltinTransform::Import,
            BuiltinTransform::Extend,
            BuiltinTransform::Omit,
        ] {
            for content in [
                ModuleContent::json(serde_json::json!({"own": true, "list": [2]})),
                ModuleContent::lang("own=1"),
            ] {
                for omit in [false, true] {
                    let options = BTreeMap::from([("omit".to_owned(), Value::Bool(omit))]);
                    let mut session = TransformSession {
                        dependencies: HashMap::from([("base.json".to_owned(), base.clone())]),
                        ..Default::default()
                    };
                    let mut cx = TransformCx::new("file.json", &args, &options, &mut session);
                    let expected = operation.apply(content.clone(), &mut cx);

                    let mut omit_file = false;
                    let mut omitted = BTreeSet::new();
                    let actual = operation.apply_direct(
                        content.clone(),
                        &options,
                        [("base.json", &base)],
                        &mut omit_file,
                        |dep| {
                            omitted.insert(camino::Utf8PathBuf::from(dep));
                        },
                    );

                    let case = format!("{operation:?} {:?} omit={omit}", content.kind());
                    match (expected, actual) {
                        (Ok(expected), Ok(actual)) => assert_eq!(
                            crate::encode_content(&expected, mode),
                            crate::encode_content(&actual, mode),
                            "{case}"
                        ),
                        (Err(expected), Err(actual)) => {
                            assert_eq!(expected.0, actual.0, "{case}")
                        }
                        (expected, actual) => {
                            panic!("{case}: {:?} vs {:?}", expected.err(), actual.err())
                        }
                    }
                    assert_eq!(session.omit_file, omit_file, "{case}");
                    assert_eq!(session.omitted_deps, omitted, "{case}");
                }
            }
        }
    }
}
