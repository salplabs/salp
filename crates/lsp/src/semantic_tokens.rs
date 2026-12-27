use lsp_types::SemanticToken;
use lsp_types::{
    SemanticTokens, SemanticTokensDelta, SemanticTokensEdit, SemanticTokensFullDeltaResult,
};
use std::collections::BTreeMap;
pub(crate) fn semantic_tokens_result_id(uri: &str, version: i32) -> String {
    format!("{uri}\0{version}")
}

/// Whether `result_id` was issued for `uri` by [`semantic_tokens_result_id`].
pub(crate) fn result_id_belongs_to(result_id: &str, uri: &str) -> bool {
    result_id.split('\0').next() == Some(uri)
}

/// Thin protocol delta adapter. `previous` is optional prior full-document data
/// keyed by result id and owned by the LSP request lifecycle.
pub(crate) fn finalize_semantic_token_response(
    uri: &str,
    version: i32,
    data: &[u32],
    previous_result_id: Option<&str>,
    previous: Option<&BTreeMap<String, (i32, Vec<u32>)>>,
    want_delta: bool,
) -> SemanticTokensFullDeltaResult {
    let result_id = semantic_tokens_result_id(uri, version);

    if want_delta {
        if let Some(prev_id) = previous_result_id {
            if let Some((_, prev_data)) = previous.and_then(|map| map.get(prev_id)) {
                let edits = diff_semantic_token_data(prev_data, data);
                return SemanticTokensFullDeltaResult::TokensDelta(SemanticTokensDelta {
                    result_id: Some(result_id),
                    edits,
                });
            }
        }
    }

    let tokens = SemanticTokens {
        result_id: Some(result_id),
        data: flat_data_to_tokens(data),
    };
    SemanticTokensFullDeltaResult::Tokens(tokens)
}

pub(crate) fn flat_data_to_tokens(data: &[u32]) -> Vec<SemanticToken> {
    data.as_chunks::<5>()
        .0
        .iter()
        .map(|chunk| SemanticToken {
            delta_line: chunk[0],
            delta_start: chunk[1],
            length: chunk[2],
            token_type: chunk[3],
            token_modifiers_bitset: chunk[4],
        })
        .collect()
}

pub(crate) fn diff_semantic_token_data(old: &[u32], new: &[u32]) -> Vec<SemanticTokensEdit> {
    let old_tokens = old.len() / 5;
    let new_tokens = new.len() / 5;
    let mut prefix_tokens = 0usize;
    while prefix_tokens < old_tokens && prefix_tokens < new_tokens {
        let old_chunk = &old[prefix_tokens * 5..(prefix_tokens + 1) * 5];
        let new_chunk = &new[prefix_tokens * 5..(prefix_tokens + 1) * 5];
        if old_chunk == new_chunk {
            prefix_tokens += 1;
        } else {
            break;
        }
    }
    let mut old_suffix = old_tokens;
    let mut new_suffix = new_tokens;
    while old_suffix > prefix_tokens && new_suffix > prefix_tokens {
        let old_chunk = &old[(old_suffix - 1) * 5..old_suffix * 5];
        let new_chunk = &new[(new_suffix - 1) * 5..new_suffix * 5];
        if old_chunk == new_chunk {
            old_suffix -= 1;
            new_suffix -= 1;
        } else {
            break;
        }
    }
    if prefix_tokens == old_tokens && prefix_tokens == new_tokens {
        return Vec::new();
    }
    let start = (prefix_tokens * 5) as u32;
    let delete_count = ((old_suffix - prefix_tokens) * 5) as u32;
    let insert_data = flat_data_to_tokens(&new[prefix_tokens * 5..new_suffix * 5]);
    vec![SemanticTokensEdit {
        start,
        delete_count,
        data: if insert_data.is_empty() {
            None
        } else {
            Some(insert_data)
        },
    }]
}

#[cfg(test)]
pub(crate) fn tokens_to_flat_data(tokens: &[SemanticToken]) -> Vec<u32> {
    tokens
        .iter()
        .flat_map(|token| {
            [
                token.delta_line,
                token.delta_start,
                token.length,
                token.token_type,
                token.token_modifiers_bitset,
            ]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_replaces_changed_suffix() {
        let old = vec![0, 0, 4, 0, 0, 0, 5, 3, 0, 0];
        let new = vec![0, 0, 4, 0, 0, 0, 8, 2, 0, 0];
        let edits = diff_semantic_token_data(&old, &new);
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].start, 5);
        assert_eq!(edits[0].delete_count, 5);
        assert_eq!(
            tokens_to_flat_data(edits[0].data.as_ref().unwrap()),
            vec![0, 8, 2, 0, 0]
        );
    }

    #[test]
    fn identical_arrays_produce_no_edits() {
        let data = vec![0, 0, 4, 0, 0];
        assert!(diff_semantic_token_data(&data, &data).is_empty());
    }
}
