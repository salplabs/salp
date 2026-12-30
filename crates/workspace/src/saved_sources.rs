//! Sharing a snapshot must not turn the next save into a copy of the
//! entire project. The directory owns one handle per ordered page. A write
//! to a held snapshot copies the directory and only the touched page.
use crate::SourceContent;
use camino::Utf8Path;
use salp_fs::{canonical_path_str, PathKey, PathStr};
use std::collections::BTreeMap;
use std::sync::Arc;

type Page = BTreeMap<PathKey, SourceContent>;
const PAGE_SIZE: usize = 256;

#[derive(Clone, Debug, Default)]
pub(crate) struct SavedSources {
    pages: Vec<Arc<Page>>,
    len: usize,
}

impl SavedSources {
    /// An already assembled, immutable build snapshot needs no splitting.
    pub fn frozen(map: Page) -> Self {
        if map.is_empty() {
            return Self::default();
        }
        Self {
            len: map.len(),
            pages: vec![Arc::new(map)],
        }
    }

    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn iter(&self) -> impl Iterator<Item = (&PathKey, &SourceContent)> {
        self.pages.iter().flat_map(|page| page.iter())
    }

    pub fn keys(&self) -> impl Iterator<Item = &PathKey> {
        self.iter().map(|(key, _)| key)
    }

    // Pages are nonempty and disjoint. The last page also receives appends.
    fn page(&self, key: &PathStr) -> usize {
        self.pages
            .partition_point(|p| p.last_key_value().unwrap().0.as_path_str() < key)
            .min(self.pages.len().saturating_sub(1))
    }

    pub fn get_path(&self, path: &Utf8Path) -> Option<&SourceContent> {
        let path = canonical_path_str(path.as_str());
        let key = PathStr::new(&path);
        self.pages.get(self.page(key))?.get(key)
    }

    pub fn contains_path(&self, path: &Utf8Path) -> bool {
        self.get_path(path).is_some()
    }

    pub fn insert(&mut self, key: PathKey, value: SourceContent) {
        let i = self.page(key.as_path_str());
        if self.pages.is_empty() {
            self.pages.push(Arc::default());
        }
        let page = Arc::make_mut(&mut self.pages[i]);
        if page.insert(key, value).is_none() {
            self.len += 1;
            if page.len() > PAGE_SIZE {
                let pivot = page.keys().nth(PAGE_SIZE / 2).unwrap().clone();
                let next = page.split_off(&pivot);
                self.pages.insert(i + 1, Arc::new(next));
            }
        }
    }

    pub fn remove_path(&mut self, path: &Utf8Path) {
        let path = canonical_path_str(path.as_str());
        let key = PathStr::new(&path);
        let i = self.page(key);
        let Some(page) = self.pages.get_mut(i) else {
            return;
        };
        if Arc::make_mut(page).remove(key).is_some() {
            self.len -= 1;
            if page.is_empty() {
                self.pages.remove(i);
            }
        }
    }

    pub fn retain(&mut self, keep: impl Fn(&PathKey) -> bool) {
        self.pages.retain_mut(|page| {
            if page.keys().all(&keep) {
                return true;
            }
            let old = page.len();
            Arc::make_mut(page).retain(|key, _| keep(key));
            self.len -= old - page.len();
            !page.is_empty()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saves_split_only_changed_pages_and_preserve_path_order() {
        let mut files = SavedSources::default();
        let mut expected = Page::new();
        for i in 0..2000 {
            let path = PathKey::new(format!("BP/{:04}.json", (i * 919) % 2000));
            files.insert(path.clone(), "old".into());
            expected.insert(path, "old".into());
        }
        assert!(files.iter().eq(expected.iter()));
        let before = files.clone();
        files.insert("BP/1000.json".into(), "new".into());
        assert_eq!(
            files
                .pages
                .iter()
                .zip(&before.pages)
                .filter(|(a, b)| !Arc::ptr_eq(a, b))
                .count(),
            1
        );
        assert_eq!(
            before.get_path("BP/1000.json".into()).unwrap().text(),
            Some("old")
        );
        assert_eq!(
            files.get_path("BP/1000.json".into()).unwrap().text(),
            Some("new")
        );
        for i in 0..1500 {
            let path = PathKey::new(format!("BP/{i:04}.json"));
            files.remove_path(&path);
            expected.remove(&path);
        }
        files.retain(|p| p.starts_with("BP") && p.as_str().ends_with("3.json"));
        expected.retain(|p, _| p.as_str().ends_with("3.json"));
        assert!(files.iter().eq(expected.iter()));
        assert_eq!(files.len(), expected.len());
        files.retain(|_| false);
        assert!(files.is_empty());
        assert!(files.get_path("BP/1000.json".into()).is_none());
    }
}
