//! Canonical byte-span findings shared by lint and protocol adapters.
use salp_bedrock_catalog::{BedrockSchemaFix, UndeclaredName};
pub use salp_text::Severity;
use salp_text::SourceDiagnostic;
use std::ops::Range;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindingEdit {
    pub range: Range<usize>,
    pub new_text: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindingFix {
    pub title: String,
    pub edits: Vec<FindingEdit>,
}

/// Schema and embedded-language context stays typed until LSP serialization.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FindingContext {
    pub pointer: Option<String>,
    pub path: Option<String>,
    pub definition: Option<String>,
    pub subcode: Option<String>,
    pub syntax_code: Option<String>,
    pub transformer: Option<String>,
    pub schema_fixes: Vec<BedrockSchemaFix>,
    pub accepts_string: bool,
    /// A name nothing defines, for the quick fix that declares it.
    pub undeclared: Option<UndeclaredName>,
}

/// A related location retains the source revision its byte range describes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindingRelated {
    pub uri: String,
    pub source: salp_revision::Revision,
    pub range: Range<usize>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Finding {
    pub rule: String,
    pub severity: Severity,
    pub message: String,
    pub help: Option<String>,
    pub range: Range<usize>,
    pub fixes: Vec<FindingFix>,
    pub code: Option<String>,
    pub source: Option<String>,
    pub context: FindingContext,
    pub related: Vec<FindingRelated>,
}
impl From<SourceDiagnostic> for Finding {
    fn from(value: SourceDiagnostic) -> Self {
        Self {
            severity: value.severity,
            message: value.message,
            help: value.help,
            range: value.range,
            code: value.code,
            source: value.source,
            context: FindingContext {
                undeclared: value
                    .undeclared
                    .map(|(list, name)| UndeclaredName { list, name }),
                ..Default::default()
            },
            ..Default::default()
        }
    }
}
#[derive(Debug, Clone)]
pub struct FileFindings {
    pub path: String,
    /// Exact source revision the byte spans refer to.
    pub source: salp_revision::Revision,
    pub findings: Vec<Finding>,
}
