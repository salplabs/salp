//! Knowledge domain: live Bedrock docs and vanilla samples through the host's
//! [`HttpClient`]. Parsing and ranking live in `salp_knowledge`; this module
//! only sequences fetches and keeps a small in-memory cache, so repository
//! listings are not re-downloaded for every lookup (GitHub's unauthenticated
//! API allows 60 requests an hour).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures_util::future::{join, join_all};
use salp_knowledge as knowledge;
use salp_protocol::{
    DocPage, DocResult, DocSource, ErrorCode, HostError, KnowledgeRequest, KnowledgeResponse,
    MinecraftEdition, VanillaText,
};

use crate::host::{Host, HttpClient};

const HOUR: u64 = 60 * 60 * 1000;
/// Repository listings change rarely.
const LISTING_TTL: u64 = 6 * HOUR;
const PAGE_TTL: u64 = HOUR;
const MAX_ENTRIES: usize = 192;
const DEFAULT_RESULTS: usize = 6;
const MAX_RESULTS: usize = 10;
/// Wiki pages fetched to rank a search; the rest are judged by path only.
const WIKI_CANDIDATES: usize = 8;
const LEARN_CANDIDATES: usize = 8;
pub(crate) const MAX_VANILLA_CHARS: usize = 30_000;

#[derive(Default)]
pub(crate) struct KnowledgeCache {
    entries: Mutex<HashMap<String, (u64, Arc<String>)>>,
}

impl KnowledgeCache {
    fn get(&self, url: &str, now: u64) -> Option<Arc<String>> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries
            .get(url)
            .filter(|(expires, _)| *expires > now)
            .map(|(_, text)| text.clone())
    }

    fn put(&self, url: &str, text: Arc<String>, now: u64, ttl: u64) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries.retain(|_, (expires, _)| *expires > now);
        if entries.len() >= MAX_ENTRIES {
            if let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, (expires, _))| *expires)
                .map(|(key, _)| key.clone())
            {
                entries.remove(&oldest);
            }
        }
        entries.insert(url.to_owned(), (now + ttl, text));
    }
}

struct Fetcher<'a, H: Host + ?Sized> {
    host: &'a H,
    http: &'a dyn HttpClient,
    cache: &'a KnowledgeCache,
}

impl<H: Host + ?Sized> Fetcher<'_, H> {
    async fn text(&self, url: &str, ttl: u64) -> Result<Arc<String>, HostError> {
        if let Some(hit) = self.cache.get(url, self.host.now_millis()) {
            return Ok(hit);
        }
        let text = Arc::new(self.http.get(url).await?);
        self.cache
            .put(url, text.clone(), self.host.now_millis(), ttl);
        Ok(text)
    }

    async fn tree(&self, repo: &str, branch: &str) -> Result<Vec<String>, HostError> {
        let listing = self
            .text(&knowledge::tree_url(repo, branch), LISTING_TTL)
            .await?;
        knowledge::parse_tree(&listing)
            .map_err(|message| HostError::new(ErrorCode::Internal, message))
    }
}

pub(crate) async fn handle<H: Host + ?Sized>(
    host: &H,
    cache: &KnowledgeCache,
    request: KnowledgeRequest,
) -> Result<KnowledgeResponse, HostError> {
    let http = host.http().ok_or_else(|| {
        HostError::unsupported("Bedrock docs and vanilla samples need network access, which this host does not provide")
    })?;
    let fetcher = Fetcher { host, http, cache };
    match request {
        KnowledgeRequest::SearchDocs { query, limit } => {
            let limit = limit.map_or(DEFAULT_RESULTS, |limit| {
                (limit as usize).clamp(1, MAX_RESULTS)
            });
            search_docs(&fetcher, query.trim(), limit)
                .await
                .map(|results| KnowledgeResponse::Docs { results })
        }
        KnowledgeRequest::ReadDoc { url } => {
            read_doc(&fetcher, &url).await.map(KnowledgeResponse::Doc)
        }
        KnowledgeRequest::VanillaExample {
            identifier,
            edition,
        } => vanilla_example(&fetcher, &identifier, edition.unwrap_or_default()).await,
        KnowledgeRequest::VanillaImage { path, edition } => {
            vanilla_image(&fetcher, &path, edition.unwrap_or_default()).await
        }
        KnowledgeRequest::ReadVanilla { path, edition } => {
            read_vanilla(&fetcher, &path, edition.unwrap_or_default())
                .await
                .map(KnowledgeResponse::VanillaFile)
        }
    }
}

