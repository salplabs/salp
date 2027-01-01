use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use oxc::allocator::Allocator;
use oxc::codegen::{Codegen, CodegenOptions, CodegenReturn};
use oxc::diagnostics::Diagnostics;
use oxc::minifier::{CompressOptions, Compressor};
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use oxc::transformer::TransformOptions;
use oxc::CompilerInterface;
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::maps::SharedSourceMap;
use crate::LiteralRule;

#[derive(Debug, Error)]
#[error("typescript transpile failed: {0}")]
pub struct TypescriptError(pub String);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SourceMapMode {
    Off,
    Inline,
    External,
}

/// Loaders transpile in parallel; one lock made every thread queue behind it.
const CACHE_SHARDS: usize = 16;
/// Entries per generation. A shard keeps at least its last 16 sources and at
/// most 31, so 128 sources spread over the shards stay cached while a single
/// shard can take twice its share; all shards together hold under 500.
const GENERATION_CAPACITY: usize = 16;
type CacheKey = (
    String,
    [u8; 32],
    bool,
    SourceMapMode,
    &'static [LiteralRule],
);
type CacheMap = HashMap<CacheKey, Arc<TranspileResult>>;

/// Approximate LRU in constant time per call: hits move to `recent`, and a
/// full `recent` replaces `older`, which drops whatever was not used since.
#[derive(Default)]
struct TypeScriptCache {
    recent: CacheMap,
    older: CacheMap,
}

impl TypeScriptCache {
    /// The second value is an evicted generation for the caller to drop
    /// after releasing the lock.
    fn get(&mut self, key: &CacheKey) -> (Option<Arc<TranspileResult>>, Option<CacheMap>) {
        if let Some(result) = self.recent.get(key) {
            return (Some(Arc::clone(result)), None);
        }
        let Some((key, result)) = self.older.remove_entry(key) else {
            return (None, None);
        };
        let evicted = self.insert(key, Arc::clone(&result));
        (Some(result), evicted)
    }

    #[must_use]
    fn insert(&mut self, key: CacheKey, result: Arc<TranspileResult>) -> Option<CacheMap> {
        self.older.remove(&key);
        self.recent.insert(key, result);
        (self.recent.len() >= GENERATION_CAPACITY)
            .then(|| std::mem::replace(&mut self.older, std::mem::take(&mut self.recent)))
    }
}

static TYPESCRIPT_CACHE: OnceLock<[Mutex<TypeScriptCache>; CACHE_SHARDS]> = OnceLock::new();

/// The shard for a source; its SHA-256 is already uniform.
fn cache_shard(source_hash: &[u8; 32]) -> &'static Mutex<TypeScriptCache> {
    let shards = TYPESCRIPT_CACHE.get_or_init(Default::default);
    &shards[usize::from(source_hash[0]) % CACHE_SHARDS]
}

