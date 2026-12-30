//! Argument type matching (`none` / `partial` / `full`).

use crate::catalog::{ArgumentType, Command, CommandCatalog};
use salp_molang::parse_expression as parse_molang;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchResult {
    None,
    Partial,
    Full,
}

pub fn str_match(a: &str, b: &str) -> MatchResult {
    if a == b {
        MatchResult::Full
    } else if b.contains(a) {
        MatchResult::Partial
    } else {
        MatchResult::None
    }
}

pub fn str_match_array(a: &str, values: &[String]) -> MatchResult {
    match_all(a, values.iter().map(String::as_str))
}

/// The best [`str_match`] of `a` among `values`.
fn match_all<'v>(a: &str, values: impl Iterator<Item = &'v str>) -> MatchResult {
    let mut best = MatchResult::None;
    for value in values {
        match str_match(a, value) {
            MatchResult::Full => return MatchResult::Full,
            MatchResult::Partial => best = MatchResult::Partial,
            MatchResult::None => {}
        }
    }
    best
}

pub fn is_argument_type(
    test: &str,
    argument: crate::catalog::CommandArgument<'_>,
    command_name: Option<&str>,
    catalog: &CommandCatalog,
) -> MatchResult {
    match argument.argument_type() {
        ArgumentType::String => {
            if argument.values().is_empty() {
                MatchResult::Full
            } else {
                let decoded = salp_json::decode_string_literal(test);
                match_all(decoded.as_deref().unwrap_or(test), argument.values())
            }
        }
        ArgumentType::Command => {
            if catalog.has_command(test) {
                MatchResult::Full
            } else {
                match_all(test, catalog.all_command_names())
            }
        }
        ArgumentType::Number => {
            if test.is_empty() {
                return MatchResult::None;
            }
            let number = argument
                .supports_relative()
                .then(|| test.strip_prefix('~'))
                .flatten();
            if number.is_some_and(str::is_empty)
                || number
                    .unwrap_or(test)
                    .parse::<f64>()
                    .is_ok_and(f64::is_finite)
            {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::Boolean => {
            if test.is_empty() {
                MatchResult::None
            } else if test == "true" || test == "false" {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::Selector => {
            if test.is_empty() {
                MatchResult::None
            } else if test.starts_with('@')
                || is_player_name(test)
                || argument.values().contains(test)
            {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::Coordinate => {
            let number = match test.as_bytes().first() {
                Some(b'~' | b'^') if test.len() == 1 => return MatchResult::Full,
                Some(b'~' | b'^') => &test[1..],
                _ => test,
            };
            if number.parse::<f64>().is_ok_and(f64::is_finite) {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::JsonData => {
            if test.starts_with('{') && test.ends_with('}') {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::BlockState => {
            if test.starts_with('[') && test.ends_with(']') {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::Molang => {
            if parse_molang(test).has_errors() {
                MatchResult::None
            } else {
                MatchResult::Full
            }
        }
        ArgumentType::Subcommand => {
            if test.is_empty() {
                return MatchResult::None;
            }
            let Some(name) = command_name else {
                return MatchResult::None;
            };
            match_all(test, catalog.subcommands_for(name).map(Command::name))
        }
        ArgumentType::IntegerRange => {
            if is_integer_range(test) {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::ScoreData => {
            if (test.starts_with('{') && test.ends_with('}'))
                || (argument.allow_array() && test.starts_with('[') && test.ends_with(']'))
            {
                MatchResult::Full
            } else {
                MatchResult::None
            }
        }
        ArgumentType::Custom(_) => MatchResult::None,
    }
}

pub fn string_argument_match(
    test: &str,
    values: &[String],
    schema_ref: Option<&str>,
    schema_values: impl Fn(&str) -> Vec<String>,
) -> MatchResult {
    let decoded = salp_json::decode_string_literal(test);
    let test = decoded.as_deref().unwrap_or(test);
    if !values.is_empty() {
        return str_match_array(test, values);
    }
    if let Some(reference) = schema_ref {
        // Project names are open strings: the index supplies suggestions and
        // warnings, while unknown names must still allow subsequent arguments.
        if crate::schema::reference_name(reference).is_some() {
            return MatchResult::Full;
        }
        let dynamic = schema_values(reference);
        if !dynamic.is_empty() {
            return str_match_array(test, &dynamic);
        }
    }
    MatchResult::Full
}

/// [`string_argument_match`] for an argument. Queries declared with
/// `salpReference` join the dynamic values the same way a `schemaReference`
/// does, so a prefix of a project name is a partial match.
pub(crate) fn argument_string_match(
    test: &str,
    argument: crate::catalog::CommandArgument<'_>,
    schema: &dyn crate::schema::SchemaValueProvider,
) -> MatchResult {
    if argument.is_plain() {
        return MatchResult::Full;
    }
    let decoded = salp_json::decode_string_literal(test);
    let test = decoded.as_deref().unwrap_or(test);
    let references = argument.references();
    let values = argument.values();
    if !values.is_empty() {
        return match_all(test, values);
    }
    if crate::schema::queries_name(references).is_some() {
        return MatchResult::Full;
    }
    let schema_ref = argument.schema_reference_id();
    // Project names are open strings; see [`string_argument_match`].
    let named =
        schema_ref.is_some_and(|(_, reference)| crate::schema::reference_name(reference).is_some());
    let from_schema = schema_ref
        .filter(|_| !named)
        .and_then(|(id, reference)| schema.schema_value_match_id(Some(id), reference, test));
    if references.is_empty() || named {
        return from_schema.unwrap_or(MatchResult::Full);
    }
    // The strongest match over both sources equals matching their union.
    match (
        from_schema,
        schema.reference_value_match_id(argument.references_id(), references, test),
    ) {
        (None, None) => MatchResult::Full,
        (Some(MatchResult::Full), _) | (_, Some(MatchResult::Full)) => MatchResult::Full,
        (Some(MatchResult::Partial), _) | (_, Some(MatchResult::Partial)) => MatchResult::Partial,
        _ => MatchResult::None,
    }
}

fn is_player_name(token: &str) -> bool {
    if token.starts_with('@') {
        return false;
    }
    let chars: Vec<char> = token.chars().collect();
    (3..=16).contains(&chars.len())
        && chars
            .iter()
            .all(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
}

pub(crate) fn is_integer_range(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if token == ".." {
        return true;
    }
    let integer = |value: &str| {
        let digits = value.strip_prefix('-').unwrap_or(value);
        !digits.is_empty() && digits.chars().all(|ch| ch.is_ascii_digit())
    };
    if let Some((left, right)) = token.split_once("..") {
        return (left.is_empty() || integer(left)) && (right.is_empty() || integer(right));
    }
    integer(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A catalog whose command `probe` takes one argument of type `kind`.
    fn catalog(kind: &str, more: &str) -> CommandCatalog {
        let context = salp_project_config::RequiresContext::modern_default();
        let source = format!(
            r#"{{"vanilla":[{{"commands":[{{"commandName":"probe","arguments":[{{"type":"{kind}"}}]}}]{more}}}]}}"#
        );
        CommandCatalog::from_jsonc(&source, &context).unwrap()
    }

    fn matched(input: &str, command: Option<&str>, catalog: &CommandCatalog) -> MatchResult {
        let argument = catalog.command_definitions("probe")[0].arguments().get(0);
        is_argument_type(input, argument.unwrap(), command, catalog)
    }

    #[test]
    fn matches_boolean() {
        let catalog = catalog("boolean", "");
        assert_eq!(matched("true", None, &catalog), MatchResult::Full);
    }

    #[test]
    fn matches_integer_range() {
        assert!(is_integer_range("0"));
        assert!(is_integer_range("0.."));
        assert!(is_integer_range("..4"));
        assert!(is_integer_range("1..4"));
        assert!(is_integer_range("-10..-1"));
        assert!(is_integer_range("-1"));
        for invalid in ["...1", "0..1..2", "1.0", "-", "1...", "1..-"] {
            assert!(!is_integer_range(invalid), "{invalid}");
        }
    }

    #[test]
    fn borrowed_command_names_preserve_full_partial_and_empty_matches() {
        let names = ["ahelp", "help", "minecraft:help", "probe", "😃run"].map(str::to_owned);
        let commands = names.iter().filter(|name| *name != "probe");
        let commands: Vec<String> = commands
            .map(|name| format!(r#"{{"commandName":"{name}"}}"#))
            .collect();
        let catalog = catalog(
            "command",
            &format!(r#"}},{{"commands":[{}]"#, commands.join(",")),
        );
        // Exact hits must take precedence over earlier substring hits. Partial
        // matching deliberately accepts interior substrings and Unicode.
        for (input, expected) in [
            ("help", MatchResult::Full),
            ("elp", MatchResult::Partial),
            ("minecraft:", MatchResult::Partial),
            ("😃", MatchResult::Partial),
            ("", MatchResult::Partial),
            ("missing", MatchResult::None),
        ] {
            assert_eq!(matched(input, None, &catalog), expected, "{input:?}");
            assert_eq!(str_match_array(input, &names), expected, "{input:?}");
        }
    }

    #[test]
    fn borrowed_subcommands_preserve_duplicates_and_parent_scope() {
        let names = ["positioned", "aas", "as", "positioned", "😃run"].map(str::to_owned);
        let commands: Vec<String> = names
            .iter()
            .map(|name| format!(r#"{{"commandName":"{name}"}}"#))
            .collect();
        let catalog = catalog(
            "subcommand",
            &format!(
                r#","subcommands":[{{"commandName":"execute","commands":[{}]}}]"#,
                commands.join(",")
            ),
        );
        for input in ["positioned", "as", "sition", "😃", "missing"] {
            assert_eq!(
                matched(input, Some("execute"), &catalog),
                str_match_array(input, &names),
                "{input:?}"
            );
        }
        for (input, command) in [("", Some("execute")), ("as", None), ("as", Some("other"))] {
            assert_eq!(matched(input, command, &catalog), MatchResult::None);
        }
    }
}
