//! Semantic token requests: full, delta and range.

use crate::outbound::Encoding;
use crate::rpc::{encoded_response, typed_response};
use crate::semantic_tokens::{finalize_semantic_token_response, flat_data_to_tokens};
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
            return self.semantic_tokens.schedule(
                request_id,
                uri,
                version,
                range,
                previous_result_id,
                due,
            );
        }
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
            id,
            &uri,
            version,
            tokens,
            range,
            previous_result_id,
            Encoding::Value,
        )
        .into_iter()
        .map(Outbound::into_value)
        .collect()
    }

    /// Encode computed tokens as a full, delta or range response. Full data
    /// is kept even when answering with a delta, so the next request can diff
    /// against this result id.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn finish_semantic_tokens(
        &mut self,
        id: Option<Value>,
        uri: &str,
        version: i32,
        tokens: Box<[u32]>,
        range: Option<Range>,
        previous_result_id: Option<String>,
        encoding: Encoding,
    ) -> Vec<Outbound> {
        if range.is_some() {
            return encoded_response(
                id,
                &lsp_types::SemanticTokens {
                    result_id: None,
                    data: flat_data_to_tokens(&tokens),
                },
                encoding,
            );
        }
        let data = tokens.into_vec();
        let finalized = finalize_semantic_token_response(
            uri,
            version,
            &data,
            previous_result_id.as_deref(),
            Some(&self.semantic_token_results),
            previous_result_id.is_some(),
        );
        self.remember_semantic_tokens(uri, version, data);
        encoded_response(id, &finalized, encoding)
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
