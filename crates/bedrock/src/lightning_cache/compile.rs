//! The authoring side of the lightning cache: declarations as written,
//! their validation, and the compiler that turns them into the rules and
//! automata hosts read. Runs in the bundle compiler and in tests.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::*;
use salp_json::pointer_automaton::{PointerNfa, PointerRule};

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LightningInstruction {
    pub cache_key: String,
    #[serde(default)]
    pub path: LightningPath,
    #[serde(default)]
    pub source: LightningSource,
    /// Which strings of the file the rule reads: `path` (the default with a
    /// `path`), `file` or `embedded`. Required for a command rule without
    /// a path.
    #[serde(default, rename = "in")]
    pub host: Option<LightningHost>,
    #[serde(default = "default_select")]
    pub select: String,
    #[serde(default, rename = "where")]
    pub predicates: BTreeMap<String, Predicate>,
    #[serde(default)]
    pub transform: Vec<Transform>,
    #[serde(default)]
    pub filter: Option<Vec<String>>,
    #[serde(default)]
    pub scalars_only: bool,
    #[serde(default)]
    pub strings_only: bool,
    /// Structural Oxc match for [`LightningSource::ScriptQuery`].
    #[serde(default, rename = "match")]
    pub match_query: Option<crate::script_query::ScriptMatch>,
    /// `characters` indexes each non-whitespace character of a string.
    /// `value` indexes the string or object key the path already selects.
    #[serde(default)]
    pub collect: Collect,
    /// JSON Schema keywords copied from the object next to an indexed key.
    /// Each value is a pointer relative to that object, such as `values` or
    /// `range/0`. A keyword is omitted when the pointer is missing or the
    /// wrong shape.
    #[serde(default)]
    pub value_schema: BTreeMap<String, String>,
    /// These values pick one element of the array record that this cache
    /// key names from the same object, such as a spawn egg's `texture_index`
    /// into its item texture's `textures`.
    #[serde(default)]
    pub index_of: Option<String>,
}
impl Default for LightningInstruction {
    #[inline]
    fn default() -> Self {
        Self {
            cache_key: String::new(),
            path: LightningPath::None,
            source: LightningSource::Json,
            host: None,
            select: default_select(),
            predicates: BTreeMap::new(),
            transform: Vec::new(),
            filter: None,
            scalars_only: false,
            strings_only: false,
            match_query: None,
            collect: Collect::Value,
            value_schema: BTreeMap::new(),
            index_of: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Collect {
    #[default]
    Value,
    Characters,
}
#[inline]
pub(super) fn default_select() -> String {
    "value".into()
}

impl LightningInstruction {
    /// `in` as written, or `path` with a path; a source with one host needs
    /// no `in`, and a command rule without a path must say which strings.
    #[inline]
    pub(crate) fn resolved_host(&self) -> Result<LightningHost, String> {
        if let Some(host) = self.host {
            return Ok(host);
        }
        if !self.path.is_empty() {
            return Ok(LightningHost::Path);
        }
        match self.source {
            LightningSource::Json => Err("json.values requires path".into()),
            LightningSource::Nbt => Err("nbt.values requires path".into()),
            LightningSource::Lang | LightningSource::ScriptQuery => Ok(LightningHost::File),
            LightningSource::Commands => {
                Err("mcfunction.arguments without a path needs `in`: `file` or `embedded`".into())
            }
            LightningSource::MolangVariables | LightningSource::MolangRedirectedVariables => {
                Ok(LightningHost::Embedded)
            }
        }
    }
}

/// Check that each rule's `in` fits `file_type`, whose files have
/// `extensions`: `file` needs files in the source's language, `embedded` a
/// file type that declares strings in it.
#[inline]
pub(crate) fn check_hosts(
    instructions: &[LightningInstruction],
    file_type: &str,
    extensions: &[String],
    catalog: &crate::BedrockCatalog,
) -> Result<(), String> {
    let all = |test: &dyn Fn(&str) -> bool| {
        !extensions.is_empty() && extensions.iter().all(|extension| test(extension))
    };
    let script = all(&|extension| crate::project_index::is_script_path(extension));
    for (index, instruction) in instructions.iter().enumerate() {
        let host = instruction.resolved_host()?;
        let fits = match (instruction.source, host) {
            (_, LightningHost::Path) => true,
            (LightningSource::Commands, LightningHost::File) => {
                all(&|extension| extension == ".mcfunction")
            }
            (LightningSource::Lang, LightningHost::File) => all(&|extension| extension == ".lang"),
            (LightningSource::ScriptQuery, LightningHost::File) => script,
            (LightningSource::Commands, LightningHost::Embedded) if script => {
                crate::script_query::bundled_script_command_embedding().is_some()
            }
            (LightningSource::Commands, LightningHost::Embedded) => catalog
                .embedded_languages(file_type)
                .map_err(|error| error.to_string())?
                .rules()
                .iter()
                .any(|rule| matches!(rule, salp_bedrock_catalog::EmbeddedRule::Mcfunction { .. })),
            (
                LightningSource::MolangVariables | LightningSource::MolangRedirectedVariables,
                LightningHost::Embedded,
            ) => catalog
                .embedded_languages(file_type)
                .map_err(|error| error.to_string())?
                .rules()
                .iter()
                .any(|rule| matches!(rule, salp_bedrock_catalog::EmbeddedRule::Molang { .. })),
            _ => false,
        };
        if !fits {
            return Err(format!(
                "instruction {index} ({}): {file_type} files hold no {} for `in: {}`",
                instruction.cache_key,
                instruction.source.name(),
                host.name()
            ));
        }
    }
    Ok(())
}

impl LightningHost {
    #[inline]
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Path => "path",
            Self::File => "file",
            Self::Embedded => "embedded",
        }
    }
}

impl LightningSource {
    #[inline]
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Json => "json.values",
            Self::Lang => "lang.entries",
            Self::Commands => "mcfunction.arguments",
            Self::ScriptQuery => "script.query",
            Self::MolangVariables => "molang.variables",
            Self::MolangRedirectedVariables => "molang.redirectedVariables",
            Self::Nbt => "nbt.values",
        }
    }
}

