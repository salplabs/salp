//! Argument type matching (`none` / `partial` / `full`).

use crate::catalog::{ArgumentType, CommandCatalog};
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
    if values.iter().any(|value| value == a) {
        MatchResult::Full
    } else if values.iter().any(|value| value.contains(a)) {
        MatchResult::Partial
    } else {
        MatchResult::None
    }
}

pub fn is_argument_type(
    test: &str,
    argument: &crate::catalog::CommandArgument,
    command_name: Option<&str>,
    catalog: &CommandCatalog,
) -> MatchResult {
    match argument.argument_type {
        ArgumentType::String => {
            if argument.additional.values.is_empty() {
                MatchResult::Full
            } else {
                let decoded = salp_json::decode_string_literal(test);
                str_match_array(
                    decoded.as_deref().unwrap_or(test),
                    &argument.additional.values,
                )
            }
        }
        ArgumentType::Command => {
            if catalog.command_names.contains(test) {
                MatchResult::Full
            } else if catalog.all_command_names().any(|name| name.contains(test)) {
                MatchResult::Partial
            } else {
                MatchResult::None
            }
        }
        ArgumentType::Number => {
            if test.is_empty() {
                return MatchResult::None;
            }
            let number = argument
                .additional
                .supports_relative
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
                || argument.additional.values.iter().any(|value| value == test)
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
            let subcommands = catalog.subcommands_for(name);
            if subcommands
                .iter()
                .any(|command| command.command_name == test)
            {
                MatchResult::Full
            } else if subcommands
                .iter()
                .any(|command| command.command_name.contains(test))
            {
                MatchResult::Partial
            } else {
                MatchResult::None
            }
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
                || (argument.additional.allow_array && test.starts_with('[') && test.ends_with(']'))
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
    argument: &crate::catalog::CommandArgument,
    schema: &dyn crate::schema::SchemaValueProvider,
) -> MatchResult {
    let decoded = salp_json::decode_string_literal(test);
    let test = decoded.as_deref().unwrap_or(test);
    let additional = &argument.additional;
    let schema_ref = additional.schema_reference.as_deref();
    if additional.values.is_empty() && crate::schema::queries_name(&additional.references).is_some()
    {
        return MatchResult::Full;
    }
    if !additional.values.is_empty() {
        return str_match_array(test, &additional.values);
    }
    // Project names are open strings; see [`string_argument_match`].
    let named =
        schema_ref.is_some_and(|reference| crate::schema::reference_name(reference).is_some());
    let from_schema = schema_ref.filter(|_| !named).and_then(|reference| {
        schema.schema_value_match_id(additional.schema_reference_id, reference, test)
    });
    if additional.references.is_empty() || named {
        return from_schema.unwrap_or(MatchResult::Full);
    }
    // The strongest match over both sources equals matching their union.
    match (
        from_schema,
        schema.reference_value_match_id(additional.references_id, &additional.references, test),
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

    #[test]
    fn matches_boolean() {
        let arg = crate::catalog::CommandArgument {
            argument_name: String::new(),
            description: String::new(),
            argument_type: ArgumentType::Boolean,
            is_optional: false,
            allow_multiple: false,
            additional: crate::catalog::AdditionalData {
                values: Vec::new(),
                schema_reference: None,
                multiple_instances_allowed: None,
                supports_negation: false,
                completion: None,
                ..Default::default()
            },
        };
        assert_eq!(
            is_argument_type("true", &arg, None, &CommandCatalog::bundled().unwrap(),),
            MatchResult::Full
        );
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
}

#[cfg(test)]
mod catalog_name_tests {
    use super::*;
    use crate::{AdditionalData, Command, CommandArgument};

    fn argument(argument_type: ArgumentType) -> CommandArgument {
        CommandArgument {
            argument_name: "command".into(),
            description: String::new(),
            argument_type,
            is_optional: false,
            allow_multiple: false,
            additional: AdditionalData::default(),
        }
    }

    #[test]
    fn borrowed_command_names_preserve_full_partial_and_empty_matches() {
        let names = ["ahelp", "help", "minecraft:help", "😃run"].map(str::to_owned);
        let mut catalog = CommandCatalog::default();
        catalog.command_names = names.iter().cloned().collect();
        let argument = argument(ArgumentType::Command);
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
            assert_eq!(
                is_argument_type(input, &argument, None, &catalog),
                expected,
                "{input:?}"
            );
            assert_eq!(
                is_argument_type(input, &argument, None, &catalog),
                str_match_array(input, &names)
            );
        }
        assert_eq!(
            is_argument_type("", &argument, None, &CommandCatalog::default()),
            MatchResult::None
        );
    }

    #[test]
    fn borrowed_subcommands_preserve_duplicates_and_parent_scope() {
        let names = ["positioned", "aas", "as", "positioned", "😃run"].map(str::to_owned);
        let mut catalog = CommandCatalog::default();
        catalog.subcommands = [(
            "execute".into(),
            names
                .iter()
                .map(|name| Command {
                    command_name: name.clone(),
                    description: String::new(),
                    arguments: Vec::new(),
                })
                .collect(),
        )]
        .into_iter()
        .collect();
        let argument = argument(ArgumentType::Subcommand);
        for input in ["positioned", "as", "sition", "😃", "missing"] {
            assert_eq!(
                is_argument_type(input, &argument, Some("execute"), &catalog),
                str_match_array(input, &names),
                "{input:?}"
            );
        }
        assert_eq!(
            is_argument_type("", &argument, Some("execute"), &catalog),
            MatchResult::None
        );
        assert_eq!(
            is_argument_type("as", &argument, None, &catalog),
            MatchResult::None
        );
        assert_eq!(
            is_argument_type("as", &argument, Some("other"), &catalog),
            MatchResult::None
        );
    }
}
