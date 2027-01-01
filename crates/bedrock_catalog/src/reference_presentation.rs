//! Display strings for lightning-backed `x-salp-reference` targets.

/// Title-case a cache key (`family` → `Family`, `itemTexture` → `Item texture`).
pub fn humanize_cache_key(key: &str) -> String {
    let mut out = String::new();
    for (index, ch) in key.chars().enumerate() {
        if index == 0 {
            out.extend(ch.to_uppercase());
        } else if ch.is_ascii_uppercase() {
            out.push(' ');
            out.extend(ch.to_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

/// One-line completion detail for a uniquely defined reference.
pub(crate) fn format_identity_detail(label: &str, path: &str) -> String {
    format!("{label} · {path}")
}

/// One-line completion detail for a shared membership value.
pub(crate) fn format_membership_detail(key_label: &str, count: usize, unit: &str) -> String {
    format!("{key_label} · {count} {unit}")
}

/// Inline code that cannot be broken out of by the text it wraps.
fn code_span(text: &str) -> String {
    format!("`{}`", text.replace('`', "'"))
}

/// A resolved target shown in a membership hover list.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ReferenceMembershipTarget {
    /// Prefer the lightning identifier; fall back to the path basename.
    pub display: String,
    pub path: String,
    pub file_uri: String,
}

/// What the card's primary link opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReferenceOpenKind {
    /// A position inside the defining file; the link carries an `#L<line>:<col>` fragment.
    Definition,
    /// A whole file, such as a texture or function path.
    File,
}

impl ReferenceOpenKind {
    fn label(self) -> &'static str {
        match self {
            Self::Definition => "Jump to definition",
            Self::File => "Go to file",
        }
    }
}

/// Trailing action row shared by both cards: plain links in the last paragraph.
/// Clients that do not style cards still read it as a footer.
fn push_actions(markdown: &mut String, links: Vec<String>) {
    if links.is_empty() {
        return;
    }
    markdown.push_str("\n\n");
    markdown.push_str(&links.join(" · "));
}

/// Hover card for a unique definition: kicker, value, location, actions.
/// `target_uri` is the link target (with a position fragment for
/// [`ReferenceOpenKind::Definition`]); empty means there is nothing to open.
fn format_identity_hover(
    label: &str,
    value: &str,
    path: &str,
    target_uri: &str,
    open: ReferenceOpenKind,
    docs_url: Option<&str>,
) -> String {
    let mut markdown = format!(
        "### {label}\n\n**{}**\n\n> {}",
        code_span(value),
        code_span(path)
    );
    let mut links = Vec::new();
    if !target_uri.is_empty() {
        links.push(format!("[{}]({target_uri})", open.label()));
    }
    if let Some(url) = docs_url.filter(|url| !url.is_empty()) {
        links.push(format!("[Docs]({url})"));
    }
    push_actions(&mut markdown, links);
    markdown
}

/// Hover card for a shared membership value (family, tag, …): kicker, value,
/// usage count, then one linked entry per defining file.
fn format_membership_hover(
    key_label: &str,
    value: &str,
    unit: &str,
    targets: &[ReferenceMembershipTarget],
    total: usize,
    docs_url: Option<&str>,
) -> String {
    let mut markdown = format!(
        "### {key_label}\n\n**{}**\n\n*Defined in {total} {unit}*\n",
        code_span(value)
    );
    for target in targets {
        let display = code_span(&target.display);
        let path = code_span(&target.path);
        if target.file_uri.is_empty() {
            markdown.push_str(&format!("\n- {display}  \n  {path}"));
        } else {
            markdown.push_str(&format!("\n- [{display}]({})  \n  {path}", target.file_uri));
        }
    }
    if total > targets.len() {
        markdown.push_str(&format!("\n\n*…and {} more*", total - targets.len()));
    }
    let links = docs_url
        .filter(|url| !url.is_empty())
        .map(|url| vec![format!("[Docs]({url})")])
        .unwrap_or_default();
    push_actions(&mut markdown, links);
    markdown
}

/// One resolved definition shown in a shared reference hover card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReferenceHoverTarget {
    /// Prefer a lightning identifier; fall back to the path basename.
    pub display: String,
    pub path: String,
    pub file_uri: String,
    /// Whether the link lands on a position inside the file.
    pub open: ReferenceOpenKind,
}

impl ReferenceHoverTarget {
    /// Basename display derived from `path` (strips `.json` / `.mcfunction`).
    pub fn from_path(path: impl Into<String>, file_uri: impl Into<String>) -> Self {
        let path = path.into();
        let display = path
            .rsplit('/')
            .next()
            .unwrap_or(path.as_str())
            .trim_end_matches(".json")
            .trim_end_matches(".mcfunction")
            .to_owned();
        Self {
            display,
            path,
            file_uri: file_uri.into(),
            open: ReferenceOpenKind::File,
        }
    }
}