async fn search_docs<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    query: &str,
    limit: usize,
) -> Result<Vec<DocResult>, HostError> {
    if knowledge::query_tokens(query).is_empty() {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "Search for at least one meaningful word.",
        ));
    }
    let (learn, wiki) = join(
        search_learn(fetcher, query, limit),
        search_wiki(fetcher, query, limit),
    )
    .await;
    match (learn, wiki) {
        (Ok(learn), Ok(wiki)) => Ok(interleave(learn, wiki, limit)),
        (Ok(results), Err(error)) | (Err(error), Ok(results)) => {
            if results.is_empty() {
                Err(error)
            } else {
                Ok(results)
            }
        }
        (Err(error), Err(_)) => Err(error),
    }
}

/// Alternate sources so neither crowds the other out; both keep their own ranking.
fn interleave(learn: Vec<DocResult>, wiki: Vec<DocResult>, limit: usize) -> Vec<DocResult> {
    let mut out = Vec::with_capacity(limit);
    let mut learn = learn.into_iter();
    let mut wiki = wiki.into_iter();
    while out.len() < limit {
        let (a, b) = (learn.next(), wiki.next());
        if a.is_none() && b.is_none() {
            break;
        }
        out.extend(a.into_iter().chain(b).take(limit - out.len()));
    }
    out
}

async fn search_learn<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    query: &str,
    limit: usize,
) -> Result<Vec<DocResult>, HostError> {
    // Learn's search API does not send Access-Control-Allow-Origin. Browser
    // hosts use the public Markdown source directly; native hosts can retain
    // full-text search and use the same repository fallback during an outage.
    let mut failure = None;
    if !fetcher.http.requires_cors() {
        let body = fetcher
            .text(&knowledge::learn::search_url(query, 12), PAGE_TTL)
            .await;
        match body.and_then(|body| {
            knowledge::learn::parse_search(&body, limit).map_err(crate::error::internal)
        }) {
            Ok(results) => return Ok(results),
            Err(error) => failure = Some(error),
        }
    }
    let results = search_learn_repository(fetcher, query, limit).await?;
    // The repository search only knows page paths, so finding nothing there
    // does not mean that the full-text search would have found nothing.
    match failure {
        Some(error) if results.is_empty() => Err(error),
        _ => Ok(results),
    }
}

