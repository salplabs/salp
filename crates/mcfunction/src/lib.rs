//! Minecraft Bedrock `.mcfunction` command validation and completions.

pub use salp_language_analysis::{
    CommandAst, CommandSyntax, NodeId, SyntaxField, SyntaxIssue, SyntaxKind, SyntaxNode,
    SyntaxNodeRef, SyntaxView,
};

mod catalog;
pub mod compiled;
mod complete;
mod embedded;
mod features;
mod match_type;
mod position;
mod regions;
mod resolve;
mod schema;
mod semantic_tokens;
mod service;
mod structured;
mod table;
mod tokenize;
mod validate;

pub use catalog::{
    ArgumentType, Arguments, CatalogError, Command, CommandArgument, CommandCatalog,
    CompletionSpec, Fields,
};
pub use complete::{
    completions_at, completions_at_with_documentation, hover_at, hover_at_with_provider,
    signature_help_at,
};
pub use embedded::{
    scan_jsonc_commands, scan_jsonc_commands_with_analysis, CommandPositions, EmbeddedMcfunction,
    ParsedEmbeddedMcfunction,
};
pub use features::{
    byte_range_to_lsp, document_symbols, folding_ranges, format_document, function_name_for_rename,
    function_name_from_path, function_path_from_name, function_reference_at, function_references,
    normalize_function_name, CommandDocument, CommandLine, FunctionDefinition, FunctionReference,
    FunctionWorkspaceIndex, IndexedFunctionReference, McfunctionPresentation,
};
pub use match_type::{
    is_argument_type, str_match, str_match_array, string_argument_match, MatchResult,
};
pub use position::{byte_to_lsp_character, lsp_character_to_byte_offset};
pub use resolve::{
    hover_description_for_token, next_completion_arguments, resolve_command, ArgumentBinding,
    BoundCommand, BoundNode,
};
pub use schema::{CompletionCandidate, EmptySchemaProvider, SchemaValueProvider};
pub use service::{
    EmbeddedJsonArgument, McfunctionLanguageService, McfunctionSchema, McfunctionSource,
};
pub use table::Values;
pub use tokenize::{parse_selector_filter_args, strip_command_comment, Token};
pub use validate::validate_line;
