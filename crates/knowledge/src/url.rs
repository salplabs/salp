//! Just enough URL handling for the known documentation hosts.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrl {
    pub host: String,
    /// Path starting with `/`, without query or fragment.
    pub path: String,
}

/// Parse an `https://` URL (scheme optional). Query strings and fragments are dropped.
pub fn parse(raw: &str) -> Option<ParsedUrl> {
    let trimmed = raw.trim();
    let rest = trimmed
        .split_once("://")
        .filter(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")
        })
        .map_or(trimmed, |(_, rest)| rest);
    let end = rest.find(['?', '#']).unwrap_or(rest.len());
    let rest = &rest[..end];
    let (host, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let host = host.to_ascii_lowercase();
    if host.is_empty() || host.contains(['@', ':']) || path.contains("..") {
        return None;
    }
    Some(ParsedUrl {
        host: host.strip_prefix("www.").unwrap_or(&host).to_owned(),
        path: path.to_owned(),
    })
}

/// Percent-encode a query component.
pub fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Percent-encode each path segment, keeping the separators.
pub fn encode_path(path: &str) -> String {
    path.split('/')
        .map(encode_component)
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_known_hosts_and_rejects_tricks() {
        assert_eq!(
            parse("https://www.wiki.bedrock.dev/entities/intro?x=1#top"),
            Some(ParsedUrl {
                host: "wiki.bedrock.dev".into(),
                path: "/entities/intro".into()
            })
        );
        assert_eq!(parse("learn.microsoft.com").unwrap().path, "/");
        assert_eq!(parse("HTTPS://Learn.Microsoft.com/a").unwrap().path, "/a");
        assert_eq!(parse("https://www.www.a.b").unwrap().host, "www.a.b");
        assert!(parse("https://user@evil.com/").is_none());
        assert!(parse("https://wiki.bedrock.dev/../etc").is_none());
    }

    #[test]
    fn encodes_components() {
        assert_eq!(
            encode_component("minecraft:bee eq 'x'"),
            "minecraft%3Abee%20eq%20%27x%27"
        );
        assert_eq!(
            encode_path("docs/a b/[file].md"),
            "docs/a%20b/%5Bfile%5D.md"
        );
    }
}
