//! Edits to names a script puts together: `` `function ${NAME}/go` ``.

use std::collections::BTreeMap;
use std::ops::Range;

use salp_bedrock::{ScriptText, ScriptTextPart, ScriptTextUse};
use salp_language_analysis::{embedded_command_source, CommandDocument};

use super::{command_file, renamed_argument, renamed_path_value, Edits, Moves};

/// The renames as names a script puts together see them.
pub(super) struct ComputedRenames<'a> {
    pub moves: &'a Moves,
    /// The folders among the renamed paths. A name whose end only the running
    /// script knows can follow these alone.
    pub folders: Vec<(String, String)>,
    /// The files that stay: a name one of them has too keeps naming it.
    pub staying: Vec<&'a str>,
}

/// Whether a name a script puts together can name the file `path`.
pub(super) fn can_be_computed(path: &str) -> bool {
    [
        "functionReference",
        "lootTableReference",
        "structureReference",
    ]
    .into_iter()
    .filter_map(command_file)
    .any(|(folder, _)| within(path, folder).is_some())
}

/// The rest of `path` in a pack's `folder`, which ends in `/`.
fn within<'a>(path: &'a str, folder: &str) -> Option<&'a str> {
    path.strip_prefix(folder).or_else(|| {
        path.match_indices(folder)
            .find(|(at, _)| path[..*at].ends_with('/'))
            .map(|(at, _)| &path[at + folder.len()..])
    })
}

/// Replacements in a decoded text, in order.
type Changes = Vec<(Range<usize>, String)>;

struct PartEdit<'a> {
    part: &'a ScriptTextPart,
    /// The part's text.
    value: &'a str,
    changes: Changes,
}

pub(super) fn computed_edits(
    file: &str,
    source: &str,
    renames: &ComputedRenames<'_>,
    edits: &mut Edits,
) {
    let texts = salp_bedrock::script_texts(file, source);
    let mut constants = BTreeMap::<usize, Vec<(usize, PartEdit)>>::new();
    let mut literals = Vec::new();
    let mut substitutions = Vec::new();
    let mut blocked = vec![false; texts.len()];
    let mut pending = Vec::new();
    for (index, text) in texts.iter().enumerate() {
        let mut individual_move = false;
        let changes = renames.changes(text, &mut individual_move);
        if let Some(limit) = text.member_limit {
            // A whole argument before an uncertain coordinate can still be
            // quoted. Inside an argument only a complete folder is safe.
            let prefix = text.value[..limit].rfind(['/', ':']).map_or(0, |at| at + 1);
            if individual_move
                || changes.iter().any(|(range, new)| {
                    range.end >= limit
                        && (prefix == 0
                            || trimmed(&text.value, range.clone(), new.clone()).0.end > prefix)
                })
            {
                pending.push(index);
            }
        }
        // Count every read, including skipped expressions. Dropping one
        // could turn an initializer edit into a new inline substitution.
        for edit in part_edits(text, changes) {
            if edit.part.constant.is_some() {
                constants
                    .entry(edit.part.source.start)
                    .or_default()
                    .push((index, edit));
            } else {
                literals.push((index, edit));
            }
        }
    }

    // An initializer shared by several expressions must change together
    // with all their other parts, or a rename can leave half a path.
    let mut linked = vec![Vec::new(); texts.len()];
    for mut uses in constants.into_values() {
        let (index, first) = &uses[0];
        let reads = first.part.constant.as_ref().and_then(|used| used.uses);
        if reads == Some(uses.len()) && uses.iter().all(|(_, other)| other.changes == first.changes)
        {
            for (other, _) in &uses[1..] {
                linked[*index].push(*other);
                linked[*other].push(*index);
            }
            literals.push(uses.swap_remove(0));
        } else {
            substitutions.extend(uses);
        }
    }
    while let Some(index) = pending.pop() {
        if !blocked[index] {
            blocked[index] = true;
            pending.extend(&linked[index]);
        }
    }
    for (index, edit) in literals {
        if !blocked[index] {
            edit_literal(source, &edit, edits);
        }
    }
    for (index, edit) in substitutions {
        if !blocked[index] {
            let part = edit.part;
            let Some(constant) = &part.constant else {
                continue;
            };
            let value = edit.updated_value();
            let written = if constant.in_template {
                escaped(&value, b'`')
            } else {
                let quote = part.quote as char;
                format!("{quote}{}{quote}", escaped(&value, part.quote))
            };
            edits.insert(constant.site.start, (constant.site.clone(), written));
        }
    }
}

