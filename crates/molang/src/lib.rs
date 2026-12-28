//! Native Molang support for Salp.
//!
//! The crate deliberately separates parsing from execution: a parsed expression
//! is reusable and the embedding application owns query/variable storage through
//! [`MolangHost`].

#![allow(clippy::result_large_err)]

use std::ops::Range;

pub use salp_editor_types::{MolangContext, MolangQueryPolicy, MolangVariableOwner};

mod argument_completion;
pub use argument_completion::{decode_argument_literal, MolangArgumentCompletion};

pub mod ast;
pub mod custom_syntax;
pub mod definitions;
pub mod diagnostics;
mod easing;
pub mod engine;
pub mod evaluator;
mod execution;
mod format;
pub mod json_host;
pub mod language_service;
pub use salp_molang_syntax::lexer;
mod math_builtin;
pub mod minifier;
pub mod parser;
pub mod program;
mod rearrange;
mod semantic_tokens;
mod value;
pub mod walk;

pub use ast::{
    BinaryOp, MolangDocument, MolangKind, MolangList, MolangNode, NodeId, Path, PostfixOp,
    RedirectedAccess, UnaryOp, VariableAccess,
};
pub use custom_syntax::{
    lower_custom_syntax, lower_custom_syntax_strict, try_lower_custom_syntax, CustomDiagnostic,
    CustomDiagnosticKind, CustomLowering, CustomParseError, CustomSyntaxError,
};
pub use diagnostics::{
    create_diagnostic, display_message, format_diagnostic, format_diagnostics,
    from_parse as diagnostic_from_parse, has_errors, has_warnings, line_column, parse_help, sort,
    DiagnosticInfo, Severity, CODE_ARGUMENT_TYPE, CODE_CONSTANT_CALL, CODE_MISSING_ARGUMENT,
    CODE_PARSE, CODE_QUERY_CONTEXT, CODE_QUERY_UNAVAILABLE, CODE_TOKENIZE,
    CODE_UNEXPECTED_ARGUMENT, CODE_UNKNOWN_MATH, CODE_UNKNOWN_QUERY,
};
pub use engine::MolangEngine;
pub use json_host::{
    pointer_matches, scan_document_strings_with_automaton, scan_jsonc_strings,
    scan_jsonc_strings_with_automaton, validate_jsonc_molang, ByteSpans, EmbeddedMolang, HostPath,
    JsonMolangDiagnostic,
};
pub use lexer::{Lexer, TokenDiagnostic, TokenKind};
pub use math_builtin::MathBuiltin;
pub use semantic_tokens::{SemanticKind, SemanticSpan};
pub use value::{MapHost, MolangHost, MolangValue, MolangValues};
pub use walk::walk;

pub use evaluator::{execute, try_execute, MolangRuntimeError};
pub use language_service::{MolangLanguageService, MolangSchema, MolangSource};
pub use minifier::{
    expression_is_static, minify, minify_string, resolve_static, transform_custom_syntax,
    try_transform_custom_syntax, MinificationContext, TransformError,
};
pub use parser::{
    parse, parse_expression, parse_shared, parse_strict, MolangError, ParseDiagnostic, Parsed,
    ParsedEmbeddedMolang, VariableExpression,
};

