//! Embedded mcfunction commands inside JSON/JSONC string values.

use std::sync::Arc;

use lsp_types::{CompletionItem, Hover, Position, Range as LspRange};
use salp_bedrock_catalog::EmbeddedMcfunctionLeadingSlash;
use salp_molang::{EmbeddedMolang, HostPath};
use salp_text::{remap_completion_item_ranges, LineIndex};

use crate::CommandDocument;

/// A standalone source or JSON string normalized to the command spelling
/// consumed by the mcfunction service.
#[derive(Debug, Clone)]
pub struct EmbeddedMcfunction {
    source_map: CommandSourceMap,
    command: salp_revision::Revision,
    /// Byte offset in the decoded JSON string where `command` begins. Leading
    /// whitespace and one optional slash are excluded from the virtual source;
    /// two slashes stay in it.
    pub command_offset: usize,
    pub had_leading_slash: bool,
    pub leading_slash: EmbeddedMcfunctionLeadingSlash,
}

/// Standalone commands need no per-byte mapping or duplicate decoded source.
/// A command in a host string (JSON, or a script literal) keeps the host
/// string's mapping and how text is escaped in it.
#[derive(Debug, Clone, PartialEq, Eq)]
enum CommandSourceMap {
    Identity,
    HostString(EmbeddedMolang, HostQuote),
}

/// How a host string escapes text written into it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostQuote {
    Json,
    /// A JS/TS string literal with this quote.
    Script(u8),
}

#[derive(Debug, Clone)]
pub struct ParsedEmbeddedMcfunction {
    pub embedded: EmbeddedMcfunction,
    pub index: Arc<CommandDocument>,
}

impl ParsedEmbeddedMcfunction {
    /// Share the retained syntax source and use an identity host mapping.
    pub fn standalone(source: &str) -> Self {
        Self::standalone_with_index(Arc::new(CommandDocument::new(source)))
    }

    pub fn standalone_with_index(index: Arc<CommandDocument>) -> Self {
        let command = index.ast().revision().clone();
        let had_leading_slash = command.trim_start().starts_with('/');
        Self {
            embedded: EmbeddedMcfunction {
                source_map: CommandSourceMap::Identity,
                command,
                command_offset: 0,
                had_leading_slash,
                leading_slash: EmbeddedMcfunctionLeadingSlash::Optional,
            },
            index,
        }
    }
}

/// Extract and index the command strings configured by a file definition.
pub fn scan_jsonc_commands(
    source: &str,
    pointer_patterns: &[String],
    leading_slash: EmbeddedMcfunctionLeadingSlash,
) -> Vec<ParsedEmbeddedMcfunction> {
    scan_jsonc_commands_with_analysis(source, pointer_patterns, leading_slash, &|_, command| {
        Arc::new(CommandDocument::new(command))
    })
}

/// Build host source maps while reusing a caller's memoized command analysis.
pub(crate) fn scan_jsonc_commands_with_analysis(
    source: &str,
    pointer_patterns: &[String],
    leading_slash: EmbeddedMcfunctionLeadingSlash,
    analyze: &dyn Fn(&str, &str) -> Arc<CommandDocument>,
) -> Vec<ParsedEmbeddedMcfunction> {
    let automaton = salp_json::pointer_automaton::compile_pointers(pointer_patterns);
    let automaton = salp_json::PointerAutomaton::new(&automaton).expect("compiled pointers read");
    salp_molang::scan_jsonc_strings_with_automaton(source, &automaton, |_, _| true)
        .into_iter()
        .map(|(_, host)| {
            ParsedEmbeddedMcfunction::from_host(host, leading_slash, &|path, command| {
                analyze(path.as_pointer().unwrap_or_default(), command)
            })
        })
        .collect()
}

