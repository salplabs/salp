//! Dense ids for the keys a scheduler tracks, with each key's state in a
//! slot array.
//!
//! Each key is stored once. Lookups binary-search the ids kept in key order,
//! so iteration follows key order without a second index. A slot whose state
//! goes idle is released: it keeps its place until enough slots are released
//! to compact the order in one pass, and its id then serves the next new key.
//!
//! The order is also a queue: one bit per rank marks a queued key, and a
//! cursor finds the first. Queueing a tracked key never moves another one.
//! New keys wait in a second list that one pass merges into the order.

/// Dense id of a key in one [`Slots`] table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SlotId(u32);

impl SlotId {
    fn index(self) -> usize {
        self.0 as usize
    }
}

/// Per-key state; the default state is idle.
pub(crate) trait Slot: Default {
    fn is_idle(&self) -> bool;
}

#[derive(Debug, Default)]
pub(crate) struct Slots<S> {
    /// Key of each id; empty while the id is free.
    keys: Vec<Box<str>>,
    states: Vec<S>,
    /// Ids in key order: live ones and released ones not yet compacted.
    order: Vec<SlotId>,
    /// [`RELEASED`] and [`QUEUED`] of each id.
    flags: Vec<u8>,
    /// How many ids in `order` are released.
    released_count: usize,
    free: Vec<SlotId>,
    /// The [`QUEUED`] ids by rank in `order`, 64 to a word.
    queue: Vec<u64>,
    /// No word of `queue` before this one has a bit.
    cursor: usize,
    /// How many ids in `order` are queued.
    queued_count: usize,
    /// Queued ids whose keys are not in `order` yet, in key order.
    /// [`Self::settle`] merges them.
    new: Vec<SlotId>,
}

/// The id is released but still in `order`.
const RELEASED: u8 = 1;
/// The id is queued.
const QUEUED: u8 = 2;

impl<S: Slot> Slots<S> {
    fn position(&self, key: &str) -> Result<usize, usize> {
        self.order
            .binary_search_by(|id| (*self.keys[id.index()]).cmp(key))
    }

    pub(crate) fn find(&self, key: &str) -> Option<SlotId> {
        let id = self.order[self.position(key).ok()?];
        (self.flags[id.index()] & RELEASED == 0).then_some(id)
    }

    pub(crate) fn intern(&mut self, key: &str) -> SlotId {
        self.settle();
        match self.position(key) {
            Ok(position) => {
                let id = self.order[position];
                self.revive(id);
                id
            }
            Err(position) => {
                let id = self.allocate(key);
                self.order.insert(position, id);
                if self.queued_count != 0 {
                    self.index_queue();
                }
                id
            }
        }
    }

    /// Queue `key`. A new key gets its place with the next [`Self::settle`].
    /// Returns the id of a key that was tracked already.
    pub(crate) fn queue(&mut self, key: &str) -> Option<SlotId> {
        match self.position(key) {
            Ok(rank) => {
                let id = self.order[rank];
                self.revive(id);
                self.queue_rank(rank);
                Some(id)
            }
            Err(_) => {
                self.queue_new(key);
                None
            }
        }
    }

