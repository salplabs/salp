//! `cargo seed`: start this worktree's `target` from another worktree's
//! compiled third-party crates.
//!
//! Cargo identifies a registry or Git crate by version, features, profile and
//! compiler, never by worktree path, so its artifacts are valid in any
//! checkout. Workspace crates are not copied: they embed
//! `env!("CARGO_MANIFEST_DIR")`, and a copy would read the other worktree's
//! files. Copy-on-write filesystems (APFS, Btrfs, XFS, ReFS) share the blocks,
//! so a seeded target takes almost no extra space.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Instant, SystemTime};
use std::{env, fs, io, thread};

/// Every workspace package starts with this; no third-party crate does.
const WORKSPACE_PREFIX: &str = "salp";

/// Copies are collected here, below `target`, until they are complete.
const STAGING: &str = ".seed";

/// One Cargo unit, named `<package>-<hash>` below `.fingerprint`.
struct Unit {
    name: String,
    /// Files in `deps/` that carry the unit's hash.
    artifacts: Vec<String>,
    /// Registry package such as `serde-1.0.230`, where the unit records it.
    package: Option<String>,
}

/// A profile directory of another worktree (`debug`, `fast-release`, ...).
struct Donor {
    /// Relative to `target`, e.g. `debug` or `wasm32-unknown-unknown/release`.
    profile: PathBuf,
    directory: PathBuf,
    units: Vec<Unit>,
}

fn main() -> ExitCode {
    let root = env::var_os("CARGO_MANIFEST_DIR")
        .map(|manifest| PathBuf::from(manifest).join("../.."))
        .and_then(|root| root.canonicalize().ok());
    let Some(root) = root else {
        eprintln!("Run this as `cargo seed` from a Salp worktree.");
        return ExitCode::FAILURE;
    };
    match seed(&root) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("cargo seed: {error}. Cargo will compile what is missing.");
            ExitCode::FAILURE
        }
    }
}

fn seed(root: &Path) -> io::Result<()> {
    let start = Instant::now();
    let groups = pick_donors(root, &worktrees(root)?);
    if groups.is_empty() {
        println!("No other worktree has compiled crates to reuse.");
    }
    let target = target_directory(root)?;
    for (profile, donors) in groups {
        let Some(_locks) = lock_profiles(&target, &profile, &donors)? else {
            println!("{profile}: skipped, another Cargo process is building it");
            continue;
        };
        if has_third_party_units(&target, &profile) {
            println!("{profile}: skipped, it already has compiled crates");
            continue;
        }
        copy_group(&profile, &donors, &target)?;
        for donor in donors {
            println!(
                "{}: reused {} third-party units from {}",
                donor.profile.display(),
                donor.units.len(),
                donor.directory.display()
            );
        }
    }
    println!("Finished in {:.1} s", start.elapsed().as_secs_f32());
    Ok(())
}

