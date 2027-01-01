//! Molang parser implementation.

use miette::{Diagnostic, NamedSource, SourceSpan};
use salp_text::LineIndex;
use thiserror::Error;

use crate::ast::{BinaryOp, Kind, MolangDocument, NodeId, PostfixOp, UnaryOp};
use crate::json_host::EmbeddedMolang;
use crate::lexer::{self, SpannedToken, TokenKind};
use crate::math_builtin::MathBuiltin;
use crate::semantic_tokens::{semantic_spans_with_trivia, SemanticSpan, SemanticSpans};
use crate::{MolangVersion, Span};

mod variables;
pub use variables::VariableExpression;

pub use salp_molang_syntax::{diagnostic_message, MolangIssueKind, ParseDiagnostic};

/// Recovering parse result used by IDEs and host-document validation.
#[derive(Debug, Clone)]
pub struct Parsed {
    pub expression: MolangDocument,
    /// The parser's tokens, kept so editor metadata can be derived on demand.
    pub(crate) tokens: smallvec::SmallVec<[SpannedToken; 4]>,
    redirect_scopes: smallvec::SmallVec<[Span; 1]>,
    semantic_spans: std::sync::OnceLock<SemanticSpans>,
    line_index: std::sync::OnceLock<LineIndex>,
    pub(crate) paths: std::sync::OnceLock<Vec<String>>,
}

/// An embedded Molang string and the parser result retained for its host
/// document version.  Editor integrations can pass these entries back to the
/// language service so completion, diagnostics, and host-document features
/// do not reparse the same string for every request.
#[derive(Debug, Clone)]
pub struct ParsedEmbeddedMolang {
    pub context: std::sync::Arc<crate::MolangContext>,
    pub embedded: EmbeddedMolang,
    pub parsed: std::sync::Arc<Parsed>,
}
impl Parsed {
    /// Literal contents and decoded-script ranges from retained tokens.
    pub fn string_literals(&self) -> impl Iterator<Item = (Span, &str)> {
        self.tokens
            .iter()
            .filter(|token| token.kind == TokenKind::String)
            .map(|token| (token.span.range(), token.text(self.expression.source())))
    }

    pub(crate) fn is_redirected_at(&self, offset: usize) -> bool {
        self.redirect_scopes
            .iter()
            .any(|span| span.start <= offset && offset <= span.end)
    }

    /// Semantic spans for this exact source version, computed on first use:
    /// execution and validation never need them.
    pub fn semantic_spans(&self) -> &[SemanticSpan] {
        self.semantic_spans.get_or_init(|| {
            semantic_spans_with_trivia(
                self.expression.source(),
                &self.tokens,
                self.expression.trivia(),
            )
        })
    }

    pub(crate) fn line_index(&self) -> &LineIndex {
        self.line_index
            .get_or_init(|| LineIndex::new(self.expression.source()))
    }

    pub fn has_errors(&self) -> bool {
        self.expression.has_errors()
    }
    /// The expression's syntax issues.
    pub fn diagnostics(&self) -> &[ParseDiagnostic] {
        self.expression.issues()
    }
}

/// Strict parser error with Miette source context.
#[derive(Debug, Error, Diagnostic)]
#[error("invalid Molang expression")]
#[diagnostic(code(salp::molang::parse), help("fix the highlighted Molang syntax"))]
pub struct MolangError {
    #[source_code]
    pub source_code: NamedSource<String>,
    #[label]
    pub span: SourceSpan,
    pub diagnostics: Vec<ParseDiagnostic>,
}

/// Parse source and recover enough AST to report all local errors.
pub fn parse(source: &str) -> Parsed {
    parse_shared(salp_revision::Revision::from(source))
}

/// Parse source using an explicit [`MolangVersion`].
pub fn parse_with_version(source: &str, version: MolangVersion) -> Parsed {
    parse_shared_with_version(salp_revision::Revision::from(source), version)
}

pub fn parse_shared(source: impl Into<salp_revision::Revision>) -> Parsed {
    parse_shared_internal(source.into(), MolangVersion::LATEST, false)
}

/// Parse a shared source revision using an explicit [`MolangVersion`].
pub fn parse_shared_with_version(
    source: impl Into<salp_revision::Revision>,
    version: MolangVersion,
) -> Parsed {
    parse_shared_internal(source.into(), version, true)
}

fn parse_shared_internal(
    source: salp_revision::Revision,
    version: MolangVersion,
    version_explicit: bool,
) -> Parsed {
    if let Some((dot, uppercase)) = simple_path_dot(&source) {
        let tokens = smallvec::SmallVec::from_buf(lexer::path_pair_tokens(dot, source.len()));
        return Parsed {
            expression: path_document(source, dot, uppercase, version, version_explicit),
            tokens,
            redirect_scopes: smallvec::SmallVec::new(),
            semantic_spans: std::sync::OnceLock::new(),
            line_index: std::sync::OnceLock::new(),
            paths: std::sync::OnceLock::new(),
        };
    }
    let parser = Parser::<false>::new(&source, source.clone(), version, version_explicit);
    let (expression, tokens, redirect_scopes) = parser.parse_document_with_tokens();
    let tokens = smallvec::SmallVec::from_vec(tokens);
    Parsed {
        redirect_scopes,
        expression,
        tokens,
        semantic_spans: std::sync::OnceLock::new(),
        line_index: std::sync::OnceLock::new(),
        paths: std::sync::OnceLock::new(),
    }
}
/// Parse for execution/build tools without computing editor metadata.
/// Use [`parse`] for language-service requests.
pub fn parse_expression(source: &str) -> MolangDocument {
    parse_expression_internal(source, MolangVersion::LATEST, false)
}