    /// Queue `keys`, given in ascending order: one walk along the tracked
    /// ids instead of a search per key.
    pub(crate) fn queue_sorted<'k>(&mut self, keys: impl IntoIterator<Item = &'k str>) {
        let mut rank = 0;
        for key in keys {
            while self.order.get(rank).is_some_and(|&id| self.key(id) < key) {
                rank += 1;
            }
            match self.order.get(rank) {
                Some(&id) if self.key(id) == key => {
                    self.revive(id);
                    self.queue_rank(rank);
                }
                _ => self.queue_new(key),
            }
        }
        self.settle();
    }

    fn queue_new(&mut self, key: &str) {
        let rank = self.new.partition_point(|&id| self.key(id) < key);
        if self.new.get(rank).is_none_or(|&id| self.key(id) != key) {
            let id = self.allocate(key);
            self.flags[id.index()] = QUEUED;
            // Moves four bytes for each new key after it, so none while they come in order.
            self.new.insert(rank, id);
        }
    }

    fn queue_rank(&mut self, rank: usize) {
        let flags = &mut self.flags[self.order[rank].index()];
        if *flags & QUEUED == 0 {
            *flags |= QUEUED;
            if self.queue.len() <= rank / 64 {
                self.queue.resize(self.order.len().div_ceil(64), 0);
            }
            self.queue[rank / 64] |= 1 << (rank % 64);
            self.cursor = self.cursor.min(rank / 64);
            self.queued_count += 1;
        }
    }

    /// Queue a tracked id again.
    pub(crate) fn requeue(&mut self, id: SlotId) {
        if !self.is_queued(id) {
            let rank = self.position(self.key(id)).expect("a tracked key");
            self.queue_rank(rank);
        }
    }

    pub(crate) fn unqueue(&mut self, id: SlotId) {
        if self.is_queued(id) {
            let rank = self.position(self.key(id)).expect("a settled key");
            self.take_rank(rank);
        }
    }

    fn take_rank(&mut self, rank: usize) -> SlotId {
        let id = self.order[rank];
        self.flags[id.index()] &= !QUEUED;
        self.queue[rank / 64] &= !(1 << (rank % 64));
        self.queued_count -= 1;
        id
    }

    /// Take the first queued id in key order.
    pub(crate) fn dequeue(&mut self) -> Option<SlotId> {
        self.settle();
        if self.queued_count == 0 {
            return None;
        }
        while self.queue[self.cursor] == 0 {
            self.cursor += 1;
        }
        let bit = self.queue[self.cursor].trailing_zeros() as usize;
        Some(self.take_rank(self.cursor * 64 + bit))
    }

    pub(crate) fn clear_queue(&mut self) {
        self.settle();
        self.queue.fill(0);
        self.queued_count = 0;
        for id in self.order.clone() {
            self.flags[id.index()] &= !QUEUED;
        }
        // One release can compact the order and free ids that are still ahead,
        // so only those still live are released.
        for id in self.ids().collect::<Vec<_>>() {
            self.release(id);
        }
    }

    pub(crate) fn is_queued(&self, id: SlotId) -> bool {
        self.flags[id.index()] & QUEUED != 0
    }

    pub(crate) fn has_queued(&self) -> bool {
        self.queued_count != 0 || !self.new.is_empty()
    }

    /// Merge the new keys into the order.
    pub(crate) fn settle(&mut self) {
        if self.new.is_empty() {
            return;
        }
        let Self {
            keys, order, new, ..
        } = self;
        let tracked = std::mem::take(order);
        order.reserve_exact(tracked.len() + new.len());
        let mut rest = tracked.as_slice();
        for id in new.drain(..) {
            let key = &keys[id.index()];
            // Few new keys skip most of the order, many skip little of it.
            let mut bound = 1;
            while bound < rest.len() && keys[rest[bound - 1].index()] < *key {
                bound *= 2;
            }
            let low = bound / 2;
            let high = bound.min(rest.len());
            let before = low + rest[low..high].partition_point(|id| keys[id.index()] < *key);
            let (skipped, after) = rest.split_at(before);
            order.extend_from_slice(skipped);
            order.push(id);
            rest = after;
        }
        order.extend_from_slice(rest);
        self.index_queue();
    }

    /// Set the queue's bits again after ranks moved.
    fn index_queue(&mut self) {
        self.queue.clear();
        self.queue.resize(self.order.len().div_ceil(64), 0);
        self.queued_count = 0;
        self.cursor = 0;
        for (rank, id) in self.order.iter().enumerate() {
            let queued = self.flags[id.index()] & QUEUED != 0;
            self.queue[rank / 64] |= u64::from(queued) << (rank % 64);
            self.queued_count += usize::from(queued);
        }
    }

    /// Track a released id's key again, from the idle state.
    fn revive(&mut self, id: SlotId) {
        let flags = &mut self.flags[id.index()];
        if *flags & RELEASED != 0 {
            *flags &= !RELEASED;
            self.released_count -= 1;
            self.states[id.index()] = S::default();
        }
    }

    fn allocate(&mut self, key: &str) -> SlotId {
        match self.free.pop() {
            Some(id) => {
                self.keys[id.index()] = key.into();
                id
            }
            None => {
                let id = SlotId(u32::try_from(self.keys.len()).expect("fewer than 2^32 keys"));
                self.keys.push(key.into());
                self.states.push(S::default());
                self.flags.push(0);
                id
            }
        }
    }

    /// Release `id` once its state is idle and it is not queued. Once released
    /// ids make up half of the order, one pass drops them all, so a sweep that
    /// releases every file it analyzed does not shift the order once per file.
    pub(crate) fn release(&mut self, id: SlotId) {
        if self.flags[id.index()] != 0 || !self.states[id.index()].is_idle() {
            return;
        }
        self.flags[id.index()] = RELEASED;
        self.released_count += 1;
        if self.released_count * 2 >= self.order.len() {
            self.compact();
        }
    }

    fn compact(&mut self) {
        let Self {
            keys,
            order,
            flags,
            free,
            ..
        } = self;
        order.retain(|&id| {
            if flags[id.index()] & RELEASED == 0 {
                return true;
            }
            flags[id.index()] = 0;
            keys[id.index()] = Box::default();
            free.push(id);
            false
        });
        self.released_count = 0;
        if self.queued_count != 0 {
            self.index_queue();
        }
    }

    pub(crate) fn key(&self, id: SlotId) -> &str {
        &self.keys[id.index()]
    }

    pub(crate) fn get(&self, id: SlotId) -> &S {
        &self.states[id.index()]
    }

    pub(crate) fn get_mut(&mut self, id: SlotId) -> &mut S {
        &mut self.states[id.index()]
    }

    /// Live ids in key order.
    pub(crate) fn ids(&self) -> impl Iterator<Item = SlotId> + '_ {
        self.order
            .iter()
            .copied()
            .filter(|id| self.flags[id.index()] & RELEASED == 0)
    }

    /// Visit live states in key order without copying the ids.
    pub(crate) fn for_each_mut(&mut self, mut visit: impl FnMut(&str, &mut S)) {
        for &id in &self.order {
            if self.flags[id.index()] & RELEASED == 0 {
                visit(&self.keys[id.index()], &mut self.states[id.index()]);
            }
        }
    }

    /// How many keys are queued, and whether `key` is, without settling.
    #[cfg(test)]
    pub(crate) fn queued(&self, key: &str) -> (usize, bool) {
        let queued = self.find(key).is_some_and(|id| self.is_queued(id))
            || self.new.iter().any(|&id| self.key(id) == key);
        (self.queued_count + self.new.len(), queued)
    }

    pub(crate) fn len(&self) -> usize {
        self.order.len() - self.released_count
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Default)]
    struct Busy(bool);

    impl Slot for Busy {
        fn is_idle(&self) -> bool {
            !self.0
        }
    }

    fn keys(slots: &Slots<Busy>) -> Vec<&str> {
        slots.ids().map(|id| slots.key(id)).collect()
    }

    #[test]
    fn ids_follow_key_order_and_reuse_released_slots() {
        let mut slots = Slots::<Busy>::default();
        let b = slots.intern("b");
        let a = slots.intern("a");
        assert_eq!(slots.intern("b"), b);
        assert_eq!(keys(&slots), ["a", "b"]);
        slots.get_mut(b).0 = true;
        slots.release(b);
        assert_eq!(slots.find("b"), Some(b), "busy slots stay");
        slots.release(a);
        assert_eq!(slots.find("a"), None);
        let c = slots.intern("c");
        assert_eq!(c, a, "a released id is reused");
        assert_eq!(keys(&slots), ["b", "c"]);
    }

    #[test]
    fn sorted_interning_merges_with_live_ids() {
        let mut slots = Slots::<Busy>::default();
        let b = slots.intern("b");
        let d = slots.intern("d");
        slots.queue_sorted(["a", "b", "c", "e"]);
        let ids = ["a", "b", "c", "e"].map(|key| slots.find(key).unwrap());
        assert_eq!(ids[1], b);
        assert_eq!(keys(&slots), ["a", "b", "c", "d", "e"]);
        assert_eq!(slots.find("d"), Some(d));
        let named = ids.iter().map(|&id| slots.key(id)).collect::<Vec<_>>();
        assert_eq!(named, ["a", "b", "c", "e"]);
    }

    /// Against a plain ordered set, through every way a rank can move.
    #[test]
    fn the_queue_follows_key_order_like_an_ordered_set() {
        let mut slots = Slots::<Busy>::default();
        let mut model = std::collections::BTreeSet::new();
        let mut seed = 7_u64;
        let mut next = |limit: u64| {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            (seed >> 33) % limit
        };
        for step in 0..60_000 {
            let key = format!("{:03}", next(400));
            match next(12) {
                0..=3 => {
                    slots.queue(&key);
                    model.insert(key);
                }
                4 => {
                    slots.settle();
                    if let Some(id) = slots.find(&key) {
                        slots.unqueue(id);
                        slots.release(id);
                    }
                    model.remove(&key);
                }
                5 => {
                    let id = slots.intern(&key);
                    slots.release(id);
                }
                6 if step % 50 == 0 => {
                    let keys = (0..400).step_by(3).map(|key| format!("{key:03}"));
                    let keys = keys.collect::<Vec<_>>();
                    slots.queue_sorted(keys.iter().map(String::as_str));
                    model.extend(keys);
                }
                7 if step % 500 == 0 => {
                    slots.clear_queue();
                    model.clear();
                }
                _ => {
                    let id = slots.dequeue();
                    assert_eq!(id.map(|id| slots.key(id).to_owned()), model.pop_first());
                    if let Some(id) = id {
                        assert!(!slots.is_queued(id));
                        slots.release(id);
                    }
                }
            }
            let (count, queued) = slots.queued("200");
            assert_eq!((count, queued), (model.len(), model.contains("200")));
            assert_eq!(slots.has_queued(), !model.is_empty());
        }
    }

    #[test]
    fn clearing_the_queue_releases_each_id_once() {
        let mut slots = Slots::<Busy>::default();
        let ids = ["a", "b", "c", "d", "e"].map(|key| slots.intern(key));
        slots.release(ids[4]);
        for key in ["a", "b", "c", "d"] {
            slots.queue(key);
        }
        slots.clear_queue();
        assert!(slots.is_empty());
        for key in ["f", "g", "h", "i", "j"] {
            let id = slots.intern(key);
            assert_eq!(slots.find(key), Some(id));
        }
    }

    #[test]
    fn released_ids_wait_for_compaction_and_revive_on_intern() {
        let mut slots = Slots::<Busy>::default();
        let ids = ["a", "b", "c", "d", "e"].map(|key| slots.intern(key));
        slots.get_mut(ids[4]).0 = true;
        slots.release(ids[0]);
        slots.release(ids[1]);
        // Two of five released: they keep their place until compaction.
        assert_eq!(slots.order.len(), 5);
        assert_eq!((slots.len(), slots.find("a")), (3, None));
        assert_eq!(keys(&slots), ["c", "d", "e"]);
        // Interning a released key revives its id from the idle state.
        assert_eq!(slots.intern("b"), ids[1]);
        assert_eq!(keys(&slots), ["b", "c", "d", "e"]);
        assert_eq!(slots.intern("a"), ids[0]);
        for &id in &ids {
            slots.release(id);
        }
        // Only the busy "e" stays; the order compacted in one pass.
        assert_eq!(keys(&slots), ["e"]);
        assert_eq!(slots.order.len(), 1);
        assert_eq!(slots.free.len(), 4);
        let f = slots.intern("f");
        assert!(ids[..4].contains(&f), "a compacted id is reused");
        assert_eq!(keys(&slots), ["e", "f"]);
    }
}
