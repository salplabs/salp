//! Line diff: Myers' algorithm over numbered lines, with Git's limits for very
//! different files. It makes the same choices as the `similar` crate's
//! `Algorithm::Myers`, which the tests compare it with, so merges and printed
//! diffs don't depend on which of them ran.

use std::ops::Range;

use salp_syntax::FastMap;

/// One replaced stretch: lines of the base, and the lines a side has instead.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Hunk {
    pub(crate) base: Range<usize>,
    pub(crate) side: Range<usize>,
}

/// Numbers lines so that equal lines, and only those, have equal numbers.
#[derive(Default)]
pub(crate) struct LineIds<'text>(FastMap<&'text str, u32>);

impl<'text> LineIds<'text> {
    pub(crate) fn number(&mut self, lines: &[&'text str]) -> Vec<u32> {
        lines
            .iter()
            .map(|line| {
                let next = self.0.len() as u32;
                *self.0.entry(line).or_insert(next)
            })
            .collect()
    }
}

/// Shorter sides are compared as they are.
const REDUCE_MIN_LINES: usize = 512;
/// How far a line inserted at an edge is looked for.
const EDGE_PROBE: usize = 8;
/// Lines looked at on each side of a frequent line.
const FREQUENT_WINDOW: usize = 100;
/// A side of at most this many lines is matched exactly against a long one.
const EXACT_MAX_SHORT: usize = 64;
const EXACT_MIN_LONG: usize = 512;
const EXACT_MAX_CELLS: usize = 64_000_000;
/// Lines that must match behind an insertion of up to `ANCHOR_MAX_SKIP` lines.
const ANCHOR_MIN_LINES: usize = 96;
const ANCHOR_MAX_SKIP: usize = 4;
/// Edits after which a good split is taken instead of the best one, and the
/// least number after which any split is.
const PATIENCE: usize = 256;
/// Equal lines in a row that make a split good.
const GOOD_SNAKE: usize = 20;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tag {
    Equal,
    Delete,
    Insert,
}

/// Equal lines at `old` and `new`, or lines only one side has.
#[derive(Clone, Copy)]
struct Op {
    tag: Tag,
    old: u32,
    new: u32,
    len: u32,
}

impl Op {
    fn new(tag: Tag, old: usize, new: usize, len: usize) -> Self {
        let [old, new, len] = [old, new, len].map(|value| value as u32);
        Self { tag, old, new, len }
    }

    fn old(self) -> Range<usize> {
        let len = if self.tag == Tag::Insert { 0 } else { self.len };
        self.old as usize..(self.old + len) as usize
    }

    fn new_lines(self) -> Range<usize> {
        let len = if self.tag == Tag::Delete { 0 } else { self.len };
        self.new as usize..(self.new + len) as usize
    }

    fn forward(&mut self, lines: u32) {
        self.old += lines;
        self.new += lines;
    }

