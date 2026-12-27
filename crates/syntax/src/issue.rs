use crate::Span;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Severity {
    Error,
    Warning,
}

/// A language's issue vocabulary. Messages are static so recording an issue
/// never allocates; presentation layers format context from the source span.
pub trait IssueKind: Copy + Eq + std::fmt::Debug {
    fn code(self) -> &'static str;
    fn message(self) -> &'static str;
    fn help(self) -> Option<&'static str> {
        None
    }
    fn severity(self) -> Severity {
        Severity::Error
    }
}

/// A recovered syntax issue: what went wrong, and where.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Issue<K: IssueKind> {
    pub kind: K,
    pub span: Span,
}

impl<K: IssueKind> Issue<K> {
    #[inline]
    pub const fn new(kind: K, span: Span) -> Self {
        Self { kind, span }
    }

    pub fn code(&self) -> &'static str {
        self.kind.code()
    }

    pub fn message(&self) -> &'static str {
        self.kind.message()
    }

    pub fn help(&self) -> Option<&'static str> {
        self.kind.help()
    }

    pub fn severity(&self) -> Severity {
        self.kind.severity()
    }
}