impl ComputedRenames<'_> {
    /// What the renames change in `text`.
    fn changes(&self, text: &ScriptText, individual_move: &mut bool) -> Changes {
        match &text.used_as {
            ScriptTextUse::File { folder, extension } => self
                .renamed(
                    text,
                    0..text.value.len(),
                    folder,
                    extension,
                    individual_move,
                )
                .into_iter()
                .collect(),
            ScriptTextUse::Command => {
                let (command, offset, _) = embedded_command_source(&text.value);
                let mut changes = Changes::new();
                let document = CommandDocument::new(command);
                let around_unknown;
                let arguments = if text.unknown.is_empty() && text.member_limit.is_none() {
                    document.arguments()
                } else {
                    around_unknown = document.arguments_around_unknown();
                    &around_unknown
                };
                for argument in arguments {
                    let Some((folder, extension)) = command_file(argument.role) else {
                        continue;
                    };
                    let start = argument.range.start + offset;
                    let end = argument.range.end + offset;
                    let Some((range, new)) =
                        self.renamed(text, start..end, folder, extension, individual_move)
                    else {
                        continue;
                    };
                    // A dynamic name changes only its known folder prefix.
                    // Enclose the entire argument, including its runtime suffix.
                    if range.end < end && range.start == start && super::requires_quotes(&new) {
                        if text
                            .parts
                            .iter()
                            .any(|part| part.at.start <= end && end <= part.at.end)
                        {
                            changes.push((range, format!("\"{}", super::escaped(&new))));
                            changes.push((end..end, "\"".into()));
                        }
                    } else {
                        changes.push((range, new));
                    }
                }
                changes
            }
        }
    }

    /// The change to the name at `range`, of a file in the pack's `folder`.
    fn renamed(
        &self,
        text: &ScriptText,
        range: Range<usize>,
        folder: &str,
        extension: &str,
        individual_move: &mut bool,
    ) -> Option<(Range<usize>, String)> {
        let written = text.value.get(range.clone())?;
        let quoted = usize::from(written.starts_with('"'));
        let Some(unknown) = text.unknown.iter().find(|at| range.contains(*at)) else {
            let name = written.trim_matches('"').trim_start_matches('/');
            let name = name.strip_prefix("mystructure:").unwrap_or(name);
            let mut name = name.replace(':', "/");
            if !name.ends_with(extension) {
                name.push_str(extension);
            }
            let names = |path: &str| within(path, folder) == Some(name.as_str());
            let (old, new) = self.moves.iter().find(|(old, _)| names(old))?;
            if self.staying.iter().any(|path| names(path)) {
                return None;
            }
            // Only commands quote names.
            let renamed = match text.used_as {
                ScriptTextUse::Command => renamed_argument(written, old, new),
                ScriptTextUse::File { .. } => renamed_path_value(written, old, new),
            };
            let renamed = renamed?;
            // If the runtime member is part of the argument, its file
            // may differ. Only a move of the enclosing folder applies.
            if text.member_limit.is_some_and(|limit| range.end >= limit) {
                *individual_move |= !self.folders.iter().any(|(from, to)| {
                    old.strip_prefix(from).is_some_and(|suffix| {
                        suffix.starts_with('/') && new.strip_prefix(to) == Some(suffix)
                    })
                });
            }
            return Some((range, renamed));
        };
        // Only whole folders before the unknown part are certain.
        let start = range.start + quoted;
        let known = text.value.get(start..*unknown)?;
        let known = &known[..known.rfind(['/', ':'])? + 1];
        let path = known.replace(':', "/");
        self.folders.iter().find_map(|(old, new)| {
            let (old, new) = (format!("{old}/"), format!("{new}/"));
            let (old, new) = (within(&old, folder)?, within(&new, folder)?);
            let rest = path.strip_prefix(old).filter(|_| !old.is_empty())?;
            let stays =
                |path: &&str| within(path, folder).is_some_and(|rest| rest.starts_with(old));
            if new.is_empty() || self.staying.iter().any(stays) {
                return None;
            }
            let mut renamed = format!("{new}{rest}");
            if known.contains(':') {
                renamed = renamed.replacen('/', ":", 1);
            }
            Some((start..start + known.len(), renamed))
        })
    }
}

