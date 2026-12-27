//! A deliberately bounded ESM linker. Resolution and transpilation are separate
//! from linking; unsupported runtime semantics are diagnosed, never approximated.
use super::maps::{self, Edit, SharedSourceMap};
use crate::{BundleError, ModuleInput};
use oxc::{
    allocator::{Allocator, TakeIn},
    ast::{ast::*, builder::AstBuilder, AstKind},
    ast_visit::{walk_mut, VisitMut},
    codegen::{Codegen, CodegenOptions},
    parser::Parser,
    semantic::{Scoping, SemanticBuilder},
    span::{GetSpan, SourceType},
    str::Ident,
    syntax::symbol::SymbolId,
};
use oxc_sourcemap::{SourceMap, SourceMapBuilder};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub(super) type Module = ModuleInput;

/// Pre-hoisted module template produced during the same single Oxc parse and
/// codegen pass as TypeScript transpilation.
///
/// Linking instantiates this template via linear byte-slice substitution and
/// linear source-map column shifting—zero Oxc parsing, zero `SemanticBuilder`,
/// zero second `Codegen`, and zero `maps::compose`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LinkTemplate {
    pub(crate) code: Arc<str>,
    pub(crate) imports: Box<[TemplateImport]>,
    pub(crate) slots: Box<[LinkSlot]>,
    pub(crate) local_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct TemplateImport {
    pub specifier: Arc<str>,
    pub imported: Option<Arc<str>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum SlotKind {
    Local(u32),
    Import(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct LinkSlot {
    pub byte_start: u32,
    pub byte_end: u32,
    pub line: u32,
    pub col: u32,
    pub kind: SlotKind,
}

#[derive(Clone)]
pub(super) struct LinkedModule {
    pub code: Arc<str>,
    pub map: SharedSourceMap,
}
fn error(path: &str, message: impl std::fmt::Display) -> BundleError {
    BundleError::other(format!("{path}: {message}"))
}
pub(super) fn string<'a>(literal: &StringLiteral<'a>) -> Result<&'a str, BundleError> {
    literal.value.as_str().ok_or_else(|| {
        BundleError::other(
            "module specifiers and names must not contain lone surrogates".to_owned(),
        )
    })
}
pub(super) fn name(name: &ModuleExportName<'_>) -> Result<String, BundleError> {
    Ok(match name {
        ModuleExportName::IdentifierName(id) => id.name.to_string(),
        ModuleExportName::IdentifierReference(id) => id.name.to_string(),
        ModuleExportName::StringLiteral(id) => string(id)?.to_owned(),
    })
}

pub(super) fn normalize(module: &Module, id: usize, prefix: &str) -> Module {
    // Modules without `export default` need no rewriting, parsing, or map composition.
    if !module.has_default_export {
        return Module {
            path: Arc::clone(&module.path),
            computed: module.computed,
            has_default_export: false,
            code: Arc::clone(&module.code),
            map: module.map.clone(),
            exports: module.exports.clone(),
            link_template: module.link_template.clone(),
            dependencies: module.dependencies.clone(),
        };
    }
    // Normalize default exports first so anonymous/default expressions have a
    // real lexical binding that participates in the same scope-safe renaming.
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, &module.code, SourceType::mjs()).parse();
    let mut edits = Vec::new();
    let default_name = format!("{prefix}default_{id}");
    for statement in &parsed.program.body {
        if let Statement::ExportDefaultDeclaration(export) = statement {
            let declaration = export.declaration.span();
            let named = match &export.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(f) => {
                    f.id.as_ref().map(|id| id.name.as_str())
                }
                ExportDefaultDeclarationKind::ClassDeclaration(c) => {
                    c.id.as_ref().map(|id| id.name.as_str())
                }
                _ => None,
            };
            if let Some(local) = named {
                edits.push(Edit::new(export.span.start, declaration.start, ""));
                edits.push(Edit::new(
                    export.span.end,
                    export.span.end,
                    format!("\nexport {{ {local} as default }};\n"),
                ));
            } else if let ExportDefaultDeclarationKind::FunctionDeclaration(function) =
                &export.declaration
            {
                // Anonymous default functions are instantiated before evaluation,
                // just like named functions. A const expression would introduce
                // an incorrect TDZ for imports used through a cycle.
                edits.push(Edit::new(export.span.start, declaration.start, ""));
                edits.push(Edit::new(
                    function.params.span.start,
                    function.params.span.start,
                    format!(" {default_name}"),
                ));
                edits.push(Edit::new(
                    export.span.end,
                    export.span.end,
                    format!("\nexport {{ {default_name} as default }};\n"),
                ));
            } else {
                edits.push(Edit::new(
                    export.span.start,
                    declaration.start,
                    format!("const {default_name} = ("),
                ));
                edits.push(Edit::new(
                    declaration.end,
                    export.span.end,
                    format!(");\nexport {{ {default_name} as default }};\n"),
                ));
            }
        }
    }
    if edits.is_empty() {
        return Module {
            path: Arc::clone(&module.path),
            computed: module.computed,
            has_default_export: false,
            code: Arc::clone(&module.code),
            map: module.map.clone(),
            exports: module.exports.clone(),
            link_template: module.link_template.clone(),
            dependencies: module.dependencies.clone(),
        };
    }
    let (code, map) = maps::edit_module(&module.code, &module.path, &module.map, edits);
    Module {
        path: Arc::clone(&module.path),
        computed: module.computed,
        has_default_export: false,
        code: Arc::from(code),
        map,
        exports: None,
        link_template: None,
        dependencies: module.dependencies.clone(),
    }
}

