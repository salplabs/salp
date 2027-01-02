//! Asynchronous, host-owned npm declaration acquisition. The checker stays pure.
//!
//! Only imported packages and their declaration imports are acquired. Archives
//! are verified and inspected in memory; no npm process or package scripts run.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use salp_json::{JsonDocument, JsonNode};
use salp_revision::Revision;
use semver::Version;
use serde::{Deserialize, Serialize};

use crate::Sources;
use archive::{Declarations, PackageVersion};
pub(crate) use plan::{
    config_value, configs, local_config_path, manifest_modules, normalized, package_name,
};
use plan::{Planner, Request};
pub(crate) use program::Compiler;
use range::Range;

mod archive;
mod game;
mod host;
mod plan;
mod program;
mod range;
pub use game::GameBuild;
pub(crate) use game::NPM_PARTITION;
pub use plan::{acquisition_configuration_paths, acquisition_input, configuration_paths};

/// Device cache namespace holding Script API and npm declarations, one
/// partition per game build plus [`NPM_PARTITION`].
pub const SCRIPT_TYPES_CACHE: &str = salp_protocol::StorageArea::ScriptTypes.path();
#[cfg(test)]
mod tests;

const CACHE_SCHEMA: &str = "npm-declarations-v1";
// Common packages already exceed 8 MiB of abbreviated version history.
// Keep the response/cache bounded while accommodating ordinary registry growth.
const MAX_METADATA: usize = 32 * 1024 * 1024;
const MAX_PACKAGES: usize = 128;
const MAX_CAPTURE_BYTES: usize = 128 * 1024 * 1024;
const METADATA_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// npm rarely gains a missing package; recheck after this long.
const MISSING_TTL_MS: u64 = 6 * 60 * 60 * 1000;
/// Recheck npm this often while it has no build for the project's game version.
const INEXACT_TTL_MS: u64 = 60 * 60 * 1000;
const MAX_MEMO_ARCHIVES: usize = 256;

pub type AcquisitionFuture<'a, T> = salp_host::HostFuture<'a, T>;

/// Network and persistent-cache effects supplied by the application host.
pub trait TypeAcquisitionHost {
    fn fetch_bytes<'a>(
        &'a self,
        url: &'a str,
        accept: &'a str,
        max_bytes: usize,
    ) -> AcquisitionFuture<'a, Vec<u8>>;
    /// `partition` is a game build (`stable_1.21.90`) or [`NPM_PARTITION`].
    fn read_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
    ) -> AcquisitionFuture<'a, Option<Vec<u8>>>;
    fn write_cache<'a>(
        &'a self,
        partition: &'a str,
        key: &'a str,
        bytes: &'a [u8],
    ) -> AcquisitionFuture<'a, ()>;
}