    fn back(&mut self, lines: u32) {
        self.old -= lines;
        self.new -= lines;
    }
}

fn common_prefix(a: &[u32], b: &[u32]) -> usize {
    a.iter().zip(b).take_while(|(a, b)| a == b).count()
}

fn common_suffix(a: &[u32], b: &[u32]) -> usize {
    let pairs = a.iter().rev().zip(b.iter().rev());
    pairs.take_while(|(a, b)| a == b).count()
}

/// What turns `old` into `new`, in order. Hunks never touch each other.
pub(crate) fn diff(old: &[u32], new: &[u32]) -> Vec<Hunk> {
    let prefix = common_prefix(old, new);
    let suffix = common_suffix(&old[prefix..], &new[prefix..]);
    let (old_mid, new_mid) = (prefix..old.len() - suffix, prefix..new.len() - suffix);
    let mut ops = Vec::new();
    if prefix > 0 {
        ops.push(Op::new(Tag::Equal, 0, 0, prefix));
    }
    match reduce(&old[old_mid.clone()], &new[new_mid.clone()]) {
        Some([(old_ids, old_at), (new_ids, new_at)]) => {
            let mut search = Search::new(&old_ids, &new_ids, Vec::new());
            search.run(0..old_ids.len(), 0..new_ids.len(), true);
            // Only the equal lines count: what was left out belongs to the
            // changes between them.
            let (mut old_done, mut new_done) = (prefix, prefix);
            let mut gap = |ops: &mut Vec<Op>, old: usize, new: usize| {
                if old_done < old {
                    ops.push(Op::new(Tag::Delete, old_done, new_done, old - old_done));
                }
                if new_done < new {
                    ops.push(Op::new(Tag::Insert, old, new_done, new - new_done));
                }
                let adjacent = (old_done, new_done) == (old, new);
                (old_done, new_done) = (old + 1, new + 1);
                adjacent
            };
            for op in search.ops.iter().filter(|op| op.tag == Tag::Equal) {
                for (index, (old, new)) in op.old().zip(op.new_lines()).enumerate() {
                    let (old, new) = (prefix + old_at[old], prefix + new_at[new]);
                    let adjacent = gap(&mut ops, old, new);
                    match ops.last_mut() {
                        Some(run) if adjacent && index > 0 => run.len += 1,
                        _ => ops.push(Op::new(Tag::Equal, old, new, 1)),
                    }
                }
            }
            gap(&mut ops, old_mid.end, new_mid.end);
        }
        None => {
            let mut search = Search::new(old, new, ops);
            search.run(old_mid.clone(), new_mid.clone(), true);
            ops = search.ops;
        }
    }
    if suffix > 0 {
        ops.push(Op::new(Tag::Equal, old_mid.end, new_mid.end, suffix));
    }
    let ops = slide(slide(ops, Tag::Delete, old, new), Tag::Insert, old, new);

    let mut hunks = Vec::new();
    let (mut old_done, mut new_done) = (0, 0);
    let end = Op::new(Tag::Equal, old.len(), new.len(), 0);
    let equal = ops.into_iter().filter(|op| op.tag == Tag::Equal);
    for op in equal.chain([end]) {
        let (base, side) = (old_done..op.old as usize, new_done..op.new as usize);
        if !base.is_empty() || !side.is_empty() {
            hunks.push(Hunk { base, side });
        }
        (old_done, new_done) = (op.old().end, op.new_lines().end);
    }
    hunks
}

/// Without the lines that would only mislead the search: those the other side
/// does not have, and frequent ones among them. Each side gets its remaining
/// lines and where they were. `None` when all lines stay.
fn reduce(old: &[u32], new: &[u32]) -> Option<[(Vec<u32>, Vec<usize>); 2]> {
    if old.len() < REDUCE_MIN_LINES || new.len() < REDUCE_MIN_LINES {
        return None;
    }
    // Lines were only inserted or removed near an edge.
    let (old_last, new_last) = (old.len() - 1, new.len() - 1);
    if (0..=EDGE_PROBE).any(|skip| {
        new[skip] == old[0]
            || new[0] == old[skip]
            || new[new_last - skip] == old[old_last]
            || new[new_last] == old[old_last - skip]
    }) {
        return None;
    }
    let ids = old.iter().chain(new).max().map_or(0, |&id| id as usize + 1);
    let mut counts = vec![[0u32; 2]; ids];
    for (side, lines) in [old, new].into_iter().enumerate() {
        for &id in lines {
            counts[id as usize][side] += 1;
        }
    }
    let sides = [(old, 1), (new, 0)].map(|(lines, other)| {
        let frequent = lines.len().isqrt().min(1024) as u32;
        let kinds = lines
            .iter()
            .map(|&id| match counts[id as usize][other] {
                0 => Kind::Unmatched,
                count if count < frequent => Kind::Matched,
                _ => Kind::Frequent,
            })
            .collect::<Vec<_>>();
        let kept = (0..lines.len())
            .filter(|&at| match kinds[at] {
                Kind::Unmatched => false,
                Kind::Matched => true,
                Kind::Frequent => !misleading(&kinds, at),
            })
            .collect::<Vec<_>>();
        (kept.iter().map(|&at| lines[at]).collect::<Vec<_>>(), kept)
    });
    let all = sides[0].0.len() == old.len() && sides[1].0.len() == new.len();
    (!all).then_some(sides)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Unmatched,
    Matched,
    Frequent,
}

/// Whether the frequent line `at` stands between mostly unmatched ones.
fn misleading(kinds: &[Kind], at: usize) -> bool {
    let count = |kinds: &mut dyn Iterator<Item = &Kind>| {
        let (mut unmatched, mut frequent) = (0, 0);
        for kind in kinds.take(FREQUENT_WINDOW) {
            match kind {
                Kind::Unmatched => unmatched += 1,
                Kind::Frequent => frequent += 1,
                Kind::Matched => break,
            }
        }
        (unmatched, frequent)
    };
    let (before, frequent_before) = count(&mut kinds[..at].iter().rev());
    if before == 0 {
        return false;
    }
    let (after, frequent_after) = count(&mut kinds[at + 1..].iter());
    after != 0 && (frequent_before + frequent_after + 1) * 3 < before + after
}

/// Where to cut a range in two, and which parts may be cut by the limits again.
struct Split {
    old: usize,
    new: usize,
    limited: [bool; 2],
}

struct Search<'a> {
    old: &'a [u32],
    new: &'a [u32],
    ops: Vec<Op>,
    /// How far each diagonal got: from the start, then from the end.
    reach: Vec<i32>,
}

