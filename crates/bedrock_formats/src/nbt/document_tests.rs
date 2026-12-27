//! The document reader against the tree reader it replaced: equal values and
//! equal errors on generated, truncated and corrupted input.

use super::*;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, bound: u64) -> u64 {
        self.next() % bound
    }
}

fn scalar(rng: &mut Rng, element: NbtTagType) -> NbtTag {
    let value = rng.next();
    match element {
        NbtTagType::Byte => NbtTag::Byte(value as i8),
        NbtTagType::Short => NbtTag::Short(value as i16),
        NbtTagType::Int => NbtTag::Int(value as i32),
        NbtTagType::Long => NbtTag::Long(value as i64),
        NbtTagType::Float => NbtTag::Float((value % 1000) as f32 / 8.0),
        _ => NbtTag::Double((value % 1000) as f64 / 16.0),
    }
}

fn tag(rng: &mut Rng, depth: usize) -> NbtTag {
    let kind = rng.below(if depth > 3 { 9 } else { 13 });
    match kind {
        0 => scalar(rng, NbtTagType::Byte),
        1 => scalar(rng, NbtTagType::Short),
        2 => scalar(rng, NbtTagType::Int),
        3 => scalar(rng, NbtTagType::Long),
        4 => scalar(rng, NbtTagType::Float),
        5 => scalar(rng, NbtTagType::Double),
        6 => NbtTag::String(format!("text {}", rng.below(1000))),
        7 => NbtTag::ByteArray((0..rng.below(5)).map(|_| rng.next() as i8).collect()),
        8 => match rng.below(3) {
            0 => NbtTag::IntArray((0..rng.below(5)).map(|_| rng.next() as i32).collect()),
            1 => NbtTag::LongArray((0..rng.below(4)).map(|_| rng.next() as i64).collect()),
            _ => NbtTag::RawString(vec![0xff, b'a', 0xfe]),
        },
        9 | 10 => {
            let element = [
                NbtTagType::Byte,
                NbtTagType::Short,
                NbtTagType::Int,
                NbtTagType::Long,
                NbtTagType::Float,
                NbtTagType::Double,
                NbtTagType::String,
                NbtTagType::Compound,
                NbtTagType::List,
                NbtTagType::IntArray,
                NbtTagType::End,
            ][rng.below(11) as usize];
            let length = if element == NbtTagType::End {
                0
            } else {
                rng.below(5)
            };
            let values = (0..length)
                .map(|_| match element {
                    NbtTagType::String => NbtTag::String(format!("e{}", rng.below(50))),
                    NbtTagType::Compound => NbtTag::Compound(compound(rng, depth + 1)),
                    NbtTagType::List => NbtTag::List(NbtList {
                        element_type: NbtTagType::Int,
                        values: (0..rng.below(3))
                            .map(|_| scalar(rng, NbtTagType::Int))
                            .collect(),
                    }),
                    NbtTagType::IntArray => NbtTag::IntArray(vec![rng.next() as i32; 2]),
                    number => scalar(rng, number),
                })
                .collect();
            NbtTag::List(NbtList {
                element_type: element,
                values,
            })
        }
        _ => NbtTag::Compound(compound(rng, depth + 1)),
    }
}

fn compound(rng: &mut Rng, depth: usize) -> NbtCompound {
    (0..rng.below(5))
        .map(|index| (format!("k{index}_{}", rng.below(9)), tag(rng, depth)))
        .collect()
}

/// Values compare by their encoding, which is exact for every float (NaN
/// included); errors compare by message.
trait Encoded {
    fn encoded(&self) -> Vec<u8>;
}

impl Encoded for NbtCompound {
    fn encoded(&self) -> Vec<u8> {
        write_nbt(self).unwrap()
    }
}

impl Encoded for (Vec<NbtCompound>, usize) {
    fn encoded(&self) -> Vec<u8> {
        let mut bytes = self.1.to_le_bytes().to_vec();
        for compound in &self.0 {
            bytes.extend(write_nbt(compound).unwrap());
        }
        bytes
    }
}

fn same<T: Encoded + std::fmt::Debug>(
    new: Result<T, NbtError>,
    old: Result<T, NbtError>,
    context: &str,
) {
    match (new, old) {
        (Ok(new), Ok(old)) => assert_eq!(new.encoded(), old.encoded(), "{context}"),
        (Err(new), Err(old)) => assert_eq!(new.to_string(), old.to_string(), "{context}"),
        (new, old) => panic!("{context}: document {new:?}, tree {old:?}"),
    }
}

