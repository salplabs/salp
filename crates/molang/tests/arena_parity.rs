#[path = "support/parity.rs"]
mod parity;

include!("support/corpus.rs");

// Captured from the boxed parser before its removal. Hash node printing and
// locations in bottom-up order, plus diagnostic codes/locations. Keeping the
// input discovery live also detects drift in the bundled reference corpus.
#[test]
fn bundled_parser_snapshot() {
    let sources = inputs();
    let hash = parity::parity_hash(&sources, |_, _| {});
    println!("Molang sources={} hash={hash:#x}", sources.len());
    // The shared tag-predicate schemas replace the two placeholder call enums.
    assert_eq!((sources.len(), hash), (415, 0x545c538dee516714));
}

#[test]
fn deep_input_uses_flat_storage_on_a_small_stack() {
    std::thread::Builder::new()
        .stack_size(128 * 1024)
        .spawn(|| {
            let depth = 20_000;
            let source = format!("{}1{}", "(".repeat(depth), ")".repeat(depth));
            let parsed = salp_molang::parse(&source);
            assert!(parsed.diagnostics().is_empty());
            assert_eq!(parsed.expression.records().len(), depth + 1);
            assert_eq!(parsed.expression.to_string(), source);
            assert_eq!(
                salp_molang::execute(&parsed.expression, &mut salp_molang::MapHost::default())
                    .number(),
                1.0
            );
            let service = salp_molang::MolangLanguageService::default();
            assert!(service.findings_parsed(&parsed).is_empty());
            assert_eq!(
                salp_molang::resolve_static(&parsed.expression).to_string(),
                "1"
            );
            let mut visited = 0;
            let walked = salp_molang::walk(&parsed.expression, &mut |_| {
                visited += 1;
                None
            });
            assert_eq!(visited, depth + 1);
            drop(walked);
            let unary = salp_molang::parse_expression(&format!("{}1", "!".repeat(depth)));
            assert!(unary.issues().is_empty());
            assert_eq!(
                salp_molang::execute(&unary, &mut salp_molang::MapHost::default()).number(),
                1.0
            );
            let binary = salp_molang::parse_expression(&vec!["1"; depth].join("+"));
            assert!(binary.issues().is_empty());
            assert_eq!(
                salp_molang::execute(&binary, &mut salp_molang::MapHost::default()).number(),
                depth as f64
            );
            let chain = format!("{}7", "v.x=".repeat(depth));
            let assignments = salp_molang::parse_expression(&chain);
            assert!(assignments.issues().is_empty());
            let mut node = assignments.root();
            for index in 0..depth {
                let salp_molang::MolangKind::Assign { target, value } = node.kind() else {
                    panic!("expected assignment at depth {index}");
                };
                assert_eq!(target.span(), index * 4..index * 4 + 3);
                node = value;
            }
            assert!(matches!(node.kind(), salp_molang::MolangKind::Number(7.0)));
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn views_borrow_text_and_comments_from_a_send_document() {
    fn send_sync<T: Send + Sync>() {}
    send_sync::<salp_molang::Parsed>();
    let source: std::sync::Arc<str> = "VARIABLE.X='a\\\'b';// note".into();
    let parsed = salp_molang::parse_shared(source.clone());
    assert!(std::sync::Arc::ptr_eq(
        parsed.expression.revision().materialize_arc(),
        &source
    ));
    assert_eq!(std::mem::size_of::<salp_molang::ast::Node>(), 24);
    assert_eq!(parsed.expression.trivia().comments().len(), 1);
    let strings = parsed
        .expression
        .records()
        .iter()
        .filter(|node| matches!(node.kind, salp_molang::ast::Kind::String(_)))
        .count();
    assert_eq!(strings, 1);
    let mut saw_string = false;
    salp_molang::walk(&parsed.expression, &mut |node| {
        if let salp_molang::MolangKind::String(text) = node.kind() {
            assert!(
                text.as_ptr() >= source.as_ptr()
                    && (text.as_ptr() as usize) < source.as_ptr() as usize + source.len()
            );
            assert_eq!(text, "a\\\'b");
            saw_string = true;
        }
        None
    });
    assert!(saw_string);
}

#[test]
fn walker_imports_other_sources_and_keeps_occurrences_independent() {
    let expression = salp_molang::parse_strict("v.x+1", "input").unwrap();
    let replacement = salp_molang::parse_strict("q.life_time*2", "replacement").unwrap();
    let output = salp_molang::walk(&expression, &mut |node| {
        matches!(node.kind(), salp_molang::MolangKind::Number(1.0)).then(|| replacement.clone())
    });
    assert_eq!(output.to_string(), "v.x+q.life_time*2");
    let mut host = salp_molang::MapHost::default();
    host.insert("q.life_time", 3.0);
    assert_eq!(salp_molang::execute(&output, &mut host).number(), 6.0);

    let postfix = salp_molang::transform_custom_syntax(
        &salp_molang::parse_strict("v.x++;", "input").unwrap(),
    );
    let mut visits = 0;
    let output = salp_molang::walk(&postfix, &mut |node| {
        if matches!(node.kind(), salp_molang::MolangKind::Path(_)) {
            visits += 1;
            if visits == 1 {
                return Some(salp_molang::parse_strict("v.y", "replacement").unwrap());
            }
        }
        None
    });
    assert_eq!(visits, 3);
    assert_eq!(output.to_string().matches("v.y").count(), 1);
    assert_eq!(output.to_string().matches("v.x").count(), 2);
}

#[test]
fn convenience_lowering_preserves_legacy_group_boundaries() {
    let expression =
        salp_molang::parse_strict("function('keep','x',{return (arg.x);});f.keep(2)", "input")
            .unwrap();
    let lowered = salp_molang::lower_custom_syntax(&expression);
    assert!(lowered.diagnostics.is_empty());
    assert!(lowered.expression.to_string().contains("(arg.x)"));
}
