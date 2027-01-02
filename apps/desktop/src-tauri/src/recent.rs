use crate::error::AppError;
use crate::json_list_store::JsonListStore;
use std::sync::LazyLock;

pub use salp_protocol::RecentProject;

static STORE: LazyLock<JsonListStore> =
    LazyLock::new(|| JsonListStore::new("recent_projects.json", 30));

pub fn list_recent() -> Result<Vec<RecentProject>, AppError> {
    STORE.list()
}

pub fn save_recent(entry: RecentProject) -> Result<(), AppError> {
    STORE.upsert(entry, |item, entry| {
        item.id == entry.id || item.path == entry.path
    })
}

pub fn remove_recent(id: &str) -> Result<(), AppError> {
    STORE.retain::<RecentProject>(|item| item.id != id)
}
