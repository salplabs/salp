//! Which strings of a JSON document sit at a path some rule names, decided
//! in one pass over the document.
//!
//! A rule set is compiled once, from a graph of path segments (an NFA, which
//! may have cycles for recursive schemas), into a minimal deterministic
//! automaton over object keys and array indices: every state has its own
//! literal edges plus one fallback edge for any other key or index. The
//! result is encoded as flat little-endian arrays, read in place, so a host
//! holds no decoded form. A walk carries one state per container, skips
//! every subtree no rule can match below, and reports each matching string
//! once, in document order, without allocating.
//!
//! Layout (all `u32`, little-endian, after the 4-byte magic):
//!
//! ```text
//! root target
//! label count L, label ends[L], label bytes (padded to 4)
//! state count S, edge count E
//! first edge[S + 1], fallback target[S], first rule[S + 1]
//! edge label[E], edge target[E], rule count R, rule[R]
//! ```
//!
//! A target is `state << FLAG_BITS | flags` of the state it enters, or
//! [`DEAD`]. A state's edges are sorted by label, and labels by their bytes.
//! A state's rules are `rule[first rule[s]..first rule[s + 1]]`, sorted.

use std::cmp::Ordering;
use std::fmt::NumBuffer;
use std::ops::Range;

use crate::{JsonDocument, JsonKind, JsonNode, NodeId};

const MAGIC: &[u8; 4] = b"SPA2";

const FLAG_BITS: u32 = 3;
/// The state accepts: a string here matches its rules.
const HIT: u32 = 1;
/// No key or index leads anywhere from the state.
const LEAF: u32 = 2;
/// Some edge of the state is an array index.
const DIGITS: u32 = 4;
/// No rule matches at or below.
const DEAD: u32 = u32::MAX;

/// The most states (and edges) an automaton may have: a target keeps three
/// flag bits.
const MAX_STATES: usize = (u32::MAX >> FLAG_BITS) as usize;

/// A rule id: what the compiler's caller attaches to accepting paths.
pub type PointerRule = u16;

/// A path graph to compile: states joined by literal segments, wildcard
/// segments (any key or array index) and empty moves.
#[derive(Debug, Default, Clone)]
pub struct PointerNfa {
    states: u32,
    /// The literal segments, one after the other.
    names: String,
    moves: Vec<NfaMove>,
    accepts: Vec<(u32, PointerRule)>,
}

#[derive(Debug, Clone, Copy)]
struct NfaMove {
    from: u32,
    to: u32,
    reads: Reads,
}

/// What a move reads.
#[derive(Debug, Clone, Copy)]
enum Reads {
    /// The segment `names[start..end]`.
    Name {
        start: u32,
        end: u32,
    },
    /// Any segment.
    Any,
    Nothing,
}

impl PointerNfa {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn state(&mut self) -> u32 {
        self.states += 1;
        self.states - 1
    }

    pub fn len(&self) -> usize {
        self.states as usize
    }

    pub fn is_empty(&self) -> bool {
        self.states == 0
    }

    /// `from` reads the decoded key (or array index) `segment` into `to`.
    pub fn literal(&mut self, from: u32, segment: &str, to: u32) {
        let start = self.names.len() as u32;
        self.names.push_str(segment);
        let end = self.names.len() as u32;
        self.add(from, to, Reads::Name { start, end });
    }

    /// `from` reads any key or array index into `to`.
    pub fn wildcard(&mut self, from: u32, to: u32) {
        self.add(from, to, Reads::Any);
    }

    /// `from` is also `to`, reading nothing.
    pub fn empty(&mut self, from: u32, to: u32) {
        self.add(from, to, Reads::Nothing);
    }

    fn add(&mut self, from: u32, to: u32, reads: Reads) {
        self.moves.push(NfaMove { from, to, reads });
    }

    /// A string at `state` matches `rule`.
    pub fn accept(&mut self, state: u32, rule: PointerRule) {
        self.accepts.push((state, rule));
    }

    /// Add `pointer` (RFC 6901, `*` for any key or index) from `start`,
    /// accepting `rule`.
    pub fn pointer(&mut self, start: u32, pointer: &str, rule: PointerRule) {
        let mut at = start;
        for segment in pointer.split('/').skip(1) {
            let next = self.state();
            let segment = crate::decode_pointer_segment_cow(segment);
            if segment == "*" {
                self.wildcard(at, next);
            } else {
                self.literal(at, &segment, next);
            }
            at = next;
        }
        self.accept(at, rule);
    }

    /// The minimal deterministic automaton from `start`. `resolve` turns the
    /// rules of every path that reaches one place into the rules a value
    /// there matches, or explains why they conflict; it sees each distinct
    /// set once.
    pub fn compile(
        &self,
        start: u32,
        mut resolve: impl FnMut(&[PointerRule]) -> Result<Vec<PointerRule>, String>,
    ) -> Result<Vec<u8>, String> {
        let graph = Graph::new(self);
        let dfa = Dfa::determinize(&graph, start)?;
        // By rule set, then for the states without one.
        let mut resolved = Vec::with_capacity(dfa.rule_sets.len() + 1);
        for set in 0..dfa.rule_sets.len() {
            let mut rules = resolve(dfa.rule_sets.of(set))?;
            rules.sort_unstable();
            rules.dedup();
            resolved.push(rules);
        }
        resolved.push(Vec::new());
        Ok(dfa.minimize(&resolved).encode(&graph.labels))
    }

    /// States from which some accepting state is reachable.
    fn live(&self) -> Vec<bool> {
        let sources = Groups::new(
            self.len(),
            self.moves.iter().map(|step| (step.to, step.from)),
        );
        let mut live = vec![false; self.len()];
        let mut stack: Vec<u32> = self.accepts.iter().map(|(state, _)| *state).collect();
        while let Some(state) = stack.pop() {
            if !std::mem::replace(&mut live[state as usize], true) {
                stack.extend(sources.of(state as usize));
            }
        }
        live
    }
}

/// Groups of items in one array: group `g` is `items[first[g]..first[g + 1]]`.
struct Groups<T> {
    first: Vec<u32>,
    items: Vec<T>,
}

impl<T: Copy + Default> Groups<T> {
    /// `items`, each with its group, as `count` groups in item order.
    fn new(count: usize, items: impl Iterator<Item = (u32, T)> + Clone) -> Self {
        let mut first = vec![0u32; count + 1];
        for (group, _) in items.clone() {
            first[group as usize + 1] += 1;
        }
        for group in 0..count {
            first[group + 1] += first[group];
        }
        let mut next = first.clone();
        let mut sorted = vec![T::default(); first[count] as usize];
        for (group, item) in items {
            let at = &mut next[group as usize];
            sorted[*at as usize] = item;
            *at += 1;
        }
        Self {
            first,
            items: sorted,
        }
    }

    fn empty() -> Self {
        Self {
            first: vec![0],
            items: Vec::new(),
        }
    }

    /// End the group of the items pushed since the last one.
    fn close(&mut self) {
        self.first.push(self.items.len() as u32);
    }

    fn len(&self) -> usize {
        self.first.len() - 1
    }

