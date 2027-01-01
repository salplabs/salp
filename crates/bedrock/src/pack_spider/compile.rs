use super::*;

/// Every file type's relationships, compiled once from its file
/// definition's `feature` kinds and what its cache keys name.
///
/// - `parts`: a key naming a file of a listed kind connects it. A shared
///   catalog joins too, and its matched record's own parts are followed in
///   place (texture catalogs resolve their texture paths).
/// - `partOf` / `sameAs`: the named file's feature connects back to this file;
///   `sameAs` is one file per feature. A shared file's record is matched in place.
/// - Path-valued keys add the paths whose kind is among `parts`.
#[inline]
pub(crate) fn compile_instructions(
    catalog: &BedrockCatalog,
) -> Result<
    (
        BTreeMap<String, PackSpiderInstruction>,
        symbols::GroupTables,
    ),
    String,
> {
    let links = all_key_links(catalog)?;
    let mut instructions: BTreeMap<String, PackSpiderInstruction> = links
        .keys()
        .map(|file_type| (file_type.clone(), PackSpiderInstruction::default()))
        .collect();
    for (file_type, type_links) in &links {
        let feature = catalog
            .feature_membership(file_type)
            .cloned()
            .unwrap_or_default();
        let shared = catalog.is_shared_file_type(file_type);
        for (key, link) in type_links {
            let KeyLink::Names {
                kind,
                key: target_key,
            } = link
            else {
                // Shared files are leaves; their parts are matched in place.
                if *link == KeyLink::Path && !shared && !feature.parts.is_empty() {
                    let instruction = instructions.get_mut(file_type).unwrap();
                    if !instruction.include_files.contains(key) {
                        instruction.include_files.push(key.clone());
                    }
                    instruction.include_kinds = feature.parts.clone();
                }
                continue;
            };
            if feature.parts.contains(kind) {
                let instruction = instructions.get_mut(file_type).unwrap();
                if catalog.is_shared_file_type(kind) {
                    part_in_shared_file(
                        instruction,
                        catalog,
                        &links,
                        type_links,
                        shared,
                        key,
                        kind,
                        target_key,
                    );
                } else if !shared {
                    instruction.connect.push(PackSpiderConnect {
                        find: PackSpiderFind::One(kind.clone()),
                        where_key: target_key.clone(),
                        matches: key.clone(),
                        should_find_multiple: None,
                    });
                }
            }
            let same = feature.same_as.contains(kind);
            if !same && !feature.part_of.contains(kind) {
                continue;
            }
            let Some(owner) = instructions.get_mut(kind) else {
                continue;
            };
            // A shared file joins through the record naming the owner; the
            // same-as connect only marks ownership.
            if shared {
                for lookup in matched_lookups(catalog, &links, file_type, key, 0) {
                    owner.include_matched_files.push(IncludeMatchedFile {
                        matches: target_key.clone(),
                        lookup,
                    });
                }
            }
            if !shared || same {
                owner.connect.push(PackSpiderConnect {
                    find: PackSpiderFind::One(file_type.clone()),
                    where_key: key.clone(),
                    matches: target_key.clone(),
                    should_find_multiple: same.then_some(false),
                });
            }
        }
    }
    let mut ownership = Vec::new();
    for (kind, rules) in &instructions {
        for rule in rules.connect.iter().filter(|rule| rule.same_as()) {
            for target in rule.find.as_slice() {
                ownership.push((
                    (kind.clone(), rule.matches.clone()),
                    (target.clone(), rule.where_key.clone()),
                ));
            }
        }
    }
    let groups = symbols::compile_group_tables(catalog.symbol_reference_edges(), ownership);
    Ok((instructions, groups))
}