#[derive(Debug, Clone, Serialize)]
pub struct AcquisitionDiagnostic {
    pub path: Option<String>,
    pub message: String,
    /// Cache failures are warnings; declarations acquired successfully still work.
    pub warning: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AcquisitionReport {
    pub packages: usize,
    pub diagnostics: Vec<AcquisitionDiagnostic>,
    /// Packages are missing because the registry could not be reached.
    pub offline: bool,
    /// Previously acquired virtual paths removed before re-planning this capture.
    pub removed_paths: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct CachedMissing {
    fetched_ms: u64,
}

/// The version that was picked for a selector that fits several ones. It stays
/// until the user updates, so that types don't change on their own.
#[derive(Serialize, Deserialize)]
struct Choice {
    version: String,
}

/// Registry knowledge reused across acquisition runs: npm metadata until it
/// expires, decoded archives, and packages npm reported as missing. Expiry is
/// the periodic refresh; a version range the memo cannot satisfy refetches.
#[derive(Default)]
pub struct AcquisitionMemo(Mutex<MemoState>);

#[derive(Default)]
struct MemoState {
    metadata: BTreeMap<String, (u64, Arc<JsonDocument>)>,
    missing: BTreeMap<String, u64>,
    archives: BTreeMap<(String, String), Arc<ResolvedPackage>>,
    /// Versions by the cache key of their [`Choice`].
    choices: BTreeMap<String, String>,
}

impl AcquisitionMemo {
    fn state(&self) -> std::sync::MutexGuard<'_, MemoState> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn fresh(fetched_ms: u64, ttl: u64) -> bool {
    now_ms()
        .checked_sub(fetched_ms)
        .is_some_and(|age| age < ttl)
}

/// Cached registry metadata: a magic tag, the fetch time, then the registry's
/// own response bytes, so caching never re-encodes a multi-megabyte document.
const METADATA_CACHE_MAGIC: &[u8; 4] = b"SNM1";
const METADATA_HEADER_LEN: usize = METADATA_CACHE_MAGIC.len() + size_of::<u64>();

struct CachedMetadata {
    fetched_ms: u64,
    document: JsonDocument,
}

impl CachedMetadata {
    fn encode(fetched_ms: u64, source: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(METADATA_HEADER_LEN + source.len());
        out.extend_from_slice(METADATA_CACHE_MAGIC);
        out.extend_from_slice(&fetched_ms.to_le_bytes());
        out.extend_from_slice(source);
        out
    }

    fn decode(bytes: &[u8]) -> Option<Self> {
        let rest = bytes.strip_prefix(METADATA_CACHE_MAGIC.as_slice())?;
        let (time, source) = rest.split_at_checked(8)?;
        let document = metadata_document(source).ok()?;
        Some(Self {
            fetched_ms: u64::from_le_bytes(time.try_into().ok()?),
            document,
        })
    }
}

/// Registry metadata that lists versions.
fn metadata_document(bytes: &[u8]) -> Result<JsonDocument, String> {
    let text =
        std::str::from_utf8(bytes).map_err(|error| format!("Invalid npm metadata: {error}"))?;
    let document = JsonDocument::parse_strict(text, None)
        .map_err(|error| format!("Invalid npm metadata: {error}"))?;
    if !document
        .root()
        .and_then(|root| root.get("versions"))
        .is_some_and(JsonNode::is_object)
    {
        return Err("npm metadata has no versions".into());
    }
    Ok(document)
}

fn now_ms() -> u64 {
    salp_host::now_millis()
}

/// Type files are not inputs: every run acquires what the capture needs.
fn remove_previous(sources: &mut Sources) -> Vec<String> {
    let removed: Vec<String> = crate::projects::under(sources, salp_fs::layout::TYPES_DIR)
        .map(|(path, _)| path.to_owned())
        .collect();
    for path in &removed {
        sources.files.remove(path);
    }
    removed
}

struct ResolvedPackage {
    package: PackageVersion,
    declarations: Declarations,
}

struct Acquirer<'a, H: ?Sized> {
    host: &'a H,
    memo: &'a AcquisitionMemo,
    /// Only this run may reuse its expired offline results.
    offline: BTreeMap<String, Arc<JsonDocument>>,
    /// The game build the project targets, which picks Script API builds.
    /// Without one, the [latest stable](game::latest_stable) picks them.
    target: Option<GameBuild>,
    /// Ignore earlier [`Choice`]s and cached metadata.
    update: bool,
    /// Packages whose metadata this run fetched again for an update.
    updated: BTreeSet<String>,
    /// Why the registry could not be reached. One run asks it only once.
    unreachable: Option<String>,
    report: AcquisitionReport,
}

impl<H: TypeAcquisitionHost + ?Sized> Acquirer<'_, H> {
    fn diagnostic(&mut self, path: &str, message: String, warning: bool) {
        self.report.diagnostics.push(AcquisitionDiagnostic {
            path: Some(path.to_owned()),
            message,
            warning,
        });
    }

    async fn read_cache(&mut self, partition: &str, key: &str, from: &str) -> Option<Vec<u8>> {
        match self.host.read_cache(partition, key).await {
            Ok(value) => value,
            Err(error) => {
                self.diagnostic(
                    from,
                    format!("Cannot read declaration cache: {error}"),
                    true,
                );
                None
            }
        }
    }

    async fn write_cache(&mut self, partition: &str, key: &str, bytes: &[u8], from: &str) {
        if let Err(error) = self.host.write_cache(partition, key, bytes).await {
            self.diagnostic(
                from,
                format!("Cannot persist declaration cache: {error}"),
                true,
            );
        }
    }