pub(super) fn link<'a>(
    module: &Module,
    id: usize,
    prefix: &str,
    surface: impl Fn(usize) -> &'a super::exports::Surface,
    externals: &super::exports::Externals,
) -> Result<LinkedModule, BundleError> {
    if let Some(template) = &module.link_template {
        return link_from_template(module, template, id, prefix, surface, externals);
    }
    link_with_scope(module, id, prefix, surface, externals, false).map(|(module, _)| module)
}

/// Build a single-pass [`LinkTemplate`] directly from the already-parsed,
/// TS-stripped AST right inside `ModuleOptions::compile`.
///
/// Returns `Ok(None)` if the printed code holds a sentinel or bundle name of its
/// own (e.g. written with a unicode escape). `program` is rewritten by then, so
/// callers must compile the module again from its source.
pub(super) fn build_template_from_program<'a>(
    path: &str,
    input_text: &str,
    allocator: &'a Allocator,
    program: &mut Program<'a>,
    scoping: &Scoping,
    external: &BTreeSet<String>,
    mapped: bool,
) -> Result<Option<(LinkTemplate, SharedSourceMap)>, BundleError> {
    // Pick a sentinel prefix guaranteed absent from the source text.
    let mut sentinel = String::from("__SLPT_");
    let mut nonce = 0u32;
    while input_text.contains(&sentinel) {
        sentinel = format!("__SLPT{nonce}_");
        nonce += 1;
    }

    let mut local_count = 0u32;
    let mut names: BTreeMap<SymbolId, String> = scoping
        .iter_bindings_in(scoping.root_scope_id())
        .enumerate()
        .map(|(n, symbol)| {
            local_count = (n as u32) + 1;
            (symbol, format!("{sentinel}B{n}_"))
        })
        .collect();

    let mut imports: Vec<TemplateImport> = Vec::new();
    let mut removed_imports = BTreeSet::new();
    let mut strip_indices: Vec<(usize, bool)> = Vec::new();

    for (stmt_idx, statement) in program.body.iter().enumerate() {
        match statement {
            Statement::ImportDeclaration(import) => {
                let source = string(&import.source)?;
                let is_external = external.contains(source);
                for specifier in import.specifiers.iter().flatten() {
                    let (local, imported) = match specifier {
                        ImportDeclarationSpecifier::ImportSpecifier(s) => {
                            (&s.local, Some(Arc::from(name(&s.imported)?)))
                        }
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                            (&s.local, Some(Arc::from("default")))
                        }
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (&s.local, None),
                    };
                    let symbol = local.symbol_id.get().expect("semantic import binding");
                    if scoping
                        .get_resolved_references(symbol)
                        .any(|reference| reference.is_write())
                    {
                        return Err(error(
                            path,
                            format!("cannot assign to import `{}`", local.name),
                        ));
                    }
                    let import_idx = imports.len();
                    imports.push(TemplateImport {
                        specifier: Arc::from(source),
                        imported,
                    });
                    names.insert(symbol, format!("{sentinel}I{import_idx}_"));
                    removed_imports.insert(symbol);
                }
                if !is_external || import.specifiers.as_ref().is_some_and(|s| !s.is_empty()) {
                    strip_indices.push((stmt_idx, false));
                }
            }
            Statement::ExportDeclaration(_) => {
                strip_indices.push((stmt_idx, true));
            }
            Statement::ExportNamedDeclaration(_)
            | Statement::ExportFromDeclaration(_)
            | Statement::ExportAllDeclaration(_) => {
                strip_indices.push((stmt_idx, false));
            }
            _ => {}
        }
    }

    if !strip_indices.is_empty() {
        keep_leading_comments(program, &strip_indices);
        let ast = AstBuilder::from_program(allocator, program);
        let mut drop_flags = vec![false; program.body.len()];
        for (idx, unwrap_decl) in strip_indices {
            if unwrap_decl {
                let stmt = program.body[idx].take_in(&ast);
                if let Statement::ExportDeclaration(export) = stmt {
                    program.body[idx] = Statement::from(export.unbox().declaration);
                }
            } else {
                drop_flags[idx] = true;
            }
        }
        let mut idx = 0usize;
        program.body.retain(|_| {
            let keep = !drop_flags[idx];
            idx += 1;
            keep
        });
    }

    let mut replacements_made = 0usize;
    if !names.is_empty() {
        let mut ast_rename = AstRename {
            allocator,
            ast: AstBuilder::from_program(allocator, program),
            scoping,
            names: &names,
            removed_imports: &removed_imports,
            replacements_made: 0,
        };
        ast_rename.visit_program(program);
        replacements_made = ast_rename.replacements_made;
    }

    let codegen_options = CodegenOptions {
        source_map_path: mapped.then(|| std::path::PathBuf::from(path)),
        ..Default::default()
    };
    let ret = Codegen::new().with_options(codegen_options).build(program);
    let mut printed_code = ret.code;
    if !printed_code.is_empty() && !printed_code.ends_with('\n') {
        printed_code.push('\n');
    }

    // `bundle_prefix` relies on templates being free of names it could pick.
    if printed_code.contains("__salp_bundle_") {
        return Ok(None);
    }
    let Some(slots) = scan_template_slots(&printed_code, &sentinel, replacements_made, mapped)
    else {
        return Ok(None);
    };
    let map = match ret.map {
        Some(map) => SharedSourceMap::from_sourcemap(map.into_owned()),
        None => SharedSourceMap::default(),
    };
    let template = LinkTemplate {
        code: Arc::from(printed_code),
        imports: imports.into_boxed_slice(),
        slots: slots.into_boxed_slice(),
        local_count,
    };
    Ok(Some((template, map)))
}