    fn range(&self, group: usize) -> Range<usize> {
        self.first[group] as usize..self.first[group + 1] as usize
    }

    fn of(&self, group: usize) -> &[T] {
        &self.items[self.range(group)]
    }
}

/// Distinct sorted sets of numbers, numbered as they are first seen.
struct Sets<T> {
    sets: Groups<T>,
    /// By greatest number, the sets with it, in their own order: that number
    /// mostly tells a set, so few are compared.
    known: Vec<Vec<u32>>,
}

impl<T: Copy + Default + Ord + Into<u32>> Sets<T> {
    /// Sets of numbers below `limit`.
    fn new(limit: usize) -> Self {
        Self {
            sets: Groups::empty(),
            known: vec![Vec::new(); limit],
        }
    }

    /// The number of `set`, or [`DEAD`] if it is empty.
    fn intern(&mut self, set: &[T]) -> u32 {
        let Some(&greatest) = set.last() else {
            return DEAD;
        };
        let known = &mut self.known[greatest.into() as usize];
        match known.binary_search_by(|id| self.sets.of(*id as usize).cmp(set)) {
            Ok(at) => known[at],
            Err(at) => {
                let id = self.sets.len() as u32;
                self.sets.items.extend_from_slice(set);
                self.sets.close();
                known.insert(at, id);
                id
            }
        }
    }
}

/// The first eight bytes of `name` as a number, with zeros past its end:
/// unequal ones compare like the names.
fn prefix(name: &str) -> u64 {
    let mut bytes = [0; 8];
    for (to, from) in bytes.iter_mut().zip(name.bytes()) {
        *to = from;
    }
    u64::from_be_bytes(bytes)
}

/// The label of a move that reads any segment, after every literal.
const ANY: u32 = u32::MAX - 1;
/// The label of a move that reads nothing, after [`ANY`].
const NOTHING: u32 = u32::MAX;

/// A move by a label to a state, the label in the upper half: moves sort by
/// label, then by state, as plain numbers.
type Move = u64;

fn to_move(label: u32, to: u32) -> Move {
    (u64::from(label) << 32) | u64::from(to)
}

fn label_of(step: Move) -> u32 {
    (step >> 32) as u32
}

fn target_of(step: Move) -> u32 {
    step as u32
}

/// A [`PointerNfa`] with its segments numbered in byte order, without the
/// moves that lead to no rule.
struct Graph<'n> {
    labels: Vec<&'n str>,
    /// By state, its moves, sorted.
    moves: Groups<Move>,
    accepts: Groups<PointerRule>,
    live: Vec<bool>,
}

impl<'n> Graph<'n> {
    fn new(nfa: &'n PointerNfa) -> Self {
        // The first eight bytes decide most comparisons.
        let mut names: Vec<(u64, &str, u32)> = nfa
            .moves
            .iter()
            .enumerate()
            .filter_map(|(at, step)| match step.reads {
                Reads::Name { start, end } => {
                    let name = &nfa.names[start as usize..end as usize];
                    Some((prefix(name), name, at as u32))
                }
                _ => None,
            })
            .collect();
        names.sort_unstable();
        let mut labels: Vec<&str> = Vec::new();
        let mut labels_of = vec![0u32; nfa.moves.len()];
        for (_, name, at) in names {
            if labels.last() != Some(&name) {
                labels.push(name);
            }
            labels_of[at as usize] = labels.len() as u32 - 1;
        }
        let live = nfa.live();
        let kept = nfa
            .moves
            .iter()
            .zip(&labels_of)
            .filter(|(step, _)| live[step.to as usize])
            .map(|(step, &label)| {
                let label = match step.reads {
                    Reads::Name { .. } => label,
                    Reads::Any => ANY,
                    Reads::Nothing => NOTHING,
                };
                (step.from, to_move(label, step.to))
            });
        let mut moves = Groups::new(nfa.len(), kept);
        for state in 0..nfa.len() {
            let range = moves.range(state);
            moves.items[range].sort_unstable();
        }
        Self {
            labels,
            moves,
            accepts: Groups::new(nfa.len(), nfa.accepts.iter().copied()),
            live,
        }
    }
}

/// The sets of graph states that are the states of a [`Dfa`].
struct Subsets<'g> {
    graph: &'g Graph<'g>,
    sets: Sets<u32>,
    /// The graph states to enter.
    pending: Vec<u32>,
    entered: Vec<u32>,
    /// By graph state, the last [`enter`](Self::enter) that found it.
    seen: Vec<u32>,
    round: u32,
    /// The distinct `pending`, and by each the state it became: a shared
    /// schema is entered from every place that uses it.
    starts: Sets<u32>,
    of_start: Vec<u32>,
}

impl Subsets<'_> {
    /// The state of everything `pending` reaches by empty moves, or [`DEAD`].
    fn enter(&mut self) -> Result<u32, String> {
        if self.pending.is_empty() {
            return Ok(DEAD);
        }
        self.pending.sort_unstable();
        self.pending.dedup();
        let start = self.starts.intern(&self.pending);
        if let Some(&known) = self.of_start.get(start as usize) {
            self.pending.clear();
            return Ok(known);
        }
        self.entered.clear();
        self.round += 1;
        while let Some(state) = self.pending.pop() {
            if std::mem::replace(&mut self.seen[state as usize], self.round) == self.round {
                continue;
            }
            self.entered.push(state);
            let moves = self.graph.moves.of(state as usize).iter().rev();
            let empty = moves.take_while(|step| label_of(**step) == NOTHING);
            self.pending.extend(empty.map(|step| target_of(*step)));
        }
        self.entered.sort_unstable();
        let id = self.sets.intern(&self.entered);
        if id as usize >= MAX_STATES {
            return Err("the pointer automaton has too many states".into());
        }
        self.of_start.push(id);
        Ok(id)
    }
}

/// A deterministic automaton before encoding. A state it leads to may be
/// [`DEAD`].
struct Dfa {
    root: u32,
    /// By state, its edges, sorted.
    edges: Groups<Move>,
    fallback: Vec<u32>,
    /// By state, its set of rules, or [`DEAD`] for none.
    accept: Vec<u32>,
    rule_sets: Groups<PointerRule>,
}

