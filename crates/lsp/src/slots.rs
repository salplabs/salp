//! Dense ids for the keys a scheduler tracks, with each key's state in a
//! slot array.
//!
//! Each key is stored once. Lookups binary-search the ids kept in key order,
//! so iteration follows key order without a second index. A slot whose state
//! goes idle is released: it keeps its place until enough slots are released
//! to compact the order in one pass, and its id then serves the next new key.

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
    /// Whether each id is released but still in `order`.
    released: Vec<bool>,
    /// How many ids in `order` are released.
    released_count: usize,
    free: Vec<SlotId>,
}

impl<S: Slot> Slots<S> {
    fn position(&self, key: &str) -> Result<usize, usize> {
        self.order
            .binary_search_by(|id| (*self.keys[id.index()]).cmp(key))
    }

    pub(crate) fn find(&self, key: &str) -> Option<SlotId> {
        let id = self.order[self.position(key).ok()?];
        (!self.released[id.index()]).then_some(id)
    }

    pub(crate) fn intern(&mut self, key: &str) -> SlotId {
        match self.position(key) {
            Ok(position) => {
                let id = self.order[position];
                self.revive(id);
                id
            }
            Err(position) => {
                let id = self.allocate(key);
                self.order.insert(position, id);
                id
            }
        }
    }

    /// Intern `keys`, given in ascending order, and return their ids in that
    /// order. One merge with the tracked ids instead of a search per key.
    pub(crate) fn intern_sorted<'k>(
        &mut self,
        keys: impl IntoIterator<Item = &'k str>,
    ) -> Vec<SlotId> {
        let tracked = std::mem::take(&mut self.order);
        let mut order = Vec::with_capacity(tracked.len());
        let mut ids = Vec::new();
        let mut tracked = tracked.into_iter().peekable();
        for key in keys {
            while let Some(&id) = tracked.peek() {
                if *self.keys[id.index()] >= *key {
                    break;
                }
                order.push(id);
                tracked.next();
            }
            let id = match tracked.peek() {
                Some(&id) if *self.keys[id.index()] == *key => {
                    tracked.next();
                    self.revive(id);
                    id
                }
                _ => self.allocate(key),
            };
            order.push(id);
            ids.push(id);
        }
        order.extend(tracked);
        self.order = order;
        ids
    }

    /// Track a released id's key again, from the idle state.
    fn revive(&mut self, id: SlotId) {
        if std::mem::take(&mut self.released[id.index()]) {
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
                self.released.push(false);
                id
            }
        }
    }

    /// Release `id` once its state is idle. Once released ids make up half of
    /// the order, one pass drops them all, so a sweep that releases every
    /// file it analyzed does not shift the order once per file.
    pub(crate) fn release(&mut self, id: SlotId) {
        if self.released[id.index()] || !self.states[id.index()].is_idle() {
            return;
        }
        self.released[id.index()] = true;
        self.released_count += 1;
        if self.released_count * 2 >= self.order.len() {
            self.compact();
        }
    }

    fn compact(&mut self) {
        let Self {
            keys,
            order,
            released,
            free,
            ..
        } = self;
        order.retain(|&id| {
            if !std::mem::take(&mut released[id.index()]) {
                return true;
            }
            keys[id.index()] = Box::default();
            free.push(id);
            false
        });
        self.released_count = 0;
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
            .filter(|id| !self.released[id.index()])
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
        let ids = slots.intern_sorted(["a", "b", "c", "e"]);
        assert_eq!(ids[1], b);
        assert_eq!(keys(&slots), ["a", "b", "c", "d", "e"]);
        assert_eq!(slots.find("d"), Some(d));
        let named = ids.iter().map(|&id| slots.key(id)).collect::<Vec<_>>();
        assert_eq!(named, ["a", "b", "c", "e"]);
    }

    #[test]
    fn released_ids_wait_for_compaction_and_revive_on_intern() {
        let mut slots = Slots::<Busy>::default();
        let ids = slots.intern_sorted(["a", "b", "c", "d", "e"]);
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
        assert_eq!(slots.intern_sorted(["a"]), [ids[0]]);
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