impl<'a> Search<'a> {
    fn new(old: &'a [u32], new: &'a [u32], ops: Vec<Op>) -> Self {
        let reach = Vec::new();
        Self {
            old,
            new,
            ops,
            reach,
        }
    }

    fn push(&mut self, tag: Tag, old: usize, new: usize, len: usize) {
        if len > 0 {
            self.ops.push(Op::new(tag, old, new, len));
        }
    }

    /// Append the operations between two ranges. `limited` allows a split that
    /// is not the best one.
    fn run(&mut self, mut old: Range<usize>, mut new: Range<usize>, limited: bool) {
        let prefix = common_prefix(&self.old[old.clone()], &self.new[new.clone()]);
        self.push(Tag::Equal, old.start, new.start, prefix);
        old.start += prefix;
        new.start += prefix;
        let suffix = common_suffix(&self.old[old.clone()], &self.new[new.clone()]);
        old.end -= suffix;
        new.end -= suffix;
        let end = (old.end, new.end);
        while self.anchor(&mut old, &mut new) {}

        if old.is_empty() || new.is_empty() {
            self.push(Tag::Delete, old.start, new.start, old.len());
            self.push(Tag::Insert, old.start, new.start, new.len());
        } else if !self.exact(&old, &new) {
            match self.split(&old, &new, limited) {
                Some(split) => {
                    let [left, right] = split.limited;
                    self.run(old.start..split.old, new.start..split.new, left);
                    self.run(split.old..old.end, split.new..new.end, right);
                }
                None => {
                    self.push(Tag::Delete, old.start, new.start, old.len());
                    self.push(Tag::Insert, old.start, new.start, new.len());
                }
            }
        }
        self.push(Tag::Equal, end.0, end.1, suffix);
    }

    /// Take a few lines only the much longer side has when a long equal run
    /// follows them.
    fn anchor(&mut self, old: &mut Range<usize>, new: &mut Range<usize>) -> bool {
        let (short, long) = (old.len().min(new.len()), old.len().max(new.len()));
        if short <= ANCHOR_MIN_LINES || long < short * 2 {
            return false;
        }
        let inserted = new.len() > old.len();
        let mut best = (0, 0);
        for skip in 1..=ANCHOR_MAX_SKIP {
            let (a, b) = if inserted { (0, skip) } else { (skip, 0) };
            let common = common_prefix(
                &self.old[old.start + a..old.end],
                &self.new[new.start + b..new.end],
            );
            if common >= ANCHOR_MIN_LINES && common > best.1 {
                best = (skip, common);
                if common >= ANCHOR_MIN_LINES * 8 {
                    break;
                }
            }
        }
        let (skip, common) = best;
        if common == 0 {
            return false;
        }
        if inserted {
            self.push(Tag::Insert, old.start, new.start, skip);
            new.start += skip;
        } else {
            self.push(Tag::Delete, old.start, new.start, skip);
            old.start += skip;
        }
        self.push(Tag::Equal, old.start, new.start, common);
        old.start += common;
        new.start += common;
        true
    }

