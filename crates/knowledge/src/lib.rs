//! Live Bedrock reference knowledge without bundling any of it.
//!
//! Everything here is pure: it builds the URLs a host fetches and turns the
//! fetched text into ranked results, readable pages and vanilla file matches.
//! `salp_service` drives the fetching and caching through its host's HTTP
//! capability, so the CLI, the desktop app and the browser IDE behave alike.
//!
//! Sources:
//! - Microsoft Learn creator docs: search API, Markdown from `MicrosoftDocs/minecraft-creator`
//! - Bedrock Wiki: Markdown from `Bedrock-OSS/bedrock-wiki`
//! - bedrock.dev: generated reference pages (HTML)
//! - Vanilla packs: `Mojang/bedrock-samples`

mod github;
mod html;
pub mod learn;
mod markdown;
mod text;
pub mod url;
pub mod vanilla;
pub mod wiki;

pub use github::{parse_tree, raw_url, tree_url};
pub use html::html_to_text;
pub use markdown::{clip, strip_front_matter};
pub use text::{query_tokens, relevance, snippet};

use salp_protocol::DocSource;

/// Longest page text handed back to a reader, in characters.
pub const MAX_PAGE_CHARS: usize = 40_000;

/// A documentation URL resolved to the source that can serve it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocTarget {
    /// `key` is the lower-case page path below `minecraft/creator/`.
    Learn { key: String },
    /// Repository path of the page, e.g. `docs/entities/entity-intro-bp.md`.
    Wiki { path: String },
    /// bedrock.dev pages are read as HTML.
    BedrockDev { url: String },
    /// Only the Minecraft Style Guide is supported.
    BlockbenchStyleGuide,
}

impl DocTarget {
    pub fn source(&self) -> DocSource {
        match self {
            Self::Learn { .. } => DocSource::Learn,
            Self::Wiki { .. } => DocSource::Wiki,
            Self::BedrockDev { .. } => DocSource::BedrockDev,
            Self::BlockbenchStyleGuide => DocSource::Blockbench,
        }
    }
}

/// Resolve a URL on one of the allowed documentation sites. Anything else is refused.
pub fn doc_target(raw: &str) -> Option<DocTarget> {
    let parsed = url::parse(raw)?;
    match parsed.host.as_str() {
        "learn.microsoft.com" => learn::page_key(&parsed.path).map(|key| DocTarget::Learn { key }),
        "wiki.bedrock.dev" => Some(DocTarget::Wiki {
            path: wiki::repo_path(&parsed.path),
        }),
        "bedrock.dev" => Some(DocTarget::BedrockDev {
            url: format!("https://bedrock.dev{}", parsed.path),
        }),
        "blockbench.net"
            if parsed.path.trim_end_matches('/') == "/wiki/guides/minecraft-style-guide" =>
        {
            Some(DocTarget::BlockbenchStyleGuide)
        }
        _ => None,
    }
}

/// Canonical URL for the one supported Blockbench page.
pub const BLOCKBENCH_STYLE_GUIDE_URL: &str =
    "https://www.blockbench.net/wiki/guides/minecraft-style-guide/";

/// Human-readable list of the sites `doc_target` accepts, for error messages.
pub const ALLOWED_DOC_SITES: &str = "learn.microsoft.com/minecraft/creator, wiki.bedrock.dev, bedrock.dev and blockbench.net/wiki/guides/minecraft-style-guide";

#[cfg(test)]
mod blockbench_tests {
    use super::*;

    #[test]
    fn blockbench_accepts_only_the_style_guide_and_canonicalizes_the_host() {
        for url in [
            BLOCKBENCH_STYLE_GUIDE_URL,
            "https://blockbench.net/wiki/guides/minecraft-style-guide#shading",
        ] {
            let target = doc_target(url).unwrap();
            assert_eq!(target, DocTarget::BlockbenchStyleGuide);
            assert_eq!(target.source(), DocSource::Blockbench);
        }
        for url in [
            "https://blockbench.net/wiki/guides/other",
            "https://blockbench.net/wiki/guides/minecraft-style-guide/child",
            "https://blockbench.net.evil.test/wiki/guides/minecraft-style-guide",
            "https://blockbench.net@evil.test/wiki/guides/minecraft-style-guide",
        ] {
            assert!(doc_target(url).is_none(), "{url}");
        }
    }
}