impl Dfa {
    fn determinize(graph: &Graph<'_>, start: u32) -> Result<Self, String> {
        let highest = graph.accepts.items.iter().max();
        let mut rule_sets = Sets::new(highest.map_or(0, |&rule| usize::from(rule) + 1));
        let mut subsets = Subsets {
            graph,
            sets: Sets::new(graph.live.len()),
            pending: Vec::new(),
            entered: Vec::new(),
            seen: vec![0; graph.live.len()],
            round: 0,
            starts: Sets::new(graph.live.len()),
            of_start: Vec::new(),
        };
        if graph.live[start as usize] {
            subsets.pending.push(start);
        }
        let root = subsets.enter()?;
        let mut edges = Groups::empty();
        let mut fallback = Vec::new();
        let mut accept = Vec::new();
        let mut literal: Vec<Move> = Vec::new();
        let mut wildcard: Vec<u32> = Vec::new();
        let mut rules: Vec<PointerRule> = Vec::new();
        let mut state = 0;
        while state < subsets.sets.sets.len() {
            literal.clear();
            wildcard.clear();
            rules.clear();
            let members = subsets.sets.sets.of(state);
            for &member in members {
                let moves = graph.moves.of(member as usize);
                let (names, rest) =
                    moves.split_at(moves.partition_point(|step| label_of(*step) < ANY));
                literal.extend_from_slice(names);
                let any = rest.iter().take_while(|step| label_of(**step) == ANY);
                wildcard.extend(any.map(|step| target_of(*step)));
                rules.extend_from_slice(graph.accepts.of(member as usize));
            }
            // One member's moves are sorted already.
            if members.len() > 1 {
                literal.sort_unstable();
            }
            rules.sort_unstable();
            rules.dedup();
            accept.push(rule_sets.intern(&rules));
            subsets.pending.extend_from_slice(&wildcard);
            fallback.push(subsets.enter()?);
            for moves in literal.chunk_by(|a, b| label_of(*a) == label_of(*b)) {
                // A wildcard matches the literal key too.
                let targets = moves.iter().map(|step| target_of(*step));
                subsets.pending.extend(targets);
                subsets.pending.extend_from_slice(&wildcard);
                let to = subsets.enter()?;
                edges.items.push(to_move(label_of(moves[0]), to));
            }
            edges.close();
            state += 1;
        }
        Ok(Self {
            root,
            edges,
            fallback,
            accept,
            rule_sets: rule_sets.sets,
        })
    }

    /// Merge equivalent states and number them from the root in visiting
    /// order, so equal rule sets encode equally. `resolved` holds the rules of
    /// each rule set, then those of states without one.
    fn minimize<'r>(&self, resolved: &'r [Vec<PointerRule>]) -> Minimal<'r> {
        let highest = resolved.iter().filter_map(|rules| rules.last()).max();
        let mut kinds = Sets::new(highest.map_or(0, |&rule| usize::from(rule) + 1));
        let kind_of: Vec<u32> = resolved.iter().map(|rules| kinds.intern(rules)).collect();
        let no_rules = resolved.len() - 1;
        let set = |state: usize| (self.accept[state] as usize).min(no_rules);
        // No rules at all are the last kind.
        let last = kinds.sets.len() as u32;
        let classes = Classes::refine(self, last as usize + 1, |state| {
            kind_of[set(state)].min(last)
        });
        let mut numbers = Numbers {
            classes: &classes,
            number: vec![DEAD; self.fallback.len()],
            visited: Vec::new(),
        };
        let mut minimal = Minimal {
            root: numbers.of(self.root),
            edges: Groups::empty(),
            fallback: Vec::new(),
            rules: Vec::new(),
        };
        let mut next = 0;
        while let Some(&state) = numbers.visited.get(next) {
            let state = state as usize;
            let fallback = numbers.of(self.fallback[state]);
            minimal.fallback.push(fallback);
            for &edge in self.edges.of(state) {
                let to = numbers.of(target_of(edge));
                // An edge that leads where the fallback does is dropped.
                if to != fallback {
                    minimal.edges.items.push(to_move(label_of(edge), to));
                }
            }
            minimal.edges.close();
            minimal.rules.push(&resolved[set(state)]);
            next += 1;
        }
        minimal
    }

    /// Compare the class `state` falls back to and its edges that lead to
    /// another one: states of one class are equivalent if these are equal.
    fn compare(&self, classes: &Classes, a: u32, b: u32) -> Ordering {
        let fallback = classes.of(self.fallback[a as usize]);
        fallback
            .cmp(&classes.of(self.fallback[b as usize]))
            .then_with(|| {
                let own = |state: u32| {
                    let edges = self.edges.of(state as usize).iter();
                    edges
                        .map(|edge| to_move(label_of(*edge), classes.of(target_of(*edge))))
                        .filter(|edge| target_of(*edge) != fallback)
                };
                own(a).cmp(own(b))
            })
    }
}

/// The states in classes nothing tells apart so far.
struct Classes {
    /// The states, those of a class side by side.
    order: Vec<u32>,
    /// By state, where its class starts in `order`, which names the class.
    class: Vec<u32>,
    /// By class, where it ends.
    end: Vec<u32>,
}

impl Classes {
    /// Split the classes of equal `kind` until the states of each are
    /// equivalent (Moore's partition refinement).
    fn refine(dfa: &Dfa, kinds: usize, kind: impl Fn(usize) -> u32) -> Self {
        let count = dfa.fallback.len();
        let by_kind = Groups::new(kinds, (0..count).map(|state| (kind(state), state as u32)));
        let mut classes = Self {
            class: (0..count)
                .map(|state| by_kind.first[kind(state) as usize])
                .collect(),
            end: vec![0; count],
            order: by_kind.items,
        };
        for range in by_kind.first.windows(2) {
            if range[0] < range[1] {
                classes.end[range[0] as usize] = range[1];
            }
        }
        let mut members: Vec<u32> = Vec::new();
        let mut changed = true;
        while changed {
            changed = false;
            let mut start = 0;
            while start < count {
                let end = classes.end[start] as usize;
                let (first, rest) = classes.order[start..end].split_first().expect("a class");
                let equal = |state: &u32| dfa.compare(&classes, *first, *state).is_eq();
                if !rest.iter().all(equal) {
                    changed = true;
                    members.clear();
                    members.extend_from_slice(&classes.order[start..end]);
                    members.sort_unstable_by(|a, b| dfa.compare(&classes, *a, *b));
                    classes.order[start..end].copy_from_slice(&members);
                    let splits: Vec<usize> = members
                        .chunk_by(|a, b| dfa.compare(&classes, *a, *b).is_eq())
                        .map(<[u32]>::len)
                        .collect();
                    let mut from = start;
                    for len in splits {
                        classes.end[from] = (from + len) as u32;
                        for &state in &classes.order[from..from + len] {
                            classes.class[state as usize] = from as u32;
                        }
                        from += len;
                    }
                }
                start = end;
            }
        }
        classes
    }

    /// The class of `state`, which may be [`DEAD`].
    #[inline]
    fn of(&self, state: u32) -> u32 {
        // Every state is below `DEAD`.
        self.class.get(state as usize).copied().unwrap_or(DEAD)
    }
}

/// The classes numbered as they are reached.
struct Numbers<'c> {
    classes: &'c Classes,
    /// By class, its number, or [`DEAD`].
    number: Vec<u32>,
    /// By number, the class's first reached state.
    visited: Vec<u32>,
}

impl Numbers<'_> {
    fn of(&mut self, state: u32) -> u32 {
        if state == DEAD {
            return DEAD;
        }
        let number = &mut self.number[self.classes.of(state) as usize];
        if *number == DEAD {
            *number = self.visited.len() as u32;
            self.visited.push(state);
        }
        *number
    }
}

/// The automaton to encode. A state it leads to may be [`DEAD`].
struct Minimal<'r> {
    root: u32,
    /// By state, its edges, sorted.
    edges: Groups<Move>,
    fallback: Vec<u32>,
    rules: Vec<&'r [PointerRule]>,
}

