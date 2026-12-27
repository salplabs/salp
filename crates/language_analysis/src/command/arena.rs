//! Storage of syntax nodes: preorder, dense ids, shared chunks.

use std::ops::{Index, Range};
use std::sync::Arc;

use salp_syntax::Idx;
use smallvec::SmallVec;

use super::{NodeId, SyntaxNode};

/// Nodes per chunk. Fixed-size chunks never move the nodes of a growing arena,
/// which would leave holes in WASM's non-shrinking linear memory, and let a
/// reparse share those before its edit with the previous revision.
pub(super) const CHUNK: usize = 512;

/// Every chunk but the last has [`CHUNK`] nodes. Most commands need only one.
type Chunks = SmallVec<[Arc<[SyntaxNode]>; 1]>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct NodeArena {
    chunks: Chunks,
    len: usize,
}

impl NodeArena {
    pub(super) fn len(&self) -> usize {
        self.len
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = &SyntaxNode> {
        self.chunks.iter().flat_map(|chunk| chunk.iter())
    }

    /// The nodes of `range` as contiguous slices, chunk by chunk.
    pub(super) fn slices(&self, mut range: Range<usize>) -> impl Iterator<Item = &[SyntaxNode]> {
        std::iter::from_fn(move || {
            if range.is_empty() {
                return None;
            }
            let chunk = &self.chunks[range.start / CHUNK];
            let offset = range.start % CHUNK;
            let slice = &chunk[offset..chunk.len().min(offset + range.len())];
            range.start += slice.len();
            Some(slice)
        })
    }

    /// The first child is the node after its parent, and a child's sibling is
    /// where its subtree ends.
    pub(super) fn children(&self, parent: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        let past = self[parent.index()].past as usize;
        let mut next = parent.index() + 1;
        std::iter::from_fn(move || {
            let id = next;
            (id < past).then(|| {
                next = self[id].past as usize;
                NodeId::new(id)
            })
        })
    }

    /// The first node starting at or after `offset`: nodes are in source order.
    pub(super) fn starting_at(&self, offset: usize) -> usize {
        let before = |node: &SyntaxNode| (node.span.start as usize) < offset;
        let chunk = self
            .chunks
            .partition_point(|chunk| chunk.last().is_some_and(before));
        let within = self
            .chunks
            .get(chunk)
            .map_or(0, |nodes| nodes.partition_point(before));
        (chunk * CHUNK + within).min(self.len)
    }
}

impl Index<usize> for NodeArena {
    type Output = SyntaxNode;
    #[inline]
    fn index(&self, index: usize) -> &SyntaxNode {
        &self.chunks[index / CHUNK][index % CHUNK]
    }
}

/// An arena under construction. Nodes are filled in within one reusable buffer
/// and move to a chunk of their own size once it is full.
pub(super) struct NodeBuilder {
    chunks: Chunks,
    buffer: Vec<SyntaxNode>,
    /// The index of the first node in `buffer`.
    base: usize,
}

impl NodeBuilder {
    pub(super) fn new(mut buffer: Vec<SyntaxNode>) -> Self {
        buffer.clear();
        buffer.reserve(CHUNK);
        Self {
            chunks: Chunks::new(),
            buffer,
            base: 0,
        }
    }

    /// Continue the first `len` nodes of `arena`, sharing their full chunks.
    pub(super) fn resume(buffer: Vec<SyntaxNode>, arena: &NodeArena, len: usize) -> Self {
        let mut builder = Self::new(buffer);
        let needed = &arena.chunks[..len.div_ceil(CHUNK)];
        builder.chunks.extend(needed.iter().cloned());
        builder.base = needed.len() * CHUNK;
        builder.truncate(len);
        builder
    }

    /// The index of the next node.
    #[inline]
    pub(super) fn len(&self) -> usize {
        self.base + self.buffer.len()
    }

    #[inline(always)]
    pub(super) fn push(&mut self, node: SyntaxNode) {
        if self.buffer.len() == CHUNK {
            self.flush();
        }
        self.buffer.push(node);
    }

    /// Append the nodes of `arena` from index `from` on, each passed through
    /// `map`.
    pub(super) fn append(
        &mut self,
        arena: &NodeArena,
        mut from: usize,
        map: impl Fn(SyntaxNode) -> SyntaxNode,
    ) {
        while from < arena.len {
            if self.buffer.len() == CHUNK {
                self.flush();
            }
            let len = (arena.len - from).min(CHUNK - self.buffer.len());
            for nodes in arena.slices(from..from + len) {
                self.buffer.extend(nodes.iter().map(|node| map(*node)));
            }
            from += len;
        }
    }

    #[inline(never)]
    fn flush(&mut self) {
        self.chunks.push(Arc::from(&self.buffer[..]));
        self.base += self.buffer.len();
        self.buffer.clear();
    }

    /// Drop every node from index `len` on.
    #[inline]
    pub(super) fn truncate(&mut self, len: usize) {
        if len < self.base {
            self.base = len / CHUNK * CHUNK;
            self.buffer.clear();
            self.buffer
                .extend_from_slice(&self.chunks[len / CHUNK][..len % CHUNK]);
            self.chunks.truncate(len / CHUNK);
        } else {
            self.buffer.truncate(len - self.base);
        }
    }

    #[inline(always)]
    pub(super) fn node_mut(&mut self, id: NodeId) -> &mut SyntaxNode {
        let index = id.index();
        if index >= self.base {
            &mut self.buffer[index - self.base]
        } else {
            self.stored_mut(index)
        }
    }

    #[cold]
    fn stored_mut(&mut self, index: usize) -> &mut SyntaxNode {
        // Only the root can be in a chunk that is shared with another arena.
        &mut Arc::make_mut(&mut self.chunks[index / CHUNK])[index % CHUNK]
    }

    /// The arena, and the buffer for the next one.
    pub(super) fn finish(mut self) -> (NodeArena, Vec<SyntaxNode>) {
        let len = self.len();
        if !self.buffer.is_empty() {
            self.flush();
        }
        let arena = NodeArena {
            chunks: self.chunks,
            len,
        };
        (arena, self.buffer)
    }
}