/// Identity or membership card for resolved reference targets. JSON value
/// hover, catalog schema hover, and mcfunction function refs share this so
/// new languages get the same card shape without copying Markdown.
pub fn format_reference_hover(
    value: &str,
    identity_label: &str,
    membership_key_label: &str,
    unit: &str,
    targets: &[ReferenceHoverTarget],
    total: usize,
    docs_url: Option<&str>,
) -> Option<String> {
    if targets.is_empty() || total == 0 {
        return None;
    }
    if total == 1 {
        let target = &targets[0];
        return Some(format_identity_hover(
            identity_label,
            value,
            &target.path,
            &target.file_uri,
            target.open,
            docs_url,
        ));
    }
    let members: Vec<_> = targets
        .iter()
        .map(|target| ReferenceMembershipTarget {
            display: target.display.clone(),
            path: target.path.clone(),
            file_uri: target.file_uri.clone(),
        })
        .collect();
    Some(format_membership_hover(
        membership_key_label,
        value,
        unit,
        &members,
        total,
        docs_url,
    ))
}

/// Most allowed values a property card lists before summarizing the rest.
const ALLOWED_VALUE_LIMIT: usize = 24;

/// Card for a schema property: kicker, name, summary, description, and the
/// values it accepts as inline-code chips.
pub fn format_property_card(
    name: &str,
    summary: Option<&str>,
    body: Option<&str>,
    allowed_values: &[String],
) -> String {
    let mut markdown = format!("### Property\n\n**{}**", code_span(name));
    let summary = summary.filter(|text| !text.is_empty());
    let body = body.filter(|text| !text.is_empty() && Some(*text) != summary);
    for text in [summary, body].into_iter().flatten() {
        markdown.push_str("\n\n");
        markdown.push_str(text);
    }
    if !allowed_values.is_empty() {
        markdown.push_str("\n\n#### Allowed values\n\n");
        let shown = allowed_values
            .iter()
            .take(ALLOWED_VALUE_LIMIT)
            .map(|value| code_span(value))
            .collect::<Vec<_>>();
        markdown.push_str(&shown.join(" "));
        if allowed_values.len() > ALLOWED_VALUE_LIMIT {
            markdown.push_str(&format!(
                "\n\n*…and {} more*",
                allowed_values.len() - ALLOWED_VALUE_LIMIT
            ));
        }
    }
    markdown
}

/// Card for any language's named entity (translation key, …): kicker, name,
/// then free-form Markdown body.
pub fn format_text_card(kicker: &str, name: &str, body: &str) -> String {
    let mut markdown = format!("### {kicker}\n\n**{}**", code_span(name));
    if !body.is_empty() {
        markdown.push_str("\n\n");
        markdown.push_str(body);
    }
    markdown
}

