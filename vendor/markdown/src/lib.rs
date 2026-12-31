//! Stands in for the `markdown` crate, whose parser Oxfmt calls only to
//! rewrite JSDoc comments. Salp leaves that option off
//! (`JsFormatOptions::jsdoc`), and the parser is 1% of the CLI.
//!
//! [`to_mdast`] always fails, and Oxfmt then keeps the text as written. No
//! [`mdast::Node`] can exist, so the compiler also drops Oxfmt's code for them.
//!
//! When an Oxc update does not compile because it uses more of the crate, add
//! the field, node or method that the error names. Delete this folder and its
//! entry in the root `Cargo.toml` when Salp should format JSDoc comments, or
//! when Oxfmt no longer depends on `markdown`; Cargo then warns that the patch
//! is unused.

/// Upstream's syntax switches, as far as Oxfmt names them.
#[derive(Default)]
pub struct Constructs {
    pub gfm_autolink_literal: bool,
    pub gfm_footnote_definition: bool,
    pub gfm_label_start_footnote: bool,
    pub gfm_strikethrough: bool,
    pub gfm_table: bool,
    pub gfm_task_list_item: bool,
    /// Oxfmt fills the rest from `Default`, so there must be a rest.
    pub other: (),
}

#[derive(Default)]
pub struct ParseOptions {
    pub constructs: Constructs,
    pub other: (),
}

/// This build has no Markdown parser.
#[derive(Debug)]
pub struct NotIncluded;

pub fn to_mdast(_text: &str, _options: &ParseOptions) -> Result<mdast::Node, NotIncluded> {
    Err(NotIncluded)
}

pub mod unist {
    pub struct Point {
        pub offset: usize,
    }

    pub struct Position {
        pub start: Point,
        pub end: Point,
    }
}

pub mod mdast {
    use std::convert::Infallible;
    use std::fmt;

    use crate::unist::Position;

    pub enum ReferenceKind {
        Shortcut,
        Collapsed,
        Full,
    }

    macro_rules! nodes {
        ($($name:ident { $($field:ident: $type:ty),* })*) => {
            $(pub struct $name {
                $(pub $field: $type,)*
                pub never: Infallible,
            })*

            pub enum Node {
                $($name($name),)*
            }

            impl Node {
                fn never(&self) -> Infallible {
                    match self {
                        $(Self::$name(node) => node.never,)*
                    }
                }
            }
        };
    }

    nodes! {
        Root {}
        Blockquote { children: Vec<Node> }
        Break {}
        Code { value: String, lang: Option<String>, meta: Option<String>, position: Option<Position> }
        Definition { url: String, title: Option<String>, identifier: String, label: Option<String> }
        Delete { children: Vec<Node> }
        Emphasis { children: Vec<Node>, position: Option<Position> }
        FootnoteReference { identifier: String }
        Heading { children: Vec<Node>, depth: u8 }
        Html { value: String }
        Image { alt: String, url: String, title: Option<String> }
        ImageReference { alt: String, reference_kind: ReferenceKind, identifier: String, label: Option<String> }
        InlineCode { value: String }
        Link { children: Vec<Node>, url: String, title: Option<String> }
        LinkReference { children: Vec<Node>, reference_kind: ReferenceKind, identifier: String, label: Option<String> }
        List { children: Vec<Node>, ordered: bool, start: Option<u32>, spread: bool }
        ListItem { children: Vec<Node>, spread: bool, checked: Option<bool> }
        Paragraph { children: Vec<Node>, position: Option<Position> }
        Strong { children: Vec<Node>, position: Option<Position> }
        TableCell { children: Vec<Node> }
        Text { value: String, position: Option<Position> }
        ThematicBreak {}
    }

    impl Node {
        pub fn children(&self) -> Option<&Vec<Node>> {
            match self.never() {}
        }

        pub fn position(&self) -> Option<&Position> {
            match self.never() {}
        }
    }

    impl fmt::Display for Node {
        fn fmt(&self, _: &mut fmt::Formatter<'_>) -> fmt::Result {
            match self.never() {}
        }
    }
}