    /// Download `url`. Once the registry is unreachable, later downloads fail
    /// without another attempt.
    async fn fetch(&mut self, url: &str, accept: &str, limit: usize) -> Result<Vec<u8>, String> {
        if let Some(error) = &self.unreachable {
            return Err(error.clone());
        }
        let result = self.host.fetch_bytes(url, accept, limit).await;
        if let Err(error) = &result {
            if salp_host::http_error_status(error).is_none() && !error.contains("byte limit") {
                self.unreachable = Some(error.clone());
            }
        }
        result
    }

    async fn choice(&mut self, key: &str, from: &str) -> Option<String> {
        if self.update {
            return None;
        }
        if let Some(version) = self.memo.state().choices.get(key) {
            return Some(version.clone());
        }
        let bytes = self.read_cache(NPM_PARTITION, key, from).await?;
        let choice = serde_json::from_slice::<Choice>(&bytes).ok()?;
        let mut state = self.memo.state();
        state.choices.insert(key.to_owned(), choice.version.clone());
        Some(choice.version)
    }

    async fn choose(&mut self, key: &str, version: &str, from: &str) {
        let previous = self
            .memo
            .state()
            .choices
            .insert(key.to_owned(), version.to_owned());
        if previous.as_deref() == Some(version) {
            return;
        }
        let choice = Choice {
            version: version.to_owned(),
        };
        if let Ok(bytes) = serde_json::to_vec(&choice) {
            self.write_cache(NPM_PARTITION, key, &bytes, from).await;
        }
    }

    async fn metadata(
        &mut self,
        name: &str,
        from: &str,
        refresh: bool,
    ) -> Result<Arc<JsonDocument>, String> {
        let missing = |fetched_ms| {
            fresh(fetched_ms, MISSING_TTL_MS).then(|| format!("npm has no package {name}"))
        };
        if !refresh {
            let state = self.memo.state();
            if let Some(error) = state.missing.get(name).copied().and_then(missing) {
                return Err(error);
            }
            if let Some((time, value)) = state.metadata.get(name) {
                if fresh(*time, METADATA_TTL_MS) {
                    return Ok(value.clone());
                }
            }
            if let Some(value) = self.offline.get(name) {
                return Ok(value.clone());
            }
        }
        let missing_key = format!("{CACHE_SCHEMA}/missing/{name}");
        if !refresh {
            if let Some(fetched_ms) = self
                .read_cache(NPM_PARTITION, &missing_key, from)
                .await
                .and_then(|bytes| serde_json::from_slice::<CachedMissing>(&bytes).ok())
                .map(|cached| cached.fetched_ms)
            {
                if let Some(error) = missing(fetched_ms) {
                    self.memo
                        .state()
                        .missing
                        .insert(name.to_owned(), fetched_ms);
                    return Err(error);
                }
            }
        }
        let key = format!("{CACHE_SCHEMA}/metadata/{name}");
        let cached = self
            .read_cache(NPM_PARTITION, &key, from)
            .await
            .filter(|bytes| bytes.len() <= MAX_METADATA + METADATA_HEADER_LEN)
            .and_then(|bytes| CachedMetadata::decode(&bytes));
        if !refresh {
            if let Some(cached) = cached
                .as_ref()
                .filter(|cached| fresh(cached.fetched_ms, METADATA_TTL_MS))
            {
                return Ok(self.remember(name, cached.fetched_ms, cached.document.clone()));
            }
        }
        let url = format!("https://registry.npmjs.org/{}", name.replace('/', "%2f"));
        let accept = "application/vnd.npm.install-v1+json";
        let bytes = match self.fetch(&url, accept, MAX_METADATA).await {
            Ok(bytes) => bytes,
            Err(error) if salp_host::http_error_status(&error) == Some(404) => {
                let fetched_ms = now_ms();
                self.memo
                    .state()
                    .missing
                    .insert(name.to_owned(), fetched_ms);
                if let Ok(cache) = serde_json::to_vec(&CachedMissing { fetched_ms }) {
                    self.write_cache(NPM_PARTITION, &missing_key, &cache, from)
                        .await;
                }
                return Err(error);
            }
            Err(error) if (!refresh || self.update) && cached.is_some() => {
                let cached = cached.expect("checked cached metadata");
                self.diagnostic(
                    from,
                    format!("Using cached npm metadata for {name}: {error}"),
                    true,
                );
                // Another acquisition must neither reuse nor evict this fallback.
                let value = Arc::new(cached.document);
                self.offline.insert(name.to_owned(), value.clone());
                return Ok(value);
            }
            Err(error) => return Err(error),
        };
        if bytes.len() > MAX_METADATA {
            return Err("npm metadata exceeds byte limit".into());
        }
        let value = metadata_document(&bytes).map_err(|error| format!("{error} ({name})"))?;
        let fetched_ms = now_ms();
        let cache = CachedMetadata::encode(fetched_ms, &bytes);
        self.write_cache(NPM_PARTITION, &key, &cache, from).await;
        Ok(self.remember(name, fetched_ms, value))
    }

