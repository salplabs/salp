use super::*;

/// The allocation of a text nobody has edited.
fn allocation(revision: &Revision) -> std::sync::Weak<Text> {
    match &revision.0 {
        Storage::Flat(text) => Arc::downgrade(text),
        Storage::Split(_) => panic!("a new text is flat"),
    }
}

#[test]
fn a_text_and_its_syntax_share_one_allocation() {
    for text in ["", "x", "雪", &"{\"a\": 1}".repeat(2000)] {
        let revision = Revision::from(text);
        assert_eq!(&*revision, text);
        assert_eq!(revision.json_syntax(), JsonSyntax::Unknown);
        let shared = revision.clone();
        shared.set_json_syntax(true);
        assert_eq!(revision.json_syntax(), JsonSyntax::Clean);
        shared.set_json_syntax(false);
        assert_eq!(revision.json_syntax(), JsonSyntax::HasIssues);
        // Equal text elsewhere has its own byte.
        assert_eq!(Revision::from(text).json_syntax(), JsonSyntax::Unknown);
        assert_eq!(
            std::mem::size_of_val(&*allocation(&revision).upgrade().unwrap()),
            text.len() + 1
        );
    }
    assert_eq!(std::mem::size_of::<Revision>(), 16);
}

/// An edit is another text, also when it reuses the bytes of the old one.
#[test]
fn an_edit_forgets_what_was_known_about_the_old_text() {
    for (size, editable) in [(100, false), (9000, false), (90_000, true)] {
        let text = format!("[{}]", " ".repeat(size));
        let mut revision = if editable {
            Revision::editable(text)
        } else {
            Revision::from(text)
        };
        for _ in 0..4 {
            revision.set_json_syntax(true);
            let at = revision.len() - 1;
            revision = revision.replace(at..at, " ").unwrap();
            assert_eq!(revision.json_syntax(), JsonSyntax::Unknown);
            // Joins the pieces, in place where it can.
            assert!(revision.ends_with(" ]"));
            assert_eq!(revision.json_syntax(), JsonSyntax::Unknown);
        }
        // Deleting down to one piece must not find an old answer either.
        revision.set_json_syntax(true);
        let half = revision.len() / 2;
        let short = revision.replace(half..revision.len(), "").unwrap();
        assert_eq!(short.json_syntax(), JsonSyntax::Unknown);
    }
    // Undo that gives back the first text gives back what it knew.
    let first = Revision::from("[1]".repeat(4000));
    first.set_json_syntax(false);
    let undone = first.replace(1..1, "2").unwrap().replace(1..2, "").unwrap();
    assert!(undone.same(&first));
    assert_eq!(undone.json_syntax(), JsonSyntax::HasIssues);
}

#[test]
fn compare_across_pieces_without_materializing() {
    let r = Revision::from("a".repeat(8192))
        .replace(4000..4001, "é🌿")
        .unwrap();
    assert!(r.matches_at(3999, "aé🌿a"));
    assert!(!r.matches_at(3999, "aé🌿b"));
    assert!(!r.matches_at(4001, "é"));
    assert!(r.matches_at(r.len(), ""));
    assert!(!r.matches_at(r.len(), "a"));
    assert!(!r.matches_at(usize::MAX, ""));
    assert!(r.contiguous().is_none());
}

#[test]
fn borrowed_ranges_survive_a_concurrent_flat_read() {
    let original = Revision::editable("a雪\r\n😀".repeat(9000));
    let split = original.replace(4..4, "😀").unwrap();
    let borrowed = split.slice(1..4);
    assert_eq!(borrowed.as_ptr(), original[1..4].as_ptr());
    assert_eq!(split.slice(4..8), "😀");
    assert!(split.contiguous().is_none());
    let copy = split.clone();
    let reader = std::thread::spawn(move || {
        assert_eq!(copy.slice(1..10), "雪😀\r\n");
        assert_eq!(copy.to_arc().as_ref(), copy.as_ref());
        assert_eq!(copy.contiguous().unwrap().as_ptr(), copy.as_ptr());
    });
    reader.join().unwrap();
    assert_eq!(borrowed, "雪");
    assert_eq!(&original[..6], "a雪\r\n");
}

#[test]
fn a_range_can_be_read_from_either_end_without_joining() {
    let text = Revision::from("a雪".repeat(4096))
        .replace(4..4, "😀")
        .unwrap();
    let read = |range| text.with_chunks_in(range, |pieces| pieces.rev().collect::<String>());
    assert_eq!(read(1..9).as_deref(), Some("a😀雪"));
    assert_eq!(read(4..8).as_deref(), Some("😀"));
    assert_eq!(read(4..4).as_deref(), Some(""));
    assert_eq!(read(text.len()..text.len()).as_deref(), Some(""));
    assert_eq!(read(2..8), None);
    assert_eq!(read(1..6), None);
    assert_eq!(read(0..text.len() + 1), None);
    assert!(text.contains_str_in(1..9, "雪😀a"));
    assert!(!text.contains_str_in(1..8, "雪😀a"));
    assert!(!text.contains_str_in(4..9, "雪😀a"));
    assert!(text.contiguous().is_none());
}

