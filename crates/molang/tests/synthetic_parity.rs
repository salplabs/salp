#[path = "support/parity.rs"]
mod parity;

// Golden parser snapshot, updated when arrows gained a distinct subject AST node.
#[test]
fn synthetic_snapshot() {
    let atoms = [
        "0",
        "1.2.3",
        ".5f",
        "true",
        "v.x",
        "Q.LIFE_TIME",
        "'😀'",
        "'a\\\'b'",
        "[1,2]",
        "{v.x=1;return v.x;}",
    ];
    let mut sources = Vec::new();
    for a in atoms {
        for b in atoms {
            for op in [
                "+", "-", "*", "/", "=", "??", "&&", "||", "==", "<", "?", "?1:",
            ] {
                sources.push(format!("{a}{op}{b}"));
            }
            sources.push(format!("math.max({a},{b})"));
            sources.push(format!("for_each(t.x,[{a},{b}],{{t.x++;}})"));
        }
        for suffix in [
            "",
            ";",
            "++",
            "--",
            ".x",
            "->x",
            "[0]",
            "()",
            "(1,)",
            "[",
            "+",
            "?",
            ":",
            ",",
            "😀",
            "// note",
            "/* note */",
            "'",
            "\nreturn 1",
        ] {
            sources.push(format!("{a}{suffix}"));
        }
        sources.push(format!("!(-({a}))"));
        sources.push(format!("return {a}"));
        sources.push(format!("return {a};"));
    }
    let hash = parity::parity_hash(&sources, |source, runtime| {
        let printed = runtime.to_string();
        // An unterminated `return` is nothing.
        if runtime.issues().is_empty() && !printed.is_empty() {
            let again = salp_molang::parse_expression(&printed);
            assert!(again.issues().is_empty(), "{source} prints {printed}");
            assert_eq!(kinds(&again), kinds(runtime), "{source} prints {printed}");
        }
    });
    println!("Synthetic sources={} hash={hash:#x}", sources.len());
    assert_eq!((sources.len(), hash), (1620, 0x6bce9fef7bbe8777));
}

/// The kind of every node but groups, children first. Printing may add groups.
fn kinds(expression: &salp_molang::MolangDocument) -> Vec<String> {
    let mut kinds = Vec::new();
    salp_molang::walk(expression, &mut |node| {
        let kind = format!("{:?}", node.kind());
        let end = kind.find(|c: char| !c.is_alphanumeric());
        kinds.push(kind[..end.unwrap_or(kind.len())].to_owned());
        None
    });
    kinds.retain(|kind| kind != "Group");
    kinds
}