impl ParsedEmbeddedMcfunction {
    /// The command in the JSON string `host`. `analyze` must return an index
    /// for the normalized command source it is given, at the host's path.
    pub fn from_host(
        host: EmbeddedMolang,
        leading_slash: EmbeddedMcfunctionLeadingSlash,
        analyze: &dyn Fn(&HostPath, &str) -> Arc<CommandDocument>,
    ) -> Self {
        let (command, command_offset, had_leading_slash) =
            salp_language_analysis::embedded_command_source(&host.decoded);
        let index = analyze(&host.path, command);
        debug_assert_eq!(index.source(), command);
        let command = index.ast().revision().clone();
        Self {
            embedded: EmbeddedMcfunction {
                source_map: CommandSourceMap::HostString(host, HostQuote::Json),
                command,
                command_offset,
                had_leading_slash,
                leading_slash,
            },
            index,
        }
    }
}

impl ParsedEmbeddedMcfunction {
    /// The command in a JS/TS string literal whose contents are `range` of
    /// `source` (inside `quote`s) and decode to `decoded`. `None` when the
    /// literal's escapes do not decode to `decoded`.
    pub fn from_script_literal(
        source: &str,
        range: std::ops::Range<usize>,
        decoded: String,
        quote: u8,
        leading_slash: EmbeddedMcfunctionLeadingSlash,
        analyze: &dyn Fn(&str) -> Arc<CommandDocument>,
    ) -> Option<Self> {
        let raw = source.get(range.clone())?;
        let decoded_byte_spans = script_literal_spans(raw, range.start, &decoded)?;
        let host = EmbeddedMolang {
            // A script literal has no JSON pointer.
            path: salp_molang::HostPath::text(""),
            decoded,
            // The whole literal, quotes included, as for a JSON string.
            source_span: range.start - 1..range.end + 1,
            source_parts: Vec::new(),
            decoded_byte_spans,
            version: None,
        };
        let mut parsed = Self::from_host(host, leading_slash, &|_, command| analyze(command));
        let CommandSourceMap::HostString(host, _) = parsed.embedded.source_map else {
            unreachable!("from_host builds a host string");
        };
        parsed.embedded.source_map = CommandSourceMap::HostString(host, HostQuote::Script(quote));
        Some(parsed)
    }
}

/// The source span of each decoded byte of a JS/TS string literal whose
/// contents `raw` start at `start`: escapes (`\n`, `\x41`, `\u0041`,
/// `\u{1F600}`, line continuations) map their decoded bytes to the escape.
fn script_literal_spans(raw: &str, start: usize, decoded: &str) -> Option<salp_molang::ByteSpans> {
    let mut spans = salp_molang::ByteSpans::default();
    let bytes = raw.as_bytes();
    let mut decoded_chars = decoded.chars();
    let mut index = 0;
    while index < bytes.len() {
        let from = index;
        let character = if bytes[index] == b'\\' {
            index += 1;
            let escape = *bytes.get(index)?;
            index += 1;
            match escape {
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                b'v' => '\u{b}',
                b'0' if !bytes.get(index).is_some_and(u8::is_ascii_digit) => '\0',
                b'x' => {
                    let value = hex_value(raw.get(index..index + 2)?)?;
                    index += 2;
                    char::from_u32(value)?
                }
                b'u' if bytes.get(index) == Some(&b'{') => {
                    let end = index + raw.get(index..)?.find('}')?;
                    let value = hex_value(raw.get(index + 1..end)?)?;
                    index = end + 1;
                    char::from_u32(value)?
                }
                b'u' => {
                    let value = hex_value(raw.get(index..index + 4)?)?;
                    index += 4;
                    // A surrogate pair is two escapes for one character; a
                    // high surrogate without its low half is no character.
                    if (0xd800..0xdc00).contains(&value) && raw.get(index..index + 2) == Some("\\u")
                    {
                        let low = hex_value(raw.get(index + 2..index + 6)?)?;
                        if !(0xdc00..0xe000).contains(&low) {
                            return None;
                        }
                        index += 6;
                        char::from_u32(0x10000 + ((value - 0xd800) << 10) + (low - 0xdc00))?
                    } else {
                        char::from_u32(value)?
                    }
                }
                // A line continuation decodes to nothing.
                b'\n' => continue,
                b'\r' => {
                    if bytes.get(index) == Some(&b'\n') {
                        index += 1;
                    }
                    continue;
                }
                _ => {
                    // Any other escaped character is itself.
                    index = from + 1;
                    let character = raw[index..].chars().next()?;
                    index += character.len_utf8();
                    character
                }
            }
        } else {
            let character = raw[index..].chars().next()?;
            index += character.len_utf8();
            character
        };
        if decoded_chars.next()? != character {
            return None;
        }
        spans.push(start + from..start + index, character.len_utf8());
    }
    (decoded_chars.next().is_none() && spans.len() == decoded.len()).then_some(spans)
}

