//! What pack discovery misses: folders listed by script globs, `tsconfig.json`, installed
//! packages, shared sources, and the places where one of them would be used if
//! it existed. Discovery lists none of these, so a stamped build records them
//! beside its sources (see [`super::stamp`]).

use std::collections::{BTreeMap, BTreeSet};

use camino::{Utf8Path, Utf8PathBuf};
use salp_bundler::{Found, FoundKind};
use salp_fs::{FileVersion, ProjectFs};
use serde::{Deserialize, Serialize};

use super::session::BuildHost;
use super::stamp::{proven, trusted_version, Renewed, RACY_MARGIN_NS, UNVERIFIED};

const MISSING: Found<'static> = Found {
    kind: FoundKind::Missing,
    link: None,
    read: None,
};

/// A path with what a bundle found there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutsideInput {
    path: String,
    /// Where the path leads when it is or lies behind a link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link: Option<String>,
    state: State,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
enum State {
    Missing,
    Dir,
    /// Modification time of a folder listed by a glob or dynamic import.
    Listed(String),
    /// A file whose contents the bundle doesn't depend on.
    File,
    /// `version` is only a shortcut for comparing the contents.
    Read {
        version: FileVersion,
        length: u64,
        fingerprint: String,
    },
}

/// What a build's outputs depend on in `inputs`, for its key.
pub(crate) fn identities(inputs: &[OutsideInput]) -> impl Iterator<Item = &[u8]> {
    inputs.iter().flat_map(OutsideInput::identity)
}

impl OutsideInput {
    fn identity(&self) -> [&[u8]; 4] {
        let (kind, contents) = match &self.state {
            State::Missing => ("missing", ""),
            State::Dir => ("dir", ""),
            State::Listed(time) => ("listed", time.as_str()),
            State::File => ("file", ""),
            State::Read { fingerprint, .. } => ("read", fingerprint.as_str()),
        };
        let link = self.link.as_deref().unwrap_or_default();
        [&self.path, link, kind, contents].map(str::as_bytes)
    }
}

/// Whether discovery lists `path` if it is a file. The inventory also holds
/// bundled files from elsewhere.
pub(crate) fn in_packs(host: &BuildHost, path: &Utf8Path) -> bool {
    host.exclusions.ignore().is_pack_source_path(path)
}

/// What the script bundles of `host` found beyond the project's files that are
/// `discovered`, or `None` when it can't be checked again later.
pub(crate) async fn observed(
    host: &BuildHost,
    discovered: &(dyn Fn(&Utf8Path) -> bool + Sync),
) -> Option<Vec<OutsideInput>> {
    let read_started_ns = host.record.inputs().read_started_ns?;
    let fs = host.source_fs.as_ref();
    let mut found = BTreeMap::<&Utf8Path, Found<'_>>::new();
    let mut listed = BTreeSet::<&Utf8Path>::new();
    let mut folders = BTreeSet::new();
    for (_, reads) in host.record.inputs().script_reads() {
        let graph = reads.graph.as_deref();
        if let Some(graph) = graph {
            for subfolders in graph.listed_subfolders() {
                listed.extend(subfolders?.iter().map(|path| path.as_path()));
            }
        }
        for (path, subtree) in reads.probes.iter() {
            if *subtree {
                listed.insert(path.as_path());
                continue;
            }
            let mut here = graph.and_then(|graph| graph.found(path));
            if in_packs(host, path) {
                here = match here {
                    // Loaders look for a manifest and its entries on their own.
                    None if !discovered(path) => {
                        if fs.metadata(path).await.is_ok_and(|found| found.is_dir) {
                            folders.insert(path.as_path());
                            continue;
                        }
                        Some(MISSING)
                    }
                    // A file that appears in a pack is discovered, except when it is a
                    // link to an ignored one. So look here as well where none was.
                    Some(here) if here.kind != FoundKind::File => Some(here),
                    _ => continue,
                };
            }
            let here = here?;
            let known = found.entry(path).or_insert(here);
            // One bundle may read what another only looks for. Any other
            // difference means it changed between the two.
            let same = (known.kind, known.link) == (here.kind, here.link)
                && (known.read == here.read || known.read.is_none() || here.read.is_none());
            if !same {
                return None;
            }
            known.read = known.read.or(here.read);
        }
    }
    // What a folder lists says more than that it is one.
    found.retain(|path, here| here.kind != FoundKind::Dir || !listed.contains(path));
    folders.retain(|path| !listed.contains(path) && !found.contains_key(path));
    let mut inputs = Vec::with_capacity(found.len() + listed.len() + folders.len());
    for path in listed {
        // A bundle sees ignored files even inside a pack.
        if !in_packs(host, path) {
            return None;
        }
        let metadata = fs.metadata(path).await.ok()?;
        let modified = metadata.modified_ns?;
        if !metadata.is_dir
            || modified.saturating_add(RACY_MARGIN_NS) >= read_started_ns
            || fs.canonicalize(path).await.ok()? != *path
        {
            return None;
        }
        inputs.push(OutsideInput {
            path: path.to_string(),
            link: None,
            state: State::Listed(modified.to_string()),
        });
    }
    if !inputs.is_empty() && !salp_workspace::folder_times_follow_entries(fs).await {
        return None;
    }
    for path in folders {
        let leads_to = fs.canonicalize(path).await.ok()?;
        inputs.push(OutsideInput {
            path: path.to_string(),
            link: (leads_to != *path).then(|| leads_to.into_string()),
            state: State::Dir,
        });
    }
    for (path, found) in found {
        inputs.push(record(fs, path, found, read_started_ns).await?);
    }
    Some(inputs)
}

