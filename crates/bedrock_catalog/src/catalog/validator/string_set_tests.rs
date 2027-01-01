use super::StringSet;

#[test]
fn string_sets_find_exactly_their_strings() {
    let owned: Vec<String> = (0..3000)
        .map(|index| format!("minecraft:item_{index}"))
        .chain(["", "a", "minecraft:"].map(str::to_owned))
        .collect();
    let strings: Box<[&'static str]> = owned
        .iter()
        .map(|text| &*Box::leak(text.clone().into_boxed_str()))
        .collect();
    let set = StringSet::new(strings).unwrap();
    for text in &owned {
        assert!(set.contains(text), "{text}");
    }
    for missing in [
        "b",
        "minecraft:item_3000",
        "minecraft:item_",
        "Minecraft:item_1",
    ] {
        assert!(!set.contains(missing), "{missing}");
    }
    let empty = StringSet::new(Box::new([])).unwrap();
    assert!(!empty.contains("") && !empty.contains("x"));
}
