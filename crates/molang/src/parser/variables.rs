use super::{parse_expression, simple_path_dot, MolangDocument};
use crate::lexer;

/// A variable index can borrow names directly for simple expressions. Other
/// inputs use the recovering parser, including redirects and case folding.
pub struct VariableExpression<'a>(VariableSource<'a>);

type AccessList<'a> = smallvec::SmallVec<[crate::VariableAccess<'a>; 2]>;

enum VariableSource<'a> {
    Borrowed(AccessList<'a>),
    Parsed(Box<MolangDocument>),
}

impl<'a> VariableExpression<'a> {
    pub fn parse(source: &'a str) -> Self {
        if let Some((dot, uppercase)) = simple_path_dot(source) {
            let name = &source[dot + 1..];
            if !variable_head(&source[..dot]) {
                return Self(VariableSource::Borrowed(AccessList::new()));
            }
            if !uppercase {
                return Self(VariableSource::Borrowed(smallvec::smallvec![
                    crate::VariableAccess {
                        name,
                        span: 0..source.len(),
                        assigned: false,
                    }
                ]));
            }
        }
        if let Some(accesses) = straight_line_accesses(source) {
            return Self(VariableSource::Borrowed(accesses));
        }
        Self(VariableSource::Parsed(Box::new(parse_expression(source))))
    }

    pub fn variable_accesses(&self) -> impl Iterator<Item = crate::VariableAccess<'_>> {
        let (reads, accesses) = match &self.0 {
            VariableSource::Borrowed(reads) => (reads.as_slice(), Vec::new()),
            VariableSource::Parsed(document) => (&[][..], document.variable_accesses()),
        };
        reads.iter().cloned().chain(accesses)
    }

    pub fn redirected_variable_accesses(&self) -> Vec<crate::RedirectedAccess<'_>> {
        match &self.0 {
            VariableSource::Borrowed(_) => Vec::new(),
            VariableSource::Parsed(document) => document.redirected_variable_accesses(),
        }
    }
}

fn variable_head(head: &str) -> bool {
    head.eq_ignore_ascii_case("v") || head.eq_ignore_ascii_case("variable")
}

// Only a path at the start of a statement may be assigned. For these
// expressions, precedence cannot affect which variables are read or written.
fn straight_line_accesses(source: &str) -> Option<AccessList<'_>> {
    use crate::lexer::TokenKind::*;
    if source.len() > u32::MAX as usize {
        return None;
    }
    let mut issues = Vec::new();
    let mut accesses = AccessList::new();
    // A sentinel keeps the empty stack distinct. Each nested bit marks
    // a call (1) or grouping (0), since only calls accept commas.
    let mut calls = 1u64;
    let mut next = |offset| lexer::next_runtime(source, offset, &mut issues);
    let mut statement_start = true;
    let mut token = next(0);
    while token.kind != Eof {
        if statement_start
            && token.kind == Ident
            && token.text(source).eq_ignore_ascii_case("return")
        {
            statement_start = false;
            token = next(token.span.end as usize);
        }
        if token.kind == LParen {
            calls = calls.checked_mul(2)?;
            statement_start = false;
            token = next(token.span.end as usize);
            continue;
        }
        if token.kind == Ident {
            let head = token.text(source);
            if lexer::is_keyword(head) {
                return None;
            }
            let start = token.span.start as usize;
            let dot = token.span.end as usize;
            if source.as_bytes().get(dot) != Some(&b'.') {
                return None;
            }
            let end = lexer::member_end(source, dot + 1)?;
            token = next(end);
            if variable_head(head) {
                let name = &source[dot + 1..end];
                if name.bytes().any(|byte| byte.is_ascii_uppercase()) {
                    return None;
                }
                accesses.push(crate::VariableAccess {
                    name,
                    span: start..end,
                    assigned: matches!(token.kind, Eq | PlusPlus | MinusMinus),
                });
            }
            if token.kind == Eq && statement_start {
                statement_start = false;
                token = next(token.span.end as usize);
                if token.kind == Eof {
                    return None;
                }
                continue;
            }
            if token.kind == LParen {
                calls = calls.checked_mul(2)? | 1;
                statement_start = false;
                token = next(token.span.end as usize);
                if token.kind != RParen {
                    continue;
                }
            } else if matches!(token.kind, PlusPlus | MinusMinus) {
                token = next(token.span.end as usize);
            }
        } else if token.kind == Number {
            token = next(token.span.end as usize);
        } else {
            return None;
        }
        while token.kind == RParen {
            if calls == 1 {
                return None;
            }
            calls >>= 1;
            token = next(token.span.end as usize);
        }
        statement_start = match token.kind {
            Eof => break,
            Semi if calls == 1 => true,
            Comma if calls > 1 && calls & 1 != 0 => false,
            Plus | Minus | Star | Slash | EqEq | NotEq | Lt | Lte | Gt | Gte | And | Or
            | Coalesce => false,
            _ => return None,
        };
        token = next(token.span.end as usize);
        if !statement_start && token.kind == Eof {
            return None;
        }
    }
    (calls == 1 && issues.is_empty()).then_some(accesses)
}
