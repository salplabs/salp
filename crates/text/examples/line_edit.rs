//! Run with `cargo run -p salp_text --release --example line_edit`.
//! Includes a read of the edited row and the final row while an older
//! snapshot is still live. The source strings are prepared outside timing.
use lsp_types::Position;
use salp_text::LineIndex;
use std::hint::black_box;
use std::time::Instant;

fn main() {
    for rows in [1, 512, 100_000, 1_000_000] {
        let original = "abcde\r\n".repeat(rows - 1) + "abcde";
        let mut first = original.clone();
        first.insert(1, 'x');
        let mut last = original.clone();
        last.insert(last.len() - 4, 'x');
        let mut both = first.clone();
        both.insert(both.len() - 4, 'x');
        let last_row = (rows - 1) as u32;
        let same = [(&first, 0, "x"), (&original, 0, "")];
        let alternating = [
            (&first, 0, "x"),
            (&both, last_row, "x"),
            (&last, 0, ""),
            (&original, last_row, ""),
        ];
        for (pattern, edits) in [
            ("same", same.as_slice()),
            ("alternating", alternating.as_slice()),
        ] {
            if rows == 1 && pattern == "alternating" {
                continue;
            }
            for direct in [false, true] {
                let mut index = LineIndex::new(&original);
                let mut samples = Vec::with_capacity(1000);
                for (i, &(text, row, change)) in edits.iter().cycle().take(1004).enumerate() {
                    let start = Instant::now();
                    let at = index.line_start(row as usize) + 1;
                    let end = at + usize::from(change.is_empty());
                    let mut next = index.clone();
                    if !direct || !next.edit_ascii_row(at, end, change) {
                        next.update_after_replace(text, at, end, change.len());
                    }
                    let caret = next.position(text, at + 1);
                    let offset = next.offset(text.len(), Position::new(last_row, 2));
                    black_box(&index);
                    index = next;
                    let elapsed = start.elapsed().as_nanos();
                    assert_eq!(caret, Position::new(row, 2));
                    assert_eq!(offset, text.rfind('\n').map_or(2, |n| n + 3));
                    if i >= 4 {
                        samples.push(elapsed)
                    }
                }
                samples.sort_unstable();
                println!(
                    "{rows} rows {pattern} direct={direct} ns p50={} p95={} max={}",
                    samples[500], samples[949], samples[999]
                );
            }
        }
    }
}
