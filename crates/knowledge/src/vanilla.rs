//! Vanilla behavior and resource files from `Mojang/bedrock-samples`.

use salp_json::{JsonDocument, JsonNode};
use salp_protocol::{MinecraftEdition, VanillaFile, VanillaRelease};
use salp_syntax::Order as _;

use crate::github::raw_url;

pub const REPO: &str = "Mojang/bedrock-samples";

pub fn branch(edition: MinecraftEdition) -> &'static str {
    match edition {
        MinecraftEdition::Stable => "main",
        MinecraftEdition::Preview => "preview",
    }
}

/// Folders in the order an author usually wants them: the definition first, then its client side.
const FOLDER_ORDER: &[&str] = &[
    "behavior_pack/entities",
    "behavior_pack/items",
    "behavior_pack/blocks",
    "resource_pack/entity",
    "resource_pack/attachables",
    "behavior_pack/spawn_rules",
    "behavior_pack/loot_tables",
    "behavior_pack/recipes",
    "behavior_pack/trading",
    "resource_pack/models",
    "resource_pack/animations",
    "resource_pack/animation_controllers",
    "resource_pack/render_controllers",
    "resource_pack/particles",
];

/// `minecraft:bee` → `bee`.
pub fn name_of(identifier: &str) -> String {
    let name = identifier.trim().rsplit(':').next().unwrap_or("");
    name.trim().to_lowercase()
}

fn stem(path: &str) -> &str {
    let file = path.rsplit('/').next().unwrap_or(path);
    file.split('.').next().unwrap_or(file)
}

fn folder_rank(path: &str) -> usize {
    FOLDER_ORDER
        .iter()
        .position(|folder| path.starts_with(folder))
        .unwrap_or(FOLDER_ORDER.len())
}

fn kind(path: &str) -> String {
    path.split('/').nth(1).unwrap_or("").to_owned()
}

/// Files named after the identifier. Falls back to names containing it.
pub fn matches(
    tree: &[String],
    identifier: &str,
    edition: MinecraftEdition,
    limit: usize,
) -> Vec<VanillaFile> {
    let name = name_of(identifier);
    if name.is_empty() {
        return Vec::new();
    }
    let in_packs = |path: &&String| {
        (path.starts_with("behavior_pack/") || path.starts_with("resource_pack/"))
            && path.ends_with(".json")
    };
    let mut exact: Vec<&String> = tree
        .iter()
        .filter(in_packs)
        .filter(|path| stem(path) == name)
        .collect();
    if exact.is_empty() {
        exact = tree
            .iter()
            .filter(in_packs)
            .filter(|path| stem(path).contains(name.as_str()))
            .collect();
    }
    exact.order_by(|a, b| {
        folder_rank(a)
            .cmp(&folder_rank(b))
            .then_with(|| a.len().cmp(&b.len()))
            .then_with(|| a.cmp(b))
    });
    exact
        .into_iter()
        .take(limit)
        .map(|path| VanillaFile {
            path: path.clone(),
            kind: kind(path),
            url: raw_url(REPO, branch(edition), path),
        })
        .collect()
}

/// Only pack content may be read, never repository plumbing.
pub fn readable(path: &str) -> bool {
    let path = path.trim_start_matches('/');
    !path.contains("..")
        && [
            "behavior_pack/",
            "resource_pack/",
            "documentation/",
            "metadata/",
        ]
        .iter()
        .any(|root| path.starts_with(root))
}

/// The `latest.version` field of `version.json`.
pub fn parse_version(json: &str) -> Option<String> {
    let document = salp_json::JsonDocument::parse_strict(json, None).ok()?;
    document
        .root()?
        .get("latest")?
        .get("version")?
        .as_str()
        .map(str::to_owned)
}

/// Pack roots a vanilla catalog serves, in the repository's own layout.
pub const PACK_ROOTS: [&str; 2] = ["behavior_pack", "resource_pack"];

/// Longest accepted pack path, in bytes.
pub const MAX_PATH_LEN: usize = 512;

/// `1.21.120.4`: three to five numeric parts.
pub fn valid_version(version: &str) -> bool {
    let parts = version.split('.').count();
    version.len() <= 32
        && (3..=5).contains(&parts)
        && version.split('.').all(|part| {
            !part.is_empty() && part.len() <= 6 && part.bytes().all(|b| b.is_ascii_digit())
        })
}

