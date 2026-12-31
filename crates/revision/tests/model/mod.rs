//! Applies edits, clones, drops and reads to revisions and, beside them, to
//! plain strings, and compares the two after each step. The input is a list of
//! bytes, so the random tests, Miri and the fuzz target share this file.

use salp_revision::{JsonSyntax, Revision};
use salp_syntax::{TextChange, TextChanges};

/// Revisions held at a time. A few make old readers and in-place edits meet.
const HELD: usize = 6;
/// The longest text, which keeps one input fast.
const LONGEST: usize = 1 << 18;

const INSERTS: [&str; 12] = [
    "", "a", "\"", "é", "雪", "🦀", "ab\r\n", "雪é", " ", "{}", "aaaa", "x",
];

struct Input<'a>(&'a [u8]);

impl Input<'_> {
    fn byte(&mut self) -> usize {
        match self.0 {
            [byte, rest @ ..] => {
                self.0 = rest;
                usize::from(*byte)
            }
            [] => 0,
        }
    }

    /// A character boundary: near either end, or anywhere.
    fn boundary(&mut self, text: &str) -> usize {
        let at = match self.byte() {
            near @ 0..64 => near,
            near @ 64..128 => text.len().saturating_sub(near - 64),
            high => (((high - 128) << 8) | self.byte()) * text.len() / (1 << 15),
        };
        text.floor_char_boundary(at)
    }

    fn range(&mut self, text: &str) -> std::ops::Range<usize> {
        let start = self.boundary(text);
        let length = match self.byte() {
            short @ 0..240 => short % 16,
            _ => self.byte() * text.len() / 256,
        };
        start..text.ceil_char_boundary(start + length)
    }
}

/// Stands for what a parse finds: a function of the text alone, so whatever a
/// revision remembers can be checked without knowing who recorded it.
fn is_clean(text: &str) -> bool {
    text.len().is_multiple_of(2)
}

/// A new text: flat, just above the size that is edited in pieces, or with
/// room for edits at both ends.
fn seed(input: &mut Input) -> (Revision, String) {
    let text = match input.byte() % 4 {
        0 => String::new(),
        1 => "aé雪🦀".repeat(8),
        2 => "雪{}\r\n".repeat(600),
        _ => {
            let text = "a雪\r\n😀".repeat(6000);
            return (Revision::editable(text.clone()), text);
        }
    };
    (Revision::from(text.as_str()), text)
}

fn assert_change(old: &(Revision, String), new: &(Revision, String)) {
    let expected = (!old.0.same(&new.0)).then(|| TextChange::between(&old.1, &new.1));
    assert_eq!(old.0.change_to(&new.0), expected.flatten());
}

/// Whatever is recorded, the changes are in order, apart from each other and
/// turn the old text into the new one.
fn assert_changes_apply(old: &(Revision, String), new: &(Revision, String)) {
    let apply = |changes: &[TextChange]| {
        let (mut text, mut end) = (old.1.clone(), 0);
        for change in changes {
            assert!(change.start >= end && change.start < change.old_end.max(change.new_end));
            end = change.new_end;
            let typed = &new.1[change.start as usize..change.new_end as usize];
            text.replace_range(change.start as usize..change.old_end as usize, typed);
        }
        assert_eq!(text, new.1);
    };
    apply(old.0.changes_to(&new.0).as_deref().unwrap_or(&[]));
    apply(old.0.change_to(&new.0).as_slice());
}

/// A message with up to three edits, recorded as the editor's changes.
fn record_edits(before: &(Revision, String), input: &mut Input) -> (Revision, String) {
    let (mut revision, mut text) = before.clone();
    let mut changes = TextChanges::default();
    for _ in 0..=input.byte() % 3 {
        let range = input.range(&text);
        // Sometimes the same text again, which is an edit that changes nothing.
        let insert = match input.byte() {
            0..32 => text[range.clone()].to_owned(),
            other => INSERTS[other % INSERTS.len()].to_owned(),
        };
        revision = revision.replace(range.clone(), &insert).unwrap();
        text.replace_range(range.clone(), &insert);
        changes.push(TextChange {
            start: range.start as u32,
            old_end: range.end as u32,
            new_end: (range.start + insert.len()) as u32,
        });
    }
    revision.set_edit(&before.0, changes);
    (revision, text)
}