/// `recorded` with what a partial build found now, or `None` when the two
/// disagree. Paths a rebuilt bundle no longer looks at stay: at worst a change
/// there costs one full build.
pub(crate) fn merged(
    recorded: Vec<OutsideInput>,
    observed: Vec<OutsideInput>,
) -> Option<Vec<OutsideInput>> {
    let mut inputs = recorded
        .into_iter()
        .map(|input| (input.path.clone(), input))
        .collect::<BTreeMap<_, _>>();
    for input in observed {
        let Some(known) = inputs.get_mut(&input.path) else {
            inputs.insert(input.path.clone(), input);
            continue;
        };
        match (&known.state, &input.state) {
            _ if known.link != input.link => return None,
            (State::Read { .. }, State::File) | (State::Listed(_), State::Dir) => {}
            (State::File, State::Read { .. }) | (State::Dir, State::Listed(_)) => *known = input,
            _ if known.identity() == input.identity() => *known = input,
            _ => return None,
        }
    }
    Some(inputs.into_values().collect())
}

/// `found` as an input, unless something else is at `path` by now.
async fn record(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    found: Found<'_>,
    read_started_ns: u128,
) -> Option<OutsideInput> {
    let state = match (found.kind, found.read) {
        (FoundKind::File, Some(used)) => {
            let (bytes, metadata) = fs.read_with_metadata(path).await.ok()?;
            if bytes != used {
                return None;
            }
            State::Read {
                version: trusted_version(metadata.modified_ns, metadata.version(), read_started_ns)
                    .unwrap_or(UNVERIFIED),
                length: bytes.len() as u64,
                fingerprint: salp_cache::hash(&bytes),
            }
        }
        (FoundKind::File, None) => State::File,
        (FoundKind::Dir, _) => State::Dir,
        (FoundKind::Missing, _) => State::Missing,
    };
    let input = OutsideInput {
        path: path.to_string(),
        link: found.link.map(ToString::to_string),
        state,
    };
    same_place(fs, &input, fs.metadata(path).await.ok().as_ref())
        .await
        .then_some(input)
}

/// What had to be read of `inputs`, or `None` unless bundles would find the same
/// at every one of them.
pub(crate) async fn unchanged(
    fs: &dyn ProjectFs,
    inputs: &[OutsideInput],
    read_started_ns: u128,
) -> Option<Renewed> {
    let paths = inputs
        .iter()
        .map(|input| Utf8PathBuf::from(&input.path))
        .collect::<Vec<_>>();
    let metadata = fs.metadata_batch(&paths).await.ok()?;
    if metadata.len() != inputs.len() {
        return None;
    }
    let mut renewed = Vec::new();
    for (index, (path, metadata)) in paths.iter().zip(&metadata).enumerate() {
        let input = &inputs[index];
        if !same_place(fs, input, metadata.as_ref()).await {
            return None;
        }
        let State::Read {
            version,
            length,
            fingerprint,
        } = &input.state
        else {
            continue;
        };
        let proven = metadata
            .as_ref()
            .is_some_and(|found| proven(found, *length, *version));
        if proven {
            continue;
        }
        let (bytes, found) = fs.read_with_metadata(path).await.ok()?;
        if salp_cache::hash(&bytes) != *fingerprint {
            return None;
        }
        let version = trusted_version(found.modified_ns, found.version(), read_started_ns);
        renewed.extend(version.map(|version| (index, version)));
    }
    Some(renewed)
}

/// Take over the versions of inputs [`unchanged`] had to read.
pub(crate) fn renew(inputs: &mut [OutsideInput], renewed: &[(usize, FileVersion)]) {
    for (index, renewed) in renewed {
        if let State::Read { version, .. } = &mut inputs[*index].state {
            *version = *renewed;
        }
    }
}

/// Whether `input` is still the same kind of entry and leads to the same place.
async fn same_place(
    fs: &dyn ProjectFs,
    input: &OutsideInput,
    metadata: Option<&salp_fs::FsMetadata>,
) -> bool {
    let kind = match metadata {
        None => return input.state == State::Missing,
        Some(metadata) if metadata.is_dir => match &input.state {
            State::Listed(time) => metadata
                .modified_ns
                .is_some_and(|ns| time.parse() == Ok(ns)),
            state => *state == State::Dir,
        },
        Some(_) => matches!(input.state, State::File | State::Read { .. }),
    };
    if !kind {
        return false;
    }
    let path = Utf8Path::new(&input.path);
    let Ok(leads_to) = fs.canonicalize(path).await else {
        return false;
    };
    leads_to == input.link.as_deref().map_or(path, Utf8Path::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_folder_lists_outlives_that_it_is_one() {
        let input = |state| OutsideInput {
            path: "BP/scripts/features".into(),
            link: None,
            state,
        };
        let listed = input(State::Listed("1".into()));
        let folder = input(State::Dir);
        for (recorded, found) in [(&listed, &folder), (&folder, &listed)] {
            let inputs = merged(vec![recorded.clone()], vec![found.clone()]);
            assert_eq!(inputs.as_ref(), Some(&vec![listed.clone()]));
        }
    }
}
