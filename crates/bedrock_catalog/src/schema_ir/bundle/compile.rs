//! Splitting compiled documents into chunks, for `cargo bedrock-data`.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::{chunk_path, COMMON, INDEX, INDEX_MAGIC, STANDALONE, VANILLA_NAMES};
use crate::schema_ir::{index, word, Builder, Chunk, NodeId, Tag, Word};
use std::{collections::HashMap, sync::Arc};

/// Shared documents that list the names vanilla has get chunks of their own:
/// they are most of what entries share, and few requests read them. The first
/// prefix of a document's key names its chunk.
const NAME_LISTS: [(&str, &str); 3] = [
    ("bedrock/schema/general/vanilla/paths.json", "vanillaPaths"),
    (
        "bedrock/schema/general/vanilla/identifiers.json",
        "vanillaIdentifiers",
    ),
    (VANILLA_NAMES, "vanillaNames"),
];

/// The place of document `key`'s chunk in [`NAME_LISTS`].
#[inline]
fn name_list(key: &str) -> Option<usize> {
    NAME_LISTS
        .iter()
        .position(|(prefix, _)| key.starts_with(prefix))
}

/// One document to compile.
pub(crate) struct Source<'v> {
    pub(crate) key: &'v str,
    pub(crate) value: &'v serde_json::Value,
    /// The document as validation reads it, where that differs: objects
    /// validation projects alike in every context, projected.
    pub(crate) validation: Option<&'v serde_json::Value>,
    /// Documents its `$ref`s name.
    pub(crate) references: Vec<String>,
}

