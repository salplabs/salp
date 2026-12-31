//! Minecraft-oriented JSONC documents and Salp `@transformer` comment grammar.
//!
//! [`JsonDocument`] is the one JSON parser: a recovering, arena-backed
//! document read through borrowed views, serde, a verbatim writer, or a raw
//! buffer for JavaScript.
//!
//! Layout matches the 2023 `salp_json` crate: nested `json` and `transformer`
//! modules. Bedrock schemas live in `salp_bedrock_catalog`; project indexes and pack graphs
//! live in `salp_bedrock`.

pub mod document;
mod fuzzy;
pub mod json;
pub mod source;
pub mod transformer;
mod value_de;

mod line_comment;
pub mod pointer_automaton;
mod read;

pub use document::{
    decode_string_literal, from_node, from_str, write_quoted, ChangedValue, DocRef,
    DocumentBuilder, DocumentChange, EditSource, EditedValue, JsRewrites, JsonArray, JsonDeError,
    JsonDocument, JsonElements, JsonEntries, JsonIndex, JsonIssue, JsonIssueKind, JsonKey,
    JsonKind, JsonMember, JsonMembers, JsonNode, JsonObject, JsonPath, JsonPathPart, JsonReadError,
    JsonWriteOptions, NodeId, ProjectionError, StringWriter, TextChange, TextChanges, Within,
    MAX_NESTING,
};
/// Said by both decoders, so it reads the same for a config and a request.
pub(crate) const ARRAY_FOR_OBJECT: &str =
    "expected an object with named fields (`{ ... }`), found an array (`[ ... ]`)";

pub use fuzzy::{ascii_letters, fuzzy_completion_score, FuzzyQuery};
pub use salp_syntax::{Comment, CommentKind, Severity, Span, Trivia};

pub(crate) use json::push_pointer_segment;
pub use json::{
    decode_pointer_segment, decode_pointer_segment_cow, escape_pointer_segment,
    escape_pointer_segment_cow, json_pointer_range, json_pointer_range_with_tokens, JsonDiagnostic,
    JsonDiagnosticSeverity, JsonParseError,
};
pub use line_comment::parse_line_top_level_comment;
pub use pointer_automaton::{PointerAutomaton, PointerNfa, PointerRule, PointerState};
pub use read::{JsonRead, JsonView};
pub use source::{
    for_each_token, format_jsonc, format_jsonc_with_strings, format_jsonc_with_tokens,
    json_path_at, json_pointer_at, json_pointer_at_with_tokens, minify_json, Indent,
    JsonPathSegment, JsonSource, JsonSourceIndex, JsonSourceToken, JsonSourceTokenKind, JsonTokens,
};
pub use transformer::{
    parse_revision_comment, parse_top_level_comment, parse_transformer_statements, ParseError,
    TextRange, TransformerArgument, TransformerComment, TransformerParseDiagnostic,
    TransformerStatement, TransformerSyntax,
};
pub use value_de::from_value;

pub use salp_syntax::{JsonSyntax, Revision};
