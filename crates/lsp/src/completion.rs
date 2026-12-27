use lsp_types::{CompletionContext, Position};
#[derive(Debug, Clone)]
pub(crate) struct CompletionRequestOrigin {
    pub(crate) uri: String,
    pub(crate) version: i32,
    pub(crate) position: Position,
    pub(crate) context: Option<CompletionContext>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct CompletionResolveData {
    #[serde(rename = "$salp")]
    pub(crate) salp: (u64, usize),
}

/// What the items of one script completion have in common. A list can offer
/// thousands of names, so its items only carry a handle of this.
#[derive(Debug, Clone)]
pub(crate) struct ScriptCompletionOrigin {
    pub(crate) uri: String,
    pub(crate) file_name: serde_json::Value,
    pub(crate) position: serde_json::Value,
}