/// `changes` to the whole text as edits to the parts that spell it.
fn part_edits(text: &ScriptText, changes: Changes) -> Vec<PartEdit<'_>> {
    let mut edits: Vec<PartEdit> = text
        .parts
        .iter()
        .map(|part| PartEdit {
            part,
            value: &text.value[part.at.clone()],
            changes: Vec::new(),
        })
        .collect();
    for (range, new) in changes {
        let holds = |edit: &PartEdit, range: &Range<usize>| {
            edit.part.at.start <= range.start && range.end <= edit.part.at.end
        };
        let (range, new) = if edits.iter().any(|edit| holds(edit, &range)) {
            (range, new)
        } else {
            trimmed(&text.value, range, new)
        };
        let whole = edits.iter().position(|edit| holds(edit, &range));
        // A name spelled in several parts goes into the first of them.
        let mut new = Some(new);
        for (index, edit) in edits.iter_mut().enumerate() {
            let at = &edit.part.at;
            let shared = range.start.max(at.start)..range.end.min(at.end);
            let touched = whole.map_or(shared.start < shared.end, |whole| whole == index);
            if touched {
                let local = shared.start - at.start..shared.end - at.start;
                edit.changes.push((local, new.take().unwrap_or_default()));
            }
        }
    }
    edits.retain(|edit| !edit.changes.is_empty());
    edits
}

/// The change without what the old and the new text start and end with alike.
fn trimmed(value: &str, range: Range<usize>, new: String) -> (Range<usize>, String) {
    let old = &value[range.clone()];
    let shared = |pairs: &mut dyn Iterator<Item = (char, char)>| -> usize {
        pairs
            .take_while(|(left, right)| left == right)
            .map(|(ch, _)| ch.len_utf8())
            .sum()
    };
    let start = shared(&mut old.chars().zip(new.chars()));
    let end = shared(&mut old[start..].chars().rev().zip(new[start..].chars().rev()));
    (
        range.start + start..range.end - end,
        new[start..new.len() - end].to_owned(),
    )
}

impl PartEdit<'_> {
    fn updated_value(&self) -> String {
        let mut value = self.value.to_owned();
        for (range, new) in self.changes.iter().rev() {
            value.replace_range(range.clone(), new);
        }
        value
    }
}

/// Changes the contents of the literal that spells the part.
fn edit_literal(source: &str, edit: &PartEdit<'_>, edits: &mut Edits) {
    let Some(raw) = source.get(edit.part.source.clone()) else {
        return;
    };
    let base = edit.part.source.start;
    if raw != edit.value {
        // JavaScript escapes can span any number of source bytes. Oxc
        // already decoded this part, so apply its edits before escaping it.
        edits.insert(
            base,
            (
                edit.part.source.clone(),
                escaped(&edit.updated_value(), edit.part.quote),
            ),
        );
        return;
    }
    for (range, new) in &edit.changes {
        edits.insert(
            base + range.start,
            (
                base + range.start..base + range.end,
                escaped(new, edit.part.quote),
            ),
        );
    }
}

