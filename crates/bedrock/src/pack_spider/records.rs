use super::*;

/// One rule's view of a reference: which shared kinds it searches, the
/// cache key holding the record keys there, the referencing cache key, and
/// the next lookup into the records it finds.
struct RecordRule<'a> {
    find: &'a [String],
    where_key: &'a str,
    matches: &'a str,
    value_is_property: bool,
    /// Texture resolution matches short keys in every namespace. Matched
    /// catalog lookups only expand the default namespace, direct links neither.
    texture: bool,
    /// `includeMatched`: the cache key whose values inside a matched
    /// record feed `then`.
    include_key: Option<&'a str>,
    then: Option<&'a MatchedFileLookup>,
}

impl<'a> RecordRule<'a> {
    fn short_reference<'v>(&self, value: &'v str) -> Option<&'v str> {
        if self.texture {
            value.rsplit_once(':').map(|(_, short)| short)
        } else {
            self.include_key?;
            default_alias(value)
        }
    }

    fn lookup(lookup: &'a MatchedFileLookup, matches: &'a str) -> Self {
        Self {
            find: lookup.find.as_slice(),
            where_key: &lookup.where_key,
            matches,
            value_is_property: lookup.match_value_is_property,
            texture: false,
            include_key: Some(&lookup.include_key),
            then: lookup.then_lookup.as_deref(),
        }
    }
}

/// Fill `records` on shared members and `references` on the members that
/// name them, from the same packSpider rules and lightning provenance that
/// built the group. Nothing here knows a file type: every rule targeting a
/// shared file type contributes.
pub(super) fn annotate_shared_records<S: GroupSource + ?Sized>(
    store: &S,
    members: &mut [FeatureGroupMember],
) {
    let Some(catalog) = bundled_catalog() else {
        return;
    };
    let shared: Vec<usize> = (0..members.len())
        .filter(|&index| catalog.is_shared_file_type(&members[index].kind))
        .collect();
    if shared.is_empty() {
        return;
    }
    let mut records = vec![BTreeSet::new(); members.len()];
    let mut references = vec![BTreeSet::new(); members.len()];
    // Ordinary members reference shared records with all their values. A
    // shared file is a source only inside the records this feature uses, so
    // those passes repeat while new records appear.
    let ordinary: Vec<usize> = (0..members.len())
        .filter(|index| !shared.contains(index))
        .collect();
    let mut sources = ordinary.as_slice();
    let mut seen = 0;
    loop {
        for &source in sources {
            collect_source_records(
                store,
                members,
                &shared,
                source,
                &mut records,
                &mut references,
            );
        }
        let total: usize = records.iter().map(BTreeSet::len).sum();
        if total == seen {
            break;
        }
        seen = total;
        sources = &shared;
    }
    for index in shared {
        members[index].records = Some(std::mem::take(&mut records[index]).into_iter().collect());
    }
    for (member, found) in members.iter_mut().zip(references) {
        if !found.is_empty() {
            member.references = Some(found.into_iter().collect());
        }
    }
}

/// Match one member's referencing values against the shared members' records.
/// A shared source only contributes values inside its own known records.
fn collect_source_records<S: GroupSource + ?Sized>(
    store: &S,
    members: &[FeatureGroupMember],
    shared: &[usize],
    source: usize,
    records: &mut [BTreeSet<FeatureGroupRecord>],
    references: &mut [BTreeSet<FeatureGroupReference>],
) {
    let Some(entry) = store.entry(&members[source].path) else {
        return;
    };
    let Some(instructions) = instruction_for_file_type(&entry.file_type) else {
        return;
    };
    let shared_source = shared.contains(&source);
    let rules = instructions
        .connect
        .iter()
        .map(|rule| RecordRule {
            find: rule.find.as_slice(),
            where_key: &rule.where_key,
            matches: &rule.matches,
            value_is_property: false,
            texture: false,
            include_key: None,
            then: None,
        })
        .chain(
            instructions
                .include_resolved_files
                .iter()
                .map(|rule| RecordRule {
                    find: rule.find.as_slice(),
                    where_key: &rule.where_key,
                    matches: &rule.matches,
                    value_is_property: false,
                    texture: true,
                    include_key: None,
                    then: None,
                }),
        )
        .chain(
            instructions
                .include_matched_files
                .iter()
                .map(|rule| RecordRule::lookup(&rule.lookup, &rule.matches)),
        );
    for rule in rules {
        let values: Vec<_> = entry
            .rows_for_key(rule.matches)
            .filter(|row| {
                !shared_source
                    || records[source]
                        .iter()
                        .any(|record| in_record(row.path, &record.pointer))
            })
            .map(|row| (row.path, row.value))
            .collect();
        match_records(
            store, members, shared, source, &values, &rule, records, references,
        );
    }
}

