//! A list for tables that snapshots share.
//!
//! It is cut into pages behind an `Arc` each. A clone copies one pointer per
//! page, and a write under a clone copies one page, however long the list is.

use std::ops::Index;
use std::sync::Arc;

/// Rows per page: few enough to copy on an edit, and enough that a project of
/// a few thousand files has few pages to clone.
const PAGE: usize = 64;

/// A missing row reads as `None`, so a table can be asked for any handle.
#[derive(Debug)]
pub(crate) struct Paged<T>(Vec<Arc<[Option<T>; PAGE]>>);

impl<T> Default for Paged<T> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<T> Clone for Paged<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<T> Index<usize> for Paged<T> {
    type Output = Option<T>;

    fn index(&self, at: usize) -> &Option<T> {
        self.0.get(at / PAGE).map_or(&None, |page| &page[at % PAGE])
    }
}

impl<T: Clone> Paged<T> {
    /// The row at `at` for writing. Copies its page if a clone shares it.
    pub(crate) fn row_mut(&mut self, at: usize) -> &mut Option<T> {
        while self.0.len() <= at / PAGE {
            self.0.push(Arc::new([const { None }; PAGE]));
        }
        &mut Arc::make_mut(&mut self.0[at / PAGE])[at % PAGE]
    }
}

impl<T> Paged<T> {
    /// Whether all rows are `same`. Pages both share are not looked at.
    pub(crate) fn all_same(&self, other: &Self, same: impl Fn(&T, &T) -> bool) -> bool {
        self.0.len() == other.0.len()
            && self.0.iter().zip(&other.0).all(|(a, b)| {
                Arc::ptr_eq(a, b)
                    || a.iter().zip(b.iter()).all(|rows| match rows {
                        (Some(a), Some(b)) => same(a, b),
                        (a, b) => a.is_none() && b.is_none(),
                    })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clone_keeps_its_rows_and_shares_untouched_pages() {
        let mut rows = Paged::default();
        for at in [0, PAGE, 3 * PAGE] {
            *rows.row_mut(at) = Some(at.to_string());
        }
        let before = rows.clone();
        *rows.row_mut(PAGE) = Some("new".into());
        assert_eq!(rows[PAGE].as_deref(), Some("new"));
        assert_eq!(before[PAGE].as_deref(), Some("64"));
        assert!(std::ptr::eq(&rows[3 * PAGE], &before[3 * PAGE]));
        assert!(rows[1].is_none() && rows[1000 * PAGE].is_none());

        assert!(!rows.all_same(&before, |a, b| a == b));
        *rows.row_mut(PAGE) = Some("64".into());
        assert!(rows.all_same(&before, |a, b| a == b));
    }
}