    /// Only refresh a memoized hit. An offline fallback already tried npm.
    fn metadata_due_for_refresh(&self, name: &str, ttl: u64) -> bool {
        self.memo
            .state()
            .metadata
            .get(name)
            .is_some_and(|(fetched_ms, _)| {
                fresh(*fetched_ms, METADATA_TTL_MS) && !fresh(*fetched_ms, ttl)
            })
    }

    fn remember(&self, name: &str, fetched_ms: u64, value: JsonDocument) -> Arc<JsonDocument> {
        let value = Arc::new(value);
        let mut state = self.memo.state();
        state.missing.remove(name);
        state
            .metadata
            .insert(name.to_owned(), (fetched_ms, value.clone()));
        value
    }

    fn remember_package(&self, resolved: ResolvedPackage) -> Arc<ResolvedPackage> {
        let resolved = Arc::new(resolved);
        let mut state = self.memo.state();
        if state.archives.len() >= MAX_MEMO_ARCHIVES {
            state.archives.clear();
        }
        state.archives.insert(
            (
                resolved.package.name.clone(),
                resolved.package.version.clone(),
            ),
            Arc::clone(&resolved),
        );
        resolved
    }

    async fn package(&mut self, request: &Request) -> Result<Arc<ResolvedPackage>, String> {
        let (name, selector) = alias(&request.name, &request.selector)?;
        let exact = Version::parse(&selector)
            .ok()
            .map(|version| version.to_string());
        if let Some(version) = &exact {
            if let Some(value) = self.cached_package(&name, version, &request.from).await {
                return Ok(value);
            }
        }
        let chosen_target = self.target.clone();
        let fallback = game::latest_stable();
        let target = chosen_target.as_ref().or(fallback.as_ref());
        let by_game = game::game_selected(&name, &selector, request.manifest);
        let choice = format!(
            "{CACHE_SCHEMA}/choice/{name}/{}",
            match target.filter(|_| by_game) {
                Some(target) => format!("{selector} {}", target.label()),
                None => selector.clone(),
            }
        );
        if let Some(version) = self.choice(&choice, &request.from).await {
            if let Some(value) = self.cached_package(&name, &version, &request.from).await {
                return Ok(value);
            }
        }
        let refresh = self.update && self.updated.insert(name.clone());
        let metadata = self.metadata(&name, &request.from, refresh).await?;
        let mut chosen = match select(&metadata, &name, &selector, request.manifest, target) {
            Ok(chosen) => chosen,
            Err(_) => {
                let metadata = self.metadata(&name, &request.from, true).await?;
                select(&metadata, &name, &selector, request.manifest, target)?
            }
        };
        // A game release published since the metadata was cached may have the
        // target's build. Offline, the closest cached build still works.
        // Nobody asked for the fallback's own build, so any close one will do.
        let inexact = chosen.inexact && chosen_target.is_some();
        if inexact && self.metadata_due_for_refresh(&name, INEXACT_TTL_MS) {
            if let Ok(metadata) = self.metadata(&name, &request.from, true).await {
                if let Ok(latest) = select(&metadata, &name, &selector, request.manifest, target) {
                    chosen = latest;
                }
            }
        }
        let selected = chosen.package;
        if let (true, Some(target)) = (chosen.inexact, &chosen_target) {
            // Without any build for the game, npm may only lack it so far.
            let available = metadata
                .root()
                .and_then(|root| root.get("versions")?.as_object())
                .filter(|_| request.manifest)
                .and_then(|versions| game::beta_for(versions, &name, target));
            let game = target.label();
            self.diagnostic(
                &request.from,
                match &available {
                    Some(beta) => {
                        format!("Minecraft {game} has no {name} {selector}. Its version is {beta}")
                    }
                    None => format!(
                        "{name} has no {selector} build for Minecraft {game}; using {}",
                        selected.version
                    ),
                },
                available.is_none(),
            );
        }
        // Remember the choice only once its archive is there, so a failed
        // update keeps the previous one.
        let choose = !(chosen.inexact && chosen_target.is_some())
            && exact.as_ref() != Some(&selected.version);
        if selected.name != name {
            return Err("npm registry returned a different package name".into());
        }
        if let Some(value) = self
            .cached_package(&name, &selected.version, &request.from)
            .await
        {
            if choose {
                self.choose(&choice, &selected.version, &request.from).await;
            }
            return Ok(value);
        }
        if !archive::registry_url(&selected.dist.tarball) {
            return Err("npm archive URL must use HTTPS registry.npmjs.org".into());
        }
        let bytes = self
            .fetch(
                &selected.dist.tarball,
                "application/octet-stream",
                archive::MAX_ARCHIVE,
            )
            .await?;
        let declarations = archive::decode(&selected, &bytes)?;
        let cache = archive::cache_encode(&selected, &bytes)?;
        let key = format!("{CACHE_SCHEMA}/archive/{name}/{}", selected.version);
        let partition = game::archive_partition(&name, &selected.version);
        self.write_cache(&partition, &key, &cache, &request.from)
            .await;
        if choose {
            self.choose(&choice, &selected.version, &request.from).await;
        }
        Ok(self.remember_package(ResolvedPackage {
            package: selected,
            declarations,
        }))
    }