/// Reads that leave a revision in pieces, and ones that join it.
fn read(revision: &Revision, text: &str, input: &mut Input) {
    match input.byte() % 11 {
        0 => assert_eq!(revision.as_ref(), text),
        1 => {
            let range = input.range(text);
            assert_eq!(revision.slice(range.clone()), &text[range]);
        }
        2 => {
            let range = input.range(text);
            let read = revision.read(range.clone(), |part| part == &text[range]);
            assert_eq!(read, Some(true));
        }
        3 => {
            let mut rest = text;
            revision.for_each_chunk(|chunk| rest = rest.strip_prefix(chunk).unwrap());
            assert_eq!(rest, "");
        }
        4 => {
            let range = input.range(text);
            assert!(revision.matches_at(range.start, &text[range]));
        }
        5 => {
            let range = input.range(text);
            let end = text.floor_char_boundary(range.end.min(range.start + 64));
            let marker = &text[range.start..end];
            assert!(revision.contains_str(marker));
        }
        6 => {
            let start = input.boundary(text);
            let read = revision.read_from(start, |part, end| {
                assert!(text[start..].starts_with(part));
                end.then_some(part.len())
            });
            assert_eq!(read, Some(text.len() - start));
        }
        7 => assert_eq!(&*revision.to_arc(), text),
        8 => assert!(revision.contiguous().is_none_or(|flat| flat == text)),
        9 => {
            let clean = is_clean(text);
            revision.set_json_syntax(clean);
            assert_ne!(revision.json_syntax(), JsonSyntax::Unknown);
        }
        _ => assert!(revision.equals(text)),
    }
}

fn check(revision: &Revision, text: &str) {
    assert_eq!(revision.len(), text.len());
    match revision.json_syntax() {
        JsonSyntax::Unknown => {}
        found => assert_eq!(found == JsonSyntax::Clean, is_clean(text)),
    }
}

pub fn run(data: &[u8]) {
    let mut input = Input(data);
    let mut held = vec![seed(&mut input)];
    while !input.0.is_empty() {
        let step = input.byte();
        let at = input.byte() % held.len();
        match step % 16 {
            // An edit in place of the old revision, as typing does it.
            0..=5 => {
                let range = input.range(&held[at].1);
                let insert = match input.byte() {
                    long @ 250.. => "é".repeat(long * 20),
                    short => INSERTS[short % INSERTS.len()].to_owned(),
                };
                let (revision, text) = &mut held[at];
                if text.len() + insert.len() > LONGEST {
                    continue;
                }
                *revision = revision.replace(range.clone(), &insert).unwrap();
                text.replace_range(range, &insert);
                check(revision, text);
            }
            // An edit beside the old revision, and the change between them.
            6 | 7 => {
                let (revision, text) = &held[at];
                let range = input.range(text);
                let insert = INSERTS[input.byte() % INSERTS.len()];
                // A slice of the old text stays valid whatever comes next.
                let kept = input.range(text);
                let slice = (step & 16 != 0).then(|| revision.slice(kept.clone()));
                let mut next = text.clone();
                next.replace_range(range.clone(), insert);
                let edited = (revision.replace(range, insert).unwrap(), next);
                check(&edited.0, &edited.1);
                assert_change(&held[at], &edited);
                assert_change(&edited, &held[at]);
                read(&edited.0, &edited.1, &mut input);
                if let Some(slice) = slice {
                    assert_eq!(slice, &text[kept]);
                }
                if held.len() < HELD {
                    held.push(edited);
                } else {
                    held[(at + 1) % HELD] = edited;
                }
            }
            8 if held.len() < HELD => held.push(held[at].clone()),
            9 if held.len() < HELD => held.push(seed(&mut input)),
            8..=10 if held.len() > 1 => drop(held.swap_remove(at)),
            11 => {
                let other = input.byte() % held.len();
                let (left, right) = (&held[at], &held[other]);
                assert_eq!(left.0 == right.0, left.1 == right.1);
                if held.len() == 2 {
                    assert_changes_apply(left, right);
                }
            }
            // A range that ends inside a character is refused.
            12 => {
                let (revision, text) = &held[at];
                let end = input.byte() * text.len() / 128;
                let valid = text.is_char_boundary(end);
                assert_eq!(revision.replace(end..end, "x").is_some(), valid);
            }
            // What an editor sends, in place of the old revision.
            13 if held[at].1.len() < LONGEST => {
                let edited = record_edits(&held[at], &mut input);
                check(&edited.0, &edited.1);
                assert_changes_apply(&held[at], &edited);
                assert_changes_apply(&edited, &held[at]);
                held[at] = edited;
            }
            _ => {
                let (revision, text) = &held[at];
                read(revision, text, &mut input);
            }
        }
    }
    for (revision, text) in &held {
        check(revision, text);
        assert_eq!(revision.as_ref(), text);
    }
}
