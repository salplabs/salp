use lsp_types::Position;
use salp_molang::{
    parse, scan_jsonc_strings, MolangLanguageService, MolangSource, ParsedEmbeddedMolang,
};
use salp_text::LineIndex;

#[test]
fn borrowed_embedded_offsets_preserve_public_wrapper_mapping_and_containment() {
    let source = "// 😀 host prefix\r\n{\"expression\":\"math.\\u0073in(1) +\\n q.life_time + '😀'\",\"later\":\"math.cos(2)\"}";
    let patterns = vec!["/expression".into(), "/later".into()];
    let entries = scan_jsonc_strings(source, &patterns)
        .into_iter()
        .map(|embedded| ParsedEmbeddedMolang {
            context: Default::default(),
            parsed: parse(&embedded.decoded).into(),
            embedded,
        })
        .collect::<Vec<_>>();
    let lines = LineIndex::new(source);
    let service = MolangLanguageService::default();
    for entry in &entries {
        for (offset, _) in source.char_indices().filter(|(offset, _)| {
            *offset >= entry.embedded.source_span.start && *offset <= entry.embedded.source_span.end
        }) {
            let position = lines.position(source, offset);
            let document = MolangSource::Jsonc {
                source,
                pointer_patterns: &patterns,
            };
            assert_eq!(
                service.embedded_completions_parsed_at_offset(entry, offset, false),
                service.document_completions(document, position),
                "completion at {position:?}"
            );
            assert_eq!(
                service.embedded_completions_parsed_at_offset(entry, offset, true),
                service.document_completions_with_documentation(document, position)
            );
            assert_eq!(
                service.embedded_hover_parsed_at_offset(entry, offset),
                service.document_hover(document, position)
            );
            assert_eq!(
                service.embedded_signature_help_parsed_at_offset(entry, offset),
                service.document_signature_help(document, position)
            );
        }
        for offset in [
            0,
            entry.embedded.source_span.start - 1,
            entry.embedded.source_span.end + 1,
            usize::MAX,
        ] {
            assert!(service
                .embedded_completions_parsed_at_offset(entry, offset, false)
                .is_empty());
            assert!(service
                .embedded_hover_parsed_at_offset(entry, offset)
                .is_none());
            assert!(service
                .embedded_signature_help_parsed_at_offset(entry, offset)
                .is_none());
        }
    }
    let mut reversed = entries.clone();
    reversed.reverse();
    let offset = source.find("math.cos").unwrap() + 6;
    let document = MolangSource::JsoncParsed {
        source,
        entries: &reversed,
    };
    assert_eq!(
        service.document_hover(document, lines.position(source, offset)),
        service.embedded_hover_parsed_at_offset(&entries[1], offset)
    );
    assert!(service
        .embedded_hover_parsed_at_offset(&entries[0], source.find("math.\\u0073in").unwrap() + 4)
        .is_some());
}

#[test]
fn empty_entry_and_inclusive_host_end_keep_wrapper_behavior() {
    let source = r#"{"expression":""}"#;
    let embedded = scan_jsonc_strings(source, &["/expression".into()]).remove(0);
    let entry = ParsedEmbeddedMolang {
        context: Default::default(),
        parsed: parse(&embedded.decoded).into(),
        embedded,
    };
    let service = MolangLanguageService::default();
    let entries = std::slice::from_ref(&entry);
    for offset in [
        entry.embedded.source_span.start,
        entry.embedded.source_span.end,
    ] {
        let position = LineIndex::new(source).position(source, offset);
        let expected =
            service.document_completions(MolangSource::JsoncParsed { source, entries }, position);
        assert!(!expected.is_empty());
        assert_eq!(
            service.embedded_completions_parsed_at_offset(&entry, offset, false),
            expected
        );
    }
    assert!(service
        .embedded_completions_parsed_at_offset(&entry, entry.embedded.source_span.end + 1, false)
        .is_empty());
}

#[test]
fn signature_help_starts_behind_the_parenthesis() {
    let service = MolangLanguageService::default();
    for source in ["q.any_tag  ('a')", "math.clamp(1, 2)"] {
        let open = source.find('(').unwrap();
        for offset in 0..=source.len() {
            let help = service.signature_help(source, Position::new(0, offset as u32));
            if offset <= open {
                assert!(help.is_none(), "{source} at {offset}");
            }
        }
    }
    let help = service.signature_help("q.any_tag  ('a')", Position::new(0, 12));
    assert_eq!(help.unwrap().active_parameter, Some(0));
}
