//! Whitespace-only formatting for expressions sharing a host's variables.
//! Unlike build-time name mangling, this never changes a token's spelling.
use crate::lexer::TokenKind::{
    Bang, Comma, Dot, Eof, Ident, LBracket, LParen, Minus, MinusMinus, Number, Plus, PlusPlus,
    Question, RBrace, RBracket, RParen, Semi, String as Literal,
};
use crate::Parsed;

impl Parsed {
    /// Append the expression, retaining quoted strings and significant gaps.
    /// Invalid or incomplete input is left to the host.
    pub fn write_expression(&self, out: &mut String) -> bool {
        if self.has_errors() {
            return false;
        }
        write_tokens(self.expression.source(), &self.tokens, out)
    }
}

pub(crate) fn write_tokens(
    source: &str,
    tokens: &[crate::lexer::SpannedToken],
    out: &mut String,
) -> bool {
    let initial = out.len();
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
        // Never drop trivia the parser did not expose as whitespace.
        if !source[end..range.start].trim().is_empty() {
            out.truncate(initial);
            return false;
        }
        let text = &source[range.clone()];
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
        if separated || space {
            out.push(' ');
        }
        out.push_str(text);
        keyword = kind == Ident && previous != Dot && text.eq_ignore_ascii_case("return");
        previous = kind;
        prefix = unary;
        end = range.end;
    }
    if !source[end..].trim().is_empty() || out.len() == initial {
        out.truncate(initial);
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn scratch_survives_invalid_and_unchanged_expressions() {
        let mut formatter = crate::parser::ExpressionFormatter::default();
        let mut out = String::new();
        for input in [
            "v.x=1;",
            "v.x +",
            "q.a > 0",
            "v.x='open",
            "return math.sin(q.Y*2);",
            "v.a=0;v.b=1;",
        ] {
            let mut expected = String::new();
            let changed = crate::parse(input).write_expression(&mut expected) && expected != input;
            assert_eq!(formatter.rewrite(input, &mut out), changed, "{input}");
            if changed {
                assert_eq!(out, expected);
            }
        }
    }

    #[test]
    fn spacing_preserves_names_strings_and_signs() {
        for (source, expected) in [
            (
                "v.foo=math.sin(-q.life_time*2);return v.foo - -1;",
                "v.foo = math.sin(-q.life_time * 2); return v.foo - -1;",
            ),
            ("q.property('a  b')?1:0", "q.property('a  b') ? 1 : 0"),
        ] {
            for input in [source, expected] {
                let mut out = String::new();
                assert!(crate::parse(input).write_expression(&mut out), "{input}");
                assert_eq!(out, expected);
            }
        }
        assert!(!crate::parse("v.foo +").write_expression(&mut String::new()));
    }
}
