//! Presentation-independent mcfunction syntax, spans, and formatting.

use salp_fs::normalize_slashes;

use crate::tokenize::Token;
use crate::{CommandAst, NodeId, SyntaxKind};
use std::borrow::Cow;
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandLine {
    pub byte_range: std::ops::Range<usize>,
    pub command_range: std::ops::Range<usize>,
    pub trimmed_start: usize,
    pub syntax: NodeId,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McfunctionSymbol {
    pub command_range: std::ops::Range<usize>,
    pub selection_range: std::ops::Range<usize>,
}

/// Inclusive source line span of a consecutive comment block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommentBlock {
    pub start_line: u32,
    pub end_line: u32,
}

/// Version-bound analysis for one mcfunction document.
///
/// Function-reference discovery, symbols and folding are computed once and
/// reused by all language-service requests for the document version.
#[derive(Debug, Clone)]
pub struct CommandDocument {
    ast: CommandAst,
    lines: Vec<CommandLine>,
    references: OnceLock<Vec<FunctionReference>>,
    arguments: OnceLock<Vec<CommandOperand>>,
    symbol_spans: OnceLock<Vec<McfunctionSymbol>>,
    folding: OnceLock<Vec<CommentBlock>>,
}

// Lazy projections are derived from source and must not change document
// equality after a feature request initializes a cache (including in Salsa).
impl PartialEq for CommandDocument {
    fn eq(&self, other: &Self) -> bool {
        self.ast.revision() == other.ast.revision()
    }
}
impl Eq for CommandDocument {}

impl CommandDocument {
    pub fn new(source: &str) -> Self {
        Self::parse(Arc::<str>::from(source))
    }

    pub fn parse(source: impl Into<salp_syntax::Revision>) -> Self {
        Self::from_ast(CommandAst::parse(source))
    }

    /// This document with `change` applied, splicing only the edited line
    /// ([`CommandAst::reparse`]); `None` asks for a full parse.
    pub fn reparse(
        &self,
        source: impl Into<salp_syntax::Revision>,
        change: salp_syntax::TextChange,
    ) -> Option<Self> {
        let source = source.into();
        let byte_delta = source.len() as i64 - self.ast.revision().len() as i64;
        let ast = self.ast.reparse(source, change)?;
        let node_delta = (ast.node_count() as u32).wrapping_sub(self.ast.node_count() as u32);
        // The edited line is rebuilt; earlier lines are kept and later ones
        // shift their ranges and syntax ids.
        let edited = self
            .lines
            .partition_point(|line| line.byte_range.end < change.start as usize);
        let shift = |value: usize, delta: i64| (value as i64 + delta) as usize;
        let mut lines = Vec::with_capacity(self.lines.len());
        lines.extend_from_slice(&self.lines[..edited]);
        lines.push(Self::line_record(&ast, self.lines.get(edited)?.syntax));
        lines.extend(self.lines[edited + 1..].iter().map(|line| CommandLine {
            byte_range: shift(line.byte_range.start, byte_delta)
                ..shift(line.byte_range.end, byte_delta),
            command_range: shift(line.command_range.start, byte_delta)
                ..shift(line.command_range.end, byte_delta),
            trimmed_start: line.trimmed_start,
            syntax: line.syntax.shifted(node_delta),
        }));
        Some(Self::with_lines(ast, lines))
    }

    fn line_record(ast: &CommandAst, syntax: NodeId) -> CommandLine {
        let byte_range = ast.node(syntax).range();
        // A line holds a command, a comment or both, behind its indentation.
        let mut children = ast.children(syntax).map(|id| ast.node(id));
        let first = children.next();
        let trimmed_start = first.map_or(byte_range.len(), |node| {
            node.range().start - byte_range.start
        });
        let command_end = first
            .into_iter()
            .chain(children)
            .find(|node| node.kind == SyntaxKind::Comment)
            .map_or(byte_range.end, |node| node.range().start);
        CommandLine {
            command_range: byte_range.start..command_end,
            byte_range,
            trimmed_start,
            syntax,
        }
    }

    #[cfg(test)]
    pub(crate) fn from_parts_for_test(ast: CommandAst) -> Self {
        Self::from_ast(ast)
    }

    fn from_ast(ast: CommandAst) -> Self {
        let breaks = memchr::memchr_iter(b'\n', ast.source().as_bytes()).count();
        let mut lines = Vec::with_capacity(breaks + 1);
        lines.extend(
            ast.children(ast.root())
                .map(|syntax| Self::line_record(&ast, syntax)),
        );
        Self::with_lines(ast, lines)
    }

    fn with_lines(ast: CommandAst, lines: Vec<CommandLine>) -> Self {
        Self {
            ast,
            lines,
            references: OnceLock::new(),
            arguments: OnceLock::new(),
            symbol_spans: OnceLock::new(),
            folding: OnceLock::new(),
        }
    }