/// Whether `segment` is how an array index is written: what an index
/// segment can equal.
fn is_index(segment: &str) -> bool {
    !segment.is_empty()
        && segment.bytes().all(|byte| byte.is_ascii_digit())
        && (segment == "0" || !segment.starts_with('0'))
}

fn push_words(bytes: &mut Vec<u8>, words: impl IntoIterator<Item = u32>) {
    bytes.extend(words.into_iter().flat_map(u32::to_le_bytes));
}

impl Minimal<'_> {
    /// `names` are the labels the edges number, not all of which are used.
    fn encode(&self, names: &[&str]) -> Vec<u8> {
        let mut used = vec![false; names.len()];
        for edge in &self.edges.items {
            used[label_of(*edge) as usize] = true;
        }
        let mut label_ids = vec![0u32; names.len()];
        let mut index = vec![false; names.len()];
        let mut ends: Vec<u32> = Vec::new();
        let mut text = String::new();
        for (label, name) in names.iter().enumerate().filter(|(label, _)| used[*label]) {
            label_ids[label] = ends.len() as u32;
            index[label] = is_index(name);
            text.push_str(name);
            ends.push(text.len() as u32);
        }
        let states = self.fallback.len();
        let targets: Vec<u32> = (0..states)
            .map(|state| {
                let edges = self.edges.of(state);
                let mut target = (state as u32) << FLAG_BITS;
                if !self.rules[state].is_empty() {
                    target |= HIT;
                }
                if edges.is_empty() && self.fallback[state] == DEAD {
                    target |= LEAF;
                }
                if edges.iter().any(|edge| index[label_of(*edge) as usize]) {
                    target |= DIGITS;
                }
                target
            })
            .collect();
        // Every state is below `DEAD`.
        let target = |state: u32| targets.get(state as usize).copied().unwrap_or(DEAD);
        let rules: usize = self.rules.iter().map(|rules| rules.len()).sum();
        let edges = &self.edges.items;
        let words = 7 + ends.len() + 3 * states + 2 * edges.len() + rules;
        let mut bytes = Vec::with_capacity(4 + 4 * words + text.len().next_multiple_of(4));
        bytes.extend(MAGIC);
        push_words(&mut bytes, [target(self.root), ends.len() as u32]);
        push_words(&mut bytes, ends);
        bytes.extend(text.as_bytes());
        bytes.resize(bytes.len().next_multiple_of(4), 0);
        push_words(&mut bytes, [states as u32, edges.len() as u32]);
        push_words(&mut bytes, self.edges.first.iter().copied());
        push_words(&mut bytes, self.fallback.iter().map(|to| target(*to)));
        let mut end = 0;
        let ends = self.rules.iter().map(|rules| {
            end += rules.len() as u32;
            end
        });
        push_words(&mut bytes, std::iter::once(0).chain(ends));
        let label_ids = edges.iter().map(|edge| label_ids[label_of(*edge) as usize]);
        push_words(&mut bytes, label_ids);
        push_words(
            &mut bytes,
            edges.iter().map(|edge| target(target_of(*edge))),
        );
        push_words(&mut bytes, [rules as u32]);
        let rules = self.rules.iter().copied().flatten();
        push_words(&mut bytes, rules.map(|rule| u32::from(*rule)));
        bytes
    }
}

/// The automaton matching `patterns` (RFC 6901 pointers, `*` for any key or
/// index), all with rule 0.
pub fn compile_pointers<S: AsRef<str>>(patterns: &[S]) -> Vec<u8> {
    let mut nfa = PointerNfa::new();
    let start = nfa.state();
    for pattern in patterns {
        nfa.pointer(start, pattern.as_ref(), 0);
    }
    nfa.compile(start, |_| Ok(vec![0]))
        .expect("pointer patterns compile")
}

/// Where a walk is: the state entered, with its flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PointerState(u32);

impl PointerState {
    /// Matches nothing, here or below.
    pub const DEAD: Self = Self(DEAD);

    /// No rule matches here or below.
    pub fn is_dead(self) -> bool {
        self.0 == DEAD
    }
    /// A string here matches some rule.
    pub fn is_hit(self) -> bool {
        !self.is_dead() && self.0 & HIT != 0
    }
    /// Nothing below matches.
    pub fn is_leaf(self) -> bool {
        self.is_dead() || self.0 & LEAF != 0
    }
    fn index(self) -> usize {
        (self.0 >> FLAG_BITS) as usize
    }
}

/// The most edges a lookup compares one by one.
const FEW_EDGES: usize = 8;

/// A little-endian `u32`.
type Word = [u8; 4];

/// An encoded automaton, read in place.
#[derive(Debug, Clone, Copy)]
pub struct PointerAutomaton<'a> {
    root: u32,
    label_ends: &'a [Word],
    labels: &'a [u8],
    first_edge: &'a [Word],
    fallback: &'a [Word],
    first_rule: &'a [Word],
    edge_label: &'a [Word],
    edge_target: &'a [Word],
    rules: &'a [Word],
}

/// Word `at` of `words`, or `None` past their end.
#[inline]
fn word(words: &[Word], at: usize) -> Option<u32> {
    words.get(at).map(|word| u32::from_le_bytes(*word))
}

/// The range of group `at`, given where each group starts.
#[inline]
fn range_of(starts: &[Word], at: usize) -> Range<usize> {
    let start = word(starts, at).unwrap_or(0);
    let end = word(starts, at + 1).unwrap_or(0);
    start as usize..end.max(start) as usize
}

/// Whether `words` can be where consecutive ranges start, the last being
/// their `end`.
fn are_ranges(words: &[Word], end: usize) -> bool {
    let starts = || words.iter().map(|word| u32::from_le_bytes(*word) as usize);
    starts().is_sorted() && starts().next_back() == Some(end)
}

