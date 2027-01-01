//! Follow schema branches and collect the properties and sources of one menu.

use super::*;

impl Compiler<'_> {
    /// Whether `node`, the `propertyNames` of a schema, can list names.
    #[inline]
    fn may_list(&self, node: Node, document: &str, depth: usize) -> bool {
        const LISTS: [&str; 5] = [
            "enum",
            "const",
            "x-salp-reference",
            "x-salp-completion",
            "x-salp-version",
        ];
        if depth > 16 || LISTS.iter().any(|keyword| node.get(keyword).is_some()) {
            return true;
        }
        let referenced = (node.get("$ref").and_then(Schema::as_str))
            .and_then(|reference| self.follow(document, reference));
        referenced.is_some_and(|(to, node)| self.may_list(node, to, depth + 1))
            || ["allOf", "anyOf", "oneOf"]
                .iter()
                .filter_map(|keyword| node.get(keyword)?.as_array())
                .flatten()
                .chain(["if", "then", "else"].iter().filter_map(|it| node.get(it)))
                .any(|branch| self.may_list(branch, document, depth + 1))
    }

    #[inline]
    pub(super) fn menu(&self, node: Node, document: &'static str) -> Result<Option<Menu>, Unfit> {
        let mut walk = MenuWalk {
            compiler: self,
            chunk: node.chunk(),
            slots: vec![Slot {
                parent: 0,
                mask: self.all,
                condition: usize::MAX,
            }],
            conditions: Vec::new(),
            asked: HashMap::new(),
            parts: Vec::new(),
            visited: HashMap::new(),
            lists_names: false,
        };
        let scope = Scope {
            slot: 0,
            mask: self.all,
        };
        walk.walk(node, document, scope, 0)?;
        walk.finish()
    }
}

impl MenuWalk<'_, '_> {
    #[inline]
    fn operand(&self, node: Node) -> Result<Word, Unfit> {
        word_in(self.chunk, node).ok_or("a condition is in another chunk")
    }