/// The value of hexadecimal digits, without the sign that
/// [`u32::from_str_radix`] takes.
fn hex_value(digits: &str) -> Option<u32> {
    if digits.starts_with('+') {
        return None;
    }
    u32::from_str_radix(digits, 16).ok()
}

/// `text` written into a JS/TS string literal quoted with `quote`.
fn escape_script_string(text: &str, quote: u8) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            character if character as u32 == u32::from(quote) => {
                escaped.push('\\');
                escaped.push(character);
            }
            character if (character as u32) < 0x20 => {
                escaped.push_str(&format!("\\u{:04x}", character as u32));
            }
            character => escaped.push(character),
        }
    }
    escaped
}

impl EmbeddedMcfunction {
    pub fn command(&self) -> &str {
        &self.command
    }

    /// The JSON string holding the command; `None` for a standalone source.
    pub fn host(&self) -> Option<&EmbeddedMolang> {
        match &self.source_map {
            CommandSourceMap::Identity => None,
            CommandSourceMap::HostString(host, _) => Some(host),
        }
    }

    pub fn source_span(&self) -> std::ops::Range<usize> {
        match &self.source_map {
            CommandSourceMap::Identity => 0..self.command.len(),
            CommandSourceMap::HostString(host, _) => host.source_span.clone(),
        }
    }

    pub(crate) fn decoded_source(&self) -> &str {
        match &self.source_map {
            CommandSourceMap::Identity => &self.command,
            CommandSourceMap::HostString(host, _) => &host.decoded,
        }
    }

    /// Whether the host string, quotes included, holds this host byte offset.
    pub fn contains_host_offset(&self, offset: usize) -> bool {
        let span = self.source_span();
        span.contains(&offset)
            || (offset == span.end
                && !matches!(
                    self.source_map,
                    CommandSourceMap::HostString(_, HostQuote::Script(_))
                ))
    }

    fn decoded_offset(&self, host_offset: usize) -> usize {
        match &self.source_map {
            // Match the escaped map's behavior for offsets inside UTF-8 characters.
            CommandSourceMap::Identity => self.command.floor_char_boundary(host_offset),
            CommandSourceMap::HostString(host, _) => host
                .decoded_byte_spans
                .partition_point(|span| span.end <= host_offset),
        }
    }

    fn decoded_byte_range(&self, range: std::ops::Range<usize>) -> std::ops::Range<usize> {
        match &self.source_map {
            CommandSourceMap::Identity => {
                let start = range.start.min(self.command.len());
                let end = range.end.min(self.command.len());
                let boundary = self.command.floor_char_boundary(start);
                if start == end {
                    boundary..boundary
                } else {
                    boundary..self.command.ceil_char_boundary(end)
                }
            }
            CommandSourceMap::HostString(host, _) => host.source_span_for(range),
        }
    }

    pub(crate) fn leading_slash_range(&self) -> std::ops::Range<usize> {
        // The first of two slashes is part of the command.
        let own = self.command.starts_with('/');
        let start = self.command_offset.saturating_sub(usize::from(!own));
        self.decoded_byte_range(start..start + 1)
    }

    /// Command byte offsets that [`CommandPositions::command_position`] can resolve a
    /// host byte offset to, without building line indexes. The position round
    /// trip may step back over a CR before LF or clamp to the command end, so
    /// the window also covers the preceding byte; callers needing the exact
    /// offset still map the position.
    pub fn command_offsets_near(&self, host_offset: usize) -> std::ops::RangeInclusive<usize> {
        let decoded_offset = self.decoded_offset(host_offset);
        let offset = decoded_offset
            .saturating_sub(self.command_offset)
            .min(self.command.len());
        offset.saturating_sub(1)..=offset
    }

