//! Deep merge used by `@import` / `@extend` (parity with `packages/utils/merge.ts`).

use salp_json::JsonRead;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArrayMerge {
    Concat,
    Replace,
}

#[derive(Debug, Clone, Copy)]
pub struct MergeOptions {
    /// When true, merge `base` first then overlay `overlay` (extend).
    /// When false, overlay receives deps merged onto it (import).
    pub base_first: bool,
    pub arrays: ArrayMerge,
}

impl Default for MergeOptions {
    fn default() -> Self {
        Self {
            base_first: false,
            arrays: ArrayMerge::Replace,
        }
    }
}

/// Deep-merge two JSON values according to Salp rules.
pub fn deep_merge(base: Value, overlay: Value, options: MergeOptions) -> Value {
    if options.base_first {
        merge_into(base, overlay, options.arrays)
    } else {
        merge_into(overlay, base, options.arrays)
    }
}

/// Merge `source` into `target` in place, copying only the source subtrees
/// that are inserted or replace leaves. The source is read, never
/// materialized, so a dependency can be a parsed document.
pub fn deep_merge_into<'v>(target: &mut Value, source: impl JsonRead<'v>, arrays: ArrayMerge) {
    match target {
        Value::Object(target) if source.is_object() => {
            for (key, source) in source.entries() {
                match target.get_mut(key) {
                    Some(target) => deep_merge_into(target, source, arrays),
                    None => {
                        target.insert(key.to_owned(), source.to_value());
                    }
                }
            }
        }
        Value::Array(target) if source.is_array() => {
            if arrays == ArrayMerge::Replace {
                target.clear();
            }
            target.extend(source.elements().map(JsonRead::to_value));
        }
        target => *target = source.to_value(),
    }
}

