//! Inline decorations: resolved translations as inlay hints, and color
//! swatches for hex strings and RGB(A) arrays.

use lsp_types::{
    Color, ColorInformation, ColorPresentation, ColorPresentationParams, DocumentColorParams,
    InlayHint, InlayHintLabel, InlayHintParams, InlayHintTooltip, TextEdit,
};
use salp_json::{JsonArray, JsonNode};

use crate::analysis::Analysis;
use crate::documents::Language;

/// Longer translations are cut in the hint; the tooltip has the full text.
const MAX_HINT_CHARS: usize = 40;

impl Analysis {
    /// `= Magic Sword` after each JSON string that is a defined translation
    /// key, preferring `en_US`.
    pub fn inlay_hints(&self, params: InlayHintParams) -> Vec<InlayHint> {
        let uri = params.text_document.uri.as_str();
        let Some(document) = self
            .document(uri)
            .filter(|document| document.language == Language::Json)
        else {
            return Vec::new();
        };
        let Some(index) = self.project_index_handle(uri) else {
            return Vec::new();
        };
        let Some(scope) = self
            .relative_path(uri)
            .and_then(|path| crate::lang::translation_scope(&index, &path))
        else {
            return Vec::new();
        };
        let source = document.text.as_ref();
        let snapshot = document.effective_snapshot();
        let line_index = &snapshot.line_index;
        let start = line_index.offset(source.len(), params.range.start);
        let end = line_index.offset(source.len(), params.range.end);
        let Some(strings) = snapshot.json_index() else {
            return Vec::new();
        };
        strings
            .string_values_in(start..end)
            .filter_map(|range| {
                let literal = source.get(range.clone())?;
                // Most strings are no keys, which their bytes already tell.
                if !literal.bytes().any(|byte| matches!(byte, b'.' | b'\\')) {
                    return None;
                }
                let key = salp_json::decode_string_literal(literal)?;
                (key.contains('.') && !key.contains(char::is_whitespace)).then_some((key, range))
            })
            .filter_map(|(key, range)| {
                let matches = index.translation_matches(key.as_ref());
                let entry = matches
                    .iter()
                    .filter(|entry| crate::lang::locale_directory(entry.path) == scope)
                    .min_by_key(|entry| !entry.locale.eq_ignore_ascii_case("en_US"))?;
                let mut label = entry.value.chars().take(MAX_HINT_CHARS).collect::<String>();
                if entry.value.chars().count() > MAX_HINT_CHARS {
                    label.push('…');
                }
                Some(InlayHint {
                    position: line_index.position(source, range.end),
                    label: InlayHintLabel::String(format!("= {label}")),
                    kind: None,
                    text_edits: None,
                    tooltip: Some(InlayHintTooltip::String(format!(
                        "{} ({})",
                        entry.value, entry.locale
                    ))),
                    padding_left: Some(true),
                    padding_right: None,
                    data: None,
                })
            })
            .collect()
    }

    pub fn document_colors(&self, params: DocumentColorParams) -> Vec<ColorInformation> {
        let Some(document) = self
            .document(params.text_document.uri.as_str())
            .filter(|document| document.language == Language::Json)
        else {
            return Vec::new();
        };
        let source = document.text.as_ref();
        let snapshot = document.effective_snapshot();
        let line_index = &snapshot.line_index;
        let mut colors = snapshot
            .json_index()
            .into_iter()
            .flat_map(|strings| strings.string_values_in(0..source.len()))
            .filter_map(|range| {
                let literal = source.get(range.clone())?;
                if !matches!(literal.as_bytes().get(1), Some(b'#' | b'\\')) {
                    return None;
                }
                Some(ColorInformation {
                    color: parse_hex(&salp_json::decode_string_literal(literal)?)?,
                    range: line_index.byte_range_to_lsp(source, range),
                })
            })
            .collect::<Vec<_>>();
        // The snapshot's parse of this text, recovering while it is being
        // typed; each color array's own span is its range.
        let root = snapshot
            .json_document_of(source)
            .and_then(salp_json::JsonDocument::root);
        if let Some(root) = root {
            let mut arrays = Vec::new();
            collect_color_arrays(root, false, &mut arrays);
            for (range, color) in arrays {
                colors.push(ColorInformation {
                    range: line_index.byte_range_to_lsp(source, range),
                    color,
                });
            }
        }
        colors
    }

