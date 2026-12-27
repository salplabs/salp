//! JSON diagnostics and JSON Pointer utilities.

mod error;
mod pointer;

pub use error::{JsonDiagnostic, JsonDiagnosticSeverity, JsonParseError};
pub(crate) use pointer::push_pointer_segment;
pub use pointer::{
    decode_pointer_segment, decode_pointer_segment_cow, escape_pointer_segment,
    escape_pointer_segment_cow, json_pointer_range, json_pointer_range_with_tokens,
};
