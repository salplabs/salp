//! Three-way text merge by lines.

use std::ops::Range;

use crate::draft::DraftSide;
use crate::line_diff::{diff, Hunk, LineIds};

/// Lines `after` adds to and removes from `before`.
pub(crate) fn line_counts(before: &str, after: &str) -> (usize, usize) {
    let mut ids = LineIds::default();
    let [before, after] =
        [before, after].map(|text| ids.number(&text.split_inclusive('\n').collect::<Vec<_>>()));
    diff(&before, &after)
        .iter()
        .fold((0, 0), |(added, removed), hunk| {
            (added + hunk.side.len(), removed + hunk.base.len())
        })
}

/// Unchanged lines printed around a change.
const CONTEXT: usize = 3;

/// `before` to `after` as a unified diff of `path`.
pub fn unified_diff(path: &str, before: &str, after: &str) -> String {
    // A lone carriage return ends a line too.
    fn lines(text: &str) -> Vec<&str> {
        let bytes = text.as_bytes();
        let mut lines = Vec::new();
        let mut start = 0;
        for at in memchr::memchr2_iter(b'\n', b'\r', bytes) {
            if bytes[at] == b'\n' || bytes.get(at + 1) != Some(&b'\n') {
                lines.push(&text[start..=at]);
                start = at + 1;
            }
        }
        if start < text.len() {
            lines.push(&text[start..]);
        }
        lines
    }
    fn put(out: &mut String, sign: char, lines: &[&str]) {
        for line in lines {
            out.push(sign);
            out.push_str(line);
            if !line.ends_with(['\n', '\r']) {
                out.push_str("\n\\ No newline at end of file\n");
            }
        }
    }
    fn put_range(out: &mut String, range: Range<usize>) {
        // An empty range names the line before it.
        let first = range.start + usize::from(!range.is_empty());
        out.push_str(&first.to_string());
        if range.len() != 1 {
            out.push(',');
            out.push_str(&range.len().to_string());
        }
    }
    let (before, after) = (lines(before), lines(after));
    let mut ids = LineIds::default();
    let hunks = diff(&ids.number(&before), &ids.number(&after));
    let mut out = String::new();
    if !hunks.is_empty() {
        out = format!("--- a/{path}\n+++ b/{path}\n");
    }
    for group in hunks.chunk_by(|a, b| b.base.start - a.base.end <= 2 * CONTEXT) {
        let (first, last) = (&group[0], &group[group.len() - 1]);
        let lead = first.base.start.min(CONTEXT);
        let tail = (before.len() - last.base.end).min(CONTEXT);
        out.push_str("@@ -");
        put_range(&mut out, first.base.start - lead..last.base.end + tail);
        out.push_str(" +");
        put_range(&mut out, first.side.start - lead..last.side.end + tail);
        out.push_str(" @@\n");
        let mut at = first.base.start - lead;
        for hunk in group {
            put(&mut out, ' ', &before[at..hunk.base.start]);
            put(&mut out, '-', &before[hunk.base.clone()]);
            put(&mut out, '+', &after[hunk.side.clone()]);
            at = hunk.base.end;
        }
        put(&mut out, ' ', &before[at..at + tail]);
    }
    out
}

/// The side's lines standing for base lines `region`, whose hunks are `taken`.
fn lines_of<'a, 'text>(
    side: &'a [&'text str],
    region: &Range<usize>,
    taken: &[Hunk],
    offset: isize,
) -> &'a [&'text str] {
    let start = region.start.checked_add_signed(offset).unwrap_or_default();
    let growth = taken
        .iter()
        .map(|hunk| hunk.side.len() as isize - hunk.base.len() as isize)
        .sum::<isize>();
    let end = region
        .end
        .checked_add_signed(offset + growth)
        .unwrap_or_default();
    &side[start..end]
}