    /// The longest common subsequence of a few lines and many, if they are that.
    fn exact(&mut self, old: &Range<usize>, new: &Range<usize>) -> bool {
        let (short, long) = (old.len().min(new.len()), old.len().max(new.len()));
        if short > EXACT_MAX_SHORT || long < EXACT_MIN_LONG || short * long > EXACT_MAX_CELLS {
            return false;
        }
        let old_short = old.len() <= new.len();
        let (rows, columns) = if old_short {
            (&self.old[old.clone()], &self.new[new.clone()])
        } else {
            (&self.new[new.clone()], &self.old[old.clone()])
        };
        // Per column a bit for each row: nothing is lost by skipping the row.
        let mut skip_row = vec![0u64; long];
        // The common lines below each row, right of the column at hand.
        let mut common = [0u8; EXACT_MAX_SHORT + 1];
        for (column, bits) in columns.iter().zip(&mut skip_row).rev() {
            let mut diagonal = 0;
            for row in (0..short).rev() {
                let (right, below) = (common[row], common[row + 1]);
                *bits |= u64::from(below >= right) << row;
                common[row] = if rows[row] == *column {
                    diagonal + 1
                } else {
                    below.max(right)
                };
                diagonal = right;
            }
        }
        let (only_row, only_column) = if old_short {
            (Tag::Delete, Tag::Insert)
        } else {
            (Tag::Insert, Tag::Delete)
        };
        let first = self.ops.len();
        let (mut row, mut column) = (0, 0);
        while row < short || column < long {
            let (tag, rows_taken, columns_taken) = if column == long {
                (only_row, short - row, 0)
            } else if row == short {
                (only_column, 0, long - column)
            } else if rows[row] == columns[column] {
                (Tag::Equal, 1, 1)
            } else if skip_row[column] >> row & 1 == 1 {
                (only_row, 1, 0)
            } else {
                (only_column, 0, 1)
            };
            let len = rows_taken.max(columns_taken);
            match self.ops[first..].last_mut() {
                Some(op) if op.tag == tag => op.len += len as u32,
                _ => {
                    let (a, b) = if old_short {
                        (row, column)
                    } else {
                        (column, row)
                    };
                    self.ops
                        .push(Op::new(tag, old.start + a, new.start + b, len));
                }
            }
            row += rows_taken;
            column += columns_taken;
        }
        true
    }

