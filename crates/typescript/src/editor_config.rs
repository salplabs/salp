//! Whether other editors and `tsc -b` find the generated
//! [projects](crate::projects) through the user's `tsconfig.json`.
use std::ops::{ControlFlow, Range};

use salp_fs::layout::TYPES_DIR;
use salp_json::{for_each_token, JsonDocument, JsonNode, JsonSourceToken, JsonSourceTokenKind};
use salp_project_config::extension::EXTENSION_ROOT;

use crate::acquisition::{config_value, normalized, Compiler};
use crate::projects::{definitions, is_solution, root_config};
use crate::{is_declaration, Sources};

const REFERENCE: &str = r#"{ "path": "./salp/.local/types" }"#;

/// What is missing for other editors to use the generated projects.
#[derive(Debug, PartialEq, Eq)]
pub enum EditorConfigProblem {
    /// Write [`salp_project_config::TSCONFIG`] to `tsconfig.json`.
    Missing,
    /// Replace these byte ranges of the config at `path`.
    Unreferenced {
        path: String,
        edits: Vec<(Range<usize>, String)>,
    },
    /// The config at `path` also selects `script`, which would not be checked
    /// any more if it only referenced the generated projects.
    OwnScripts { path: String, script: String },
}

/// `None` if the config is fine or there is no script that needs it.
pub fn editor_config_problem(sources: &Sources) -> Option<EditorConfigProblem> {
    let definitions = definitions(sources);
    let generated = definitions
        .iter()
        .filter(|definition| definition.user_config == root_config(sources))
        .filter(|definition| definition.is_generated())
        .collect::<Vec<_>>();
    // Extensions are often installed, not written in the project.
    let written = |script: &String| {
        !is_declaration(script) && !script.starts_with(&format!("{EXTENSION_ROOT}/"))
    };
    if !generated
        .iter()
        .any(|definition| definition.roots.iter().any(written))
    {
        return None;
    }
    let Some(path) = root_config(sources).filter(|path| sources.files.contains_key(path)) else {
        return Some(EditorConfigProblem::Missing);
    };
    let text = sources.files[&path].to_string();
    // The checker reports invalid JSON.
    let config = JsonDocument::parse_tolerant(text.as_str(), None).ok()?;
    let references = config_value(&config, "/references").and_then(JsonNode::as_array);
    let referenced = references
        .into_iter()
        .flatten()
        .filter_map(|reference| reference.get("path")?.as_str())
        .any(|path| normalized(path).trim_end_matches("/tsconfig.json") == TYPES_DIR);
    let solution = is_solution(&config);
    if referenced && solution {
        return None;
    }
    if !solution {
        let own = Compiler::new(sources, &[])
            .files(&path)
            .into_iter()
            .find(|script| {
                crate::is_authored_script(script)
                    && !is_declaration(script)
                    && !generated
                        .iter()
                        .any(|definition| definition.roots.contains(script))
            });
        if let Some(script) = own {
            return Some(EditorConfigProblem::OwnScripts { path, script });
        }
    }
    let mut edits = Vec::new();
    let mut added = Vec::new();
    if !solution {
        match (
            member(&text, &config, "include"),
            member(&text, &config, "files"),
        ) {
            (Some(include), Some(files)) => {
                edits.push((files, r#""files": []"#.to_owned()));
                // A member can't go without one of the commas around it.
                edits.push((with_comma(&text, include), String::new()));
            }
            (Some(member), None) | (None, Some(member)) => {
                edits.push((member, r#""files": []"#.to_owned()));
            }
            (None, None) => added.push(r#""files": []"#.to_owned()),
        }
    }
    if !referenced {
        match (references, config_value(&config, "/references")) {
            (Some(references), Some(value)) => {
                let start = value.span().range().start + 1;
                let empty = references.iter().next().is_none();
                let separator = if empty { "" } else { ", " };
                edits.push((start..start, format!("{REFERENCE}{separator}")));
            }
            (None, Some(value)) => edits.push((value.span().range(), format!("[{REFERENCE}]"))),
            (_, None) => added.push(format!(r#""references": [{REFERENCE}]"#)),
        }
    }
    if !added.is_empty() {
        let tokens = tokens(&text);
        let open = tokens
            .iter()
            .position(|token| token.kind == JsonSourceTokenKind::OpenObject)?;
        let empty = tokens[open + 1..]
            .iter()
            .find(|token| token.kind != JsonSourceTokenKind::Comment)
            .is_none_or(|token| token.kind == JsonSourceTokenKind::CloseObject);
        let start = tokens[open].range.end;
        let end = if empty { "\n" } else { "," };
        edits.push((start..start, format!("\n  {}{end}", added.join(",\n  "))));
    }
    edits.sort_by_key(|(range, _)| (range.start, range.end));
    Some(EditorConfigProblem::Unreferenced { path, edits })
}

fn tokens(text: &str) -> Vec<JsonSourceToken> {
    let mut tokens = Vec::new();
    let _ = for_each_token(text, |token| {
        tokens.push(token);
        ControlFlow::Continue(())
    });
    tokens
}

/// The byte range of a top-level member, from its name to the end of its value.
fn member(text: &str, config: &JsonDocument, name: &str) -> Option<Range<usize>> {
    let value = config_value(config, &format!("/{name}"))?.span().range();
    let key = tokens(text).into_iter().rev().find(|token| {
        token.range.end <= value.start && token.kind == JsonSourceTokenKind::String
    })?;
    Some(key.range.start..value.end)
}

/// Extend the range of a member by the comma after it, or else before it.
fn with_comma(text: &str, member: Range<usize>) -> Range<usize> {
    let tokens = tokens(text);
    let comma = |token: &&JsonSourceToken| token.kind == JsonSourceTokenKind::Comma;
    let next = tokens
        .iter()
        .find(|token| token.range.start >= member.end && token.kind != JsonSourceTokenKind::Comment)
        .filter(comma);
    if let Some(next) = next {
        return member.start..next.range.end;
    }
    let previous = tokens
        .iter()
        .rev()
        .find(|token| token.range.end <= member.start && token.kind != JsonSourceTokenKind::Comment)
        .filter(comma);
    previous.map_or(member.start, |token| token.range.start)..member.end
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_project_config::TSCONFIG;

    fn sources(config: Option<&str>) -> Sources {
        let files = [
            ("BP/manifest.json", r#"{"modules":[{"type":"data"}]}"#),
            ("BP/scripts/main.ts", "export {};"),
            ("tools/a.ts", "export {};"),
        ];
        Sources {
            files: files
                .into_iter()
                .chain(config.map(|config| ("tsconfig.json", config)))
                .map(|(path, text)| (path.to_owned(), text.into()))
                .collect(),
            config: None,
        }
    }

    #[test]
    fn a_config_is_only_needed_for_scripts() {
        assert_eq!(editor_config_problem(&Sources::default()), None);
        let mut extension = Sources::default();
        let path = "salp/extensions/a/loaders/a.ts".to_owned();
        extension.files.insert(path, "export {};".into());
        assert_eq!(editor_config_problem(&extension), None);
        assert_eq!(
            editor_config_problem(&sources(None)),
            Some(EditorConfigProblem::Missing)
        );
        assert_eq!(editor_config_problem(&sources(Some(TSCONFIG))), None);
    }

    #[test]
    fn edits_keep_everything_else_and_lead_to_a_config_without_problems() {
        for (config, expected) in [
            ("{}", "{\n  \"files\": [],\n  \"references\": [{ \"path\": \"./salp/.local/types\" }]\n}"),
            (
                "{\n  // Strict.\n  \"compilerOptions\": {},\n  \"include\": [\"BP\"], // all\n}",
                "{\n  \"references\": [{ \"path\": \"./salp/.local/types\" }],\n  // Strict.\n  \"compilerOptions\": {},\n  \"files\": [], // all\n}",
            ),
            (
                r#"{"files":["BP/scripts/main.ts"],"include":["BP"]}"#,
                "{\n  \"references\": [{ \"path\": \"./salp/.local/types\" }],\"files\": []}",
            ),
            (
                r#"{"files":[],"references":[{"path":"./site"}]}"#,
                r#"{"files":[],"references":[{ "path": "./salp/.local/types" }, {"path":"./site"}]}"#,
            ),
            // Members after a trailing comma, brackets in comments and values
            // of the wrong type.
            (
                r#"{"compilerOptions":{"strict":true,},"include":["BP"],"references":/* [] */[{"path":"./site"}]}"#,
                r#"{"compilerOptions":{"strict":true,},"files": [],"references":/* [] */[{ "path": "./salp/.local/types" }, {"path":"./site"}]}"#,
            ),
            (
                r#"{"include":null,"files":["BP/scripts/main.ts"],"references":null}"#,
                r#"{"files": [],"references":[{ "path": "./salp/.local/types" }]}"#,
            ),
        ] {
            let Some(EditorConfigProblem::Unreferenced { path, edits }) =
                editor_config_problem(&sources(Some(config)))
            else {
                panic!("{config}");
            };
            assert_eq!(path, "tsconfig.json");
            let mut fixed = config.to_owned();
            for (range, text) in edits.into_iter().rev() {
                fixed.replace_range(range, &text);
            }
            assert_eq!(fixed, expected);
            assert_eq!(editor_config_problem(&sources(Some(&fixed))), None);
        }
    }

    #[test]
    fn a_config_with_scripts_of_its_own_is_left_to_the_user() {
        assert_eq!(
            editor_config_problem(&sources(Some(r#"{"include":["BP","tools"]}"#))),
            Some(EditorConfigProblem::OwnScripts {
                path: "tsconfig.json".into(),
                script: "tools/a.ts".into(),
            })
        );
    }
}
