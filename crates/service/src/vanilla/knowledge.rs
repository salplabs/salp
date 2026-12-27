//! Agent knowledge answered from an installed release instead of GitHub.
//!
//! With a release installed on the requested edition, vanilla examples,
//! files and textures come from its verified archive and index, the same
//! release previews layer under the project; GitHub's branch head answers
//! when no installed release can be selected.

use salp_knowledge as knowledge;
use salp_protocol::{
    ErrorCode, HostError, KnowledgeRequest, KnowledgeResponse, VanillaCatalogRequest, VanillaText,
    VanillaVersion,
};

use super::{index, selected_installed_release, trusted, Pack, VanillaState};
use crate::host::Host;
use crate::knowledge::{MAX_IMAGE_BYTES, MAX_VANILLA_CHARS};

/// The answer of the installed release on the request's edition, or None to
/// ask GitHub when the local catalog cannot select a release.
pub(crate) async fn answer<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    request: &KnowledgeRequest,
) -> Option<Result<KnowledgeResponse, HostError>> {
    let edition = match request {
        KnowledgeRequest::VanillaExample { edition, .. }
        | KnowledgeRequest::VanillaImage { edition, .. }
        | KnowledgeRequest::ReadVanilla { edition, .. } => edition.unwrap_or_default(),
        _ => return None,
    };
    let request_version = VanillaCatalogRequest {
        edition: Some(edition),
        version: None,
    };
    // Browser hosts can answer from GitHub without origin-private storage.
    let version = selected_installed_release(state, &request_version)
        .await
        .ok()??;
    let pack = match trusted(host, state, &version).await {
        Ok(pack) => pack,
        Err(error) => return Some(Err(error)),
    };
    Some(match request {
        KnowledgeRequest::VanillaExample { identifier, .. } => {
            example(host, pack, identifier).await
        }
        KnowledgeRequest::VanillaImage { path, .. } => image(host, state, pack, path).await,
        KnowledgeRequest::ReadVanilla { path, .. } => read(host, pack, path)
            .await
            .map(KnowledgeResponse::VanillaFile),
        _ => return None,
    })
}

/// The file's page at the installed revision, for the agent to cite.
fn url(version: &VanillaVersion, path: &str) -> String {
    knowledge::raw_url(knowledge::vanilla::REPO, &version.revision, path)
}

fn readable(path: &str) -> Result<String, HostError> {
    let path = path.trim().trim_start_matches('/');
    if knowledge::vanilla::readable(path) {
        Ok(path.to_owned())
    } else {
        Err(HostError::new(
            ErrorCode::InvalidInput,
            "Only behavior_pack/ and resource_pack/ sample files can be read.",
        ))
    }
}

async fn example<H: Host + ?Sized>(
    host: &H,
    pack: std::sync::Arc<Pack>,
    identifier: &str,
) -> Result<KnowledgeResponse, HostError> {
    let version = pack.catalog.version.clone();
    let tree: Vec<String> = pack
        .catalog
        .files
        .iter()
        .map(|file| file.path.clone())
        .collect();
    let mut files = knowledge::vanilla::matches(&tree, identifier, version.edition, 25);
    for file in &mut files {
        file.url = url(&version, &file.path);
    }
    let primary = match files.first() {
        Some(file) => Some(read(host, pack, &file.path).await?),
        None => None,
    };
    Ok(KnowledgeResponse::Vanilla {
        version: Some(version.version),
        files,
        primary,
    })
}

async fn read<H: Host + ?Sized>(
    host: &H,
    pack: std::sync::Arc<Pack>,
    path: &str,
) -> Result<VanillaText, HostError> {
    let path = readable(path)?;
    let version = pack.catalog.version.clone();
    let read_path = path.clone();
    let bytes = host
        .spawn_blocking(move || pack.read(&read_path))
        .await
        .map_err(|_| {
            HostError::new(ErrorCode::NotFound, format!("No vanilla sample at {path}."))
        })?;
    let text = String::from_utf8_lossy(&bytes);
    let (text, truncated) = knowledge::clip(&text, MAX_VANILLA_CHARS);
    Ok(VanillaText {
        url: url(&version, &path),
        path,
        text,
        truncated,
    })
}

/// A texture by its pack path; a reference without an image extension, or
/// with one the release does not ship, resolves as `Layers::texture_file`.
async fn image<H: Host + ?Sized>(
    host: &H,
    state: &VanillaState,
    pack: std::sync::Arc<Pack>,
    path: &str,
) -> Result<KnowledgeResponse, HostError> {
    let path = readable(path)?;
    let version = pack.catalog.version.clone();
    let file = if pack.entries.contains_key(&path) && is_image(&path) {
        Some(path.clone())
    } else {
        let reference = path
            .strip_prefix("resource_pack/")
            .map(|reference| match reference.rsplit_once('.') {
                Some((stem, extension)) if salp_protocol::is_image_extension(extension) => stem,
                _ => reference,
            })
            .map(str::to_owned);
        let layer = std::sync::Arc::clone(
            &index(host, state, std::sync::Arc::clone(&pack))
                .await?
                .layer,
        );
        reference.and_then(|reference| {
            salp_bedrock::Layers::new(None, Some(&layer))
                .texture_file(&reference)
                .and_then(|answer| {
                    answer
                        .strip_prefix(&salp_bedrock::vanilla_prefix(&version))
                        .map(str::to_owned)
                })
        })
    };
    let Some(file) = file else {
        return Err(HostError::new(
            ErrorCode::NotFound,
            format!("No vanilla texture at {path}."),
        ));
    };
    let read_path = file.clone();
    let bytes = host.spawn_blocking(move || pack.read(&read_path)).await?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            format!("{file} is too large to show."),
        ));
    }
    Ok(KnowledgeResponse::VanillaImage {
        url: url(&version, &file),
        path: file,
        bytes: bytes.into(),
    })
}

fn is_image(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, extension)| salp_protocol::is_image_extension(extension))
}