fn check(bytes: &[u8], context: &str) {
    same(read_nbt(bytes), legacy::read_nbt(bytes), context);
    for count in 0..3 {
        same(
            read_nbt_sequence(bytes, count),
            legacy::read_nbt_sequence(bytes, count),
            context,
        );
        // Scanning accepts, spans and rejects exactly as parsing does.
        match (
            NbtSequence::scan(bytes, count),
            NbtDocument::parse_sequence(bytes, count),
        ) {
            (Ok((scanned, scanned_end)), Ok((parsed, parsed_end))) => {
                assert_eq!(scanned_end, parsed_end, "{context}");
                assert_eq!(scanned.len(), parsed.root_count(), "{context}");
                for index in 0..scanned.len() {
                    assert_eq!(
                        scanned.root_bytes(index),
                        parsed.root_bytes(index),
                        "{context}"
                    );
                    // Encoded, so NaN payloads compare equal.
                    let encode = |root: NbtNode| write_nbt(&root.to_compound().unwrap()).unwrap();
                    assert_eq!(
                        encode(scanned.parse_root(index).root()),
                        encode(parsed.root_at(index)),
                        "{context}"
                    );
                }
            }
            (Err(scanned), Err(parsed)) => {
                assert_eq!(scanned.to_string(), parsed.to_string(), "{context}")
            }
            (scanned, parsed) => panic!("{context}: scan {scanned:?} but parse {parsed:?}"),
        }
    }
}

#[test]
fn generated_documents_read_as_the_tree_reader_did() {
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    for case in 0..400 {
        let root = compound(&mut rng, 0);
        let bytes = write_nbt(&root).unwrap();
        assert_eq!(read_nbt(&bytes).unwrap(), root, "case {case}");
        check(&bytes, &format!("case {case}"));
        if case % 8 == 0 {
            for end in 0..bytes.len() {
                check(&bytes[..end], &format!("case {case} cut at {end}"));
            }
            for at in 0..bytes.len() {
                for value in [0x00, 0x01, 0x08, 0x09, 0x0a, 0x0c, 0x0d, 0x7f, 0x80, 0xff] {
                    let mut corrupt = bytes.clone();
                    corrupt[at] = value;
                    check(&corrupt, &format!("case {case} byte {at} = {value:#x}"));
                }
            }
        }
    }
}

#[test]
fn sequences_read_as_the_tree_reader_did() {
    let mut rng = Rng(7);
    let mut bytes = Vec::new();
    for _ in 0..6 {
        bytes.extend(write_nbt(&compound(&mut rng, 0)).unwrap());
    }
    bytes.extend([3, 1, 2]);
    for count in 0..8 {
        same(
            read_nbt_sequence(&bytes, count),
            legacy::read_nbt_sequence(&bytes, count),
            &format!("count {count}"),
        );
    }
    let (document, consumed) = NbtDocument::parse_sequence(&bytes, 6).unwrap();
    assert_eq!(consumed, bytes.len() - 3);
    let mut at = 0;
    for index in 0..6 {
        let entry = document.root_bytes(index);
        assert_eq!(entry, &bytes[at..at + entry.len()]);
        assert_eq!(
            read_nbt(entry).unwrap(),
            document.root_at(index).to_compound().unwrap()
        );
        at += entry.len();
    }
}

/// Named roots, duplicate members, and limits the tree reader enforced.
#[test]
fn edge_cases_match_the_tree_reader() {
    // Root and member names, and a duplicate member that replaces the first.
    let mut bytes = vec![10, 4, 0, b'r', b'o', b'o', b't'];
    for value in [1u8, 2] {
        bytes.extend([1, 1, 0, b'a', value]);
    }
    bytes.extend([8, 1, 0, b'b', 2, 0, 0xff, b'x', 0]);
    check(&bytes, "duplicates");
    let document = NbtDocument::parse(&bytes).unwrap();
    let root = document.root();
    assert_eq!(root.name(), "root");
    assert_eq!(root.len(), 3);
    assert_eq!(root.get("a").unwrap().as_i64(), Some(2));
    assert_eq!(
        root.get("b").unwrap().string_bytes(),
        Some(&[0xff, b'x'][..])
    );
    assert_eq!(root.get("b").unwrap().as_str(), None);
    assert!(root.get("missing").is_none());

    // A name that is not UTF-8 is an error; a value that is not stays raw.
    check(&[10, 1, 0, 0xff, 0], "root name");
    check(&[10, 0, 0, 1, 1, 0, 0xff, 1, 0], "member name");
    // Nesting deeper than the limit, through compounds and through lists.
    let mut deep = vec![10, 0, 0];
    for _ in 0..MAX_NBT_DEPTH + 1 {
        deep.extend([10, 0, 0]);
    }
    deep.extend(vec![0; MAX_NBT_DEPTH + 2]);
    check(&deep, "deep compounds");
    let mut lists = vec![10, 0, 0, 9, 0, 0];
    for _ in 0..MAX_NBT_DEPTH + 1 {
        lists.extend([9, 1, 0, 0, 0]);
    }
    lists.extend([0, 0, 0, 0, 0]);
    check(&lists, "deep lists");
    // Lengths: negative, beyond the item limit, and End lists with values.
    check(
        &[10, 0, 0, 9, 0, 0, 3, 0xff, 0xff, 0xff, 0xff, 0],
        "negative",
    );
    check(&[10, 0, 0, 9, 0, 0, 3, 0, 0, 0, 0x7f, 0], "huge list");
    check(&[10, 0, 0, 11, 0, 0, 1, 0, 0, 0x01, 0, 0], "huge array");
    check(&[10, 0, 0, 9, 0, 0, 0, 1, 0, 0, 0, 0], "end list");
    check(&[10, 0, 0, 0], "empty root");
    check(&[], "empty input");
    check(&[1, 0, 0, 5], "byte root");
}

