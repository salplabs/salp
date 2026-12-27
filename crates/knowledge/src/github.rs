//! GitHub repository listings and raw file URLs. Both endpoints allow CORS, so
//! the browser host can fetch them as well.

use crate::url::encode_path;

/// Recursive tree listing of a branch. Unauthenticated, so callers cache it.
pub fn tree_url(repo: &str, branch: &str) -> String {
    format!("https://api.github.com/repos/{repo}/git/trees/{branch}?recursive=1")
}

pub fn raw_url(repo: &str, branch: &str, path: &str) -> String {
    format!(
        "https://raw.githubusercontent.com/{repo}/{branch}/{}",
        encode_path(path)
    )
}

/// File paths (blobs) from a tree listing.
pub fn parse_tree(json: &str) -> Result<Vec<String>, String> {
    let document = salp_json::JsonDocument::parse_strict(json, None)
        .map_err(|error| format!("unreadable GitHub listing: {error}"))?;
    let value = document.root().ok_or("unreadable GitHub listing: empty")?;
    if let Some(message) = value.get("message").and_then(|message| message.as_str()) {
        return Err(format!("GitHub refused the listing: {message}"));
    }
    let tree = value
        .get("tree")
        .and_then(|tree| tree.as_array())
        .ok_or("GitHub listing has no tree")?;
    Ok(tree
        .iter()
        .filter(|entry| entry.get("type").and_then(|kind| kind.as_str()) == Some("blob"))
        .filter_map(|entry| {
            entry
                .get("path")
                .and_then(|path| path.as_str())
                .map(str::to_owned)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_blobs_only_and_reports_rate_limits() {
        let tree = r#"{"tree":[{"path":"docs","type":"tree"},{"path":"docs/a.md","type":"blob"}]}"#;
        assert_eq!(parse_tree(tree).unwrap(), vec!["docs/a.md"]);
        let limited = r#"{"message":"API rate limit exceeded"}"#;
        assert!(parse_tree(limited).unwrap_err().contains("rate limit"));
        assert_eq!(
            raw_url("o/r", "main", "a b/c.md"),
            "https://raw.githubusercontent.com/o/r/main/a%20b/c.md"
        );
    }
}