/// `key` of a file names a record of the shared `shared_kind` by its
/// `where_key`. The catalog joins the feature, and the record's parts are
/// followed in place; a texture catalog's record resolves to its texture paths.
#[allow(clippy::too_many_arguments)]
#[inline]
fn part_in_shared_file(
    instruction: &mut PackSpiderInstruction,
    catalog: &BedrockCatalog,
    links: &BTreeMap<String, Vec<(String, KeyLink)>>,
    source_links: &[(String, KeyLink)],
    source_shared: bool,
    key: &str,
    shared_kind: &str,
    where_key: &str,
) {
    let texture_paths = catalog
        .feature_membership(shared_kind)
        .is_some_and(|feature| feature.parts.iter().any(|part| part == "texture"))
        .then(|| {
            links
                .get(shared_kind)
                .into_iter()
                .flatten()
                .find(|(_, link)| *link == KeyLink::Path)
                .map(|(path_key, _)| path_key.clone())
        })
        .flatten();
    if let Some(include_key) = texture_paths {
        // One rule per source key and include, searching each catalog in turn.
        let existing = instruction.include_resolved_files.iter_mut().find(|rule| {
            rule.matches == key && rule.where_key == where_key && rule.include_key == include_key
        });
        match existing {
            Some(rule) => {
                if let PackSpiderFind::Many(kinds) = &mut rule.find {
                    kinds.push(shared_kind.to_owned());
                }
            }
            None => instruction
                .include_resolved_files
                .push(IncludeResolvedFile {
                    find: PackSpiderFind::Many(vec![shared_kind.to_owned()]),
                    where_key: where_key.to_owned(),
                    matches: key.to_owned(),
                    include_key,
                    resolve_direct_resource_pack: true,
                    include_in_feature_group: !source_shared,
                    element_key: source_links.iter().find_map(|(index_key, link)| {
                        matches!(link, KeyLink::Index { of } if of == key)
                            .then(|| index_key.clone())
                    }),
                }),
        }
    } else if !source_shared {
        for lookup in matched_lookups(catalog, links, shared_kind, where_key, 0) {
            instruction.include_matched_files.push(IncludeMatchedFile {
                matches: key.to_owned(),
                lookup,
            });
        }
    }
    if !source_shared {
        instruction.connect.push(PackSpiderConnect {
            find: PackSpiderFind::One(shared_kind.to_owned()),
            where_key: where_key.to_owned(),
            matches: key.to_owned(),
            should_find_multiple: None,
        });
    }
}

/// Lookups from a record of the shared `kind` matched by `where_key` to the
/// paths its parts end in, one per chain through further shared records.
#[inline]
fn matched_lookups(
    catalog: &BedrockCatalog,
    links: &BTreeMap<String, Vec<(String, KeyLink)>>,
    kind: &str,
    where_key: &str,
    depth: usize,
) -> Vec<MatchedFileLookup> {
    let Some(feature) = catalog.feature_membership(kind) else {
        return Vec::new();
    };
    let lookup = |include_key: &str, then_lookup| MatchedFileLookup {
        find: PackSpiderFind::One(kind.to_owned()),
        where_key: where_key.to_owned(),
        include_key: include_key.to_owned(),
        match_value_is_property: false,
        then_lookup,
    };
    let mut lookups = Vec::new();
    for (key, link) in links.get(kind).into_iter().flatten() {
        match link {
            // Texture paths resolve through `include_resolved_files`, which
            // keeps a shared catalog's textures out of the group; the matched
            // texture catalog itself still joins.
            KeyLink::Path if feature.parts.iter().any(|part| part == "texture") => {
                lookups.push(lookup("", None));
            }
            KeyLink::Path if !feature.parts.is_empty() => lookups.push(lookup(key, None)),
            KeyLink::Names {
                kind: next,
                key: next_key,
            } if depth < 4 && feature.parts.contains(next) && catalog.is_shared_file_type(next) => {
                for then in matched_lookups(catalog, links, next, next_key, depth + 1) {
                    lookups.push(lookup(key, Some(Box::new(then))));
                }
            }
            // A record naming a file of its own (a fog) brings that file.
            KeyLink::Names {
                kind: next,
                key: next_key,
            } if feature.parts.contains(next) => {
                let file = MatchedFileLookup {
                    find: PackSpiderFind::One(next.clone()),
                    where_key: next_key.clone(),
                    include_key: String::new(),
                    match_value_is_property: false,
                    then_lookup: None,
                };
                lookups.push(lookup(key, Some(Box::new(file))));
            }
            _ => {}
        }
    }
    lookups
}