/// A list of numbers longer than the item limit reports what the tree
/// reader reported, whether the input runs out first or the limit is hit.
#[test]
fn packed_lists_report_the_first_error_the_tree_reader_met() {
    let header = |length: u32| {
        let mut bytes = vec![10, 0, 0, 9, 0, 0, 3];
        bytes.extend(length.to_le_bytes());
        bytes
    };
    // The limit is met before the input runs out.
    let mut limit = header(MAX_NBT_ITEMS as u32);
    limit.extend(vec![0; MAX_NBT_ITEMS * 4]);
    limit.push(0);
    check(&limit, "limit");
    // The input runs out first.
    let mut short = header(MAX_NBT_ITEMS as u32);
    short.extend([0; 40]);
    check(&short, "truncated");
}

#[test]
fn views_read_numbers_members_and_names_in_place() {
    let root = NbtCompound::from_iter([
        (
            "ints".to_owned(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Int,
                values: vec![NbtTag::Int(-1), NbtTag::Int(7)],
            }),
        ),
        ("array".to_owned(), NbtTag::IntArray(vec![3, 4, 5])),
        ("longs".to_owned(), NbtTag::LongArray(vec![1 << 40])),
        (
            "nested".to_owned(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Compound,
                values: vec![
                    NbtTag::Compound(NbtCompound::from_iter([(
                        "x".to_owned(),
                        NbtTag::Short(-2),
                    )])),
                    NbtTag::Compound(NbtCompound::default()),
                ],
            }),
        ),
        ("pi".to_owned(), NbtTag::Float(3.5)),
    ]);
    let bytes = write_nbt(&root).unwrap();
    let document = NbtDocument::parse(&bytes).unwrap();
    let view = document.root();
    let names: Vec<_> = view.members().map(NbtNode::name).collect();
    assert_eq!(names, ["ints", "array", "longs", "nested", "pi"]);
    let ints = view.get("ints").unwrap().numbers().unwrap();
    assert_eq!(ints.ints().unwrap().collect::<Vec<_>>(), [-1, 7]);
    assert_eq!(
        view.get("ints").unwrap().element_type(),
        Some(NbtTagType::Int)
    );
    let array = view.get("array").unwrap().numbers().unwrap();
    assert_eq!(array.len(), 3);
    assert_eq!(array.integers().unwrap().collect::<Vec<_>>(), [3, 4, 5]);
    assert_eq!(
        view.get("longs")
            .unwrap()
            .numbers()
            .unwrap()
            .integers()
            .unwrap()
            .collect::<Vec<_>>(),
        [1 << 40]
    );
    let nested: Vec<_> = view.get("nested").unwrap().members().collect();
    assert_eq!(nested.len(), 2);
    assert_eq!(nested[0].get("x").unwrap().as_i32_coerced(), Some(-2));
    assert!(nested[1].is_empty());
    assert_eq!(view.get("pi").unwrap().as_f32_coerced(), Some(3.5));
    assert_eq!(view.to_compound().unwrap(), root);
}

/// A sequence of zero roots scans and parses to an empty document.
#[test]
fn empty_sequences_parse_to_empty_documents() {
    let (sequence, consumed) = NbtSequence::scan(b"\x0a\x00\x00\x00", 0).unwrap();
    assert_eq!((sequence.len(), consumed), (0, 0));
    let document = sequence.parse_all();
    assert_eq!(document.root_count(), 0);
    assert_eq!(document.roots().count(), 0);
}
