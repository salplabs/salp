//! Edits `salp.extensions` in `config.json` and leaves everything else as
//! the user wrote it.

use miette::Result;
use salp_json::{JsonDocument, JsonMember, JsonNode};

/// List `id` at `version`, or change the version it is listed at.
pub(super) fn add(config: &str, id: &str, version: &str) -> Result<String> {
    let document = parse(config)?;
    let version = format!("\"{version}\"");
    let mut owner = root(&document)?;
    for (index, name) in ["salp", "extensions"].into_iter().enumerate() {
        match member(owner, name) {
            Some(found) if is_object(found.value) => owner = found.value,
            Some(_) => {
                miette::bail!("`{name}` in the config is not an object");
            }
            None => {
                let value = match index {
                    0 => format!("{{ \"extensions\": {{ \"{id}\": {version} }} }}"),
                    _ => format!("{{ \"{id}\": {version} }}"),
                };
                return Ok(insert(config, owner, name, &value));
            }
        }
    }
    Ok(match member(owner, id) {
        Some(found) => {
            let span = found.value.span();
            let (start, end) = (span.start as usize, span.end as usize);
            format!("{}{version}{}", &config[..start], &config[end..])
        }
        None => insert(config, owner, id, &version),
    })
}

pub(super) fn remove(config: &str, id: &str) -> Result<String> {
    let document = parse(config)?;
    let owner = member(root(&document)?, "salp").map(|salp| salp.value);
    let listed = owner.and_then(|salp| member(salp, "extensions"));
    let found = listed.and_then(|listed| Some((listed, member(listed.value, id)?)));
    let (Some(owner), Some((listed, found))) = (owner, found) else {
        miette::bail!("the config doesn't list `{id}` in `salp.extensions`");
    };
    Ok(match members(listed.value).len() {
        1 => cut(config, owner, listed),
        _ => cut(config, listed.value, found),
    })
}

fn parse(config: &str) -> Result<JsonDocument> {
    JsonDocument::parse_tolerant(config.to_owned(), None)
        .map_err(|error| miette::miette!("the config is not valid JSON: {error}"))
}

fn root(document: &JsonDocument) -> Result<JsonNode<'_>> {
    document
        .root()
        .filter(|root| is_object(*root))
        .ok_or_else(|| miette::miette!("the config is not a JSON object"))
}

fn is_object(node: JsonNode<'_>) -> bool {
    node.as_object().is_some()
}

fn members(node: JsonNode<'_>) -> Vec<JsonMember<'_>> {
    node.as_object()
        .map(|object| object.members().collect())
        .unwrap_or_default()
}

fn member<'d>(node: JsonNode<'d>, name: &str) -> Option<JsonMember<'d>> {
    members(node)
        .into_iter()
        .find(|member| member.key.as_str() == name)
}

/// Add a member after the last one of `owner`, on a line of its own if that
/// one has one.
fn insert(config: &str, owner: JsonNode<'_>, name: &str, value: &str) -> String {
    let text = format!("\"{name}\": {value}");
    let Some(last) = members(owner).pop() else {
        let start = owner.span().start as usize + 1;
        let rest = config[start..].trim_start();
        return format!("{}{text}{rest}", &config[..start]);
    };
    let (start, end) = (last.span().start as usize, last.span().end as usize);
    let line = config[..start].rfind('\n').map_or(0, |at| at + 1);
    let indent = &config[line..start];
    let separator = match indent.trim().is_empty() && line > 0 {
        true if config[..line].ends_with("\r\n") => format!(",\r\n{indent}"),
        true => format!(",\n{indent}"),
        false => ", ".into(),
    };
    format!("{}{separator}{text}{}", &config[..end], &config[end..])
}

/// Remove `member` from `owner` with the comma that separated it. Comments
/// around it stay.
fn cut(config: &str, owner: JsonNode<'_>, member: JsonMember<'_>) -> String {
    let members = members(owner);
    let at = members
        .iter()
        .position(|other| other.key.id() == member.key.id())
        .expect("a member of its owner");
    let text = |start: u32, end: u32| &config[start as usize..end as usize];
    let (start, end) = (member.span().start, member.span().end);
    let (from, to, kept) = match (at.checked_sub(1), members.get(at + 1)) {
        (Some(previous), _) => {
            let from = members[previous].span().end;
            let kept = without_comma(text(from, start));
            // The line break after a comment that now ends its line is there already.
            let rest = config[end as usize..].trim_start_matches([' ', '\t']);
            let kept = match rest.starts_with(['\r', '\n']) {
                true => kept.trim_end().to_owned(),
                false => kept,
            };
            (from, end, kept)
        }
        (None, Some(next)) => {
            let to = next.span().start;
            (
                start,
                to,
                without_comma(text(end, to)).trim_start().to_owned(),
            )
        }
        (None, None) => {
            let (from, to) = (owner.span().start + 1, owner.span().end - 1);
            let after = without_comma(text(end, to));
            (from, to, format!("{}{after}", text(from, start)))
        }
    };
    let kept = if kept.trim().is_empty() { "" } else { &kept };
    format!(
        "{}{kept}{}",
        &config[..from as usize],
        &config[to as usize..]
    )
}

