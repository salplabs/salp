//! LSP position helpers (`character` is UTF-16 code units).

/// Map an LSP `character` offset to a byte index in `line`.
pub fn lsp_character_to_byte_offset(line: &str, character: u32) -> usize {
    let mut utf16_units = 0u32;
    for (byte_index, ch) in line.char_indices() {
        let len = ch.len_utf16() as u32;
        if character < utf16_units + len {
            return byte_index;
        }
        utf16_units += len;
    }
    line.len()
}

/// Map a byte index in `line` to an LSP `character` offset.
pub(crate) fn byte_to_lsp_character(line: &str, byte_offset: usize) -> u32 {
    line[..byte_offset.min(line.len())]
        .chars()
        .map(|ch| ch.len_utf16() as u32)
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_offset_matches_byte_index() {
        let line = "execute at @s";
        assert_eq!(lsp_character_to_byte_offset(line, 8), 8);
    }

    #[test]
    fn non_ascii_uses_utf16_units() {
        let line = "say \u{1F600}";
        assert_eq!(lsp_character_to_byte_offset(line, 4), 4);
        assert_eq!(lsp_character_to_byte_offset(line, 5), 4);
        assert_eq!(lsp_character_to_byte_offset(line, 6), 8);
    }
}
