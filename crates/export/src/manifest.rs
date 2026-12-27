//! JSON/JSONC decoding for Minecraft pack manifests.

/// Parse a manifest (comments allowed) into a document. Callers that rewrite
/// a manifest materialize its value; readers use the document's views.
pub fn parse_manifest(bytes: &[u8]) -> Result<salp_json::JsonDocument, String> {
    let text = std::str::from_utf8(bytes).map_err(|error| error.to_string())?;
    salp_json::JsonDocument::parse_strict(text, Some("manifest.json"))
        .map_err(|error| error.to_string())
}

/// A manifest's owned value, for rewriting it.
pub fn parse_manifest_value(bytes: &[u8]) -> Result<serde_json::Value, String> {
    parse_manifest(bytes).map(|document| document.root_value().unwrap_or_default())
}
