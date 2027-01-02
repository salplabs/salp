//! Persistent JSON lists under `<data_root>/ide`.

use crate::error::AppError;
use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::Mutex;

pub struct JsonListStore {
    path: PathBuf,
    max_entries: usize,
    writer: Mutex<()>,
}

impl JsonListStore {
    pub fn new(file_name: &str, max_entries: usize) -> Self {
        Self {
            path: salp_host::device_dir(salp_protocol::StorageArea::Ide.path()).join(file_name),
            max_entries,
            writer: Mutex::new(()),
        }
    }

    pub fn list<T: DeserializeOwned>(&self) -> Result<Vec<T>, AppError> {
        match fs::read(&self.path) {
            Ok(body) => Ok(serde_json::from_slice(&body)?),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error.into()),
        }
    }

    fn update<T: DeserializeOwned + Serialize>(
        &self,
        edit: impl FnOnce(&mut Vec<T>),
    ) -> Result<(), AppError> {
        let _writer = self
            .writer
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut list = self.list()?;
        edit(&mut list);
        let body = serde_json::to_vec_pretty(&list)?;
        fs::create_dir_all(self.path.parent().unwrap())?;
        salp_host::write_atomic(&self.path, &body)?;
        Ok(())
    }

    pub fn upsert<T: DeserializeOwned + Serialize>(
        &self,
        entry: T,
        is_duplicate: impl Fn(&T, &T) -> bool,
    ) -> Result<(), AppError> {
        self.update(|list| {
            list.retain(|item| !is_duplicate(item, &entry));
            list.insert(0, entry);
            list.truncate(self.max_entries);
        })
    }

    pub fn retain<T: DeserializeOwned + Serialize>(
        &self,
        predicate: impl FnMut(&T) -> bool,
    ) -> Result<(), AppError> {
        self.update(|list| list.retain(predicate))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Barrier, thread};

    #[test]
    fn updates_keep_the_newest_unique_entries_and_preserve_unreadable_data() {
        let dir = tempfile::tempdir().unwrap();
        let store = JsonListStore {
            path: dir.path().join("list.json"),
            max_entries: 2,
            writer: Mutex::new(()),
        };
        for id in [1, 2, 1, 3] {
            store.upsert(id, i32::eq).unwrap();
        }
        assert_eq!(store.list::<i32>().unwrap(), [3, 1]);
        store.retain::<i32>(|id| *id != 3).unwrap();
        assert_eq!(store.list::<i32>().unwrap(), [1]);

        fs::write(&store.path, "invalid").unwrap();
        assert!(store.upsert(4, i32::eq).is_err());
        assert_eq!(fs::read_to_string(&store.path).unwrap(), "invalid");
    }

    #[test]
    fn concurrent_updates_keep_every_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("list.json");
        let store = JsonListStore {
            path,
            max_entries: 16,
            writer: Mutex::new(()),
        };
        let start = Barrier::new(16);
        thread::scope(|scope| {
            for id in 0..16 {
                let (store, start) = (&store, &start);
                scope.spawn(move || {
                    start.wait();
                    store.upsert(id, i32::eq).unwrap();
                });
            }
        });
        let mut entries = store.list::<i32>().unwrap();
        entries.sort_unstable();
        assert_eq!(entries, (0..16).collect::<Vec<_>>());
    }
}