    /// Write a picked color in the format the value already uses.
    pub fn color_presentations(&self, params: ColorPresentationParams) -> Vec<ColorPresentation> {
        let current = self
            .document(params.text_document.uri.as_str())
            .and_then(|document| {
                let source = document.text.as_ref();
                let line_index = &document.effective_snapshot().line_index;
                let start = line_index.offset(source.len(), params.range.start);
                let end = line_index.offset(source.len(), params.range.end);
                source.get(start..end).map(str::to_owned)
            })
            .unwrap_or_default();
        let label = present_color(&current, params.color);
        vec![ColorPresentation {
            label: label.clone(),
            text_edit: Some(TextEdit::new(params.range, label)),
            additional_text_edits: None,
        }]
    }
}

fn parse_hex(value: &str) -> Option<Color> {
    let digits = value.strip_prefix('#')?;
    if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let channel = |text: &str| {
        u8::from_str_radix(text, 16)
            .ok()
            .map(|value| f32::from(value) / 255.0)
    };
    // `#rgb`, `#rrggbb`, or `#rrggbbaa` with the alpha (transparency) last.
    let (red, green, blue, alpha) = match digits.len() {
        3 => {
            let expand = |index: usize| channel(&digits[index..=index].repeat(2));
            (expand(0)?, expand(1)?, expand(2)?, 1.0)
        }
        6 | 8 => (
            channel(&digits[0..2])?,
            channel(&digits[2..4])?,
            channel(&digits[4..6])?,
            if digits.len() == 8 {
                channel(&digits[6..8])?
            } else {
                1.0
            },
        ),
        _ => return None,
    };
    Some(Color {
        red,
        green,
        blue,
        alpha,
    })
}

fn names_color(key: &str) -> bool {
    let contains = |word: &[u8]| {
        key.as_bytes()
            .windows(word.len())
            .any(|part| part.eq_ignore_ascii_case(word))
    };
    contains(b"color") || contains(b"colour")
}

/// Arrays of 3–4 numbers under color-named keys, with their source ranges.
fn collect_color_arrays(
    value: JsonNode<'_>,
    colorish: bool,
    out: &mut Vec<(std::ops::Range<usize>, Color)>,
) {
    if let Some(object) = value.as_object() {
        for member in object.members() {
            collect_color_arrays(member.value, names_color(member.key.as_str()), out);
        }
    } else if let Some(items) = value.as_array() {
        if colorish {
            if let Some(color) = array_color(items) {
                out.push((value.span().range(), color));
                return;
            }
        }
        for child in items {
            collect_color_arrays(child, false, out);
        }
    }
}

fn array_channels(items: JsonArray<'_>) -> Option<(Vec<f64>, f64)> {
    if !(3..=4).contains(&items.len()) {
        return None;
    }
    let numbers = items
        .iter()
        .map(JsonNode::as_f64)
        .collect::<Option<Vec<_>>>()?;
    // `[1.0, 0.5, 0.0]` is a unit color; `[255, 128, 0]` a byte color.
    let unit = numbers.iter().all(|value| (0.0..=1.0).contains(value))
        && items.iter().any(|item| !item.is_integer_literal());
    let bytes = numbers
        .iter()
        .all(|value| (0.0..=255.0).contains(value) && value.fract() == 0.0);
    let scale = if unit {
        1.0
    } else if bytes {
        255.0
    } else {
        return None;
    };
    Some((numbers, scale))
}

fn array_color(items: JsonArray<'_>) -> Option<Color> {
    let (numbers, scale) = array_channels(items)?;
    let channel = |index: usize| (numbers[index] / scale) as f32;
    Some(Color {
        red: channel(0),
        green: channel(1),
        blue: channel(2),
        alpha: if numbers.len() == 4 { channel(3) } else { 1.0 },
    })
}

