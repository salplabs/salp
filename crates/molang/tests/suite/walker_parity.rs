use salp_molang::{parse_strict, walk, MolangDocument, MolangKind};

#[test]
fn variable_accesses_list_reads_and_writes_in_source_order() {
    let expression = parse_strict(
        "V.Speed = v.speed + variable.boost; v.count++; t.local = q.health; v.a.b; \
         c.owning_entity->v.wearer_only; v.mine = t.x->(v.theirs + 1)",
        "test",
    )
    .unwrap();
    let accesses: Vec<_> = expression
        .variable_accesses()
        .into_iter()
        .map(|access| {
            let source = &expression.source()[access.span.clone()];
            (access.name, source.to_owned(), access.assigned)
        })
        .collect();
    // Aliases and case fold; temp, query and a three-part path are not
    // variables, and the right side of `->` is another entity's.
    assert_eq!(
        accesses,
        [
            ("speed", "V.Speed".to_owned(), true),
            ("speed", "v.speed".to_owned(), false),
            ("boost", "variable.boost".to_owned(), false),
            ("count", "v.count".to_owned(), true),
            ("mine", "v.mine".to_owned(), true),
        ]
    );
}

#[test]
fn redirected_variable_accesses_name_their_subject() {
    let expression = parse_strict(
        "C.Owning_Entity->v.Charge; v.own = context.owning_entity->(v.a + q.b); \
         t.x->(v.y + c.other->v.z); q.find()->v.lost; c.owning_entity->(v.target->v.w)",
        "test",
    )
    .unwrap();
    let accesses: Vec<_> = expression
        .redirected_variable_accesses()
        .into_iter()
        .map(|redirected| {
            let source = &expression.source()[redirected.access.span.clone()];
            (
                redirected.subject,
                redirected.access.name,
                source.to_owned(),
            )
        })
        .collect();
    // Each `->` reads its own subject's variables; a call is no named subject.
    assert_eq!(
        accesses,
        [
            (
                "context.owning_entity".to_owned(),
                "charge",
                "v.Charge".to_owned()
            ),
            ("context.owning_entity".to_owned(), "a", "v.a".to_owned()),
            ("temp.x".to_owned(), "y", "v.y".to_owned()),
            ("context.other".to_owned(), "z", "v.z".to_owned()),
            // A nested subject is evaluated on the outer one.
            (
                "context.owning_entity".to_owned(),
                "target",
                "v.target".to_owned()
            ),
            ("variable.target".to_owned(), "w", "v.w".to_owned()),
        ]
    );
}

#[test]
fn visits_nodes_bottom_up_once() {
    let expression = parse_strict("v.x=1+2*3", "test").unwrap();
    let mut visited = Vec::new();
    let output = walk(&expression, &mut |node| {
        visited.push(format!("{node}"));
        None
    });
    assert_eq!(output, expression);
    assert_eq!(visited.last(), Some(&"v.x=1+2*3".to_string()));
    assert_eq!(visited.len(), 7);
}

#[test]
fn replaces_leaves_and_reconstructs_parents() {
    let expression = parse_strict("v.x+1", "test").unwrap();
    let output = walk(&expression, &mut |node| match node.kind() {
        MolangKind::Number(1.0) => Some(MolangDocument::number_at(2.0, node.span())),
        _ => None,
    });
    assert_eq!(output.to_string(), "v.x+2");
}

#[test]
fn handles_control_flow_and_collections() {
    let expression = parse_strict("for_each(t.x,[1,2],{loop(2,{t.x=t.x+1;});})", "test").unwrap();
    let mut count = 0;
    walk(&expression, &mut |_| {
        count += 1;
        None
    });
    assert!(count >= 10);
}

#[test]
fn for_each_binding_is_a_write_to_its_subject() {
    let body = "for_each(v.item,[1,2],{v.total=v.item;});";
    let access = |a: salp_molang::VariableAccess<'_>| (a.name.to_owned(), a.assigned);
    let expected = [
        ("item".to_owned(), true),
        ("total".to_owned(), true),
        ("item".to_owned(), false),
    ];
    let own = parse_strict(body, "test").unwrap();
    assert_eq!(
        own.variable_accesses()
            .into_iter()
            .map(access)
            .collect::<Vec<_>>(),
        expected
    );
    let redirected = parse_strict(&format!("q.owner->{body}"), "test").unwrap();
    assert_eq!(
        redirected
            .redirected_variable_accesses()
            .into_iter()
            .map(|a| access(a.access))
            .collect::<Vec<_>>(),
        expected
    );
}
