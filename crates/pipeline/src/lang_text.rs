//! Lang module text as shared segments.
//!
//! A lang module is its source plus whatever `@import` appended. Each part is
//! a shared `Arc<str>`: the loaded file keeps the source input's allocation,
//! an import appends its dependency's segments by reference, and the text is
//! joined once, when encoded or read whole. Mutation clones the segment list,
//! never the text.

use std::borrow::Cow;
use std::sync::{Arc, LazyLock};

static NEWLINE: LazyLock<Arc<str>> = LazyLock::new(|| Arc::from("\n"));

#[derive(Debug, Clone, Default)]
pub struct LangText {
    segments: Vec<Arc<str>>,
}

impl LangText {
    pub fn shared(text: Arc<str>) -> Self {
        Self {
            segments: vec![text],
        }
    }

    pub fn segments(&self) -> &[Arc<str>] {
        &self.segments
    }

    pub fn len(&self) -> usize {
        self.segments.iter().map(|segment| segment.len()).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.segments.iter().all(|segment| segment.is_empty())
    }

    pub fn ends_with(&self, suffix: char) -> bool {
        self.segments
            .iter()
            .rev()
            .find(|segment| !segment.is_empty())
            .is_some_and(|segment| segment.ends_with(suffix))
    }

    /// The whole text: borrowed when it is one segment, joined otherwise.
    pub fn to_text(&self) -> Cow<'_, str> {
        match self.segments.as_slice() {
            [] => Cow::Borrowed(""),
            [single] => Cow::Borrowed(single),
            segments => {
                let mut text = String::with_capacity(self.len());
                segments.iter().for_each(|segment| text.push_str(segment));
                Cow::Owned(text)
            }
        }
    }

    pub fn push_str(&mut self, text: &str) {
        self.push_shared(Arc::from(text));
    }

    pub fn push_shared(&mut self, text: Arc<str>) {
        if !text.is_empty() {
            self.segments.push(text);
        }
    }

    pub fn push_newline(&mut self) {
        self.segments.push(Arc::clone(&NEWLINE));
    }

    /// Append another text by reference to its segments.
    pub fn extend(&mut self, other: &Self) {
        self.segments.extend(other.segments.iter().cloned());
    }
}

impl From<String> for LangText {
    fn from(text: String) -> Self {
        Self::shared(text.into())
    }
}

impl PartialEq for LangText {
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.to_text() == other.to_text()
    }
}
impl Eq for LangText {}

impl PartialEq<str> for LangText {
    fn eq(&self, other: &str) -> bool {
        self.len() == other.len() && self.to_text() == other
    }
}
