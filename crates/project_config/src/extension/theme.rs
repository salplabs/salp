//! Checks the color themes of extensions.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::ThemeContribution;

const UI_ROLES: [&str; 20] = [
    "background",
    "backgroundMuted",
    "backgroundElevated",
    "backgroundAccented",
    "backgroundInverted",
    "border",
    "borderMuted",
    "borderAccented",
    "borderInverted",
    "text",
    "textMuted",
    "textToned",
    "textHighlighted",
    "textInverted",
    "primary",
    "secondary",
    "success",
    "info",
    "warning",
    "error",
];
const SYNTAX_ROLES: [&str; 12] = [
    "comment",
    "name",
    "type",
    "property",
    "function",
    "string",
    "number",
    "keyword",
    "operator",
    "punctuation",
    "meta",
    "invalid",
];
const EDITOR_COLORS: [&str; 6] = [
    "background",
    "foreground",
    "selection",
    "activeLine",
    "cursor",
    "gutter",
];
const COLOR_FUNCTIONS: [&str; 11] = [
    "rgb",
    "rgba",
    "hsl",
    "hsla",
    "hwb",
    "lab",
    "lch",
    "oklab",
    "oklch",
    "color",
    "color-mix",
];
/// Bracket colors by depth; deeper pairs start again.
const BRACKET_COLORS: usize = 3;

/// The problems of the themes in a manifest, before their files are read.
pub fn theme_contribution_errors(themes: &[ThemeContribution]) -> Vec<String> {
    let mut ids = BTreeSet::new();
    let mut errors = Vec::new();
    for theme in themes {
        let id = &theme.id;
        let valid = (1..=64).contains(&id.len())
            && id.bytes().enumerate().all(|(index, byte)| {
                byte.is_ascii_lowercase()
                    || byte.is_ascii_digit()
                    || (index > 0 && matches!(byte, b'.' | b'_' | b'-'))
            });
        if !valid {
            errors.push(format!("theme id `{id}` must be lowercase and path-safe"));
        } else if !ids.insert(id) {
            errors.push(format!("duplicate theme id `{id}`"));
        }
        if theme.label.trim().is_empty() {
            errors.push(format!("theme `{id}` needs a label"));
        }
        if !theme.path.starts_with("themes/") || !theme.path.ends_with(".json") {
            errors.push(format!(
                "theme `{id}` must be a .json file in `themes/`, not `{}`",
                theme.path
            ));
        }
    }
    errors
}

/// The problems of a theme file, each with the path of the value.
pub fn theme_errors(theme: &Value) -> Vec<String> {
    let mut check = Check::default();
    let Some(theme) = theme.as_object() else {
        return vec!["a theme must be a JSON object".into()];
    };
    if theme.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        check.error("schemaVersion", "must be 1");
    }
    if !matches!(
        theme.get("mode").and_then(Value::as_str),
        Some("light" | "dark")
    ) {
        check.error("mode", "must be `light` or `dark`");
    }
    if let Some(ui) = check.object(theme, "ui", "ui") {
        for (role, color) in ui {
            let path = format!("ui.{role}");
            if !UI_ROLES.contains(&role.as_str()) {
                check.error(&path, "is not a role of the interface");
            } else if let Some(palette) = color.as_object() {
                for (shade, color) in palette {
                    let path = format!("{path}.{shade}");
                    if !valid_shade(shade) {
                        check.error(&path, "is not a palette shade");
                    } else {
                        check.color(&path, Some(color));
                    }
                }
            } else {
                check.color(&path, Some(color));
            }
        }
    }
    if let Some(editor) = check.object(theme, "editor", "editor") {
        for key in EDITOR_COLORS {
            check.color(&format!("editor.{key}"), editor.get(key));
        }
        if let Some(link) = editor.get("link") {
            check.color("editor.link", Some(link));
        }
        if let Some(syntax) = check.object(editor, "syntax", "editor.syntax") {
            for (role, color) in syntax {
                let path = format!("editor.syntax.{role}");
                if SYNTAX_ROLES.contains(&role.as_str()) {
                    check.color(&path, Some(color));
                } else {
                    check.error(&path, "is not a syntax role");
                }
            }
        }
        match editor.get("brackets").map(Value::as_array) {
            None => {}
            Some(Some(colors)) if colors.len() == BRACKET_COLORS => {
                for (index, color) in colors.iter().enumerate() {
                    check.color(&format!("editor.brackets.{index}"), Some(color));
                }
            }
            Some(_) => check.error(
                "editor.brackets",
                &format!("must list {BRACKET_COLORS} colors"),
            ),
        }
    }
    if theme.contains_key("chrome") {
        for (key, color) in check
            .object(theme, "chrome", "chrome")
            .into_iter()
            .flatten()
        {
            let path = format!("chrome.{key}");
            if matches!(key.as_str(), "glow" | "glowFar" | "salp" | "salpFar") {
                check.color(&path, Some(color));
            } else {
                check.error(&path, "is not a role of the window");
            }
        }
    }
    check.errors
}