    /// Search from both ends at once until the paths meet (the middle of a
    /// shortest edit script), or until a limit accepts another split.
    fn split(&mut self, old: &Range<usize>, new: &Range<usize>, limited: bool) -> Option<Split> {
        let (a, b) = (&self.old[old.clone()], &self.new[new.clone()]);
        let (n, m) = (a.len() as i32, b.len() as i32);
        let delta = n - m;
        let odd = delta & 1 == 1;
        let rounds = (n + m + 1) / 2 + 1;
        // The first range is the largest, so this allocates once.
        let half = 2 * rounds as usize + 1;
        if self.reach.len() < 2 * half {
            self.reach.resize(2 * half, 0);
        }
        let (ahead, behind) = self.reach.split_at_mut(half);
        let at = |diagonal: i32| (diagonal + rounds) as usize;
        ahead[at(1)] = 0;
        behind[at(1)] = 0;
        let max_cost = ((a.len() + b.len()).isqrt()).max(PATIENCE) as i32;
        let split = |x: i32, y: i32, limited| Split {
            old: old.start + x as usize,
            new: new.start + y as usize,
            limited,
        };

        for d in 0..rounds {
            // The best split with its progress; ties keep the first.
            let mut good: Option<(i32, Split)> = None;
            let mut furthest: [Option<(i32, Split)>; 2] = [None, None];
            let exhausted = limited && d >= max_cost;
            let impatient = limited && d > PATIENCE as i32;
            for backward in [false, true] {
                let (reach, other) = if backward {
                    (&mut *behind, &*ahead)
                } else {
                    (&mut *ahead, &*behind)
                };
                // The part already walked needs no limits; the rest may.
                let limits = [backward, !backward];
                // Distances from the end this direction starts at, as a
                // position from the start.
                let position = |x: i32, y: i32| if backward { (n - x, m - y) } else { (x, y) };
                let mut k = d;
                while k >= -d {
                    let (lower, upper) = (reach[at(k) - 1], reach[at(k) + 1]);
                    let x0 = if k == -d || (k != d && lower < upper) {
                        upper
                    } else {
                        lower + 1
                    };
                    let y0 = x0 - k;
                    let mut snake = 0;
                    if x0 < n && y0 < m {
                        let (x, y) = (x0 as usize, y0 as usize);
                        snake = if backward {
                            common_suffix(&a[..a.len() - x], &b[..b.len() - y])
                        } else {
                            common_prefix(&a[x..], &b[y..])
                        } as i32;
                    }
                    let x = x0 + snake;
                    reach[at(k)] = x;

                    let reached = if backward { d } else { d - 1 };
                    if odd != backward
                        && (k - delta).abs() <= reached
                        && x + other[at(delta - k)] >= n
                    {
                        let (x, y) = if backward {
                            position(x, y0 + snake)
                        } else {
                            (x0, y0)
                        };
                        return Some(split(x, y, [false; 2]));
                    }

                    if exhausted {
                        let (least, most) = (k.max(0), n.min(m + k));
                        if least <= most {
                            let x = x.clamp(least, most);
                            let y = x - k;
                            let best = &mut furthest[usize::from(backward)];
                            if x + y != 0
                                && x + y != n + m
                                && best.as_ref().is_none_or(|(most, _)| x + y > *most)
                            {
                                let (from_x, from_y) = position(x, y);
                                *best = Some((x + y, split(from_x, from_y, limits)));
                            }
                        }
                    }
                    if impatient && snake >= GOOD_SNAKE as i32 {
                        // Forward progress ends where the snake starts on the
                        // new side; `similar` counts it so.
                        let (inside, y, (from_x, from_y)) = if backward {
                            let y = y0 + snake;
                            (x < n && y < m, y, position(x, y))
                        } else {
                            (x < n && x0 + y0 != 0, y0, (x0, y0))
                        };
                        let progress = x + y - k.abs();
                        if inside
                            && progress > 4 * d
                            && good.as_ref().is_none_or(|(most, _)| progress > *most)
                        {
                            good = Some((progress, split(from_x, from_y, limits)));
                        }
                    }
                    k -= 2;
                }
            }
            if let Some((_, split)) = good {
                return Some(split);
            }
            if exhausted {
                let [ahead, behind] = furthest;
                return match (ahead, behind) {
                    (Some(ahead), Some(behind)) if ahead.0 > behind.0 => Some(ahead.1),
                    (ahead, behind) => behind.or(ahead).map(|(_, split)| split),
                };
            }
        }
        None
    }
}

/// Move each run of `tag` up and then down over equal lines, joining the
/// changes it meets.
fn slide(mut after: Vec<Op>, tag: Tag, old: &[u32], new: &[u32]) -> Vec<Op> {
    // The operations before and after the one at hand, both ending next to it.
    after.reverse();
    let mut before: Vec<Op> = Vec::with_capacity(after.len());
    while let Some(mut op) = after.pop() {
        if op.tag == tag {
            op = slide_up(op, &mut before, &mut after, old, new);
            op = slide_down(op, &mut before, &mut after, old, new);
        }
        before.push(op);
    }
    before
}

/// Only an insertion moves for its own sake, a deletion to join another.
fn may_slide(op: Op, ops: &[Op]) -> bool {
    op.tag == Tag::Insert || matches!(ops, [.., beyond, _] if beyond.tag == Tag::Delete)
}

/// The lines `op` changes and the equal lines beside it, on opposite sides.
fn facing(op: Op, equal: Op) -> (Range<usize>, Range<usize>) {
    if op.tag == Tag::Insert {
        (equal.old(), op.new_lines())
    } else {
        (op.old(), equal.new_lines())
    }
}

/// Exchange neighbours `first` and `second` of different kinds.
fn exchange(first: &mut Op, second: &mut Op) {
    let (old, new) = (first.old, first.new);
    let (old_end, new_end) = (second.old().end as u32, second.new_lines().end as u32);
    match second.tag {
        Tag::Insert => second.old = old,
        _ => second.new = new,
    }
    match first.tag {
        Tag::Insert => first.old = old_end,
        _ => first.new = new_end,
    }
}

