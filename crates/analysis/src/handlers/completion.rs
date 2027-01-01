//! Completion and completion-resolution requests.

use crate::analysis::Analysis;
use crate::completion::{CompletionItems, CompletionOrigin};
use crate::features::{features, json_completion_list, CompletionRequest};
use crate::Language;

use lsp_types::{CompletionContext, CompletionItem, MarkupContent, MarkupKind, Position};
use salp_bedrock_catalog::BedrockCompletionTarget;

impl Analysis {
    /// Run the single completion-generation path. Documentation is a
    /// resolve-only setting; completion requests leave it disabled.
    pub fn completion_list_at(
        &self,
        uri: &str,
        position: Position,
        context: Option<&CompletionContext>,
        include_documentation: bool,
    ) -> Option<(CompletionItems, bool)> {
        Some(self.completion_list(&CompletionRequest {
            uri,
            document: self.document(uri)?,
            position,
            context,
            include_documentation,
            only_label: None,
        }))
    }

    fn completion_list(&self, request: &CompletionRequest<'_>) -> (CompletionItems, bool) {
        let document = request.document;
        if let Some(items) =
            crate::ignore_completion::ignore_completion(self, document, request.position)
        {
            return (CompletionItems::Items(items), false);
        }
        if document.language == Language::Json {
            return json_completion_list(self, request);
        }
        let (items, is_incomplete) = features(document.language).completion(self, request);
        (CompletionItems::Items(items), is_incomplete)
    }

    /// [`Self::completion_list_at`] as protocol items.
    pub fn completion_items_at(
        &self,
        uri: &str,
        position: Position,
        context: Option<&CompletionContext>,
        include_documentation: bool,
    ) -> Option<(Vec<CompletionItem>, bool)> {
        let (items, is_incomplete) =
            self.completion_list_at(uri, position, context, include_documentation)?;
        Some((items.into_vec(), is_incomplete))
    }

    /// Whether `item` of the request `origin` can still get documentation.
    pub fn can_resolve_completion_item(
        &self,
        origin: &CompletionOrigin,
        item: &CompletionItem,
    ) -> bool {
        self.document(&origin.uri).is_some_and(|document| {
            // Typing on narrows a list of properties without another request.
            // The place it was made for is still in the name then.
            document.version == origin.version
                || document.language == Language::Json
                    && item.kind == Some(lsp_types::CompletionItemKind::PROPERTY)
                    && is_typing_property(document, origin.position, &item.label)
        })
    }

    /// `item`, which the request `origin` offered, with documentation. Ask
    /// [`Self::can_resolve_completion_item`] first.
    pub fn resolve_completion_item(
        &self,
        origin: &CompletionOrigin,
        index: usize,
        item: CompletionItem,
    ) -> CompletionItem {
        let Some(document) = self.document(&origin.uri) else {
            return item;
        };
        let snapshot = document.effective_snapshot();
        let offset = snapshot.position_to_offset(&document.text, origin.position);
        // The item is complete apart from its documentation, which the schema
        // has by name. Functions and all of a command come from embedded
        // providers and use the documentation-aware path below.
        if document.language == Language::Json
            && item.kind != Some(lsp_types::CompletionItemKind::FUNCTION)
            && !snapshot.is_in_embedded_command(offset)
        {
            let mut resolved = item;
            if let Some(catalog) = self.bedrock.as_ref() {
                let target = match resolved.kind {
                    Some(lsp_types::CompletionItemKind::PROPERTY) => {
                        Some(BedrockCompletionTarget::Property {
                            name: resolved.label.clone(),
                            include_values: false,
                        })
                    }
                    Some(lsp_types::CompletionItemKind::VALUE) => {
                        Some(BedrockCompletionTarget::Value(resolved.label.clone()))
                    }
                    _ => None,
                };
                if let (Some(target), Some(definition)) = (target, snapshot.schema_context()) {
                    let source = snapshot.source.as_ref();
                    let instance = snapshot.json_instance_for_completion();
                    let location = match snapshot.json_index() {
                        Some(index)
                            if index.has_path_index()
                                && instance
                                    .and_then(|v| v.document_of(source))
                                    .is_some_and(|doc| doc.issues().is_empty()) =>
                        {
                            index.path_at_offset(source, offset)
                        }
                        _ => crate::completion::object_path(source, offset, instance),
                    };
                    let context = self.completion_validation_context(
                        &origin.uri,
                        &document.text,
                        document.version,
                        snapshot,
                    );
                    let documentation = catalog
                        .resolve_schema(definition, context.as_ref())
                        .and_then(|schema| {
                            schema.completion_documentation(&location, instance, &target)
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
            return resolved;
        }
        let (items, _) = self.completion_list(&CompletionRequest {
            uri: &origin.uri,
            document,
            position: origin.position,
            context: origin.context.as_ref(),
            include_documentation: true,
            only_label: Some(&item.label),
        });
        let items = items.into_vec();
        let Some(mut resolved) = requested_item(&items, index, &item).cloned() else {
            return item;
        };
        resolved.data = item.data;
        resolved
    }
}

/// Check the whole name: the old cursor can be just before its opening quote.
fn is_typing_property(
    document: &crate::documents::Document,
    position: Position,
    label: &str,
) -> bool {
    let snapshot = document.effective_snapshot();
    let source = snapshot.source.as_ref();
    let offset = snapshot.line_index.offset(source.len(), position);
    snapshot.json_index().is_some_and(|index| {
        let Some(mut range) =
            crate::completion::schema_property_replace_range(source, offset, index)
        else {
            return false;
        };
        if range.is_empty() && source.as_bytes().get(offset) == Some(&b'"') {
            range.end += 1;
        }
        let name = crate::completion::property_completion_range(source, range, label);
        let prefix = crate::completion::completion_prefix(source, &name);
        let end = name.end - usize::from(source[name].ends_with('"'));
        end > offset
            && !prefix.is_empty()
            && prefix.len() < label.len()
            && label.starts_with(&prefix)
    })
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