impl<'a> PointerAutomaton<'a> {
    /// Read the layout's sections; every later read stays within them, and
    /// a malformed automaton matches less but never panics.
    pub fn new(bytes: &'a [u8]) -> Result<Self, String> {
        let invalid = |what: &str| format!("invalid pointer automaton: {what}");
        let body = bytes
            .strip_prefix(MAGIC.as_slice())
            .ok_or_else(|| invalid("magic"))?;
        let (mut rest, odd) = body.as_chunks::<4>();
        let mut take = |count: usize| -> Result<&'a [Word], String> {
            let (section, after) = rest
                .split_at_checked(count)
                .ok_or_else(|| invalid("truncated"))?;
            rest = after;
            Ok(section)
        };
        let number = |words: &[Word], at: usize| word(words, at).unwrap_or(0) as usize;
        let head = take(2)?;
        let label_ends = take(number(head, 1))?;
        let text_len = label_ends
            .last()
            .map_or(0, |end| u32::from_le_bytes(*end) as usize);
        let labels = &take(text_len.div_ceil(4))?.as_flattened()[..text_len];
        let counts = take(2)?;
        let (states, edges) = (number(counts, 0), number(counts, 1));
        let automaton = Self {
            root: u32::from_le_bytes(head[0]),
            label_ends,
            labels,
            first_edge: take(states.saturating_add(1))?,
            fallback: take(states)?,
            first_rule: take(states.saturating_add(1))?,
            edge_label: take(edges)?,
            edge_target: take(edges)?,
            rules: {
                let count = take(1)?;
                take(number(count, 0))?
            },
        };
        if !rest.is_empty() || !odd.is_empty() {
            return Err(invalid("trailing bytes"));
        }
        Ok(automaton)
    }

    /// Check what [`new`](Self::new) trusts: targets name states with their
    /// own flags, edges and labels are in range and sorted. Bundles run this
    /// when they are built.
    pub fn check(&self) -> Result<(), String> {
        let invalid = |what: &str| Err(format!("invalid pointer automaton: {what}"));
        let states = self.fallback.len();
        if !are_ranges(self.label_ends, self.labels.len()) && !self.label_ends.is_empty() {
            return invalid("label ends");
        }
        let Ok(text) = std::str::from_utf8(self.labels) else {
            return invalid("label text");
        };
        let label_count = self.label_ends.len() as u32;
        for label in 1..label_count {
            let (previous, label) = (self.label_bytes(label - 1), self.label_bytes(label));
            if previous >= label {
                return invalid("label order");
            }
        }
        // A label that splits a character is no text.
        if !(self.label_ends.iter())
            .all(|end| text.is_char_boundary(u32::from_le_bytes(*end) as usize))
        {
            return invalid("label order");
        }
        if word(self.first_rule, 0) != Some(0) || !are_ranges(self.first_rule, self.rules.len()) {
            return invalid("rule ranges");
        }
        for state in 0..states {
            let rules = &self.rules[self.rules_of(state)];
            if !rules.is_sorted_by(|a, b| u32::from_le_bytes(*a) < u32::from_le_bytes(*b)) {
                return invalid("rule order");
            }
            // The greatest is the last.
            if rules
                .last()
                .is_some_and(|rule| PointerRule::try_from(u32::from_le_bytes(*rule)).is_err())
            {
                return invalid("rule id");
            }
        }
        if word(self.first_edge, 0) != Some(0)
            || !are_ranges(self.first_edge, self.edge_label.len())
        {
            return invalid("edge ranges");
        }
        let targets: Vec<u32> = (0..states)
            .map(|state| {
                let mut target = (state as u32) << FLAG_BITS;
                if !self.rules_of(state).is_empty() {
                    target |= HIT;
                }
                let edges = self.edges_of(state);
                if edges.is_empty() && word(self.fallback, state) == Some(DEAD) {
                    target |= LEAF;
                }
                let mut labels = self.edge_label[edges].iter();
                if labels.any(|label| is_index(self.label(u32::from_le_bytes(*label)))) {
                    target |= DIGITS;
                }
                target
            })
            .collect();
        let is_target =
            |to: u32| to == DEAD || targets.get((to >> FLAG_BITS) as usize) == Some(&to);
        if !is_target(self.root) {
            return invalid("root");
        }
        for state in 0..states {
            if !is_target(u32::from_le_bytes(self.fallback[state])) {
                return invalid("fallback");
            }
            let mut previous = None;
            for edge in self.edges_of(state) {
                let label = u32::from_le_bytes(self.edge_label[edge]);
                if label >= label_count || previous >= Some(label) {
                    return invalid("edge labels");
                }
                previous = Some(label);
                if !is_target(u32::from_le_bytes(self.edge_target[edge])) {
                    return invalid("edge target");
                }
            }
        }
        Ok(())
    }

    pub fn root(&self) -> PointerState {
        PointerState(self.root)
    }

    fn label(&self, label: u32) -> &'a str {
        // Checked bundles hold UTF-8 labels; a malformed one matches nothing.
        std::str::from_utf8(self.label_bytes(label)).unwrap_or("")
    }

    /// A label's bytes: byte order is string order, so lookups compare these.
    #[inline]
    fn label_bytes(&self, label: u32) -> &'a [u8] {
        self.labels.get(self.label_range(label)).unwrap_or_default()
    }

    /// Where a label's bytes are. Of a malformed automaton they may be out of
    /// range.
    #[inline]
    fn label_range(&self, label: u32) -> Range<usize> {
        let label = label as usize;
        let start = label.checked_sub(1).map_or(0, |previous| {
            word(self.label_ends, previous).unwrap_or(0) as usize
        });
        let end = word(self.label_ends, label).unwrap_or(0) as usize;
        start..end
    }

    /// Where the rules of `state` are. Of a malformed automaton they may be
    /// out of range.
    #[inline]
    fn rules_of(&self, state: usize) -> Range<usize> {
        range_of(self.first_rule, state)
    }

    /// Where the edges of `state` are, as [`rules_of`](Self::rules_of).
    #[inline]
    fn edges_of(&self, state: usize) -> Range<usize> {
        range_of(self.first_edge, state)
    }

    /// The state after reading the decoded key or index `segment`.
    #[inline]
    pub fn key(&self, from: PointerState, segment: &str) -> PointerState {
        if from.is_leaf() {
            return PointerState(DEAD);
        }
        let state = from.index();
        let edges = self.edges_of(state);
        let labels = self.edge_label.get(edges.clone()).unwrap_or_default();
        let to = match self.find(labels, segment.as_bytes()) {
            Some(at) => word(self.edge_target, edges.start + at),
            None => word(self.fallback, state),
        };
        PointerState(to.unwrap_or(DEAD))
    }

    /// Where `target` is in the sorted `labels`.
    #[inline]
    fn find(&self, labels: &[Word], target: &[u8]) -> Option<usize> {
        let (mut low, mut high) = (0, labels.len());
        while high - low > FEW_EDGES {
            let mid = low.midpoint(high);
            let label = self.label_bytes(u32::from_le_bytes(labels[mid]));
            // The first byte tells many labels apart without a call.
            let order = match (label.first(), target.first()) {
                (Some(a), Some(b)) if a != b => a.cmp(b),
                _ => label.cmp(target),
            };
            match order {
                Ordering::Less => low = mid + 1,
                Ordering::Greater => high = mid,
                Ordering::Equal => return Some(mid),
            }
        }
        // Which half a few are in can't be predicted, but that most have
        // another length can, and lengths are read without the labels.
        let few = labels[low..high].iter();
        let mut few = few.map(|label| self.label_range(u32::from_le_bytes(*label)));
        let is_target = |range: Range<usize>| {
            range.len() == target.len() && self.labels.get(range) == Some(target)
        };
        few.position(is_target).map(|at| low + at)
    }

    /// The state after reading array index `index`. Unless the state names
    /// an index, this reads no label.
    #[inline]
    pub fn index(&self, from: PointerState, index: usize) -> PointerState {
        if from.is_leaf() {
            return PointerState(DEAD);
        }
        if from.0 & DIGITS == 0 {
            return PointerState(word(self.fallback, from.index()).unwrap_or(DEAD));
        }
        self.key(from, index.format_into(&mut NumBuffer::new()))
    }

    /// The rules a value at `state` matches, in rule order.
    #[inline]
    pub fn rules(&self, state: PointerState) -> impl Iterator<Item = PointerRule> + 'a {
        let range = if state.is_hit() {
            self.rules_of(state.index())
        } else {
            0..0
        };
        let rules = self.rules.get(range).unwrap_or_default();
        rules
            .iter()
            .map(|rule| u32::from_le_bytes(*rule) as PointerRule)
    }

    /// The keys and indices `state` names, in byte order: all it reads when it
    /// has no wildcard.
    pub fn labels(&self, state: PointerState) -> impl Iterator<Item = &'a str> + 'a {
        let range = if state.is_leaf() {
            0..0
        } else {
            self.edges_of(state.index())
        };
        let automaton = *self;
        let labels = self.edge_label.get(range).unwrap_or_default();
        labels
            .iter()
            .map(move |label| automaton.label(u32::from_le_bytes(*label)))
    }

    /// Every rule id some state names, sorted, once each.
    pub fn named_rules(&self) -> Vec<PointerRule> {
        let mut rules: Vec<PointerRule> = self
            .rules
            .iter()
            .map(|rule| u32::from_le_bytes(*rule) as PointerRule)
            .collect();
        rules.sort_unstable();
        rules.dedup();
        rules
    }

    /// The rules a string at `path` (decoded segments) matches.
    pub fn match_path<S: AsRef<str>>(&self, path: &[S]) -> impl Iterator<Item = PointerRule> + 'a {
        let mut state = self.root();
        for segment in path {
            state = self.key(state, segment.as_ref());
        }
        self.rules(state)
    }

    /// Every string of `document` some rule matches, in document order, with
    /// its rule and its path. Subtrees no rule reaches are skipped unread.
    pub fn walk<'d>(
        &self,
        document: &'d JsonDocument,
        mut found: impl FnMut(PointerMatch<'_, 'd>),
    ) {
        let Some(root) = document.root() else {
            return;
        };
        let mut path: Vec<PathSegment<'d>> = Vec::new();
        self.visit(root, None, self.root(), true, &mut path, &mut found);
    }

    /// [`walk`](Self::walk) over the members a lookup sees: not those a
    /// later duplicate key shadows, nor keys still missing a value.
    pub fn walk_visible<'d>(
        &self,
        document: &'d JsonDocument,
        mut found: impl FnMut(PointerMatch<'_, 'd>),
    ) {
        let Some(root) = document.root() else {
            return;
        };
        let mut path: Vec<PathSegment<'d>> = Vec::new();
        self.visit(root, None, self.root(), false, &mut path, &mut found);
    }

    fn visit<'d>(
        &self,
        node: JsonNode<'d>,
        parent: Option<NodeId>,
        state: PointerState,
        written: bool,
        path: &mut Vec<PathSegment<'d>>,
        found: &mut impl FnMut(PointerMatch<'_, 'd>),
    ) {
        match node.kind() {
            JsonKind::Object if !state.is_leaf() => {
                let Some(object) = node.as_object() else {
                    return;
                };
                let members = if written {
                    object.written_members()
                } else {
                    object.members()
                };
                for member in members {
                    let key = member.key.as_str();
                    let next = self.key(state, key);
                    if next.is_dead() {
                        continue;
                    }
                    path.push(PathSegment::Key(key));
                    self.visit(member.value, Some(node.id()), next, written, path, found);
                    path.pop();
                }
            }
            JsonKind::Array if !state.is_leaf() => {
                for (index, element) in node.as_array().into_iter().flatten().enumerate() {
                    let next = self.index(state, index);
                    if next.is_dead() {
                        continue;
                    }
                    path.push(PathSegment::Index(index));
                    self.visit(element, Some(node.id()), next, written, path, found);
                    path.pop();
                }
            }
            JsonKind::String if state.is_hit() && !node.is_incomplete() => {
                for rule in self.rules(state) {
                    found(PointerMatch {
                        node,
                        parent,
                        rule,
                        path,
                    });
                }
            }
            _ => {}
        }
    }
}

