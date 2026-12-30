//! Sorting through one compiled routine.
//!
//! `slice::sort_by` compiles 5 to 12 KB of code for each element type and
//! comparison. These methods sort positions instead, so an element type adds
//! only its comparison and a swap. The order is the same as from the stable
//! standard sorts. Keep the standard ones for integers and measured hot paths.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

pub trait Order<T> {
    fn order(&mut self)
    where
        T: Ord;
    fn order_by(&mut self, compare: impl FnMut(&T, &T) -> Ordering);
    fn order_by_key<K: Ord>(&mut self, key: impl FnMut(&T) -> K);
}

impl<T> Order<T> for [T] {
    fn order(&mut self)
    where
        T: Ord,
    {
        self.order_by(T::cmp);
    }

    fn order_by(&mut self, mut compare: impl FnMut(&T, &T) -> Ordering) {
        let order = positions(self.len(), &mut |a, b| compare(&self[a], &self[b]));
        place(order, &mut |a, b| self.swap(a, b));
    }

    fn order_by_key<K: Ord>(&mut self, mut key: impl FnMut(&T) -> K) {
        self.order_by(|a, b| key(a).cmp(&key(b)));
    }
}

/// Collect by inserting. `collect` sorts first, which compiles a whole sort for
/// each key and value type to fill a map in one pass.
pub trait CollectSorted: Iterator + Sized {
    fn into_map<K: Ord, V>(self) -> BTreeMap<K, V>
    where
        Self: Iterator<Item = (K, V)>,
    {
        let mut map = BTreeMap::new();
        map.extend(self);
        map
    }

    fn into_set<K: Ord>(self) -> BTreeSet<K>
    where
        Self: Iterator<Item = K>,
    {
        let mut set = BTreeSet::new();
        set.extend(self);
        set
    }
}

impl<I: Iterator> CollectSorted for I {}

/// Sort positions that already stand for something, keeping equal ones in place.
#[inline(never)]
pub fn order_positions(order: &mut [u32], compare: &mut dyn FnMut(u32, u32) -> Ordering) {
    order.sort_by(|&a, &b| compare(a, b));
}

#[inline(never)]
fn positions(len: usize, compare: &mut dyn FnMut(usize, usize) -> Ordering) -> Vec<u32> {
    if len < 2 {
        return Vec::new();
    }
    let mut order: Vec<u32> = (0..u32::try_from(len).expect("fewer than 2^32 items")).collect();
    order_positions(&mut order, &mut |a, b| compare(a as usize, b as usize));
    order
}

/// `order[to]` is where the item for `to` is now. Follows each cycle once.
#[inline(never)]
fn place(mut order: Vec<u32>, swap: &mut dyn FnMut(usize, usize)) {
    for start in 0..order.len() {
        let mut to = start;
        loop {
            let from = std::mem::replace(&mut order[to], to as u32) as usize;
            if from == start || from == to {
                break;
            }
            swap(to, from);
            to = from;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_stable_sort() {
        let mut seed = 1u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for len in (0..70).chain([500, 5000]) {
            for keys in [2, 7, 1 << 40] {
                let items: Vec<(String, usize)> = (0..len)
                    .map(|i| (format!("{:x}", next() % keys), i))
                    .collect();
                let (mut a, mut b) = (items.clone(), items);
                a.sort_by(|x, y| x.0.cmp(&y.0));
                b.order_by(|x, y| x.0.cmp(&y.0));
                assert_eq!(a, b);
            }
        }
    }
}
