//! The names commands offer, in functions and inside other files.

use lsp_types::{CompletionItem, CompletionItemKind, Position};
use salp_bedrock_catalog::MENU_PAGE;
use salp_mcfunction::{CommandCatalog, SchemaValueProvider};

use crate::mcfunction::LspSchemaValueProvider;
use crate::Analysis;

const ROOT: &str = "file:///menus";

/// A project with 4,000 items, `demo:item_0000` to `demo:item_3999`.
fn project() -> Analysis {
    let items: Vec<(String, String)> = (0..4000)
        .map(|index| {
            let item = format!(
                r#"{{"format_version":"1.21.0","minecraft:item":{{"description":{{"identifier":"demo:item_{index:04}"}},"components":{{}}}}}}"#
            );
            (format!("BP/items/item_{index}.json"), item)
        })
        .collect();
    let goblin = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:goblin"},"components":{}}}"#;
    let mut files: Vec<_> = items
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect();
    files.push(("BP/entities/goblin.json", goblin));
    files.push(("BP/functions/start.mcfunction", "tag @s add ready\n"));
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(crate::tests::test_snapshot(ROOT, &files))
        .unwrap();
    analysis
}

/// The menu at `|` in a file, and whether it leaves names out.
fn menu(
    analysis: &mut Analysis,
    path: &str,
    marked: &str,
) -> (Vec<CompletionItem>, bool, crate::CompletionOrigin) {
    let uri = format!("{ROOT}/{path}");
    let language = match path.rsplit('.').next() {
        Some("mcfunction") => "mcfunction",
        Some("js") => "javascript",
        _ => "json",
    };
    let cursor = marked.find('|').unwrap();
    let text = marked.replace('|', "");
    analysis.open_document(uri.clone(), language.into(), 1, text, false);
    let menu = analysis
        .completion_list_at(uri, Position::new(0, cursor as u32), None)
        .unwrap();
    (menu.items.into_vec(), menu.is_incomplete, menu.origin)
}

fn has(items: &[CompletionItem], name: &str) -> bool {
    items.iter().any(|item| item.label == name)
}

/// Places in every kind of file that has commands. `NAME` is an item's name.
const PLACES: [(&str, &str); 4] = [
    ("BP/functions/open.mcfunction", "give @s NAME"),
    (
        "BP/functions/open.mcfunction",
        "execute as @e[hasitem={item=NAME}] run say hi",
    ),
    (
        "BP/animations/open.json",
        r#"{"format_version":"1.8.0","animations":{"animation.demo":{"timeline":{"0.0":"/give @s NAME"}}}}"#,
    ),
    (
        "BP/scripts/open.js",
        r#"entity.runCommand("give @s NAME");"#,
    ),
];

#[test]
fn a_page_never_leaves_out_a_name_that_fits() {
    let mut analysis = project();
    for (path, place) in PLACES {
        let mut at = |typed: &str| {
            menu(
                &mut analysis,
                path,
                &place.replace("NAME", &format!("{typed}|")),
            )
        };
        // More names fit than a page has room for: editors have to ask again.
        for typed in ["", "demo:", "item"] {
            let (items, is_incomplete, _) = at(typed);
            assert_eq!(
                (items.len(), is_incomplete),
                (MENU_PAGE, true),
                "{place}: {typed}"
            );
        }
        // The name is the 3,000th of the project's, and the best one here.
        for typed in ["demo:item_2999", "demo:item_299", "item_2999"] {
            let (items, _, _) = at(typed);
            assert!(has(&items, "demo:item_2999"), "{place}: {typed}");
        }
        let (items, is_incomplete, _) = at("demo:item_2999");
        assert_eq!((items.len(), is_incomplete), (1, false), "{place}");
    }
}

/// Vanilla has more than a page of items and blocks, many before `demo:`.
#[test]
fn an_untyped_menu_has_project_names_before_vanilla_ones() {
    let mut analysis = project();
    let path = "BP/functions/open.mcfunction";
    let (items, is_incomplete, _) = menu(&mut analysis, path, "give @s |");
    assert!(is_incomplete);
    assert!(items.iter().all(|item| item.label.starts_with("demo:")));
    assert_eq!(items[0].label, "demo:goblin_spawn_egg");
    assert_eq!(items[1].label, "demo:item_0000");

    let (items, is_incomplete, _) = menu(&mut analysis, path, "summon |");
    assert!(!is_incomplete);
    assert!(has(&items, "demo:goblin") && has(&items, "minecraft:pig"));
}

#[test]
fn names_of_the_open_file_are_offered() {
    let mut analysis = project();
    for name in ["ready", "brave"] {
        let marked = format!("tag @s remove {name}|");
        let uri = format!("{ROOT}/BP/functions/open.mcfunction");
        let text = format!("tag @s add brave\n{}", marked.replace('|', ""));
        let position = Position::new(1, marked.find('|').unwrap() as u32);
        analysis.open_document(uri.clone(), "mcfunction".into(), 1, text, false);
        let (items, _) = analysis
            .completion_items_at(&uri, position, None, false)
            .unwrap();
        assert!(has(&items, name), "{name}: {items:?}");
    }
}

