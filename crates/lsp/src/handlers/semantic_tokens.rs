//! Semantic token requests: full, delta and range.

use crate::outbound::Encoding;
use crate::rpc::typed_response;
use crate::schedulers::{CompletedTokens, TokenReply};
use crate::{Dispatcher, Outbound};

use lsp_types::{
    Range, SemanticTokensDeltaParams, SemanticTokensParams, SemanticTokensRangeParams,
};
use serde_json::Value;

impl Dispatcher {
    /// Deferred requests are answered later by the semantic-token scheduler,
    /// so this returns wire responses rather than a typed result.
    pub(crate) fn semantic_tokens(
        &mut self,
        id: Option<Value>,
        params: SemanticTokensParams,
        range: Option<Range>,
    ) -> Vec<Value> {
        self.semantic_tokens_request(id, params.text_document.uri.to_string(), range, None)
    }

    pub(crate) fn semantic_tokens_delta(
        &mut self,
        id: Option<Value>,
        params: SemanticTokensDeltaParams,
    ) -> Vec<Value> {
        let uri = params.text_document.uri.to_string();
        self.semantic_tokens_request(id, uri, None, Some(params.previous_result_id))
    }

    fn semantic_tokens_request(
        &mut self,
        id: Option<Value>,
        uri: String,
        range: Option<Range>,
        previous_result_id: Option<String>,
    ) -> Vec<Value> {
        let Some(version) = self
            .analysis
            .document_info(&uri)
            .filter(|document| document.language.is_supported())
            .map(|document| document.version)
        else {
            return typed_response(id, lsp_types::SemanticTokens::default());
        };
        if self.defer_diagnostics {
            let Some(request_id) = id else {
                return Vec::new();
            };
            // Tokens wait with the document's diagnostics while its edits
            // settle; an unchanged document is answered at once.
            let due = self
                .diagnostics
                .pending_due(&uri)
                .unwrap_or_else(web_time::Instant::now);
            self.semantic_tokens
                .schedule(request_id, uri, version, range, previous_result_id, due);
            return Vec::new();
        }
        let Some(id) = id else {
            return Vec::new();
        };
        let tokens = self.analysis.semantic_token_data(
            &uri,
            range.map(|range| {
                (
                    (range.start.line, range.start.character),
                    (range.end.line, range.end.character),
                )
            }),
        );
        self.finish_semantic_tokens(
            CompletedTokens {
                replies: vec![TokenReply {
                    id,
                    previous_result_id,
                }],
                uri,
                version,
                tokens,
                range,
            },
            Encoding::Value,
        )
        .into_iter()
        .map(Outbound::into_value)
        .collect()
    }

    pub(crate) fn semantic_tokens_range(
        &mut self,
        id: Option<Value>,
        params: SemanticTokensRangeParams,
    ) -> Vec<Value> {
        let range = params.range;
        let params = SemanticTokensParams {
            work_done_progress_params: params.work_done_progress_params,
            partial_result_params: params.partial_result_params,
            text_document: params.text_document,
        };
        self.semantic_tokens(id, params, Some(range))
    }
}