/// A full lower-case commit SHA, the only revision identity accepted.
pub fn valid_revision(revision: &str) -> bool {
    revision.len() == 40
        && revision
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Release tag Mojang publishes for a sample version, e.g. `v1.26.70.23-preview`.
pub fn tag(edition: MinecraftEdition, version: &str) -> String {
    match edition {
        MinecraftEdition::Stable => format!("v{version}"),
        MinecraftEdition::Preview => format!("v{version}-preview"),
    }
}

pub fn tag_ref_url(tag: &str) -> String {
    format!("https://api.github.com/repos/{REPO}/git/ref/tags/{tag}")
}

pub fn release_url(edition: MinecraftEdition, version: &str) -> String {
    format!(
        "https://api.github.com/repos/{REPO}/releases/tags/{}",
        tag(edition, version)
    )
}

pub fn release_download_url(edition: MinecraftEdition, version: &str) -> String {
    let tag = tag(edition, version);
    format!("https://github.com/{REPO}/releases/download/{tag}/bedrock-samples-{tag}-full.zip")
}

/// The release a full ZIP's filename names, such as
/// `bedrock-samples-v1.26.60.5-preview-full.zip`. Browsers rename repeated
/// downloads (`… (1).zip`, `…-1.zip`), so a trailing copy counter is accepted.
pub fn parse_archive_name(name: &str) -> Option<(MinecraftEdition, String)> {
    let name = name.rsplit(['/', '\\']).next()?.trim();
    let stem = name
        .len()
        .checked_sub(4)
        .filter(|&end| name.is_char_boundary(end) && name[end..].eq_ignore_ascii_case(".zip"))
        .map(|end| name[..end].trim_end())?;
    let stem = strip_copy_counter(stem);
    let tag = stem
        .strip_prefix("bedrock-samples-v")?
        .strip_suffix("-full")?;
    let (version, edition) = match tag.strip_suffix("-preview") {
        Some(version) => (version, MinecraftEdition::Preview),
        None => (tag, MinecraftEdition::Stable),
    };
    valid_version(version).then(|| (edition, version.to_owned()))
}

/// `name (2)`, `name(2)` and `name-2` are the same download saved again.
fn strip_copy_counter(stem: &str) -> &str {
    if let Some(open) = stem.strip_suffix(')').and_then(|rest| rest.rfind('(')) {
        let counter = &stem[open + 1..stem.len() - 1];
        if !counter.is_empty() && counter.bytes().all(|b| b.is_ascii_digit()) {
            return stem[..open].trim_end();
        }
    }
    if let Some((rest, counter)) = stem.rsplit_once('-') {
        if !counter.is_empty()
            && counter.len() <= 3
            && counter.bytes().all(|b| b.is_ascii_digit())
            && rest.ends_with("-full")
        {
            return rest;
        }
    }
    stem
}

#[derive(Debug, Clone)]
pub struct ReleaseArchive {
    pub id: u64,
    pub size: u64,
    pub sha256: String,
    pub url: String,
}

pub fn valid_sha256(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Only the full uploaded asset contains the textures and sounds needed by renderers.
pub fn parse_release_archive(
    json: &str,
    edition: MinecraftEdition,
    version: &str,
) -> Result<ReleaseArchive, String> {
    let document = github_json(json)?;
    release_archive(
        document.root().ok_or("Empty GitHub release")?,
        edition,
        version,
    )
}

fn release_archive(
    release: JsonNode<'_>,
    edition: MinecraftEdition,
    version: &str,
) -> Result<ReleaseArchive, String> {
    let tag = tag(edition, version);
    if release.get("tag_name").and_then(|value| value.as_str()) != Some(tag.as_str())
        || release.get("draft").and_then(|value| value.as_bool()) == Some(true)
    {
        return Err(format!("No published vanilla release {tag}"));
    }
    let name = format!("bedrock-samples-{tag}-full.zip");
    let asset = release
        .get("assets")
        .and_then(|value| value.as_array())
        .and_then(|assets| {
            assets.iter().find(|asset| {
                asset.get("name").and_then(|value| value.as_str()) == Some(name.as_str())
            })
        })
        .ok_or_else(|| format!("Vanilla release {tag} has no full ZIP asset"))?;
    let url = release_download_url(edition, version);
    if asset
        .get("browser_download_url")
        .and_then(|value| value.as_str())
        != Some(url.as_str())
        || asset.get("state").and_then(|value| value.as_str()) != Some("uploaded")
    {
        return Err(format!(
            "Vanilla release {tag} has an invalid archive URL or upload state"
        ));
    }
    let sha256 = asset
        .get("digest")
        .and_then(|value| value.as_str())
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|digest| valid_sha256(digest))
        .ok_or_else(|| format!("Vanilla release {tag} has no valid archive SHA256 digest"))?;
    Ok(ReleaseArchive {
        id: asset
            .get("id")
            .and_then(|value| value.as_u64())
            .filter(|id| *id > 0)
            .ok_or("Release archive has no asset ID")?,
        size: asset
            .get("size")
            .and_then(|value| value.as_u64())
            .filter(|size| *size > 0)
            .ok_or("Release archive has no size")?,
        sha256: sha256.to_owned(),
        url,
    })
}

/// Published full archives, read once from the release-list arena. Each
/// candidate borrows its metadata directly; no value trees or reserialization.
pub fn parse_release_list(json: &str) -> Result<Vec<VanillaRelease>, String> {
    let document = github_json(json)?;
    let releases = document
        .root()
        .and_then(|root| root.as_array())
        .ok_or("GitHub releases must be an array")?;
    Ok(releases
        .iter()
        .filter_map(|release| {
            let tag = release.get("tag_name")?.as_str()?.strip_prefix('v')?;
            let (edition, version) = tag
                .strip_suffix("-preview")
                .map(|version| (MinecraftEdition::Preview, version))
                .unwrap_or((MinecraftEdition::Stable, tag));
            if !valid_version(version) {
                return None;
            }
            let asset = release_archive(release, edition, version).ok()?;
            Some(VanillaRelease {
                edition,
                version: version.to_owned(),
                bytes: asset.size,
                download_url: asset.url,
            })
        })
        .collect())
}

pub fn tag_object_url(sha: &str) -> String {
    format!("https://api.github.com/repos/{REPO}/git/tags/{sha}")
}

/// `version.json` on an edition's branch names its newest version.
pub fn version_url(edition: MinecraftEdition) -> String {
    raw_url(REPO, branch(edition), "version.json")
}

/// What a tag ref points at: a commit, or an annotated tag object to peel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TagTarget {
    Commit(String),
    Tag(String),
}