#[test]
fn an_item_says_where_it_is_from_and_resolves_to_its_card() {
    let mut analysis = project();
    let (items, _, origin) = menu(
        &mut analysis,
        "BP/functions/open.mcfunction",
        "give @s demo:item_2999|",
    );
    let item = items.into_iter().next().unwrap();
    assert_eq!(item.kind, Some(CompletionItemKind::CONSTANT));
    assert_eq!(
        item.detail.as_deref(),
        Some("Item · BP/items/item_2999.json")
    );

    let resolved = analysis.resolve_completion_item(&origin, 0, item);
    let documentation = format!("{:?}", resolved.documentation.unwrap());
    assert!(documentation.contains("item_2999.json"), "{documentation}");
}

/// Details are made for one entry alone, without the rest of its menu.
#[test]
fn details_are_those_of_the_same_entry_in_a_documented_menu() {
    let mut analysis = project();
    let path = "BP/functions/open.mcfunction";
    let animation = PLACES[2].0;
    let in_animation = |command: &str| PLACES[2].1.replace("give @s NAME", command);
    for (path, marked) in [
        (path, "execute |"),
        (path, "give @s |"),
        (path, "give @s item_1|"),
        (path, "give @s diamond|"),
        (path, "give @s goblin|"),
        (path, "setblock ~ ~ ~ sto|"),
        (path, "setblock ~ ~ ~ minecraft:chest [|]"),
        (path, "summon |"),
        (path, "function st|"),
        (path, "tag @s remove |"),
        (path, "execute as @e[|] run say hi"),
        (path, "execute as @e[type=!pi|] run say hi"),
        (path, "execute as @e[hasitem={item=\"dia|\"}] run say hi"),
        (
            "BP/scripts/open.js",
            r#"entity.runCommand("give @s dia|");"#,
        ),
        (animation, &in_animation("give @s item_1|")),
        (animation, &in_animation("execute as @e[|] run say hi")),
        (
            animation,
            &in_animation("execute as @e[type=!pi|] run say hi"),
        ),
    ] {
        let (items, _, origin) = menu(&mut analysis, path, marked);
        assert!(!items.is_empty(), "{marked}");

        let (documented, _) = analysis
            .completion_items_at(&origin.uri, origin.position, None, true)
            .unwrap();
        for (index, item) in items.into_iter().enumerate().step_by(9) {
            let resolved = analysis.resolve_completion_item(&origin, index, item);
            assert_eq!(resolved, documented[index], "{marked}");
        }
    }
}

/// Menus and checks read the same schemas in different ways.
#[test]
fn menus_offer_exactly_the_names_checks_accept() {
    let analysis = project();
    let index = analysis.project_index().unwrap();
    let provider =
        LspSchemaValueProvider::from_project_index(analysis.bedrock.as_ref(), Some(&index));
    let catalog = CommandCatalog::bundled().unwrap();
    let offered = |reference, queries: &[_]| -> Vec<String> {
        provider
            .name_page(reference, queries, "", usize::MAX)
            .map(|page| page.options)
            .unwrap_or_default()
            .into_iter()
            .map(|option| option.value.as_str().unwrap_or("not a name").to_owned())
            .collect()
    };
    let sorted = |mut names: Vec<String>| {
        names.sort();
        names.dedup();
        names
    };
    for reference in catalog.schema_references() {
        let names = sorted(provider.schema_values(reference));
        assert_eq!(sorted(offered(Some(reference), &[])), names, "{reference}");
    }
    for queries in catalog.reference_queries() {
        let names = provider.reference_values(queries);
        assert_eq!(sorted(offered(None, queries)), names, "{queries:?}");
    }
}

#[test]
fn resolving_one_item_skips_the_spawn_egg_menu() {
    let entities: Vec<_> = (0..2000).map(|id| (
        format!("BP/entities/{id}.json"),
        format!(r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:mob_{id}"}},"components":{{}}}}}}"#),
    )).collect();
    let files: Vec<_> = entities
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect();
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(crate::tests::test_snapshot(ROOT, &files))
        .unwrap();
    let (items, _, origin) = menu(
        &mut analysis,
        "BP/functions/open.mcfunction",
        "give @s dia|",
    );
    let (index, item) = items
        .into_iter()
        .enumerate()
        .find(|(_, item)| item.label == "minecraft:diamond")
        .unwrap();
    let resolved = analysis.resolve_completion_item(&origin, index, item);
    assert_eq!(resolved.label, "minecraft:diamond");
    let catalog = CommandCatalog::bundled().unwrap();
    let reference = catalog
        .schema_references()
        .find(|r| r.ends_with("/item_identifiers"))
        .unwrap();
    let index = analysis.project_index().unwrap();
    for label in [
        "minecraft:diamond",
        "demo:mob_1999_spawn_egg",
        "demo:mob_19",
    ] {
        let page =
            LspSchemaValueProvider::from_project_index(analysis.bedrock.as_ref(), Some(&index))
                .with_only_name(Some(label))
                .name_page(Some(reference), &[], "dia", MENU_PAGE)
                .unwrap();
        assert!(!page.has_more);
        if label == "demo:mob_19" {
            assert!(page.options.is_empty());
        } else {
            assert_eq!(page.options.len(), 1);
            assert_eq!(page.options[0].value, label);
        }
    }
}
