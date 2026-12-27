//! Persistent JSON lists under `<data_root>/ide`.

use crate::error::AppError;
use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::path::PathBuf;

pub struct JsonListStore {
    file_name: &'static str,
    max_entries: usize,
}

impl JsonListStore {
    pub const fn new(file_name: &'static str, max_entries: usize) -> Self {
        Self {
            file_name,
            max_entries,
        }
    }

    fn store_path(&self) -> Result<PathBuf, AppError> {
        let dir = salp_host::device_dir(salp_protocol::StorageArea::Ide.path());
        fs::create_dir_all(&dir)?;
        Ok(dir.join(self.file_name))
    }

    pub fn list<T>(&self) -> Result<Vec<T>, AppError>
    where
        T: DeserializeOwned,
    {
        let path = self.store_path()?;
        if !path.exists() {
            return Ok(Vec::new());
        }
        let body = fs::read_to_string(path)?;
        Ok(serde_json::from_str(&body)?)
    }

    fn write_list<T>(&self, list: &[T]) -> Result<(), AppError>
    where
        T: Serialize,
    {
        let path = self.store_path()?;
        let body = serde_json::to_string_pretty(list)?;
        fs::write(path, body)?;
        Ok(())
    }

    pub fn upsert<T, F>(&self, entry: T, is_duplicate: F) -> Result<(), AppError>
    where
        T: DeserializeOwned + Serialize + Clone,
        F: Fn(&T, &T) -> bool,
    {
        let mut list = self.list()?;
        list.retain(|item| !is_duplicate(item, &entry));
        list.insert(0, entry);
        list.truncate(self.max_entries);
        self.write_list(&list)
    }

    pub fn remove_if<T, F>(&self, predicate: F) -> Result<(), AppError>
    where
        T: DeserializeOwned + Serialize,
        F: FnMut(&T) -> bool,
    {
        let mut list = self.list::<T>()?;
        list.retain(predicate);
        self.write_list(&list)
    }
}
