//! Projection over the IR: only dynamic objects, and the paths to them, are
//! rebuilt in a context; everything else is linked in place.

use super::{
    builder::{SCHEMA_KEYWORDS, SCHEMA_MAPS},
    Builder, NodeId, Schema, SchemaArc, Tag, Tree, Word,
};
use crate::{schema_keywords::BedrockSchemaContext, BedrockSchemaError};
use serde_json::Value;
use std::{collections::HashMap, sync::Arc};

/// `root` projected in `context`: itself when nothing below it is dynamic,
/// else an overlay chunk linking to `root`'s chunk for everything that
/// projects as authored.
pub(crate) fn project(
    root: &SchemaArc,
    context: &BedrockSchemaContext,
    validation: bool,
) -> Result<SchemaArc, BedrockSchemaError> {
    if !root.get().has_dynamic() {
        return Ok(root.clone());
    }
    let chunk = Arc::clone(root.chunk());
    let mut links = vec![Arc::clone(&chunk)];
    links.extend(chunk.links().iter().take(super::MAX_LINKS - 1).cloned());
    let mut projector = Projector {
        context,
        validation,
        builder: Builder::new(links),
        memo: HashMap::new(),
    };
    let word = projector.rebuild(root.get())?;
    Ok(SchemaArc::new(Arc::new(projector.builder.finish()), word))
}

struct Projector<'c> {
    context: &'c BedrockSchemaContext,
    validation: bool,
    builder: Builder,
    /// Rebuilt nodes by identity: a shared dynamic node projects once.
    memo: HashMap<NodeId, Word>,
}

impl Projector<'_> {
    fn rebuild(&mut self, node: Schema<'_>) -> Result<Word, BedrockSchemaError> {
        if !node.has_dynamic() {
            return Ok(self.builder.import(node));
        }
        if let Some(&word) = self.memo.get(&node.id()) {
            return Ok(word);
        }
        let word = match node.tag() {
            Tag::Dynamic => {
                let mut members = Tree::members(node).expect("dynamic nodes are objects");
                crate::schema_keywords::project_object(
                    &mut members,
                    self.context,
                    self.validation,
                )?;
                self.schema_object(members)?
            }
            Tag::Object => {
                let object = node.as_object().expect("object");
                let mut members = Vec::with_capacity(object.len());
                for member in 0..object.len() {
                    let key = self.builder.import(object.key_node(member));
                    let (_, value) = object.member(member).expect("in range");
                    members.push((key, self.rebuild(value)?));
                }
                self.builder.object(members, false)
            }
            Tag::Array => {
                let mut items = Vec::new();
                for item in node.as_array().expect("array") {
                    items.push(self.rebuild(item)?);
                }
                self.builder.array(items)
            }
            _ => self.builder.import(node),
        };
        self.memo.insert(node.id(), word);
        Ok(word)
    }

    /// A projected object's members, each written by its position.
    fn schema_object(
        &mut self,
        members: Vec<(String, Tree<'_>)>,
    ) -> Result<Word, BedrockSchemaError> {
        let mut words = Vec::with_capacity(members.len());
        for (key, member) in members {
            let value = if SCHEMA_MAPS.contains(&key.as_str()) {
                self.map(member)?
            } else if SCHEMA_KEYWORDS.contains(&key.as_str()) {
                self.schema(member)?
            } else {
                member.encode(&mut self.builder)
            };
            words.push((self.builder.key(&key), value));
        }
        Ok(self.builder.object(words, false))
    }

    /// A subschema: values projection added are projected here.
    fn schema(&mut self, tree: Tree<'_>) -> Result<Word, BedrockSchemaError> {
        match tree {
            Tree::Node(node) => self.rebuild(node),
            Tree::Value(mut value) => {
                crate::schema_keywords::project_schema(&mut value, self.context, self.validation)?;
                Ok(self.builder.value(&value))
            }
            Tree::Object(members) => self.schema_object(members),
            Tree::Array(items) => {
                let mut words = Vec::with_capacity(items.len());
                for item in items {
                    words.push(self.schema(item)?);
                }
                Ok(self.builder.array(words))
            }
        }
    }

    /// A map of subschemas, such as `properties`.
    fn map(&mut self, tree: Tree<'_>) -> Result<Word, BedrockSchemaError> {
        match tree {
            Tree::Node(node) => self.rebuild(node),
            Tree::Value(Value::Object(map)) => {
                let mut words = Vec::with_capacity(map.len());
                for (key, mut child) in map {
                    crate::schema_keywords::project_schema(
                        &mut child,
                        self.context,
                        self.validation,
                    )?;
                    words.push((self.builder.key(&key), self.builder.value(&child)));
                }
                Ok(self.builder.object(words, false))
            }
            Tree::Object(members) => {
                let mut words = Vec::with_capacity(members.len());
                for (key, child) in members {
                    let child = self.schema(child)?;
                    words.push((self.builder.key(&key), child));
                }
                Ok(self.builder.object(words, false))
            }
            other => Ok(other.encode(&mut self.builder)),
        }
    }
}

/// Whether completion over projected `schema` offers generated values
/// (UUIDs), so its results must never be reused. Every schema position is
/// read.
pub(crate) fn has_volatile_completion_projected(schema: Schema<'_>) -> bool {
    if schema
        .get("x-salp-completion")
        .and_then(|completion| completion.get("source"))
        .and_then(Schema::as_str)
        == Some("uuid")
    {
        return true;
    }
    if let Some(array) = schema.as_array() {
        return array.iter().any(has_volatile_completion_projected);
    }
    SCHEMA_MAPS.iter().any(|keyword| {
        schema
            .get(keyword)
            .and_then(Schema::as_object)
            .is_some_and(|children| children.values().any(has_volatile_completion_projected))
    }) || SCHEMA_KEYWORDS.iter().any(|keyword| {
        schema
            .get(keyword)
            .is_some_and(has_volatile_completion_projected)
    })
}