async fn search_learn_repository<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    query: &str,
    limit: usize,
) -> Result<Vec<DocResult>, HostError> {
    let tree = fetcher
        .tree(knowledge::learn::REPO, knowledge::learn::BRANCH)
        .await?;
    let candidates = knowledge::learn::candidates(&tree, query, LEARN_CANDIDATES);
    let tokens = knowledge::query_tokens(query);
    let urls: Vec<_> = candidates
        .iter()
        .map(|path| knowledge::raw_url(knowledge::learn::REPO, knowledge::learn::BRANCH, path))
        .collect();
    let bodies = join_all(urls.iter().map(|url| fetcher.text(url, PAGE_TTL))).await;
    let mut scored = Vec::new();
    let mut failure = None;
    for (path, body) in candidates.iter().zip(bodies) {
        let body = match body {
            Ok(body) => body,
            Err(error) => {
                failure = Some(error);
                continue;
            }
        };
        let (title, text) = knowledge::strip_front_matter(&body);
        let title = title.unwrap_or_else(|| {
            path.rsplit('/')
                .next()
                .unwrap_or(path)
                .trim_end_matches(".md")
                .replace(['-', '_'], " ")
        });
        scored.push((
            knowledge::relevance(&title, &text, &tokens),
            DocResult {
                source: DocSource::Learn,
                title,
                url: knowledge::learn::repo_page_url(path),
                snippet: knowledge::snippet(&text, &tokens, 280),
            },
        ));
    }
    if scored.is_empty() {
        if let Some(error) = failure {
            return Err(error);
        }
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    Ok(scored
        .into_iter()
        .take(limit)
        .map(|(_, result)| result)
        .collect())
}

async fn search_wiki<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    query: &str,
    limit: usize,
) -> Result<Vec<DocResult>, HostError> {
    let tree = fetcher
        .tree(knowledge::wiki::REPO, knowledge::wiki::BRANCH)
        .await?;
    let pages = knowledge::wiki::pages(&tree);
    let candidates = knowledge::wiki::candidates(&pages, query, WIKI_CANDIDATES);
    let tokens = knowledge::query_tokens(query);
    let urls: Vec<String> = candidates
        .iter()
        .map(|path| knowledge::raw_url(knowledge::wiki::REPO, knowledge::wiki::BRANCH, path))
        .collect();
    let bodies = join_all(urls.iter().map(|url| fetcher.text(url, PAGE_TTL))).await;
    let mut scored = Vec::new();
    let mut failure = None;
    for (path, body) in candidates.iter().zip(bodies) {
        let body = match body {
            Ok(body) => body,
            Err(error) => {
                failure = Some(error);
                continue;
            }
        };
        let (title, text) = knowledge::strip_front_matter(&body);
        let title = title.unwrap_or_else(|| {
            path.rsplit('/')
                .next()
                .unwrap_or(path)
                .trim_end_matches(".md")
                .replace('-', " ")
        });
        let score = knowledge::relevance(&title, &text, &tokens);
        scored.push((
            score,
            DocResult {
                source: DocSource::Wiki,
                snippet: knowledge::snippet(&text, &tokens, 280),
                url: knowledge::wiki::page_url(path),
                title,
            },
        ));
    }
    if scored.is_empty() {
        if let Some(error) = failure {
            return Err(error);
        }
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    Ok(scored
        .into_iter()
        .take(limit)
        .map(|(_, result)| result)
        .collect())
}

async fn read_doc<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    url: &str,
) -> Result<DocPage, HostError> {
    let target = knowledge::doc_target(url).ok_or_else(|| {
        HostError::new(
            ErrorCode::InvalidInput,
            format!("Only {} pages can be read.", knowledge::ALLOWED_DOC_SITES),
        )
    })?;
    let source = target.source();
    let (title, text, canonical) = match target {
        knowledge::DocTarget::Learn { key } => {
            let tree = fetcher
                .tree(knowledge::learn::REPO, knowledge::learn::BRANCH)
                .await?;
            let page_url = knowledge::learn::page_url(&key);
            match knowledge::learn::repo_path(&tree, &key) {
                Some(path) => {
                    let body = fetcher
                        .text(
                            &knowledge::raw_url(
                                knowledge::learn::REPO,
                                knowledge::learn::BRANCH,
                                path,
                            ),
                            PAGE_TTL,
                        )
                        .await?;
                    let (title, text) = knowledge::strip_front_matter(&body);
                    (title, text, page_url)
                }
                // Generated reference pages have no Markdown source; read the rendered page.
                None => {
                    let html = fetcher.text(&page_url, PAGE_TTL).await?;
                    let (title, text) = knowledge::html_to_text(&html);
                    (title, text, page_url)
                }
            }
        }
        knowledge::DocTarget::Wiki { path } => {
            let direct = fetcher
                .text(
                    &knowledge::raw_url(knowledge::wiki::REPO, knowledge::wiki::BRANCH, &path),
                    PAGE_TTL,
                )
                .await;
            let (body, path) = match direct {
                Ok(body) => (body, path),
                Err(direct_error) => {
                    // Directory landing pages share their URL with the directory:
                    // `/blocks` is backed by `docs/blocks/index.md`.
                    let index = format!("{}/index.md", path.trim_end_matches(".md"));
                    let body = fetcher
                        .text(
                            &knowledge::raw_url(
                                knowledge::wiki::REPO,
                                knowledge::wiki::BRANCH,
                                &index,
                            ),
                            PAGE_TTL,
                        )
                        .await
                        .map_err(|index_error| match (direct_error.code, index_error.code) {
                            (ErrorCode::NotFound, ErrorCode::NotFound) => HostError::new(
                                ErrorCode::NotFound,
                                format!("No Bedrock Wiki page at {url}."),
                            ),
                            (ErrorCode::NotFound, _) => index_error,
                            _ => direct_error,
                        })?;
                    (body, index)
                }
            };
            let (title, text) = knowledge::strip_front_matter(&body);
            (title, text, knowledge::wiki::page_url(&path))
        }
        knowledge::DocTarget::BlockbenchStyleGuide => {
            let url = knowledge::BLOCKBENCH_STYLE_GUIDE_URL;
            let html = fetcher.text(url, PAGE_TTL).await?;
            let (title, text) = knowledge::html_to_text(&html);
            // The guide relies on illustrated comparisons; text alone is not a complete rendition.
            (
                title,
                format!("Text-only extraction; illustrations are not included.\n\n{text}"),
                url.to_owned(),
            )
        }
        knowledge::DocTarget::BedrockDev { url } => {
            let html = fetcher.text(&url, PAGE_TTL).await?;
            let (title, text) = knowledge::html_to_text(&html);
            (title, text, url)
        }
    };
    let (markdown, truncated) = knowledge::clip(&text, knowledge::MAX_PAGE_CHARS);
    Ok(DocPage {
        source,
        title: title.unwrap_or_else(|| canonical.clone()),
        url: canonical,
        markdown,
        truncated,
    })
}

async fn vanilla_example<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    identifier: &str,
    edition: MinecraftEdition,
) -> Result<KnowledgeResponse, HostError> {
    let branch = knowledge::vanilla::branch(edition);
    let version_url = knowledge::raw_url(knowledge::vanilla::REPO, branch, "version.json");
    let (tree, version) = join(
        fetcher.tree(knowledge::vanilla::REPO, branch),
        fetcher.text(&version_url, LISTING_TTL),
    )
    .await;
    let tree = tree?;
    let files = knowledge::vanilla::matches(&tree, identifier, edition, 25);
    let primary = match files.first() {
        Some(file) => Some(read_vanilla(fetcher, &file.path, edition).await?),
        None => None,
    };
    Ok(KnowledgeResponse::Vanilla {
        version: version
            .ok()
            .and_then(|json| knowledge::vanilla::parse_version(&json)),
        files,
        primary,
    })
}