fn github_json(json: &str) -> Result<JsonDocument, String> {
    let document = JsonDocument::parse_strict(json, None)
        .map_err(|error| format!("unreadable GitHub response: {error}"))?;
    let value = document.root().ok_or("Empty GitHub response")?;
    if let Some(message) = value.get("message").and_then(|message| message.as_str()) {
        return Err(format!("GitHub refused the request: {message}"));
    }
    Ok(document)
}

fn target_object(value: JsonNode<'_>) -> Result<TagTarget, String> {
    let object = value.get("object").ok_or("GitHub tag has no object")?;
    let sha = object
        .get("sha")
        .and_then(|sha| sha.as_str())
        .filter(|sha| valid_revision(sha))
        .ok_or("GitHub tag has no commit SHA")?
        .to_owned();
    match object.get("type").and_then(|kind| kind.as_str()) {
        Some("commit") => Ok(TagTarget::Commit(sha)),
        Some("tag") => Ok(TagTarget::Tag(sha)),
        _ => Err("GitHub tag points at neither a commit nor a tag".into()),
    }
}

/// The target of `git/ref/tags/<tag>`; prefix matches are refused.
pub fn parse_tag_ref(json: &str, tag: &str) -> Result<TagTarget, String> {
    let document = github_json(json)?;
    let value = document.root().ok_or("Empty GitHub tag")?;
    if value.get("ref").and_then(|name| name.as_str()) != Some(&format!("refs/tags/{tag}")) {
        return Err(format!("GitHub has no exact tag {tag}"));
    }
    target_object(value)
}

/// The target of an annotated tag object.
pub fn parse_tag_object(json: &str) -> Result<TagTarget, String> {
    let document = github_json(json)?;
    target_object(document.root().ok_or("Empty GitHub tag")?)
}

