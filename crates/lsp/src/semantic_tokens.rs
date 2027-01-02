//! Analysis already returns the flat u32 stream required by LSP. Both full
//! replies and delta inserts borrow it until serialization finishes.
use crate::outbound::Encoding;
use crate::rpc::{encoded_response, shared_response};
use crate::schedulers::{CompletedTokens, TokenReply};
use crate::{Dispatcher, Outbound};
use serde::Serialize;

#[derive(Debug)]
pub(crate) struct TokenRevision {
    id: String,
    version: i32,
    data: Box<[u32]>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Full<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    result_id: Option<&'a str>,
    data: &'a [u32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Delta<'a> {
    result_id: &'a str,
    edits: &'a [Edit<'a>],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Edit<'a> {
    start: u32,
    delete_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<&'a [u32]>,
}

impl Dispatcher {
    pub(crate) fn finish_semantic_tokens(
        &mut self,
        done: CompletedTokens,
        encoding: Encoding,
    ) -> Vec<Outbound> {
        let CompletedTokens {
            uri,
            version,
            tokens,
            range,
            replies,
        } = done;
        let mut responses = Vec::with_capacity(replies.len());
        let history = self.semantic_token_results.get(&uri);
        // Saves and reopens can change the text without advancing the version.
        // Repeated reads of one revision must not evict other views' baselines.
        let repeated = history
            .and_then(|rows| rows.last())
            .filter(|row| range.is_none() && row.version == version && row.data == tokens);
        let issued = (range.is_none() && repeated.is_none()).then(|| {
            self.next_token_result += 1;
            format!("{uri}\0{}", self.next_token_result)
        });
        let result_id = issued
            .as_deref()
            .or_else(|| repeated.map(|row| row.id.as_str()));
        let full = Full {
            result_id,
            data: &tokens,
        };
        // For simultaneous full requests, encode the payload once. The
        // envelopes still carry each view's own JSON-RPC id.
        let share = encoding == Encoding::Json && replies.len() > 1;
        let mut encoded = None;
        for TokenReply {
            id,
            previous_result_id,
            packed,
        } in replies
        {
            if packed {
                responses.push(Outbound::colors(id.as_u64().unwrap() as u32, &tokens));
                continue;
            }
            let previous = previous_result_id
                .as_deref()
                .and_then(|id| history?.iter().find(|r| r.id == id));
            if let (Some(result_id), Some(old)) = (result_id, previous) {
                let edit = if old.id == result_id {
                    None
                } else {
                    diff_semantic_token_data(&old.data, &tokens)
                };
                responses.extend(encoded_response(
                    Some(id),
                    &Delta {
                        result_id,
                        edits: edit.as_slice(),
                    },
                    encoding,
                ));
            } else if share && !id.is_null() {
                let body = encoded.get_or_insert_with(|| {
                    serde_json::value::to_raw_value(&full).expect("serializable token data")
                });
                responses.push(shared_response(&id, body));
            } else {
                responses.extend(encoded_response(Some(id), &full, encoding));
            }
        }
        if let Some(id) = issued {
            let history = self.semantic_token_results.entry(uri).or_default();
            if history.len() == 4 {
                history.remove(0);
            }
            history.push(TokenRevision {
                id,
                version,
                data: tokens,
            });
        }
        responses
    }
}

fn diff_semantic_token_data<'a>(old: &[u32], new: &'a [u32]) -> Option<Edit<'a>> {
    let before = old.as_chunks::<5>().0;
    let after = new.as_chunks::<5>().0;
    let prefix = before.iter().zip(after).take_while(|(a, b)| a == b).count();
    if prefix == before.len() && prefix == after.len() {
        return None;
    }
    let suffix = before[prefix..]
        .iter()
        .rev()
        .zip(after[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let inserted = &new[prefix * 5..new.len() - suffix * 5];
    Some(Edit {
        start: (prefix * 5) as u32,
        delete_count: (old.len() - (prefix + suffix) * 5) as u32,
        data: (!inserted.is_empty()).then_some(inserted),
    })
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simultaneous_full_and_delta_replies_use_their_own_baselines() {
        use serde_json::json;
        let mut server = Dispatcher::try_new().unwrap();
        let batch = |version, uris: &[Option<&str>]| CompletedTokens {
            replies: uris
                .iter()
                .enumerate()
                .map(|(i, id)| TokenReply {
                    id: json!(i),
                    packed: false,
                    previous_result_id: id.map(str::to_owned),
                })
                .collect(),
            uri: "file:///a".into(),
            version,
            tokens: Box::new([0, 0, version as u32, 1, 0]),
            range: None,
        };
        for version in 1..=4 {
            server.finish_semantic_tokens(batch(version, &[None]), Encoding::Json);
        }
        for encoding in [Encoding::Json, Encoding::Value] {
            let responses = server
                .finish_semantic_tokens(
                    batch(
                        4,
                        &[
                            None,
                            Some("file:///a\x001"),
                            Some("file:///a\x004"),
                            Some("file:///b\x004"),
                        ],
                    ),
                    encoding,
                )
                .into_iter()
                .map(Outbound::into_value)
                .collect::<Vec<_>>();
            assert_eq!(responses.len(), 4);
            for (i, response) in responses.iter().enumerate() {
                assert_eq!(response["id"], i);
            }
            assert_eq!(responses[0]["result"]["data"], json!([0, 0, 4, 1, 0]));
            assert_eq!(
                responses[1]["result"]["edits"],
                json!([{"start":0,"deleteCount":5,"data":[0,0,4,1,0]}])
            );
            assert_eq!(responses[2]["result"]["edits"], json!([]));
            assert_eq!(responses[3]["result"], responses[0]["result"]);
        }
        assert_eq!(server.semantic_token_results["file:///a"].len(), 4);
        server.forget_document("file:///a");
        assert!(server.semantic_token_results.is_empty());
    }
    #[test]
    fn diff_replaces_changed_suffix() {
        let old = vec![0, 0, 4, 0, 0, 0, 5, 3, 0, 0];
        let new = vec![0, 0, 4, 0, 0, 0, 8, 2, 0, 0];
        let edits = diff_semantic_token_data(&old, &new);
        let edits = edits.as_slice();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].start, 5);
        assert_eq!(edits[0].delete_count, 5);
        assert_eq!(edits[0].data.unwrap(), vec![0, 8, 2, 0, 0]);
    }

    #[test]
    fn identical_arrays_produce_no_edits() {
        let data = vec![0, 0, 4, 0, 0];
        assert!(diff_semantic_token_data(&data, &data).is_none());
    }
}