    /// Command byte offsets covering host bytes that intersect `host_range`.
    /// Pads like [`Self::command_offsets_near`] so CR/LF round trips stay covered.
    pub fn command_offsets_for_host_range(
        &self,
        host_range: &std::ops::Range<usize>,
    ) -> std::ops::RangeInclusive<usize> {
        let span = self.source_span();
        let start = host_range.start.max(span.start);
        let end = host_range.end.min(span.end);
        if start >= end {
            return self.command_offsets_near(start.min(span.end));
        }
        let near_start = self.command_offsets_near(start);
        let near_end = self.command_offsets_near(end - 1);
        *near_start.start()..=*near_end.end()
    }

    /// Whether this command's host span intersects an exclusive-end byte range.
    pub fn intersects_host_range(&self, host_range: &std::ops::Range<usize>) -> bool {
        let span = self.source_span();
        span.start < host_range.end && host_range.start < span.end
    }

    /// Map positions between the command and its host `source`, whose line
    /// index is `lines`.
    pub fn positions<'a>(&'a self, source: &'a str, lines: &'a LineIndex) -> CommandPositions<'a> {
        CommandPositions {
            embedded: self,
            source,
            lines,
            command_lines: match self.source_map {
                CommandSourceMap::Identity => lines.clone(),
                CommandSourceMap::HostString(..) => LineIndex::new(&self.command),
            },
        }
    }

    pub fn host_byte_range(&self, range: std::ops::Range<usize>) -> std::ops::Range<usize> {
        self.decoded_byte_range(range.start + self.command_offset..range.end + self.command_offset)
    }

    /// The host byte offset of a command byte.
    pub(crate) fn host_offset_for_command_byte(&self, offset: usize) -> usize {
        let decoded_offset = (offset + self.command_offset).min(self.decoded_source().len());
        match &self.source_map {
            CommandSourceMap::Identity => self.command.floor_char_boundary(decoded_offset),
            CommandSourceMap::HostString(host, _) => host
                .decoded_byte_spans
                .get(decoded_offset)
                .map(|span| span.start)
                .or_else(|| host.decoded_byte_spans.last().map(|span| span.end))
                .unwrap_or_else(|| host.source_span.start.saturating_add(1)),
        }
    }

    pub fn is_active(&self) -> bool {
        match self.leading_slash {
            EmbeddedMcfunctionLeadingSlash::Optional => true,
            EmbeddedMcfunctionLeadingSlash::Required => self.had_leading_slash,
            EmbeddedMcfunctionLeadingSlash::Forbidden => !self.had_leading_slash,
        }
    }

    pub(crate) fn is_missing_required_slash(&self) -> bool {
        self.leading_slash == EmbeddedMcfunctionLeadingSlash::Required && !self.had_leading_slash
    }

    pub(crate) fn has_forbidden_leading_slash(&self) -> bool {
        self.leading_slash == EmbeddedMcfunctionLeadingSlash::Forbidden && self.had_leading_slash
    }

    /// Encode edits in command coordinates for a surrounding JSON string.
    /// Standalone commands use literal text. Also used after mapping a nested
    /// JSON argument's edits through this command's source map.
    pub fn encode_completion_texts(&self, items: &mut [CompletionItem]) {
        if matches!(self.source_map, CommandSourceMap::Identity) {
            return;
        }
        let quote = match &self.source_map {
            CommandSourceMap::HostString(_, quote) => *quote,
            CommandSourceMap::Identity => return,
        };
        let encode = |text: &mut String, snippet: bool| {
            let encoded = match quote {
                HostQuote::Json => {
                    let encoded = serde_json::to_string(text).expect("string serializes");
                    encoded[1..encoded.len() - 1].to_owned()
                }
                HostQuote::Script(quote) => escape_script_string(text, quote),
            };
            if !snippet || !text.contains('\\') {
                *text = encoded;
                return;
            }
            // Host encoding doubles each backslash. A snippet escape before
            // $ or } belongs to the editor, not the host string. Keep it
            // single, leaving pairs of literal backslashes doubled.
            text.clear();
            let mut slashes = 0;
            for ch in encoded.chars() {
                if matches!(ch, '$' | '}') && slashes % 4 == 2 {
                    text.pop();
                }
                slashes = if ch == '\\' { slashes + 1 } else { 0 };
                text.push(ch);
            }
        };
        for item in items {
            if item.filter_text.is_none() {
                let text = item.text_edit.as_ref().map(|edit| match edit {
                    lsp_types::CompletionTextEdit::Edit(edit) => &edit.new_text,
                    lsp_types::CompletionTextEdit::InsertAndReplace(edit) => &edit.new_text,
                });
                if let Some(text) = text.filter(|text| text.starts_with('"')) {
                    item.filter_text = Some(text.clone());
                }
            }
            if let Some(text) = &mut item.filter_text {
                encode(text, false);
            }
            let snippet = item.insert_text_format == Some(lsp_types::InsertTextFormat::SNIPPET);
            if let Some(text) = &mut item.insert_text {
                encode(text, snippet);
            }
            if let Some(edit) = &mut item.text_edit {
                match edit {
                    lsp_types::CompletionTextEdit::Edit(edit) => {
                        encode(&mut edit.new_text, snippet)
                    }
                    lsp_types::CompletionTextEdit::InsertAndReplace(edit) => {
                        encode(&mut edit.new_text, snippet)
                    }
                }
            }
            for edit in item.additional_text_edits.iter_mut().flatten() {
                encode(&mut edit.new_text, false);
            }
        }
    }
}