/// `draft` and `project` both started from `base`. Changes to different lines
/// combine; `None` when both changed the same or touching lines differently
/// and `prefer` does not decide them.
pub(crate) fn merge_text(
    base: &str,
    draft: &str,
    project: &str,
    prefer: Option<DraftSide>,
) -> Option<String> {
    fn lines(text: &str) -> Vec<&str> {
        text.split_inclusive('\n').collect()
    }
    merge_lines(
        &lines(base),
        &lines(draft),
        &lines(project),
        prefer,
        |_, _| true,
        |_, _| None,
    )
    .map(|lines| lines.concat())
}

/// Independent translations can coexist, but the order of definitions
/// of the same key matters.
pub(crate) fn merge_lang(
    base: &str,
    draft: &str,
    project: &str,
    prefer: Option<DraftSide>,
) -> Option<String> {
    // Without its line break the last line would count as changed by what follows it.
    const BOM: char = '\u{feff}';
    // The byte order mark belongs to the file, never to a particular key.
    let bom = if base.starts_with(BOM) {
        draft.starts_with(BOM) && project.starts_with(BOM)
    } else {
        draft.starts_with(BOM) || project.starts_with(BOM)
    };
    fn lines(text: &str) -> Vec<&str> {
        text.strip_prefix(BOM).unwrap_or(text).lines().collect()
    }
    fn key(line: &str) -> Option<&str> {
        let line = line.trim_ascii_start();
        if line.starts_with('#') || line.starts_with("//") {
            return None;
        }
        let (key, _) = line.split_once('=')?;
        let key = key.trim_ascii_end();
        (!key.is_empty()).then_some(key)
    }
    let line_break = if project.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let base = lines(base);
    let draft = lines(draft);
    let project = lines(project);
    // Compare the entire sequence, including the original definitions:
    // an override before the original does not have the same effect as
    // the same line after it.
    fn entries<'a>(lines: &[&'a str]) -> std::collections::HashMap<&'a str, Vec<&'a str>> {
        let mut entries = std::collections::HashMap::<_, Vec<_>>::new();
        for &line in lines {
            if let Some(name) = key(line) {
                entries.entry(name).or_default().push(line);
            }
        }
        entries
    }
    let mut known = std::collections::HashMap::<_, usize>::new();
    for name in base.iter().filter_map(|line| key(line)) {
        *known.entry(name).or_default() += 1;
    }
    let (keep, other) = match prefer {
        Some(DraftSide::Draft) => (&draft, &project),
        _ => (&project, &draft),
    };
    let added = entries(keep);
    let mut shared = entries(other);
    shared.retain(|name, lines| {
        let count = known.get(name).copied().unwrap_or_default();
        lines.len() > count && added.get(name).is_some_and(|values| values.len() > count)
    });
    if prefer.is_none() && shared.iter().any(|(name, lines)| added[name] != *lines) {
        return None;
    }
    let include = |side: DraftSide, line: &str| {
        side == prefer.unwrap_or(DraftSide::Project)
            || !key(line).is_some_and(|name| shared.contains_key(name))
    };
    let merged = merge_lines(
        &base,
        &draft,
        &project,
        prefer,
        include,
        |draft, project| {
            // Filtering an override must not hide a conflict on another
            // existing key moved here or elsewhere. Keep the chosen side
            // for that insertion, plus any independent new translations.
            let overrides_clash = draft.iter().any(|line| {
                key(line).is_some_and(|name| {
                    known.contains_key(name)
                        && shared.contains_key(name)
                        && !project.contains(line)
                        && project.iter().any(|other| key(other) == Some(name))
                })
            });
            let keep_line = |side: DraftSide, line: &str| {
                include(side, line)
                    && (!overrides_clash
                        || side == prefer.unwrap_or(DraftSide::Project)
                        || !key(line).is_some_and(|name| known.contains_key(name)))
            };
            let project = project
                .iter()
                .copied()
                .filter(|line| keep_line(DraftSide::Project, line))
                .collect::<Vec<_>>();
            let extra = draft
                .iter()
                .copied()
                .filter(|line| keep_line(DraftSide::Draft, line) && !project.contains(line))
                .collect::<Vec<_>>();
            let clash = extra
                .iter()
                .filter_map(|line| key(line))
                .any(|added| project.iter().any(|line| key(line) == Some(added)));
            (!clash).then(|| project.into_iter().chain(extra).collect())
        },
    )?;
    let mut merged = merged.join(line_break);
    if bom {
        merged.insert(0, BOM);
    }
    if !merged.is_empty() {
        merged.push_str(line_break);
    }
    Some(merged)
}