fn present_color(current: &str, color: Color) -> String {
    let byte = |channel: f32| (channel.clamp(0.0, 1.0) * 255.0).round() as u8;
    let trimmed = current.trim();
    if trimmed.starts_with('[') {
        let json = salp_json::JsonDocument::parse(trimmed);
        let Some(items) = json.root().and_then(JsonNode::as_array) else {
            return current.to_owned();
        };
        let Some((_, scale)) = array_channels(items) else {
            return current.to_owned();
        };
        let channels = [color.red, color.green, color.blue, color.alpha];
        let mut result = trimmed.to_owned();
        // Keep comments and separators between the channel spans.
        for index in (0..items.len()).rev() {
            let channel = channels[index];
            let text = if scale == 1.0 {
                let rounded = (f64::from(channel) * 1000.0).round() / 1000.0;
                format!("{rounded:?}")
            } else {
                byte(channel).to_string()
            };
            let span = items.get(index).expect("color channel").span();
            result.replace_range(span.range(), &text);
        }
        return result;
    }
    let mut hex = format!(
        "#{:02x}{:02x}{:02x}",
        byte(color.red),
        byte(color.green),
        byte(color.blue)
    );
    // Keep the alpha channel of `#rrggbbaa` values.
    let decoded = salp_json::decode_string_literal(trimmed);
    let literal = decoded.as_deref().unwrap_or(trimmed);
    let digits = literal.trim_start_matches('#');
    if digits.len() == 8 {
        hex.push_str(&format!("{:02x}", byte(color.alpha)));
    }
    let upper = literal
        .chars()
        .any(|character| character.is_ascii_uppercase());
    let hex = if upper { hex.to_uppercase() } else { hex };
    if trimmed.starts_with('"') {
        format!("\"{hex}\"")
    } else {
        hex
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_jsonc_color_edit_keeps_the_scale_and_alpha() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///workspace/color.jsonc";
        let source = r#"{"color":[1.0, /* green */ 0.0, 0.0, 0.5]}"#;
        analysis.open_document(uri.into(), "jsonc".into(), 1, source.into(), false);
        let text_document = lsp_types::TextDocumentIdentifier::new(uri.parse().unwrap());
        let shown = analysis.document_colors(DocumentColorParams {
            text_document: text_document.clone(),
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
        });
        let picked = analysis.color_presentations(ColorPresentationParams {
            text_document,
            range: shown[0].range,
            color: Color {
                red: 0.0,
                blue: 1.0,
                ..shown[0].color
            },
            work_done_progress_params: Default::default(),
            partial_result_params: Default::default(),
        });
        let edit = picked[0].text_edit.as_ref().unwrap();
        assert!(edit.new_text.contains("/* green */"));
        let array = salp_json::JsonDocument::parse(edit.new_text.as_str());
        assert_eq!(
            array.root().unwrap().to_value(),
            serde_json::json!([0.0, 0.0, 1.0, 0.5])
        );
    }

    #[test]
    fn parses_and_presents_colors() {
        let red = parse_hex("#ff0000").unwrap();
        assert_eq!((red.red, red.green, red.blue), (1.0, 0.0, 0.0));
        assert_eq!(parse_hex("#0f0").unwrap().green, 1.0);
        assert!(
            parse_hex("#ff00").is_none()
                && parse_hex("ff0000").is_none()
                && parse_hex("#ff00000z").is_none()
                && parse_hex("#ff0000000").is_none()
        );
        let translucent = parse_hex("#00ff0080").unwrap();
        assert_eq!((translucent.green, translucent.alpha), (1.0, 128.0 / 255.0));
        assert_eq!(parse_hex("#00ff00ff").unwrap().alpha, 1.0);
        let blue = Color {
            red: 0.0,
            green: 0.0,
            blue: 1.0,
            alpha: 0.5,
        };
        assert_eq!(present_color("\"#FF0000\"", blue), "\"#0000FF\"");
        assert_eq!(present_color("\"#ff0000ff\"", blue), "\"#0000ff80\"");
        assert_eq!(present_color("[255, 0, 0]", blue), "[0, 0, 255]");
        assert_eq!(
            present_color("[1.0, 0.0, 0.0, 1.0]", blue),
            "[0.0, 0.0, 1.0, 0.5]"
        );
        let color = |source: &str| {
            let document = salp_json::JsonDocument::parse(source);
            array_color(document.root().unwrap().as_array().unwrap())
        };
        assert!(color("[0.5, 0.25, 1.0]").is_some());
        assert!(color("[300, 0, 0]").is_none());
        assert!(color("[1, 2]").is_none());
    }

    #[test]
    fn escaped_hex_preserves_alpha() {
        let blue = Color {
            red: 0.0,
            green: 0.0,
            blue: 1.0,
            alpha: 0.5,
        };
        assert_eq!(
            present_color(r#""\u0023ff000080""#, blue),
            r##""#0000ff80""##
        );
    }
}
