//! The messages between an editor and the language service that are not JSON.
//!
//! This is their only definition. `crates/lsp` and
//! `packages/ide-runtime/src/lspBinary.ts` read and write them, and the tests of
//! both compare the results with the examples in `crates/lsp/tests/editor_messages`.
//!
//! To add a field or a kind, change the table and the constants here and an
//! example, then run `cargo protocol`. The tests name every side that is missing.
//!
//! JSON never begins with [`EDITOR_BINARY`]. Integers are little endian, `u32`
//! unless noted, and text is UTF-8. A message is one blob of a service frame,
//! which knows its length: the last part of a message takes what is left.
//!
//! # From the editor
//!
//! An edit, the colors of a range, or a completion menu:
//!
//! | Bytes | |
//! | --- | --- |
//! | 0 | [`EDITOR_BINARY`] |
//! | 1 | kind |
//! | 2..6 | version of the edited document (`i32`), or request id |
//! | 6..14 | line and character of the start |
//! | 14..22 | line and character of the end |
//! | 22..26 | bytes of the URI |
//! | then | URI |
//! | then | new text, for an edit only |
//!
//! A completion has its place in the start. In place of the end it has the
//! trigger kind of the language server protocol, and the code point of the
//! trigger character or 0.
//!
//! # To the editor
//!
//! Colors have five integers per token, as the language server protocol has.
//! Their kind is the number of bytes of each integer: 1, 2 or 4.
//!
//! | Bytes | |
//! | --- | --- |
//! | 0 | [`EDITOR_BINARY`] |
//! | 1 | 1, 2 or 4 |
//! | 2..6 | request id |
//! | 6..8 | nothing, and only before integers of four bytes, to align them |
//! | then | integers |
//!
//! Items of a menu differ in their label and detail. The rest is one of a few
//! shapes, written once as JSON. Places in text count UTF-16 units, so an editor
//! decodes all text at once and slices it:
//!
//! | Bytes | |
//! | --- | --- |
//! | 0 | [`EDITOR_BINARY`] |
//! | 1 | [`EDITOR_MENU`] |
//! | 2..6 | request id |
//! | 6 | flags |
//! | 7 | nothing |
//! | 8..16 | handle for resolving (`u64`) |
//! | 16..20 | number of items |
//! | 20..24 | bytes of the shapes |
//! | then | for all items: shape, label end, detail start, detail end |
//! | then | shapes, labels, details |

macro_rules! wire {
    ($($(#[$attribute:meta])* $name:ident: $type:ty = $value:literal;)*) => {
        $($(#[$attribute])* pub const $name: $type = $value;)*

        /// Every constant of this module by name, for `cargo protocol`.
        #[cfg(feature = "typescript")]
        pub const EDITOR_WIRE: &[(&str, u32)] = &[$((stringify!($name), $value)),*];
    };
}

wire! {
    /// First byte of every message here. UTF-8 never has it.
    EDITOR_BINARY: u8 = 255;

    EDITOR_COMMAND_KIND: usize = 1;
    EDITOR_COMMAND_ID: usize = 2;
    EDITOR_COMMAND_START_LINE: usize = 6;
    EDITOR_COMMAND_START_CHARACTER: usize = 10;
    EDITOR_COMMAND_END_LINE: usize = 14;
    EDITOR_COMMAND_END_CHARACTER: usize = 18;
    EDITOR_COMMAND_URI_LENGTH: usize = 22;
    EDITOR_COMMAND_HEADER: usize = 26;
    /// Kinds of messages from the editor.
    EDITOR_COMMAND_EDIT: u8 = 1;
    EDITOR_COMMAND_COLORS: u8 = 2;
    EDITOR_COMMAND_COMPLETION: u8 = 3;

    EDITOR_ANSWER_KIND: usize = 1;
    EDITOR_ANSWER_ID: usize = 2;

    EDITOR_COLORS_HEADER: usize = 6;
    /// Before integers of four bytes.
    EDITOR_COLORS_WIDE_HEADER: usize = 8;
    /// Integers per token.
    EDITOR_COLORS_WORDS: usize = 5;

    /// Kind of a menu, where colors have their width.
    EDITOR_MENU: u8 = 3;
    EDITOR_MENU_FLAGS: usize = 6;
    EDITOR_MENU_HANDLE: usize = 8;
    EDITOR_MENU_COUNT: usize = 16;
    EDITOR_MENU_SHAPES_LENGTH: usize = 20;
    EDITOR_MENU_HEADER: usize = 24;
    /// Flag: more items may match after the next key.
    EDITOR_MENU_INCOMPLETE: u8 = 1;
    /// Flag: the items are in the order a client sorts them in.
    EDITOR_MENU_SORTED: u8 = 2;
    /// Integers per item, and the place of each among them.
    EDITOR_MENU_COLUMNS: usize = 4;
    EDITOR_MENU_SHAPE: usize = 0;
    EDITOR_MENU_LABEL_END: usize = 1;
    EDITOR_MENU_DETAIL_START: usize = 2;
    EDITOR_MENU_DETAIL_END: usize = 3;
}