/// Positions of one command in its host source. Line indexes cover a whole
/// source, so a request builds each at most once instead of once per position.
pub struct CommandPositions<'a> {
    embedded: &'a EmbeddedMcfunction,
    source: &'a str,
    lines: &'a LineIndex,
    /// The host's own index when the command is the whole source.
    command_lines: LineIndex,
}

impl CommandPositions<'_> {
    /// Lines of [`EmbeddedMcfunction::command`].
    pub fn command_lines(&self) -> &LineIndex {
        &self.command_lines
    }

    /// The position in the command at a host byte offset.
    pub fn command_position(&self, host_offset: usize) -> Position {
        self.command_lines.position(
            &self.embedded.command,
            self.embedded
                .decoded_offset(host_offset)
                .saturating_sub(self.embedded.command_offset),
        )
    }

    /// The host range of a range in the command.
    pub fn host_range(&self, range: LspRange) -> LspRange {
        let len = self.embedded.command.len();
        let start = self.command_lines.offset(len, range.start);
        let end = self.command_lines.offset(len, range.end);
        self.lines
            .byte_range_to_lsp(self.source, self.embedded.host_byte_range(start..end))
    }

    pub fn map_completion_items(&self, mut items: Vec<CompletionItem>) -> Vec<CompletionItem> {
        remap_completion_item_ranges(&mut items, |range| self.host_range(range));
        self.embedded.encode_completion_texts(&mut items);
        items
    }

    pub(crate) fn map_hover(&self, mut hover: Hover) -> Hover {
        hover.range = hover.range.map(|range| self.host_range(range));
        hover
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_adapter_shares_source_without_a_byte_map() {
        let source = salp_revision::Revision::from("# 😀\n".repeat(10_000));
        let index = Arc::new(CommandDocument::parse(source.clone()));
        let entry = ParsedEmbeddedMcfunction::standalone_with_index(Arc::clone(&index));
        assert!(std::ptr::eq(
            source.as_ref(),
            entry.embedded.command.as_ref()
        ));
        assert!(Arc::ptr_eq(&index, &entry.index));
        assert!(matches!(
            entry.embedded.source_map,
            CommandSourceMap::Identity
        ));
        let cloned = entry.clone();
        assert!(std::ptr::eq(
            source.as_ref(),
            cloned.embedded.command.as_ref()
        ));
        assert!(entry.embedded.host().is_none());
        assert_eq!(entry.embedded.decoded_source(), source.as_ref());
        assert_eq!(entry.embedded.source_span(), 0..source.len());
    }

    // Compare against the former byte-map representation, including offsets
    // inside multibyte characters and clamped positions. This protects nested
    // JSON cursor lookup and insertion edits, not just complete token ranges.
    #[test]
    fn identity_mapping_preserves_byte_map_boundaries_and_positions() {
        for source in ["", "\r\n", "say hé😀\r\nsay \"quoted\"\n", "  /say 😀"] {
            let entry = ParsedEmbeddedMcfunction::standalone(source);
            let embedded = &entry.embedded;
            let byte_map = EmbeddedMolang {
                path: HostPath::text(""),
                decoded: source.into(),
                source_span: 0..source.len(),
                source_parts: Vec::new(),
                decoded_byte_spans: source
                    .char_indices()
                    .flat_map(|(start, character)| {
                        std::iter::repeat_n(
                            start..start + character.len_utf8(),
                            character.len_utf8(),
                        )
                    })
                    .collect(),
                version: None,
            };
            let line_index = LineIndex::new(source);
            let positions = embedded.positions(source, &line_index);
            for start in 0..=source.len() + 1 {
                let decoded = byte_map
                    .decoded_byte_spans
                    .partition_point(|span| span.end <= start);
                assert_eq!(
                    embedded.command_offsets_near(start),
                    decoded.saturating_sub(1)..=decoded
                );
                let host_offset = byte_map
                    .decoded_byte_spans
                    .get(start)
                    .map(|span| span.start)
                    .or_else(|| byte_map.decoded_byte_spans.last().map(|span| span.end))
                    .unwrap_or(1);
                assert_eq!(
                    line_index.position(source, embedded.host_offset_for_command_byte(start)),
                    line_index.position(source, host_offset)
                );
                for end in start..=source.len() + 1 {
                    assert_eq!(
                        embedded.host_byte_range(start..end),
                        byte_map.source_span_for(start..end)
                    );
                    let range = LspRange::new(
                        line_index.position(source, start),
                        line_index.position(source, end),
                    );
                    let command_start = line_index.offset(source.len(), range.start);
                    let command_end = line_index.offset(source.len(), range.end);
                    let expected = line_index.byte_range_to_lsp(
                        source,
                        byte_map.source_span_for(command_start..command_end),
                    );
                    assert_eq!(positions.host_range(range), expected);
                }
            }
            for line in 0..=4 {
                for character in 0..=32 {
                    let position = Position::new(line, character);
                    let host = line_index.offset(source.len(), position);
                    let decoded = byte_map
                        .decoded_byte_spans
                        .partition_point(|span| span.end <= host);
                    assert_eq!(
                        positions.command_position(host),
                        line_index.position(source, decoded)
                    );
                }
            }
        }
    }

    #[test]
    fn json_adapter_shares_the_analyzed_command_source() {
        let source = r#"{"commands":[" /say \u00e9😀"]}"#;
        let entries = scan_jsonc_commands(
            source,
            &["/commands/*".into()],
            EmbeddedMcfunctionLeadingSlash::Optional,
        );
        let entry = &entries[0];
        assert!(entry.embedded.command.same(entry.index.ast().revision()));
        assert_eq!(entry.embedded.command(), "say é😀");
        assert_eq!(entry.embedded.decoded_source(), " /say é😀");
        assert_eq!(
            entry.embedded.host().unwrap().path.as_pointer(),
            Some("/commands/0")
        );
    }

    #[test]
    fn normalizes_optional_slash_and_maps_escaped_utf16_source() {
        let source = r#"{"commands":["/say hi\\nthere 😀"]}"#;
        let entries = scan_jsonc_commands(
            source,
            &["/commands/*".into()],
            EmbeddedMcfunctionLeadingSlash::Required,
        );
        let entry = &entries[0].embedded;
        assert_eq!(entry.command(), "say hi\\nthere 😀");
        assert!(entry.had_leading_slash);
        let source_index = LineIndex::new(source);
        let positions = entry.positions(source, &source_index);
        let command = source.find("say").unwrap();
        assert_eq!(positions.command_position(command + 3), Position::new(0, 3));
        assert_eq!(
            positions.host_range(LspRange::new(Position::new(0, 0), Position::new(0, 3))),
            source_index.byte_range_to_lsp(source, command..command + 3)
        );
    }
}