    async fn cached_package(
        &mut self,
        name: &str,
        version: &str,
        from: &str,
    ) -> Option<Arc<ResolvedPackage>> {
        let memoized = self
            .memo
            .state()
            .archives
            .get(&(name.to_owned(), version.to_owned()))
            .cloned();
        if let Some(resolved) = memoized {
            return Some(resolved);
        }
        let key = format!("{CACHE_SCHEMA}/archive/{name}/{version}");
        let partition = game::archive_partition(name, version);
        let bytes = self.read_cache(&partition, &key, from).await?;
        match archive::cache_decode(&bytes, name, version) {
            Ok((package, declarations)) => Some(self.remember_package(ResolvedPackage {
                package,
                declarations,
            })),
            Err(error) => {
                self.diagnostic(
                    from,
                    format!("Ignoring invalid declaration cache for {name}@{version}: {error}"),
                    true,
                );
                None
            }
        }
    }
}

/// Whether the package version `actual` is the manifest version `selected`.
pub(crate) fn manifest_version_matches(actual: &str, selected: &str) -> bool {
    if selected == "beta" {
        return actual.contains("-beta.");
    }
    actual == selected || (selected.contains('-') && actual.starts_with(&format!("{selected}.")))
}

fn alias(name: &str, selector: &str) -> Result<(String, String), String> {
    if let Some(alias) = selector.strip_prefix("npm:") {
        let (name, selector) = alias
            .rsplit_once('@')
            .filter(|(name, _)| !name.is_empty())
            .unwrap_or((alias, "latest"));
        if plan::valid_name(name) {
            return Ok((name.to_owned(), selector.to_owned()));
        }
        return Err("Invalid npm package alias".into());
    }
    if !plan::valid_name(name) || selector.contains(['/', '\\', ':']) {
        return Err(format!("Unsupported npm dependency selector {selector}; install local or Git declarations in the project"));
    }
    Ok((name.to_owned(), selector.to_owned()))
}