/// Largest vanilla texture handed back; Bedrock textures are far smaller.
pub(crate) const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;

async fn vanilla_image<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    path: &str,
    edition: MinecraftEdition,
) -> Result<KnowledgeResponse, HostError> {
    let path = path.trim().trim_start_matches('/');
    let lower = path.to_ascii_lowercase();
    let image = lower
        .rsplit_once('.')
        .is_some_and(|(_, extension)| salp_protocol::is_image_extension(extension));
    if !knowledge::vanilla::readable(path) || !image {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "Only textures under resource_pack/ or behavior_pack/ can be read.",
        ));
    }
    let url = knowledge::raw_url(
        knowledge::vanilla::REPO,
        knowledge::vanilla::branch(edition),
        path,
    );
    // Images skip the text cache; they are small and fetched once per look.
    let bytes = fetcher
        .http
        .get_bytes(&url)
        .await
        .map_err(|error| missing_vanilla_file(error, "texture", path))?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            format!("{path} is too large to show."),
        ));
    }
    Ok(KnowledgeResponse::VanillaImage {
        path: path.to_owned(),
        url,
        bytes: bytes.into(),
    })
}

async fn read_vanilla<H: Host + ?Sized>(
    fetcher: &Fetcher<'_, H>,
    path: &str,
    edition: MinecraftEdition,
) -> Result<VanillaText, HostError> {
    let path = path.trim().trim_start_matches('/');
    if !knowledge::vanilla::readable(path) {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            "Only behavior_pack/ and resource_pack/ sample files can be read.",
        ));
    }
    let url = knowledge::raw_url(
        knowledge::vanilla::REPO,
        knowledge::vanilla::branch(edition),
        path,
    );
    let text = fetcher
        .text(&url, PAGE_TTL)
        .await
        .map_err(|error| missing_vanilla_file(error, "sample", path))?;
    let (text, truncated) = knowledge::clip(&text, MAX_VANILLA_CHARS);
    Ok(VanillaText {
        path: path.to_owned(),
        url,
        text,
        truncated,
    })
}

