use crate::error::AppError;
use crate::json_list_store::JsonListStore;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FavoriteProject {
    path: String,
}

const STORE: JsonListStore = JsonListStore::new("favorite_projects.json", usize::MAX);

pub fn list_favorites() -> Result<Vec<String>, AppError> {
    Ok(STORE
        .list::<FavoriteProject>()?
        .into_iter()
        .map(|entry| entry.path)
        .collect())
}

pub fn set_favorite(path: String, favorite: bool) -> Result<(), AppError> {
    if favorite {
        STORE.upsert(FavoriteProject { path }, |a, b| a.path == b.path)
    } else {
        STORE.remove_if::<FavoriteProject, _>(|entry| entry.path != path)
    }
}