/// Parse for execution/build tools using an explicit [`MolangVersion`].
pub fn parse_expression_with_version(source: &str, version: MolangVersion) -> MolangDocument {
    parse_expression_internal(source, version, true)
}

fn parse_expression_internal(
    source: &str,
    version: MolangVersion,
    version_explicit: bool,
) -> MolangDocument {
    if let Some((dot, uppercase)) = simple_path_dot(source) {
        return path_document(
            salp_revision::Revision::from(source),
            dot,
            uppercase,
            version,
            version_explicit,
        );
    }
    Parser::<true>::new(
        source,
        salp_revision::Revision::from(source),
        version,
        version_explicit,
    )
    .parse_document()
}

fn simple_path_dot(source: &str) -> Option<(usize, bool)> {
    lexer::path_pair(source).filter(|&(dot, _)| !lexer::is_keyword(&source[..dot]))
}

fn path_document(
    source: salp_revision::Revision,
    dot: usize,
    uppercase: bool,
    version: MolangVersion,
    version_explicit: bool,
) -> MolangDocument {
    if !uppercase {
        return MolangDocument::lowercase_pair(source, dot, version, version_explicit);
    }
    let end = source.len();
    let mut ast = MolangDocument::new(source);
    ast.version = version;
    ast.version_explicit = version_explicit;
    let head = ast.text(0..dot, true);
    let member = ast.text(dot + 1..end, true);
    let path = ast.path(&[head, member]);
    ast.root = ast.push(Kind::Path(path), 0..end);
    ast
}

/// Parse source, returning a Miette diagnostic when syntax is invalid.
pub fn parse_strict(source: &str, name: impl Into<String>) -> Result<MolangDocument, MolangError> {
    parse_strict_internal(source, name, MolangVersion::LATEST, false)
}

/// Parse source strictly using an explicit [`MolangVersion`].
pub fn parse_strict_with_version(
    source: &str,
    name: impl Into<String>,
    version: MolangVersion,
) -> Result<MolangDocument, MolangError> {
    parse_strict_internal(source, name, version, true)
}

fn parse_strict_internal(
    source: &str,
    name: impl Into<String>,
    version: MolangVersion,
    version_explicit: bool,
) -> Result<MolangDocument, MolangError> {
    let mut parsed = parse_expression_internal(source, version, version_explicit);
    if let Some(first) = parsed.issues.first() {
        Err(MolangError {
            source_code: NamedSource::new(name.into(), source.to_owned()),
            span: first.span.range().into(),
            diagnostics: std::mem::take(&mut parsed.issues),
        })
    } else {
        Ok(parsed)
    }
}

pub(crate) fn parse_preview_expression<const HOST_NUMBERS: bool>(source: &str) -> MolangDocument {
    if let Some((dot, uppercase)) = simple_path_dot(source) {
        return path_document(
            salp_revision::Revision::from(source),
            dot,
            uppercase,
            MolangVersion::LATEST,
            false,
        );
    }
    Parser::<false, HOST_NUMBERS>::new(
        source,
        salp_revision::Revision::from(source),
        MolangVersion::LATEST,
        false,
    )
    .with_preview()
    .parse_document()
}

pub(crate) const PREVIEW_MAX_DEPTH: usize = 64;

// Pratt parsing expressed as continuations, never Rust call-stack frames.
// Lists share one scratch vector; the final child IDs live in the arena.
#[derive(Debug)]
enum Task {
    Expr(u8),
    ExitExpr,
    Postfix(u8),
    Infix(u8),
    Unary(UnaryOp, usize),
    Return(usize),
    Group(usize),
    Binary(NodeId, TokenKind, u8),
    BranchAssign(NodeId),
    Yes(NodeId, u8),
    No(NodeId, NodeId),
    Index(NodeId),
    List(ListKind, usize, usize),
    Collected(ListKind, usize, usize),
    LoopFirst(usize, bool),
    LoopSecond(usize, NodeId, bool),
    LoopThird(usize, NodeId, NodeId),
}
#[derive(Debug, Clone, Copy)]
enum ListKind {
    Array,
    Block,
    Call(NodeId),
}
#[derive(Clone)]
struct Token {
    kind: TokenKind,
    span: Span,
}
impl From<SpannedToken> for Token {
    fn from(token: SpannedToken) -> Self {
        Self {
            kind: token.kind,
            span: token.span.range(),
        }
    }
}
impl Token {
    fn text<'a>(&self, source: &'a str) -> &'a str {
        SpannedToken {
            kind: self.kind,
            span: salp_syntax::Span::from_usize(self.span.start, self.span.end),
        }
        .text(source)
    }
}
// Compare eight ASCII bytes in parallel. Masking the high bits prevents
// carries across lanes, and the original high bits exclude UTF-8 bytes.
fn needs_case_fold(source: &str) -> bool {
    const HIGH: u64 = 0x8080_8080_8080_8080;
    let (chunks, rest) = source.as_bytes().as_chunks::<8>();
    for &chunk in chunks {
        let bytes = u64::from_ne_bytes(chunk);
        let ascii = bytes & !HIGH;
        let from_a = ascii + 0x3f3f_3f3f_3f3f_3f3f;
        let after_z = ascii + 0x2525_2525_2525_2525;
        if from_a & !after_z & !bytes & HIGH != 0 {
            return true;
        }
    }
    rest.iter().any(u8::is_ascii_uppercase)
}

