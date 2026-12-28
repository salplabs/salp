//! Completion and completion-resolution requests.

use crate::analysis::Analysis;
use crate::completion::CompletionOrigin;
use crate::documents::Document;
use crate::features::{features, CompletionRequest};
use crate::Language;

use std::sync::Arc;

use lsp_types::{CompletionContext, CompletionItem, MarkupContent, MarkupKind, Position};
use salp_bedrock_catalog::BedrockCompletionTarget;

/// Whether only one or two characters of a word are typed. Fuzzy matching is
/// stricter for those than for longer words, so typing on can match names that
/// this answer leaves out, and clients have to ask again.
fn is_short_query(document: &Document, position: Position) -> bool {
    let offset = document
        .effective_snapshot()
        .position_to_offset(&document.text, position);
    let typed = document.text.as_bytes()[..offset]
        .iter()
        .rev()
        .take(3)
        .take_while(|byte| byte.is_ascii_alphanumeric() || **byte == b'_' || !byte.is_ascii())
        .count();
    (1..=2).contains(&typed)
}

impl Analysis {
    /// Run the single completion-generation path used by both completion and
    /// completionItem/resolve. Documentation is an explicit resolve-only
    /// setting; ordinary completion requests leave it disabled.
    pub fn completion_items_at(
        &self,
        uri: &str,
        position: Position,
        context: Option<&CompletionContext>,
        include_documentation: bool,
    ) -> Option<(Vec<CompletionItem>, bool)> {
        let document = self.document(uri)?;
        let (items, is_incomplete) = features(document.language).completion(
            self,
            &CompletionRequest {
                uri,
                document,
                position,
                context,
                include_documentation,
            },
        );
        let is_incomplete =
            is_incomplete || (!items.is_empty() && is_short_query(document, position));
        Some((items, is_incomplete))
    }

    /// Like [`Self::completion_items_at`], but keeps cached JSON completion
    /// lists borrowed behind `Arc` so transports can serialize straight from
    /// the cached items without cloning every entry first.
    pub fn shared_completion_items_at(
        &self,
        uri: &str,
        position: Position,
        context: Option<&CompletionContext>,
        include_documentation: bool,
    ) -> Option<(Arc<[CompletionItem]>, bool)> {
        let document = self.document(uri)?;
        let request = CompletionRequest {
            uri,
            document,
            position,
            context,
            include_documentation,
        };
        if document.language == Language::Json {
            let (items, is_incomplete) = crate::features::shared_json_completions(self, &request);
            let is_incomplete =
                is_incomplete || (!items.is_empty() && is_short_query(document, position));
            return Some((items, is_incomplete));
        }
        let (items, is_incomplete) = features(document.language).completion(self, &request);
        let is_incomplete =
            is_incomplete || (!items.is_empty() && is_short_query(document, position));
        Some((Arc::from(items), is_incomplete))
    }

    /// Recover one completion item from the request that produced it, with
    /// documentation filled in.
    pub fn resolve_completion_item(
        &self,
        origin: CompletionOrigin,
        item: CompletionItem,
    ) -> CompletionItem {
        let Some(document) = self.document(&origin.uri) else {
            return item;
        };
        if document.version != origin.version {
            return item;
        }
        // JSON completion requests are already cached without documentation.
        // Resolving one of those items should only recover the selected
        // candidate, not regenerate a complete schema completion list with
        // documentation enabled. Functions come from embedded providers
        // and use the documentation-aware resolve path below.
        if document.language == Language::Json
            && item.kind != Some(lsp_types::CompletionItemKind::FUNCTION)
        {
            let (items, _) = crate::features::shared_json_completions(
                self,
                &CompletionRequest {
                    uri: &origin.uri,
                    document,
                    position: origin.position,
                    context: origin.context.as_ref(),
                    include_documentation: false,
                },
            );
            let Some(mut resolved) = requested_item(&items, origin.index, &item).cloned() else {
                return item;
            };
            if let Some(catalog) = self.bedrock.as_ref() {
                let snapshot = document.effective_snapshot();
                let source = snapshot.source.as_ref();
                let offset = snapshot.line_index.offset(source.len(), origin.position);
                // The location completion read the item at.
                let location = crate::completion::object_path(
                    source,
                    offset,
                    snapshot.json_instance_for_completion(),
                );
                let definition = snapshot.schema_context();
                if let Some(definition) = definition {
                    let context = self.completion_validation_context(
                        &origin.uri,
                        &document.text,
                        document.version,
                        snapshot,
                    );
                    let target = match item.kind {
                        Some(lsp_types::CompletionItemKind::PROPERTY) => {
                            Some(BedrockCompletionTarget::Property {
                                name: item.label.clone(),
                                include_values: false,
                            })
                        }
                        Some(lsp_types::CompletionItemKind::VALUE) => {
                            Some(BedrockCompletionTarget::Value(item.label.clone()))
                        }
                        _ => None,
                    };
                    if let Some(target) = target {
                        let documentation = catalog
                            .resolve_schema(definition, context.as_ref())
                            .and_then(|schema| {
                                schema.completion_documentation(
                                    &location,
                                    snapshot.json_instance_for_completion(),
                                    &target,
                                )
                            });
                        if let Ok(Some(documentation)) = documentation {
                            if resolved.detail.is_none() {
                                resolved.detail = documentation.detail;
                            }
                            let card = match &target {
                                BedrockCompletionTarget::Property { name, .. } => {
                                    documentation.documentation.as_deref().map(|body| {
                                        salp_bedrock_catalog::format_property_card(
                                            name,
                                            None,
                                            Some(body),
                                            &[],
                                        )
                                    })
                                }
                                BedrockCompletionTarget::Value(label) => {
                                    Some(salp_bedrock_catalog::format_value_card(
                                        label,
                                        documentation.documentation.as_deref(),
                                    ))
                                }
                            };
                            if let Some(value) = card {
                                resolved.documentation =
                                    Some(lsp_types::Documentation::MarkupContent(MarkupContent {
                                        kind: MarkupKind::Markdown,
                                        value,
                                    }));
                            }
                        }
                    }
                }
            }
            resolved.data = item.data;
            return resolved;
        }
        let Some((items, _)) =
            self.completion_items_at(&origin.uri, origin.position, origin.context.as_ref(), true)
        else {
            return item;
        };
        let Some(mut resolved) = requested_item(&items, origin.index, &item).cloned() else {
            return item;
        };
        resolved.data = item.data;
        resolved
    }
}

/// The item in a regenerated list that `item` came from. A project change
/// since the request can add or remove candidates and move it.
fn requested_item<'a>(
    items: &'a [CompletionItem],
    index: usize,
    item: &CompletionItem,
) -> Option<&'a CompletionItem> {
    let same =
        |candidate: &&CompletionItem| candidate.label == item.label && candidate.kind == item.kind;
    items
        .get(index)
        .filter(same)
        .or_else(|| items.iter().find(same))
}