#[cfg(test)]
mod compiled_pointer_tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn document_and_text_scans_build_the_same_commands() {
        let sources = [
            "{/* note */\"items\":[\" /say hé😀\",\"say \\\"quoted\\\"\",\"/say \\u00e9\"],}",
            r#"{"a/b":{"~key":["/say \n","/say x"]},"items":["say y",]}"#,
        ];
        for pointers in [vec!["/items/*"], vec!["/a~1b/~0key/*", "/items/*"]] {
            let bytes = salp_json::pointer_automaton::compile_pointers(&pointers);
            let automaton = salp_json::PointerAutomaton::new(&bytes).unwrap();
            for slash in [
                EmbeddedMcfunctionLeadingSlash::Optional,
                EmbeddedMcfunctionLeadingSlash::Required,
                EmbeddedMcfunctionLeadingSlash::Forbidden,
            ] {
                for source in sources {
                    let calls = RefCell::new(Vec::new());
                    let analyze = |pointer: &str, command: &str| {
                        calls
                            .borrow_mut()
                            .push((pointer.to_owned(), command.to_owned()));
                        Arc::new(CommandDocument::new(command))
                    };
                    let text = salp_molang::scan_jsonc_strings_with_automaton(
                        source,
                        &automaton,
                        |_, _| true,
                    );
                    let text: Vec<_> = text
                        .into_iter()
                        .map(|(_, host)| {
                            ParsedEmbeddedMcfunction::from_host(host, slash, &|path, command| {
                                analyze(path.as_pointer().unwrap(), command)
                            })
                        })
                        .collect();
                    let text_calls = calls.replace(Vec::new());
                    let document = salp_json::JsonDocument::parse(source);
                    let walked: Vec<_> = salp_molang::scan_document_strings_with_automaton(
                        &document,
                        &automaton,
                        |_, _| true,
                    )
                    .into_iter()
                    .map(|(_, host)| {
                        let pointer = host.pointer(&document).unwrap().into_owned();
                        ParsedEmbeddedMcfunction::from_host(host, slash, &|_, command| {
                            analyze(&pointer, command)
                        })
                    })
                    .collect();
                    assert_eq!(text_calls, *calls.borrow());
                    // Walked hosts are nodes; spell them as the text scan does.
                    let transcript = |entries: Vec<ParsedEmbeddedMcfunction>| {
                        entries
                            .into_iter()
                            .map(|entry| {
                                let embedded = entry.embedded;
                                let CommandSourceMap::HostString(host, _) = embedded.source_map
                                else {
                                    unreachable!("a JSON string");
                                };
                                let pointer = host.pointer(&document).unwrap().into_owned();
                                (
                                    EmbeddedMolang {
                                        path: HostPath::text(pointer),
                                        ..host
                                    },
                                    embedded.command,
                                    embedded.command_offset,
                                    embedded.had_leading_slash,
                                    embedded.leading_slash,
                                )
                            })
                            .collect::<Vec<_>>()
                    };
                    assert_eq!(transcript(text), transcript(walked), "{source}");
                }
            }
        }
    }
}

