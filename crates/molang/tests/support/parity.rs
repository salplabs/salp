pub(super) fn parity_hash(
    sources: &[String],
    check: impl Fn(&str, &salp_molang::MolangDocument),
) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    let mut record = |text: &str| {
        for byte in text.bytes() {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
    };
    for source in sources {
        record(source);
        let parsed = salp_molang::parse(source);
        let runtime = salp_molang::parse_expression(source);
        let variables = salp_molang::VariableExpression::parse(source);
        assert_eq!(
            variables.variable_accesses().collect::<Vec<_>>(),
            parsed.expression.variable_accesses(),
            "{source}"
        );
        assert_eq!(
            variables.redirected_variable_accesses(),
            parsed.expression.redirected_variable_accesses(),
            "{source}"
        );
        assert_eq!(parsed.diagnostics(), runtime.issues(), "{source}");
        assert_eq!(parsed.expression, runtime, "{source}");
        check(source, &runtime);
        salp_molang::walk(&parsed.expression, &mut |node| {
            record(&format!(
                "{}@{}..{}\n",
                node,
                node.span().start,
                node.span().end
            ));
            None
        });
        for issue in parsed.diagnostics() {
            record(&format!(
                "{}@{}..{}\n",
                issue.code(),
                issue.span.start,
                issue.span.end
            ));
        }
    }
    hash
}