/// The package version a selector resolves to. For per-game families
/// ([`game::game_selected`]) `target` picks the build; `inexact` reports that
/// the target's own build is missing and an older one was chosen.
struct Selected {
    package: PackageVersion,
    inexact: bool,
}

fn select(
    metadata: &JsonDocument,
    name: &str,
    selector: &str,
    manifest: bool,
    target: Option<&GameBuild>,
) -> Result<Selected, String> {
    let metadata = metadata.root().ok_or("Invalid npm metadata")?;
    let versions = metadata
        .get("versions")
        .and_then(JsonNode::as_object)
        .ok_or("Invalid npm versions metadata")?;
    let exact = versions.get(selector).map(|value| (selector, value));
    let mut inexact = false;
    let for_game = target
        .filter(|_| exact.is_none() && game::game_selected(name, selector, manifest))
        .and_then(|target| game::choose(game::builds(versions, name, selector, manifest), target));
    if let Some((_, _, exact_build)) = for_game {
        inexact = !exact_build;
    }
    let exact = exact.or(for_game.map(|(version, value, _)| (version, value)));
    let tagged = metadata
        .get("dist-tags")
        .and_then(|tags| tags.get(selector))
        .and_then(JsonNode::as_str)
        .and_then(|version| versions.get(version).map(|value| (version, value)));
    let (version_key, value) = if let Some(value) = exact.or(tagged) {
        value
    } else {
        let range = Range::parse(selector);
        versions
            .iter()
            .filter_map(|(version, value)| {
                let parsed = Version::parse(version).ok()?;
                let matches = if manifest {
                    manifest_version_matches(version, selector)
                } else {
                    range.as_ref().is_some_and(|range| range.matches(&parsed))
                };
                matches.then_some((parsed, version, value))
            })
            .max_by(|(left, _, _), (right, _, _)| left.cmp(right))
            .map(|(_, version, value)| (version, value))
            .ok_or_else(|| format!("No npm version matches {selector}"))?
    };
    let selected: PackageVersion = salp_json::from_node(value)
        .map_err(|error| format!("Invalid npm package metadata: {error}"))?;
    if !plan::valid_name(&selected.name)
        || selected.version != version_key
        || Version::parse(&selected.version).is_err()
    {
        return Err("Invalid npm package identity".into());
    }
    Ok(Selected {
        package: selected,
        inexact,
    })
}

fn root_declarations<'a>(
    sources: &'a Sources,
    root: &str,
) -> impl Iterator<Item = (&'a str, &'a Revision)> {
    let prefix = format!("{root}/");
    sources
        .files
        .range::<str, _>((
            std::ops::Bound::Included(prefix.as_str()),
            std::ops::Bound::Unbounded,
        ))
        .map_while(move |(path, text)| {
            let relative = path.strip_prefix(&prefix)?;
            Some((path.as_str(), relative, text))
        })
        .filter(|(_, relative, _)| {
            !relative.split('/').any(|part| part == "node_modules") && plan::declaration(relative)
        })
        .map(|(path, _, text)| (path, text))
}

fn has_declarations(sources: &Sources, root: &str) -> bool {
    root_declarations(sources, root).next().is_some()
}

fn selected_version_matches(sources: &Sources, root: &str, request: &Request) -> bool {
    let Some(package) = sources
        .files
        .get(&format!("{root}/package.json"))
        .and_then(|text| JsonDocument::parse_strict(text.clone(), None).ok())
    else {
        return true;
    };
    let Some(package) = package.root() else {
        return true;
    };
    let Ok((name, selector)) = alias(&request.name, &request.selector) else {
        return true;
    };
    if package
        .get("name")
        .and_then(JsonNode::as_str)
        .is_some_and(|actual| actual != name)
    {
        return false;
    }
    let Some(actual) = package.get("version").and_then(JsonNode::as_str) else {
        return true;
    };
    if request.manifest {
        return manifest_version_matches(actual, &selector);
    }
    match (Version::parse(actual), Range::parse(&selector)) {
        (Ok(version), Some(range)) => range.matches(&version),
        _ => true,
    }
}