    pub fn ast(&self) -> &CommandAst {
        &self.ast
    }
    pub fn source(&self) -> &str {
        self.ast.source()
    }
    pub fn arguments(&self) -> &[CommandOperand] {
        self.arguments
            .get_or_init(|| arguments_from_ast(self, false))
    }
    /// The arguments of a command a script puts together, where one word can
    /// stand for a value of several words that only the running script knows.
    pub fn arguments_around_unknown(&self) -> Vec<CommandOperand> {
        arguments_from_ast(self, true)
    }
    pub fn lines(&self) -> &[CommandLine] {
        &self.lines
    }

    /// Cheap borrowed argument views. Source text is never copied into a
    /// retained per-line token array; the AST is the sole syntax authority.
    pub fn tokens(&self, line: &CommandLine) -> Vec<Token<'_>> {
        let mut out = Vec::new();
        self.tokens_into(line, &mut out);
        out
    }
    /// Reuse request-local view storage when visiting many retained lines.
    pub fn tokens_into<'a>(&'a self, line: &CommandLine, out: &mut Vec<Token<'a>>) {
        out.clear();
        out.extend(self.token_views(line));
    }
    pub fn token_views(&self, line: &CommandLine) -> crate::command::CommandTokens<'_, '_> {
        self.ast.command_tokens(
            self.ast.child(line.syntax, SyntaxKind::Command),
            line.byte_range.start + line.trimmed_start,
        )
    }
    fn terminal_command(&self, line: &CommandLine) -> Option<NodeId> {
        let mut command = self.ast.child(line.syntax, SyntaxKind::Command)?;
        while let Some(nested) = self.ast.child(command, SyntaxKind::Command) {
            command = nested;
        }
        Some(command)
    }
    pub fn line<'a>(&self, source: &'a str, line: u32) -> Option<&'a str> {
        self.lines
            .get(line as usize)
            .and_then(|entry| source.get(entry.byte_range.clone()))
    }
    /// Statically named Bedrock identifiers in command argument slots and
    /// selector fields. Byte offsets are relative to the whole command source.
    pub fn visit_identifiers(
        &self,
        mut visit: impl FnMut(&'static str, &str, std::ops::Range<usize>),
    ) {
        for reference in self.function_references() {
            visit("function", &reference.name, reference.range.clone());
        }
        let mut emit = |kind, mut range: std::ops::Range<usize>| {
            let raw = &self.source()[range.clone()];
            let value = if let Some(value) = raw.strip_prefix('"').and_then(|v| v.strip_suffix('"'))
            {
                range.start += 1;
                range.end -= 1;
                value
            } else {
                raw
            };
            if !value.is_empty() {
                visit(kind, value, range);
            }
        };
        for (command, _) in self
            .ast
            .nodes()
            .filter(|(_, n)| n.kind == SyntaxKind::Command)
        {
            let mut children = self.ast.children(command);
            let Some(head) = children.next() else {
                continue;
            };
            let name = crate::command_name(self.ast.text(head));
            let mut previous = "";
            for (i, id) in children.enumerate() {
                let arg = self.ast.node(id);
                if arg.kind == SyntaxKind::Command || i >= message_after(name) {
                    break;
                }
                let word = self.ast.text(id);
                let kind = match (name, i) {
                    ("summon", 0) => Some("entity"),
                    ("ride", 2) if matches!(previous, "summon_rider" | "summon_ride") => {
                        Some("entity")
                    }
                    ("give" | "clear", 1) => Some("item"),
                    ("setblock" | "testforblock", 3) | ("fill", 6) => Some("block"),
                    ("particle", 0) => Some("particle"),
                    ("playsound", 0) | ("stopsound", 1) => Some("soundDefinition"),
                    ("playanimation", 1) => Some("clientAnimation"),
                    _ => None,
                };
                if let Some(kind) = kind {
                    let mut range = arg.range();
                    if kind == "block" {
                        if let Some(end) = word.find('[') {
                            range.end = range.start + end;
                        }
                    }
                    emit(kind, range);
                }
                if arg.kind == SyntaxKind::Selector {
                    let Some(list) = self
                        .ast
                        .view()
                        .value_at(arg.range().start)
                        .and_then(|selector| selector.child(SyntaxKind::List))
                    else {
                        continue;
                    };
                    for field in list.fields() {
                        let Some((key, _, value)) = field.assignment() else {
                            continue;
                        };
                        match key.text() {
                            "type" => {
                                let mut range = value.range();
                                range.start += usize::from(value.text().starts_with('!'));
                                emit("entity", range);
                            }
                            "hasitem" => {
                                let mut item = |map: crate::command::SyntaxNodeRef<'_>| {
                                    for field in map.fields() {
                                        if let Some((key, _, id)) = field.assignment() {
                                            if key.text() == "item" {
                                                emit("item", id.range());
                                            }
                                        }
                                    }
                                };
                                if value.kind() == SyntaxKind::Map {
                                    item(value);
                                } else {
                                    for map in value.fields().filter_map(|field| field.value()) {
                                        item(map);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                previous = word;
            }
        }
    }

    pub fn function_references(&self) -> &[FunctionReference] {
        self.references.get_or_init(|| {
            self.arguments()
                .iter()
                .filter(|argument| argument.role == "functionReference")
                .map(|argument| FunctionReference {
                    name: argument.value.clone(),
                    range: argument.range.clone(),
                    line: argument.line,
                })
                .collect()
        })
    }
    pub fn function_reference_at(&self, offset: usize) -> Option<FunctionReference> {
        self.function_references()
            .iter()
            .find(|reference| offset >= reference.range.start && offset <= reference.range.end)
            .cloned()
    }
    pub fn symbol_spans(&self) -> &[McfunctionSymbol] {
        self.symbol_spans
            .get_or_init(|| symbol_spans_from_ast(self))
    }
    pub fn comment_blocks(&self) -> &[CommentBlock] {
        self.folding.get_or_init(|| folding_from_lines(&self.lines))
    }
    /// The source without spaces and tabs at line ends and with `\n` breaks.
    pub fn formatted(&self) -> String {
        format_document_source(self.source(), &self.lines)
    }
}

/// Semantic command operands with exact source byte spans.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CommandOperand {
    pub role: &'static str,
    /// Whether this operand introduces a tag, scoreboard objective or structure. Uses and
    /// removals stay indexed, but must not populate the known-name catalogs.
    pub is_definition: bool,
    pub value: Arc<str>,
    pub range: std::ops::Range<usize>,
    pub line: u32,
}

fn arguments_from_ast(document: &CommandDocument, unknown_words: bool) -> Vec<CommandOperand> {
    let mut result = Vec::new();
    let mut tokens = Vec::new();
    for (line, indexed) in document.lines().iter().enumerate() {
        let Some(command) = document.terminal_command(indexed) else {
            continue;
        };
        let base = indexed.byte_range.start + indexed.trimmed_start;
        let mut views = document.ast.command_tokens(Some(command), base);
        let Some(head) = views.next() else {
            continue;
        };
        let command_name = crate::command_name(head.word);
        if !matches!(
            command_name,
            "function"
                | "schedule"
                | "tag"
                | "scoreboard"
                | "event"
                | "summon"
                | "ride"
                | "loot"
                | "structure"
        ) {
            continue;
        }
        tokens.clear();
        tokens.push(head);
        tokens.extend(views);
        let mut emit = |offset: usize, role, is_definition| {
            if let Some(token) = tokens.get(offset) {
                if token.word.is_empty() {
                    return;
                }
                let decoded = if token.word.starts_with('"') {
                    salp_syntax::decode_string_literal(token.word)
                } else {
                    None
                };
                let value = decoded.as_deref().unwrap_or(token.word);
                let value = if role == "functionReference" {
                    Arc::from(normalized_function_name(value))
                } else {
                    Arc::from(value)
                };
                let operand = CommandOperand {
                    role,
                    is_definition,
                    value,
                    range: base + token.start..base + token.end,
                    line: line as u32,
                };
                // `hut` and `mystructure:hut` are one structure.
                let other_name = (role == "structure" && is_definition)
                    .then(|| structure_alias(&operand.value))
                    .flatten();
                result.extend(other_name.map(|value| CommandOperand {
                    value,
                    ..operand.clone()
                }));
                result.push(operand);
            }
        };
        let word = |offset: usize| tokens.get(offset).map(|token: &Token| token.word);
        let choice = |offset| {
            word(offset)
                .map(|word| salp_syntax::decode_string_literal(word).unwrap_or_else(|| word.into()))
        };
        let last = tokens.len() - 1;
        match command_name {
            "function" => emit(1, "functionReference", false),
            "schedule" => match (
                choice(1).as_deref(),
                choice(2).as_deref(),
                choice(3).as_deref(),
            ) {
                // schedule clear <function>
                (Some("clear"), Some(_), None) => emit(2, "functionReference", false),
                // schedule delay add <function> <ticks> …
                (Some("delay"), Some("add"), Some(_)) => emit(3, "functionReference", false),
                // schedule delay clear <function>
                (Some("delay"), Some("clear"), Some(_)) => emit(3, "functionReference", false),
                // The unknown words can hold any number of coordinates.
                (Some("on_area_loaded"), Some("add"), Some(_)) if unknown_words => {
                    emit(last, "functionReference", false)
                }
                // Area forms have fixed function slots. While typing, the
                // last word can still be a shape, area name or coordinate.
                (Some("on_area_loaded"), Some("clear"), Some("function")) => {
                    emit(4, "functionReference", false)
                }
                (Some("on_area_loaded"), Some("clear" | "add"), Some("tickingarea")) => {
                    emit(5, "functionReference", false)
                }
                (Some("on_area_loaded"), Some("add"), Some("circle")) => {
                    emit(8, "functionReference", false)
                }
                (Some("on_area_loaded"), Some("add"), Some(_)) => {
                    emit(9, "functionReference", false)
                }
                _ => {}
            },
            // The source follows the destination and an optional count.
            // Either the player or the table itself can be called `loot`.
            "loot" => {
                let target = choice(1);
                let source = match (target.as_deref(), choice(2).as_deref()) {
                    (Some("give"), _) => 3,
                    (Some("spawn" | "insert"), _) => 5,
                    (Some("replace"), Some("entity")) => 6,
                    (Some("replace"), Some("block")) => 8,
                    _ if unknown_words => 2,
                    _ => continue,
                };
                let source = source
                    + usize::from(
                        target.as_deref() == Some("replace")
                            && word(source).is_some_and(|count| count.parse::<u32>().is_ok()),
                    );
                // A script's text can hold the destination or count in fewer
                // words, so the first source behind them counts then.
                let is_source =
                    |at: &usize| matches!(choice(*at).as_deref(), Some("loot" | "kill" | "mine"));
                let source = Some(source)
                    .filter(is_source)
                    .or_else(|| (2..last).find(is_source));
                if let Some(source) =
                    source.filter(|&source| choice(source).as_deref() == Some("loot"))
                {
                    emit(source + 1, "lootTableReference", false);
                }
            }
            // A file, or one the world keeps under this name once it is saved.
            "structure" if word(1) == Some("load") => emit(2, "structureReference", false),
            "structure" if word(1) == Some("save") => emit(2, "structure", true),
            // event entity <target> <event>
            "event" if word(1) == Some("entity") => emit(3, "entityEvent", false),
            // summon <type> … [spawnEvent] [nameTag]: the event's position
            // depends on the overload, so every word that is not a position,
            // rotation or keyword may name one. A name tag read as an event
            // only ever keeps an event from looking unused.
            "summon" => {
                // Only the first twelve positions (a `facing` spawn event is
                // the tenth) and the last argument are needed.
                for (offset, token) in tokens.iter().enumerate().skip(2) {
                    if offset >= 12 && offset != last {
                        continue;
                    }
                    let word = token.word;
                    let positional = word.starts_with(['~', '^', '-', '.', '@'])
                        || word.starts_with(|c: char| c.is_ascii_digit())
                        || word == "facing";
                    if !positional && word.chars().any(char::is_alphabetic) {
                        emit(offset, "entityEvent", false);
                    }
                }
            }
            // ride <riders> summon_rider <type> [spawnEvent] [nameTag]
            "ride" if word(2) == Some("summon_rider") => emit(4, "entityEvent", false),
            // ride <rides> summon_ride <type> [rideRules] [spawnEvent] [nameTag]
            "ride" if word(2) == Some("summon_ride") => match word(4) {
                Some("skip_riders" | "no_ride_change" | "reassign_rides") => {
                    emit(5, "entityEvent", false);
                }
                _ => emit(4, "entityEvent", false),
            },
            "tag" if matches!(word(2), Some("add" | "remove")) => {
                emit(3, "entityTag", word(2) == Some("add"));
            }
            "scoreboard" => match (word(1), word(2)) {
                (Some("objectives"), Some("add" | "remove")) => {
                    emit(3, "scoreboardObjective", word(2) == Some("add"));
                }
                (Some("objectives"), Some("setdisplay")) => emit(4, "scoreboardObjective", false),
                (
                    Some("players"),
                    Some(
                        "set" | "add" | "remove" | "reset" | "test" | "enable" | "random"
                        | "operation",
                    ),
                ) => {
                    emit(4, "scoreboardObjective", false);
                    if word(2) == Some("operation") {
                        emit(7, "scoreboardObjective", false);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    result
}

/// The other name of a structure in the default namespace.
fn structure_alias(name: &str) -> Option<Arc<str>> {
    match name.split_once(':') {
        None => Some(format!("mystructure:{name}").into()),
        Some(("mystructure", name)) => Some(name.into()),
        Some(_) => None,
    }
}

fn symbol_spans_from_ast(document: &CommandDocument) -> Vec<McfunctionSymbol> {
    document
        .lines()
        .iter()
        .filter_map(|line| {
            let command = document.ast.child(line.syntax, SyntaxKind::Command)?;
            let name = document.ast.child(command, SyntaxKind::CommandName)?;
            Some(McfunctionSymbol {
                // The whole command text of the line, before any comment.
                command_range: line.command_range.clone(),
                selection_range: document.ast.node(name).range().clone(),
            })
        })
        .collect()
}

fn folding_from_lines(lines: &[CommandLine]) -> Vec<CommentBlock> {
    let mut ranges = Vec::new();
    let mut comment_start = None;
    for (index, line) in lines.iter().enumerate() {
        // Nothing but indentation in front of a comment.
        let is_comment = line.command_range.end < line.byte_range.end
            && line.command_range.len() == line.trimmed_start;
        if is_comment {
            comment_start.get_or_insert(index as u32);
        } else if let Some(start) = comment_start.take() {
            if index as u32 > start + 1 {
                ranges.push(CommentBlock {
                    start_line: start,
                    end_line: index as u32 - 1,
                });
            }
        }
    }
    if let Some(start) = comment_start {
        let end = lines.len().saturating_sub(1) as u32;
        if end > start {
            ranges.push(CommentBlock {
                start_line: start,
                end_line: end,
            });
        }
    }
    ranges
}

fn format_document_source(source: &str, lines: &[CommandLine]) -> String {
    let bytes = source.as_bytes();
    let mut formatted = String::with_capacity(source.len());
    // Lines that stay as they are get copied together.
    let mut copied = 0;
    for line in lines {
        let end = line.byte_range.end;
        let trailing = bytes[line.byte_range.clone()]
            .iter()
            .rev()
            .take_while(|byte| matches!(byte, b' ' | b'\t'))
            .count();
        let crlf = bytes[end..].starts_with(b"\r\n");
        if trailing > 0 || crlf {
            formatted.push_str(&source[copied..end - trailing]);
            copied = end + usize::from(crlf);
        }
    }
    formatted.push_str(&source[copied..]);
    formatted
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FunctionReference {
    pub name: Arc<str>,
    pub range: std::ops::Range<usize>,
    pub line: u32,
}

pub fn function_references(source: &str) -> Vec<FunctionReference> {
    CommandDocument::new(source).function_references().to_vec()
}

pub fn function_reference_at(source: &str, offset: usize) -> Option<FunctionReference> {
    CommandDocument::new(source).function_reference_at(offset)
}

pub fn normalize_function_name(name: &str) -> String {
    normalized_function_name(name).into_owned()
}

fn normalized_function_name(name: &str) -> Cow<'_, str> {
    let name = name.trim().trim_start_matches('/');
    let name = name.strip_suffix(".mcfunction").unwrap_or(name);
    if name.contains(['\\', ':']) {
        Cow::Owned(name.replace(['\\', ':'], "/"))
    } else {
        Cow::Borrowed(name)
    }
}

/// Normalize and validate a function name supplied by an LSP rename request.
/// The result is safe to append below a pack's `functions/` directory.
pub fn function_name_for_rename(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(char::is_whitespace)
        || trimmed.starts_with('/')
        || trimmed.ends_with(".mcfunction")
    {
        return None;
    }
    let normalized = normalize_function_name(trimmed);
    if normalized.is_empty()
        || normalized.starts_with("functions/")
        || normalized
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    Some(normalized)
}

/// Keep a function rename in the same pack as the definition file.
pub fn function_path_from_name(path: &str, name: &str) -> Option<String> {
    let name = function_name_for_rename(name)?;
    let path = normalize_slashes(path);
    let prefix = path
        .split_once("/functions/")
        .map(|(prefix, _)| format!("{prefix}/functions"))
        .or_else(|| path.strip_prefix("functions/").map(|_| "functions".into()))?;
    Some(format!("{prefix}/{name}.mcfunction"))
}

/// Match command files without lowercasing or slicing through a UTF-8 character.
pub fn is_function_path(path: &str) -> bool {
    const SUFFIX: &str = ".mcfunction";
    path.len() >= SUFFIX.len()
        && path.as_bytes()[path.len() - SUFFIX.len()..].eq_ignore_ascii_case(SUFFIX.as_bytes())
}

pub fn function_name_from_path(path: &str) -> Option<String> {
    let normalized = normalize_slashes(path);
    let relative = normalized.strip_prefix("functions/").or_else(|| {
        normalized
            .split_once("/functions/")
            .map(|(_, relative)| relative)
    })?;
    let name = normalize_function_name(relative);
    (!name.is_empty()).then_some(name)
}

fn message_after(name: &str) -> usize {
    match name {
        "say" | "me" => 0,
        "tell" | "msg" | "w" | "kick" | "scriptevent" => 1,
        "title" => 2,
        _ => usize::MAX,
    }
}

/// Normalize argument separators inside a single embedded command.
/// The caller lends a reusable buffer. Returns whether the text changed.
pub fn format_embedded_command(value: &str, out: &mut String) -> bool {
    use crate::{command_name, CommandSyntax};
    out.clear();
    // Classify once. Plain commands need only separator edits, without
    // building a syntax arena or copying individual words.
    let mut copied = 0;
    let mut space = true;
    let mut parse = false;
    for (i, b) in value.bytes().enumerate() {
        match b {
            b'\n' | b'\r' => return false,
            b' ' | b'\t' => {
                if space || b == b'\t' {
                    out.push_str(&value[copied..i]);
                    if !space {
                        out.push(' ');
                    }
                    copied = i + 1;
                }
                space = true;
            }
            _ => {
                parse |= !b.is_ascii_alphanumeric()
                    && !matches!(b, b'/' | b'@' | b':' | b'_' | b'-' | b'.' | b'+');
                space = false;
            }
        }
    }
    if copied == 0 && !space {
        return false;
    }
    if !parse {
        out.push_str(&value[copied..]);
        if space {
            out.pop();
        }
        let name = command_name(out.split(' ').next().unwrap_or_default());
        if name != "execute" && message_after(name) == usize::MAX {
            return !out.is_empty();
        }
    }
    out.clear();
    let syntax = CommandSyntax::parse(value);
    if !syntax.issues().is_empty() {
        return false;
    }
    // Only collapse separators between complete arguments. Keep
    // selectors, quoted values, JSON and free-form message tails.
    let mut remaining = usize::MAX;
    for (id, node) in syntax.nodes() {
        if node.kind == SyntaxKind::Comment {
            return false;
        }
        if node.kind == SyntaxKind::Command
            || !node
                .parent
                .is_some_and(|p| syntax.node(p).kind == SyntaxKind::Command)
        {
            continue;
        }
        let word = syntax.text(id);
        if !out.is_empty() {
            out.push(' ');
        }
        if node.kind == SyntaxKind::CommandName {
            remaining = message_after(command_name(word));
        } else if remaining == 0 {
            out.push_str(value[node.range().start..].trim_end_matches([' ', '\t']));
            break;
        } else {
            remaining -= 1;
        }
        out.push_str(word);
    }
    !out.is_empty() && out != value
}

pub fn format_document(source: &str) -> String {
    CommandDocument::new(source).formatted()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_separators_preserve_structured_and_free_text_arguments() {
        let mut out = String::new();
        for (input, expected) in [
            (" \t/tag  @s\t add  demo  ", "/tag @s add demo"),
            (
                "kick  @s Server  maintenance",
                "kick @s Server  maintenance",
            ),
            (
                "execute  as run run say hello  world",
                "execute as run run say hello  world",
            ),
            ("say   a  b", "say a  b"),
            ("execute  as @s run say  a  b", "execute as @s run say a  b"),
            (
                "tag  @e[name=\"a  b\"] add x",
                "tag @e[name=\"a  b\"] add x",
            ),
        ] {
            assert!(format_embedded_command(input, &mut out));
            assert_eq!(out, expected);
            assert!(!format_embedded_command(expected, &mut out));
        }
    }

    #[test]
    fn run_in_score_conditions_is_an_objective() {
        for condition in [
            "if score @s run matches 1",
            "unless score @s other = @p run",
        ] {
            let source = format!("execute as @a {condition} run function demo:tick");
            let refs = function_references(&source);
            assert_eq!(refs.len(), 1, "{source}");
            assert_eq!(&source[refs[0].range.clone()], "demo:tick");
            assert_eq!(refs[0].name.as_ref(), "demo/tick");
        }
    }

    #[test]
    fn words_a_script_fills_in_keep_the_references_behind_them() {
        for (source, name) in [
            ("schedule on_area_loaded add a a demo/go", "demo/go"),
            ("schedule on_area_loaded add circle a 4 demo/go", "demo/go"),
            (
                "execute if score @s points a a run function demo/go",
                "demo/go",
            ),
            (
                "execute if score @s points a run function demo/go",
                "demo/go",
            ),
            ("execute if score @s points run function demo/go", "demo/go"),
            (
                "execute if score @s points >= a run function demo/go",
                "demo/go",
            ),
            (
                "execute if score @s points = @p run run function demo/go",
                "demo/go",
            ),
            (
                "execute if score @s points = @p run if entity @s run function demo/go",
                "demo/go",
            ),
            ("loot spawn a loot mobs/cow", "mobs/cow"),
            ("loot a loot mobs/cow", "mobs/cow"),
            ("loot give @a [tag=x] loot mobs/cow", "mobs/cow"),
            (
                "loot replace block a slot.container 1 loot mobs/cow",
                "mobs/cow",
            ),
            (
                "loot replace entity @s slot.hotbar 0 a loot mobs/cow mainhand",
                "mobs/cow",
            ),
        ] {
            let arguments = CommandDocument::new(source).arguments_around_unknown();
            let names = arguments
                .iter()
                .map(|argument| argument.value.as_ref())
                .collect::<Vec<_>>();
            assert_eq!(names, [name], "{source}");
        }
    }

    #[test]
    fn schedule_clear_tickingarea_names_the_function_after_the_area() {
        let source = "schedule on_area_loaded clear tickingarea base demo:tick";
        let refs = function_references(source);
        assert_eq!(refs.len(), 1);
        assert_eq!(&source[refs[0].range.clone()], "demo:tick");
        assert_eq!(refs[0].name.as_ref(), "demo/tick");
    }

    #[test]
    fn schedule_area_arguments_are_not_function_names() {
        for arguments in ["circle ~ ~ ~ 4", "tickingarea base", "~ ~ ~ ~ ~ ~"] {
            let mut source = "schedule on_area_loaded add".to_owned();
            for part in arguments.split_whitespace() {
                source.push(' ');
                source.push_str(part);
                assert!(function_references(&source).is_empty(), "{source}");
            }
            source.push_str(" demo:tick");
            assert_eq!(function_references(&source)[0].name.as_ref(), "demo/tick");
        }
    }

    #[test]
    fn loot_table_named_loot_keeps_its_own_range() {
        for target in [
            "give @p",
            "give loot",
            "spawn ~ ~ ~",
            "insert ~ ~ ~",
            "replace entity @p slot.weapon.mainhand 0",
            "replace block ~ ~ ~ slot.container 1 4",
        ] {
            let source = format!("loot {target} loot loot mainhand");
            let doc = CommandDocument::new(&source);
            let tables = doc
                .arguments()
                .iter()
                .filter(|arg| arg.role == "lootTableReference")
                .collect::<Vec<_>>();
            assert_eq!(tables.len(), 1, "{source}");
            assert_eq!(tables[0].value.as_ref(), "loot", "{source}");
            assert_eq!(
                tables[0].range.start,
                source.rfind("loot").unwrap(),
                "{source}"
            );
        }
    }

    #[test]
    fn player_named_loot_is_not_a_table() {
        assert!(CommandDocument::new("loot give @p kill loot mainhand")
            .arguments()
            .iter()
            .all(|arg| arg.role != "lootTableReference"));
    }

    #[test]
    fn quoted_matches_preserves_the_nested_command() {
        let source = r#"execute if score @s points "matches" 1 run function demo:tick"#;
        assert_eq!(function_references(source)[0].name.as_ref(), "demo/tick");
    }

    #[test]
    fn quoted_schedule_shape_keeps_the_function() {
        let source = r#"schedule on_area_loaded add "circle" ~ ~ ~ 4 demo:tick"#;
        assert_eq!(function_references(source)[0].name.as_ref(), "demo/tick");
    }

    #[test]
    fn quoted_loot_destination_keeps_the_table() {
        let doc = CommandDocument::new(r#"loot "give" @p loot entities/cow"#);
        assert!(doc
            .arguments()
            .iter()
            .any(|arg| arg.role == "lootTableReference" && arg.value.as_ref() == "entities/cow"));
    }

    #[test]
    fn extracts_function_references_from_execute_chains() {
        let references = function_references(
            "execute as @a run function demo/start\nexecute @s ~ ~ ~ function demo/legacy\nfunction demo/end\nsay run function ignored\n",
        );
        assert_eq!(
            references
                .iter()
                .map(|reference| reference.name.as_ref())
                .collect::<Vec<_>>(),
            ["demo/start", "demo/legacy", "demo/end"]
        );
    }

    #[test]
    fn normalizes_function_paths() {
        assert_eq!(
            normalize_function_name("/functions/demo/start.mcfunction"),
            "functions/demo/start"
        );
        assert_eq!(normalize_function_name("demo\\start"), "demo/start");
        assert_eq!(normalize_function_name("demo:start"), "demo/start");
        assert_eq!(
            function_name_from_path("BP/functions/demo/start.mcfunction"),
            Some("demo/start".into())
        );
        assert_eq!(
            function_name_for_rename("demo:renamed"),
            Some("demo/renamed".into())
        );
        assert_eq!(function_name_for_rename(r"functions\\demo/renamed"), None);
        assert_eq!(function_name_for_rename("functions/demo/renamed"), None);
        assert_eq!(function_name_for_rename(r"functions\demo/renamed"), None);
        assert_eq!(
            function_path_from_name("BP/functions/x.mcfunction", "functions/foo"),
            None
        );
        assert_eq!(function_name_for_rename("../outside"), None);
        assert_eq!(
            function_path_from_name("BP/functions/demo/start.mcfunction", "demo/renamed"),
            Some("BP/functions/demo/renamed.mcfunction".into())
        );
        assert_eq!(
            function_path_from_name("BP/functions/demo/start.mcfunction", "../outside"),
            None
        );
    }

    #[test]
    fn formatting_only_removes_trailing_horizontal_whitespace() {
        assert_eq!(
            format_document("say hi  \n# comment\t\n"),
            "say hi\n# comment\n"
        );
    }

    #[test]
    fn formatting_normalizes_crlf_without_joining_lines() {
        assert_eq!(
            format_document("say hi  \r\n# comment\t\r\n"),
            "say hi\n# comment\n"
        );
    }

    #[test]
    fn identifier_slots_keep_typed_ranges_and_skip_messages() {
        let source = concat!(
            "execute as @e[type=!demo:cat,name=demo:cat] run summon demo:cat\n",
            "ride @p summon_rider demo:cat\n",
            "give @s demo:cat 2\n",
            "setblock ~ ~ ~ demo:cat[\"age\"=1]\n",
            "fill ~ ~ ~ ~ ~ ~ demo:cat\n",
            "particle demo:cat ~ ~ ~\n",
            "playsound demo:cat @s\n",
            "playanimation @s demo:cat\n",
            "kill @e[hasitem={item=demo:cat}]\n",
            "kill @e[hasitem=[{item=demo:cat}]]\n",
            "say @e[type=demo:cat]\n# summon demo:cat",
        );
        let mut kinds = Vec::new();
        CommandDocument::new(source).visit_identifiers(|kind, value, range| {
            assert_eq!(value, "demo:cat");
            assert_eq!(&source[range], value);
            kinds.push(kind);
        });
        assert_eq!(
            kinds,
            [
                "entity",
                "entity",
                "entity",
                "item",
                "block",
                "block",
                "particle",
                "soundDefinition",
                "clientAnimation",
                "item",
                "item"
            ]
        );
    }

    #[test]
    fn semantic_arguments_follow_commands_and_preserve_source_ranges() {
        let source = concat!(
            "say function fake # function ignored\r\n",
            "tellraw @a {\"rawtext\":[{\"text\":\"tag @s add fake\"}]}\n",
            "execute as @e[name=\"😀 run function fake\"] run execute at @s run function demo:real # comment\n",
            "execute @s ~ ~ ~ detect ~ ~-1 ~ stone 0 tag @s add   real_😀\n",
            "scoreboard objectives add counter dummy\n",
            "tag @s add \"quoted tag\"\n",
            "scoreboard players operation @s counter += @p other\n",
            "schedule clear demo:cleanup\n",
            "schedule delay add demo:later 20 replace\n",
            "schedule on_area_loaded add ~ ~ ~ ~ ~ ~ demo:area\n",
            "schedule on_area_loaded add circle ~ ~ ~ 4 demo:circle\n",
            "schedule on_area_loaded clear function demo:gone\n",
            "event entity @e[type=demo:cow] demo:grow\n",
            "summon demo:cow ~ ~1 ~ 0 0 demo:spawn_baby\n",
            "summon demo:cow ~ ~ ~ facing ~ ~ ~5 demo:spawn_adult Bessie\n",
            "ride @p summon_rider demo:cow demo:as_rider\n",
            "ride @e[type=demo:boat, c=1] summon_ride demo:cow no_ride_change demo:as_ride\n",
            "ride @p summon_ride demo:cow demo:as_mount\n",
            "loot spawn ~ ~ ~ loot \"entities/cow\" mainhand\n",
            "loot give @p loot loot\n",
            "loot give @p kill @e[type=cow]\n",
            "structure load demo:house ~ ~ ~\n",
            "structure save demo:other ~ ~ ~ ~ ~ ~\n",
        );
        let index = CommandDocument::new(source);
        let actual: Vec<_> = index
            .arguments()
            .iter()
            .map(|argument| (argument.role, argument.value.as_ref()))
            .collect();
        assert_eq!(
            actual,
            vec![
                ("functionReference", "demo/real"),
                ("entityTag", "real_😀"),
                ("scoreboardObjective", "counter"),
                ("entityTag", "quoted tag"),
                ("scoreboardObjective", "counter"),
                ("scoreboardObjective", "other"),
                ("functionReference", "demo/cleanup"),
                ("functionReference", "demo/later"),
                ("functionReference", "demo/area"),
                ("functionReference", "demo/circle"),
                ("functionReference", "demo/gone"),
                ("entityEvent", "demo:grow"),
                ("entityEvent", "demo:spawn_baby"),
                ("entityEvent", "demo:spawn_adult"),
                ("entityEvent", "Bessie"),
                ("entityEvent", "demo:as_rider"),
                ("entityEvent", "demo:as_ride"),
                ("entityEvent", "demo:as_mount"),
                ("lootTableReference", "entities/cow"),
                ("lootTableReference", "loot"),
                ("structureReference", "demo:house"),
                ("structure", "demo:other"),
            ]
        );
        let definitions: Vec<_> = index
            .arguments()
            .iter()
            .filter(|argument| argument.is_definition)
            .map(|argument| (argument.role, argument.value.as_ref()))
            .collect();
        assert_eq!(
            definitions,
            vec![
                ("entityTag", "real_😀"),
                ("scoreboardObjective", "counter"),
                ("entityTag", "quoted tag"),
                ("structure", "demo:other"),
            ]
        );
        for argument in index.arguments() {
            let raw = &source[argument.range.clone()];
            let value = salp_syntax::decode_string_literal(raw)
                .map_or_else(|| raw.to_owned(), std::borrow::Cow::into_owned);
            let value = if argument.role == "functionReference" {
                normalize_function_name(&value)
            } else {
                value
            };
            assert_eq!(value, argument.value.as_ref());
        }
        assert_eq!(index.function_references()[0].name.as_ref(), "demo/real");
    }
}