/// Every file type's key links, from its validated lightning-cache
/// instructions. A file definition naming a missing or invalid cache file
/// fails compilation.
#[inline]
pub(super) fn all_key_links(
    catalog: &BedrockCatalog,
) -> Result<BTreeMap<String, Vec<(String, KeyLink)>>, String> {
    let mut links = BTreeMap::new();
    for (file_type, name) in catalog.lightning_cache_files() {
        // The bundle compiler validates every source before this pass.
        let instructions = crate::lightning_cache::load_lightning_instructions(name)
            .ok_or_else(|| format!("{file_type} names missing lightningCache/{name}"))?;
        links.insert(
            file_type.to_owned(),
            key_links(catalog, file_type, &instructions),
        );
    }
    Ok(links)
}

/// What the values of one lightning-cache key name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum KeyLink {
    /// Files of `kind` whose `key` holds the value, from the schema
    /// reference where the value is cached.
    Names { kind: String, key: String },
    /// Project-relative paths, from the key's path-resolving transform.
    Path,
    /// Element indexes into the array record the key `of` names.
    Index { of: String },
}

/// Each cache key's links for one file type, in declaration order.
#[inline]
fn key_links(
    catalog: &BedrockCatalog,
    file_type: &str,
    entries: &[crate::lightning_cache::LightningInstruction],
) -> Vec<(String, KeyLink)> {
    use crate::lightning_cache::{LightningSource, Transform};
    let mut links: Vec<(String, KeyLink)> = Vec::new();
    let mut add = |key: &str, link: KeyLink| {
        if !links
            .iter()
            .any(|(known, known_link)| known == key && *known_link == link)
        {
            links.push((key.to_owned(), link));
        }
    };
    let expanded: Vec<Vec<String>> = entries
        .iter()
        .map(|entry| entry.path.expanded().unwrap_or_default())
        .collect();
    let names_path = |entry: &crate::lightning_cache::LightningInstruction| {
        entry.transform.iter().any(|transform| {
            matches!(
                transform,
                Transform::ResolvePackPath { .. }
                    | Transform::ResolveScriptImport
                    | Transform::ResolveRelativeToFile { .. }
            )
        })
    };
    // Commands and scripts are not JSON values; their schema location is a
    // command string, not a reference. NBT values are described by the file
    // type's schema like JSON ones.
    let reads_values =
        |source: LightningSource| matches!(source, LightningSource::Json | LightningSource::Nbt);
    let mut walked: Vec<&str> = entries
        .iter()
        .zip(&expanded)
        .filter(|(entry, _)| {
            !names_path(entry) && entry.index_of.is_none() && reads_values(entry.source)
        })
        .flat_map(|(_, paths)| paths.iter().map(String::as_str))
        .collect();
    walked.sort_unstable();
    walked.dedup();
    // Only kinds the file type relates to can become a relationship.
    let kinds: Vec<&str> = catalog
        .feature_membership(file_type)
        .into_iter()
        .flat_map(|feature| [&feature.parts, &feature.part_of, &feature.same_as])
        .flatten()
        .map(String::as_str)
        .collect();
    let references = catalog.named_kinds_at_lightning_paths(file_type, &walked, &kinds);
    for (entry, paths) in entries.iter().zip(&expanded) {
        if let Some(of) = &entry.index_of {
            add(&entry.cache_key, KeyLink::Index { of: of.clone() });
            continue;
        }
        if names_path(entry) {
            add(&entry.cache_key, KeyLink::Path);
            continue;
        }
        if !reads_values(entry.source) {
            continue;
        }
        for path in paths {
            let Ok(index) = walked.binary_search(&path.as_str()) else {
                continue;
            };
            for (kind, key) in &references[index] {
                // Keys cached from the same location (`identifier` and
                // `prefixedIdentifier`) share its references; one named like
                // the referenced key takes them.
                let named_like_target =
                    entries.iter().zip(&expanded).any(|(other, other_paths)| {
                        &other.cache_key == key
                            && reads_values(other.source)
                            && other_paths.contains(path)
                    });
                let takes_reference = if !named_like_target {
                    true
                } else if kind == file_type {
                    // `name:parent`: the parent refers, the name doesn't.
                    &entry.cache_key != key
                } else {
                    &entry.cache_key == key
                };
                if takes_reference {
                    add(
                        &entry.cache_key,
                        KeyLink::Names {
                            kind: kind.clone(),
                            key: key.clone(),
                        },
                    );
                }
            }
        }
    }
    links
}