fn scan_template_slots(
    code: &str,
    sentinel: &str,
    expected_count: usize,
    mapped: bool,
) -> Option<Vec<LinkSlot>> {
    if expected_count == 0 {
        return (!code.contains(sentinel)).then_some(Vec::new());
    }
    let bytes = code.as_bytes();
    let needle = sentinel.as_bytes();
    let needle_len = needle.len();
    let mut slots = Vec::with_capacity(expected_count);
    let mut line = 0u32;
    let mut col = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == needle[0]
            && i + needle_len + 2 <= bytes.len()
            && &bytes[i..i + needle_len] == needle
        {
            let kind_byte = bytes[i + needle_len];
            let mut j = i + needle_len + 1;
            let mut num = 0u32;
            let mut digits = 0usize;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                num = num
                    .checked_mul(10)?
                    .checked_add(u32::from(bytes[j] - b'0'))?;
                j += 1;
                digits += 1;
            }
            if digits > 0 && j < bytes.len() && bytes[j] == b'_' {
                let kind = match kind_byte {
                    b'B' => SlotKind::Local(num),
                    b'I' => SlotKind::Import(num),
                    _ => return None,
                };
                let byte_end = j + 1;
                slots.push(LinkSlot {
                    byte_start: i as u32,
                    byte_end: byte_end as u32,
                    line,
                    col,
                    kind,
                });
                col += (byte_end - i) as u32;
                i = byte_end;
                continue;
            }
            return None;
        }
        let b = bytes[i];
        if !mapped {
            i += 1;
        } else if b == b'\n' {
            line += 1;
            col = 0;
            i += 1;
        } else if b < 0x80 {
            col += 1;
            i += 1;
        } else {
            let ch = code[i..].chars().next().unwrap();
            col += ch.len_utf16() as u32;
            i += ch.len_utf8();
        }
    }

    (slots.len() == expected_count).then_some(slots)
}

