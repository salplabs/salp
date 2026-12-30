//! A column few rows of a table have a value in.

/// Values by key, in key order. An empty column allocates nothing.
#[derive(Debug, Clone)]
pub(crate) struct Sparse<K, V>(Vec<(K, Option<V>)>);

impl<K, V> Default for Sparse<K, V> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<K: Copy + Ord, V> Sparse<K, V> {
    fn find(&self, key: K) -> Result<usize, usize> {
        self.0.binary_search_by_key(&key, |row| row.0)
    }

    /// The value of `key`, as the column of a full table would hold it. Never
    /// `Some(None)`.
    pub fn get(&self, key: K) -> Option<&Option<V>> {
        Some(&self.0[self.find(key).ok()?].1)
    }

    pub fn set(&mut self, key: K, value: Option<V>) {
        match (self.find(key), value) {
            (Ok(at), None) => drop(self.0.remove(at)),
            (Ok(at), value) => self.0[at].1 = value,
            (Err(_), None) => {}
            (Err(at), value) => self.0.insert(at, (key, value)),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}
