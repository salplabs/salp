//! Whitespace-only formatting for expressions sharing a host's variables.
//! Unlike build-time name mangling, this never changes a token's spelling.
use crate::lexer::TokenKind::{
    Bang, Comma, Dot, Eof, Ident, LBracket, LParen, Minus, MinusMinus, Number, Plus, PlusPlus,
    Question, RBrace, RBracket, RParen, Semi, String as Literal,
};
pub(crate) fn write_tokens(
    source: &str,
    tokens: &[crate::lexer::SpannedToken],
    out: &mut String,
) -> bool {
    let mut copied = 0;
    let mut end = 0;
    let mut previous = Eof;
    let mut prefix = false;
    let mut keyword = false;
    for token in tokens {
        let kind = token.kind;
        if kind == Eof {
            break;
        }
        let range = token.span.range();
        let operand = matches!(
            previous,
            Ident | Number | Literal | RParen | RBracket | RBrace | PlusPlus | MinusMinus
        ) && !keyword;
        let unary = matches!(kind, Bang) || (matches!(kind, Minus | Plus) && !operand);
        let separated = (matches!(previous, Ident | Number) && matches!(kind, Ident | Number))
            || matches!(
                (previous, kind),
                (Plus, Plus | PlusPlus) | (Minus, Minus | MinusMinus) | (Question, Question)
            );
        let space = !matches!(previous, Eof | Dot | LParen | LBracket)
            && !matches!(
                kind,
                Dot | RParen | RBracket | Comma | Semi | PlusPlus | MinusMinus
            )
            && !prefix
            && !(operand && matches!(kind, LParen | LBracket));
        let gap = if separated || space { " " } else { "" };
        let original = &source[end..range.start];
        if original != gap {
            if !original.bytes().all(|b| b.is_ascii_whitespace()) {
                return false;
            }
            out.push_str(&source[copied..end]);
            out.push_str(gap);
            copied = range.start;
        }
        keyword = kind == Ident
            && previous != Dot
            && source[range.clone()].eq_ignore_ascii_case("return");
        previous = kind;
        prefix = unary;
        end = range.end;
    }
    if end == 0
        || (copied == 0 && end == source.len())
        || !source[end..].bytes().all(|b| b.is_ascii_whitespace())
    {
        return false;
    }
    out.push_str(&source[copied..end]);
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn spacing_preserves_names_strings_and_signs_across_reused_inputs() {
        let mut formatter = crate::parser::ExpressionFormatter::default();
        let mut out = String::new();
        for (source, expected) in [
            (
                "v.foo=math.sin(-q.life_time*2);return v.foo - -1;",
                "v.foo = math.sin(-q.life_time * 2); return v.foo - -1;",
            ),
            ("v.x +", "v.x +"),
            ("v.x='open", "v.x='open"),
            ("q.property('a  b')?1:0", "q.property('a  b') ? 1 : 0"),
            ("   v.x  ", "v.x"),
            ("v.a=0;v.b=1;", "v.a = 0; v.b = 1;"),
        ] {
            if source != expected {
                assert!(formatter.rewrite(source, &mut out), "{source}");
                assert_eq!(out, expected);
            }
            assert!(!formatter.rewrite(expected, &mut out), "{expected}");
        }
    }
}
