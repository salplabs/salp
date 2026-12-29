//! A sorted, deduplicated set of names in one allocation.

/// Names packed end to end in one buffer, in byte order, looked up by binary
/// search: one allocation for the text and one for the offsets, instead of
/// one per name.
#[derive(Debug, Default, Clone, PartialEq, Eq, Hash)]
pub struct SortedNames {
    text: Box<str>,
    /// `text[ends[i - 1]..ends[i]]` is name `i` (from 0 for the first).
    ends: Box<[u32]>,
}

impl SortedNames {
    /// Sort and deduplicate `names`; they are copied once into the buffer.
    pub fn new<'a>(names: impl IntoIterator<Item = &'a str>) -> Self {
        let mut names: Vec<&str> = names.into_iter().collect();
        names.sort_unstable();
        names.dedup();
        Self::from_sorted(&names)
    }

    pub(crate) fn from_sorted(names: &[&str]) -> Self {
        debug_assert!(names.windows(2).all(|pair| pair[0] < pair[1]));
        let mut text = String::with_capacity(names.iter().map(|name| name.len()).sum());
        let mut ends = Vec::with_capacity(names.len());
        for name in names {
            text.push_str(name);
            ends.push(u32::try_from(text.len()).expect("names fit in u32 offsets"));
        }
        Self {
            text: text.into(),
            ends: ends.into(),
        }
    }

    pub fn len(&self) -> usize {
        self.ends.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ends.is_empty()
    }

    pub fn get(&self, index: usize) -> &str {
        let start = index
            .checked_sub(1)
            .map_or(0, |previous| self.ends[previous] as usize);
        &self.text[start..self.ends[index] as usize]
    }

    pub fn position(&self, name: &str) -> Option<usize> {
        let (mut low, mut high) = (0, self.len());
        while low < high {
            let middle = low + (high - low) / 2;
            match self.get(middle).cmp(name) {
                std::cmp::Ordering::Less => low = middle + 1,
                std::cmp::Ordering::Greater => high = middle,
                std::cmp::Ordering::Equal => return Some(middle),
            }
        }
        None
    }

    pub fn contains(&self, name: &str) -> bool {
        self.position(name).is_some()
    }

    pub fn iter(&self) -> impl ExactSizeIterator<Item = &str> + '_ {
        (0..self.len()).map(|index| self.get(index))
    }
}

#[cfg(test)]
mod tests {
    use super::SortedNames;

    #[test]
    fn packs_sorted_unique_names() {
        let names = SortedNames::new(["b", "a", "", "ccc", "a"]);
        assert_eq!(names.iter().collect::<Vec<_>>(), ["", "a", "b", "ccc"]);
        assert!(names.contains("ccc") && names.contains("") && !names.contains("c"));
        assert!(!SortedNames::default().contains("a"));
    }
}
