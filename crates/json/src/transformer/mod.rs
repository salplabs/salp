//! Top-level `@transformer` comment DSL.

mod editor;
mod parser;
pub use editor::{TransformerCompletion, TransformerToken, TransformerTokenKind};

pub use parser::{
    parse_revision_comment, parse_top_level_comment, parse_transformer_statements, ParseError,
    TextRange, TransformerArgument, TransformerComment, TransformerParseDiagnostic,
    TransformerStatement, TransformerSyntax,
};