fn link_from_template<'a>(
    module: &Module,
    template: &LinkTemplate,
    id: usize,
    prefix: &str,
    surface: impl Fn(usize) -> &'a super::exports::Surface,
    externals: &super::exports::Externals,
) -> Result<LinkedModule, BundleError> {
    let mut import_values: Vec<String> = Vec::with_capacity(template.imports.len());
    for imp in &template.imports {
        let dep = module.dependencies[imp.specifier.as_ref()].map(&surface);
        let value = match (dep, imp.imported.as_deref()) {
            (Some(dep), Some(name)) => {
                if dep.ambiguous.contains(name) {
                    return Err(error(&module.path, format!("ambiguous export `{name}`")));
                }
                dep.exports.get(name).cloned().ok_or_else(|| {
                    error(&module.path, format!("dependency does not export `{name}`"))
                })?
            }
            (Some(dep), None) => dep.namespace.clone(),
            (None, imported) => {
                externals[&(imp.specifier.to_string(), imported.map(str::to_owned))].clone()
            }
        };
        import_values.push(value);
    }

    if template.slots.is_empty() {
        let final_map = if module.map.is_empty() {
            SharedSourceMap::default()
        } else {
            let shifted = shift_template_sourcemap(module.map.as_sourcemap(), &[], &[], &[]);
            let shared = SharedSourceMap::from_sourcemap(shifted);
            shared.warm_pre_encoded();
            shared
        };
        return Ok(LinkedModule {
            code: Arc::clone(&template.code),
            map: final_map,
        });
    }

    let local_values: Vec<String> = (0..template.local_count)
        .map(|n| format!("{prefix}m{id}_{n}"))
        .collect();

    let tpl = template.code.as_ref();
    let mut out_len = tpl.len() as isize;
    for slot in &template.slots {
        let rep_len = match slot.kind {
            SlotKind::Local(n) => local_values[n as usize].len(),
            SlotKind::Import(k) => import_values[k as usize].len(),
        };
        out_len += rep_len as isize - (slot.byte_end - slot.byte_start) as isize;
    }
    let mut code = String::with_capacity(out_len.max(0) as usize);
    let mut cursor = 0usize;
    for slot in &template.slots {
        code.push_str(&tpl[cursor..slot.byte_start as usize]);
        let rep = match slot.kind {
            SlotKind::Local(n) => local_values[n as usize].as_str(),
            SlotKind::Import(k) => import_values[k as usize].as_str(),
        };
        code.push_str(rep);
        cursor = slot.byte_end as usize;
    }
    code.push_str(&tpl[cursor..]);

    let final_map = if module.map.is_empty() {
        SharedSourceMap::default()
    } else {
        let shifted = shift_template_sourcemap(
            module.map.as_sourcemap(),
            &template.slots,
            &local_values,
            &import_values,
        );
        let shared = SharedSourceMap::from_sourcemap(shifted);
        shared.warm_pre_encoded();
        shared
    };
    Ok(LinkedModule {
        code: Arc::from(code),
        map: final_map,
    })
}

fn shift_template_sourcemap(
    template_map: &SourceMap<'_>,
    slots: &[LinkSlot],
    local_values: &[String],
    import_values: &[String],
) -> SourceMap<'static> {
    let mut builder = SourceMapBuilder::default();
    let sources: Vec<u32> = template_map
        .get_sources()
        .zip(template_map.get_source_contents())
        .map(|(src, content)| {
            builder.add_source_and_content(src.unwrap_or(""), content.unwrap_or(""))
        })
        .collect();
    let mut slot_idx = 0usize;
    let mut cur_line = u32::MAX;
    let mut col_shift = 0i64;
    for token in template_map.get_tokens() {
        let line = token.get_dst_line();
        if line != cur_line {
            while slot_idx < slots.len() && slots[slot_idx].line < line {
                slot_idx += 1;
            }
            cur_line = line;
            col_shift = 0;
        }
        let dst_col = token.get_dst_col();
        while slot_idx < slots.len()
            && slots[slot_idx].line == line
            && slots[slot_idx].col < dst_col
        {
            let slot = &slots[slot_idx];
            let rep_len = match slot.kind {
                SlotKind::Local(n) => local_values[n as usize].len(),
                SlotKind::Import(k) => import_values[k as usize].len(),
            };
            let old_len = (slot.byte_end - slot.byte_start) as usize;
            col_shift += rep_len as i64 - old_len as i64;
            slot_idx += 1;
        }
        let new_dst_col = (i64::from(dst_col) + col_shift).max(0) as u32;
        builder.add_token(
            line,
            new_dst_col,
            token.get_src_line(),
            token.get_src_col(),
            token.get_source_id().map(|id| sources[id as usize]),
            None,
        );
    }
    builder.into_sourcemap().into_owned()
}