/// A byte range in a Molang source document.
pub type Span = Range<usize>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantic_tokens::semantic_spans;
    use lsp_types::{Documentation, HoverContents, MarkupContent, Position};
    #[test]
    fn parses_executes_and_minifies() {
        let parsed = parse("v.long=math.sin(90)+1;v.long++");
        assert!(
            parsed.diagnostics().is_empty(),
            "{:?}",
            parsed.diagnostics()
        );
        let mut host = MapHost::default();
        assert_eq!(
            execute(&parsed.expression, &mut host),
            MolangValue::Number(2.0)
        );
        let mut context = MinificationContext::default();
        assert!(minify(&parsed.expression, &mut context)
            .to_string()
            .contains("v.v0"));
    }
    #[test]
    fn lsp_utf16() {
        let service = MolangLanguageService::default();
        assert!(!service.diagnostics("v.x=@").is_empty());
        let math_max = service
            .completions("math.", Position::new(0, 5))
            .into_iter()
            .find(|item| item.label == "math.max")
            .expect("math.max completion");
        assert_eq!(math_max.insert_text.as_deref(), Some("max"));
        assert_eq!(math_max.detail, None);
        assert!(math_max.documentation.is_none());
        let documented_math_max = service
            .completions_with_documentation("math.", Position::new(0, 5))
            .into_iter()
            .find(|item| item.label == "math.max")
            .expect("documented math.max completion");
        assert!(matches!(
            documented_math_max.documentation,
            Some(Documentation::MarkupContent(MarkupContent { value, .. }))
                if value.contains("### `math.max(A: number, B: number) → number`")
                    && value.contains("Return the higher of A and B")
        ));
        let hover = service
            .hover("math.sin(1)", Position::new(0, 5))
            .expect("math.sin hover");
        assert!(matches!(
            hover.contents,
            HoverContents::Markup(MarkupContent { value, .. })
                if value.contains("### `math.sin(degrees: number) → number`")
                    && value.contains("Sine of value in degrees")
        ));
        let query_hover = service
            .hover("query.is_baby", Position::new(0, 13))
            .expect("query.is_baby hover");
        assert!(matches!(
            query_hover.contents,
            HoverContents::Markup(MarkupContent { value, .. })
                if value.contains("### `query.is_baby → number`")
                    && value.contains("Returns 1.0 if the entity is a baby")
        ));
    }

    #[test]
    fn parsed_semantic_spans_and_completion_indexes_preserve_results() {
        let source = "return '😀'\nreturn math.sin(1) // note";
        let parsed = parse(source);
        let service = MolangLanguageService::default();
        assert!(!parsed.semantic_spans().is_empty());
        assert_eq!(parsed.semantic_spans(), &semantic_spans(source)[..]);
        assert_eq!(
            service.semantic_tokens(source),
            service.semantic_tokens_parsed(source, &parsed)
        );
        assert_eq!(
            service.diagnostics(source),
            service.diagnostics_parsed(source, &parsed)
        );
        assert_eq!(
            serde_json::to_value(
                service.signature_help("math.clamp(1, 0, 2", Position::new(0, 18))
            )
            .unwrap(),
            serde_json::to_value(service.signature_help_parsed(
                "math.clamp(1, 0, 2",
                Position::new(0, 18),
                &parse("math.clamp(1, 0, 2")
            ))
            .unwrap()
        );
        let parsed_items = service.completions_parsed(source, Position::new(1, 13), &parsed);
        let source_items = service.completions(source, Position::new(1, 13));
        assert_eq!(
            parsed_items
                .iter()
                .map(|item| &item.label)
                .collect::<Vec<_>>(),
            source_items
                .iter()
                .map(|item| &item.label)
                .collect::<Vec<_>>()
        );
        let shared = MolangLanguageService::default();
        let shared_source = shared.completions("math.", Position::new(0, 5));
        let shared_parsed =
            shared.completions_parsed("math.", Position::new(0, 5), &parse("math."));
        assert_eq!(shared_source, shared_parsed);
        assert!(shared_parsed
            .iter()
            .any(|item| item.label == "math.lerprotate"));
    }

    #[test]
    fn invalid_unicode_reports_character_aligned_diagnostics() {
        let source = "query.is_baby 😀 // emoji";
        let parsed = parse(source);
        assert!(parsed.diagnostics().iter().any(|diagnostic| {
            source.is_char_boundary(diagnostic.span.start as usize)
                && source.is_char_boundary(diagnostic.span.end as usize)
        }));

        let service = MolangLanguageService::default();
        let diagnostics = service.diagnostics_parsed(source, &parsed);
        assert!(!diagnostics.is_empty());
        let semantic = service.semantic_tokens_parsed(source, &parsed);
        assert_eq!(semantic, service.semantic_tokens(source));
    }

    #[test]
    fn lsp_catalog_completes_queries_and_validates_builtins() {
        let service = MolangLanguageService::default();
        assert!(service
            .completions("query.is_b", Position::new(0, 10))
            .iter()
            .any(|item| item.label == "query.is_baby"));
        assert!(service.diagnostics("math.not_real(1)").iter().any(|item| {
            item.code.as_ref().is_some_and(|code| {
                code == &lsp_types::NumberOrString::String("salp::molang::unknown_math".into())
            })
        }));
        assert!(service
            .diagnostics("query.not_real")
            .iter()
            .any(|item| item.severity == Some(lsp_types::DiagnosticSeverity::WARNING)));
        assert_eq!(
            service
                .signature_help("math.clamp(1, 0, 2", Position::new(0, 18))
                .unwrap()
                .active_parameter,
            Some(2)
        );
    }

    #[test]
    fn lsp_catalog_respects_the_project_target_version() {
        let service = MolangLanguageService::default().with_target_version(Some("1.17.30".into()));
        assert!(!service
            .completions("query.anger", Position::new(0, 11))
            .iter()
            .any(|item| item.label == "query.anger_level"));
        assert!(service.diagnostics("query.anger_level").iter().any(|item| {
            item.code.as_ref().is_some_and(|code| {
                code == &lsp_types::NumberOrString::String("salp::molang::query_unavailable".into())
            })
        }));
    }

    #[test]
    fn lsp_validates_builtin_call_shape_and_literal_types() {
        let service = MolangLanguageService::default();
        let codes = |source| {
            service
                .diagnostics(source)
                .into_iter()
                .filter_map(|diagnostic| diagnostic.code)
                .collect::<Vec<_>>()
        };
        assert!(codes("math.sin(variable.angle)").is_empty());
        assert!(
            codes("q.is_baby()").contains(&lsp_types::NumberOrString::String(
                "salp::molang::constant_call".into(),
            ))
        );
        assert!(
            codes("query.all(1, 2)").contains(&lsp_types::NumberOrString::String(
                "salp::molang::missing_argument".into(),
            ))
        );
        assert!(
            codes("query.any_tag('a', 1)").contains(&lsp_types::NumberOrString::String(
                "salp::molang::argument_type".into(),
            ))
        );
    }

    #[test]
    fn lsp_builtin_diagnostics_explain_fix_and_highlight_relevant_text() {
        let service = MolangLanguageService::default();
        let missing = service
            .diagnostics("math.sin()")
            .into_iter()
            .find(|diagnostic| {
                diagnostic.code
                    == Some(lsp_types::NumberOrString::String(
                        "salp::molang::missing_argument".into(),
                    ))
            })
            .expect("missing argument diagnostic");
        assert_eq!(missing.range.start.character, 8);
        assert_eq!(missing.range.end.character, 10);
        assert!(missing.message.contains("`math.sin` expects 1 argument"));
        assert!(missing.message.contains("help: Add the missing argument"));
        assert_eq!(
            missing.data.as_ref().and_then(|data| data.get("help")),
            Some(&serde_json::json!(
                "Add the missing argument(s) shown in signature help."
            ))
        );

        let extra = service
            .diagnostics("math.sin(1, 2)")
            .into_iter()
            .find(|diagnostic| {
                diagnostic.code
                    == Some(lsp_types::NumberOrString::String(
                        "salp::molang::unexpected_argument".into(),
                    ))
            })
            .expect("unexpected argument diagnostic");
        assert_eq!(extra.range.start.character, 12);
        assert_eq!(extra.range.end.character, 13);
        assert!(extra.message.contains("remove 1 argument"));

        let type_error = service
            .diagnostics("math.sin('angle')")
            .into_iter()
            .find(|diagnostic| {
                diagnostic.code
                    == Some(lsp_types::NumberOrString::String(
                        "salp::molang::argument_type".into(),
                    ))
            })
            .expect("argument type diagnostic");
        assert!(type_error.message.contains(
            "argument `degrees` of `math.sin` must be number, but this expression is string"
        ));
        assert_eq!(type_error.range.start.character, 9);
        assert_eq!(type_error.range.end.character, 16);
    }

    #[test]
    fn lsp_parser_diagnostics_include_actionable_help() {
        let diagnostic = MolangLanguageService::default()
            .diagnostics("math.sin(1")
            .into_iter()
            .find(|diagnostic| {
                diagnostic.code
                    == Some(lsp_types::NumberOrString::String(
                        diagnostics::CODE_PARSE.into(),
                    ))
            })
            .expect("parse diagnostic");
        assert!(diagnostic.message.contains("expected `)`"));
        assert!(diagnostic
            .message
            .contains("help: add the closing parenthesis"));
        assert_eq!(
            diagnostic.data.as_ref().and_then(|data| data.get("help")),
            Some(&serde_json::json!("add the closing parenthesis"))
        );
    }

    #[test]
    fn lsp_signature_help_tracks_nested_calls() {
        let service = MolangLanguageService::default();
        let help = service
            .signature_help("math.clamp(1, math.sin(2", Position::new(0, 23))
            .unwrap();
        assert_eq!(help.active_parameter, Some(0));
        assert_eq!(
            help.signatures[0].label,
            "math.sin(degrees: number) → number"
        );
        assert_eq!(
            help.signatures[0].documentation,
            Some(Documentation::String("Sine of value in degrees".into()))
        );
    }
}