    #[inline]
    fn walk(
        &mut self,
        node: Node,
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let compiler = self.compiler;
        let scope = Scope {
            mask: scope.mask.and(compiler.bound(node)),
            ..scope
        };
        if scope.mask.and(self.slots[scope.slot].mask).is_empty() || !node.is_object() {
            return Ok(());
        }
        if depth > MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
            return Err("a schema is too deep");
        }
        if let Some(names) = node.get("propertyNames") {
            self.lists_names |= compiler.may_list(names, document, 0);
        }
        if names_properties(node) {
            let slot = self.slot(scope);
            let word = self.operand(node)?;
            self.parts.push(Piece::Source(word, document, slot));
        }
        if let Some(holder) = node.get("properties") {
            self.properties(node, holder, document, scope)?;
        }
        // If a schema has requirements, projection moves its `$ref` to the end
        // of its `allOf`.
        let is_last = node.tag() == Tag::Dynamic && node.get("x-salp-requires").is_some();
        if !is_last {
            self.reference(node, document, scope, depth)?;
        }
        for branch in node
            .get("allOf")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            self.walk(branch, document, scope, depth + 1)?;
        }
        if is_last {
            self.reference(node, document, scope, depth)?;
        }
        for keyword in ["anyOf", "oneOf"] {
            if let Some(union) = node.get(keyword).filter(|union| union.is_array()) {
                self.union(union, document, scope, depth)?;
            }
        }
        for keyword in ["dependentSchemas", "dependencies"] {
            let Some(dependents) = node.get(keyword).and_then(Schema::as_object) else {
                continue;
            };
            for member in 0..dependents.len() {
                let (_, branch) = dependents.member(member).expect("in range");
                if branch.is_object() {
                    let name = self.operand(dependents.key_node(member))?;
                    let within = self.with_exact_slot(scope);
                    let slot = self.add_condition(Ask::Has(name), "", within, 1);
                    self.walk(branch, document, Scope { slot, ..scope }, depth + 1)?;
                }
            }
        }
        if let Some(condition) = node.get("if") {
            let ways = ["then", "else"].map(|keyword| node.get(keyword));
            self.condition(condition, ways, document, scope, depth)?;
        }
        Ok(())
    }

    #[inline]
    fn reference(
        &mut self,
        node: Node,
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let referenced = (node.get("$ref").and_then(Schema::as_str))
            .and_then(|reference| self.compiler.follow(document, reference));
        let Some((to, referenced)) = referenced else {
            return Ok(());
        };
        let known = self.visited.get(&referenced.id());
        if known.is_some_and(|known| known.iter().any(|known| self.implies(scope, *known))) {
            return Ok(());
        }
        self.visited.entry(referenced.id()).or_default().push(scope);
        self.walk(referenced, to, scope, depth + 1)
    }

    #[inline]
    fn union(
        &mut self,
        union: Node,
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let branches = union.as_array().expect("the caller checked");
        let within = scope.mask.and(self.slots[scope.slot].mask);
        let offers = |branch: Node| !is_plain_value(branch);
        if self.compiler.is_choice(branches, within) || !branches.iter().any(offers) {
            for branch in branches {
                self.walk(branch, document, scope, depth + 1)?;
            }
            return Ok(());
        }
        let operand = self.operand(union)?;
        let exact = self.with_exact_slot(scope);
        let first = self.add_condition(Ask::Union(operand), document, exact, branches.len());
        for (slot, branch) in (first..).zip(branches) {
            self.walk(branch, document, Scope { slot, ..scope }, depth + 1)?;
        }
        Ok(())
    }

    #[inline]
    fn condition(
        &mut self,
        condition: Node,
        ways: [Option<Node>; 2],
        document: &'static str,
        scope: Scope,
        depth: usize,
    ) -> Result<(), Unfit> {
        let scopes = match self.compiler.known_ways(condition, scope.mask) {
            Some(ways) => ways.map(|mask| Scope { mask, ..scope }),
            None => {
                let operand = self.operand(condition)?;
                let exact = self.with_exact_slot(scope);
                let first = self.add_condition(Ask::If(operand), document, exact, 2);
                [first, first + 1].map(|slot| Scope { slot, ..scope })
            }
        };
        for (way, scope) in ways.into_iter().zip(scopes) {
            if let Some(way) = way {
                self.walk(way, document, scope, depth + 1)?;
            }
        }
        Ok(())
    }

    #[inline]
    fn properties(
        &mut self,
        node: Node,
        holder: Node,
        document: &'static str,
        scope: Scope,
    ) -> Result<(), Unfit> {
        let Some(properties) = holder.as_object() else {
            return Ok(());
        };
        let required = node.get("required").and_then(Schema::as_array);
        let mut entries = Vec::new();
        for member in 0..properties.len() {
            let (name, property) = properties.member(member).expect("in range");
            let is_required = required.is_some_and(|required| required.contains_str(name));
            for variant in self.compiler.variants(property, document)?.iter() {
                let mut scope = Scope {
                    mask: scope.mask.and(variant.mask),
                    ..scope
                };
                if scope.mask.and(self.slots[scope.slot].mask).is_empty() {
                    continue;
                }
                for &Setting(settings, path, holds) in &variant.settings {
                    let operand = self.operand(settings)?;
                    let exact = self.with_exact_slot(scope);
                    let first = self.add_condition(Ask::Settings(operand), path, exact, 2);
                    scope.slot = first + usize::from(!holds);
                }
                entries.push(Entry {
                    name,
                    key: properties.key_node(member),
                    slot: self.slot(scope),
                    scope,
                    is_required,
                    property: property.canonical(),
                    document,
                    holder: holder.canonical(),
                    text: Rc::clone(&variant.text),
                });
            }
        }
        match self.parts.last_mut() {
            Some(Piece::List(list)) => list.extend(entries),
            _ => self.parts.push(Piece::List(entries)),
        }
        Ok(())
    }
}