/// The canonical `behavior_pack/…` or `resource_pack/…` form of a requested
/// path, or `None` when it could address anything outside those packs.
pub fn pack_path(path: &str) -> Option<String> {
    let path = path.trim().trim_start_matches('/');
    if path.is_empty()
        || path.len() > MAX_PATH_LEN
        || path.contains('\\')
        || path.chars().any(|c| c.is_control())
    {
        return None;
    }
    let mut segments = path.split('/');
    let root = segments.next()?;
    if !PACK_ROOTS.contains(&root) {
        return None;
    }
    let mut rest = Vec::new();
    for segment in segments {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        rest.push(segment);
    }
    (!rest.is_empty()).then(|| format!("{root}/{}", rest.join("/")))
}

/// Cache partition of one revision: `stable_1.26.60.5_<sha>`.
pub fn partition_name(edition: MinecraftEdition, version: &str, revision: &str) -> String {
    format!("{}_{version}_{revision}", edition.as_str())
}

/// Inverse of [`partition_name`]; anything else in the cache is not a revision.
pub fn parse_partition_name(name: &str) -> Option<(MinecraftEdition, String, String)> {
    let (edition, rest) = name.split_once('_')?;
    let edition = match edition {
        "stable" => MinecraftEdition::Stable,
        "preview" => MinecraftEdition::Preview,
        _ => return None,
    };
    let (version, revision) = rest.split_once('_')?;
    (valid_version(version) && valid_revision(revision))
        .then(|| (edition, version.to_owned(), revision.to_owned()))
}

