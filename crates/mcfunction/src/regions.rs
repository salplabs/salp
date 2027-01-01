//! Catalog-resolved argument regions shared by command-language consumers.
//!
//! Ranges are byte offsets in the host command source. Resolution considers only
//! preceding tokens, so an unfinished argument has the same type at the cursor
//! as a complete argument discovered for an embedded language.

use std::ops::Range;

use crate::{
    next_completion_arguments, CommandArgument, CommandCatalog, SchemaValueProvider, Token,
};

pub(crate) struct ArgumentRegions<'a> {
    tokens: &'a [Token<'a>],
    offset: usize,
    catalog: &'a CommandCatalog,
    schema: &'a dyn SchemaValueProvider,
}

pub(crate) struct ArgumentRegion<'a> {
    pub range: Range<usize>,
    pub preceding_token: Option<&'a Token<'a>>,
    pub arguments: Vec<CommandArgument<'a>>,
}

impl ArgumentRegion<'_> {
    /// Text before the cursor, without losing the full argument's source range.
    pub fn prefix<'s>(&self, source: &'s str, cursor: usize) -> Option<&'s str> {
        if cursor < self.range.start || cursor > self.range.end {
            return None;
        }
        source.get(self.range.start..cursor)
    }
}

impl<'a> ArgumentRegions<'a> {
    pub fn new(
        tokens: &'a [Token<'a>],
        offset: usize,
        catalog: &'a CommandCatalog,
        schema: &'a dyn SchemaValueProvider,
    ) -> Self {
        Self {
            tokens,
            offset,
            catalog,
            schema,
        }
    }

    #[cfg(test)]
    pub fn iter(&self) -> impl Iterator<Item = ArgumentRegion<'a>> + '_ {
        // Reuse the token path when discovering every region in a line.
        (0..self.tokens.len()).scan(Vec::new(), |path, index| {
            path.push("");
            let region = self.resolve(index, path);
            path.pop();
            path.push(self.tokens[index].word);
            Some(region)
        })
    }

    /// Whitespace after a completed token has no region: it belongs to the next
    /// argument. A cursor at the token end still belongs to that argument.
    pub(crate) fn at_cursor(&self, cursor: usize) -> Option<ArgumentRegion<'a>> {
        let index = self.tokens.iter().position(|token| {
            cursor >= self.offset + token.start && cursor <= self.offset + token.end
        })?;
        let mut path: Vec<_> = self.tokens[..index]
            .iter()
            .map(|token| token.word)
            .collect();
        path.push("");
        Some(self.resolve(index, &path))
    }

    fn resolve(&self, index: usize, path: &[&str]) -> ArgumentRegion<'a> {
        let token = &self.tokens[index];
        ArgumentRegion {
            range: self.offset + token.start..self.offset + token.end,
            preceding_token: index.checked_sub(1).map(|index| &self.tokens[index]),
            arguments: next_completion_arguments(path, self.catalog, self.schema),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ArgumentType, CommandDocument, EmptySchemaProvider};

    #[test]
    fn cursor_and_discovery_agree_on_nested_argument_regions() {
        let source = concat!(
            "# 😀 offsets include preceding lines\r\n",
            "  /execute as @e[tag=\"😀\"] run titleraw @s title {\"rawtext\": []}\r\n",
            "  execute if block ~ ~ ~ stone [\"open_bit\"=true] run say yes\n",
        );
        let catalog = CommandCatalog::bundled().unwrap();
        let index = CommandDocument::new(source);
        let mut observed = Vec::new();
        for line in index.lines() {
            let lexical = index.tokens(line);
            let regions = ArgumentRegions::new(
                &lexical,
                line.byte_range.start + line.trimmed_start,
                &catalog,
                &EmptySchemaProvider,
            );
            for region in regions.iter() {
                let kinds = [
                    ArgumentType::Selector,
                    ArgumentType::JsonData,
                    ArgumentType::BlockState,
                ];
                let Some(kind) = kinds.into_iter().find(|kind| {
                    let arguments = &region.arguments;
                    arguments.iter().any(|arg| arg.argument_type() == *kind)
                }) else {
                    continue;
                };
                let cursor = region.range.start + 1;
                let active = regions.at_cursor(cursor).unwrap();
                assert_eq!(active.range, region.range);
                assert!(active
                    .arguments
                    .iter()
                    .any(|arg| arg.argument_type() == kind));
                assert_eq!(
                    active.prefix(source, cursor),
                    source.get(region.range.start..cursor)
                );
                if kind == ArgumentType::BlockState {
                    assert_eq!(active.preceding_token.unwrap().word, "stone");
                }
                observed.push((kind, source[region.range].to_owned()));
            }
        }
        assert!(observed.contains(&(ArgumentType::JsonData, r#"{"rawtext": []}"#.into())));
        assert!(observed.contains(&(ArgumentType::Selector, "@e[tag=\"😀\"]".into())));
        assert!(observed.contains(&(ArgumentType::BlockState, r#"["open_bit"=true]"#.into())));
    }

    #[test]
    fn incomplete_containers_keep_their_argument_type_and_whitespace() {
        let catalog = CommandCatalog::bundled().unwrap();
        for (source, kind) in [
            (
                "execute as @e[hasitem=[{item=stone}, {quantity=",
                ArgumentType::Selector,
            ),
            (
                "execute as @s run titleraw @a title {\"rawtext\": [ ",
                ArgumentType::JsonData,
            ),
            (
                "setblock ~ ~ ~ stone [\"open_bit\"=",
                ArgumentType::BlockState,
            ),
        ] {
            let index = CommandDocument::new(source);
            let line = &index.lines()[0];
            let lexical = index.tokens(line);
            let regions = ArgumentRegions::new(&lexical, 0, &catalog, &EmptySchemaProvider);
            let active = regions.at_cursor(source.len()).unwrap();
            assert!(
                active
                    .arguments
                    .iter()
                    .any(|arg| arg.argument_type() == kind),
                "{source}"
            );
            assert!(active
                .prefix(source, source.len())
                .unwrap()
                .ends_with(if source.ends_with(' ') { " " } else { "=" }));
        }
        let source = "testfor @e[]  ";
        let index = CommandDocument::new(source);
        let lexical = index.tokens(&index.lines()[0]);
        let regions = ArgumentRegions::new(&lexical, 0, &catalog, &EmptySchemaProvider);
        assert!(regions.at_cursor(source.len()).is_none());
    }
}