/// An isolated synchronous module keeps lexical names visible to direct eval.
/// Import aliases are real local bindings; graph/export identities remain unique.
pub(super) fn link_isolated<'a>(
    module: &Module,
    id: usize,
    prefix: &str,
    surface: impl Fn(usize) -> &'a super::exports::Surface,
    externals: &super::exports::Externals,
) -> Result<(LinkedModule, BTreeMap<String, String>), BundleError> {
    link_with_scope(module, id, prefix, surface, externals, true)
}

fn link_with_scope<'a>(
    module: &Module,
    id: usize,
    prefix: &str,
    surface: impl Fn(usize) -> &'a super::exports::Surface,
    externals: &super::exports::Externals,
    isolated: bool,
) -> Result<(LinkedModule, BTreeMap<String, String>), BundleError> {
    let allocator = Allocator::default();
    let source = module.code.as_ref();
    let mut parsed = Parser::new(&allocator, source, SourceType::mjs()).parse();
    if let Some(diagnostic) = parsed.diagnostics.first() {
        return Err(error(&module.path, diagnostic));
    }
    let semantic = SemanticBuilder::new()
        .with_build_nodes(isolated)
        .with_check_syntax_error(true)
        .build(&parsed.program);
    if let Some(diagnostic) = semantic.diagnostics.first() {
        return Err(error(&module.path, diagnostic));
    }
    let scoping = semantic.semantic.scoping();
    let bindings: BTreeMap<SymbolId, String> = scoping
        .iter_bindings_in(scoping.root_scope_id())
        .enumerate()
        .map(|(n, symbol)| (symbol, format!("{prefix}m{id}_{n}")))
        .collect();
    let locals = if isolated {
        bindings
            .iter()
            .map(|(symbol, binding)| (binding.clone(), scoping.symbol_name(*symbol).to_owned()))
            .collect()
    } else {
        BTreeMap::new()
    };
    let mut names = if isolated { BTreeMap::new() } else { bindings };
    let mut imports = String::new();
    let mut next_getter = 0;
    let mut edits = Vec::new();
    let dependency = |specifier: &str| -> Option<&'a super::exports::Surface> {
        module.dependencies[specifier].map(&surface)
    };
    let exported = |dep: &super::exports::Surface, export: &str| -> Result<String, BundleError> {
        if dep.ambiguous.contains(export) {
            return Err(error(&module.path, format!("ambiguous export `{export}`")));
        }
        dep.exports.get(export).cloned().ok_or_else(|| {
            error(
                &module.path,
                format!("dependency does not export `{export}`"),
            )
        })
    };
    let mut removed_imports = BTreeSet::new();
    let mut strip_indices: Vec<(usize, bool)> = Vec::new();
    for (stmt_idx, statement) in parsed.program.body.iter().enumerate() {
        match statement {
            Statement::ImportDeclaration(import) => {
                let source = string(&import.source)?;
                let dep = dependency(source);
                for specifier in import.specifiers.iter().flatten() {
                    let (local, imported) = match specifier {
                        ImportDeclarationSpecifier::ImportSpecifier(s) => {
                            (&s.local, Some(name(&s.imported)?))
                        }
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                            (&s.local, Some("default".into()))
                        }
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (&s.local, None),
                    };
                    let live = isolated && dep.is_some() && imported.is_some();
                    let value = match (dep, imported) {
                        (Some(dep), Some(name)) => exported(dep, &name)?,
                        (Some(dep), None) => dep.namespace.clone(),
                        (None, imported) => externals[&(source.into(), imported)].clone(),
                    };
                    let symbol = local.symbol_id.get().expect("semantic import binding");
                    if scoping
                        .get_resolved_references(symbol)
                        .any(|reference| reference.is_write())
                    {
                        return Err(error(
                            &module.path,
                            format!("cannot assign to import `{}`", local.name),
                        ));
                    }
                    if live {
                        // Only direct eval needs the lexical alias. Source references
                        // read the dependency on every use, including after a write.
                        if scoping
                            .scope_flags(scoping.root_scope_id())
                            .contains_direct_eval()
                        {
                            imports.push_str(&format!("const {} = {value};\n", local.name));
                        }
                        // Keep the module key and export name in one place even if
                        // a short alias is used thousands of times.
                        let getter = format!("{prefix}read{next_getter}");
                        next_getter += 1;
                        imports.push_str(&format!("const {getter} = () => {value};\n"));
                        let value = format!("({getter}())");
                        let nodes = semantic.semantic.nodes();
                        for reference in scoping.get_resolved_references(symbol) {
                            let parent = nodes.parent_kind(reference.node_id());
                            if matches!(parent, AstKind::ExportSpecifier(_)) {
                                continue;
                            }
                            let span = semantic.semantic.reference_span(reference);
                            let read = if matches!(parent, AstKind::ObjectProperty(prop) if prop.shorthand)
                            {
                                format!("[{:?}]: {value}", local.name.as_str())
                            } else {
                                value.clone()
                            };
                            edits.push(Edit::new(span.start, span.end, read));
                        }
                    } else if isolated {
                        imports.push_str(&format!("const {} = {value};\n", local.name));
                    } else {
                        names.insert(symbol, value);
                    }
                    removed_imports.insert(symbol);
                }
                // Keep side-effect-only runtime imports. Named runtime bindings
                // are emitted once by the plan so diamonds share symbol identity.
                if dep.is_some() || import.specifiers.as_ref().is_some_and(|s| !s.is_empty()) {
                    if isolated {
                        edits.push(Edit::new(import.span.start, import.span.end, ""));
                    } else {
                        strip_indices.push((stmt_idx, false));
                    }
                }
            }

            Statement::ExportDeclaration(export) => {
                if isolated {
                    edits.push(Edit::new(
                        export.span.start,
                        export.declaration.span().start,
                        "",
                    ));
                } else {
                    strip_indices.push((stmt_idx, true));
                }
            }
            Statement::ExportNamedDeclaration(export) => {
                if isolated {
                    edits.push(Edit::new(export.span.start, export.span.end, ""));
                } else {
                    strip_indices.push((stmt_idx, false));
                }
            }
            Statement::ExportFromDeclaration(export) => {
                if isolated {
                    edits.push(Edit::new(export.span.start, export.span.end, ""));
                } else {
                    strip_indices.push((stmt_idx, false));
                }
            }
            Statement::ExportAllDeclaration(export) => {
                if isolated {
                    edits.push(Edit::new(export.span.start, export.span.end, ""));
                } else {
                    strip_indices.push((stmt_idx, false));
                }
            }
            _ => {}
        }
    }

    if isolated {
        let (mut code, mut map) = maps::edit_module(source, &module.path, &module.map, edits);
        if !imports.is_empty() {
            // Apply the insertion separately: a removal starting at byte zero must
            // not hide the hoisted local imports as an overlapping source edit.
            let start = parsed
                .program
                .directives
                .last()
                .map_or(0, |directive| directive.span.end);
            let edits = vec![Edit::new(start, start, format!("\n{imports}"))];
            (code, map) = maps::edit_module(&code, &module.path, &map, edits);
        }
        code.push('\n');
        return Ok((
            LinkedModule {
                code: Arc::from(code),
                map,
            },
            locals,
        ));
    }

    let scoping = semantic.semantic.into_scoping();
    // Fast path: module has no bindings to rename and no module statements to strip.
    if names.is_empty() && strip_indices.is_empty() {
        let mut code = String::with_capacity(source.len() + 1);
        code.push_str(source);
        if !code.is_empty() && !code.ends_with('\n') {
            code.push('\n');
        }
        return Ok((
            LinkedModule {
                code: Arc::from(code),
                map: module.map.clone(),
            },
            locals,
        ));
    }

    // Mutate the parsed AST in place and run Codegen once — eliminates
    // character-level `maps::edit`, a redundant Oxc re-parse, and one
    // `maps::compose` pass per module.
    if !strip_indices.is_empty() {
        keep_leading_comments(&parsed.program, &strip_indices);
        let ast = AstBuilder::from_program(&allocator, &parsed.program);
        let mut drop_flags = vec![false; parsed.program.body.len()];
        for (idx, unwrap_decl) in strip_indices {
            if unwrap_decl {
                let stmt = parsed.program.body[idx].take_in(&ast);
                if let Statement::ExportDeclaration(export) = stmt {
                    parsed.program.body[idx] = Statement::from(export.unbox().declaration);
                }
            } else {
                drop_flags[idx] = true;
            }
        }
        let mut idx = 0usize;
        parsed.program.body.retain(|_| {
            let keep = !drop_flags[idx];
            idx += 1;
            keep
        });
    }
    if !names.is_empty() {
        let mut ast_rename = AstRename {
            allocator: &allocator,
            ast: AstBuilder::from_program(&allocator, &parsed.program),
            scoping: &scoping,
            names: &names,
            removed_imports: &removed_imports,
            replacements_made: 0,
        };
        ast_rename.visit_program(&mut parsed.program);
    }
    let want_map = !module.map.is_empty();
    let mut codegen_options = CodegenOptions::default();
    if want_map {
        codegen_options.source_map_path = Some(std::path::PathBuf::from(module.path.as_ref()));
    }
    let ret = Codegen::new()
        .with_options(codegen_options)
        .build(&parsed.program);
    let final_map = match ret.map {
        Some(printed_map) => {
            let composed = SharedSourceMap::from_sourcemap(maps::compose(
                &printed_map,
                module.map.as_sourcemap(),
            ));
            composed.warm_pre_encoded();
            composed
        }
        None => SharedSourceMap::default(),
    };
    let mut printed_code = ret.code;
    if !printed_code.is_empty() && !printed_code.ends_with('\n') {
        printed_code.push('\n');
    }
    Ok((
        LinkedModule {
            code: Arc::from(printed_code),
            map: final_map,
        },
        locals,
    ))
}
pub(super) fn declared_names(declaration: &Declaration<'_>) -> Vec<String> {
    match declaration {
        Declaration::VariableDeclaration(v) => v
            .declarations
            .iter()
            .flat_map(|d| d.id.get_binding_identifiers())
            .map(|id| id.name.to_string())
            .collect(),
        Declaration::FunctionDeclaration(f) => f.id.iter().map(|id| id.name.to_string()).collect(),
        Declaration::ClassDeclaration(c) => c.id.iter().map(|id| id.name.to_string()).collect(),
        _ => vec![],
    }
}
/// Give the comments above a statement to it again where the TypeScript transform
/// has put a new node in its place, as for an enum. Drop those that follow code on
/// its line: codegen prints them on the next line, where they seem to be about the
/// next statement.
pub(super) fn settle_comments(program: &mut Program<'_>) {
    if program.comments.is_empty() {
        return;
    }
    let mut statements: Vec<_> = program
        .body
        .iter()
        .map(|statement| (statement.span().start, statement.node_id()))
        .collect();
    // The transform may add statements out of source order, or several for one.
    statements.sort_by_key(|(start, _)| *start);
    statements.dedup_by_key(|(start, _)| *start);
    for comment in &mut program.comments {
        if comment.is_trailing() {
            comment.node_id.set(None);
        } else if !comment.is_annotation() {
            let start = comment.attached_to;
            if let Ok(found) = statements.binary_search_by_key(&start, |(start, _)| *start) {
                comment.node_id.set(Some(statements[found].1));
                comment.placement = CommentPlacement::Leading;
            }
        }
    }
}