fn slide_up(mut op: Op, before: &mut Vec<Op>, after: &mut Vec<Op>, old: &[u32], new: &[u32]) -> Op {
    while let Some(&previous) = before.last() {
        if previous.tag == Tag::Equal {
            if !may_slide(op, before) {
                break;
            }
            let (old_lines, new_lines) = facing(op, previous);
            let ends = (old_lines.end, new_lines.end);
            let moved = common_suffix(&old[old_lines], &new[new_lines]);
            if moved == 0 {
                break;
            }
            let lines = moved as u32;
            match after.last_mut() {
                Some(next) if next.tag == Tag::Equal => {
                    next.back(lines);
                    next.len += lines;
                }
                _ => after.push(Op::new(Tag::Equal, ends.0 - moved, ends.1 - moved, moved)),
            }
            op.back(lines);
            shrink(before, lines);
        } else {
            let mut previous = before.pop().expect("an operation before");
            if previous.tag == op.tag {
                previous.len += op.len;
                op = previous;
            } else {
                exchange(&mut previous, &mut op);
                after.push(previous);
            }
        }
    }
    op
}

fn slide_down(
    mut op: Op,
    before: &mut Vec<Op>,
    after: &mut Vec<Op>,
    old: &[u32],
    new: &[u32],
) -> Op {
    while let Some(&next) = after.last() {
        if next.tag == Tag::Equal {
            if !may_slide(op, after) {
                break;
            }
            let (old_lines, new_lines) = facing(op, next);
            let starts = (old_lines.start, new_lines.start);
            let moved = common_prefix(&old[old_lines], &new[new_lines]);
            if moved == 0 {
                break;
            }
            let lines = moved as u32;
            match before.last_mut() {
                Some(previous) if previous.tag == Tag::Equal => previous.len += lines,
                _ => before.push(Op::new(Tag::Equal, starts.0, starts.1, moved)),
            }
            op.forward(lines);
            if let Some(next) = after.last_mut() {
                next.forward(lines);
            }
            shrink(after, lines);
        } else {
            let mut next = after.pop().expect("an operation after");
            if next.tag == op.tag {
                op.len += next.len;
            } else {
                exchange(&mut op, &mut next);
                before.push(next);
            }
        }
    }
    op
}