/// Where Cargo builds this worktree, from its environment and configuration.
fn target_directory(root: &Path) -> io::Result<PathBuf> {
    let output = Command::new(env::var_os("CARGO").unwrap_or_else(|| "cargo".into()))
        .args([
            "metadata",
            "--no-deps",
            "--offline",
            "--format-version",
            "1",
        ])
        .arg("--manifest-path")
        .arg(root.join("Cargo.toml"))
        .output()?;
    parse_target_directory(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| {
        io::Error::other(format!(
            "`cargo metadata` names no target directory. {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    })
}

/// Reads one string from the JSON, which spares this tool a dependency to
/// compile before it can seed any. Paths need no escapes but `\\` and `\"`.
fn parse_target_directory(metadata: &str) -> Option<PathBuf> {
    let (_, value) = metadata.rsplit_once(r#""target_directory":""#)?;
    let mut path = String::new();
    let mut characters = value.chars();
    loop {
        match characters.next()? {
            '"' => return Some(path.into()),
            '\\' => path.push(characters.next()?),
            character => path.push(character),
        }
    }
}

/// The other checkouts of this repository.
fn worktrees(root: &Path) -> io::Result<Vec<PathBuf>> {
    let output = Command::new("git")
        .args(["worktree", "list", "--porcelain", "-z"])
        .current_dir(root)
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other(
            String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter_map(|line| line.strip_prefix("worktree "))
        .filter_map(|path| Path::new(path).canonicalize().ok())
        .filter(|path| path != root)
        .collect())
}

/// Locked packages covered, identical `Cargo.lock`, number of host and
/// `--target` builds.
type Rank = (usize, bool, usize);

/// The best donor for each profile name: the worktree that covers most of this
/// `Cargo.lock`, then an identical lockfile, then more `--target` builds. A `--target` build uses
/// macros from the host build of the same profile, so both come from one
/// worktree. A different toolchain shares nothing.
fn pick_donors(root: &Path, worktrees: &[PathBuf]) -> BTreeMap<String, Vec<Donor>> {
    let read = |root: &Path, file: &str| fs::read_to_string(root.join(file)).ok();
    let toolchain = read(root, "rust-toolchain.toml");
    let lock = read(root, "Cargo.lock").unwrap_or_default();
    let locked = locked_packages(&lock);
    let mut best: BTreeMap<String, (Rank, Vec<Donor>)> = BTreeMap::new();
    for worktree in worktrees {
        if read(worktree, "rust-toolchain.toml") != toolchain {
            continue;
        }
        let same_lock = read(worktree, "Cargo.lock").is_some_and(|other| other == lock);
        let mut groups: BTreeMap<String, Vec<Donor>> = BTreeMap::new();
        for profile in profiles(&worktree.join("target")) {
            let directory = worktree.join("target").join(&profile);
            let mut units = units(&directory);
            units.retain(|unit| {
                unit.package
                    .as_ref()
                    .is_none_or(|name| locked.contains(name))
            });
            if !units.is_empty() {
                groups
                    .entry(profile_name(&profile))
                    .or_default()
                    .push(Donor {
                        profile,
                        directory,
                        units,
                    });
            }
        }
        for (name, donors) in groups {
            // A package built for the host and for WASM covers the lockfile once.
            let units = donors.iter().flat_map(|donor| &donor.units);
            let packages: HashSet<_> = units.filter_map(|unit| unit.package.as_ref()).collect();
            let rank = (packages.len(), same_lock, donors.len());
            if best.get(&name).is_none_or(|(other, _)| rank > *other) {
                best.insert(name, (rank, donors));
            }
        }
    }
    best.into_iter()
        .map(|(name, (_, donors))| (name, donors))
        .collect()
}

/// `<name>-<version>` of every package in a `Cargo.lock`.
fn locked_packages(lock: &str) -> HashSet<String> {
    let value = |line: &str, key: &str| {
        let value = line.strip_prefix(key)?.strip_prefix(" = \"")?;
        value.strip_suffix('"').map(str::to_owned)
    };
    let mut name = String::new();
    let mut packages = HashSet::new();
    for line in lock.lines() {
        if let Some(found) = value(line, "name") {
            name = found;
        } else if let Some(version) = value(line, "version") {
            packages.insert(format!("{name}-{version}"));
        }
    }
    packages
}

/// `debug` for both `debug` and `wasm32-unknown-unknown/debug`.
fn profile_name(profile: &Path) -> String {
    let name = profile.file_name().unwrap_or_default();
    name.to_string_lossy().into_owned()
}

/// Profiles sit in `target/` or, for `--target` builds, one level below.
/// A nested directory with its own `.rustc_info.json` is a separate target
/// directory, such as `CARGO_TARGET_DIR=target/search-next`.
fn profiles(target: &Path) -> Vec<PathBuf> {
    let mut profiles = Vec::new();
    for outer in names(target).into_iter().filter(|name| name != STAGING) {
        let directory = target.join(&outer);
        if directory.join(".rustc_info.json").exists() {
            continue;
        }
        let nested = names(&directory)
            .into_iter()
            .map(|inner| Path::new(&outer).join(inner));
        for profile in std::iter::once(PathBuf::from(&outer)).chain(nested) {
            if target.join(&profile).join(".fingerprint").is_dir() {
                profiles.push(profile);
            }
        }
    }
    profiles
}

/// Finished third-party units. Fingerprints are listed before artifacts:
/// Cargo writes a unit's fingerprint last, so a build running in the donor
/// can only add units this misses, never expose a partial one.
fn units(profile: &Path) -> Vec<Unit> {
    let finished: Vec<String> = names(&profile.join(".fingerprint"))
        .into_iter()
        .filter(|name| {
            !name.starts_with(WORKSPACE_PREFIX)
                && is_finished(&profile.join(".fingerprint").join(name))
        })
        .collect();
    let mut artifacts: HashMap<String, Vec<String>> = HashMap::new();
    for file in names(&profile.join("deps")) {
        if let Some(hash) = unit_hash(file.split('.').next().unwrap_or_default()) {
            artifacts.entry(hash.to_owned()).or_default().push(file);
        }
    }
    finished
        .into_iter()
        .map(|name| {
            let artifacts = unit_hash(&name)
                .and_then(|hash| artifacts.remove(hash))
                .unwrap_or_default();
            Unit {
                package: unit_package(profile, &name, &artifacts),
                artifacts,
                name,
            }
        })
        .collect()
}

/// Cargo empties the hash file while it rebuilds a unit.
fn is_finished(fingerprint: &Path) -> bool {
    let files = names(fingerprint);
    let mut hashes = files
        .iter()
        .filter_map(|file| file.strip_suffix(".json"))
        .peekable();
    hashes.peek().is_some()
        && hashes.all(|hash| {
            fs::metadata(fingerprint.join(hash)).is_ok_and(|metadata| metadata.len() > 0)
        })
}

/// The registry package a unit was compiled from, read from its list of source
/// files. Git crates and build script runs do not record one.
fn unit_package(profile: &Path, name: &str, artifacts: &[String]) -> Option<String> {
    let build = profile.join("build").join(name);
    let sources = artifacts
        .iter()
        .map(|file| profile.join("deps").join(file))
        .chain(names(&build).into_iter().map(|file| build.join(file)))
        .find(|file| file.extension().is_some_and(|extension| extension == "d"))?;
    let sources = fs::read_to_string(sources).ok()?;
    let mut parts = sources.split(['/', '\\']);
    while let Some(part) = parts.next() {
        if part == "registry" && parts.next() == Some("src") {
            return parts.nth(1).map(str::to_owned);
        }
    }
    None
}

fn unit_hash(name: &str) -> Option<&str> {
    name.rsplit_once('-').map(|(_, hash)| hash)
}

/// Two builds of one crate can differ even with the same name and hash, and a
/// crate only links with the exact dependency it was compiled against. So all
/// profiles of one name take their third-party units from one donor or none.
fn has_third_party_units(target: &Path, name: &str) -> bool {
    profiles(target)
        .into_iter()
        .filter(|profile| profile_name(profile) == name)
        .flat_map(|profile| names(&target.join(profile).join(".fingerprint")))
        .any(|unit| !unit.starts_with(WORKSPACE_PREFIX))
}

/// Takes the lock every Cargo build holds on its profile directory, for the
/// host and each donated `--target` build. `None` if a build is running.
fn lock_profiles(target: &Path, name: &str, donors: &[Donor]) -> io::Result<Option<Vec<fs::File>>> {
    let donated = donors.iter().map(|donor| donor.profile.clone());
    let directories: BTreeSet<PathBuf> = donated.chain([PathBuf::from(name)]).collect();
    let mut locks = Vec::new();
    for directory in directories {
        let directory = target.join(directory);
        fs::create_dir_all(&directory)?;
        let lock = fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join(".cargo-lock"))?;
        // Like Cargo, go on without a lock where the filesystem has none.
        if matches!(lock.try_lock(), Err(fs::TryLockError::WouldBlock)) {
            return Ok(None);
        }
        locks.push(lock);
    }
    Ok(Some(locks))
}

/// Copies every donor before it installs any, so an interrupted copy leaves no
/// units behind and the next `cargo seed` starts over. Only an interruption
/// during the final renames leaves some: Cargo then compiles the rest.
fn copy_group(profile: &str, donors: &[Donor], target: &Path) -> io::Result<()> {
    // The host profile lock covers the whole group, including cross builds.
    // Other profiles may be staging at the same time.
    let root = target.join(STAGING);
    fs::create_dir_all(&root)?;
    if !root.symlink_metadata()?.is_dir() {
        return Err(io::Error::other("expected a directory for seed staging"));
    }
    let staging = root.join(profile);
    if staging.exists() {
        fs::remove_dir_all(&staging)?;
    }
    let copied = donors
        .iter()
        .try_for_each(|donor| copy_units(donor, &staging.join(&donor.profile)))
        .and_then(|()| {
            // Fingerprints go last: Cargo rebuilds a unit without one.
            ["deps", "build", ".fingerprint"]
                .iter()
                .try_for_each(|folder| {
                    donors.iter().try_for_each(|donor| {
                        let folder = donor.profile.join(folder);
                        install(&staging.join(&folder), &target.join(&folder))
                    })
                })
        });
    let removed = fs::remove_dir_all(&staging);
    copied.and(removed)
}

/// Moves the entries of `from` into `to`.
fn install(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let destination = to.join(entry.file_name());
        if destination.is_dir() {
            fs::remove_dir_all(&destination)?;
        }
        fs::rename(entry.path(), destination)?;
    }
    Ok(())
}

fn copy_units(donor: &Donor, target: &Path) -> io::Result<()> {
    for folder in ["deps", "build", ".fingerprint"] {
        fs::create_dir_all(target.join(folder))?;
    }
    let next = AtomicUsize::new(0);
    let workers = thread::available_parallelism().map_or(4, usize::from);
    thread::scope(|scope| {
        let workers: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| -> io::Result<()> {
                    while let Some(unit) = donor.units.get(next.fetch_add(1, Ordering::Relaxed)) {
                        copy_unit(unit, &donor.directory, target)?;
                    }
                    Ok(())
                })
            })
            .collect();
        workers
            .into_iter()
            .try_for_each(|worker| worker.join().expect("copy worker does not panic"))
    })
}

