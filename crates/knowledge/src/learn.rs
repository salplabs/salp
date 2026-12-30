//! Microsoft Learn creator docs: search through Learn's public API or its
//! CORS-enabled Markdown repository, and read pages from that repository.

use salp_protocol::{DocResult, DocSource};
use salp_syntax::Order as _;

use crate::query_tokens;
use crate::url::encode_component;

pub const REPO: &str = "MicrosoftDocs/minecraft-creator";
pub const BRANCH: &str = "main";
const SECTION: &str = "/minecraft/creator/";

/// Search restricted to the Minecraft scope, which keeps other products out.
pub fn search_url(query: &str, top: u32) -> String {
    format!(
        "https://learn.microsoft.com/api/search?search={}&locale=en-us&%24top={top}&%24filter={}",
        encode_component(query),
        encode_component("scopes/any(t: t eq 'Minecraft')"),
    )
}

pub fn parse_search(json: &str, limit: usize) -> Result<Vec<DocResult>, String> {
    let document = salp_json::JsonDocument::parse_strict(json, None)
        .map_err(|error| format!("unreadable Learn search response: {error}"))?;
    let value = document
        .root()
        .ok_or("unreadable Learn search response: empty")?;
    let results = value
        .get("results")
        .and_then(|results| results.as_array())
        .ok_or("Learn search returned no results list")?;
    Ok(results
        .iter()
        .filter_map(|result| {
            let url = result.get("url")?.as_str()?;
            // The section landing page is a table of contents, not an answer.
            if !url.contains(SECTION) || url.trim_end_matches('/').ends_with("/minecraft/creator") {
                return None;
            }
            Some(DocResult {
                source: DocSource::Learn,
                title: result.get("title")?.as_str()?.trim().to_owned(),
                url: url.to_owned(),
                snippet: result
                    .get("description")
                    .and_then(|description| description.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_owned(),
            })
        })
        .take(limit)
        .collect())
}

/// Candidate Markdown pages for hosts that cannot call Learn's search API.
/// Filename matches outrank folder matches; old Script API versions come after
/// current reference pages with the same score. Source snippets are not pages.
pub fn candidates<'a>(tree: &'a [String], query: &str, limit: usize) -> Vec<&'a String> {
    let mut tokens = query_tokens(query);
    if tokens.len() > 1 {
        tokens.retain(|token| token != "minecraft");
    }
    let mut scored: Vec<_> = tree
        .iter()
        .filter_map(|path| {
            let lower = path.to_lowercase();
            let key = lower.strip_prefix("creator/")?.strip_suffix(".md")?;
            if key.starts_with("reference/source/")
                || key.split('/').any(|part| part.starts_with('_'))
            {
                return None;
            }
            let name = key.rsplit('/').next()?;
            let words: Vec<_> = name.split(['_', '-', '.']).collect();
            let score: usize = tokens
                .iter()
                .map(|token| {
                    if words.contains(&token.as_str()) {
                        12
                    } else if name.contains(token.as_str()) {
                        8
                    } else if key.contains(token.as_str()) {
                        2
                    } else {
                        0
                    }
                })
                .sum();
            (score > 0).then_some((score, key.starts_with("priorscriptapi/"), path))
        })
        .collect();
    scored.order_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.len().cmp(&b.2.len()))
            .then_with(|| a.2.cmp(b.2))
    });
    scored
        .into_iter()
        .take(limit)
        .map(|(_, _, path)| path)
        .collect()
}

/// Canonical Learn URL for a Markdown path selected from the source repository.
pub fn repo_page_url(path: &str) -> String {
    let key = path.strip_prefix("creator/").unwrap_or(path);
    let key = key.strip_suffix(".md").unwrap_or(key).to_lowercase();
    page_url(key.strip_suffix("/index").unwrap_or(&key))
}

/// `/en-us/minecraft/creator/Reference/Foo/` → `reference/foo`; the section root is `index`.
pub fn page_key(path: &str) -> Option<String> {
    let lower = path.to_lowercase();
    let key = match lower.find(SECTION) {
        Some(start) => lower[start + SECTION.len()..].trim_matches('/'),
        None => lower
            .ends_with(SECTION.trim_end_matches('/'))
            .then_some("")?,
    };
    let key = key.strip_suffix(".md").unwrap_or(key);
    Some(if key.is_empty() { "index" } else { key }.to_owned())
}