/// Compile `documents` into the index and its chunks, as `(bundle path
/// under compiled/, bytes)`. `entries` are the file definitions' schema
/// entries, `(definition id, root document)`. `dynamic` decides which schema
/// objects projection rewrites, and `validation_dynamic` which of those it
/// still rewrites in a document's validation form.
#[inline]
pub(crate) fn compile(
    documents: &[Source<'_>],
    entries: &[(String, String)],
    dynamic: &dyn Fn(&serde_json::Map<String, serde_json::Value>) -> bool,
    validation_dynamic: &dyn Fn(&serde_json::Map<String, serde_json::Value>) -> bool,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    // One table over everything first, so equal nodes are equal words, and
    // a document's two forms share all they have in common.
    let mut global = Builder::new(Vec::new());
    let roots: Vec<[Word; 2]> = documents
        .iter()
        .map(|document| {
            let raw = global.schema(document.value, dynamic);
            let validation = document.validation.map_or(raw, |validation| {
                global.schema(validation, validation_dynamic)
            });
            [raw, validation]
        })
        .collect();
    let global = global.finish();

    let mut names = vec![COMMON.to_owned(), STANDALONE.to_owned()];
    let positions: HashMap<&str, usize> = documents
        .iter()
        .enumerate()
        .map(|(position, document)| (document.key, position))
        .collect();
    // Which chunk each document belongs to: the one entry reaching it, the
    // common chunk when several do, the standalone chunk when none does.
    let mut owners = vec![Owner::None; documents.len()];
    for (definition, root) in entries {
        let Some(&start) = positions.get(root.as_str()) else {
            continue;
        };
        // Chunk files are named after definitions, beside the index.
        if [COMMON, STANDALONE, "index"].contains(&definition.as_str()) {
            return Err(format!(
                "file definition id {definition} names a reserved chunk"
            ));
        }
        if names.contains(definition) {
            return Err(format!("file definition {definition} is listed twice"));
        }
        names.push(definition.clone());
        let chunk = names.len() as u32 - 1;
        let mut seen = vec![false; documents.len()];
        let mut stack = vec![start];
        while let Some(position) = stack.pop() {
            if std::mem::replace(&mut seen[position], true) {
                continue;
            }
            owners[position] = owners[position].merge(Owner::Chunk(chunk));
            stack.extend(
                documents[position]
                    .references
                    .iter()
                    .filter_map(|key| positions.get(key.as_str()).copied()),
            );
        }
    }
    let lists = names.len();
    names.extend(NAME_LISTS.map(|(_, chunk)| chunk.to_owned()));
    for (owner, document) in owners.iter_mut().zip(documents) {
        *owner = match (*owner, name_list(document.key)) {
            (Owner::None, _) => Owner::Chunk(1),
            (Owner::Common, Some(list)) => Owner::Chunk((lists + list) as u32),
            (owner, _) => owner,
        };
    }

    // Which chunk each node belongs to: its documents' one chunk, or the
    // common one.
    let mut labels = Labels::new(&global);
    for (position, document_roots) in roots.iter().enumerate() {
        for &root in document_roots {
            labels.mark(&global, root, owners[position]);
        }
        if name_list(documents[position].key).is_some() {
            labels.share_texts(&global, document_roots[0]);
        }
    }

    let mut common = Builder::new(Vec::new());
    for &root in roots.iter().flatten() {
        labels.import_common(&global, root, &mut common);
    }
    let known: Vec<(NodeId, Word)> = common
        .imported_words()
        .map(|(id, word)| (id, linked(word)))
        .collect();
    let common_roots: HashMap<usize, [Word; 2]> = roots
        .iter()
        .enumerate()
        .filter(|&(position, _)| owners[position] == Owner::Common)
        .map(|(position, document_roots)| {
            (
                position,
                document_roots.map(|root| common.import(global.node(root))),
            )
        })
        .collect();
    let common = Arc::new(common.finish());

    let mut chunks: Vec<Option<Builder>> = (0..names.len())
        .map(|at| {
            (at > 0).then(|| {
                let mut builder = Builder::new(vec![Arc::clone(&common)]);
                for &(id, word) in &known {
                    builder.know(id, word);
                }
                builder
            })
        })
        .collect();
    let mut index = Vec::with_capacity(documents.len());
    for (position, document) in documents.iter().enumerate() {
        let (chunk, [root, validation]) = match owners[position] {
            Owner::Common => (0, common_roots[&position]),
            Owner::Chunk(chunk) => {
                let builder = chunks[chunk as usize].as_mut().expect("entry builder");
                (
                    chunk,
                    roots[position].map(|root| builder.import(global.node(root))),
                )
            }
            Owner::None => unreachable!("every document has a chunk"),
        };
        index.push((document.key, chunk, root, validation));
    }
    index.sort_by(|a, b| a.0.cmp(b.0));

    let mut outputs = vec![(chunk_path(COMMON), common_bytes(&common))];
    for (at, builder) in chunks.into_iter().enumerate().skip(1) {
        let builder = builder.expect("entry builder");
        outputs.push((chunk_path(&names[at]), builder.into_bytes()));
    }
    let mut bytes = INDEX_MAGIC.to_vec();
    let text = |bytes: &mut Vec<u8>, text: &str| {
        bytes.extend_from_slice(&(text.len() as u32).to_le_bytes());
        bytes.extend_from_slice(text.as_bytes());
    };
    bytes.extend_from_slice(&(names.len() as u32).to_le_bytes());
    for name in &names {
        text(&mut bytes, name);
    }
    bytes.extend_from_slice(&(index.len() as u32).to_le_bytes());
    for (key, chunk, root, validation) in index {
        text(&mut bytes, key);
        // No document flags are defined yet.
        for field in [chunk, root, validation, 0] {
            bytes.extend_from_slice(&field.to_le_bytes());
        }
    }
    outputs.insert(0, (INDEX.to_owned(), bytes));
    Ok(outputs)
}

/// A common chunk's word as entry chunks reference it.
#[inline]
fn linked(local: Word) -> Word {
    match Tag::of(local) {
        Some(Tag::Const | Tag::Int | Tag::Keyword) | None => local,
        Some(tag) => word(tag, 1, index(local)),
    }
}

#[inline]
fn common_bytes(common: &Chunk) -> Vec<u8> {
    common.bytes.to_vec()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Owner {
    None,
    Common,
    Chunk(u32),
}

impl Owner {
    #[inline]
    fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::None, other) | (other, Self::None) => other,
            (a, b) if a == b => a,
            _ => Self::Common,
        }
    }
}

