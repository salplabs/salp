use std::collections::BTreeMap;

use base64::{engine::general_purpose::STANDARD, Engine};
use salp_revision::Revision;
use serde::{Deserialize, Serialize};

pub(super) use salp_npm_archive::{registry_url, MAX_ARCHIVE};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct PackageVersion {
    pub name: String,
    pub version: String,
    pub dist: Distribution,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Distribution {
    pub tarball: String,
    pub integrity: String,
}
#[derive(Deserialize, Serialize)]
pub(super) struct CachedArchive {
    pub package: PackageVersion,
    pub archive: String,
}

#[derive(Debug)]
pub(super) struct Declarations {
    pub files: BTreeMap<String, Revision>,
}

pub(super) fn decode(package: &PackageVersion, bytes: &[u8]) -> Result<Declarations, String> {
    if !registry_url(&package.dist.tarball) {
        return Err("npm archive URL must use HTTPS registry.npmjs.org".into());
    }
    // npm packs normally use package/, while DefinitelyTyped uses the
    // unscoped types-package name, sometimes with a major/minor suffix
    // (node/ or node v14.18/).
    let types_root = |root: &str| {
        package.name.strip_prefix("@types/").is_some_and(|name| {
            root == name
                || root
                    .strip_prefix(name)
                    .and_then(|rest| rest.strip_prefix(" v"))
                    .is_some_and(|version| {
                        version.split('.').all(|part| {
                            !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
                        }) && (package.version == version
                            || package
                                .version
                                .strip_prefix(version)
                                .is_some_and(|rest| rest.starts_with('.')))
                    })
        })
    };
    let files = salp_npm_archive::unpack(
        bytes,
        &package.dist.integrity,
        &|root| root == "package" || types_root(root),
        &|path| super::plan::declaration(path) || path.ends_with(".json"),
    )?
    .into_iter()
    .map(|(path, bytes)| {
        let source = String::from_utf8(bytes)
            .map_err(|error| format!("Invalid npm declaration text: {error}"))?;
        Ok((path, Revision::from(source)))
    })
    .collect::<Result<BTreeMap<_, _>, String>>()?;
    let manifest = salp_json::JsonDocument::parse_strict(
        files
            .get("package.json")
            .ok_or("npm archive has no package.json")?
            .clone(),
        None,
    )
    .map_err(|error| format!("Invalid npm package.json: {error}"))?;
    let field = |name: &str| {
        manifest
            .root()
            .and_then(|root| root.get(name))
            .and_then(salp_json::JsonNode::as_str)
    };
    if field("name") != Some(&package.name) || field("version") != Some(&package.version) {
        return Err("npm archive package identity differs from registry metadata".into());
    }
    Ok(Declarations { files })
}

pub(super) fn cache_encode(package: &PackageVersion, bytes: &[u8]) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&CachedArchive {
        package: package.clone(),
        archive: STANDARD.encode(bytes),
    })
    .map_err(|error| error.to_string())
}

pub(super) fn cache_decode(
    bytes: &[u8],
    name: &str,
    version: &str,
) -> Result<(PackageVersion, Declarations), String> {
    if bytes.len() > 24 * 1024 * 1024 {
        return Err("npm cache entry exceeds byte limit".into());
    }
    let cached: CachedArchive = serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    if cached.package.name != name || cached.package.version != version {
        return Err("npm cache package identity differs".into());
    }
    let bytes = STANDARD
        .decode(cached.archive)
        .map_err(|error| error.to_string())?;
    let declarations = decode(&cached.package, &bytes)?;
    Ok((cached.package, declarations))
}
