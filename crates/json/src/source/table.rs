//! Immutable token storage. A run ends at each edited token, whose end
//! follows the next run. Thus insertions at a boundary do not move the
//! previous token. Undo removes the boundary; no revision chain survives.
use super::JsonSourceToken;
use std::{borrow::Cow, sync::Arc};

#[derive(Debug)]
pub struct JsonTokens {
    base: Arc<Vec<JsonSourceToken>>,
    // (token whose width changed, cumulative byte displacement after it)
    runs: Vec<(usize, usize)>,
}

impl JsonTokens {
    pub(super) fn new(tokens: Vec<JsonSourceToken>) -> Self {
        Self {
            base: Arc::new(tokens),
            runs: Vec::new(),
        }
    }

    pub(super) fn resized(&self, at: usize, delta: usize) -> Self {
        let i = self.runs.partition_point(|&(end, _)| end < at);
        let before = if i == 0 { 0 } else { self.runs[i - 1].1 };
        let existing = self.runs.get(i).filter(|r| r.0 == at);
        let after = existing.map_or(before, |r| r.1).wrapping_add(delta);
        let mut runs = Vec::with_capacity(self.runs.len() + usize::from(existing.is_none()));
        runs.extend_from_slice(&self.runs[..i]);
        if before != after {
            runs.push((at, after));
        }
        runs.extend(
            self.runs[i + usize::from(existing.is_some())..]
                .iter()
                .map(|&(i, d)| (i, d.wrapping_add(delta))),
        );
        Self {
            base: Arc::clone(&self.base),
            runs,
        }
    }

    /// The tokens after the text at `replaced`, which starts and ends with a
    /// token, became one holding `inner` (positioned from its start) and
    /// `delta` bytes longer. One pass, also when displacements are pending.
    pub(crate) fn spliced(
        &self,
        replaced: std::ops::Range<usize>,
        inner: &[JsonSourceToken],
        delta: isize,
    ) -> Vec<JsonSourceToken> {
        let first = self.partition_point(|token| token.range.start < replaced.start);
        let last = self.partition_point(|token| token.range.start < replaced.end);
        let moved = |mut token: JsonSourceToken, by: usize| {
            token.range.start = token.range.start.wrapping_add(by);
            token.range.end = token.range.end.wrapping_add(by);
            token
        };
        let mut tokens = Vec::with_capacity(first + inner.len() + self.len() - last);
        tokens.extend((0..first).map(|i| self.at(i)));
        tokens.extend(inner.iter().map(|t| moved(t.clone(), replaced.start)));
        tokens.extend((last..self.len()).map(|i| moved(self.at(i), delta as usize)));
        tokens
    }

    /// Width edits preserve token kinds and ordinals. Structural walks never
    /// need to apply displacements or reconstruct the absolute ranges.
    pub(super) fn structure(&self) -> &[JsonSourceToken] {
        &self.base
    }

    pub fn len(&self) -> usize {
        self.base.len()
    }
    pub fn is_empty(&self) -> bool {
        self.base.is_empty()
    }

    #[inline]
    pub fn at(&self, index: usize) -> JsonSourceToken {
        let mut token = self.base[index].clone();
        if !self.runs.is_empty() {
            let i = self.runs.partition_point(|&(end, _)| end < index);
            let start = if i == 0 { 0 } else { self.runs[i - 1].1 };
            let end = self
                .runs
                .get(i)
                .filter(|r| r.0 == index)
                .map_or(start, |r| r.1);
            token.range.start = token.range.start.wrapping_add(start);
            token.range.end = token.range.end.wrapping_add(end);
        }
        token
    }
    pub fn index_start(&self, offset: usize) -> Option<usize> {
        let i = self.partition_point(|t| t.range.start < offset);
        (self.get(i)?.range.start == offset).then_some(i)
    }
    pub fn get(&self, index: usize) -> Option<JsonSourceToken> {
        (index < self.len()).then(|| self.at(index))
    }
    pub fn iter(
        &self,
    ) -> impl DoubleEndedIterator<Item = JsonSourceToken> + ExactSizeIterator + '_ {
        (0..self.len()).map(|i| self.at(i))
    }
    pub fn partition_point(&self, mut pred: impl FnMut(&JsonSourceToken) -> bool) -> usize {
        if self.runs.is_empty() {
            return self.base.partition_point(pred);
        }
        let (mut lo, mut hi) = (0, self.len());
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if pred(&self.at(mid)) {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        lo
    }
    /// Explicit conversion for whole-document operations that require a slice.
    pub fn absolute(&self) -> Cow<'_, [JsonSourceToken]> {
        if self.runs.is_empty() {
            Cow::Borrowed(&self.base)
        } else {
            Cow::Owned(self.iter().collect())
        }
    }
}
impl PartialEq for JsonTokens {
    fn eq(&self, other: &Self) -> bool {
        self.iter().eq(other.iter())
    }
}
impl PartialEq<Vec<JsonSourceToken>> for &JsonTokens {
    fn eq(&self, other: &Vec<JsonSourceToken>) -> bool {
        self.iter().eq(other.iter().cloned())
    }
}
