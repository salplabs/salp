//! Whether other editors and `tsc -b` find the generated
//! [projects](crate::projects) through the user's `tsconfig.json`.
use std::ops::Range;

use salp_fs::layout::TYPES_DIR;
use salp_project_config::extension::EXTENSION_ROOT;

use crate::acquisition::{config_value, normalized, Compiler};
use crate::projects::{definitions, is_solution, parsed_config, references, root_config};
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
    let root = root_config(sources);
    let mut generated = definitions(sources);
    generated.retain(|definition| definition.is_generated() && definition.user_config == root);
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
    let Some(path) = root.filter(|path| sources.files.contains_key(path)) else {
        return Some(EditorConfigProblem::Missing);
    };
    // The checker reports invalid JSON.
    let config = parsed_config(sources, &path)?;
    let object = config.root()?.as_object()?;
    let referenced = references(&config)
        .iter()
        .any(|path| normalized(path).trim_end_matches("/tsconfig.json") == TYPES_DIR);
    let solution = is_solution(&config);
    if referenced && solution {
        return None;
    }
    let mut edits = Vec::new();
    let mut added = Vec::new();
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
        if let Some(files) = object.get("files") {
            edits.push((files.span().range(), "[]".to_owned()));
        } else {
            added.push(r#""files": []"#.to_owned());
        }
        if let Some(include) = object.get("include") {
            edits.push((include.span().range(), "[]".to_owned()));
        }
    }
    if !referenced {
        match config_value(&config, "/references") {
            Some(value) => {
                let others = value.as_array().filter(|others| !others.is_empty());
                let range = value.span().range();
                edits.push(match others {
                    Some(_) => (range.start + 1..range.start + 1, format!("{REFERENCE}, ")),
                    None => (range, format!("[{REFERENCE}]")),
                });
            }
            None => added.push(format!(r#""references": [{REFERENCE}]"#)),
        }
    }
    if !added.is_empty() {
        let start = object.node().span().start as usize + 1;
        let end = if object.is_empty() { "\n" } else { "," };
        edits.push((start..start, format!("\n  {}{end}", added.join(",\n  "))));
    }
    Some(EditorConfigProblem::Unreferenced { path, edits })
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
                "{\n  \"files\": [],\n  \"references\": [{ \"path\": \"./salp/.local/types\" }],\n  // Strict.\n  \"compilerOptions\": {},\n  \"include\": [], // all\n}",
            ),
            (
                r#"{"files":["BP/scripts/main.ts"],"include":["BP"]}"#,
                "{\n  \"references\": [{ \"path\": \"./salp/.local/types\" }],\"files\":[],\"include\":[]}",
            ),
            (
                r#"{"files":[],"references":[{"path":"./site"}]}"#,
                r#"{"files":[],"references":[{ "path": "./salp/.local/types" }, {"path":"./site"}]}"#,
            ),
            // Trailing commas, brackets in comments and values of the wrong
            // type.
            (
                r#"{"compilerOptions":{"strict":true,},"files":["BP/scripts/main.ts"],"include":["BP"],"references":/* [] */[{"path":"./site"}]}"#,
                r#"{"compilerOptions":{"strict":true,},"files":[],"include":[],"references":/* [] */[{ "path": "./salp/.local/types" }, {"path":"./site"}]}"#,
            ),
            (
                r#"{"include":null,"files":["BP/scripts/main.ts"],"references":null}"#,
                r#"{"include":[],"files":[],"references":[{ "path": "./salp/.local/types" }]}"#,
            ),
        ] {
            let Some(EditorConfigProblem::Unreferenced { path, mut edits }) =
                editor_config_problem(&sources(Some(config)))
            else {
                panic!("{config}");
            };
            assert_eq!(path, "tsconfig.json");
            let mut fixed = config.to_owned();
            edits.sort_by_key(|(range, _)| range.start);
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