/// The text between two members without its comma, which comments can hide.
fn without_comma(gap: &str) -> String {
    let mut at = 0;
    while let Some(next) = gap[at..].find([',', '/']).map(|found| at + found) {
        let rest = &gap[next..];
        if let Some(after) = rest.strip_prefix(',') {
            return format!("{}{}", &gap[..next], after);
        }
        let end = if rest.starts_with("/*") { "*/" } else { "\n" };
        at = match rest.find(end) {
            Some(found) => next + found + end.len(),
            None => gap.len(),
        };
    }
    gap.to_owned()
}

#[cfg(test)]
mod tests {
    use super::{add, remove};

    #[test]
    fn adds_to_any_config_and_keeps_its_formatting() {
        for (config, expected) in [
            (
                "{\n  // mine\n  \"name\": \"Demo\" // end\n}\n",
                "{\n  // mine\n  \"name\": \"Demo\",\n  \"salp\": { \"extensions\": { \"yaml\": \"1.0.0\" } } // end\n}\n",
            ),
            (
                "{\r\n\t\"salp\": {\r\n\t\t\"build\": {}\r\n\t}\r\n}",
                "{\r\n\t\"salp\": {\r\n\t\t\"build\": {},\r\n\t\t\"extensions\": { \"yaml\": \"1.0.0\" }\r\n\t}\r\n}",
            ),
            (
                r#"{"salp":{"extensions":{"loop":"2.0.0",}}}"#,
                r#"{"salp":{"extensions":{"loop":"2.0.0", "yaml": "1.0.0",}}}"#,
            ),
            (
                r#"{"salp":{"extensions":{"yaml":"0.1.0"}}}"#,
                r#"{"salp":{"extensions":{"yaml":"1.0.0"}}}"#,
            ),
            (
                "{}",
                r#"{"salp": { "extensions": { "yaml": "1.0.0" } }}"#,
            ),
        ] {
            assert_eq!(add(config, "yaml", "1.0.0").unwrap(), expected);
        }
        assert!(add(r#"{"salp":1}"#, "yaml", "1.0.0").is_err());
        assert!(add("[]", "yaml", "1.0.0").is_err());
    }

    #[test]
    fn removes_one_entry_or_the_whole_empty_list() {
        for (config, expected) in [
            (
                "{\"salp\":{\"extensions\":{\n  \"a\":\"1.0.0\",\n  \"yaml\":\"1.0.0\"\n}}}",
                "{\"salp\":{\"extensions\":{\n  \"a\":\"1.0.0\"\n}}}",
            ),
            (
                r#"{"salp":{"extensions":{"yaml":"1.0.0","z":"1.0.0"}}}"#,
                r#"{"salp":{"extensions":{"z":"1.0.0"}}}"#,
            ),
            (
                r#"{"salp":{"build":{},"extensions":{"yaml":"1.0.0"}}}"#,
                r#"{"salp":{"build":{}}}"#,
            ),
            (
                "{\"salp\":{\n  \"build\":{}, // one, two\n  \"extensions\":{\"yaml\":\"1.0.0\"}\n}}",
                "{\"salp\":{\n  \"build\":{} // one, two\n}}",
            ),
            (
                "{\"salp\":{\"build\":{} /* a, b */, // c\n\"extensions\":{\"yaml\":\"1.0.0\"}}}",
                "{\"salp\":{\"build\":{} /* a, b */ // c\n}}",
            ),
            (
                "{\"salp\":{\"extensions\":{\n  \"yaml\":\"1.0.0\",\n  // about z\n  \"z\":\"1.0.0\"\n}}}",
                "{\"salp\":{\"extensions\":{\n  // about z\n  \"z\":\"1.0.0\"\n}}}",
            ),
            (
                "{\"salp\":{\n  // mine\n  \"extensions\":{\"yaml\":\"1.0.0\"},\n}}",
                "{\"salp\":{\n  // mine\n  \n}}",
            ),
        ] {
            assert_eq!(remove(config, "yaml").unwrap(), expected);
        }
        assert!(remove("{}", "yaml").is_err());
    }
}