/// One step of a matched string's path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathSegment<'d> {
    Key(&'d str),
    Index(usize),
}

/// A string a walk matched.
#[derive(Debug, Clone, Copy)]
pub struct PointerMatch<'p, 'd> {
    pub node: JsonNode<'d>,
    /// The object or array holding `node`; `None` for the root.
    pub parent: Option<NodeId>,
    pub rule: PointerRule,
    pub path: &'p [PathSegment<'d>],
}

impl PointerMatch<'_, '_> {
    /// The string's RFC 6901 pointer.
    pub fn pointer(&self) -> String {
        pointer_of(self.path)
    }

    /// The array `node` is an element of, if it is one.
    pub fn array(&self) -> Option<NodeId> {
        self.parent
            .filter(|_| matches!(self.path.last(), Some(PathSegment::Index(_))))
    }
}

impl JsonDocument {
    /// The RFC 6901 pointer of the value `id`, as [`PointerAutomaton::walk`]
    /// spells it. Nodes have no parent links, so this descends from the root
    /// into the child whose subtree holds `id`: O(depth × siblings), for
    /// requests rather than walks. `None` for a key or an id past the end.
    pub fn pointer_of(&self, id: NodeId) -> Option<String> {
        let holds =
            |child: JsonNode<'_>| child.id() <= id && id.0 - child.id().0 < child.subtree_len();
        let mut pointer = String::new();
        let mut node = self.root()?;
        while node.id() != id {
            node = match node.kind() {
                JsonKind::Object => {
                    let member = node
                        .as_object()?
                        .written_members()
                        .find(|member| holds(member.value))?;
                    pointer.push('/');
                    crate::push_pointer_segment(&mut pointer, member.key.as_str());
                    member.value
                }
                JsonKind::Array => {
                    let (index, element) = node
                        .as_array()?
                        .iter()
                        .enumerate()
                        .find(|(_, element)| holds(*element))?;
                    pointer.push('/');
                    pointer.push_str(index.format_into(&mut NumBuffer::new()));
                    element
                }
                _ => return None,
            };
        }
        Some(pointer)
    }
}