/// Match `values` (pointer, value) of member `source` against the records of
/// every shared member the rule searches, then follow its `then` lookup with
/// the values inside each matched record.
#[allow(clippy::too_many_arguments)]
fn match_records<S: GroupSource + ?Sized>(
    store: &S,
    members: &[FeatureGroupMember],
    shared: &[usize],
    source: usize,
    values: &[(&str, &str)],
    rule: &RecordRule<'_>,
    records: &mut [BTreeSet<FeatureGroupRecord>],
    references: &mut [BTreeSet<FeatureGroupReference>],
) {
    if values.is_empty() {
        return;
    }
    for &target in shared {
        if target == source || !rule.find.contains(&members[target].kind) {
            continue;
        }
        let Some(entry) = store.entry(&members[target].path) else {
            continue;
        };
        // The rows naming a value, by its full name or, for a symbolic key,
        // its short name: lookups, not a scan of the catalog.
        let mut named_rows: Vec<u32> = values
            .iter()
            .flat_map(|(_, value)| {
                let short = rule.short_reference(value);
                std::iter::once(*value)
                    .chain(short)
                    .flat_map(|name| entry.rows_with_value(rule.where_key, name))
                    .copied()
            })
            .collect();
        named_rows.sort_unstable();
        named_rows.dedup();
        let overridden = if store.fallback(&members[target].path) {
            store.overridden_records(&entry.file_type, rule.where_key)
        } else {
            None
        };
        for row in named_rows
            .into_iter()
            .filter_map(|row| entry.row(row as usize))
        {
            if overridden
                .as_ref()
                .is_some_and(|keys| keys.contains(row.value))
            {
                continue;
            }
            let named = values.iter().filter(|(_, value)| {
                *value == row.value || rule.short_reference(value) == Some(row.value)
            });
            let mut matched = false;
            for (pointer, value) in named {
                matched = true;
                references[source].insert(FeatureGroupReference {
                    pointer: (*pointer).to_owned(),
                    value: (*value).to_owned(),
                    target: members[target].path.clone(),
                });
            }
            if !matched {
                continue;
            }
            let own_key = !rule.value_is_property
                && pointer_last_segment(row.path).as_deref() == Some(row.value)
                && bundled_catalog()
                    .and_then(|catalog| {
                        crate::file_facts::compiled_lightning(catalog, &entry.file_type)
                    })
                    .is_some_and(|rules| {
                        rules.reads_key_at(rule.where_key, pointer_parent(row.path))
                    });
            let scope = if own_key {
                row.path.to_owned()
            } else {
                pointer_parent(row.path).to_owned()
            };
            records[target].insert(FeatureGroupRecord {
                pointer: scope.clone(),
                key: row.value.to_owned(),
                key_pointer: (!own_key).then(|| row.path.to_owned()),
            });
            if let (Some(include_key), Some(then)) = (rule.include_key, rule.then) {
                let mut inside: Vec<u32> = entry
                    .rows_under(include_key, &scope)
                    .into_iter()
                    .flatten()
                    .copied()
                    .collect();
                inside.sort_unstable();
                let inner: Vec<_> = inside
                    .into_iter()
                    .filter_map(|inner| entry.row(inner as usize))
                    .map(|inner| (inner.path, inner.value))
                    .collect();
                match_records(
                    store,
                    members,
                    shared,
                    target,
                    &inner,
                    &RecordRule::lookup(then, include_key),
                    records,
                    references,
                );
            }
        }
    }
}
