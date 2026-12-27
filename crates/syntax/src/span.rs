use std::ops::Range;

/// Half-open byte range into a source. Two `u32`s keep node records small;
/// documents larger than 4 GiB are rejected by the parsers that build spans.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[repr(C)]
pub struct Span {
    pub start: u32,
    pub end: u32,
}

const _: () = assert!(std::mem::size_of::<Span>() == 8);

impl Span {
    #[inline]
    pub const fn new(start: u32, end: u32) -> Self {
        Self { start, end }
    }

    /// Zero-width span at `offset`, used for EOF and missing-token issues.
    #[inline]
    pub const fn empty(offset: u32) -> Self {
        Self::new(offset, offset)
    }

    /// Span from `usize` offsets. Callers guarantee they fit in `u32`.
    #[inline]
    pub fn from_usize(start: usize, end: usize) -> Self {
        debug_assert!(end <= u32::MAX as usize);
        Self::new(start as u32, end as u32)
    }

    #[inline]
    pub const fn len(self) -> u32 {
        self.end - self.start
    }

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.start == self.end
    }

    /// Whether `offset` lies inside the span, including its end boundary.
    /// Editor queries treat a caret right after a token as touching it.
    #[inline]
    pub const fn touches(self, offset: u32) -> bool {
        self.start <= offset && offset <= self.end
    }

    #[inline]
    pub const fn contains(self, offset: u32) -> bool {
        self.start <= offset && offset < self.end
    }

    #[inline]
    pub const fn covers(self, other: Span) -> bool {
        self.start <= other.start && other.end <= self.end
    }

    #[inline]
    pub const fn shrink(self, by: u32) -> Self {
        Self::new(self.start + by, self.end - by)
    }

    #[inline]
    pub fn range(self) -> Range<usize> {
        self.start as usize..self.end as usize
    }

    #[inline]
    pub fn text(self, source: &str) -> &str {
        &source[self.range()]
    }
}

impl From<Span> for Range<usize> {
    #[inline]
    fn from(span: Span) -> Self {
        span.range()
    }
}