/// `both` may combine lines the draft and the project added at one place.
fn merge_lines<'text>(
    base: &[&'text str],
    draft: &[&'text str],
    project: &[&'text str],
    prefer: Option<DraftSide>,
    include: impl Fn(DraftSide, &str) -> bool,
    both: impl Fn(&[&'text str], &[&'text str]) -> Option<Vec<&'text str>>,
) -> Option<Vec<&'text str>> {
    let mut ids = LineIds::default();
    let numbered = ids.number(base);
    let [ours, theirs] = [draft, project].map(|side| diff(&numbered, &ids.number(side)));
    let mut merged = Vec::new();
    let (mut at, mut i, mut j) = (0usize, 0usize, 0usize);
    let (mut our_offset, mut their_offset) = (0isize, 0isize);
    while i < ours.len() || j < theirs.len() {
        let start = match (ours.get(i), theirs.get(j)) {
            (Some(a), Some(b)) => a.base.start.min(b.base.start),
            (Some(hunk), None) | (None, Some(hunk)) => hunk.base.start,
            (None, None) => break,
        };
        merged.extend(base[at..start].iter().copied());
        // Grow the region while either side's next hunk touches it.
        let (first_i, first_j) = (i, j);
        let mut region = start..start;
        loop {
            let touches = |hunk: &Hunk, empty: bool| {
                hunk.base.start <= region.end && (!empty || hunk.base.start == start)
            };
            let nothing = i == first_i && j == first_j;
            if let Some(hunk) = ours.get(i).filter(|hunk| touches(hunk, nothing)) {
                region.end = region.end.max(hunk.base.end);
                i += 1;
            } else if let Some(hunk) = theirs.get(j).filter(|hunk| touches(hunk, nothing)) {
                region.end = region.end.max(hunk.base.end);
                j += 1;
            } else {
                break;
            }
        }
        let (our_hunks, their_hunks) = (&ours[first_i..i], &theirs[first_j..j]);
        let our_lines = lines_of(draft, &region, our_hunks, our_offset);
        let their_lines = lines_of(project, &region, their_hunks, their_offset);
        let growth = |hunks: &[Hunk]| {
            hunks
                .iter()
                .map(|hunk| hunk.side.len() as isize - hunk.base.len() as isize)
                .sum::<isize>()
        };
        our_offset += growth(our_hunks);
        their_offset += growth(their_hunks);
        let chosen = if our_lines == their_lines {
            prefer.unwrap_or(DraftSide::Project)
        } else if their_hunks.is_empty() {
            DraftSide::Draft
        } else if our_hunks.is_empty() {
            DraftSide::Project
        } else if let Some(combined) = region
            .is_empty()
            .then(|| both(our_lines, their_lines))
            .flatten()
        {
            merged.extend(combined);
            at = region.end;
            continue;
        } else {
            prefer?
        };
        let lines = match chosen {
            DraftSide::Draft => our_lines,
            DraftSide::Project => their_lines,
        };
        // A change on the other side can replace an original definition
        // along with unrelated lines. Keep the original in that region
        // when only the preferred side may update its key.
        merged.extend(
            base[region.clone()]
                .iter()
                .copied()
                .filter(|line| !include(chosen, line)),
        );
        merged.extend(lines.iter().copied().filter(|line| include(chosen, line)));
        at = region.end;
    }
    merged.extend(base[at..].iter().copied());
    Some(merged)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "a\nb\nc\nd\ne\n";

    #[test]
    fn separate_changes_combine() {
        assert_eq!(
            merge_text(BASE, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\nf\n", None).as_deref(),
            Some("A\nb\nc\nd\nE\nf\n")
        );
        // An insertion before an unrelated deletion shifts later lines.
        assert_eq!(
            merge_text(BASE, "a\nx\ny\nb\nc\nd\ne\n", "a\nb\nc\ne\n", None).as_deref(),
            Some("a\nx\ny\nb\nc\ne\n")
        );
    }

    #[test]
    fn equal_changes_are_taken_once() {
        let both = "a\nB\nc\nd\ne\n";
        assert_eq!(merge_text(BASE, both, both, None).as_deref(), Some(both));
        assert_eq!(merge_text(BASE, BASE, both, None).as_deref(), Some(both));
        assert_eq!(merge_text(BASE, both, BASE, None).as_deref(), Some(both));
    }

    #[test]
    fn overlapping_changes_conflict_until_a_side_is_preferred() {
        let (draft, project) = ("a\nB\nc\nd\ne\n", "a\nx\nc\nd\nE\n");
        assert_eq!(merge_text(BASE, draft, project, None), None);
        assert_eq!(
            merge_text(BASE, draft, project, Some(DraftSide::Draft)).as_deref(),
            Some("a\nB\nc\nd\nE\n")
        );
        assert_eq!(
            merge_text(BASE, draft, project, Some(DraftSide::Project)).as_deref(),
            Some("a\nx\nc\nd\nE\n")
        );
    }

    #[test]
    fn shared_translation_and_adjacent_edit_merge_as_one_change() {
        let project = "x=X\na=3\nb=2\ny=P\n";
        assert_eq!(
            merge_lang("a=1\nb=2\n", "x=X\na=3\nb=2\n", project, None).as_deref(),
            Some(project)
        );
    }

    #[test]
    fn comment_dividers_do_not_count_as_translation_keys() {
        for (first, last) in [
            ("#====", "#===="),
            ("# topic=x", "# topic=y"),
            (" // note=x", " // note=y"),
        ] {
            let base = "a=1\nb=2\n";
            let draft = format!("{first}\nx=X\n{base}");
            let project = format!("{base}{last}\ny=Y\n");
            let expected = format!("{draft}{last}\ny=Y\n");
            assert_eq!(merge_lang(base, &draft, &project, None), Some(expected));
        }
    }

    #[test]
    fn a_byte_order_mark_does_not_hide_a_translation_conflict() {
        assert_eq!(
            merge_lang(
                "a=1\nb=2\n",
                "\u{feff}x=Draft\na=1\nb=2\n",
                "a=1\nb=2\nx=Project\n",
                None
            ),
            None
        );
    }

    #[test]
    fn only_keys_new_on_both_sides_need_a_choice() {
        let base = "a=1\nb=2\n";
        let draft = "x=first\nx=second\na=1\nb=2\n";
        let project = "a=1\nb=2\ny=P\n";
        assert_eq!(
            merge_lang(base, draft, project, None).as_deref(),
            Some("x=first\nx=second\na=1\nb=2\ny=P\n")
        );
        assert_eq!(
            merge_lang(base, "\u{feff}x=X\na=1\nb=2\n", "a=1\nb=2\nx=X\n", None)
                .unwrap()
                .matches("x=X")
                .count(),
            1
        );
    }

    #[test]
    fn differing_lists_of_new_translations_need_a_choice_in_either_order() {
        let base = "a=1\nb=2\n";
        let single = "x=second\na=1\nb=2\n";
        let repeated = "a=1\nb=2\nx=first\nx=second\n";
        for (draft, project) in [(single, repeated), (repeated, single)] {
            assert_eq!(merge_lang(base, draft, project, None), None);
            assert_eq!(
                merge_lang(base, draft, project, Some(DraftSide::Draft)).as_deref(),
                Some(draft)
            );
            assert_eq!(
                merge_lang(base, draft, project, Some(DraftSide::Project)).as_deref(),
                Some(project)
            );
        }
    }

    #[test]
    fn repeated_existing_keys_keep_the_chosen_order_and_unrelated_additions() {
        let base = "x=base\n";
        let draft = "x=base\nx=first\nx=second\ny=Y\n";
        let project = "x=base\nx=second\nx=first\nz=Z\n";
        for (draft, project) in [(draft, project), (project, draft)] {
            for (side, expected) in [(DraftSide::Draft, draft), (DraftSide::Project, project)] {
                let merged = merge_lang(base, draft, project, Some(side)).unwrap();
                let values = |text: &str| {
                    text.lines()
                        .filter(|line| line.starts_with("x="))
                        .collect::<String>()
                };
                assert_eq!(values(&merged), values(expected));
                assert!(merged.contains("y=Y\n") && merged.contains("z=Z\n"));
            }
            assert_eq!(merge_lang(base, draft, project, None), None);
        }
    }

    #[test]
    fn repeated_existing_keys_with_different_counts_need_a_choice() {
        let base = "x=base\n";
        let draft = "x=base\nx=a\nx=a\n";
        let project = "x=base\nx=a\n";
        assert_eq!(merge_lang(base, draft, project, None), None);
        assert_eq!(
            merge_lang(base, draft, project, Some(DraftSide::Draft)).as_deref(),
            Some(draft)
        );
    }

    #[test]
    fn chosen_overrides_survive_insertions_in_other_locations() {
        let base = "x=base\ny=base\n";
        let chosen = "x=base\nx=first\nx=second\ny=base\ny=draft\n";
        let other = "x=base\nx=second\ny=base\nx=first\ny=project\n";
        for (draft, project, prefer) in [
            (chosen, other, DraftSide::Draft),
            (other, chosen, DraftSide::Project),
        ] {
            assert_eq!(
                merge_lang(base, draft, project, Some(prefer)).as_deref(),
                Some(chosen)
            );
            assert_eq!(merge_lang(base, draft, project, None), None);
        }
    }

    #[test]
    fn overrides_next_to_an_unrelated_replacement_keep_the_selected_order() {
        let base = "x=base\ny=base\nz=base\nw=base\n";
        let chosen = "x=base\nx=first\nx=second\ny=base\nz=base\nw=base\n";
        let other = "x=base\ny=base\nz=edited\nx=first\nw=base\nx=second\n";
        for (draft, project, prefer) in [
            (chosen, other, DraftSide::Draft),
            (other, chosen, DraftSide::Project),
        ] {
            let merged = merge_lang(base, draft, project, Some(prefer)).unwrap();
            assert_eq!(
                merged
                    .lines()
                    .filter(|line| line.starts_with("x="))
                    .collect::<Vec<_>>(),
                ["x=base", "x=first", "x=second"]
            );
            assert!(merged.contains("z=edited"));
        }
    }

    #[test]
    fn overrides_before_and_after_the_original_translation_disagree() {
        let base = "x=base\n";
        let draft = "x=base\nx=first\nx=second\n";
        let project = "x=first\nx=second\nx=base\n";
        assert_eq!(merge_lang(base, draft, project, None), None);
        for (side, expected) in [(DraftSide::Draft, draft), (DraftSide::Project, project)] {
            assert_eq!(
                merge_lang(base, draft, project, Some(side)).as_deref(),
                Some(expected)
            );
        }
    }

    #[test]
    fn matching_overrides_before_an_existing_key_preserve_the_original() {
        let base = "a=A\nb=B\nx=base\nc=C\n";
        let draft = "x=first\na=A\nb=B\nx=base\nc=C\n";
        let project = "x=first\na=A\nb=B\nx=base\nc=C\ny=Y\n";
        assert_eq!(
            merge_lang(base, draft, project, Some(DraftSide::Draft)).as_deref(),
            Some(project)
        );
    }

    #[test]
    fn matching_overrides_beside_identical_edits_merge_without_a_choice() {
        let base = "x=base\na=1\nb=2\n";
        let draft = "x=base\nx=X\na=3\nb=2\n";
        let project = "x=base\nx=X\na=3\nb=2\ny=Y\n";
        assert_eq!(
            merge_lang(base, draft, project, None).as_deref(),
            Some(project)
        );
    }

    #[test]
    fn choosing_an_override_preserves_another_moved_keys_order() {
        let base = "y=first\ny=second\na=A\nb=B\nc=C\nx=base\n";
        let draft = "a=A\nb=B\nc=C\nx=base\nx=D\ny=second\ny=first\n";
        let project = "x=early\na=A\nb=B\nc=C\nx=base\nx=P\ny=first\ny=second\n";
        for (draft, project, prefer) in [
            (draft, project, DraftSide::Draft),
            (project, draft, DraftSide::Project),
        ] {
            let merged = merge_lang(base, draft, project, Some(prefer)).unwrap();
            assert_eq!(
                merged
                    .lines()
                    .filter(|line| line.starts_with("y="))
                    .collect::<Vec<_>>(),
                ["y=second", "y=first"]
            );
        }
    }

    #[test]
    fn choosing_an_override_preserves_a_key_moved_to_another_insertion() {
        let base = "y=0\nz=0\na=A\nx=base\n";
        let draft = "a=A\nz=D\nx=base\nx=D\ny=D\n";
        let project = "a=A\nx=base\nx=P\ny=P\nz=P\n";
        for (draft, project, prefer) in [
            (draft, project, DraftSide::Draft),
            (project, draft, DraftSide::Project),
        ] {
            let merged = merge_lang(base, draft, project, Some(prefer)).unwrap();
            assert_eq!(
                merged
                    .lines()
                    .filter(|line| line.starts_with("z="))
                    .collect::<Vec<_>>(),
                ["z=D"]
            );
        }
    }

    #[test]
    fn identical_repeated_translations_merge_with_an_unrelated_change() {
        let draft = "x=first\nx=second\na=1\nb=2\n";
        let project = "x=first\nx=second\na=1\nb=2\ny=Y\n";
        assert_eq!(
            merge_lang("a=1\nb=2\n", draft, project, None).as_deref(),
            Some(project)
        );
    }

    #[test]
    fn a_byte_order_mark_stays_at_the_start_when_other_entries_come_first() {
        let merged = merge_lang(
            "a=1\nb=2\n",
            "\u{feff}x=X\na=1\nb=2\n",
            "y=Y\na=1\nb=2\nx=P\n",
            Some(DraftSide::Draft),
        )
        .unwrap();
        assert_eq!(merged, "\u{feff}y=Y\nx=X\na=1\nb=2\n");
    }

    #[test]
    fn translations_added_in_different_places_still_have_one_value() {
        let merge = |project: &str, prefer| {
            merge_lang("a=1\nb=2\n", "x=Draft\na=1\nb=2\n", project, prefer)
        };
        let other = "a=1\nb=2\nx=Project\n";
        assert_eq!(merge(other, None), None);
        assert_eq!(
            merge(other, Some(DraftSide::Draft)).as_deref(),
            Some("x=Draft\na=1\nb=2\n")
        );
        assert_eq!(
            merge(other, Some(DraftSide::Project)).as_deref(),
            Some(other)
        );
        assert_eq!(
            merge("a=1\nb=2\nx=Draft\n", None)
                .unwrap()
                .matches("x=Draft")
                .count(),
            1
        );
    }

    #[test]
    fn translations_added_at_one_place_combine() {
        let base = "pack.name=Meadow";
        let merge = |draft: &str, project: &str| merge_lang(base, draft, project, None);
        assert_eq!(
            merge("pack.name=Meadow\na=A\n", "pack.name=Meadow\nb=B").as_deref(),
            Some("pack.name=Meadow\nb=B\na=A\n")
        );
        assert_eq!(
            merge("pack.name=Meadow\na=A\n", "pack.name=Meadow\na=B\n"),
            None
        );
        assert_eq!(merge("pack.name=Hill", "pack.name=Lake"), None);
    }

    #[test]
    fn files_created_on_both_sides_conflict() {
        assert_eq!(merge_text("", "a\n", "b\n", None), None);
        assert_eq!(merge_text("", "a\n", "a\n", None).as_deref(), Some("a\n"));
    }
}