/// Take `lines` from the last operation, and it when none are left.
fn shrink(ops: &mut Vec<Op>, lines: u32) {
    if let Some(last) = ops.last_mut() {
        last.len -= lines;
        if last.len == 0 {
            ops.pop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use similar::{capture_diff_slices, Algorithm, DiffOp};

    fn reference(old: &[u32], new: &[u32]) -> Vec<Hunk> {
        capture_diff_slices(Algorithm::Myers, old, new)
            .into_iter()
            .filter(|op| !matches!(op, DiffOp::Equal { .. }))
            .map(|op| Hunk {
                base: op.old_range(),
                side: op.new_range(),
            })
            .collect()
    }

    fn check(old: &[u32], new: &[u32], what: &str) {
        for (old, new) in [(old, new), (new, old)] {
            let (ours, theirs) = (diff(old, new), reference(old, new));
            if ours != theirs {
                let at = ours.iter().zip(&theirs).position(|(a, b)| a != b);
                panic!(
                    "{what}: {} and {} lines differ from hunk {at:?}",
                    old.len(),
                    new.len()
                );
            }
        }
    }

    struct Random(u64);

    impl Random {
        fn below(&mut self, end: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 >> 16) as usize % end.max(1)
        }

        fn lines(&mut self, len: usize, kinds: usize) -> Vec<u32> {
            (0..len).map(|_| self.below(kinds) as u32).collect()
        }

        /// `lines` after some removals, insertions, moves and replacements.
        fn edit(&mut self, lines: &[u32], edits: usize, kinds: usize) -> Vec<u32> {
            let mut lines = lines.to_vec();
            for _ in 0..edits {
                let at = self.below(lines.len() + 1);
                let len = self.below(6).min(lines.len() - at);
                let count = self.below(6);
                let inserted = match self.below(3) {
                    0 => {
                        let from = self.below(lines.len());
                        lines[from..(from + count).min(lines.len())].to_vec()
                    }
                    _ => self.lines(count, kinds),
                };
                lines.splice(at..at + len, inserted);
            }
            lines
        }
    }

    #[test]
    fn hunks_are_those_of_similar_for_random_lines() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        for round in 0..6000 {
            let kinds = [2, 3, 8, 40, 1000][round % 5];
            let (a, b) = (random.below(40), random.below(40));
            let (old, new) = (random.lines(a, kinds), random.lines(b, kinds));
            check(&old, &new, "short");
            let edits = random.below(5);
            let new = random.edit(&old, edits, kinds);
            check(&old, &new, "short edit");
        }
        for round in 0..400 {
            let kinds = [2, 5, 30, 300, 5000][round % 5];
            let len = 100 + random.below(1500);
            let old = random.lines(len, kinds);
            let edits = random.below(if round % 2 == 0 { 8 } else { 300 });
            let new = random.edit(&old, edits, kinds);
            check(&old, &new, "long edit");
        }
    }

    /// Inputs that reach each limit and shortcut.
    #[test]
    fn hunks_are_those_of_similar_for_very_different_files() {
        let mut random = Random(42);
        for round in 0..120 {
            let len = 512 + random.below(2500);
            let kinds = [4, 60, 700, 20_000][round % 4];
            let old = random.lines(len, kinds);
            // Unrelated texts, sharing some rare and some frequent lines.
            let other = 512 + random.below(2500);
            let mut new = random.lines(other, kinds);
            check(&old, &new, "unrelated");
            for line in &mut new {
                if random.below(10) != 0 {
                    *line += 1_000_000;
                }
            }
            check(&old, &new, "nearly unrelated");
            let mut frequent = new.clone();
            for line in &mut frequent {
                if random.below(12) == 0 {
                    *line = old[0];
                }
            }
            check(&old, &frequent, "frequent lines");
            // One side has few lines.
            let few = 1 + random.below(70);
            let start = random.below(len - few);
            let short = random.edit(&old[start..start + few], 5, kinds);
            check(&old, &short, "few lines");
            // Most of a long file was inserted in front or behind.
            let mut long = random.lines(random_skip(round), kinds);
            long.extend_from_slice(&old);
            long.extend(random.lines(len + 200, kinds));
            check(&old, &long, "appended");
        }
        for len in [3000, 9000, 40_000] {
            for kinds in [3, 100, len] {
                let (old, new) = (random.lines(len, kinds), random.lines(len, kinds));
                check(&old, &new, "search limit");
            }
            let old = (0..len as u32).collect::<Vec<_>>();
            let new = random.edit(&old, len / 8, len * 2);
            check(&old, &new, "many edits");
        }
    }

    fn random_skip(round: usize) -> usize {
        round % 7
    }

    #[test]
    fn printed_diffs_are_those_of_similar() {
        let mut random = Random(7);
        let endings = ["\n", "\n", "\n", "\r\n", "\r", ""];
        for round in 0..3000 {
            let kinds = [3, 20][round % 2];
            let text = |random: &mut Random, lines: &[u32]| {
                let mut text = String::new();
                for line in lines {
                    text += &format!("line {line}");
                    text += endings[if round % 3 == 0 { random.below(6) } else { 0 }];
                }
                if random.below(4) == 0 {
                    text.pop();
                }
                text
            };
            let len = random.below(80);
            let old = random.lines(len, kinds);
            let edits = random.below(4);
            let new = random.edit(&old, edits, kinds);
            let (old, new) = (text(&mut random, &old), text(&mut random, &new));
            check_text(&old, &new, "random");
        }
        for (old, new) in [
            ("", ""),
            ("", "a"),
            ("a", ""),
            ("a\n", "a"),
            ("\r\r\n", "\n"),
        ] {
            check_text(old, new, "edge");
        }
        // Every version of these files that this checkout has side by side.
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = std::fs::read_dir(folder)
            .unwrap()
            .filter_map(|entry| std::fs::read_to_string(entry.unwrap().path()).ok())
            .collect::<Vec<_>>();
        files.sort();
        for old in &files {
            for new in &files {
                check_text(old, new, "sources");
            }
        }
    }

    fn check_text(old: &str, new: &str, what: &str) {
        let expected = similar::TextDiff::from_lines(old, new)
            .unified_diff()
            .header("a/f", "b/f")
            .to_string();
        assert!(
            crate::unified_diff("f", old, new) == expected,
            "{what}: a printed diff differs"
        );
    }
}