#[test]
fn markers_and_prefixes_span_several_pieces() {
    let rev = Revision::from("a雪\r\n😀".repeat(9000))
        .replace(4..4, "use")
        .unwrap()
        .replace(4..4, "@")
        .unwrap();
    for marker in [
        "",
        "a雪@use",
        "雪@use\r\n😀",
        "😀a雪@",
        "😀a雪\r",
        "@uses",
        "a雪u",
        "a雪@us\n",
    ] {
        let expected = "a雪@use\r\n😀a雪\r\n😀".contains(marker);
        assert_eq!(rev.contains_str(marker), expected, "{marker}");
    }
    assert_eq!(rev.read_from(1, |s, _| s.find('😀')), Some(9));
    assert_eq!(rev.read_from(2, |_, _| Some(())), None);
    assert!(rev.contiguous().is_none());
}

#[test]
fn split_changes_match_flat_utf8_edits_in_both_directions() {
    let mut text = "aé雪🦀aaaaaaaa".repeat(640);
    let mut current = Revision::from(text.as_str());
    let mut state = 101u32;
    let mut random = || {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        state as usize
    };
    // Each round reads the whole text byte by byte, which takes Miri a second.
    let rounds = if cfg!(miri) { 24 } else { 512 };
    for i in 0..rounds {
        let mut start = match i % 8 {
            0 => 0,
            1 => text.len(),
            _ => random() % text.len(),
        };
        while !text.is_char_boundary(start) {
            start -= 1;
        }
        let mut end = (start + random() % 7).min(text.len());
        while !text.is_char_boundary(end) {
            end += 1;
        }
        let insert = ["", "aa", "ê", "雪", "🦁", "🦀a", "ab", "aaaa"][random() % 8];
        let next = current.replace(start..end, insert).unwrap();
        let mut expected = text.clone();
        expected.replace_range(start..end, insert);
        let split = next.contiguous().is_none();
        assert_eq!(
            current.change_to(&next),
            salp_syntax::TextChange::between(&text, &expected)
        );
        assert_eq!(
            next.change_to(&current),
            salp_syntax::TextChange::between(&expected, &text)
        );
        assert_eq!(next.change_to(&Revision::from(expected.as_str())), None);
        assert_eq!(next.contiguous().is_none(), split);
        current = next;
        text = expected;
    }
}

#[test]
fn undo_rejoins_the_original_and_large_deletes_release_it() {
    let source = Revision::from("abc".repeat(8192));
    let weak = allocation(&source);
    let undo = source
        .replace(1..1, "雪")
        .unwrap()
        .replace(1..4, "")
        .unwrap();
    assert!(source.same(&undo));
    let short = undo.replace(1..18001, "").unwrap();
    drop((source, undo));
    assert_eq!(short.len(), 6576);
    assert!(weak.upgrade().is_none());
}

#[test]
fn contiguous_reads_keep_the_long_side_in_place() {
    let mut expected = "😀a雪".repeat(12_000);
    let mut revision = Revision::editable(expected.clone());
    for i in 0..40 {
        let at = if i % 2 == 0 { 4 } else { expected.len() - 3 };
        let old = revision.as_ptr() as usize;
        let edit = if i % 4 < 2 { "é" } else { "" };
        let start = if i % 4 == 3 { at - 2 } else { at };
        let end = if i % 4 == 2 { start + 2 } else { at };
        revision = revision.replace(start..end, edit).unwrap();
        expected.replace_range(start..end, edit);
        assert_eq!(revision.as_ref(), expected);
        let delta = if i % 2 == 0 {
            end as isize - start as isize - edit.len() as isize
        } else {
            0
        };
        assert_eq!(revision.as_ptr() as usize, old.wrapping_add_signed(delta));
    }
    let previous = revision.clone();
    revision = revision.replace(4..5, "λ").unwrap();
    assert_eq!(previous.as_ref(), expected);
    expected.replace_range(4..5, "λ");
    assert_eq!(revision.as_ref(), expected);
    assert_eq!(previous.as_ref(), "😀a雪".repeat(12_000));
    assert_eq!(revision.to_arc().as_ref(), expected);
}

#[test]
fn consecutive_whole_reads_renew_space_after_exhaustion() {
    let mut expected = "雪".repeat(32_000);
    let mut rev = Revision::editable(expected.clone());
    let mut moves = 0;
    for _ in 0..150 {
        let old = rev.as_ptr();
        rev = rev.replace(3..3, "a").unwrap();
        expected.insert(3, 'a');
        rev.read(0..rev.len(), |text| {
            assert_eq!(text, expected);
            moves += usize::from(text.as_ptr().wrapping_add(1) != old);
        })
        .unwrap();
    }
    assert_eq!(moves, 2);
}