/// `Stable 1.26.60.5`.
pub fn label(edition: MinecraftEdition, version: &str) -> String {
    match edition {
        MinecraftEdition::Stable => format!("Stable {version}"),
        MinecraftEdition::Preview => format!("Preview {version}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "15701fa9c13923f12662984c32c124327e40e3d3";

    #[test]
    fn reads_the_release_from_a_full_zip_name_even_after_browser_renames() {
        let stable = Some((MinecraftEdition::Stable, "1.26.60.5".to_owned()));
        let preview = Some((MinecraftEdition::Preview, "1.26.70.23".to_owned()));
        for name in [
            "bedrock-samples-v1.26.60.5-full.zip",
            "bedrock-samples-v1.26.60.5-full (1).zip",
            "bedrock-samples-v1.26.60.5-full(12).ZIP",
            "bedrock-samples-v1.26.60.5-full-2.zip",
            "C:\\Downloads\\bedrock-samples-v1.26.60.5-full.zip",
        ] {
            assert_eq!(parse_archive_name(name), stable, "{name}");
        }
        assert_eq!(
            parse_archive_name("bedrock-samples-v1.26.70.23-preview-full (3).zip"),
            preview
        );
        for name in [
            "bedrock-samples-v1.26.60.5.zip",
            "bedrock-samples-v1.26.60.5-full.tar.gz",
            "bedrock-samples-1.26.60.5-full.zip",
            "bedrock-samples-v1.26-full.zip",
            "bedrock-samples-v1.26.60.5-full (x).zip",
            "release.zip",
            ".zip",
        ] {
            assert_eq!(parse_archive_name(name), None, "{name}");
        }
    }

    #[test]
    fn selects_only_verified_full_release_assets() {
        let digest = "a".repeat(64);
        let mut value = serde_json::json!({
            "tag_name": "v1.26.60.5", "draft": false,
            "assets": [{ "id": 123, "name": "bedrock-samples-v1.26.60.5-full.zip", "state": "uploaded",
                "size": 100, "digest": format!("sha256:{digest}"),
                "browser_download_url": release_download_url(MinecraftEdition::Stable, "1.26.60.5") }]
        });
        let parse = |value: &serde_json::Value| {
            parse_release_archive(&value.to_string(), MinecraftEdition::Stable, "1.26.60.5")
        };
        assert_eq!(parse(&value).unwrap().sha256, digest);
        for (field, invalid) in [
            (
                "name",
                serde_json::json!("bedrock-samples-v1.26.60.5-min.zip"),
            ),
            ("digest", serde_json::Value::Null),
            ("state", serde_json::json!("new")),
            (
                "browser_download_url",
                serde_json::json!("https://example.com/pack.zip"),
            ),
        ] {
            let mut altered = value.clone();
            altered["assets"][0][field] = invalid;
            assert!(parse(&altered).is_err(), "{field}");
        }
        value["draft"] = serde_json::json!(true);
        assert!(parse(&value).is_err());
    }

    #[test]
    fn resolves_immutable_tags_and_refuses_prefix_matches() {
        assert_eq!(tag(MinecraftEdition::Stable, "1.26.60.5"), "v1.26.60.5");
        assert_eq!(
            tag(MinecraftEdition::Preview, "1.26.70.23"),
            "v1.26.70.23-preview"
        );
        let commit = format!(
            r#"{{"ref":"refs/tags/v1.26.60.5","object":{{"sha":"{SHA}","type":"commit"}}}}"#
        );
        assert_eq!(
            parse_tag_ref(&commit, "v1.26.60.5"),
            Ok(TagTarget::Commit(SHA.into()))
        );
        assert!(parse_tag_ref(&commit, "v1.26.60").is_err());
        let annotated = format!(r#"{{"object":{{"sha":"{SHA}","type":"tag"}}}}"#);
        assert_eq!(parse_tag_object(&annotated), Ok(TagTarget::Tag(SHA.into())));
        assert!(parse_tag_ref(r#"{"message":"Not Found"}"#, "v1")
            .unwrap_err()
            .contains("Not Found"));
        let short = r#"{"ref":"refs/tags/v1.0.0","object":{"sha":"abc","type":"commit"}}"#;
        assert!(parse_tag_ref(short, "v1.0.0").is_err());
        assert!(valid_version("1.21.120.4") && !valid_version("1.21") && !valid_version("1.x.0"));
        assert!(
            valid_revision(SHA) && !valid_revision("main") && !valid_revision(&SHA.to_uppercase())
        );
    }

    #[test]
    fn pack_paths_cannot_escape_the_packs() {
        assert_eq!(
            pack_path("/resource_pack/entity/bee.entity.json").as_deref(),
            Some("resource_pack/entity/bee.entity.json")
        );
        for path in [
            "",
            "resource_pack",
            "resource_pack/",
            "resource_pack/../behavior_pack/x.json",
            "resource_pack/./x.json",
            "resource_pack//x.json",
            "resource_pack\\x.json",
            "metadata/x.json",
            ".github/workflows/x.json",
            "resource_pack/x\u{0}.json",
        ] {
            assert_eq!(pack_path(path), None, "{path}");
        }
        assert!(pack_path(&format!("resource_pack/{}", "a".repeat(600))).is_none());
    }

    #[test]
    fn names_revision_partitions() {
        let name = partition_name(MinecraftEdition::Preview, "1.26.70.23", SHA);
        assert_eq!(name, format!("preview_1.26.70.23_{SHA}"));
        assert_eq!(
            parse_partition_name(&name),
            Some((MinecraftEdition::Preview, "1.26.70.23".into(), SHA.into()))
        );
        assert_eq!(parse_partition_name("stable_1.0_abc"), None);
        assert_eq!(
            label(MinecraftEdition::Stable, "1.26.60.5"),
            "Stable 1.26.60.5"
        );
    }

    fn tree() -> Vec<String> {
        [
            "resource_pack/animation_controllers/bee.animation_controllers.json",
            "behavior_pack/spawn_rules/bee.json",
            "behavior_pack/entities/bee.json",
            "resource_pack/entity/bee.entity.json",
            "behavior_pack/items/beef.json",
            "behavior_pack/recipes/beehive.json",
            ".github/workflows/x.json",
        ]
        .iter()
        .map(|path| path.to_string())
        .collect()
    }

    #[test]
    fn ranks_definitions_before_client_and_extras() {
        let found = matches(&tree(), "minecraft:bee", MinecraftEdition::Stable, 10);
        let paths: Vec<&str> = found.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "behavior_pack/entities/bee.json",
                "resource_pack/entity/bee.entity.json",
                "behavior_pack/spawn_rules/bee.json",
                "resource_pack/animation_controllers/bee.animation_controllers.json",
            ]
        );
        assert_eq!(found[0].kind, "entities");
        assert!(found[0]
            .url
            .ends_with("/main/behavior_pack/entities/bee.json"));
    }

    #[test]
    fn falls_back_to_partial_names_and_guards_paths() {
        let found = matches(&tree(), "beeh", MinecraftEdition::Preview, 10);
        assert_eq!(found[0].path, "behavior_pack/recipes/beehive.json");
        assert!(found[0].url.contains("/preview/"));
        assert!(readable("resource_pack/entity/bee.entity.json"));
        assert!(!readable(".github/workflows/x.json"));
        assert!(!readable("behavior_pack/../../etc"));
        assert_eq!(
            parse_version(r#"{"latest":{"version":"1.26.50.4"}}"#).as_deref(),
            Some("1.26.50.4")
        );
    }
}