impl SourceMapMode {
    pub fn from_option(value: &serde_json::Value, mode_default_on: bool) -> Self {
        match value {
            serde_json::Value::Bool(false) => Self::Off,
            serde_json::Value::Bool(true) => Self::External,
            serde_json::Value::String(s) if s == "inline" => Self::Inline,
            serde_json::Value::String(s) if s == "external" => Self::External,
            serde_json::Value::String(s) if s == "false" => Self::Off,
            _ if mode_default_on => Self::External,
            _ => Self::Off,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct TranspileResult {
    pub code: String,
    /// External source map JSON when [`SourceMapMode::External`].
    pub map: Option<String>,
}

/// Internal transpilation result keeping the source map structured until an
/// explicit JSON boundary.
#[derive(Debug, Clone)]
pub(crate) struct TranspileOutput {
    pub code: String,
    pub map: Option<SharedSourceMap>,
}

struct SalpTsCompiler {
    literals: &'static [LiteralRule],
    minify: bool,
    source_map: SourceMapMode,
    output: TranspileResult,
    errors: Diagnostics,
}

impl CompilerInterface for SalpTsCompiler {
    fn parse<'a>(&self, source: oxc::parser::Source<'a>) -> oxc::parser::ParserReturn<'a> {
        let allocator = source.allocator();
        let mut parsed = source.parse_with_options(self.parse_options());
        crate::embedded::compact(allocator, &mut parsed.program, self.literals);
        parsed
    }

    fn handle_errors(&mut self, errors: Diagnostics) {
        self.errors.extend(errors);
    }

    fn transform_options(&self) -> Option<&TransformOptions> {
        // BDS cannot resolve Oxc runtime helpers emitted by enable_all().
        // Preserve modern JavaScript while stripping TypeScript syntax.
        static OPTIONS: OnceLock<TransformOptions> = OnceLock::new();
        Some(OPTIONS.get_or_init(TransformOptions::default))
    }

    fn compress_options(&self) -> Option<CompressOptions> {
        self.minify.then(CompressOptions::default)
    }

    fn codegen_options(&self) -> Option<CodegenOptions> {
        Some(CodegenOptions {
            minify: self.minify,
            ..CodegenOptions::default()
        })
    }

    fn enable_sourcemap(&self) -> bool {
        self.source_map != SourceMapMode::Off
    }

    fn after_codegen(&mut self, ret: CodegenReturn<'_>) {
        let (code, map) = output_with_map(ret, self.source_map);
        // Standalone scripts always return JSON. Keep that final representation
        // in the existing cache instead of hashing and retaining Oxc's token table.
        self.output = TranspileResult {
            code,
            map: map.map(|map| map.to_json_string()),
        };
    }
}

fn output_with_map(
    ret: CodegenReturn<'_>,
    source_map: SourceMapMode,
) -> (String, Option<oxc_sourcemap::SourceMap<'_>>) {
    let mut code = ret.code;
    let map = match (ret.map, source_map) {
        (Some(map), SourceMapMode::Inline) => {
            code.push_str("\n//# sourceMappingURL=");
            code.push_str(&map.to_data_url());
            None
        }
        (map, SourceMapMode::External) => map,
        _ => None,
    };
    (code, map)
}

/// Final bundle codegen/minification on already-transpiled ESM JavaScript.
///
/// Skips TypeScript transformation (already stripped per module), skips the
/// shared module cache (whole-bundle text changes on each edit), and returns the source map structured directly.
pub(super) fn transpile_bundle(
    path: &str,
    source: &str,
    minify: bool,
    source_map: SourceMapMode,
    compress: bool,
    literals: &'static [LiteralRule],
) -> Result<TranspileOutput, TypescriptError> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::mjs()).parse();
    if !parsed.diagnostics.is_empty() {
        let msg = parsed
            .diagnostics
            .iter()
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(TypescriptError(msg));
    }
    let mut program = parsed.program;
    crate::embedded::compact(&allocator, &mut program, literals);
    if minify && compress {
        let semantic = SemanticBuilder::new()
            .with_check_syntax_error(true)
            .build(&program);
        if !semantic.diagnostics.is_empty() {
            let msg = semantic
                .diagnostics
                .iter()
                .map(|e| e.to_string())
                .collect::<Vec<_>>()
                .join("; ");
            return Err(TypescriptError(msg));
        }
        let scoping = semantic.semantic.into_scoping();
        Compressor::new(&allocator).build_with_scoping(
            &mut program,
            scoping,
            CompressOptions::default(),
        );
    }
    let mut options = CodegenOptions {
        minify,
        ..CodegenOptions::default()
    };
    if source_map != SourceMapMode::Off {
        options.source_map_path = Some(PathBuf::from(path));
    }
    let ret = Codegen::new().with_options(options).build(&program);
    let (code, map) = output_with_map(ret, source_map);
    Ok(TranspileOutput {
        code,
        map: map.map(|map| SharedSourceMap::from_sourcemap(map.into_owned())),
    })
}

