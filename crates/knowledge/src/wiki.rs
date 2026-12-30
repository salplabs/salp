//! Bedrock Wiki pages from their source repository. The wiki has no public
//! search API of its own, so candidates are picked from page paths and then
//! ranked by their content.

use crate::text::query_tokens;
use salp_syntax::Order as _;

pub const REPO: &str = "Bedrock-OSS/bedrock-wiki";
pub const BRANCH: &str = "wiki";

/// Content pages: Markdown under `docs/`, without templates and assets.
pub fn pages(tree: &[String]) -> Vec<&String> {
    tree.iter()
        .filter(|path| path.starts_with("docs/") && path.ends_with(".md"))
        .filter(|path| {
            let name = path.rsplit('/').next().unwrap_or("");
            !name.starts_with(['[', '_']) && !path.starts_with("docs/public/")
        })
        .collect()
}

/// `docs/entities/entity-intro-bp.md` → `https://wiki.bedrock.dev/entities/entity-intro-bp`.
pub fn page_url(path: &str) -> String {
    let page = path.strip_prefix("docs/").unwrap_or(path);
    let page = page.strip_suffix(".md").unwrap_or(page);
    let page = if page == "index" {
        ""
    } else {
        page.strip_suffix("/index").unwrap_or(page)
    };
    format!("https://wiki.bedrock.dev/{page}")
}

/// Site path → first repository candidate. Readers also try a directory's
/// `index.md` when the corresponding named page does not exist.
pub fn repo_path(site_path: &str) -> String {
    let page = site_path.trim_matches('/');
    let page = page.strip_suffix(".html").unwrap_or(page);
    if page.is_empty() {
        "docs/index.md".to_owned()
    } else {
        format!("docs/{page}.md")
    }
}

/// Pages whose path mentions the query, best first. Whole path words score above partial ones.
pub fn candidates<'a>(pages: &[&'a String], query: &str, limit: usize) -> Vec<&'a String> {
    let tokens = query_tokens(query);
    let mut scored: Vec<(usize, &String)> = pages
        .iter()
        .map(|path| {
            let lower = path.to_lowercase();
            let words: Vec<&str> = lower.split(['/', '-', '_', '.']).collect();
            let score = tokens
                .iter()
                .map(|token| {
                    if words.contains(&token.as_str()) {
                        3
                    } else if words.iter().any(|word| {
                        word.starts_with(token.as_str())
                            || (token.starts_with(*word) && word.len() > 3)
                    }) {
                        2
                    } else if lower.contains(token.as_str()) {
                        1
                    } else {
                        0
                    }
                })
                .sum();
            (score, *path)
        })
        .filter(|(score, _)| *score > 0)
        .collect();
    scored.order_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.len().cmp(&b.1.len())));
    scored
        .into_iter()
        .take(limit)
        .map(|(_, path)| path)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_between_site_and_repository() {
        assert_eq!(
            page_url("docs/entities/entity-intro-bp.md"),
            "https://wiki.bedrock.dev/entities/entity-intro-bp"
        );
        assert_eq!(
            page_url("docs/blocks/index.md"),
            "https://wiki.bedrock.dev/blocks"
        );
        assert_eq!(
            repo_path("/entities/entity-intro-bp"),
            "docs/entities/entity-intro-bp.md"
        );
        assert_eq!(repo_path("/"), "docs/index.md");
        assert_eq!(repo_path("/docs/a.html"), "docs/docs/a.md");
        assert_eq!(
            page_url("docs/docs/a.md"),
            "https://wiki.bedrock.dev/docs/a"
        );
        assert_eq!(page_url("docs/index.md"), "https://wiki.bedrock.dev/");
        assert_eq!(
            page_url("docs/blocks/block-index.md"),
            "https://wiki.bedrock.dev/blocks/block-index"
        );
    }

    #[test]
    fn picks_candidates_by_path_words() {
        let tree: Vec<String> = [
            "docs/entities/entity-intro-bp.md",
            "docs/entities/riding.md",
            "docs/blocks/block-components.md",
            "docs/[file].md",
            "docs/public/x.md",
        ]
        .iter()
        .map(|path| path.to_string())
        .collect();
        let pages = pages(&tree);
        assert_eq!(pages.len(), 3);
        assert_eq!(
            candidates(&pages, "riding entities", 2)[0],
            "docs/entities/riding.md"
        );
        assert_eq!(
            candidates(&pages, "block components", 1)[0],
            "docs/blocks/block-components.md"
        );
        assert!(candidates(&pages, "zzz", 5).is_empty());
    }
}