fn copy_unit(unit: &Unit, from: &Path, to: &Path) -> io::Result<()> {
    for file in &unit.artifacts {
        copy_file(&from.join("deps").join(file), &to.join("deps").join(file))?;
    }
    for folder in ["build", ".fingerprint"] {
        let source = from.join(folder).join(&unit.name);
        if source.is_dir() {
            copy_directory(&source, &to.join(folder).join(&unit.name))?;
        }
    }
    Ok(())
}

fn copy_directory(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    // Unlike `names`, fail on an unreadable entry: Cargo does not check that a
    // build script's output is complete.
    for entry in fs::read_dir(from)? {
        let name = entry?.file_name();
        let (source, destination) = (from.join(&name), to.join(&name));
        if source.is_dir() {
            copy_directory(&source, &destination)?;
        } else {
            copy_file(&source, &destination)?;
        }
    }
    Ok(())
}

/// Copies one file, sharing its blocks where the filesystem can. Cargo
/// compares modified times between units, so they must survive the copy.
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    fs::copy(from, to)?;
    let modified = fs::metadata(from)?.modified()?;
    if fs::metadata(to)?.modified()? != modified {
        set_modified(to, modified)?;
    }
    Ok(())
}

/// Unix sets times through a read-only handle, which also works for files that
/// a build script left read-only.
fn set_modified(file: &Path, modified: SystemTime) -> io::Result<()> {
    fs::File::options()
        .read(true)
        .write(cfg!(windows))
        .open(file)?
        .set_modified(modified)
}

