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

#[derive(Debug, Default)]
pub(crate) struct CompletionDefaults {
    pub(crate) edit_range: bool,
    pub(crate) insert_text_format: bool,
}

impl CompletionDefaults {
    pub(crate) fn from_initialize(params: &serde_json::Value) -> Self {
        let fields = params
            .pointer("/capabilities/textDocument/completion/completionList/itemDefaults")
            .and_then(serde_json::Value::as_array);
        let supports =
            |field: &str| fields.is_some_and(|fields| fields.iter().any(|value| value == field));
        Self {
            edit_range: supports("editRange"),
            insert_text_format: supports("insertTextFormat"),
        }
    }
}

/// Defaults are independently negotiated. Never infer support from snippet
/// support, or apply a schema range to a menu from another provider.
/// Kept with the request, because resolving an item needs them again.
#[derive(Clone, Copy, Debug, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ItemDefaults {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) edit_range: Option<lsp_types::Range>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) insert_text_format: Option<lsp_types::InsertTextFormat>,
}