/// Scratch owned by one formatting pass. Only changed expressions need
/// syntax validation. Reuse their token buffer and arena across literals.
#[derive(Default)]
pub struct ExpressionFormatter {
    tokens: Vec<SpannedToken>,
    diagnostics: Vec<ParseDiagnostic>,
    arena: Option<MolangDocument>,
}

impl ExpressionFormatter {
    /// Return true only when `out` contains a valid replacement.
    pub fn rewrite(&mut self, source: &str, out: &mut String) -> bool {
        if source.len() > u32::MAX as usize {
            return false;
        }
        self.tokens.clear();
        self.diagnostics.clear();
        lexer::lex_into(
            source,
            lexer::PARSER_MODE,
            &mut self.diagnostics,
            &mut self.tokens,
            |t| t,
        );
        out.clear();
        if !self.diagnostics.is_empty() || !crate::format::write_tokens(source, &self.tokens, out) {
            return false;
        }
        let owner = salp_revision::Revision::from(source);
        let ast = match self.arena.take() {
            Some(mut ast) => {
                ast.reset_parse(owner);
                ast
            }
            None => MolangDocument::new(owner),
        };
        let eof = *self.tokens.last().expect("lexer emits Eof");
        let parser = Parser::<false>::from_parts(
            source,
            std::mem::take(&mut self.tokens),
            eof,
            Vec::new(),
            std::mem::take(&mut self.diagnostics),
            ast,
        );
        let (mut ast, tokens, _) = parser.parse_document_with_tokens();
        self.tokens = tokens;
        self.diagnostics = std::mem::take(&mut ast.issues);
        self.arena = Some(ast);
        self.diagnostics.is_empty()
    }
}

struct Parser<'a, const STREAM: bool, const HOST_NUMBERS: bool = false> {
    fold: bool,
    redirect_scopes: smallvec::SmallVec<[Span; 1]>,
    lookahead: SpannedToken,
    lexical: Vec<ParseDiagnostic>,
    source: &'a str,
    tokens: Vec<SpannedToken>,
    index: usize,
    diagnostics: Vec<ParseDiagnostic>,
    ast: MolangDocument,
    version: MolangVersion,
    preview: bool,
    depth: usize,
    tasks: smallvec::SmallVec<[Task; 32]>,
    scratch: smallvec::SmallVec<[NodeId; 16]>,
}
impl<'a, const STREAM: bool, const HOST_NUMBERS: bool> Parser<'a, STREAM, HOST_NUMBERS> {
    fn new(
        source: &'a str,
        owner: salp_revision::Revision,
        version: MolangVersion,
        version_explicit: bool,
    ) -> Self {
        let mut diagnostics = Vec::new();
        let mut text_count = 0;
        let mut separators = 0;
        let mut lexical = Vec::new();
        let mut lookahead = SpannedToken {
            kind: TokenKind::Eof,
            span: salp_syntax::Span::empty(0),
        };
        let tokens = if source.len() > u32::MAX as usize {
            diagnostics.push(salp_syntax::Issue::new(
                MolangIssueKind::TooLarge,
                salp_syntax::Span::empty(0),
            ));
            vec![lookahead]
        } else if STREAM {
            lookahead = lexer::next_runtime(source, 0, &mut lexical);
            Vec::new()
        } else {
            lexer::lex_with(source, lexer::PARSER_MODE, &mut diagnostics, |token| {
                text_count += matches!(token.kind, TokenKind::Ident | TokenKind::String) as usize;
                separators += matches!(token.kind, TokenKind::Semi | TokenKind::Comma) as usize;
                token
            })
        };
        let mut ast = MolangDocument::new(owner);
        ast.version = version;
        ast.version_explicit = version_explicit;
        if STREAM {
            let estimate = source.len().min(1024);
            let separators = if estimate < 48 { 0 } else { estimate / 16 };
            ast.reserve_parse(estimate / 3, estimate / 6, separators);
        } else {
            ast.reserve_parse(tokens.len(), text_count, separators);
        }
        Self::from_parts(source, tokens, lookahead, lexical, diagnostics, ast)
    }