/// File names in `directory`; empty when it cannot be read.
fn names(directory: &Path) -> Vec<String> {
    fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn write(path: PathBuf, contents: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn worktree(name: &str) -> PathBuf {
        let root = env::temp_dir().join(format!("salp-seed-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        root
    }

    fn lock(packages: &[&str]) -> String {
        let package = |name| format!("[[package]]\nname = \"{name}\"\nversion = \"1.0.0\"\n");
        packages.iter().map(package).collect()
    }

    /// A unit of version 1.0.0 unless `package` carries another one.
    fn unit(profile: &Path, package: &str, hash: &str) {
        let (name, version) = package.split_once('@').unwrap_or((package, "1.0.0"));
        let fingerprint = profile.join(format!(".fingerprint/{name}-{hash}"));
        write(fingerprint.join("lib-unit"), "f00d");
        write(fingerprint.join("lib-unit.json"), "{}");
        let deps = profile.join("deps");
        write(deps.join(format!("lib{name}-{hash}.rlib")), "artifact");
        let source =
            format!("x.d: /home/a/.cargo/registry/src/index-1/{name}-{version}/src/lib.rs");
        write(deps.join(format!("{name}-{hash}.d")), &source);
    }

    fn sorted_names(directory: &Path) -> Vec<String> {
        let mut names = names(directory);
        names.sort();
        names
    }

    #[test]
    fn copies_finished_third_party_units_with_their_modified_times() {
        let root = worktree("copy");
        let (here, other) = (root.join("here"), root.join("other"));
        write(here.join("Cargo.lock"), &lock(&["serde", "syn"]));
        let debug = other.join("target/debug");
        unit(&debug, "serde", "0a");
        unit(&debug, "serde@0.9.0", "0d");
        unit(&debug, "salp_json", "0b");
        unit(&debug, "syn", "0c");
        write(debug.join(".fingerprint/syn-0c/lib-unit"), "");
        write(debug.join("build/serde-0a/out/generated.rs"), "generated");
        let modified = SystemTime::now() - Duration::from_secs(3600);
        set_modified(&debug.join("deps/libserde-0a.rlib"), modified).unwrap();
        // `cargo seed` itself is compiled here first.
        let target = here.join("target");
        unit(&target.join("debug"), "salp_worktree", "0e");
        // Left by an interrupted run.
        unit(&target.join(STAGING).join("debug"), "syn", "0f");

        let groups = pick_donors(&here, &[other]);
        assert!(!has_third_party_units(&target, "debug"));
        copy_group("debug", &groups["debug"], &target).unwrap();
        assert!(has_third_party_units(&target, "debug"));

        let debug = target.join("debug");
        assert_eq!(
            sorted_names(&debug.join(".fingerprint")),
            ["salp_worktree-0e", "serde-0a"]
        );
        assert!(debug.join("build/serde-0a/out/generated.rs").is_file());
        let copied = fs::metadata(debug.join("deps/libserde-0a.rlib")).unwrap();
        assert_eq!(copied.modified().unwrap(), modified);
        assert!(!target.join(STAGING).join("debug").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn seeding_release_preserves_a_debug_copy_in_progress() {
        let root = worktree("overlap");
        let (here, other) = (root.join("here"), root.join("other"));
        write(here.join("Cargo.lock"), &lock(&["serde"]));
        unit(&other.join("target/release"), "serde", "0a");
        let groups = pick_donors(&here, &[other]);
        let target = here.join("target");
        let debug = lock_profiles(&target, "debug", &[]).unwrap().unwrap();
        let staged = target
            .join(STAGING)
            .join("debug/debug/deps/libserde-0b.rlib");
        write(staged.clone(), "copy in progress");
        let release = lock_profiles(&target, "release", &groups["release"])
            .unwrap()
            .unwrap();
        copy_group("release", &groups["release"], &target).unwrap();
        let kept = fs::read_to_string(staged);
        assert!(target.join("release/deps/libserde-0a.rlib").is_file());
        drop((debug, release));
        fs::remove_dir_all(root).unwrap();
        assert_eq!(kept.unwrap(), "copy in progress");
    }

    #[cfg(unix)]
    #[test]
    fn seeding_does_not_clean_through_a_staging_symlink() {
        let root = worktree("link");
        let target = root.join("target");
        let unrelated = root.join("unrelated");
        let file = unrelated.join("debug/notes");
        write(file.clone(), "keep");
        fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&unrelated, target.join(STAGING)).unwrap();
        let result = copy_group("debug", &[], &target);
        let kept = fs::read_to_string(file);
        fs::remove_dir_all(root).unwrap();
        assert_eq!(kept.unwrap(), "keep");
        assert!(result.is_err());
    }

    #[test]
    fn a_failed_copy_installs_nothing() {
        let root = worktree("fail");
        let (here, other) = (root.join("here"), root.join("other"));
        write(here.join("Cargo.lock"), &lock(&["serde", "syn"]));
        let debug = other.join("target/debug");
        unit(&debug, "serde", "0a");
        unit(&debug, "syn", "0b");
        let groups = pick_donors(&here, &[other]);
        fs::remove_file(debug.join("deps/libsyn-0b.rlib")).unwrap();

        let target = here.join("target");
        copy_group("debug", &groups["debug"], &target).unwrap_err();
        assert!(!has_third_party_units(&target, "debug"));
        assert!(!target.join(STAGING).join("debug").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_donor_that_covers_most_of_the_lockfile_wins() {
        let root = worktree("rank");
        let [here, small, full, cluttered] =
            ["here", "small", "full", "cluttered"].map(|name| root.join(name));
        let current = lock(&["serde", "syn", "quote"]);
        write(here.join("Cargo.lock"), &current);
        write(small.join("Cargo.lock"), &current);
        unit(&small.join("target/debug"), "serde", "0a");
        for (index, package) in ["serde", "syn", "quote"].iter().enumerate() {
            unit(&full.join("target/debug"), package, &format!("0{index}"));
        }
        // Many builds, but only one package that is still in the lockfile.
        for index in 0..9 {
            unit(
                &cluttered.join("target/debug"),
                "serde",
                &format!("1{index}"),
            );
            unit(
                &cluttered.join("target/debug"),
                "syn@0.9.0",
                &format!("2{index}"),
            );
        }

        let groups = pick_donors(&here, &[small, cluttered, full.clone()]);
        assert_eq!(groups["debug"][0].directory, full.join("target/debug"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn host_and_cross_builds_of_a_profile_stay_together() {
        let root = worktree("group");
        let [here, host, cross] = ["here", "host", "cross"].map(|name| root.join(name));
        write(here.join("Cargo.lock"), &lock(&["serde", "syn", "quote"]));
        unit(&host.join("target/release"), "serde", "0a");
        unit(&host.join("target/release"), "syn", "0b");
        unit(&cross.join("target/release"), "serde", "0a");
        unit(&cross.join("target/wasm32/release"), "syn", "0c");
        unit(&cross.join("target/wasm32/release"), "quote", "0d");

        let groups = pick_donors(&here, &[host, cross.clone()]);
        assert_eq!(groups["release"].len(), 2);
        for donor in &groups["release"] {
            assert!(donor.directory.starts_with(&cross));
        }
        // A host build here also keeps the cross build from being seeded.
        let target = here.join("target");
        unit(&target.join("release"), "serde", "0a");
        assert!(has_third_party_units(&target, "release"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_package_built_for_two_targets_counts_once() {
        let root = worktree("union");
        let [here, twice, more] = ["here", "twice", "more"].map(|name| root.join(name));
        write(here.join("Cargo.lock"), &lock(&["serde", "syn", "quote"]));
        for (index, package) in ["serde", "syn"].iter().enumerate() {
            let hash = format!("0{index}");
            unit(&twice.join("target/release"), package, &hash);
            unit(&twice.join("target/wasm32/release"), package, &hash);
        }
        for (index, package) in ["serde", "syn", "quote"].iter().enumerate() {
            unit(&more.join("target/release"), package, &format!("0{index}"));
        }

        let groups = pick_donors(&here, &[twice, more.clone()]);
        assert_eq!(groups["release"][0].directory, more.join("target/release"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_nested_target_directory_is_not_a_cross_build() {
        let root = worktree("nested");
        let target = root.join("target");
        unit(&target.join("search-next/release"), "serde", "0a");
        write(target.join("search-next/.rustc_info.json"), "{}");
        assert!(!has_third_party_units(&target, "release"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_running_build_blocks_seeding() {
        let root = worktree("lock");
        let held = lock_profiles(&root, "debug", &[]).unwrap();
        assert!(held.is_some());
        assert!(lock_profiles(&root, "debug", &[]).unwrap().is_none());
        assert!(lock_profiles(&root, "release", &[]).unwrap().is_some());
        drop(held);
        assert!(lock_profiles(&root, "debug", &[]).unwrap().is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_the_target_directory_from_cargo_metadata() {
        let parse = |json| parse_target_directory(json).unwrap();
        assert_eq!(
            parse(r#"{"packages":[],"target_directory":"/a b/target","version":1}"#),
            Path::new("/a b/target")
        );
        assert_eq!(
            parse(r#"{"target_directory":"C:\\salp\\target"}"#),
            Path::new(r"C:\salp\target")
        );
    }

    #[cfg(unix)]
    #[test]
    fn copies_read_only_files_with_their_modified_time() {
        use std::os::unix::fs::PermissionsExt;
        let root = worktree("mode");
        let (from, to) = (root.join("from"), root.join("to"));
        write(from.clone(), "generated");
        let modified = SystemTime::now() - Duration::from_secs(3600);
        let file = fs::File::options().write(true).open(&from).unwrap();
        file.set_modified(modified).unwrap();
        fs::set_permissions(&from, fs::Permissions::from_mode(0o444)).unwrap();

        copy_file(&from, &to).unwrap();
        assert_eq!(fs::metadata(&to).unwrap().modified().unwrap(), modified);
        fs::remove_dir_all(root).unwrap();
    }
}
