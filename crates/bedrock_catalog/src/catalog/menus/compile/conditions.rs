//! Track the conditions of each slot and discard redundant entries.

use super::*;

/// The number of slots that fit into the bits a menu entry has for them.
const MAX_SLOTS: usize = 1 << (32 - table::SLOT_SHIFT);

impl MenuWalk<'_, '_> {
    /// The first slot of the condition `ask` below `scope.slot`. Adds the
    /// condition with `count` slots if it doesn't exist yet.
    #[inline]
    pub(super) fn add_condition(
        &mut self,
        ask: Ask,
        document: &'static str,
        scope: Scope,
        count: usize,
    ) -> usize {
        let parent = scope.slot;
        if let Some(&first) = self.asked.get(&(ask, parent)) {
            return first;
        }
        let first = self.slots.len();
        let mask = match ask {
            Ask::Version(mask) => mask,
            _ => self.slots[parent].mask,
        };
        for _ in 0..count {
            self.slots.push(Slot {
                parent,
                mask,
                condition: self.conditions.len(),
            });
        }
        self.conditions.push(Condition {
            ask,
            document,
            parent,
            slots: count,
        });
        self.asked.insert((ask, parent), first);
        first
    }

    /// The slot for exactly the versions in `scope`. Adds a version condition
    /// if `scope.slot` covers more versions.
    #[inline]
    pub(super) fn slot(&mut self, scope: Scope) -> usize {
        let within = scope.mask.and(self.slots[scope.slot].mask);
        if within == self.slots[scope.slot].mask {
            return scope.slot;
        }
        self.add_condition(Ask::Version(within), "", scope, 1)
    }

    /// `scope` with a slot that covers exactly its versions, as needed before
    /// adding another condition below it.
    #[inline]
    pub(super) fn with_exact_slot(&mut self, scope: Scope) -> Scope {
        Scope {
            slot: self.slot(scope),
            ..scope
        }
    }

    /// Whether `known` holds wherever `scope` does.
    #[inline]
    pub(super) fn implies(&self, scope: Scope, known: Scope) -> bool {
        let mut slot = scope.slot;
        while slot != known.slot {
            if slot == 0 {
                return false;
            }
            slot = self.slots[slot].parent;
        }
        known.mask.has(scope.mask.and(self.slots[scope.slot].mask))
    }

    #[inline]
    pub(super) fn finish(mut self) -> Result<Option<Menu>, Unfit> {
        let mut parts = std::mem::take(&mut self.parts);
        self.deduplicate(&mut parts);
        if parts.is_empty() && !self.lists_names {
            return Ok(None);
        }
        let conditions = self.renumber(&mut parts)?;
        Ok(Some(Menu {
            parts,
            conditions,
            lists_names: self.lists_names,
        }))
    }

    /// Remove an entry if earlier entries for the same name always apply with
    /// it and already provide its texts and whether it is required.
    #[inline]
    fn deduplicate(&self, parts: &mut Vec<Piece>) {
        struct Known {
            scope: Scope,
            is_required: bool,
            shows: [bool; 3],
        }
        let mut known: HashMap<&'static str, Vec<Known>> = HashMap::new();
        for part in parts.iter_mut() {
            let Piece::List(entries) = part else { continue };
            entries.retain(|entry| {
                let first = known.entry(entry.name).or_default();
                let mut before = first
                    .iter()
                    .filter(|known| self.implies(entry.scope, known.scope))
                    .peekable();
                let shows = [0, 1, 2].map(|text| entry.text.texts[text].is_some());
                let mut adds = before.peek().is_none();
                let (mut requires, mut shown) = (false, [false; 3]);
                for known in before {
                    requires |= known.is_required;
                    shown = std::array::from_fn(|text| shown[text] || known.shows[text]);
                }
                adds |= entry.is_required && !requires;
                // A description is shown in place of a missing title or
                // Markdown description.
                adds |= shows[0] && !shown[0] || shows[2] && !shown[2];
                adds |= shows[1] && !shown[1] && !(shown[0] && shown[2]);
                if adds {
                    first.push(Known {
                        scope: entry.scope,
                        is_required: entry.is_required,
                        shows,
                    });
                }
                adds
            });
        }
        parts.retain(|part| !matches!(part, Piece::List(entries) if entries.is_empty()));
    }

    /// Remove unused conditions and renumber the slots of the others.
    #[inline]
    fn renumber(&mut self, parts: &mut [Piece]) -> Result<Vec<Condition>, Unfit> {
        let mut used = vec![false; self.conditions.len()];
        visit_slots(parts, |slot| {
            let mut slot = *slot;
            while slot != 0 {
                used[self.slots[slot].condition] = true;
                slot = self.slots[slot].parent;
            }
        });
        // Sort the conditions, so that menus whose schemas only differ in their
        // order are stored once.
        let mut conditions: Vec<(usize, Condition)> = std::mem::take(&mut self.conditions)
            .into_iter()
            .enumerate()
            .filter(|(condition, _)| used[*condition])
            .collect();
        let depth = |mut slot: usize| {
            let mut depth = 0;
            while slot != 0 {
                slot = self.slots[slot].parent;
                depth += 1;
            }
            depth
        };
        conditions.sort_by_cached_key(|(_, condition)| (depth(condition.parent), condition.ask));
        let mut firsts = vec![0; used.len()];
        let mut next = 1;
        for (at, condition) in &conditions {
            firsts[*at] = next;
            next += condition.slots;
        }
        if next > MAX_SLOTS {
            return Err("a menu has too many conditions");
        }
        let mut places = vec![0; self.slots.len()];
        for (slot, place) in places.iter_mut().enumerate().skip(1) {
            let condition = self.slots[slot].condition;
            if used[condition] {
                *place = firsts[condition];
                firsts[condition] += 1;
            }
        }
        let mut conditions: Vec<_> = conditions.into_iter().map(|it| it.1).collect();
        for condition in &mut conditions {
            condition.parent = places[condition.parent];
        }
        visit_slots(parts, |slot| *slot = places[*slot]);
        Ok(conditions)
    }
}

#[inline]
fn visit_slots(parts: &mut [Piece], mut visit: impl FnMut(&mut usize)) {
    for part in parts {
        match part {
            Piece::List(entries) => {
                for entry in entries {
                    visit(&mut entry.slot);
                }
            }
            Piece::Source(_, _, slot) => visit(slot),
            Piece::Link(..) => {}
        }
    }
}