/// Repository Markdown for a page key. Learn lower-cases URLs; the repository does not.
pub fn repo_path<'a>(tree: &'a [String], key: &str) -> Option<&'a String> {
    let wanted = [format!("{key}.md"), format!("{key}/index.md")];
    tree.iter().find(|path| {
        let lower = path.to_lowercase();
        lower
            .strip_prefix("creator/")
            .is_some_and(|rest| wanted.iter().any(|candidate| candidate == rest))
    })
}

pub fn page_url(key: &str) -> String {
    if key == "index" {
        "https://learn.microsoft.com/en-us/minecraft/creator/".to_owned()
    } else {
        format!("https://learn.microsoft.com/en-us/minecraft/creator/{key}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_is_scoped_and_filtered() {
        assert!(search_url("rideable", 8)
            .contains("%24filter=scopes%2Fany%28t%3A%20t%20eq%20%27Minecraft%27%29"));
        let json = r#"{"results":[
            {"title":"Windows","url":"https://learn.microsoft.com/en-us/windows/","description":"x"},
            {"title":"Creator Documentation","url":"https://learn.microsoft.com/en-us/minecraft/creator/","description":"x"},
            {"title":"minecraft:rideable","url":"https://learn.microsoft.com/en-us/minecraft/creator/reference/rideable","description":"Seats."}
        ]}"#;
        let results = parse_search(json, 5).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "minecraft:rideable");
        assert_eq!(results[0].snippet, "Seats.");
    }

    #[test]
    fn maps_page_urls_to_repository_markdown() {
        let tree = vec![
            "creator/Reference/Content/EntityReference/Examples/EntityComponents/minecraftComponent_rideable.md".to_owned(),
            "creator/Documents/index.md".to_owned(),
        ];
        let key = page_key("/en-us/minecraft/creator/reference/content/entityreference/examples/entitycomponents/minecraftcomponent_rideable").unwrap();
        assert_eq!(repo_path(&tree, &key), Some(&tree[0]));
        assert_eq!(
            repo_path(&tree, &page_key("/minecraft/creator/documents/").unwrap()),
            Some(&tree[1])
        );
        assert_eq!(
            page_key("/en-us/minecraft/creator/").as_deref(),
            Some("index")
        );
        assert_eq!(
            page_key("/en-us/minecraft/creator").as_deref(),
            Some("index")
        );
        assert_eq!(
            page_key("/minecraft/creator/a.md.md").as_deref(),
            Some("a.md")
        );
        assert!(page_key("/en-us/windows/").is_none());
    }

    #[test]
    fn repository_search_prefers_named_pages_and_current_apis() {
        let tree: Vec<String> = [
            "creator/Reference/Content/EntityReference/Examples/EntityComponents/minecraftComponent_rideable.md",
            "creator/ScriptAPI/minecraft/server/EntityRideableComponent.md",
            "creator/PriorScriptAPI/minecraft/server-1xx/EntityRideableComponent.md",
            "creator/Reference/Source/Templates/rideable.md",
            "creator/_includes/rideable.md",
            "creator/Documents/BehaviorPack.md",
            "README.md",
        ].into_iter().map(str::to_owned).collect();
        assert_eq!(
            candidates(&tree, "minecraft:rideable", 8),
            vec![&tree[0], &tree[1], &tree[2]]
        );
        assert_eq!(candidates(&tree, "behavior pack", 1), vec![&tree[5]]);
        assert!(candidates(&tree, "unmatched", 8).is_empty());
        assert_eq!(repo_page_url(&tree[0]), "https://learn.microsoft.com/en-us/minecraft/creator/reference/content/entityreference/examples/entitycomponents/minecraftcomponent_rideable");
        assert_eq!(
            repo_page_url("creator/creator/a.md"),
            "https://learn.microsoft.com/en-us/minecraft/creator/creator/a"
        );
        assert_eq!(
            repo_page_url("creator/Documents/index.md"),
            "https://learn.microsoft.com/en-us/minecraft/creator/documents"
        );
    }
}