    fn from_parts(
        source: &'a str,
        tokens: Vec<SpannedToken>,
        lookahead: SpannedToken,
        lexical: Vec<ParseDiagnostic>,
        diagnostics: Vec<ParseDiagnostic>,
        ast: MolangDocument,
    ) -> Self {
        let version = ast.version;
        Self {
            source,
            fold: source.len() > 16384 || needs_case_fold(source),
            tokens,
            index: 0,
            redirect_scopes: smallvec::SmallVec::new(),
            lookahead,
            lexical,
            diagnostics,
            ast,
            version,
            preview: false,
            depth: 0,
            tasks: smallvec::SmallVec::new(),
            scratch: smallvec::SmallVec::new(),
        }
    }
    fn with_preview(mut self) -> Self {
        self.preview = true;
        if self
            .tokens
            .iter()
            .any(|token| matches!(token.kind, TokenKind::PlusPlus | TokenKind::MinusMinus))
        {
            let mut split = Vec::with_capacity(self.tokens.len());
            for token in self.tokens {
                let kind = match token.kind {
                    TokenKind::PlusPlus => TokenKind::Plus,
                    TokenKind::MinusMinus => TokenKind::Minus,
                    _ => {
                        split.push(token);
                        continue;
                    }
                };
                split.extend([
                    SpannedToken {
                        kind,
                        span: salp_syntax::Span::new(token.span.start, token.span.start + 1),
                    },
                    SpannedToken {
                        kind,
                        span: salp_syntax::Span::new(token.span.start + 1, token.span.end),
                    },
                ]);
            }
            self.tokens = split;
        }
        if self.tokens.len() > 16384 {
            self.issue(MolangIssueKind::PreviewTokens, 0..self.source.len());
            self.index = self.tokens.len() - 1;
        }
        self
    }
    fn current(&self) -> Token {
        if STREAM {
            self.lookahead.into()
        } else {
            self.tokens[self.index].into()
        }
    }
    fn bump(&mut self) -> Token {
        let token = self.current();
        if token.kind != TokenKind::Eof {
            if STREAM {
                self.lookahead =
                    lexer::next_runtime(self.source, token.span.end, &mut self.lexical);
            } else {
                self.index += 1;
            }
        }
        token
    }
    fn at(&self, kind: TokenKind) -> bool {
        self.current().kind == kind
    }
    fn eat(&mut self, kind: TokenKind) -> Option<Token> {
        self.at(kind).then(|| self.bump())
    }
    fn issue(&mut self, kind: MolangIssueKind, span: Span) {
        self.diagnostics.push(salp_syntax::Issue::new(
            kind,
            salp_syntax::Span::from_usize(span.start, span.end),
        ));
    }
    fn expect(&mut self, kind: TokenKind, issue: MolangIssueKind) -> Token {
        if self.at(kind) {
            self.bump()
        } else {
            let span = self.current().span.clone();
            self.issue(issue, span.clone());
            Token { kind, span }
        }
    }
    fn span(&self, id: NodeId) -> Span {
        self.ast.nodes[id].span.range()
    }
    /// A complete atom needs no Pratt continuations. This uses the same
    /// lexer, text handling and node layout as the recovering parser.
    fn complete_atom(&mut self) -> Option<NodeId> {
        if STREAM || self.index != 0 {
            return None;
        }
        let first = self.tokens.first().copied()?;
        if self.tokens.len() == 2 && first.kind == TokenKind::Number {
            let value = self.number(first.text(self.source));
            return Some(self.ast.push(Kind::Number(value), first.span.range()));
        }
        if self.tokens.len() == 2 && first.kind == TokenKind::String {
            let start = first.span.start as usize + 1;
            let text = self
                .ast
                .text(start..start + first.text(self.source).len(), false);
            return Some(self.ast.push(Kind::String(text), first.span.range()));
        }
        if first.kind != TokenKind::Ident || !self.tokens.len().is_multiple_of(2) {
            return None;
        }
        let head = first.text(self.source);
        if self.tokens.len() == 2 {
            let number = if head.eq_ignore_ascii_case("true") {
                Some(1.0)
            } else if head.eq_ignore_ascii_case("false") || head.eq_ignore_ascii_case("null") {
                Some(0.0)
            } else {
                None
            };
            if let Some(value) = number {
                return Some(self.ast.push(Kind::Number(value), first.span.range()));
            }
        }
        if lexer::is_keyword(head) {
            return None;
        }
        let body = &self.tokens[..self.tokens.len() - 1];
        for (index, token) in body.iter().enumerate() {
            if if index % 2 == 0 {
                token.kind != TokenKind::Ident
            } else {
                // `a->b` keeps its distinct subject node; only dots join one path.
                token.kind != TokenKind::Dot
            } {
                return None;
            }
        }
        let first_text = self.ast.text(first.span.range(), self.fold);
        for token in body.iter().skip(2).step_by(2) {
            self.ast.text(token.span.range(), self.fold);
        }
        let path = crate::ast::ListRange {
            start: first_text.0,
            len: body.len().div_ceil(2) as u32,
        };
        Some(self.ast.push(
            Kind::Path(path),
            first.span.start as usize..body.last().unwrap().span.end as usize,
        ))
    }
    fn parse_document(self) -> MolangDocument {
        self.parse_document_with_tokens().0
    }
    fn parse_document_with_tokens(
        mut self,
    ) -> (
        MolangDocument,
        Vec<SpannedToken>,
        smallvec::SmallVec<[Span; 1]>,
    ) {
        if let Some(root) = self.complete_atom() {
            self.ast.root = root;
            self.ast.issues = self.diagnostics;
            return (self.ast, self.tokens, self.redirect_scopes);
        }
        let mut exprs: smallvec::SmallVec<[NodeId; 16]> = smallvec::SmallVec::new();
        while !self.at(TokenKind::Eof) {
            if self.preview && self.eat(TokenKind::Semi).is_some() {
                continue;
            }
            let mut expression = self.expr();
            let terminated = self.eat(TokenKind::Semi).is_some();
            self.ast.terminated = terminated;
            if !self.preview
                && !terminated
                && self.at(TokenKind::Eof)
                && matches!(self.ast.nodes[expression].kind, Kind::Return(_))
            {
                expression = self.ast.push(Kind::Void, self.span(expression));
            }
            exprs.push(expression);
            if !terminated && !self.at(TokenKind::Eof) && !self.at(TokenKind::RBrace) {
                self.issue(
                    MolangIssueKind::ExpectedSeparator,
                    self.current().span.clone(),
                );
                self.bump();
            }
        }
        if exprs.is_empty()
            && !self.preview
            && self.version.reports_unexpected_operators()
            && self.diagnostics.is_empty()
            && self.lexical.is_empty()
        {
            self.issue(
                MolangIssueKind::ExpectedExpression,
                0..self.current().span.end,
            );
        }
        self.ast.root = if exprs.len() == 1 {
            exprs[0]
        } else {
            let list = self.ast.list(&exprs);
            self.ast.push(Kind::Block(list), 0..self.current().span.end)
        };
        // Match the buffered lexer, which reports lexical issues before syntax issues.
        if STREAM && !self.lexical.is_empty() {
            self.lexical.append(&mut self.diagnostics);
            self.diagnostics = self.lexical;
        }
        self.ast.issues = self.diagnostics;
        (self.ast, self.tokens, self.redirect_scopes)
    }
    fn number(&self, text: &str) -> f64 {
        // The JS instruction writer forwards the literal by span. Its linker
        // converts it once. Native evaluation still needs the actual value.
        if HOST_NUMBERS {
            return f64::NAN;
        }
        if let [digit @ b'0'..=b'9'] = text.as_bytes() {
            return f64::from(*digit - b'0');
        }
        text.parse()
            .unwrap_or(if self.preview { f64::NAN } else { 0.0 })
    }
    fn expr(&mut self) -> NodeId {
        // Pending operands live in their continuations. Only the most recent
        // result passes from one task to the next.
        let mut result = NodeId(0);
        let mut task = Task::Expr(0);
        loop {
            match task {
                Task::Expr(min) => {
                    if self.preview && self.depth >= PREVIEW_MAX_DEPTH {
                        let span = self.current().span.clone();
                        self.issue(MolangIssueKind::PreviewDepth, span.clone());
                        self.index = self.tokens.len() - 1;
                        result = self.ast.push(Kind::Void, span);
                        let Some(next) = self.tasks.pop() else {
                            return result;
                        };
                        task = next;
                        continue;
                    }
                    if self.preview {
                        self.depth += 1;
                        self.tasks.push(Task::ExitExpr);
                    }
                    task = Task::Postfix(min);
                    let token = self.bump();
                    let start = token.span.start;
                    match token.kind {
                        TokenKind::Number => {
                            result = self.ast.push(
                                Kind::Number(self.number(token.text(self.source))),
                                token.span,
                            )
                        }
                        TokenKind::String => {
                            let text = token.text(self.source);
                            let offset = text.as_ptr() as usize - self.source.as_ptr() as usize;
                            let id = self.ast.text(offset..offset + text.len(), false);
                            result = self.ast.push(Kind::String(id), token.span);
                        }
                        TokenKind::Ident => {
                            let text = token.text(self.source);
                            if text.eq_ignore_ascii_case("true") {
                                result = self.ast.push(Kind::Number(1.0), token.span);
                            } else if text.eq_ignore_ascii_case("false")
                                || text.eq_ignore_ascii_case("null")
                            {
                                result = self.ast.push(Kind::Number(0.0), token.span);
                            } else if text.eq_ignore_ascii_case("return") {
                                self.tasks.push(task);
                                self.tasks.push(Task::Return(start));
                                task = Task::Expr(1);
                            } else if text.eq_ignore_ascii_case("break") {
                                result = self.ast.push(Kind::Break, token.span);
                            } else if text.eq_ignore_ascii_case("continue") {
                                result = self.ast.push(Kind::Continue, token.span);
                            } else if text.eq_ignore_ascii_case("loop")
                                || text.eq_ignore_ascii_case("for_each")
                            {
                                self.expect(TokenKind::LParen, MolangIssueKind::ExpectedParen);
                                self.tasks.push(task);
                                self.tasks.push(Task::LoopFirst(
                                    start,
                                    text.eq_ignore_ascii_case("for_each"),
                                ));
                                task = Task::Expr(0);
                            } else {
                                let first = self.ast.text(token.span.clone(), self.fold);
                                let mut end = token.span.end;
                                let mut len = 1;
                                if STREAM {
                                    while self.at(TokenKind::Dot) {
                                        let start = self.lookahead.span.end as usize;
                                        let Some(member_end) =
                                            lexer::member_end(self.source, start)
                                        else {
                                            break;
                                        };
                                        end = member_end;
                                        self.ast.text(start..end, self.fold);
                                        len += 1;
                                        self.lookahead = lexer::next_runtime(
                                            self.source,
                                            end,
                                            &mut self.lexical,
                                        );
                                    }
                                } else {
                                    while let [dot, member, ..] = &self.tokens[self.index..] {
                                        if dot.kind != TokenKind::Dot
                                            || member.kind != TokenKind::Ident
                                        {
                                            break;
                                        }
                                        self.ast.text(member.span.range(), self.fold);
                                        end = member.span.end as usize;
                                        len += 1;
                                        self.index += 2;
                                    }
                                }
                                let path = crate::ast::ListRange {
                                    start: first.0,
                                    len,
                                };
                                result = self.ast.push(Kind::Path(path), start..end);
                            }
                        }
                        TokenKind::Minus | TokenKind::Bang => {
                            self.tasks.push(task);
                            self.tasks.push(Task::Unary(
                                if token.kind == TokenKind::Minus {
                                    UnaryOp::Negate
                                } else {
                                    UnaryOp::Not
                                },
                                start,
                            ));
                            task = Task::Expr(17);
                        }
                        TokenKind::LParen => {
                            self.tasks.push(task);
                            self.tasks.push(Task::Group(start));
                            task = Task::Expr(0);
                        }
                        TokenKind::Dot => {
                            let number =
                                self.expect(TokenKind::Number, MolangIssueKind::ExpectedDigits);
                            let value = if HOST_NUMBERS {
                                f64::NAN
                            } else {
                                self.number(&format!("0.{}", number.text(self.source)))
                            };
                            result = self.ast.push(Kind::Number(value), start..number.span.end);
                        }
                        TokenKind::LBrace => {
                            self.tasks.push(task);
                            task = Task::List(ListKind::Block, start, self.scratch.len());
                        }
                        TokenKind::LBracket => {
                            self.tasks.push(task);
                            task = Task::List(ListKind::Array, start, self.scratch.len());
                        }
                        _ => {
                            if HOST_NUMBERS
                                || self.version.reports_unexpected_operators()
                                || !is_unexpected_operator_token(token.kind)
                            {
                                self.issue(MolangIssueKind::ExpectedExpression, token.span.clone());
                            }
                            result = self.ast.push(Kind::Void, token.span);
                        }
                    }
                    continue;
                }
                Task::ExitExpr => self.depth -= 1,
                Task::Unary(op, start) => {
                    let value = result;
                    result = self
                        .ast
                        .push(Kind::Unary { op, value }, start..self.span(value).end);
                }
                Task::Return(start) => {
                    let value = result;
                    result = self
                        .ast
                        .push(Kind::Return(value), start..self.span(value).end);
                }
                Task::Group(start) => {
                    let value = result;
                    let close = self.expect(TokenKind::RParen, MolangIssueKind::ExpectedCloseParen);
                    result = self.ast.push(Kind::Group(value), start..close.span.end);
                }
                Task::Binary(left, token, min) => {
                    let right = result;
                    let kind = if token == TokenKind::Eq {
                        Kind::Assign {
                            target: left,
                            value: right,
                        }
                    } else if token == TokenKind::Arrow {
                        if !STREAM && !self.preview {
                            self.redirect_scopes.push(self.span(right));
                        }
                        Kind::Redirect {
                            subject: left,
                            expression: right,
                        }
                    } else {
                        Kind::Binary {
                            op: binary(&token),
                            left,
                            right,
                        }
                    };
                    result = self
                        .ast
                        .push(kind, self.span(left).start..self.span(right).end);
                    task = Task::Infix(min);
                    continue;
                }
                Task::BranchAssign(target) => {
                    let value = result;
                    result = self.ast.push(
                        Kind::Assign { target, value },
                        self.span(target).start..self.span(value).end,
                    );
                }
                Task::Yes(condition, prec) => {
                    if self.eat(TokenKind::Eq).is_some() {
                        self.tasks.push(Task::Yes(condition, prec));
                        self.tasks.push(Task::BranchAssign(result));
                        task = Task::Expr(0);
                        continue;
                    }
                    let yes = result;
                    if self.eat(TokenKind::Colon).is_some() {
                        self.tasks.push(Task::No(condition, yes));
                        task = Task::Expr(if HOST_NUMBERS || self.version.right_assoc_ternary() {
                            prec - 1
                        } else {
                            prec
                        });
                        continue;
                    } else {
                        let end = self.span(yes).end;
                        let no = self.ast.push(Kind::Void, end..end);
                        result = self.ast.push(
                            Kind::Ternary { condition, yes, no },
                            self.span(condition).start..end,
                        );
                    }
                }
                Task::No(condition, yes) => {
                    if self.eat(TokenKind::Eq).is_some() {
                        self.tasks.push(Task::No(condition, yes));
                        self.tasks.push(Task::BranchAssign(result));
                        task = Task::Expr(0);
                        continue;
                    }
                    let no = result;
                    result = self.ast.push(
                        Kind::Ternary { condition, yes, no },
                        self.span(condition).start..self.span(no).end,
                    );
                }
                Task::Postfix(min) | Task::Infix(min) => {
                    let kind = self.current().kind;
                    if !matches!(
                        kind,
                        TokenKind::Dot
                            | TokenKind::LParen
                            | TokenKind::LBracket
                            | TokenKind::PlusPlus
                            | TokenKind::MinusMinus
                    ) || matches!(task, Task::Infix(_))
                    {
                        let (prec, right_assoc) = if HOST_NUMBERS {
                            precedence_latest(&kind)
                        } else {
                            precedence(&kind, self.version)
                        };
                        if prec <= min {
                            let Some(next) = self.tasks.pop() else {
                                return result;
                            };
                            task = next;
                            continue;
                        }
                        let left = result;
                        let token = self.bump();
                        if token.kind == TokenKind::Question {
                            self.tasks.push(Task::Infix(min));
                            self.tasks.push(Task::Yes(left, prec));
                            task = Task::Expr(prec - 1);
                        } else {
                            self.tasks.push(Task::Binary(left, token.kind, min));
                            task = Task::Expr(if right_assoc { prec - 1 } else { prec });
                        }
                        continue;
                    }
                    let expr = result;
                    let start = self.span(expr).start;
                    match kind {
                        TokenKind::Dot => {
                            self.bump();
                            let property =
                                self.expect(TokenKind::Ident, MolangIssueKind::ExpectedProperty);
                            let member = self.ast.text(property.span.clone(), self.fold);
                            match self.ast.nodes[expr].kind {
                                Kind::Path(path) => {
                                    let path = self.ast.append_path(path, member);
                                    self.ast.nodes[expr].kind = Kind::Path(path);
                                    self.ast.nodes[expr].span.end = property.span.end as u32;
                                }
                                _ if self.preview => {
                                    result = self.ast.push(
                                        Kind::Member { base: expr, member },
                                        start..property.span.end,
                                    )
                                }
                                Kind::Call { callee, .. }
                                    if matches!(self.ast.nodes[callee].kind, Kind::Path(_)) =>
                                {
                                    let Kind::Path(path) = self.ast.nodes[callee].kind else {
                                        unreachable!()
                                    };
                                    let path = self.ast.append_path(path, member);
                                    self.ast.nodes[callee].kind = Kind::Path(path);
                                    self.ast.nodes[expr].span.end = property.span.end as u32;
                                }
                                _ => {
                                    self.issue(MolangIssueKind::PropertyPath, property.span);
                                }
                            }
                            task = Task::Postfix(min);
                            continue;
                        }
                        TokenKind::LParen => {
                            self.bump();
                            self.tasks.push(Task::Postfix(min));
                            task = Task::List(ListKind::Call(expr), start, self.scratch.len());
                            continue;
                        }
                        TokenKind::LBracket => {
                            self.bump();
                            self.tasks.push(Task::Postfix(min));
                            self.tasks.push(Task::Index(expr));
                            task = Task::Expr(0);
                            continue;
                        }
                        TokenKind::PlusPlus | TokenKind::MinusMinus => {
                            let op = if self.bump().kind == TokenKind::PlusPlus {
                                PostfixOp::Increment
                            } else {
                                PostfixOp::Decrement
                            };
                            result = self.ast.push(
                                Kind::Postfix { op, value: expr },
                                start..self.current().span.start,
                            );
                            task = Task::Postfix(min);
                            continue;
                        }
                        _ => unreachable!(),
                    }
                }
                Task::Index(base) => {
                    let index = result;
                    let close =
                        self.expect(TokenKind::RBracket, MolangIssueKind::ExpectedCloseBracket);
                    result = self.ast.push(
                        Kind::Index { base, index },
                        self.span(base).start..close.span.end,
                    );
                }
                Task::List(kind, start, scratch) => {
                    let (close_kind, issue) = match kind {
                        ListKind::Array => {
                            (TokenKind::RBracket, MolangIssueKind::ExpectedCloseBracket)
                        }
                        ListKind::Block => (TokenKind::RBrace, MolangIssueKind::ExpectedCloseBrace),
                        ListKind::Call(_) => {
                            (TokenKind::RParen, MolangIssueKind::ExpectedCloseParen)
                        }
                    };
                    if matches!(kind, ListKind::Block) && self.preview {
                        while self.eat(TokenKind::Semi).is_some() {}
                    }
                    if self.at(close_kind)
                        || matches!(kind, ListKind::Block) && self.at(TokenKind::Eof)
                    {
                        result = self.finish_list(kind, start, scratch, close_kind, issue);
                    } else {
                        self.tasks.push(Task::Collected(kind, start, scratch));
                        task = Task::Expr(0);
                        continue;
                    }
                }
                Task::Collected(kind, start, scratch) => {
                    let value = result;
                    self.scratch.push(value);
                    let more = match kind {
                        ListKind::Block => {
                            self.eat(TokenKind::Semi);
                            true
                        }
                        _ => self.eat(TokenKind::Comma).is_some(),
                    };
                    if more {
                        // A trailing comma historically parses a missing expression.
                        if !matches!(kind, ListKind::Block) {
                            self.tasks.push(Task::Collected(kind, start, scratch));
                            task = Task::Expr(0);
                            continue;
                        } else {
                            task = Task::List(kind, start, scratch);
                            continue;
                        }
                    } else {
                        let (close, issue) = match kind {
                            ListKind::Array => {
                                (TokenKind::RBracket, MolangIssueKind::ExpectedCloseBracket)
                            }
                            _ => (TokenKind::RParen, MolangIssueKind::ExpectedCloseParen),
                        };
                        result = self.finish_list(kind, start, scratch, close, issue);
                    }
                }
                Task::LoopFirst(start, foreach) => {
                    let first = result;
                    self.expect(TokenKind::Comma, MolangIssueKind::ExpectedComma);
                    self.tasks.push(Task::LoopSecond(start, first, foreach));
                    task = Task::Expr(0);
                    continue;
                }
                Task::LoopSecond(start, first, foreach) => {
                    let second = result;
                    if foreach {
                        self.expect(TokenKind::Comma, MolangIssueKind::ExpectedComma);
                        self.tasks.push(Task::LoopThird(start, first, second));
                        task = Task::Expr(0);
                        continue;
                    } else {
                        let close =
                            self.expect(TokenKind::RParen, MolangIssueKind::ExpectedCloseParen);
                        result = self.ast.push(
                            Kind::Loop {
                                count: first,
                                body: second,
                            },
                            start..close.span.end,
                        );
                    }
                }
                Task::LoopThird(start, target, array) => {
                    let body = result;
                    let close = self.expect(TokenKind::RParen, MolangIssueKind::ExpectedCloseParen);
                    result = self.ast.push(
                        Kind::ForEach {
                            target,
                            array,
                            body,
                        },
                        start..close.span.end,
                    );
                }
            }
            let Some(next) = self.tasks.pop() else {
                return result;
            };
            task = next;
        }
    }
    fn finish_list(
        &mut self,
        kind: ListKind,
        start: usize,
        scratch: usize,
        close: TokenKind,
        issue: MolangIssueKind,
    ) -> NodeId {
        let close = self.expect(close, issue);
        let args = self.ast.list(&self.scratch[scratch..]);
        self.scratch.truncate(scratch);
        let kind = match kind {
            ListKind::Array => Kind::Array(args),
            ListKind::Block => Kind::Block(args),
            ListKind::Call(callee) => {
                let func = if !self.preview {
                    if let Kind::Path(path) = self.ast.nodes[callee].kind {
                        MathBuiltin::from_name_path(self.ast.path_view(path))
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(func) = func {
                    Kind::MathCall { func, args }
                } else {
                    Kind::Call { callee, args }
                }
            }
        };
        self.ast.push(kind, start..close.span.end)
    }
}
fn is_unexpected_operator_token(k: TokenKind) -> bool {
    matches!(
        k,
        TokenKind::Plus
            | TokenKind::Star
            | TokenKind::Slash
            | TokenKind::Eq
            | TokenKind::EqEq
            | TokenKind::NotEq
            | TokenKind::Lt
            | TokenKind::Lte
            | TokenKind::Gt
            | TokenKind::Gte
            | TokenKind::And
            | TokenKind::Or
            | TokenKind::Coalesce
            | TokenKind::Question
            | TokenKind::Colon
            | TokenKind::Arrow
    )
}
#[inline]
fn precedence_latest(k: &TokenKind) -> (u8, bool) {
    match k {
        TokenKind::Eq => (1, true),
        TokenKind::Coalesce => (2, false),
        TokenKind::Question => (3, true),
        TokenKind::Or => (4, false),
        TokenKind::And => (5, false),
        TokenKind::EqEq | TokenKind::NotEq => (6, false),
        TokenKind::Lt | TokenKind::Lte | TokenKind::Gt | TokenKind::Gte => (7, false),
        TokenKind::Plus | TokenKind::Minus => (12, false),
        TokenKind::Star => (13, false),
        TokenKind::Slash => (14, false),
        TokenKind::Arrow => (15, true),
        _ => (0, false),
    }
}
fn precedence(k: &TokenKind, version: MolangVersion) -> (u8, bool) {
    if version.c_like_logic_precedence() {
        precedence_latest(k)
    } else {
        match k {
            TokenKind::Eq => (1, true),
            TokenKind::Coalesce => (2, false),
            TokenKind::Question => (3, version.right_assoc_ternary()),
            TokenKind::And => (4, false),
            TokenKind::Or => (5, false),
            TokenKind::Lt => (6, false),
            TokenKind::EqEq => (7, false),
            TokenKind::Gte => (8, false),
            TokenKind::Gt => (9, false),
            TokenKind::Lte => (10, false),
            TokenKind::NotEq => (11, false),
            TokenKind::Plus | TokenKind::Minus => (12, false),
            TokenKind::Star => (13, false),
            TokenKind::Slash => (14, false),
            TokenKind::Arrow => (15, true),
            _ => (0, false),
        }
    }
}
fn binary(k: &TokenKind) -> BinaryOp {
    match k {
        TokenKind::Plus => BinaryOp::Add,
        TokenKind::Minus => BinaryOp::Subtract,
        TokenKind::Star => BinaryOp::Multiply,
        TokenKind::Slash => BinaryOp::Divide,
        TokenKind::EqEq => BinaryOp::Equal,
        TokenKind::NotEq => BinaryOp::NotEqual,
        TokenKind::Lt => BinaryOp::Less,
        TokenKind::Lte => BinaryOp::LessEqual,
        TokenKind::Gt => BinaryOp::Greater,
        TokenKind::Gte => BinaryOp::GreaterEqual,
        TokenKind::And => BinaryOp::And,
        TokenKind::Or => BinaryOp::Or,
        _ => BinaryOp::Coalesce,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_paths_keep_original_source_tokens_and_normalized_names() {
        for source in [
            "q.life_time",
            "Q.LIFE_TIME",
            "v._",
            "_local2.RETURN",
            "V.speed_2",
        ] {
            let shared = salp_revision::Revision::from(source);
            let parsed = parse_shared(shared.clone());
            assert!(parsed.expression.revision().same(&shared));
            assert!(!parsed.tokens.spilled());
            assert_eq!(parsed.expression.to_string(), source.to_ascii_lowercase());
            let expected = lexer::lex_spanned(source, lexer::PARSER_MODE, &mut Vec::new());
            assert_eq!(parsed.tokens.len(), expected.len());
            for (actual, expected) in parsed.tokens.iter().zip(expected) {
                assert_eq!((actual.kind, actual.span), (expected.kind, expected.span));
            }
        }
    }

    #[test]
    fn edited_source_stays_readable_after_parsing() {
        let text = format!("Q.life_time + 1{}", " ".repeat(5000));
        let original = salp_revision::Revision::from(text.as_str());
        let edited = original.replace(2..11, "HEALTH").unwrap();
        assert!(edited.contiguous().is_none());
        let parsed = parse_shared(edited);
        assert!(parsed.diagnostics().is_empty());
        assert_eq!(
            parsed.expression.source(),
            text.replace("life_time", "HEALTH")
        );
        assert_eq!(parsed.expression.to_string(), "q.health+1");
        assert_eq!(original.as_ref(), text);
    }

    #[test]
    fn parser_records_exact_redirect_scopes() {
        for source in [
            "v.x",
            "c.owner->v.x + v.y",
            "a->b->c.x",
            "q.f(a->v.x,b->v.y)",
            "a->",
            "a->(b->v.x)",
        ] {
            let parsed = parse(source);
            let expected: Vec<_> = parsed
                .expression
                .records()
                .iter()
                .filter_map(|node| {
                    if let Kind::Redirect { expression, .. } = node.kind {
                        Some(parsed.expression.node(expression).span())
                    } else {
                        None
                    }
                })
                .collect();
            assert_eq!(&parsed.redirect_scopes[..], expected.as_slice(), "{source}");
        }
    }

    #[test]
    fn uppercase_scan_matches_ascii_at_every_alignment() {
        for offset in 0..16 {
            for byte in 0..=127u8 {
                let mut source = "a".repeat(offset);
                source.push(char::from(byte));
                source.push_str("é東京😀lower_case");
                assert_eq!(
                    needs_case_fold(&source),
                    byte.is_ascii_uppercase(),
                    "{source:?}"
                );
            }
        }
    }
}
