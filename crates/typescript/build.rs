//! Stores TypeScript's standard library once.
//!
//! The files repeat each other: about 90% of `lib.webworker.d.ts` is also in
//! `lib.dom.d.ts`, and every file starts with the same license. Runs of lines
//! that an earlier file already has become a reference to that text, so no file
//! needs decompression and every file still reads back byte for byte.
use std::collections::HashMap;
use std::fmt::Write;
use std::{env, fs, path::PathBuf};

use tsrs_vfs::bundled::{embed, LIB_NAMES};

/// Shorter repeats cost more in segments than they save in text.
const MIN_REPEAT: usize = 64;
/// Common openings, such as a doc comment's, start many different runs.
const MAX_CANDIDATES: usize = 32;

#[derive(Default)]
struct Pool {
    text: String,
    /// Starts of lines in `text`, by the bytes that follow.
    starts: HashMap<[u8; MIN_REPEAT], Vec<u32>>,
}

impl Pool {
    /// The longest run of whole lines at the start of `rest` that is stored already.
    fn find(&self, rest: &str) -> Option<(u32, usize)> {
        let key = rest.as_bytes().first_chunk::<MIN_REPEAT>()?;
        let mut best = None;
        for &start in self.starts.get(key)? {
            let stored = &self.text.as_bytes()[start as usize..];
            let length: usize = rest
                .split_inclusive('\n')
                .scan(0, |end, line| {
                    let from = *end;
                    *end += line.len();
                    (stored.get(from..*end) == Some(line.as_bytes())).then_some(line.len())
                })
                .sum();
            if length >= MIN_REPEAT && best.is_none_or(|(_, longest)| length > longest) {
                best = Some((start, length));
            }
        }
        best
    }

    fn push(&mut self, text: &str) -> (u32, u32) {
        let start = self.text.len();
        self.text.push_str(text);
        let mut line_start = 0;
        for line in text.split_inclusive('\n') {
            if let Some(key) = text.as_bytes()[line_start..].first_chunk() {
                let starts = self.starts.entry(*key).or_default();
                if starts.len() < MAX_CANDIDATES {
                    starts.push(offset(start + line_start));
                }
            }
            line_start += line.len();
        }
        (offset(start), offset(text.len()))
    }

    fn store(&mut self, text: &str) -> Vec<(u32, u32)> {
        let mut segments = Vec::new();
        let (mut at, mut new) = (0, 0);
        while at < text.len() {
            if let Some((start, length)) = self.find(&text[at..]) {
                if new < at {
                    segments.push(self.push(&text[new..at]));
                }
                segments.push((start, offset(length)));
                at += length;
                new = at;
            } else {
                at += text[at..].find('\n').map_or(text.len() - at, |end| end + 1);
            }
        }
        if new < text.len() {
            segments.push(self.push(&text[new..]));
        }
        segments
    }
}

fn offset(value: usize) -> u32 {
    u32::try_from(value).expect("the standard library fits 32-bit offsets")
}

fn main() {
    let mut files: Vec<(&str, &str)> = LIB_NAMES
        .iter()
        .map(|name| {
            let path = format!("bundled:///libs/{name}");
            (*name, embed::embedded_file(&path).expect("bundled library"))
        })
        .collect();
    // Later files refer to earlier ones, so the largest stay in one piece.
    files.sort_by_key(|(name, text)| (std::cmp::Reverse(text.len()), *name));
    let mut pool = Pool::default();
    let mut stored: Vec<_> = files
        .into_iter()
        .map(|(name, text)| (name, text.len(), pool.store(text)))
        .collect();
    stored.sort_unstable_by_key(|(name, ..)| *name);

    let mut index = String::from("static FILES: &[File] = &[\n");
    let mut segments = String::from("static SEGMENTS: &[(u32, u32)] = &[\n");
    let mut end = 0;
    for (name, length, parts) in &stored {
        let first = end;
        end += parts.len();
        writeln!(
            index,
            "File {{ name: {name:?}, len: {length}, segments: ({first}, {end}) }},"
        )
        .unwrap();
        for (start, length) in parts {
            writeln!(segments, "({start}, {length}),").unwrap();
        }
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR"));
    fs::write(out.join("library.txt"), pool.text).unwrap();
    fs::write(out.join("library.rs"), format!("{index}];\n{segments}];\n")).unwrap();
    println!("cargo::rerun-if-changed=build.rs");
}
