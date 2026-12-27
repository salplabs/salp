//! Query tokens, relevance scores and snippets shared by every source.

const STOP_WORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "how",
    "i", "in", "is", "it", "make", "my", "of", "on", "or", "the", "to", "use", "what", "when",
    "with",
];

/// Lower-case search terms without stop words, in query order, deduplicated.
pub fn query_tokens(query: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    for raw in query.split(|c: char| !c.is_alphanumeric() && c != '_') {
        let token = raw.to_lowercase();
        if token.len() < 2 || STOP_WORDS.contains(&token.as_str()) || tokens.contains(&token) {
            continue;
        }
        tokens.push(token);
    }
    tokens
}

/// Title hits weigh most, then how many distinct terms appear, then repetition.
pub fn relevance(title: &str, body: &str, tokens: &[String]) -> f64 {
    if tokens.is_empty() {
        return 0.0;
    }
    let title = title.to_lowercase();
    let body = body.to_lowercase();
    let mut score = 0.0;
    let mut covered = 0usize;
    for token in tokens {
        let in_title = title.contains(token.as_str());
        let count = body.matches(token.as_str()).take(12).count();
        if in_title || count > 0 {
            covered += 1;
        }
        if in_title {
            score += 6.0;
        }
        score += (count as f64).sqrt();
    }
    score + covered as f64 * 4.0 * covered as f64 / tokens.len() as f64
}

/// The paragraph with the most query terms, collapsed to one line.
pub fn snippet(text: &str, tokens: &[String], max: usize) -> String {
    let text = if text.contains("\r\n") {
        text.replace("\r\n", "\n").into()
    } else {
        std::borrow::Cow::Borrowed(text)
    };
    let paragraphs = text
        .split("\n\n")
        .map(|paragraph| paragraph.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|paragraph| {
            !paragraph.is_empty() && !paragraph.starts_with("```") && !paragraph.starts_with('|')
        });
    let mut best = String::new();
    let mut best_hits = 0usize;
    for paragraph in paragraphs {
        let lower = paragraph.to_lowercase();
        let hits = tokens
            .iter()
            .filter(|token| lower.contains(token.as_str()))
            .count();
        if best.is_empty() || hits > best_hits {
            best_hits = hits;
            best = paragraph;
        }
    }
    clip_line(&best, max)
}

fn clip_line(line: &str, max: usize) -> String {
    if line.chars().count() <= max {
        return line.to_owned();
    }
    let clipped: String = line.chars().take(max).collect();
    format!("{}…", clipped.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_drop_noise() {
        assert_eq!(
            query_tokens("How do I make a rideable horse? Rideable!"),
            vec!["rideable", "horse"]
        );
        assert_eq!(
            query_tokens("minecraft:can_fly"),
            vec!["minecraft", "can_fly"]
        );
    }

    #[test]
    fn relevance_prefers_titles_and_coverage() {
        let tokens = query_tokens("rideable seats");
        let titled = relevance("Rideable", "seats are listed", &tokens);
        let body_only = relevance("Entities", "rideable rideable rideable", &tokens);
        assert!(titled > body_only);
    }

    #[test]
    fn snippet_picks_the_matching_paragraph() {
        let text = "Intro text.\n\nUse minecraft:rideable to add\nseats.\n\n```json\nrideable\n```";
        assert_eq!(
            snippet(text, &query_tokens("rideable seats"), 200),
            "Use minecraft:rideable to add seats."
        );
        assert_eq!(
            snippet(&text.replace('\n', "\r\n"), &query_tokens("seats"), 200),
            "Use minecraft:rideable to add seats."
        );
        assert!(snippet(&"word ".repeat(100), &[], 20).ends_with('…'));
    }
}