/// Codegen prints a comment together with the node that owns it. Hand the
/// comments above each stripped statement to what is printed in its place: the
/// unwrapped declaration, or the next statement that stays.
fn keep_leading_comments(program: &Program<'_>, strip_indices: &[(usize, bool)]) {
    if program.comments.is_empty() {
        return;
    }
    let mut stripped = strip_indices.iter().rev().peekable();
    let mut next = None;
    let mut moves = Vec::with_capacity(strip_indices.len());
    for (idx, statement) in program.body.iter().enumerate().rev() {
        let id = statement.node_id();
        let printed = match stripped.next_if(|(stripped, _)| *stripped == idx) {
            None => Some(id),
            Some((_, true)) => match statement {
                Statement::ExportDeclaration(export) => Some(export.declaration.node_id()),
                _ => Some(id),
            },
            Some((_, false)) => next,
        };
        if let Some(to) = printed.filter(|to| *to != id) {
            moves.push((id, to));
        }
        next = printed;
    }
    moves.sort_unstable();
    for comment in &program.comments {
        let Some(owner) = comment.node_id.get() else {
            continue;
        };
        // What is left at the end of a module, such as the link to its source map,
        // goes with its last export.
        if comment.placement != CommentPlacement::Leading {
            continue;
        }
        if let Ok(found) = moves.binary_search_by_key(&owner, |(from, _)| *from) {
            comment.node_id.set(Some(moves[found].1));
        }
    }
}