/// Transpile one script to ESM without injecting compiler runtime imports.
/// Hooks and standalone scripts share an entry when all output options match.
pub fn transpile_typescript(
    path: &str,
    source: &str,
    minify: bool,
    source_map: SourceMapMode,
    literals: &'static [LiteralRule],
) -> Result<TranspileResult, TypescriptError> {
    let source_hash: [u8; 32] = Sha256::digest(source.as_bytes()).into();
    let key = (path.to_owned(), source_hash, minify, source_map, literals);
    let cache = cache_shard(&source_hash);
    let (cached, _evicted) = cache.lock().expect("typescript cache lock").get(&key);
    if let Some(result) = cached {
        return Ok(result.as_ref().clone());
    }
    let source_type = SourceType::from_path(path).unwrap_or_else(|_| {
        if path.ends_with(".ts") || path.ends_with(".tsx") {
            SourceType::ts()
        } else {
            SourceType::mjs()
        }
    });

    let mut compiler = SalpTsCompiler {
        literals,
        minify,
        source_map,
        output: TranspileResult::default(),
        errors: Diagnostics::default(),
    };
    compiler.compile(source, source_type, Path::new(path));

    // Oxc can recover enough to emit partial code after a parse error.  That
    // is useful to editor tooling, but a build must never silently ship it.
    if !compiler.errors.is_empty() {
        let msg = compiler
            .errors
            .iter()
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(TypescriptError(msg));
    }
    let TranspileResult { mut code, map } = compiler.output;
    if source_map == SourceMapMode::External {
        if let Some(name) = Path::new(path)
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| {
                let stem = n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n);
                format!("{stem}.js.map")
            })
        {
            code.push_str("\n//# sourceMappingURL=");
            code.push_str(&name);
        }
    }

    let result = Arc::new(TranspileResult { code, map });
    let _evicted = cache
        .lock()
        .expect("typescript cache lock")
        .insert(key, Arc::clone(&result));
    Ok(result.as_ref().clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_types() {
        let out = transpile_typescript(
            "foo.ts",
            "const x: number = 1;\nexport { x };\n",
            false,
            SourceMapMode::Off,
            &[],
        )
        .unwrap();
        assert!(out.code.contains('x'));
        assert!(!out.code.contains(": number"));
        assert!(out.map.is_none());
    }

    #[test]
    fn emits_external_map_in_development_default() {
        let out = transpile_typescript(
            "foo.ts",
            "export const x: number = 1;\n",
            false,
            SourceMapMode::External,
            &[],
        )
        .unwrap();
        assert!(out.code.contains("sourceMappingURL=foo.js.map"));
        assert!(out.map.is_some());
    }

    #[test]
    fn rejects_syntax_errors_even_when_codegen_recovers() {
        let err = transpile_typescript(
            "broken.ts",
            "export const value: = ;",
            false,
            SourceMapMode::Off,
            &[],
        )
        .unwrap_err();
        assert!(!err.0.is_empty());
    }

    #[test]
    fn rejects_parameter_decorators() {
        let source = "class Shop { sell(@log item: string) {} }";
        let error =
            transpile_typescript("shop.ts", source, false, SourceMapMode::Off, &[]).unwrap_err();
        assert!(error.0.contains("Decorators are not valid here"));
    }

    #[test]
    fn source_map_options_have_documented_defaults() {
        let enabled = serde_json::Value::Bool(true);
        let inline = serde_json::Value::String("inline".into());
        let disabled = serde_json::Value::Bool(false);
        assert_eq!(
            SourceMapMode::from_option(&enabled, false),
            SourceMapMode::External
        );
        assert_eq!(
            SourceMapMode::from_option(&inline, false),
            SourceMapMode::Inline
        );
        assert_eq!(
            SourceMapMode::from_option(&disabled, true),
            SourceMapMode::Off
        );
        assert_eq!(
            SourceMapMode::from_option(&serde_json::Value::Null, true),
            SourceMapMode::External
        );
    }

    #[test]
    fn transpiled_modules_do_not_import_oxc_runtime_helpers() {
        let out = transpile_typescript(
            "components.ts",
            "export const component = { value: 1 };\n",
            false,
            SourceMapMode::Off,
            &[],
        )
        .unwrap();
        assert!(!out.code.contains("@oxc-project/runtime"));
    }

    #[test]
    fn standalone_transpilation_preserves_object_spread_without_runtime_import() {
        let out = transpile_typescript(
            "spread.ts",
            "export const copy = (value: object) => ({ ...value, extra: 1 });",
            false,
            SourceMapMode::Off,
            &[],
        )
        .unwrap();
        assert!(!out.code.contains("@oxc-project/runtime"), "{}", out.code);
        assert!(out.code.contains("...value"), "{}", out.code);
    }

    #[test]
    fn cached_scripts_keep_their_source_map_mode_and_content() {
        let path = "cache-hit.ts";
        let source = "export const x: number = 1;\n";
        for mode in [
            SourceMapMode::Off,
            SourceMapMode::External,
            SourceMapMode::Inline,
        ] {
            for minify in [false, true] {
                let first = transpile_typescript(path, source, minify, mode, &[]).unwrap();
                let second = transpile_typescript(path, source, minify, mode, &[]).unwrap();
                assert_eq!(first.code, second.code);
                assert_eq!(first.code.contains("x = 1"), !minify);
                assert_eq!(first.map, second.map);
                assert_eq!(first.map.is_some(), mode == SourceMapMode::External);
                assert_eq!(
                    first.code.contains("sourceMappingURL=data:"),
                    mode == SourceMapMode::Inline
                );
                assert_eq!(
                    first.code.contains("sourceMappingURL=cache-hit.js.map"),
                    mode == SourceMapMode::External
                );
            }
        }
        let changed =
            transpile_typescript(path, "export const x = 2;", false, SourceMapMode::Off, &[])
                .unwrap();
        assert!(changed.code.contains('2'));
    }

    #[test]
    fn cache_shards_stay_bounded_and_keep_recently_used_entries() {
        let key = |index: usize| -> CacheKey {
            (index.to_string(), [0; 32], false, SourceMapMode::Off, &[])
        };
        let result = || {
            Arc::new(TranspileResult {
                code: String::new(),
                map: None,
            })
        };
        let mut cache = TypeScriptCache::default();
        let _ = cache.insert(key(0), result());
        for index in 1..100 {
            let _ = cache.insert(key(index), result());
            assert!(cache.recent.len() + cache.older.len() <= 2 * GENERATION_CAPACITY);
            // Reading the first entry every round keeps it cached.
            assert!(cache.get(&key(0)).0.is_some(), "evicted at {index}");
        }
        assert!(cache.get(&key(1)).0.is_none());
        assert!(cache.get(&key(99)).0.is_some());
    }
}