/// The RFC 6901 pointer of `path`.
pub fn pointer_of(path: &[PathSegment<'_>]) -> String {
    // Escapes are rare: size for the plain spelling, in one allocation.
    let len = path
        .iter()
        .map(|segment| {
            1 + match segment {
                PathSegment::Key(key) => key.len(),
                PathSegment::Index(index) => index.checked_ilog10().unwrap_or(0) as usize + 1,
            }
        })
        .sum();
    let mut pointer = String::with_capacity(len);
    for segment in path {
        pointer.push('/');
        match segment {
            PathSegment::Key(key) => crate::push_pointer_segment(&mut pointer, key),
            PathSegment::Index(index) => {
                pointer.push_str(index.format_into(&mut NumBuffer::new()));
            }
        }
    }
    pointer
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(patterns: &[(&str, PointerRule)]) -> Vec<u8> {
        let mut nfa = PointerNfa::new();
        let start = nfa.state();
        for (pattern, rule) in patterns {
            nfa.pointer(start, pattern, *rule);
        }
        nfa.compile(start, |rules| Ok(rules.to_vec())).unwrap()
    }

    fn rules(automaton: &PointerAutomaton<'_>, pointer: &str) -> Vec<PointerRule> {
        let path: Vec<String> = pointer
            .split('/')
            .skip(1)
            .map(|segment| crate::decode_pointer_segment_cow(segment).into_owned())
            .collect();
        automaton.match_path(&path).collect()
    }

    #[test]
    fn matches_literals_wildcards_and_escapes_like_the_pattern_set() {
        let patterns = [
            "/minecraft:entity/events/*/run_command/command/*",
            "/minecraft:entity/components/minecraft:*/x",
            "/a~1b/*",
            "/a",
            "/a/b/c",
            "/*/y",
        ];
        let bytes = compile(&patterns.map(|pattern| (pattern, 0)));
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        automaton.check().unwrap();
        // `*` matches exactly one key or index; anything else, itself.
        let matches = |path: &[String]| {
            patterns.iter().any(|pattern| {
                let pattern: Vec<String> = pattern
                    .split('/')
                    .skip(1)
                    .map(|segment| crate::decode_pointer_segment_cow(segment).into_owned())
                    .collect();
                pattern.len() == path.len()
                    && pattern
                        .iter()
                        .zip(path)
                        .all(|(expected, actual)| expected == "*" || expected == actual)
            })
        };
        for pointer in [
            "/minecraft:entity/events/e/run_command/command/0",
            "/minecraft:entity/events/e/run_command/command",
            "/minecraft:entity/components/minecraft:*/x",
            "/minecraft:entity/components/minecraft:health/x",
            "/a/b/c",
            "/a/b",
            "/a",
            "/a/y",
            "/a~1b/0",
            "/q/y",
            "",
        ] {
            let path: Vec<String> = pointer
                .split('/')
                .skip(1)
                .map(|segment| crate::decode_pointer_segment_cow(segment).into_owned())
                .collect();
            assert_eq!(
                !rules(&automaton, pointer).is_empty(),
                matches(&path),
                "{pointer}"
            );
        }
    }

    #[test]
    fn key_lookups_agree_for_any_edge_count() {
        let probes = [
            "", "a", "ab", "abc", "abd", "b", "ba", "z", "0", "10", "é", "éa", "m:", "m:a",
            "m:b.a", "m:b.aa", "m:b.ad", "m:b.b", "m:b.c", "m:b.cc", "m:c", "m:d",
        ];
        let sets: [&[&str]; 6] = [
            &[],
            &["ab"],
            &[""],
            &["", "a", "ab", "abc", "b", "é"],
            &["a", "ab", "abd", "ba", "0", "10", "éa"],
            &[
                "m:a", "m:b.a", "m:b.aa", "m:b.ab", "m:b.ac", "m:b.b", "m:b.ba", "m:b.c", "m:c",
                "", "10", "ab", "éa",
            ],
        ];
        for labels in sets {
            for fallback in [false, true] {
                let mut patterns: Vec<(String, PointerRule)> = labels
                    .iter()
                    .enumerate()
                    .map(|(rule, label)| (format!("/{label}"), rule as PointerRule + 1))
                    .collect();
                if fallback {
                    patterns.push(("/*".to_owned(), 0));
                }
                let patterns: Vec<_> = patterns.iter().map(|(p, r)| (p.as_str(), *r)).collect();
                let bytes = compile(&patterns);
                let automaton = PointerAutomaton::new(&bytes).unwrap();
                automaton.check().unwrap();
                for probe in probes {
                    let mut expected: Vec<PointerRule> = labels
                        .iter()
                        .position(|label| *label == probe)
                        .map(|rule| rule as PointerRule + 1)
                        .into_iter()
                        .collect();
                    if fallback {
                        expected.push(0);
                    }
                    expected.sort_unstable();
                    let mut actual = automaton
                        .rules(automaton.key(automaton.root(), probe))
                        .collect::<Vec<_>>();
                    actual.sort_unstable();
                    assert_eq!(actual, expected, "{labels:?} {fallback} {probe:?}");
                }
            }
        }
    }

    #[test]
    fn cycles_match_at_any_depth_in_few_states() {
        // An event nests events: `/events/*` then any number of
        // `/sequence/*`, each with a `/command`.
        let mut nfa = PointerNfa::new();
        let start = nfa.state();
        let events = nfa.state();
        let event = nfa.state();
        let sequence = nfa.state();
        let command = nfa.state();
        nfa.literal(start, "events", events);
        nfa.wildcard(events, event);
        nfa.literal(event, "sequence", sequence);
        nfa.wildcard(sequence, event);
        nfa.literal(event, "command", command);
        nfa.accept(command, 7);
        let bytes = nfa.compile(start, |rules| Ok(rules.to_vec())).unwrap();
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        automaton.check().unwrap();
        let mut pointer = "/events/e".to_owned();
        for _ in 0..50 {
            assert_eq!(rules(&automaton, &format!("{pointer}/command")), [7]);
            assert!(rules(&automaton, &pointer).is_empty());
            pointer.push_str("/sequence/0");
        }
        assert!(bytes.len() < 200, "{} bytes", bytes.len());
    }

    #[test]
    fn walks_report_matches_in_document_order_and_skip_dead_subtrees() {
        let bytes = compile(&[("/a/*/m", 0), ("/a/*/c", 1), ("/b", 0), ("/l/0", 1)]);
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        let document = JsonDocument::parse(
            r#"{"z":{"m":"no"},"a":[{"m":"x","c":"y","q":"n"},{"c":"z"}],"b":"w","l":["i","j"]}"#,
        );
        let mut found = Vec::new();
        automaton.walk(&document, |hit| {
            assert_eq!(document.pointer_of(hit.node.id()), Some(hit.pointer()));
            assert_eq!(
                hit.array().is_some(),
                matches!(hit.path.last(), Some(PathSegment::Index(_)))
            );
            if let Some(parent) = hit.parent {
                let parent = document.node(parent);
                assert!(parent.id() < hit.node.id());
                assert!(hit.node.id().0 < parent.id().0 + parent.subtree_len());
            }
            found.push((
                hit.pointer(),
                hit.rule,
                hit.node.as_str().unwrap().to_owned(),
            ))
        });
        assert_eq!(
            found,
            [
                ("/a/0/m".to_owned(), 0, "x".to_owned()),
                ("/a/0/c".to_owned(), 1, "y".to_owned()),
                ("/a/1/c".to_owned(), 1, "z".to_owned()),
                ("/b".to_owned(), 0, "w".to_owned()),
                ("/l/0".to_owned(), 1, "i".to_owned()),
            ]
        );
    }

    #[test]
    fn pointers_of_nodes_descend_from_the_root() {
        let document =
            JsonDocument::parse(r#"{"a/b":{"~":[["x"],"y",{"k":1}]},"d":"1","d":"2","e":[]}"#);
        let pointers: Vec<_> = document
            .nodes()
            .map(|node| document.pointer_of(node.id()))
            .collect();
        let values: Vec<_> = pointers.iter().flatten().map(String::as_str).collect();
        // Keys have no pointer; a shadowed duplicate keeps its spelling.
        assert_eq!(
            values,
            [
                "",
                "/a~1b",
                "/a~1b/~0",
                "/a~1b/~0/0",
                "/a~1b/~0/0/0",
                "/a~1b/~0/1",
                "/a~1b/~0/2",
                "/a~1b/~0/2/k",
                "/d",
                "/d",
                "/e"
            ]
        );
        assert_eq!(pointers.len() - values.len(), 6, "one per key");
        assert_eq!(document.pointer_of(NodeId(10_000)), None);
        assert_eq!(JsonDocument::parse("").pointer_of(NodeId::ROOT), None);
    }

    #[test]
    fn two_rules_at_one_place_and_resolution() {
        let bytes = compile(&[("/a", 1), ("/*", 2)]);
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        assert_eq!(rules(&automaton, "/a"), [1, 2]);
        assert_eq!(rules(&automaton, "/b"), [2]);
        let mut nfa = PointerNfa::new();
        let start = nfa.state();
        nfa.pointer(start, "/a", 1);
        nfa.pointer(start, "/a", 2);
        let error = nfa.compile(start, |_| Err("conflict".into())).unwrap_err();
        assert_eq!(error, "conflict");
    }

    #[test]
    fn equivalent_paths_share_states() {
        // `components` and `component_groups/*` lead to the same fields.
        let mut patterns = Vec::new();
        for field in ["a", "b", "c", "d"] {
            patterns.push(format!("/e/components/{field}/x"));
            patterns.push(format!("/e/component_groups/*/{field}/x"));
        }
        let patterns: Vec<(&str, PointerRule)> = patterns.iter().map(|p| (p.as_str(), 0)).collect();
        let bytes = compile(&patterns);
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        // root, e, components, component_groups, field, x.
        assert_eq!(automaton.fallback.len(), 6);
    }

    #[test]
    fn malformed_automata_are_rejected_or_match_less() {
        assert!(PointerAutomaton::new(b"nope").is_err());
        let bytes = compile(&[("/a/b", 0)]);
        assert!(PointerAutomaton::new(&bytes[..bytes.len() - 4]).is_err());
        let mut corrupt = bytes.clone();
        // The last edge's target, before the rule count and the one rule,
        // pointed past every state.
        let at = corrupt.len() - 12;
        corrupt[at..at + 4].copy_from_slice(&(1000u32 << FLAG_BITS).to_le_bytes());
        let automaton = PointerAutomaton::new(&corrupt).unwrap();
        assert!(automaton.check().is_err());
        assert!(rules(&automaton, "/a/b").is_empty());
        // A rule id past the rule ids.
        let mut corrupt = bytes.clone();
        let at = corrupt.len() - 4;
        corrupt[at..].copy_from_slice(&u32::MAX.to_le_bytes());
        let automaton = PointerAutomaton::new(&corrupt).unwrap();
        assert!(automaton.check().is_err());
    }

    #[test]
    fn check_rejects_an_unowned_rule_prefix() {
        let mut bytes = compile(&[("", 3)]);
        PointerAutomaton::new(&bytes).unwrap().check().unwrap();
        // One leaf state. Move its initial rule offset past the only rule
        // and remove the hit flag so the state itself still looks valid.
        bytes[4..8].copy_from_slice(&LEAF.to_le_bytes());
        let first = bytes.len() - 16;
        bytes[first..first + 4].copy_from_slice(&1_u32.to_le_bytes());
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        assert_eq!(automaton.named_rules(), [3]);
        assert_eq!(
            automaton.check().unwrap_err(),
            "invalid pointer automaton: rule ranges"
        );
    }

    #[test]
    fn check_rejects_an_unowned_edge_prefix() {
        let mut bytes = compile(&[("/a/b", 0)]);
        // Skip the first edge, keeping all offsets sorted and in bounds.
        bytes[32..36].copy_from_slice(&1u32.to_le_bytes());
        let error = PointerAutomaton::new(&bytes).unwrap().check().unwrap_err();
        assert_eq!(error, "invalid pointer automaton: edge ranges");
    }

    #[test]
    fn check_reads_no_edge_before_their_ranges_are_known_good() {
        let mut bytes = compile(&[("/a/b", 0)]);
        // After the magic, two words, two label ends, `ab` and two counts:
        // where the root's edges start and end.
        assert_eq!(bytes[32..40], [0, 0, 0, 0, 1, 0, 0, 0]);
        bytes[36..40].copy_from_slice(&1000u32.to_le_bytes());
        let error = PointerAutomaton::new(&bytes).unwrap().check().unwrap_err();
        assert_eq!(error, "invalid pointer automaton: edge ranges");
    }

    #[test]
    fn damaged_automata_never_panic() {
        let bundles = [
            compile(&[("/a/b", 0)]),
            compile(&[("", 3), ("/*/é/0", 1), ("/a/*", 2), ("/a/10", 700)]),
            compile(&["/a/b", "/b", "/c", "/d", "/e", "/f", "/g", "/h", "/i"].map(|at| (at, 1))),
        ];
        let document = JsonDocument::parse(r#"{"a":{"b":"x","10":["y"]},"q":{"é":["z"]}}"#);
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut below = |count: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 32) as usize % count
        };
        let mut rejected = 0;
        for _ in 0..5_000 {
            let mut bytes = bundles[below(bundles.len())].clone();
            let at = below(bytes.len() / 4) * 4;
            match below(3) {
                0 => bytes[at + below(4)] ^= 1 << below(8),
                1 => {
                    let word = [0, 1, 9, 1 << FLAG_BITS, 1 << 30, u32::MAX][below(6)];
                    bytes[at..at + 4].copy_from_slice(&word.to_le_bytes());
                }
                _ => bytes.truncate(at),
            }
            let Ok(automaton) = PointerAutomaton::new(&bytes) else {
                continue;
            };
            rejected += usize::from(automaton.check().is_err());
            automaton.walk(&document, |_| {});
            automaton.named_rules();
            assert!(automaton.labels(automaton.root()).count() <= bytes.len());
        }
        assert!(rejected > 1_000, "{rejected} rejected");
    }

    #[test]
    fn a_place_matches_any_number_of_rules_in_rule_order() {
        let mut nfa = PointerNfa::new();
        let start = nfa.state();
        for rule in [7, 3, 300, 3, 0] {
            nfa.pointer(start, "/a/*", rule);
        }
        nfa.pointer(start, "/a/b", 5);
        let bytes = nfa.compile(start, |rules| Ok(rules.to_vec())).unwrap();
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        automaton.check().unwrap();
        assert_eq!(rules(&automaton, "/a/b"), [0, 3, 5, 7, 300]);
        assert_eq!(rules(&automaton, "/a/c"), [0, 3, 7, 300]);
        assert_eq!(automaton.named_rules(), [0, 3, 5, 7, 300]);
    }

    #[test]
    fn empty_rule_sets_match_nothing() {
        let mut nfa = PointerNfa::new();
        let start = nfa.state();
        let bytes = nfa.compile(start, |rules| Ok(rules.to_vec())).unwrap();
        let automaton = PointerAutomaton::new(&bytes).unwrap();
        automaton.check().unwrap();
        assert!(automaton.root().is_dead());
        let root = compile(&[("", 3)]);
        let automaton = PointerAutomaton::new(&root).unwrap();
        assert_eq!(rules(&automaton, ""), [3]);
        assert!(rules(&automaton, "/a").is_empty());
    }
}
