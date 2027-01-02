use crate::error::AppError;
use crate::json_list_store::JsonListStore;
use std::sync::LazyLock;

pub use salp_protocol::NativeProjectLibrary;

static STORE: LazyLock<JsonListStore> =
    LazyLock::new(|| JsonListStore::new("project_libraries.json", 20));

pub fn list_libraries() -> Result<Vec<NativeProjectLibrary>, AppError> {
    STORE.list()
}

pub fn save_library(entry: NativeProjectLibrary) -> Result<(), AppError> {
    STORE.upsert(entry, |item, entry| {
        item.id == entry.id || item.path == entry.path
    })
}

pub fn remove_library(id: &str) -> Result<(), AppError> {
    STORE.retain::<NativeProjectLibrary>(|item| item.id != id)
}