/// `text` as the contents of a literal in `quote`s.
fn escaped(text: &str, quote: u8) -> String {
    let quote = quote as char;
    let mut out = String::with_capacity(text.len());
    let mut rest = text.chars().peekable();
    while let Some(ch) = rest.next() {
        if matches!(ch, '\n' | '\r') {
            out.push_str(if ch == '\n' { "\\n" } else { "\\r" });
            continue;
        }
        if ch == '\\' || ch == quote || quote == '`' && ch == '$' && rest.peek() == Some(&'{') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rename(source: &str, old: &str, new: &str, folders: Vec<(String, String)>) -> String {
        let moves = Moves::from([(old.to_owned(), new.to_owned())]);
        let renames = ComputedRenames {
            moves: &moves,
            folders,
            staying: Vec::new(),
        };
        let mut edits = Edits::new();
        computed_edits("BP/scripts/main.ts", source, &renames, &mut edits);
        let mut result = source.to_owned();
        for (range, new) in edits.into_values().rev() {
            result.replace_range(range, &new);
        }
        result
    }

    #[test]
    fn computed_rename_keeps_all_parts_of_a_shared_initializer_together() {
        let source = "const KEY = 'c'; const opts = {ext:'.json', ...{}}; tables.getLootTable(KEY + 'ow' + opts.ext); tables.getLootTable(KEY + 'ow')";
        let renamed = rename(
            source,
            "BP/loot_tables/cow.json",
            "BP/loot_tables/bison.json",
            vec![],
        );
        assert_eq!(renamed, source);
    }

    #[test]
    fn computed_rename_does_not_inline_a_shared_template_after_skipping_a_member() {
        let source = "const KEY = 'cow'; const opts = {ext:'.json', ...{}}; tables.getLootTable(`$${KEY}${opts.ext}`); tables.getLootTable(`$${KEY}`)";
        let renamed = rename(
            source,
            "BP/loot_tables/$cow.json",
            "BP/loot_tables/${1}.json",
            vec![],
        );
        assert_eq!(renamed, source);
    }

    #[test]
    fn computed_rename_moves_a_known_file_before_an_unknown_coordinate() {
        let source = "player.runCommand(`structure load demo:hut ~ ~ ${pos.z}`)";
        let renamed = rename(
            source,
            "BP/structures/demo/hut.mcstructure",
            "BP/structures/demo/cabin.mcstructure",
            vec![],
        );
        assert_eq!(renamed, source.replace("demo:hut", "demo:cabin"));
    }

    #[test]
    fn computed_rename_follows_names_behind_unknown_words() {
        for (folder, extension, command) in [
            ("loot_tables", "json", "loot spawn ${pos} loot demo/go"),
            (
                "functions",
                "mcfunction",
                "schedule on_area_loaded add ${from} ${to} demo/go",
            ),
            (
                "functions",
                "mcfunction",
                "execute if score @s points ${op} ${n} run function demo/go",
            ),
        ] {
            let source = format!("player.runCommand(`{command}`)");
            let renamed = rename(
                &source,
                &format!("BP/{folder}/demo/go.{extension}"),
                &format!("BP/{folder}/demo/stop.{extension}"),
                vec![],
            );
            assert_eq!(renamed, source.replace("demo/go", "demo/stop"));
        }
    }

    #[test]
    fn computed_rename_requires_the_actual_folder_to_move() {
        let source =
            "const loot={kind:'cow',...{kind:'pig'}}; tables.getLootTable('demo/'+loot.kind)";
        let renamed = rename(
            source,
            "BP/loot_tables/demo/cow.json",
            "BP/loot_tables/herd/cow.json",
            vec![(
                "BP/loot_tables/other".into(),
                "BP/loot_tables/different".into(),
            )],
        );
        assert_eq!(renamed, source);
    }

    #[test]
    fn computed_rename_quotes_a_folder_before_an_unknown_coordinate() {
        let source = "player.runCommand(`structure load demo:hut ~ ~ ${pos.z}`)";
        let renamed = rename(
            source,
            "BP/structures/demo/hut.mcstructure",
            "BP/structures/big demo/hut.mcstructure",
            vec![("BP/structures/demo".into(), "BP/structures/big demo".into())],
        );
        assert_eq!(renamed, source.replace("demo:hut", r#""big demo:hut""#));
    }

    #[test]
    fn computed_rename_does_not_quote_or_reinterpret_uncertain_arguments() {
        for (folder, extension, source) in [
            ("functions", "mcfunction", "const args={kind:'cow'}; args.__proto__={set refresh(v){this.kind=v}}; args.refresh='pig'; console.log(args.kind); player.runCommand('function demo/' + args.kind)"),
            ("functions", "mcfunction", "const args={tail:'area go',...{tail:'zone go'}}; player.runCommand(`schedule on_area_loaded add tickingarea demo/${args.tail}`)"),
            ("loot_tables", "json", "const args={tail:'cow mainhand',...{tail:'pig mainhand'}}; player.runCommand(`loot give @s loot demo/${args.tail}`)"),
        ] {
            let old = format!("BP/{folder}/demo");
            for destination in ["herd", "big demo"] {
                let new = format!("BP/{folder}/{destination}");
                assert_eq!(
                    rename(source, &format!("{old}/pig.{extension}"), &format!("{new}/pig.{extension}"), vec![(old.clone(), new)]),
                    source
                );
            }
        }
    }

    #[test]
    fn computed_rename_keeps_prefixes_across_sums_and_later_coordinates() {
        for (folder, extension, source) in [
            ("loot_tables", "json", "const loot={kind:'cow',...{kind:'pig'}}; tables.getLootTable('demo/' + (x + loot.kind))"),
            ("loot_tables", "json", "const loot={kind:'cow',...{kind:'pig'}}; tables.getLootTable(`/demo/${loot.kind}`)"),
            ("structures", "mcstructure", "player.runCommand(`structure load demo:${name} ~ ~ ${pos.z}`)"),
        ] {
            let old = format!("BP/{folder}/demo");
            let new = format!("BP/{folder}/herd");
            assert_eq!(
                rename(source, &format!("{old}/cow.{extension}"), &format!("{new}/cow.{extension}"), vec![(old, new)]),
                source.replace("demo", "herd")
            );
        }
    }

    #[test]
    fn computed_rename_does_not_infer_commands_from_overridden_text() {
        for expression in [
            "`execute as ${args.target} run function ${args.name}`",
            "'execute as ' + args.target + ' run function ' + args.name",
        ] {
            let source = format!("const args={{target:'@a run say', ...{{target:'@s run say'}}, name:'cow'}}; console.log(args.name); player.runCommand({expression})");
            let renamed = rename(
                &source,
                "BP/functions/cow.mcfunction",
                "BP/functions/calf.mcfunction",
                vec![],
            );
            assert_eq!(renamed, source);
        }
    }

    #[test]
    fn computed_rename_does_not_replace_a_lookup_after_a_getter() {
        let source = "const loot={suffix:'',...{suffix:'.json'},cow:'cow',get refresh(){this.cow='pig'}}; tables.getLootTable(loot.cow+loot.suffix); void loot.refresh; tables.getLootTable(loot.cow)";
        let renamed = rename(
            source,
            "BP/loot_tables/cow.json",
            "BP/loot_tables/calf.json",
            vec![],
        );
        assert_eq!(renamed, source);
    }

    #[test]
    fn computed_rename_preserves_known_folders_before_unknown_members() {
        for (folder, extension, expression) in [
            (
                "loot_tables",
                "json",
                "tables.getLootTable(`demo/${loot.kind}`)",
            ),
            (
                "functions",
                "mcfunction",
                "player.runCommand(`function demo/${loot.kind}`)",
            ),
        ] {
            let source = format!("const loot={{kind:'cow',...{{kind:'pig'}}}}; {expression}");
            let old = format!("BP/{folder}/demo");
            let new = format!("BP/{folder}/herd");
            let renamed = rename(
                &source,
                &format!("{old}/cow.{extension}"),
                &format!("{new}/cow.{extension}"),
                vec![(old, new)],
            );
            assert_eq!(renamed, source.replace("demo/", "herd/"));
        }
    }

    #[test]
    fn computed_rename_requires_a_plain_unmodified_object() {
        for (properties, action) in [
            (
                "cow:'cow', get refresh(){this.cow='pig'}",
                "void loot.refresh",
            ),
            (
                "cow:'cow', set refresh(value){this.cow=value}",
                "loot.refresh='pig'",
            ),
            ("cow:'cow', change(){this.cow='pig'}", "loot.change()"),
            ("cow:'cow', ...other", ""),
            ("...other, cow:'cow'", ""),
            ("cow:'cow', cow:choose()", ""),
            ("cow:'cow', ['label' as const]:'other'", ""),
            ("cow:'cow', [-1]:'other'", ""),
            ("cow:'cow', [-1n]:'other'", ""),
            ("cow:'cow', __proto__:null", ""),
            ("cow:'cow', label:1, label:2", ""),
            ("cow:'cow'", "loot.label=1"),
            ("cow:'cow'", "const alias=loot"),
            ("cow:'cow'", "use(loot)"),
        ] {
            let source = format!("const loot={{{properties}}}; {action}; console.log(loot.cow); tables.getLootTable(loot.cow)");
            let renamed = rename(
                &source,
                "BP/loot_tables/cow.json",
                "BP/loot_tables/calf.json",
                vec![],
            );
            assert_eq!(renamed, source);
        }
    }

    #[test]
    fn computed_rename_leaves_an_overridden_object_member_intact() {
        let renamed = |source| {
            rename(
                source,
                "BP/loot_tables/cow.json",
                "BP/loot_tables/calf.json",
                vec![],
            )
        };
        let source = "const loot={cow:'cow',...{cow:'pig'}}; console.log(loot.cow); tables.getLootTable(loot.cow)";
        assert_eq!(renamed(source), source);
        assert_eq!(
            renamed("const loot={cow:'cow'}; tables.getLootTable(loot.cow)"),
            "const loot={cow:'calf'}; tables.getLootTable(loot.cow)"
        );
    }

    #[test]
    fn computed_function_renames_quote_the_whole_dynamic_argument() {
        let renamed = |source| {
            rename(
                source,
                "BP/functions/demo/go.mcfunction",
                "BP/functions/big demo/go.mcfunction",
                vec![("BP/functions/demo".into(), "BP/functions/big demo".into())],
            )
        };
        assert_eq!(
            renamed(r#"player.runCommand(`function demo/${kind}`)"#),
            r#"player.runCommand(`function "big demo/${kind}"`)"#
        );
        assert_eq!(
            renamed(r#"player.runCommand(`function "demo/${kind}"`)"#),
            r#"player.runCommand(`function "big demo/${kind}"`)"#
        );
        assert_eq!(
            renamed(
                r#"const NS = 'demo'; log(NS); player.runCommand(`function ${NS}/${kind}/go`)"#
            ),
            r#"const NS = 'demo'; log(NS); player.runCommand(`function "big ${NS}/${kind}/go"`)"#
        );
        let no_literal_end = r#"player.runCommand('function demo/' + kind)"#;
        assert_eq!(renamed(no_literal_end), no_literal_end);
    }

    #[test]
    fn computed_function_renames_handle_javascript_hex_escapes() {
        let renamed = |source| {
            rename(
                source,
                "BP/functions/demo/go.mcfunction",
                "BP/functions/demo/stop.mcfunction",
                vec![],
            )
        };
        assert_eq!(
            renamed(r#"const GO = 'demo/\x67o'; player.runCommand('function ' + GO)"#),
            r#"const GO = 'demo/stop'; player.runCommand('function ' + GO)"#
        );
        assert_eq!(
            renamed(r#"player.runCommand(`function demo/\x67o`)"#),
            r#"player.runCommand(`function demo/stop`)"#
        );
    }
}
