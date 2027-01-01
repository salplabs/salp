//! JavaScript strings are UTF-16; Rust sources are UTF-8.

/// The byte offsets of the UTF-16 string offsets in one source: one pass to
/// build, then a lookup per offset. An ASCII source needs no table.
pub struct Utf16Offsets {
    len: usize,
    /// The byte offset of each UTF-16 offset; `u32::MAX` inside a pair.
    bytes: Option<Vec<u32>>,
}

impl Utf16Offsets {
    pub fn new(source: &str) -> Self {
        let bytes = (!source.is_ascii()).then(|| {
            let mut bytes = Vec::with_capacity(source.len() + 1);
            for (index, ch) in source.char_indices() {
                bytes.push(index as u32);
                if ch.len_utf16() == 2 {
                    bytes.push(u32::MAX);
                }
            }
            bytes.push(source.len() as u32);
            bytes
        });
        Self {
            len: source.len(),
            bytes,
        }
    }

    pub fn byte(&self, offset: usize) -> Option<usize> {
        match &self.bytes {
            None => (offset <= self.len).then_some(offset),
            Some(bytes) => bytes
                .get(offset)
                .filter(|byte| **byte != u32::MAX)
                .map(|byte| *byte as usize),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Utf16Offsets;

    /// The byte offset of a UTF-16 string offset in `source`. `None` past the end
    /// or inside a surrogate pair.
    fn utf16_to_byte_offset(source: &str, offset: usize) -> Option<usize> {
        let mut units = 0;
        for (index, ch) in source.char_indices() {
            if units == offset {
                return Some(index);
            }
            units += ch.len_utf16();
            if units > offset {
                return None;
            }
        }
        (units == offset).then_some(source.len())
    }

    #[test]
    fn maps_utf16_offsets_to_char_boundaries() {
        let source = "aé😀b";
        assert_eq!(utf16_to_byte_offset(source, 0), Some(0));
        assert_eq!(utf16_to_byte_offset(source, 2), Some(3));
        assert_eq!(utf16_to_byte_offset(source, 3), None);
        assert_eq!(utf16_to_byte_offset(source, 4), Some(7));
        assert_eq!(utf16_to_byte_offset(source, 5), Some(8));
        assert_eq!(utf16_to_byte_offset(source, 6), None);
        for text in [source, "ascii"] {
            let offsets = Utf16Offsets::new(text);
            for offset in 0..8 {
                assert_eq!(
                    offsets.byte(offset),
                    utf16_to_byte_offset(text, offset),
                    "{text} {offset}"
                );
            }
        }
    }
}