fn missing_vanilla_file(error: HostError, kind: &str, path: &str) -> HostError {
    if error.code == ErrorCode::NotFound {
        HostError::new(ErrorCode::NotFound, format!("No vanilla {kind} at {path}."))
    } else {
        error
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{BoxFuture, HostFs, ProjectAdmit};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Serves canned bodies by URL prefix and counts requests.
    struct Canned {
        routes: Vec<(&'static str, &'static str)>,
        calls: AtomicUsize,
        cors: bool,
        requested: Mutex<Vec<String>>,
    }

    impl HttpClient for Canned {
        fn requires_cors(&self) -> bool {
            self.cors
        }

        fn get_bytes(&self, url: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.requested.lock().unwrap().push(url.to_owned());
            let body = self
                .routes
                .iter()
                .find(|(prefix, _)| url.starts_with(prefix))
                .map(|(_, body)| body.as_bytes().to_vec());
            let url = url.to_owned();
            Box::pin(async move {
                body.ok_or_else(|| HostError::new(ErrorCode::NotFound, format!("404 {url}")))
            })
        }
    }

    struct NetHost {
        inner: crate::test_support::MemHost,
        http: Canned,
    }

    impl ProjectAdmit for NetHost {
        fn admit_project(&self, root: &str) -> Result<crate::host::AdmittedProject, HostError> {
            self.inner.admit_project(root)
        }
    }

    impl HostFs for NetHost {}

    impl Host for NetHost {
        fn now_millis(&self) -> u64 {
            1_000
        }

        fn http(&self) -> Option<&dyn HttpClient> {
            Some(&self.http)
        }

        fn config(&self) -> &crate::HostConfig {
            self.inner.config()
        }
        fn emit(&self, event: salp_protocol::Event) {
            self.inner.emit(event)
        }
    }

    fn host(routes: Vec<(&'static str, &'static str)>) -> NetHost {
        NetHost {
            inner: crate::test_support::MemHost::new(&[]),
            http: Canned {
                routes,
                calls: AtomicUsize::new(0),
                cors: false,
                requested: Mutex::default(),
            },
        }
    }

    fn run<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn blockbench_style_guide_is_read_as_cached_attributed_text_with_image_limits() {
        let host = host(vec![(
            knowledge::BLOCKBENCH_STYLE_GUIDE_URL,
            "<html><title>Minecraft Style Guide</title><main><h1>Modeling</h1><p>Fixture guide text.</p><img src='example.png'></main></html>",
        )]);
        let cache = KnowledgeCache::default();
        for _ in 0..2 {
            let KnowledgeResponse::Doc(page) = run(handle(
                &host,
                &cache,
                KnowledgeRequest::ReadDoc {
                    url: "https://blockbench.net/wiki/guides/minecraft-style-guide#modeling".into(),
                },
            ))
            .unwrap() else {
                panic!("expected document")
            };
            assert_eq!(page.source, DocSource::Blockbench);
            assert_eq!(page.url, knowledge::BLOCKBENCH_STYLE_GUIDE_URL);
            assert_eq!(page.title, "Minecraft Style Guide");
            assert!(page.markdown.contains("Fixture guide text."));
            assert!(page.markdown.contains("illustrations are not included"));
            assert!(!page.truncated);
        }
        assert_eq!(host.http.calls.load(Ordering::SeqCst), 1);
        let result = run(handle(
            &host,
            &cache,
            KnowledgeRequest::ReadDoc {
                url: "https://blockbench.net/wiki/guides/other".into(),
            },
        ));
        assert!(result.is_err());
        assert_eq!(host.http.calls.load(Ordering::SeqCst), 1);
    }

    const WIKI_TREE: &str = r#"{"tree":[{"path":"docs/entities/riding.md","type":"blob"},{"path":"docs/blocks/intro.md","type":"blob"}]}"#;
    const LEARN_SEARCH: &str = r#"{"results":[{"title":"minecraft:rideable","url":"https://learn.microsoft.com/en-us/minecraft/creator/reference/rideable","description":"Seats for riders."}]}"#;

    #[test]
    fn searches_both_sources_and_caches_listings() {
        let host = host(vec![
            ("https://learn.microsoft.com/api/search", LEARN_SEARCH),
            ("https://api.github.com/repos/Bedrock-OSS/bedrock-wiki", WIKI_TREE),
            ("https://raw.githubusercontent.com/Bedrock-OSS/bedrock-wiki/wiki/docs/entities/riding.md", "---\ntitle: Riding\n---\n\nMake entities rideable with seats."),
        ]);
        let cache = KnowledgeCache::default();
        let request = || KnowledgeRequest::SearchDocs {
            query: "rideable riding seats".into(),
            limit: None,
        };
        let KnowledgeResponse::Docs { results } = run(handle(&host, &cache, request())).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            results
                .iter()
                .map(|result| result.title.as_str())
                .collect::<Vec<_>>(),
            ["minecraft:rideable", "Riding"]
        );
        assert_eq!(results[1].url, "https://wiki.bedrock.dev/entities/riding");
        assert_eq!(results[1].snippet, "Make entities rideable with seats.");
        let first = host.http.calls.load(Ordering::SeqCst);
        run(handle(&host, &cache, request())).unwrap();
        assert_eq!(
            host.http.calls.load(Ordering::SeqCst),
            first,
            "second search is served from the cache"
        );
    }

    const LEARN_TREE: &str = r#"{"tree":[{"path":"creator/Documents/Riding.md","type":"blob"}]}"#;
    const LEARN_PAGE: &str =
        "---\ntitle: Rideable entities\n---\n\nAdd riding seats with minecraft:rideable.";

    #[test]
    fn browser_searches_learn_without_calling_the_cross_origin_api() {
        let mut host = host(vec![
            ("https://learn.microsoft.com/api/search", LEARN_SEARCH),
            ("https://api.github.com/repos/MicrosoftDocs/minecraft-creator", LEARN_TREE),
            ("https://raw.githubusercontent.com/MicrosoftDocs/minecraft-creator/main/creator/Documents/Riding.md", LEARN_PAGE),
            ("https://api.github.com/repos/Bedrock-OSS/bedrock-wiki", WIKI_TREE),
            ("https://raw.githubusercontent.com/Bedrock-OSS/bedrock-wiki/wiki/docs/entities/riding.md", "# Riding\n\nAdd seats for riders."),
        ]);
        host.http.cors = true;
        let cache = KnowledgeCache::default();
        let request = || KnowledgeRequest::SearchDocs {
            query: "riding seats".into(),
            limit: None,
        };
        let KnowledgeResponse::Docs { results } = run(handle(&host, &cache, request())).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            results
                .iter()
                .map(|result| result.source)
                .collect::<Vec<_>>(),
            [DocSource::Learn, DocSource::Wiki]
        );
        assert_eq!(results[0].title, "Rideable entities");
        assert_eq!(
            results[0].url,
            "https://learn.microsoft.com/en-us/minecraft/creator/documents/riding"
        );
        assert!(results[0].snippet.contains("minecraft:rideable"));
        let calls = host.http.calls.load(Ordering::SeqCst);
        run(handle(&host, &cache, request())).unwrap();
        assert_eq!(host.http.calls.load(Ordering::SeqCst), calls);
        assert!(host
            .http
            .requested
            .lock()
            .unwrap()
            .iter()
            .all(|url| !url.starts_with("https://learn.microsoft.com/")));
        let KnowledgeResponse::Doc(page) = run(handle(
            &host,
            &cache,
            KnowledgeRequest::ReadDoc {
                url: results[0].url.clone(),
            },
        ))
        .unwrap() else {
            panic!()
        };
        assert!(page.markdown.contains("minecraft:rideable"));
    }

    #[test]
    fn native_search_falls_back_when_learn_api_fails() {
        let host = host(vec![
            ("https://api.github.com/repos/MicrosoftDocs/minecraft-creator", LEARN_TREE),
            ("https://raw.githubusercontent.com/MicrosoftDocs/minecraft-creator/main/creator/Documents/Riding.md", LEARN_PAGE),
        ]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        let results = run(search_learn(&fetcher, "riding", 6)).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].source, DocSource::Learn);
        assert!(host.http.requested.lock().unwrap()[0]
            .starts_with("https://learn.microsoft.com/api/search"));
    }

    #[test]
    fn a_failed_learn_search_is_not_reported_as_no_matches() {
        let host = host(vec![(
            "https://api.github.com/repos/MicrosoftDocs/minecraft-creator",
            LEARN_TREE,
        )]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        let error = run(search_learn(&fetcher, "unmatched", 6)).unwrap_err();
        assert!(
            error.message.contains("learn.microsoft.com"),
            "{}",
            error.message
        );
    }

    #[test]
    fn failed_repository_pages_are_not_reported_as_no_matches() {
        let host = host(vec![(
            "https://api.github.com/repos/MicrosoftDocs/minecraft-creator",
            LEARN_TREE,
        )]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        assert!(run(search_learn_repository(&fetcher, "riding", 6)).is_err());
    }

    #[test]
    fn wiki_search_results_read_directory_landing_pages_and_index_named_pages() {
        let host = host(vec![
            ("https://api.github.com/repos/Bedrock-OSS/bedrock-wiki", r#"{"tree":[{"path":"docs/blocks/index.md","type":"blob"},{"path":"docs/blocks/block-index.md","type":"blob"}]}"#),
            ("https://raw.githubusercontent.com/Bedrock-OSS/bedrock-wiki/wiki/docs/blocks/index.md", "---\ntitle: Blocks\n---\nBlock documentation."),
            ("https://raw.githubusercontent.com/Bedrock-OSS/bedrock-wiki/wiki/docs/blocks/block-index.md", "---\ntitle: Block index\n---\nA named block page."),
        ]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        let results = run(search_wiki(&fetcher, "blocks", 6)).unwrap();
        assert_eq!(results.len(), 2);
        for result in results {
            let page = run(read_doc(&fetcher, &result.url)).unwrap();
            assert_eq!(page.url, result.url);
            assert_eq!(page.title, result.title);
            assert!(!page.markdown.is_empty());
        }
        let page = run(read_doc(&fetcher, "https://wiki.bedrock.dev/blocks/")).unwrap();
        assert_eq!(page.title, "Blocks");
        assert_eq!(page.url, "https://wiki.bedrock.dev/blocks");
    }

    #[test]
    fn an_empty_search_from_one_source_does_not_hide_an_outage() {
        let host = host(vec![
            (
                "https://learn.microsoft.com/api/search",
                r#"{"results":[]}"#,
            ),
            (
                "https://api.github.com/repos/Bedrock-OSS/bedrock-wiki",
                WIKI_TREE,
            ),
        ]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        assert!(run(search_learn(&fetcher, "riding", 6)).unwrap().is_empty());
        assert!(run(search_docs(&fetcher, "riding", 6)).is_err());
        assert!(run(search_docs(&fetcher, "unmatched", 6))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn network_failures_remain_distinct_from_missing_pages_and_files() {
        struct Offline;
        impl HttpClient for Offline {
            fn get_bytes(&self, _: &str) -> BoxFuture<'static, Result<Vec<u8>, HostError>> {
                Box::pin(async { Err(HostError::new(ErrorCode::Internal, "timed out")) })
            }
        }
        let host = host(Vec::new());
        let cache = KnowledgeCache::default();
        for (http, expected) in [
            (&Offline as &dyn HttpClient, ErrorCode::Internal),
            (&host.http, ErrorCode::NotFound),
        ] {
            let fetcher = Fetcher {
                host: &host,
                http,
                cache: &cache,
            };
            let edition = MinecraftEdition::Stable;
            for error in [
                run(read_vanilla(
                    &fetcher,
                    "behavior_pack/entities/bee.json",
                    edition,
                ))
                .unwrap_err(),
                run(vanilla_image(
                    &fetcher,
                    "resource_pack/textures/entity/bee.png",
                    edition,
                ))
                .unwrap_err(),
                run(read_doc(
                    &fetcher,
                    "https://wiki.bedrock.dev/entities/riding",
                ))
                .unwrap_err(),
            ] {
                assert_eq!(error.code, expected);
                if expected == ErrorCode::Internal {
                    assert!(error.message.contains("timed out"));
                }
            }
        }
    }

    #[test]
    fn failed_wiki_pages_do_not_hide_an_outage_as_no_matches() {
        let host = host(vec![(
            "https://api.github.com/repos/Bedrock-OSS/bedrock-wiki",
            WIKI_TREE,
        )]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        assert!(run(search_wiki(&fetcher, "riding", 6)).is_err());
        assert!(run(search_docs(&fetcher, "riding", 6)).is_err());
        assert!(run(search_wiki(&fetcher, "unmatched", 6))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn wiki_search_retains_successful_pages_when_other_candidates_fail() {
        let host = host(vec![
            ("https://api.github.com/repos/Bedrock-OSS/bedrock-wiki", WIKI_TREE),
            ("https://raw.githubusercontent.com/Bedrock-OSS/bedrock-wiki/wiki/docs/entities/riding.md", "# Riding\nA working page."),
        ]);
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        let results = run(search_wiki(&fetcher, "riding blocks", 6)).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].url, "https://wiki.bedrock.dev/entities/riding");
    }

    #[test]
    fn reads_allowed_pages_only() {
        let host = host(vec![
            ("https://api.github.com/repos/MicrosoftDocs/minecraft-creator", r#"{"tree":[{"path":"creator/Reference/Rideable.md","type":"blob"}]}"#),
            ("https://raw.githubusercontent.com/MicrosoftDocs/minecraft-creator/main/creator/Reference/Rideable.md", "---\ntitle: Rideable\n---\n# Rideable\n\nSeats."),
        ]);
        let cache = KnowledgeCache::default();
        let KnowledgeResponse::Doc(page) = run(handle(
            &host,
            &cache,
            KnowledgeRequest::ReadDoc {
                url: "https://learn.microsoft.com/en-us/minecraft/creator/reference/rideable"
                    .into(),
            },
        ))
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            (page.title.as_str(), page.source),
            ("Rideable", DocSource::Learn)
        );
        assert!(page.markdown.contains("Seats."));
        let refused = run(handle(
            &host,
            &cache,
            KnowledgeRequest::ReadDoc {
                url: "https://example.com/".into(),
            },
        ))
        .unwrap_err();
        assert!(refused.message.contains("wiki.bedrock.dev"));
    }

    #[test]
    fn finds_vanilla_examples_with_their_version() {
        let host = host(vec![
            ("https://api.github.com/repos/Mojang/bedrock-samples/git/trees/main", r#"{"tree":[{"path":"resource_pack/entity/bee.entity.json","type":"blob"},{"path":"behavior_pack/entities/bee.json","type":"blob"}]}"#),
            ("https://raw.githubusercontent.com/Mojang/bedrock-samples/main/version.json", r#"{"latest":{"version":"1.26.50.4"}}"#),
            ("https://raw.githubusercontent.com/Mojang/bedrock-samples/main/behavior_pack/entities/bee.json", r#"{"minecraft:entity":{}}"#),
        ]);
        let cache = KnowledgeCache::default();
        let KnowledgeResponse::Vanilla {
            version,
            files,
            primary,
        } = run(handle(
            &host,
            &cache,
            KnowledgeRequest::VanillaExample {
                identifier: "minecraft:bee".into(),
                edition: None,
            },
        ))
        .unwrap()
        else {
            panic!()
        };
        assert_eq!(version.as_deref(), Some("1.26.50.4"));
        assert_eq!(files.len(), 2);
        assert_eq!(primary.unwrap().text, r#"{"minecraft:entity":{}}"#);
        let refused = run(handle(
            &host,
            &cache,
            KnowledgeRequest::ReadVanilla {
                path: ".github/x".into(),
                edition: None,
            },
        ))
        .unwrap_err();
        assert_eq!(refused.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn returns_vanilla_textures_as_base64_and_guards_paths() {
        let host = host(vec![(
            "https://raw.githubusercontent.com/Mojang/bedrock-samples/main/resource_pack/textures/entity/bee/bee.png",
            "PNG",
        )]);
        let cache = KnowledgeCache::default();
        let KnowledgeResponse::VanillaImage { path, bytes, .. } = run(handle(
            &host,
            &cache,
            KnowledgeRequest::VanillaImage {
                path: "resource_pack/textures/entity/bee/bee.png".into(),
                edition: None,
            },
        ))
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            (path.as_str(), &bytes[..]),
            ("resource_pack/textures/entity/bee/bee.png", &b"PNG"[..])
        );
        let refused = run(handle(
            &host,
            &cache,
            KnowledgeRequest::VanillaImage {
                path: "resource_pack/entity/bee.entity.json".into(),
                edition: None,
            },
        ))
        .unwrap_err();
        assert_eq!(refused.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn hosts_without_network_say_so() {
        let host = crate::test_support::MemHost::new(&[]);
        let error = run(handle(
            &host,
            &KnowledgeCache::default(),
            KnowledgeRequest::SearchDocs {
                query: "x y".into(),
                limit: None,
            },
        ))
        .unwrap_err();
        assert!(error.message.contains("network access"));
    }
}

/// Real network round trips through [`crate::NativeHttp`]. Run with
/// `cargo test -p salp_service --lib knowledge::live -- --ignored`.
#[cfg(all(test, not(target_arch = "wasm32")))]
mod live {
    use super::*;
    use crate::host::{HostFs, ProjectAdmit};

    struct Online {
        inner: crate::test_support::MemHost,
        http: crate::NativeHttp,
    }

    impl ProjectAdmit for Online {
        fn admit_project(&self, root: &str) -> Result<crate::host::AdmittedProject, HostError> {
            self.inner.admit_project(root)
        }
    }

    impl HostFs for Online {}

    impl Host for Online {
        fn now_millis(&self) -> u64 {
            self.inner.now_millis()
        }

        fn http(&self) -> Option<&dyn HttpClient> {
            Some(&self.http)
        }

        fn config(&self) -> &crate::HostConfig {
            self.inner.config()
        }
        fn emit(&self, event: salp_protocol::Event) {
            self.inner.emit(event)
        }
    }

    #[test]
    #[ignore = "needs the network"]
    fn repository_search_reads_learn_pages() {
        let host = Online {
            inner: crate::test_support::MemHost::new(&[]),
            http: crate::NativeHttp::default(),
        };
        let cache = KnowledgeCache::default();
        let fetcher = Fetcher {
            host: &host,
            http: &host.http,
            cache: &cache,
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let results = runtime
            .block_on(search_learn_repository(&fetcher, "minecraft:rideable", 6))
            .unwrap();
        assert!(!results.is_empty());
        assert!(results
            .iter()
            .all(|result| result.source == DocSource::Learn));
        let page = runtime
            .block_on(read_doc(&fetcher, &results[0].url))
            .unwrap();
        assert!(page.markdown.to_lowercase().contains("rideable"));
    }

    #[test]
    #[ignore = "needs the network"]
    fn round_trips_every_source() {
        let host = Online {
            inner: crate::test_support::MemHost::new(&[]),
            http: crate::NativeHttp::default(),
        };
        let cache = KnowledgeCache::default();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let ask = |request| runtime.block_on(handle(&host, &cache, request)).unwrap();

        let KnowledgeResponse::Docs { results } = ask(KnowledgeRequest::SearchDocs {
            query: "rideable entity seats".into(),
            limit: Some(8),
        }) else {
            panic!()
        };
        eprintln!(
            "search: {:#?}",
            results
                .iter()
                .map(|result| (&result.source, &result.title, &result.url))
                .collect::<Vec<_>>()
        );
        assert!(results
            .iter()
            .any(|result| result.source == DocSource::Learn));
        assert!(results
            .iter()
            .any(|result| result.source == DocSource::Wiki));

        for result in results.iter().take(3) {
            let KnowledgeResponse::Doc(page) = ask(KnowledgeRequest::ReadDoc {
                url: result.url.clone(),
            }) else {
                panic!()
            };
            eprintln!(
                "read {} → {} ({} chars)",
                result.url,
                page.title,
                page.markdown.len()
            );
            assert!(page.markdown.len() > 200, "{} read too little", result.url);
        }

        let KnowledgeResponse::Vanilla {
            version,
            files,
            primary,
        } = ask(KnowledgeRequest::VanillaExample {
            identifier: "minecraft:bee".into(),
            edition: None,
        })
        else {
            panic!()
        };
        eprintln!(
            "vanilla {version:?}: {:?}",
            files.iter().map(|file| &file.path).collect::<Vec<_>>()
        );
        assert_eq!(files[0].path, "behavior_pack/entities/bee.json");
        assert!(primary.unwrap().text.contains("minecraft:bee"));

        let KnowledgeResponse::VanillaImage { bytes, .. } = ask(KnowledgeRequest::VanillaImage {
            path: "resource_pack/textures/entity/bee/bee.png".into(),
            edition: None,
        }) else {
            panic!()
        };
        assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "a PNG signature");
    }
}