#[cfg(test)]
mod script_literal_tests {
    use super::*;
    use lsp_types::CompletionItem;

    fn literal(source: &str, decoded: &str) -> ParsedEmbeddedMcfunction {
        let start = source.find(['\'', '"']).unwrap();
        let end = source.rfind(source.as_bytes()[start] as char).unwrap();
        ParsedEmbeddedMcfunction::from_script_literal(
            source,
            start + 1..end,
            decoded.into(),
            source.as_bytes()[start],
            EmbeddedMcfunctionLeadingSlash::Forbidden,
            &|command| Arc::new(CommandDocument::new(command)),
        )
        .unwrap()
    }

    #[test]
    fn command_audit_caret_after_script_quote_leaves_the_command() {
        let source = "runCommand('sa')";
        let entry = literal(source, "sa");
        let close = source.rfind(')').unwrap();
        assert!(entry.embedded.contains_host_offset(close - 1));
        assert!(!entry.embedded.contains_host_offset(close));
    }

    #[test]
    fn plain_literals_map_one_byte_each_and_escape_completions_for_their_quote() {
        let source = "runCommand('say hi')";
        let entry = literal(source, "say hi");
        assert_eq!(entry.embedded.command(), "say hi");
        assert_eq!(entry.embedded.host_byte_range(0..3), 12..15);
        assert_eq!(entry.embedded.source_span(), 11..19);
        let mut items = vec![CompletionItem {
            insert_text: Some("tag @s add 'x'\n".into()),
            ..CompletionItem::default()
        }];
        entry.embedded.encode_completion_texts(&mut items);
        assert_eq!(
            items[0].insert_text.as_deref(),
            Some("tag @s add \\'x\\'\\n")
        );
        // A double-quoted literal escapes double quotes, not single ones.
        let entry = literal(r#"runCommand("say hi")"#, "say hi");
        let mut items = vec![CompletionItem {
            insert_text: Some(r#"'a' "b""#.into()),
            ..CompletionItem::default()
        }];
        entry.embedded.encode_completion_texts(&mut items);
        assert_eq!(items[0].insert_text.as_deref(), Some(r#"'a' \"b\""#));
    }

    #[test]
    fn snippet_escapes_are_distinct_from_host_backslashes() {
        let entry = literal("runCommand('say hi')", "say hi");
        let text = r"\$key\} \\${1} \\\$key";
        let mut items = [CompletionItem {
            insert_text_format: Some(lsp_types::InsertTextFormat::SNIPPET),
            insert_text: Some(text.into()),
            filter_text: Some(text.into()),
            ..Default::default()
        }];
        entry.embedded.encode_completion_texts(&mut items);
        assert_eq!(
            items[0].insert_text.as_deref(),
            Some(r"\$key\} \\\\${1} \\\\\$key")
        );
        assert_eq!(
            items[0].filter_text.as_deref(),
            Some(r"\\$key\\} \\\\${1} \\\\\\$key")
        );
    }

    #[test]
    fn escapes_map_their_decoded_bytes_to_the_escape() {
        let source = r"runCommand('say\nhi \x41B\u{43} 😀 \'q\' \
end')";
        let decoded = "say\nhi ABC \u{1F600} 'q' end";
        let entry = literal(source, decoded);
        assert_eq!(entry.embedded.command(), decoded);
        let host =
            |decoded: std::ops::Range<usize>| &source[entry.embedded.host_byte_range(decoded)];
        assert_eq!(host(0..3), "say");
        assert_eq!(host(3..4), r"\n");
        assert_eq!(host(7..8), r"\x41");
        assert_eq!(host(8..9), r"B");
        assert_eq!(host(9..10), r"\u{43}");
        let emoji = decoded.find('\u{1F600}').unwrap();
        assert_eq!(host(emoji..emoji + 4), r"😀");
        // The line continuation decodes to nothing.
        let end = decoded.find("end").unwrap();
        assert_eq!(host(end..end + 3), "end");
        // A high surrogate escape before a non-surrogate escape maps nothing.
        let lone = r"runCommand('say \uD83DA')";
        assert!(ParsedEmbeddedMcfunction::from_script_literal(
            lone,
            12..lone.len() - 2,
            "say \u{FFFD}A".into(),
            b'\'',
            EmbeddedMcfunctionLeadingSlash::Forbidden,
            &|command| Arc::new(CommandDocument::new(command)),
        )
        .is_none());
        // Text that is not what the escapes decode to is not this literal.
        assert!(ParsedEmbeddedMcfunction::from_script_literal(
            source,
            12..source.len() - 2,
            "something else".into(),
            b'\'',
            EmbeddedMcfunctionLeadingSlash::Forbidden,
            &|command| Arc::new(CommandDocument::new(command)),
        )
        .is_none());
    }

    #[test]
    fn escapes_take_hexadecimal_digits_only() {
        for (raw, decoded) in [("\\x41", "A"), ("\\u0041", "A"), ("\\u{41}", "A")] {
            assert!(script_literal_spans(raw, 0, decoded).is_some(), "{raw}");
        }
        for raw in ["\\x+4", "\\u+004", "\\u{+4}"] {
            assert!(script_literal_spans(raw, 0, "\u{4}").is_none(), "{raw}");
        }
    }
}
