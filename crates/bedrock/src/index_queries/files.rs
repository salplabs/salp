//! What one file's text says on its own: its parses by other frontends and
//! what is read straight from them. JSON parses are the source database's.
//!
//! A write parks the table. The next reader or clone takes it over and first
//! detaches the slots of the files changed since, copying a page only while a
//! snapshot shares it. Tables sharing a page therefore always hold the same
//! texts, results of replaced ones go as soon as anything is read, and what
//! one branch derives never reaches another.

use super::{
    ActiveContext, CommandAnalysis, EmbeddedCommands, JigsawTemplateView, ParsedDocument,
    TranslationAnalysis,
};
use crate::name_words::NameWords;
use salp_source::{Database, SourceFile};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

const PAGE: usize = 64;

#[derive(Default)]
pub(super) struct Node {
    pub parsed: OnceLock<Box<ParsedDocument>>,
    text: OnceLock<TextAnalysis>,
    /// For a file also read by a second frontend, as in an editor that shows
    /// it in another language.
    other: OnceLock<Box<Node>>,
    pub words: OnceLock<Arc<NameWords>>,
    /// The commands of one definition's schema.
    pub embedded: OnceLock<EmbeddedCommands>,
    pub unscoped: OnceLock<Arc<ActiveContext>>,
    /// Results of the previous text, which this one's may equal.
    pub previous_embedded: Option<EmbeddedCommands>,
    pub previous_unscoped: Option<Arc<ActiveContext>>,
}

/// Most files are read by the one frontend their path names.
enum TextAnalysis {
    Commands(CommandAnalysis),
    Lang(TranslationAnalysis),
    Template(JigsawTemplateView),
}

macro_rules! frontends {
    ($($name:ident: $variant:ident($type:ty);)*) => {
        $(
            pub fn $name(&self, read: impl Fn() -> $type) -> &$type {
                let mut node = self;
                loop {
                    let held = node.text.get_or_init(|| TextAnalysis::$variant(read()));
                    if let TextAnalysis::$variant(analysis) = held {
                        return analysis;
                    }
                    node = node.other.get_or_init(Box::default);
                }
            }
        )*
    };
}

impl Node {
    frontends! {
        commands: Commands(CommandAnalysis);
        lang: Lang(TranslationAnalysis);
        template: Template(JigsawTemplateView);
    }

    /// The slot of a later text: empty unless something may carry over.
    fn succeed(&self) -> OnceLock<Arc<Self>> {
        let embedded = self.embedded.get().or(self.previous_embedded.as_ref());
        let unscoped = self.unscoped.get().or(self.previous_unscoped.as_ref());
        if embedded.is_none() && unscoped.is_none() {
            return OnceLock::new();
        }
        OnceLock::from(Arc::new(Self {
            previous_embedded: embedded.cloned(),
            previous_unscoped: unscoped.cloned(),
            ..Self::default()
        }))
    }
}

#[derive(Clone)]
struct Page([OnceLock<Arc<Node>>; PAGE]);

impl Default for Page {
    fn default() -> Self {
        Self([const { OnceLock::new() }; PAGE])
    }
}

type Pages = Arc<Vec<OnceLock<Arc<Page>>>>;

#[derive(Default)]
pub(super) struct FileTable {
    /// Holds results of the database's current texts only.
    current: OnceLock<Pages>,
    /// The table before the writes since, and the generation it was for.
    parked: Mutex<(Pages, u64)>,
}

impl FileTable {
    /// Prepare for a write, `generation` being the one before it.
    pub fn park(&mut self, generation: u64) {
        if let Some(pages) = self.current.take() {
            *self
                .parked
                .get_mut()
                .unwrap_or_else(PoisonError::into_inner) = (pages, generation);
        }
    }

    fn pages(&self, db: &Database) -> &Pages {
        self.current.get_or_init(|| {
            let mut parked = self.parked.lock().unwrap_or_else(PoisonError::into_inner);
            let (mut pages, generation) = std::mem::take(&mut *parked);
            let len = db.len().div_ceil(PAGE);
            if pages.len() < len {
                Arc::make_mut(&mut pages).resize_with(len, OnceLock::new);
            }
            for file in db.changed_since(generation) {
                // An empty slot must part from a snapshot's too: whichever
                // reads first would fill it with its own text's results. That
                // also holds for one two branches each added a file at.
                let page = Arc::make_mut(&mut pages)[file.index() / PAGE].get_mut();
                let Some(page) = page.map(Arc::make_mut) else {
                    continue;
                };
                let slot = &mut page.0[file.index() % PAGE];
                if let Some(node) = slot.get() {
                    *slot = node.succeed();
                }
            }
            pages
        })
    }

    /// The table for a clone of `db`.
    pub fn share(&self, db: &Database) -> Self {
        Self {
            current: OnceLock::from(Arc::clone(self.pages(db))),
            parked: Mutex::default(),
        }
    }

    /// The results for the text `file` has in `db`.
    pub fn node(&self, db: &Database, file: SourceFile) -> &Node {
        let page = self.pages(db)[file.index() / PAGE].get_or_init(Arc::default);
        page.0[file.index() % PAGE].get_or_init(Arc::default)
    }
}