struct AstRename<'a, 's> {
    allocator: &'a Allocator,
    ast: AstBuilder<'a>,
    scoping: &'s Scoping,
    names: &'s BTreeMap<SymbolId, String>,
    removed_imports: &'s BTreeSet<SymbolId>,
    replacements_made: usize,
}

impl<'a> AstRename<'a, '_> {
    fn renamed_symbol(&self, symbol: SymbolId) -> Option<&str> {
        if self.removed_imports.contains(&symbol) {
            return None;
        }
        self.names.get(&symbol).map(String::as_str)
    }

    fn renamed_ref(&self, id: &IdentifierReference<'a>) -> Option<&str> {
        let symbol = id
            .reference_id
            .get()
            .and_then(|ref_id| self.scoping.get_reference(ref_id).symbol_id())?;
        self.names.get(&symbol).map(String::as_str)
    }

    fn alloc_ident(&self, name: &str) -> Ident<'a> {
        Ident::from(self.allocator.alloc_str(name))
    }
}

impl<'a> VisitMut<'a> for AstRename<'a, '_> {
    fn visit_object_property(&mut self, property: &mut ObjectProperty<'a>) {
        if property.shorthand {
            if let Expression::Identifier(id) = &property.value {
                if self.renamed_ref(id).is_some() {
                    property.shorthand = false;
                }
            }
        }
        walk_mut::walk_object_property(self, property);
    }