#[derive(Default)]
struct Check {
    errors: Vec<String>,
}

impl Check {
    fn error(&mut self, path: &str, problem: &str) {
        self.errors.push(format!("`{path}` {problem}"));
    }

    fn object<'a>(
        &mut self,
        parent: &'a Map<String, Value>,
        key: &str,
        path: &str,
    ) -> Option<&'a Map<String, Value>> {
        let object = parent.get(key).and_then(Value::as_object);
        if object.is_none() {
            self.error(path, "must be an object");
        }
        object
    }

    fn color(&mut self, path: &str, color: Option<&Value>) {
        if !color.and_then(Value::as_str).is_some_and(valid_color) {
            self.error(path, "must be a CSS color");
        }
    }
}

fn valid_shade(shade: &str) -> bool {
    matches!(
        shade,
        "50" | "100" | "200" | "300" | "400" | "500" | "600" | "700" | "800" | "900" | "950"
    )
}

/// Whether the parenthesis before `arguments` closes at their end.
fn closes_at_end(arguments: &str) -> bool {
    let mut open = 1;
    for (index, byte) in arguments.bytes().enumerate() {
        match byte {
            b'(' => open += 1,
            b')' => open -= 1,
            _ => {}
        }
        if open == 0 {
            return index + 1 == arguments.len();
        }
    }
    false
}

/// A hex color, name or color function. Themes end up in a style sheet, so
/// nothing that could end the declaration passes, and no comments or text.
fn valid_color(color: &str) -> bool {
    let color = color.trim();
    if let Some(hex) = color.strip_prefix('#') {
        return (3..=8).contains(&hex.len()) && hex.bytes().all(|byte| byte.is_ascii_hexdigit());
    }
    if let Some((name, arguments)) = color.split_once('(') {
        return COLOR_FUNCTIONS
            .iter()
            .any(|function| function.eq_ignore_ascii_case(name))
            && arguments.len() > 1
            && closes_at_end(arguments)
            && !arguments.contains(['{', '}', ';', '\\', '"', '\''])
            && !arguments.contains("/*");
    }
    !color.is_empty() && color.bytes().all(|byte| byte.is_ascii_alphabetic())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn theme() -> Value {
        json!({
            "schemaVersion": 1, "mode": "dark",
            "ui": { "background": "#111", "primary": { "500": "oklch(0.7 0.1 200)" } },
            "editor": {
                "background": "#111111", "foreground": "white", "selection": "rgb(1 2 3 / 0.5)",
                "activeLine": "#222", "cursor": "#fff", "gutter": "#333",
                "syntax": { "string": "green" }, "brackets": ["red", "green", "blue"]
            },
            "chrome": { "glow": "transparent", "salp": "#8b5cf6" }
        })
    }

    #[test]
    fn reports_each_problem_with_its_path() {
        assert_eq!(theme_errors(&theme()), Vec::<String>::new());
        for (pointer, value, path) in [
            ("/schemaVersion", json!(2), "schemaVersion"),
            ("/mode", json!("dim"), "mode"),
            ("/ui/background", json!("red; }"), "ui.background"),
            ("/ui/background", json!("url(x)"), "ui.background"),
            ("/ui/primary/500", json!("rgb(1;2)"), "ui.primary.500"),
            (
                "/ui/primary/500",
                json!("rgb(1 2 3) url(https://example.com)"),
                "ui.primary.500",
            ),
            (
                "/ui/primary/500",
                json!("rgb(1 2 3 /* ( */ ) url(https://example.com) /* )"),
                "ui.primary.500",
            ),
            ("/ui/primary", json!({ "1": "red" }), "ui.primary.1"),
            ("/editor/cursor", json!(null), "editor.cursor"),
            (
                "/editor/syntax",
                json!({ "verb": "red" }),
                "editor.syntax.verb",
            ),
            ("/editor/brackets", json!(["red"]), "editor.brackets"),
            ("/chrome", json!({ "halo": "red" }), "chrome.halo"),
        ] {
            let mut theme = theme();
            *theme.pointer_mut(pointer).unwrap() = value;
            let errors = theme_errors(&theme);
            assert!(
                errors.len() == 1 && errors[0].starts_with(&format!("`{path}` ")),
                "{pointer}: {errors:?}"
            );
        }
    }

    #[test]
    fn contributions_need_unique_ids_and_files_in_themes() {
        let theme = |id: &str, path: &str| ThemeContribution {
            id: id.into(),
            label: "Dark".into(),
            path: path.into(),
        };
        let errors = |themes: &[ThemeContribution]| theme_contribution_errors(themes).len();
        assert_eq!(
            errors(&[theme("a", "themes/a.json"), theme("b", "themes/b.json")]),
            0
        );
        assert_eq!(
            errors(&[theme("a", "themes/a.json"), theme("a", "themes/b.json")]),
            1
        );
        assert_eq!(errors(&[theme("A", "a.json")]), 2);
    }
}