impl Field {
    #[inline]
    fn named(name: &str) -> Option<Self> {
        Some(match name {
            "value" => Self::Value,
            "json" => Self::Json,
            "key" => Self::Key,
            "role" => Self::Role,
            "isDefinition" => Self::IsDefinition,
            "subject" => Self::Subject,
            _ => return None,
        })
    }
}

impl LightningInstruction {
    /// Validate authoring errors before compiling an instruction document.
    #[inline]
    fn validate(&self) -> Result<(), String> {
        let fields: &[&str] = match self.source {
            LightningSource::Json if self.select == "json" => &["json"],
            LightningSource::Json | LightningSource::Nbt => &["value"],
            LightningSource::Lang => &["key", "value"],
            LightningSource::Commands => &["role", "value", "isDefinition"],
            LightningSource::MolangVariables => &["value", "isDefinition"],
            LightningSource::MolangRedirectedVariables => &["value", "subject", "isDefinition"],
            // Selected AST path becomes the virtual `value` field for where/filter.
            LightningSource::ScriptQuery => &["value"],
        };
        if self.cache_key.is_empty() {
            return Err("cacheKey cannot be empty".into());
        }
        if self.source == LightningSource::ScriptQuery {
            if self.select.trim().is_empty() {
                return Err("script.query requires a nonempty select path".into());
            }
            let Some(pattern) = &self.match_query else {
                return Err("script.query requires match".into());
            };
            crate::script_query::validate_query(pattern, &self.select)?;
        } else if !fields.contains(&self.select.as_str()) {
            return Err(format!("invalid select field {}", self.select));
        }
        let host = self.resolved_host()?;
        let source = self.source.name();
        let hosts: &[LightningHost] = match self.source {
            LightningSource::Json | LightningSource::Nbt => &[LightningHost::Path],
            LightningSource::Lang | LightningSource::ScriptQuery => &[LightningHost::File],
            LightningSource::Commands => &[
                LightningHost::Path,
                LightningHost::File,
                LightningHost::Embedded,
            ],
            LightningSource::MolangVariables | LightningSource::MolangRedirectedVariables => {
                &[LightningHost::Embedded]
            }
        };
        if !hosts.contains(&host) {
            return Err(format!("{source} cannot read `in: {}`", host.name()));
        }
        if host == LightningHost::Path && self.path.is_empty() {
            return Err(format!("{source} with `in: path` requires path"));
        }
        if host != LightningHost::Path && !self.path.is_empty() {
            return Err(format!(
                "`in: {}` reads no JSON paths; remove path",
                host.name()
            ));
        }
        if self.source != LightningSource::ScriptQuery && self.match_query.is_some() {
            return Err("match is only valid with script.query".into());
        }
        for (field, predicate) in &self.predicates {
            if !fields.contains(&field.as_str()) {
                return Err(format!("invalid predicate field {field}"));
            }
            if field == "role"
                && predicate.equals.as_deref().is_some_and(|role| {
                    !matches!(
                        role,
                        "functionReference"
                            | "lootTableReference"
                            | "structureReference"
                            | "entityTag"
                            | "scoreboardObjective"
                            | "entityEvent"
                            | "structure"
                    )
                })
            {
                return Err("unknown command operand role".into());
            }
            if predicate.is_empty() {
                return Err(format!("empty predicate for {field}"));
            }
        }
        for transform in &self.transform {
            match transform {
                Transform::WithExtension {
                    extensions,
                    fallback,
                } if extensions.is_empty()
                    || !extensions.contains(fallback)
                    || extensions.iter().any(|extension| {
                        !extension.starts_with('.')
                            || extension.len() < 2
                            || extension.contains('/')
                    }) =>
                {
                    return Err(
                        "withExtension needs extensions and a fallback from that list".into(),
                    )
                }
                Transform::Replace { from, .. } if from.is_empty() => {
                    return Err("replace needs a nonempty from".into())
                }
                Transform::TruncateAt { value } if value.is_empty() => {
                    return Err("truncateAt needs a nonempty value".into())
                }
                Transform::TextAfter { value } if value.is_empty() => {
                    return Err("textAfter needs a nonempty value".into())
                }
                Transform::ResolveScriptImport if self.source != LightningSource::ScriptQuery => {
                    return Err("resolveScriptImport is only valid with script.query".into())
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// Every lightning file's compiled instructions, by file name, as one
/// artifact: the magic, the header's length, the JSON header, then each
/// automaton 4-byte aligned, read in place.
#[inline]
pub(crate) fn encode_lightning(files: &BTreeMap<String, CompiledLightningInstructions>) -> Vec<u8> {
    let mut blobs = Vec::new();
    let mut put = |bytes: &[u8]| {
        let start = blobs.len() as u32;
        blobs.extend_from_slice(bytes);
        let end = blobs.len() as u32;
        blobs.resize(blobs.len().div_ceil(4) * 4, 0);
        (start, end)
    };
    let header: BTreeMap<&str, StoredLightning> = files
        .iter()
        .map(|(name, file)| {
            (
                name.as_str(),
                StoredLightning {
                    keys: file.keys.to_vec(),
                    rules: file.rules.to_vec(),
                    queries: file.queries.clone(),
                    paths: put(&file.paths),
                },
            )
        })
        .collect();
    let header = serde_json::to_vec(&header).expect("lightning rules serialize");
    let mut bytes = LIGHTNING_MAGIC.to_vec();
    bytes.extend((header.len() as u32).to_le_bytes());
    bytes.extend(header);
    bytes.resize(bytes.len().div_ceil(4) * 4, 0);
    bytes.extend(blobs);
    bytes
}

/// The only cache authoring/compilation entry point, used by resource loading and tests.
#[inline]
pub(crate) fn compile_lightning_file(
    path: &str,
    text: &str,
) -> Result<CompiledLightningInstructions, crate::BedrockSchemaError> {
    let compile = || -> Result<CompiledLightningInstructions, String> {
        if !path.ends_with(".json") {
            return Err("expected a declarative JSON cache file".into());
        }
        let instructions = serde_json::from_str(text).map_err(|error| error.to_string())?;
        CompiledLightningInstructions::new(instructions)
    };
    compile().map_err(|error| crate::BedrockSchemaError::Data(format!("{path}: {error}")))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(untagged)]
pub enum LightningPath {
    One(String),
    Many(Vec<String>),
    Templates(PathTemplates),
    #[default]
    None,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PathTemplates {
    pub templates: Vec<String>,
    pub bindings: BTreeMap<String, Vec<String>>,
}
impl LightningPath {
    #[inline]
    fn is_empty(&self) -> bool {
        match self {
            Self::One(_) => false,
            Self::Many(paths) => paths.is_empty(),
            Self::Templates(paths) => paths.templates.is_empty(),
            Self::None => true,
        }
    }
    #[inline]
    pub(crate) fn expanded(&self) -> Result<Vec<String>, String> {
        match self {
            Self::One(path) => {
                validate_path(path)?;
                Ok(vec![path.clone()])
            }
            Self::Many(paths) => {
                for path in paths {
                    validate_path(path)?;
                }
                Ok(paths.clone())
            }
            Self::None => Ok(Vec::new()),
            Self::Templates(template) => {
                if template.templates.is_empty() || template.bindings.is_empty() {
                    return Err("path templates need templates and bindings".into());
                }
                for path in &template.templates {
                    validate_path(path)?;
                }
                let mut paths = template.templates.clone();
                for (name, values) in &template.bindings {
                    let placeholder = format!("{{{name}}}");
                    if name.is_empty()
                        || name.contains(['{', '}'])
                        || values.is_empty()
                        || values.iter().any(|value| {
                            value.contains(['{', '}']) || validate_path(value).is_err()
                        })
                        || !paths.iter().any(|path| path.contains(&placeholder))
                    {
                        return Err(format!("invalid or unused path binding {name}"));
                    }
                    paths = paths
                        .into_iter()
                        .flat_map(|path| {
                            if path.contains(&placeholder) {
                                values
                                    .iter()
                                    .map(|value| path.replace(&placeholder, value))
                                    .collect()
                            } else {
                                vec![path]
                            }
                        })
                        .collect();
                }
                if paths.iter().any(|path| path.contains(['{', '}'])) {
                    return Err("unbound path template placeholder".into());
                }
                for path in &paths {
                    validate_path(path)?;
                }
                Ok(paths)
            }
        }
    }
}
#[inline]
fn validate_path(path: &str) -> Result<(), String> {
    if path.split('/').any(|segment| segment.trim().is_empty()) {
        return Err("lightning paths must have nonempty segments".into());
    }
    Ok(())
}

/// The declarations of the source file `lightningCache/<file_name>`, as
/// authored. Hosts read the compiled rules; the bundle compiler and tests
/// read these.
#[inline]
pub(crate) fn load_lightning_instructions(file_name: &str) -> Option<Vec<LightningInstruction>> {
    let name = file_name
        .strip_prefix("bedrock/lightningCache/")
        .unwrap_or(file_name);
    let text = salp_bedrock_data::BedrockDataHandle::current()
        .ok()?
        .text(&format!("bedrock/lightningCache/{name}"))
        .ok()?;
    serde_json::from_str(&text).ok()
}

/// Lightning paths as a path graph: `/`-separated segments, `*` for any key
/// or index, `**` for any number of them, `$` for the document itself.
#[derive(Default)]
pub(super) struct LightningPaths {
    nfa: PointerNfa,
    start: Option<u32>,
}

impl LightningPaths {
    #[inline]
    pub(super) fn insert(&mut self, path: &str, rule: PointerRule) {
        let nfa = &mut self.nfa;
        let start = *self.start.get_or_insert_with(|| nfa.state());
        let mut at = start;
        if path != "$" {
            for segment in path.split('/').filter(|segment| !segment.is_empty()) {
                let next = nfa.state();
                match segment {
                    "*" => nfa.wildcard(at, next),
                    // Zero segments, or any key or index and again.
                    "**" => {
                        nfa.empty(at, next);
                        nfa.wildcard(next, next);
                    }
                    // An array index is its decimal key.
                    segment => nfa.literal(at, segment, next),
                }
                at = next;
            }
        }
        nfa.accept(at, rule);
    }

    /// The deterministic automaton; each place keeps every rule that reaches
    /// it, in instruction order.
    #[inline]
    pub(super) fn compile(mut self) -> Result<Box<[u8]>, String> {
        let start = *self.start.get_or_insert_with(|| self.nfa.state());
        Ok(self
            .nfa
            .compile(start, |rules| Ok(rules.to_vec()))?
            .into_boxed_slice())
    }
}

impl Predicate {
    #[inline]
    fn is_empty(&self) -> bool {
        self.equals.is_none()
            && self.starts_with.is_none()
            && self.ends_with.is_none()
            && self.contains.is_none()
            && self.not_starts_with.is_empty()
    }
}

impl LightningRule {
    /// The rule `instruction` compiles to, its cache key numbered by `key`.
    #[inline]
    fn compile(instruction: &LightningInstruction, key: u32) -> Self {
        let field = |name: &str| Field::named(name).expect("validated field");
        let mut flags = 0;
        for (set, flag) in [
            (instruction.scalars_only, flags::SCALARS_ONLY),
            (instruction.strings_only, flags::STRINGS_ONLY),
            (
                instruction.collect == Collect::Characters,
                flags::CHARACTERS,
            ),
        ] {
            if set {
                flags |= flag;
            }
        }
        Self {
            key,
            source: instruction.source,
            host: instruction.resolved_host().expect("validated host"),
            // A script query's selector already ran: its records hold `value`.
            select: if instruction.source == LightningSource::ScriptQuery {
                Field::Value
            } else {
                field(&instruction.select)
            },
            predicates: instruction
                .predicates
                .iter()
                .map(|(name, predicate)| (field(name), predicate.clone()))
                .collect(),
            transform: instruction.transform.clone(),
            filter: instruction.filter.clone().unwrap_or_default(),
            flags,
            value_schema: instruction.value_schema.clone(),
        }
    }
}

impl CompiledLightningInstructions {
    /// Validate `instructions` and compile them.
    #[inline]
    pub(crate) fn new(instructions: Vec<LightningInstruction>) -> Result<Self, String> {
        if instructions.len() > usize::from(PointerRule::MAX) {
            return Err(format!(
                "{} instructions; at most {}",
                instructions.len(),
                PointerRule::MAX
            ));
        }
        let mut paths = LightningPaths::default();
        for (index, instruction) in instructions.iter().enumerate() {
            instruction.validate().map_err(|error| {
                format!("instruction {index} ({}): {error}", instruction.cache_key)
            })?;
            if let Some(of) = &instruction.index_of {
                if !instructions.iter().any(|other| other.cache_key == *of) {
                    return Err(format!(
                        "instruction {index} ({}): indexOf names no cache key {of}",
                        instruction.cache_key
                    ));
                }
            }
            for path in instruction.path.expanded().map_err(|error| {
                format!("instruction {index} ({}): {error}", instruction.cache_key)
            })? {
                paths.insert(&path, index as PointerRule);
            }
        }
        let mut keys: Vec<&str> = instructions
            .iter()
            .map(|instruction| instruction.cache_key.as_str())
            .collect();
        keys.sort_unstable();
        keys.dedup();
        let rules = instructions
            .iter()
            .map(|instruction| {
                let key = keys
                    .binary_search(&instruction.cache_key.as_str())
                    .expect("every key was collected");
                LightningRule::compile(instruction, key as u32)
            })
            .collect();
        let queries = instructions
            .iter()
            .enumerate()
            .filter(|(_, instruction)| instruction.source == LightningSource::ScriptQuery)
            .map(|(index, instruction)| {
                (
                    index as u32,
                    instruction.match_query.clone().expect("validated match"),
                    instruction.select.clone(),
                )
            })
            .collect();
        Self::assemble(
            rules,
            keys.into_iter().map(Box::from).collect(),
            paths.compile()?.into_vec().into(),
            queries,
        )
    }
}