#[test]
fn insertions_at_both_ends_and_same_size_shared_reads_reuse_storage() {
    let input = "雪".repeat(32_000);
    let mut rev = Revision::editable(input.clone());
    let addr = rev.as_ptr();
    rev = rev.replace(0..0, "α").unwrap();
    assert_eq!(rev.as_ptr().wrapping_add(2), addr);
    rev = rev.replace(rev.len()..rev.len(), "β").unwrap();
    assert_eq!(rev.as_ptr().wrapping_add(2), addr);
    assert_eq!(rev.as_ref(), format!("α{input}β"));
    assert_eq!(rev.to_arc().as_ref(), rev.as_ref());
    let mut exact = Revision::from(input);
    let ptr = exact.as_ptr();
    exact = exact.replace(6..9, "abc").unwrap();
    assert_eq!(exact.as_ptr(), ptr);
    assert_eq!(&exact[6..9], "abc");
}

#[test]
fn full_scans_preserve_pieces_and_allow_reentrant_reads() {
    let input = Revision::from("😀\r\n".repeat(4096));
    let weak = allocation(&input);
    let rev = input.replace(4..6, "雪").unwrap();
    drop(input);
    let expected = "😀雪".to_owned() + &"😀\r\n".repeat(4095);
    let mut output = String::new();
    rev.for_each_chunk(|chunk| output.push_str(chunk));
    assert_eq!(output, expected);
    assert!(weak.upgrade().is_some(), "scan flattened the revision");
    output.clear();
    rev.for_each_chunk(|chunk| {
        assert_eq!(rev.as_ref(), expected);
        output.push_str(chunk);
    });
    assert_eq!(output, expected);
    assert!(weak.upgrade().is_none());
}

#[test]
fn edits_are_independent_and_conversion_releases_old_storage() {
    let mut rev = Revision::from("😀a\r\n".repeat(4096));
    let weak = allocation(&rev);
    let mut expected = rev.to_string();
    for i in 0..250 {
        let at = expected.floor_char_boundary((i * 401) % expected.len());
        let end = expected.ceil_char_boundary(at + i % 4);
        let inserted = ["x", "雪", "\r\n", ""][i % 4];
        let next = rev.replace(at..end, inserted).unwrap();
        assert!(rev.equals(&expected));
        expected.replace_range(at..end, inserted);
        assert!(next.equals(&expected));
        assert_eq!(
            next.read(at..at + inserted.len(), str::to_owned).as_deref(),
            Some(inserted)
        );
        rev = next;
    }
    assert!(weak.upgrade().is_some());
    assert_eq!(rev.as_ref(), expected);
    assert!(weak.upgrade().is_none());
}

/// Edits at several places, one after another, some at places that
/// earlier ones touched or that put back what was there.
#[test]
fn recorded_edits_are_the_changes_between_any_two_versions() {
    let mut seed = 7usize;
    let mut next = |bound: usize| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (seed >> 33) % bound
    };
    // Miri takes minutes for each round.
    let rounds = if cfg!(miri) { 1 } else { 60 };
    let mut apart = 0;
    for round in 0..rounds {
        let mut versions = vec![Revision::editable("ab雪 ".repeat(1500 + round * 400))];
        for _ in 0..40 {
            let before = versions.last().unwrap();
            let (mut text, mut changes) = (before.clone(), TextChanges::default());
            let mut known = text.to_string();
            for _ in 0..=next(4) {
                let mut start = next(known.len());
                let mut end = (start + [0, 0, 3, 40][next(4)]).min(known.len());
                while !known.is_char_boundary(start) {
                    start -= 1;
                }
                while !known.is_char_boundary(end) {
                    end += 1;
                }
                let same = known[start..end].to_owned();
                let new = ["x", "", "雪", "ab雪 ", &same][next(5)];
                text = text.replace(start..end, new).unwrap();
                known.replace_range(start..end, new);
                changes.push(TextChange {
                    start: start as u32,
                    old_end: end as u32,
                    new_end: (start + new.len()) as u32,
                });
            }
            assert_eq!(&*text, known);
            text.set_edit(before, changes);
            versions.push(text);
        }
        for _ in 0..40 {
            let old = next(versions.len());
            let new = (old + next(3)).min(versions.len() - 1);
            let (old, new) = (&versions[old], &versions[new]);
            let Some(changes) = old.changes_to(new) else {
                assert_eq!(&**old, &**new);
                continue;
            };
            apart += usize::from(changes.len() > 1);
            let mut text = old.to_string();
            let mut end = 0;
            for change in changes.iter() {
                assert!(change.start >= end && change.start < change.old_end.max(change.new_end));
                end = change.new_end;
                let typed = &new[change.start as usize..change.new_end as usize];
                text.replace_range(change.start as usize..change.old_end as usize, typed);
            }
            assert_eq!(text, **new);
            // In repeated text an insertion has several places.
            let whole = old.change_to(new).unwrap();
            let mut text = old.to_string();
            let typed = &new[whole.start as usize..whole.new_end as usize];
            text.replace_range(whole.start as usize..whole.old_end as usize, typed);
            assert_eq!(text, **new);
        }
    }
    assert!(apart > rounds, "{apart}");
}
