//! The one Salsa database type every engine runs on.
//!
//! Build, index and language query groups take marker traits (`salp_project`
//! `Db`, `IndexDb`, `salp_analysis` `Db`) that their crates implement for this
//! type, so one storage can hold all of them without any engine depending on
//! another. Engines that attach editor views set [`ParseOptions`] after
//! construction.

use crate::ParseOptions;

#[salsa::db]
#[derive(Clone, Default)]
pub struct Database {
    storage: salsa::Storage<Self>,
}

#[salsa::db]
impl salsa::Database for Database {}

impl Database {
    pub fn new() -> Self {
        Self::default()
    }

    /// A database that reports every Salsa event, for probes counting query
    /// executions. [`Database::new`] installs no callback.
    #[doc(hidden)]
    pub fn with_events(callback: Box<dyn Fn(salsa::Event) + Send + Sync>) -> Self {
        Self {
            storage: salsa::Storage::new(Some(callback)),
        }
    }

    /// Record the editor token stream with each JSON parse, for databases
    /// whose views read tokens (language and index).
    pub fn with_editor_tokens(self) -> Self {
        let _ = ParseOptions::builder(true)
            .durability(crate::PROJECT_DURABILITY)
            .new(&self);
        self
    }
}