    fn visit_binding_property(&mut self, property: &mut BindingProperty<'a>) {
        if property.shorthand {
            let needs_expand = property
                .value
                .get_binding_identifiers()
                .into_iter()
                .any(|id| {
                    id.symbol_id
                        .get()
                        .and_then(|sym| self.renamed_symbol(sym))
                        .is_some()
                });
            if needs_expand {
                property.shorthand = false;
            }
        }
        walk_mut::walk_binding_property(self, property);
    }

    fn visit_assignment_target_property(&mut self, property: &mut AssignmentTargetProperty<'a>) {
        if let AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(prop) = property {
            if let Some(new_name) = self.renamed_ref(&prop.binding).map(str::to_owned) {
                let prop_span = prop.span;
                let binding_span = prop.binding.span;
                let original_name = prop.binding.name;
                if let Some(init) = &mut prop.init {
                    self.visit_expression(init);
                }
                let init = prop.init.take();
                let renamed = self.alloc_ident(&new_name);
                let key =
                    PropertyKey::new_static_identifier(binding_span, original_name, &self.ast);
                let target = match init {
                    Some(init) => AssignmentTargetMaybeDefault::new_assignment_target_with_default(
                        prop_span,
                        AssignmentTarget::new_assignment_target_identifier(
                            binding_span,
                            renamed,
                            &self.ast,
                        ),
                        init,
                        &self.ast,
                    ),
                    None => AssignmentTargetMaybeDefault::new_assignment_target_identifier(
                        binding_span,
                        renamed,
                        &self.ast,
                    ),
                };
                *property = AssignmentTargetProperty::new_assignment_target_property_property(
                    prop_span, key, target, &self.ast,
                );
                self.replacements_made += 1;
                return;
            }
        }
        walk_mut::walk_assignment_target_property(self, property);
    }

    fn visit_binding_identifier(&mut self, id: &mut BindingIdentifier<'a>) {
        if let Some(new_name) = id.symbol_id.get().and_then(|sym| self.renamed_symbol(sym)) {
            id.name = self.alloc_ident(new_name);
            self.replacements_made += 1;
        }
    }

    fn visit_identifier_reference(&mut self, id: &mut IdentifierReference<'a>) {
        if let Some(new_name) = self.renamed_ref(id) {
            id.name = self.alloc_ident(new_name);
            self.replacements_made += 1;
        }
    }
}
