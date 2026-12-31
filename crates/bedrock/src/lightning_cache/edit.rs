//! The rows of an edited file, from those it had before.
//!
//! An extraction reads the whole document. After an edit only the values that
//! changed themselves can give other rows, so [`Rules::change`] extracts those
//! in both versions and exchanges their rows. Where a rule looks further than
//! the value it stands at, it gives up and the caller extracts the file.

use super::*;
use salp_json::{ChangedValue, DocumentChange, JsonPathPart, Within};

/// What the rows of a file depend on.
pub(crate) struct Rules<'a> {
    pub instructions: &'a CompiledLightningInstructions,
    pub embedded: Option<&'a salp_bedrock_catalog::EmbeddedLanguages>,
    pub file_path: &'a str,
    pub commands: &'a dyn Fn(Option<NodeId>, &str) -> Arc<salp_language_analysis::CommandDocument>,
    pub roots: &'a PackRoots,
    pub known_files: &'a BTreeSet<String>,
}

impl Rules<'_> {
    /// The rows of a document after `change`; those before are `held`, and
    /// `values` hold the changes. `None` when they are the same. Only the
    /// values that changed themselves are read. `Err` when more has to be: a
    /// rule above reads into one, or its strings are read as another language.
    pub fn change(
        &self,
        held: &crate::LightningFileEntry,
        change: &DocumentChange<'_>,
        values: &[ChangedValue<'_>],
    ) -> Result<Option<crate::LightningFileEntry>, ()> {
        let mut edited = held.moved(change.changes()).ok_or(())?;
        let instructions = self.instructions;
        let paths = PointerAutomaton::new(&instructions.paths).map_err(drop)?;
        let languages = self
            .embedded
            .filter(|_| {
                let mut rules = instructions.rules.iter();
                rules.any(|rule| rule.host == LightningHost::Embedded)
            })
            .map(|embedded| embedded.automaton());
        let mut read = Vec::new();
        for (at, value) in values.iter().enumerate() {
            if value.within == Within::Values {
                continue;
            }
            let Some(found) = self.changed_place(&paths, languages.as_ref(), values, at)? else {
                continue;
            };
            // Several changes in one list have it read once.
            if read.contains(&found.place.node.id()) {
                continue;
            }
            read.push(found.place.node.id());
            let entry = edited.as_ref().unwrap_or(held);
            if let Some(next) = self.read_again(entry, held, found)? {
                edited = Some(next);
            }
        }
        Ok(edited)
    }

    /// What to read for the changed value `at`: itself, or the list around it
    /// whose items a rule emits. `None` when no rule reads there.
    fn changed_place<'d>(
        &self,
        paths: &PointerAutomaton<'_>,
        languages: Option<&PointerAutomaton<'_>>,
        values: &[ChangedValue<'d>],
        at: usize,
    ) -> Result<Option<ChangedPlace<'d>>, ()> {
        let instructions = self.instructions;
        let mut steps = Vec::new();
        let mut next = at;
        while let Some((parent, part)) = values[next].parent {
            steps.push((part, values[next].old, values[next].new));
            next = parent;
        }
        let mut language = languages.map_or(PointerState::DEAD, |languages| languages.root());
        let mut state = paths.root();
        let mut place = Place::root(values[next].new);
        let mut before = values[next].old;
        let whole = |state: PointerState| {
            let whole = |rule| {
                let rule = &instructions.rules[usize::from(rule)];
                rule.select == Field::Json || !rule.value_schema.is_empty()
            };
            state.is_hit() && paths.rules(state).any(whole)
        };
        // Whether a rule above emits this member's key, with its pointer.
        let mut named = false;
        // The array whose items a rule at it emits, which is then read whole.
        let mut listed = None;
        for (part, old, new) in steps.into_iter().rev() {
            let node = place.node;
            if whole(state) {
                return Err(());
            }
            if !node.is_array() {
                named = state.is_hit() || listed.is_some();
                listed = None;
            } else if state.is_hit() && listed.is_none() {
                listed = Some((place.segments.len(), before, node, state, language, named));
            }
            let segment = match part {
                JsonPathPart::Property(key) => {
                    language = languages.map_or(PointerState::DEAD, |l| l.key(language, key));
                    state = paths.key(state, key);
                    PointerSegment::Key(key)
                }
                JsonPathPart::ArrayIndex(index) => {
                    language = languages.map_or(PointerState::DEAD, |l| l.index(language, index));
                    state = paths.index(state, index);
                    PointerSegment::Index(index)
                }
            };
            place.segments.push((segment, 0));
            (before, place.node) = (old, new);
            if state.is_dead() && language.is_dead() && listed.is_none() {
                return Ok(None);
            }
        }
        if values[at].within == Within::Spaces {
            return if whole(state) { Err(()) } else { Ok(None) };
        }
        if let Some((depth, old, new, ..)) = listed {
            place.segments.truncate(depth);
            (before, place.node) = (old, new);
            (state, language, named) = listed.map(|at| (at.3, at.4, at.5)).unwrap();
        }
        if !language.is_dead() {
            return Err(());
        }
        place.state = Some(state);
        Ok(Some(ChangedPlace {
            place,
            before,
            named,
        }))
    }

    /// `entry` with the rows of a changed place read again. `held` are the
    /// rows before any of the changes.
    fn read_again(
        &self,
        entry: &crate::LightningFileEntry,
        held: &crate::LightningFileEntry,
        found: ChangedPlace<'_>,
    ) -> Result<Option<crate::LightningFileEntry>, ()> {
        let instructions = self.instructions;
        let ChangedPlace {
            place,
            before,
            named,
        } = found;
        let pointer = place.pointer();
        // A definition's schema is kept by its name, not by its place.
        let defines = |rule: &LightningRule| {
            let key = &instructions.keys[rule.key as usize];
            !rule.value_schema.is_empty()
                && held
                    .rows_under(key, &pointer)
                    .iter()
                    .any(|rows| !rows.is_empty())
        };
        if instructions.rules.iter().any(defines) {
            return Err(());
        }
        let extract = |place: Place<'_>, commands: &dyn Fn(Option<NodeId>, &str) -> _| {
            let mut entry = EntryBuilder::default();
            let schemas = extract_place(
                instructions,
                Some(place),
                None,
                None,
                self.file_path,
                "",
                commands,
                self.roots,
                self.known_files,
                &mut entry,
            );
            let rows = entry.finish(held.file_type.clone(), BTreeMap::new());
            schemas.is_empty().then_some(rows).ok_or(())
        };
        let old = Place {
            node: before,
            state: place.state,
            segments: place.copy_segments(),
        };
        // Shared commands are those of the new text.
        let old = extract(old, &|_, source| {
            let (command, ..) = salp_language_analysis::embedded_command_source(source);
            Arc::new(salp_language_analysis::CommandDocument::new(command))
        })?;
        let new = extract(place, self.commands)?;
        entry.with_rows(&pointer, named, &old, &new).ok_or(())
    }
}

/// A place whose rows an edit can change.
struct ChangedPlace<'doc> {
    place: Place<'doc>,
    /// Its value before the edit.
    before: JsonNode<'doc>,
    /// Whether a rule above emits its key.
    named: bool,
}