/// Owners of the global table's strings, numbers and aggregates.
struct Labels {
    strings: Vec<Owner>,
    numbers: Vec<Owner>,
    aggregates: Vec<Owner>,
}

impl Labels {
    #[inline]
    fn new(global: &Chunk) -> Self {
        let s = global.sections;
        Self {
            strings: vec![Owner::None; s.string_count as usize],
            numbers: vec![Owner::None; s.number_count as usize],
            aggregates: vec![Owner::None; s.word_count as usize],
        }
    }

    #[inline]
    fn slot(&mut self, word: Word) -> Option<&mut Owner> {
        let at = index(word);
        match Tag::of(word)? {
            Tag::String => self.strings.get_mut(at),
            Tag::Number => self.numbers.get_mut(at),
            Tag::Array | Tag::Object | Tag::Dynamic => self.aggregates.get_mut(at),
            Tag::Const | Tag::Int | Tag::Keyword => None,
        }
    }

    #[inline]
    fn owner(&self, word: Word) -> Owner {
        let at = index(word);
        match Tag::of(word) {
            Some(Tag::String) => self.strings[at],
            Some(Tag::Number) => self.numbers[at],
            Some(Tag::Array | Tag::Object | Tag::Dynamic) => self.aggregates[at],
            _ => Owner::Common,
        }
    }

    /// Mark `word` and everything below it as used by `owner`.
    #[inline]
    fn mark(&mut self, global: &Chunk, word: Word, owner: Owner) {
        let mut stack = vec![word];
        while let Some(word) = stack.pop() {
            let Some(slot) = self.slot(word) else {
                continue;
            };
            let merged = slot.merge(owner);
            if merged == *slot {
                continue;
            }
            *slot = merged;
            if let Some(children) = children(global, word) {
                stack.extend(children);
            }
        }
    }

    /// Keep the texts of the schemas below `word` in the common chunk: the
    /// menus of other chunks show the description of a list they refer to.
    #[inline]
    fn share_texts(&mut self, global: &Chunk, word: Word) {
        let mut stack = vec![word];
        while let Some(word) = stack.pop() {
            let Some(object) = global.node(word).as_object() else {
                continue;
            };
            for member in 0..object.len() {
                let (_, value) = object.member(member).expect("in range");
                match value.tag() {
                    Tag::String => self.mark(global, value.word(), Owner::Common),
                    _ => stack.push(value.word()),
                }
            }
        }
    }

    /// Import every common node reachable from `word` into `common`.
    #[inline]
    fn import_common(&self, global: &Chunk, word: Word, common: &mut Builder) {
        // Depth first in document order, so strings keep their locality.
        let mut stack = vec![word];
        let mut seen = std::collections::HashSet::new();
        while let Some(word) = stack.pop() {
            if matches!(
                Tag::of(word),
                Some(Tag::Const | Tag::Int | Tag::Keyword) | None
            ) || !seen.insert(word)
            {
                continue;
            }
            if self.owner(word) == Owner::Common {
                common.import(global.node(word));
            } else if let Some(children) = children(global, word) {
                stack.extend(children.into_iter().rev());
            }
        }
    }
}

/// The key and value words of an aggregate of the global table.
#[inline]
fn children(global: &Chunk, word: Word) -> Option<Vec<Word>> {
    let node = global.node(word);
    match node.tag() {
        Tag::Array => Some(node.as_array()?.iter().map(|item| item.word()).collect()),
        Tag::Object | Tag::Dynamic => {
            let object = node.as_object()?;
            Some(
                (0..object.len())
                    .flat_map(|member| {
                        let key = object.key_node(member).word();
                        let (_, value) = object.member(member).expect("in range");
                        [key, value.word()]
                    })
                    .collect(),
            )
        }
        _ => None,
    }
}
