//! Completion and completion-resolution requests.

use crate::analysis::Analysis;
use crate::completion::{
    is_typing_property, CompletionMenu, CompletionOrigin, CompletionResult, Resolve, SchemaTarget,
};
use crate::features::{features, CompletionRequest};
use crate::Language;

use lsp_types::{CompletionContext, CompletionItem, MarkupContent, MarkupKind, Position};
use salp_bedrock_catalog::BedrockCompletionTarget;

impl Analysis {
    /// Keep the provider's lookup key once for the whole menu.
    pub fn completion_list_at(
        &self,
        uri: String,
        position: Position,
        context: Option<CompletionContext>,
    ) -> Option<CompletionMenu> {
        let document = self.document(&uri)?;
        let language = document.language;
        if !language.is_supported() {
            return None;
        }
        let result = self.completion_list(&CompletionRequest {
            uri: &uri,
            document,
            position,
            context: context.as_ref(),
            include_documentation: false,
            only_label: None,
        });
        let origin = CompletionOrigin {
            uri,
            version: document.version,
            position,
            context,
            resolve: result.resolve,
        };
        Some(CompletionMenu {
            items: result.items,
            is_incomplete: result.is_incomplete,
            origin,
            language,
        })
    }

    fn completion_list(&self, request: &CompletionRequest<'_>) -> CompletionResult {
        let document = request.document;
        if let Some(items) =
            crate::ignore_completion::ignore_completion(self, document, request.position)
        {
            return CompletionResult::complete(items);
        }
        let mut result = features(document.language).completion(self, request);
        if matches!(document.language, Language::Extension | Language::Lang) {
            result.resolve = Resolve::Language;
        }
        result
    }

    /// [`Self::completion_list_at`] as protocol items.
    pub fn completion_items_at(
        &self,
        uri: &str,
        position: Position,
        context: Option<&CompletionContext>,
        include_documentation: bool,
    ) -> Option<(Vec<CompletionItem>, bool)> {
        let result = self.completion_list(&CompletionRequest {
            uri,
            document: self.document(uri)?,
            position,
            context,
            include_documentation,
            only_label: None,
        });
        Some((result.items.into_vec(), result.is_incomplete))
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
        let mut item = item;
        let (location, target, argument) = match &origin.resolve {
            Resolve::Ready => return item,
            Resolve::Molang => {
                item.documentation = salp_molang::language_service::completion_documentation(
                    &self.services(&origin.uri).molang.schema,
                    &item.label,
                );
                return item;
            }
            Resolve::Transformer => {
                if item.kind == Some(lsp_types::CompletionItemKind::FUNCTION) {
                    item.documentation = item.detail.clone().map(|value| {
                        lsp_types::Documentation::MarkupContent(MarkupContent {
                            kind: MarkupKind::Markdown,
                            value,
                        })
                    });
                }
                return item;
            }
            Resolve::Schema {
                path,
                target,
                argument,
            } => (path, target, argument),
            Resolve::Language | Resolve::Command => {
                return self.resolve_language_item(origin, document, index, item);
            }
        };
        let host = document.effective_snapshot();
        let Some(catalog) = self.bedrock.as_ref() else {
            return item;
        };
        let inner;
        let (definition, instance, context, source, index) = if let Some(argument) = argument {
            let commands = if document.language == Language::Mcfunction {
                std::slice::from_ref(host.standalone_command())
            } else {
                host.embedded_mcfunction()
            };
            let Some(text) = commands
                .iter()
                .find(|entry| entry.embedded.source_span().start == argument.host_start)
                .and_then(|entry| entry.embedded.command().get(argument.range.clone()))
            else {
                return item;
            };
            inner = salp_json::JsonDocument::parse(text);
            (
                argument.schema.as_str(),
                inner.root().map(crate::documents::JsonInstance::Node),
                None,
                inner.revision(),
                None,
            )
        } else {
            let Some(definition) = host.schema_context() else {
                return item;
            };
            (
                definition,
                host.json_instance_for_completion(),
                self.completion_validation_context(
                    &origin.uri,
                    &document.text,
                    document.version,
                    host,
                ),
                &host.source,
                host.json_index(),
            )
        };
        let recovered;
        let location = if let Some(path) = location {
            path
        } else {
            let Some(path) = target.path(source, instance, index) else {
                return item;
            };
            recovered = path;
            &recovered
        };
        let target = match target {
            SchemaTarget::Property { .. } => BedrockCompletionTarget::Property {
                name: item.label.clone(),
                include_values: false,
            },
            SchemaTarget::Value { .. } => BedrockCompletionTarget::Value(item.label.clone()),
        };
        let documentation = catalog
            .resolve_schema(definition, context.as_ref())
            .and_then(|schema| schema.completion_documentation(location, instance, &target));
        if let Ok(Some(documentation)) = documentation {
            if item.detail.is_none() {
                item.detail = documentation.detail;
            }
            let card = match &target {
                BedrockCompletionTarget::Property { name, .. } => {
                    documentation.documentation.as_deref().map(|body| {
                        salp_bedrock_catalog::format_property_card(name, None, Some(body), &[])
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
                item.documentation = Some(lsp_types::Documentation::MarkupContent(MarkupContent {
                    kind: MarkupKind::Markdown,
                    value,
                }));
            }
        }

        item
    }

    fn resolve_language_item(
        &self,
        origin: &CompletionOrigin,
        document: &crate::documents::Document,
        index: usize,
        item: CompletionItem,
    ) -> CompletionItem {
        let request = CompletionRequest {
            uri: &origin.uri,
            document,
            position: origin.position,
            context: origin.context.as_ref(),
            include_documentation: true,
            only_label: Some(&item.label),
        };
        let result = if matches!(origin.resolve, Resolve::Command) {
            crate::features::command_completion(self, &request)
        } else {
            self.completion_list(&request)
        };
        let items = result.items.into_vec();
        let Some(mut resolved) = requested_item(&items, index, &item).cloned() else {
            return item;
        };
        if matches!(origin.resolve, Resolve::Command) {
            let mut item = item;
            item.documentation = resolved.documentation;
            item.detail = resolved.detail;
            return item;
        }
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