fn merge_into(target: Value, source: Value, arrays: ArrayMerge) -> Value {
    match (target, source) {
        (Value::Object(mut t), Value::Object(s)) => {
            for (key, s_val) in s {
                match t.remove(&key) {
                    Some(t_val) => {
                        t.insert(key, merge_into(t_val, s_val, arrays));
                    }
                    None => {
                        t.insert(key, s_val);
                    }
                }
            }
            Value::Object(t)
        }
        (Value::Array(t), Value::Array(s)) => match arrays {
            ArrayMerge::Replace => Value::Array(s),
            ArrayMerge::Concat => {
                let mut out = t;
                out.extend(s);
                Value::Array(out)
            }
        },
        (_, source) => source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn import_merges_dep_onto_file() {
        let file = json!({"a": 1, "list": [1]});
        let dep = json!({"b": 2, "list": [2]});
        let out = deep_merge(
            dep,
            file,
            MergeOptions {
                base_first: false,
                arrays: ArrayMerge::Concat,
            },
        );
        assert_eq!(out, json!({"a": 1, "b": 2, "list": [1, 2]}));
    }

    #[test]
    fn extend_base_first() {
        let file = json!({"a": 1});
        let dep = json!({"a": 0, "b": 2});
        let out = deep_merge(
            dep,
            file,
            MergeOptions {
                base_first: true,
                arrays: ArrayMerge::Concat,
            },
        );
        assert_eq!(out, json!({"a": 1, "b": 2}));
    }

    #[test]
    fn merge_into_borrows_source_without_changing_semantics() {
        let mut target = json!({"a": 1, "list": [1], "nested": {"x": 1}});
        let source = json!({"b": 2, "list": [2], "nested": {"y": 2}});
        deep_merge_into(&mut target, &source, ArrayMerge::Concat);
        assert_eq!(
            target,
            json!({"a": 1, "b": 2, "list": [1, 2], "nested": {"x": 1, "y": 2}})
        );
    }

    #[test]
    fn merge_into_replace_arrays() {
        let mut target = json!({"list": [1, 2]});
        let source = json!({"list": [3]});
        deep_merge_into(&mut target, &source, ArrayMerge::Replace);
        assert_eq!(target, json!({"list": [3]}));
    }

    #[test]
    fn merge_reads_documents_like_their_values() {
        let source =
            r#"{"b": 2, "list": [2, {"z": 1}], "nested": {"y": 2, "y": 3}, "a": {"k": 1}}"#;
        let document = salp_json::JsonDocument::parse(source);
        let value: Value = serde_json::from_str(source).unwrap();
        for arrays in [ArrayMerge::Concat, ArrayMerge::Replace] {
            let target = json!({"a": 1, "list": [1], "nested": {"x": 1}});
            let (mut from_document, mut from_value) = (target.clone(), target);
            deep_merge_into(&mut from_document, document.root().unwrap(), arrays);
            deep_merge_into(&mut from_value, &value, arrays);
            assert_eq!(from_document, from_value);
            assert_eq!(
                serde_json::to_string(&from_document).unwrap(),
                serde_json::to_string(&from_value).unwrap(),
                "members keep their order"
            );
        }
    }

    /// Every native edit result must equal the `serde_json` merge it
    /// replaces, in value and member order, for documents and values alike.
    #[test]
    fn edited_merges_equal_value_merges() {
        use salp_json::{EditSource, EditedValue, JsonDocument, JsonWriteOptions};
        use std::sync::Arc;
        let targets = [
            r#"{"a": 1, "list": [1], "nested": {"x": 1, "deep": {"k": [1]}}, "s": "t"}"#,
            r#"{"nested": 5, "list": {"not": "array"}}"#,
            r#"[1, 2]"#,
            r#""scalar""#,
            r#"{"dup": 1, "dup": {"x": 2}}"#,
        ];
        let sources = [
            r#"{"b": 2, "list": [2, {"z": 1}], "nested": {"y": 2, "deep": {"k": [2], "m": null}}}"#,
            r#"{"nested": {"replaced": true}, "list": [9]}"#,
            r#"[3]"#,
            r#"{"dup": {"y": 3}, "s": {"o": 1}}"#,
            r#"7"#,
        ];
        for target in targets {
            for source in sources {
                for arrays in [ArrayMerge::Concat, ArrayMerge::Replace] {
                    let replace = arrays == ArrayMerge::Replace;
                    let mut expected: Value = serde_json::from_str(target).unwrap();
                    let source_value: Value = serde_json::from_str(source).unwrap();
                    deep_merge_into(&mut expected, &source_value, arrays);
                    let source_document = Arc::new(JsonDocument::parse(source));
                    for edited_target in [
                        EditedValue::document(Arc::new(JsonDocument::parse(target))),
                        EditedValue::Value(serde_json::from_str(target).unwrap()),
                    ] {
                        for source in [
                            EditSource::document(&source_document),
                            EditSource::Value(&source_value),
                        ] {
                            let mut edited = edited_target.clone();
                            edited.merge(source, replace);
                            assert_eq!(edited.to_value(), expected, "{target} <- {source:?}");
                            let view = edited.view();
                            assert!(salp_json::JsonRead::equals(view, &expected));
                            assert_eq!(serde_json::to_value(view).unwrap(), expected);
                            assert_eq!(
                                salp_json::JsonRead::keys(view).collect::<Vec<_>>(),
                                salp_json::JsonRead::keys(&expected).collect::<Vec<_>>()
                            );
                            for pretty in [false, true] {
                                let options = JsonWriteOptions {
                                    pretty,
                                    omit_root_schema: false,
                                };
                                let written = edited.to_json_string(options);
                                let reference = if pretty {
                                    crate::stringify::stringify_json_raw(
                                        &expected,
                                        salp_project_config::BuildMode::Debug,
                                    )
                                } else {
                                    serde_json::to_string(&expected).unwrap()
                                };
                                assert_eq!(written, reference.trim_end_matches('\n'));
                            }
                        }
                    }
                }
            }
        }
    }

    /// An extend opens only the containers both sides hold; the rest of the
    /// file and every inserted dependency subtree stay shared arena nodes.
    #[test]
    fn edited_merges_open_only_the_path_and_share_inserted_subtrees() {
        use salp_json::{EditSource, EditedValue, JsonDocument, JsonRead, JsonView};
        use std::sync::Arc;
        let members = (0..1000)
            .map(|index| format!(r#""m{index}": {{"value": [{index}, {{"deep": true}}]}}"#))
            .collect::<Vec<_>>()
            .join(",");
        let file = Arc::new(JsonDocument::parse(format!(
            r#"{{"components": {{"health": {{"value": 1}}}}, {members}}}"#
        )));
        let dependency = Arc::new(JsonDocument::parse(
            r#"{"components": {"health": {"max": 2}, "inserted": {"big": [1, 2, 3]}}}"#,
        ));
        let mut edited = EditedValue::document(Arc::clone(&file));
        edited.merge(EditSource::document(&dependency), false);
        // Opened: the root (1,001 members), `components` and `health`; the
        // inserted `max` and `inserted` are dependency nodes, the rest file nodes.
        assert_eq!(edited.opened_len(), 3);
        let view = edited.view();
        let JsonView::Node(untouched) = view.get("m999").unwrap() else {
            panic!("an untouched member reads from the file's arena");
        };
        assert!(std::ptr::eq(untouched.document(), file.as_ref()));
        let JsonView::Node(inserted) = view.get("components").unwrap().get("inserted").unwrap()
        else {
            panic!("an inserted dependency subtree is shared, not copied");
        };
        assert!(std::ptr::eq(inserted.document(), dependency.as_ref()));
        assert_eq!(
            view.get("components")
                .unwrap()
                .get("health")
                .unwrap()
                .to_value(),
            serde_json::json!({"value": 1, "max": 2})
        );
    }

    /// Repeated edits keep a bounded set of documents alive, never a chain:
    /// replacing a member drops the document it referenced. An object merged
    /// into an object keeps the first one as its patch base (its keys are
    /// still members), so the live documents are the file, that first base
    /// and the current dependency, however many edits ran.
    #[test]
    fn repeated_edits_retain_a_bounded_set_of_documents() {
        use salp_json::{EditSource, EditedValue, JsonDocument};
        use std::sync::{Arc, Weak};
        let file = Arc::new(JsonDocument::parse(
            r#"{"components": {"health": {"value": 1}}, "description": {"id": "a"}}"#,
        ));
        let mut edited = EditedValue::document(Arc::clone(&file));
        let mut dependencies: Vec<Weak<JsonDocument>> = Vec::new();
        for index in 0..1000 {
            let dependency = Arc::new(JsonDocument::parse(format!(
                r#"{{"components": {{"health": {{"value": {index}, "extra": {{"n": {index}}}}}}}}}"#
            )));
            edited.merge(EditSource::document(&dependency), false);
            dependencies.push(Arc::downgrade(&dependency));
            drop(dependency);
            let live = dependencies
                .iter()
                .enumerate()
                .filter(|(_, weak)| weak.strong_count() > 0)
                .map(|(live, _)| live)
                .collect::<Vec<_>>();
            let expected = if index == 0 { vec![0] } else { vec![0, index] };
            assert_eq!(live, expected, "edit {index}");
            // Root, `components`, `health` and (after the first edit) `extra`
            // are patched; leaves reference the current dependency.
            assert!(edited.opened_len() <= 4);
        }
        assert_eq!(
            edited.view().to_value(),
            serde_json::json!({
                "components": {"health": {"value": 999, "extra": {"n": 999}}},
                "description": {"id": "a"}
            })
        );
    }
}
