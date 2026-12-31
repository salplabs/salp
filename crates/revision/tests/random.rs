//! `Revision` against plain strings, and shared between threads. Miri runs
//! these tests too: see "Unsafe code" in `CONTRIBUTING.md`.

mod model;

use salp_revision::Revision;

/// Numbers that look random and are the same in every run.
struct Random(u64);

impl Random {
    fn next(&mut self) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 16) as usize
    }
}

#[test]
fn random_edits_match_a_string() {
    // Miri takes a second for each; other seeds come from the fuzz target.
    let (inputs, steps) = if cfg!(miri) { (12, 160) } else { (2000, 1200) };
    for seed in 1..=inputs {
        let mut random = Random(0x9e37_79b9_7f4a_7c15_u64.wrapping_mul(seed));
        let data: Vec<u8> = (0..steps).map(|_| random.next() as u8).collect();
        model::run(&data);
    }
}

/// Texts of each kind of storage: joined, in two and in three pieces, and with
/// room at both ends.
fn revisions() -> [(Revision, String); 4] {
    let small = "雪é\r\n".repeat(700);
    let large = "雪a\r\n😀".repeat(6000);
    let flat = Revision::from(small.as_str());
    let edit = |revision: Revision, text: &str, at: usize| {
        let mut text = text.to_owned();
        text.insert(at, '🦀');
        (revision.replace(at..at, "🦀").unwrap(), text)
    };
    [
        edit(Revision::from(small.as_str()), &small, small.len()),
        edit(Revision::from(small.as_str()), &small, 3),
        edit(Revision::editable(large.clone()), &large, 4),
        (flat, small),
    ]
}

/// The first reader of the whole text may move bytes inside the allocation it
/// shares with nobody. The others must then see the result and never the move.
#[test]
fn threads_that_share_a_revision_read_the_same_text() {
    for (revision, text) in revisions() {
        std::thread::scope(|scope| {
            scope.spawn(|| assert_eq!(revision.as_ref(), text));
            scope.spawn(|| assert_eq!(revision.slice(0..3), &text[0..3]));
            scope.spawn(|| {
                let mut length = 0;
                revision.for_each_chunk(|chunk| length += chunk.len());
                assert_eq!(length, text.len());
            });
        });
        assert_eq!(revision.as_ref(), text);
    }
}

/// An old reader that lets go in another thread decides whether the bytes move
/// or are copied. Either way both texts are right.
#[test]
fn an_edit_races_with_the_end_of_an_old_reader() {
    for (before, old) in revisions() {
        // Join, so that the edit starts from one allocation.
        assert_eq!(before.as_ref(), old);
        let after = before.replace(3..3, "雪").unwrap();
        let new = format!("{}雪{}", &old[..3], &old[3..]);
        std::thread::scope(|scope| {
            scope.spawn(move || {
                assert!(before.ends_with(&old[old.len() - 4..]));
                drop(before);
            });
            assert_eq!(after.as_ref(), new);
        });
        assert_eq!(after.as_ref(), new);
    }
}

/// What one thread finds out about a text reaches the others or not, but is
/// never wrong.
#[test]
fn threads_share_what_is_known_about_a_text() {
    use salp_revision::JsonSyntax::{Clean, Unknown};
    let (revision, _) = &revisions()[0];
    std::thread::scope(|scope| {
        scope.spawn(|| revision.set_json_syntax(true));
        assert!(matches!(revision.json_syntax(), Clean | Unknown));
    });
    assert_eq!(revision.json_syntax(), Clean);
}