/// Enrich a source capture with declarations without changing project files.
/// Cached exact versions work offline. Installed project packages always win.
pub async fn acquire_sources<H: TypeAcquisitionHost + ?Sized>(
    sources: &mut Sources,
    host: &H,
) -> AcquisitionReport {
    acquire_sources_with_memo(sources, host, &AcquisitionMemo::default(), false).await
}

/// [`acquire_sources`] reusing registry knowledge from earlier runs. `update`
/// picks the newest versions again instead of those of earlier runs.
pub async fn acquire_sources_with_memo<H: TypeAcquisitionHost + ?Sized>(
    sources: &mut Sources,
    host: &H,
    memo: &AcquisitionMemo,
    update: bool,
) -> AcquisitionReport {
    // The default memo outlives projects, including packages they alone used.
    memo.state()
        .metadata
        .retain(|_, (time, _)| fresh(*time, METADATA_TTL_MS));
    let removed_paths = remove_previous(sources);
    let mut acquirer = Acquirer {
        host,
        memo,
        offline: BTreeMap::new(),
        target: game::project_target(sources),
        update,
        updated: BTreeSet::new(),
        unreachable: None,
        report: AcquisitionReport {
            removed_paths,
            ..Default::default()
        },
    };
    let planner = Planner::new(sources);
    let mut queue = VecDeque::from(planner.initial(sources));
    let mut visited = BTreeSet::new();
    let mut mounted = BTreeSet::new();
    let mut failed = Vec::new();
    let mut captured_bytes = 0usize;
    while let Some(request) = queue.pop_front() {
        // Traverse only declarations reached from an authored import, including
        // genuinely installed packages. Unused node_modules never cause fetches.
        let installed = crate::typings::package_root(&sources.files, &request.from, &request.name);
        let installed = if installed
            .as_ref()
            .is_some_and(|root| has_declarations(sources, root))
        {
            installed
        } else {
            crate::typings::package_root(
                &sources.files,
                &request.from,
                &plan::types_name(&request.name),
            )
            .or(installed)
        };
        // The manifest decides about the version that the game runs. Salp's
        // own packages have to match each importer.
        let mismatch = installed.as_ref().is_some_and(|root| {
            (request.manifest || mounted.contains(root))
                && (!request.fallback
                    || !root.ends_with(&format!("/{}", plan::types_name(&request.name))))
                && !selected_version_matches(sources, root, &request)
        });
        let installed = installed.filter(|_| !mismatch);
        // A JS-only installation has no declarations to traverse. Its @types
        // request gets its own turn below, after resolving any project-local
        // dependency or stub. Count only the resulting declaration work.
        let fallback_only = installed
            .as_ref()
            .is_some_and(|root| !has_declarations(sources, root));
        let root = installed.as_ref().unwrap_or(&request.mount);
        if !fallback_only && !visited.insert((root.clone(), request.selector.clone())) {
            continue;
        }
        if visited.len() > MAX_PACKAGES || request.mount.matches("node_modules/").count() > 24 {
            acquirer.diagnostic(
                &request.from,
                "Declaration dependency graph exceeds package/depth limit".into(),
                false,
            );
            break;
        }
        if let Some(root) = installed {
            if fallback_only {
                if request.fallback {
                    if let Some(mut fallback) =
                        planner.request(sources, &request.from, &plan::types_name(&request.name))
                    {
                        fallback.optional = request.optional;
                        queue.push_back(fallback);
                    }
                }
                continue;
            }
            for (path, text) in root_declarations(sources, &root) {
                for specifier in plan::imports(path, text) {
                    queue.extend(planner.request(sources, path, &specifier));
                }
            }
            continue;
        }
        // Another importer already selected a version for this place.
        if mounted.contains(&request.mount) {
            continue;
        }
        let resolved = match acquirer.package(&request).await {
            Ok(value) => value,
            Err(error) => {
                // One finding reports every download that failed this way.
                if acquirer.unreachable.as_ref() == Some(&error) {
                    if !request.optional {
                        failed.push((request.from, request.name));
                    }
                    continue;
                }
                if request.fallback && !request.manifest {
                    let name = plan::types_name(&request.name);
                    if let Some(mut fallback) = planner.request(sources, &request.from, &name) {
                        fallback.optional = request.optional;
                        queue.push_back(fallback);
                    }
                }
                if !request.optional {
                    acquirer.diagnostic(
                        &request.from,
                        format!(
                            "Cannot acquire {}@{} declarations: {error}",
                            request.name, request.selector
                        ),
                        request.fallback && !request.manifest,
                    );
                }
                continue;
            }
        };
        let ResolvedPackage {
            package,
            declarations,
        } = resolved.as_ref();
        if !declarations
            .files
            .keys()
            .any(|path| plan::declaration(path))
        {
            if request.fallback {
                let name = plan::types_name(&request.name);
                if let Some(mut fallback) = planner.request(sources, &request.from, &name) {
                    fallback.optional = request.optional;
                    queue.push_back(fallback);
                }
            } else if !request.optional {
                acquirer.diagnostic(
                    &request.from,
                    format!(
                        "{}@{} contains no TypeScript declarations",
                        package.name, package.version
                    ),
                    false,
                );
            }
            continue;
        }
        let bytes = declarations
            .files
            .values()
            .map(Revision::len)
            .sum::<usize>();
        captured_bytes = captured_bytes.saturating_add(bytes);
        if captured_bytes > MAX_CAPTURE_BYTES {
            acquirer.diagnostic(
                &request.from,
                "Declaration capture exceeds byte limit".into(),
                false,
            );
            break;
        }
        let mut owned = Vec::new();
        for (relative, text) in &declarations.files {
            let path = format!("{}/{relative}", request.mount);
            if let std::collections::btree_map::Entry::Vacant(entry) =
                sources.files.entry(path.clone())
            {
                entry.insert(text.clone());
                owned.push(path);
            }
        }
        acquirer.report.packages += 1;
        for path in owned.iter().filter(|path| plan::declaration(path)) {
            for name in plan::imports(path, &sources.files[path]) {
                queue.extend(planner.request(sources, path, &name));
            }
        }
        mounted.insert(request.mount);
    }
    if let (Some(error), Some((from, _))) = (acquirer.unreachable.clone(), failed.first()) {
        acquirer.report.offline = true;
        let from = from.clone();
        let names = failed
            .into_iter()
            .map(|(_, name)| name)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>()
            .join(", ");
        acquirer.diagnostic(
            &from,
            format!("Cannot download the types of {names}, so scripts that use them are not fully checked: {error}"),
            true,
        );
    }
    acquirer.report
}

