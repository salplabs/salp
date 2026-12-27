//! The port of Dash in `js/`, and what it can reach while it runs.

use std::ops::ControlFlow;
use std::rc::Rc;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_bundler::{transpile_typescript_module, SourceMapMode};
use salp_json::JsonSourceTokenKind;
use salp_script::Program;
use salp_script::{Loaded, ProgramHost, ProgramOutput, ProgramValue};
use sha1::{Digest, Sha1};

use crate::input::Input;

/// The name browser workers register the port under.
pub(crate) const NAME: &str = "dash";

#[cfg(feature = "native")]
pub(crate) const DASH: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/dash.bin"));

#[cfg(feature = "native")]
pub(crate) fn load_dash(ctx: rquickjs::Ctx<'_>) -> rquickjs::Result<rquickjs::Module<'_>> {
    // SAFETY: only the module embedded above can reach this call. The build
    // uses the same workspace QuickJS and emits the target's byte order.
    unsafe { rquickjs::Module::load(ctx, DASH) }
}

/// Run the port on `input`.
pub(crate) async fn run(
    request: &str,
    input: &Arc<Input>,
    cancelled: &Arc<AtomicBool>,
) -> Result<ProgramOutput, String> {
    #[cfg(feature = "native")]
    let program = &Program::with_module(NAME, load_dash);
    // Browser workers run the modules they registered.
    #[cfg(not(feature = "native"))]
    let program = &Program::new(NAME, String::new());
    let host = Rc::new(DashHost(Arc::clone(input)));
    salp_script::run_program(program, request, host, cancelled).await
}

struct DashHost(Arc<Input>);

impl ProgramHost for DashHost {
    fn load(&self, what: &str, argument: &str) -> Loaded {
        let input = Arc::clone(&self.0);
        match what {
            "read" => {
                let paths = serde_json::from_str::<Vec<String>>(argument)
                    .map(|paths| paths.into_iter().map(Utf8PathBuf::from).collect::<Vec<_>>());
                Box::pin(
                    async move { input.read(&paths.map_err(|error| error.to_string())?).await },
                )
            }
            "list" => {
                let path = Utf8PathBuf::from(argument);
                Box::pin(async move {
                    let entries = input.list(&path).await?;
                    Ok(vec![entries.map(|json| ProgramValue::Text(json.into()))])
                })
            }
            _ => {
                let error = format!("cannot load `{what}`");
                Box::pin(async move { Err(error) })
            }
        }
    }

    fn call(&self, what: &str, first: &str, second: &str) -> Result<String, String> {
        let transpile = |maps| {
            transpile_typescript_module(first, second, false, maps)
                .map(|result| result.code)
                .map_err(|error| error.to_string())
        };
        match what {
            "module" => module(first, second),
            "transpile" => transpile(SourceMapMode::Off),
            "transpile-mapped" => transpile(SourceMapMode::Inline),
            "sha1" => {
                use std::fmt::Write as _;
                let mut hex = String::with_capacity(40);
                for byte in Sha1::digest(first.as_bytes()) {
                    write!(hex, "{byte:02x}").expect("strings accept writes");
                }
                Ok(hex)
            }
            "json" => Ok(normalize_json(first)),
            _ => Err(format!("cannot call `{what}`")),
        }
    }
}

/// Leave syntax validation to JSON.parse. Return an empty string when the
/// tokenizer cannot safely normalize the input, so JSON5 sees the original.
fn normalize_json(source: &str) -> String {
    use JsonSourceTokenKind::{CloseArray, CloseObject, Comma, Comment, Invalid, Keyword, Number};
    let mut out = String::with_capacity(source.len());
    let mut previous = None;
    let mut comma = false;
    let mut trailing = false;
    let atom = |kind| matches!(kind, JsonSourceTokenKind::String | Number | Keyword);
    let result = salp_json::for_each_token(source, |token| {
        let text = &source[token.range];
        match token.kind {
            Invalid => return ControlFlow::Break(()),
            // The tokenizer recovers at raw newlines inside strings.
            JsonSourceTokenKind::String if text.len() < 2 || !text.ends_with('"') => {
                return ControlFlow::Break(());
            }
            Comment => {
                // JSON5 also ends line comments at CR and Unicode line separators.
                if (text.starts_with("//")
                    && text
                        .strip_suffix('\r')
                        .unwrap_or(text)
                        .contains(['\r', '\u{2028}', '\u{2029}']))
                    || (text.starts_with("/*") && (text.len() < 4 || !text.ends_with("*/")))
                {
                    return ControlFlow::Break(());
                }
                return ControlFlow::Continue(());
            }
            Comma => {
                if comma
                    || !previous.is_some_and(|k| atom(k) || matches!(k, CloseArray | CloseObject))
                {
                    return ControlFlow::Break(());
                }
                comma = true;
                return ControlFlow::Continue(());
            }
            CloseArray | CloseObject => trailing |= comma,
            kind => {
                if comma {
                    out.push(',');
                } else if atom(kind) && previous.is_some_and(atom) {
                    // Removing whitespace or comments must never join two numbers.
                    return ControlFlow::Break(());
                }
            }
        }
        comma = false;
        previous = Some(token.kind);
        out.push_str(text);
        ControlFlow::Continue(())
    });
    // Trailing commas used to route through the JSON5 object builder.
    // Keep that path for prototype keys, including escaped spellings.
    if result.is_break()
        || comma
        || (trailing && (out.contains("__proto__") || out.contains("\\u")))
    {
        String::new()
    } else {
        out
    }
}

/// The module as the body of an async function that returns its exports.
fn module(path: &str, source: &str) -> Result<String, String> {
    let javascript;
    let source = if path.ends_with(".ts") {
        javascript = transpile_typescript_module(path, source, false, SourceMapMode::Off)
            .map_err(|error| error.to_string())?
            .code;
        &javascript
    } else {
        source
    };
    let mut module = salp_script::lower_async_module(source).map_err(|error| error.to_string())?;
    for (exported, _) in &mut module.exports {
        if exported == "default" {
            *exported = "__default__".to_owned();
        }
    }
    Ok(format!(
        "{}\nreturn {}",
        module.body,
        module.export_object()
    ))
}

#[cfg(test)]
mod tests {
    use super::normalize_json;

    #[test]
    fn normalizes_jsonc_comments_and_trailing_commas() {
        let input = "\u{feff}/* lead */ {\r\n  // line comment\r\n  \"a\": [1, 2, /* mid */ ],\n  \"b\": \"https://example.com/*\",\n  \"c\": \"\\\\\\\" // keep\",\n  \"d\": { \"x\": true, },\n} // eof";
        let normalized = normalize_json(input);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&normalized).unwrap(),
            serde_json::json!({
                "a": [1, 2],
                "b": "https://example.com/*",
                "c": "\\\" // keep",
                "d": { "x": true }
            })
        );
    }

    #[test]
    fn rejects_invalid_or_json5_only_inputs_for_js_fallback() {
        for fallback in [
            "",
            "   ",
            "// comment only",
            "/* unclosed",
            "/*/",
            "{,}",
            "[,]",
            "[1,,]",
            r#"{"__proto__":{},}"#,
            r#"{"\u005f_proto__":{},}"#,
            "{\"a\":,}",
            "{\"a\":1},",
            "[1 /* split */ 2]",
            "// cr only\r{\"a\": 1}",
            "// u2028\u{2028}{\"a\": 1}",
            "// u2029\u{2029}{\"a\": 1}",
            "{\"a\": \"raw\nnewline\"}",
            "{'a': 1}",
            "{a: 1}",
            "{\"a\": 0x10}",
            "{\"a\": .5}",
            "{\"a\": 5.}",
            "{\"a\": +1}",
            "{\"a\": Infinity}",
            "{\"a\": NaN}",
        ] {
            assert_eq!(
                normalize_json(fallback),
                "",
                "expected fallback for {fallback:?}"
            );
        }
        // JSON5 string escapes inside double quotes stay verbatim so strict
        // `JSON.parse` rejects them and falls back to the JS JSON5 parser.
        for strict_reject in ["{\"a\": \"multi\\\nline\"}", "{\"a\": \"\\x41\"}"] {
            let normalized = normalize_json(strict_reject);
            assert!(
                normalized.is_empty()
                    || serde_json::from_str::<serde_json::Value>(&normalized).is_err(),
                "strict JSON must reject {strict_reject:?}, got {normalized:?}"
            );
        }
    }
}