/// Card for a completion value. A `Label · path` or `Label · N units` detail
/// from [`format_identity_detail`] / [`format_membership_detail`] becomes a
/// reference card; anything else is a plain value with its description.
pub fn format_value_card(label: &str, description: Option<&str>) -> String {
    let description = description.filter(|text| !text.is_empty());
    if let Some((kicker, rest)) = description.and_then(|text| text.split_once(" · ")) {
        if rest.contains('/') {
            return format!(
                "### {kicker}\n\n**{}**\n\n> {}",
                code_span(label),
                code_span(rest)
            );
        }
        if rest.starts_with(|ch: char| ch.is_ascii_digit()) {
            return format!(
                "### {kicker}\n\n**{}**\n\n*Defined in {rest}*",
                code_span(label)
            );
        }
    }
    let mut markdown = format!("### Value\n\n**{}**", code_span(label));
    if let Some(description) = description {
        markdown.push_str("\n\n");
        markdown.push_str(description);
    }
    markdown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn humanizes_camel_case_keys() {
        assert_eq!(humanize_cache_key("family"), "Family");
        assert_eq!(humanize_cache_key("itemTexture"), "Item texture");
    }

    #[test]
    fn identity_and_membership_details() {
        assert_eq!(
            format_identity_detail("Item", "BP/items/new.json"),
            "Item · BP/items/new.json"
        );
        assert_eq!(
            format_membership_detail("Family", 12, "behaviors"),
            "Family · 12 behaviors"
        );
    }

    #[test]
    fn shared_reference_hover_picks_identity_or_membership() {
        let one = format_reference_hover(
            "demo/start",
            "Function",
            "Function",
            "functions",
            &[ReferenceHoverTarget::from_path(
                "BP/functions/demo/start.mcfunction",
                "file:///BP/functions/demo/start.mcfunction",
            )],
            1,
            None,
        )
        .unwrap();
        assert!(one.contains("### Function"), "{one}");
        assert!(one.contains("[Go to file]("), "{one}");

        let many = format_reference_hover(
            "shared",
            "Family",
            "Family",
            "behaviors",
            &[
                ReferenceHoverTarget::from_path("BP/entities/a.json", "file:///a"),
                ReferenceHoverTarget::from_path("BP/entities/b.json", "file:///b"),
            ],
            2,
            None,
        )
        .unwrap();
        assert!(many.contains("*Defined in 2 behaviors*"), "{many}");
    }

    #[test]
    fn identity_hover_is_a_card_with_actions() {
        let markdown = format_identity_hover(
            "Item",
            "demo:sword",
            "BP/items/sword.json",
            "file:///workspace/BP/items/sword.json#L3:7",
            ReferenceOpenKind::Definition,
            Some("https://bedrock.dev/docs/stable/Items"),
        );
        assert_eq!(
            markdown,
            "### Item\n\n**`demo:sword`**\n\n> `BP/items/sword.json`\n\n\
             [Jump to definition](file:///workspace/BP/items/sword.json#L3:7) · \
             [Docs](https://bedrock.dev/docs/stable/Items)"
        );
    }

    #[test]
    fn direct_file_references_say_go_to_file() {
        let markdown = format_identity_hover(
            "Texture",
            "textures/a",
            "RP/textures/a.png",
            "file:///workspace/RP/textures/a.png",
            ReferenceOpenKind::File,
            None,
        );
        assert!(markdown.ends_with("[Go to file](file:///workspace/RP/textures/a.png)"));
    }

    #[test]
    fn identity_hover_omits_missing_actions() {
        let markdown = format_identity_hover(
            "Item",
            "demo:sword",
            "BP/items/sword.json",
            "",
            ReferenceOpenKind::File,
            None,
        );
        assert!(!markdown.contains("---"));
        assert!(!markdown.contains("]("));
    }

    #[test]
    fn membership_hover_links_ids_and_caps_the_list() {
        let targets = (0..3)
            .map(|index| ReferenceMembershipTarget {
                display: format!("demo:e{index}"),
                path: format!("BP/entities/e{index}.json"),
                file_uri: format!("file:///workspace/BP/entities/e{index}.json"),
            })
            .collect::<Vec<_>>();
        let markdown = format_membership_hover(
            "Family",
            "mob",
            "behaviors",
            &targets,
            10,
            Some("https://bedrock.dev/docs/stable/Entity"),
        );
        assert!(markdown.starts_with("### Family\n\n**`mob`**\n\n*Defined in 10 behaviors*"));
        assert!(markdown.contains(
            "- [`demo:e0`](file:///workspace/BP/entities/e0.json)  \n  `BP/entities/e0.json`"
        ));
        assert!(markdown.contains("*…and 7 more*"));
        assert!(markdown.ends_with("[Docs](https://bedrock.dev/docs/stable/Entity)"));
    }

    #[test]
    fn membership_entries_without_a_file_stay_plain() {
        let targets = [ReferenceMembershipTarget {
            display: "demo`e".into(),
            path: "BP/entities/e.json".into(),
            file_uri: String::new(),
        }];
        let markdown = format_membership_hover("Tag", "boss", "behaviors", &targets, 1, None);
        assert!(markdown.contains("- `demo'e`  \n  `BP/entities/e.json`"));
    }

    #[test]
    fn property_card_lists_summary_body_and_capped_values() {
        let values = (0..30).map(|index| format!("v{index}")).collect::<Vec<_>>();
        let card = format_property_card(
            "minecraft:health",
            Some("Health"),
            Some("Hit points."),
            &values,
        );
        assert!(card.starts_with("### Property\n\n**`minecraft:health`**\n\nHealth\n\nHit points."));
        assert!(card.contains("#### Allowed values\n\n`v0` `v1`"));
        assert!(card.contains("`v23`") && !card.contains("`v24`"));
        assert!(card.ends_with("*…and 6 more*"));
    }

    #[test]
    fn property_card_does_not_repeat_identical_summary_and_body() {
        let card = format_property_card("a", Some("Same."), Some("Same."), &[]);
        assert_eq!(card, "### Property\n\n**`a`**\n\nSame.");
    }

    #[test]
    fn value_cards_recognise_reference_details() {
        assert_eq!(
            format_value_card("demo:sword", Some("Item · BP/items/new.json")),
            "### Item\n\n**`demo:sword`**\n\n> `BP/items/new.json`"
        );
        assert_eq!(
            format_value_card("mob", Some("Family · 12 behaviors")),
            "### Family\n\n**`mob`**\n\n*Defined in 12 behaviors*"
        );
        assert_eq!(
            format_value_card("easy", Some("Peaceful-lite.")),
            "### Value\n\n**`easy`**\n\nPeaceful-lite."
        );
        assert_eq!(format_value_card("x", None), "### Value\n\n**`x`**");
    }
}
