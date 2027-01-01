//! Pure loading and script compilation, with the results a build session keeps.
//!
//! The project host owns scheduling, filesystem effects and output
//! publication. Results live next to the sources and entry graphs they come
//! from: one load per source and one output per script entry, each replaced
//! when what it read changes.

mod capture;
mod error;
mod modules;
mod script;
mod script_output;

pub(crate) use capture::BuildRecord;
pub use capture::{SourceCapture, SourcesCheckpoint};
pub use error::BuildQueryError;
pub(crate) use modules::{load_text, LoaderOptions};
pub use script::{ScriptCheckpoint, ScriptSession};