/// Acquire through the platform host. Every run in the process shares one memo,
/// so editors re-planning after dependency edits only reach npm for new packages.
pub async fn acquire_default_sources(sources: &mut Sources, update: bool) -> AcquisitionReport {
    static HOST: OnceLock<host::DefaultHost> = OnceLock::new();
    static MEMO: OnceLock<AcquisitionMemo> = OnceLock::new();
    acquire_sources_with_memo(
        sources,
        HOST.get_or_init(host::DefaultHost::default),
        MEMO.get_or_init(AcquisitionMemo::default),
        update,
    )
    .await
}

/// [`acquire_default_sources`] for a capture without the project config, whose
/// `targetVersion` picks the Script API builds.
pub async fn acquire_project_sources(
    sources: &mut Sources,
    project_config: &str,
) -> AcquisitionReport {
    let path = crate::sources::PROJECT_CONFIG_PATH;
    let captured = sources.files.insert(path.to_owned(), project_config.into());
    let report = acquire_default_sources(sources, false).await;
    // The capture keeps the files it had: a host may read its config elsewhere.
    match captured {
        Some(captured) => sources.files.insert(path.to_owned(), captured),
        None => sources.files.remove(path),
    };
    report
}

#[cfg(not(target_arch = "wasm32"))]
pub fn acquire_default_sources_blocking(sources: &mut Sources) -> AcquisitionReport {
    std::thread::scope(|scope| {
        scope
            .spawn(|| salp_host::block_on(acquire_default_sources(sources, false)))
            .join()
    })
    .unwrap_or_else(|_| AcquisitionReport {
        diagnostics: vec![AcquisitionDiagnostic {
            path: None,
            message: "Type acquisition worker failed".into(),
            warning: false,
        }],
        ..Default::default()
    })
}
