use super::{
    tests::{invalid, valid},
    BedrockCatalog,
};
use serde_json::{json, Value};

#[test]
fn keyframe_pre_and_post_vectors_accept_molang_without_losing_vector_constraints() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |vector: Value| {
        json!({"format_version":"1.8.0","animations":{
            "animation.example": {"bones": {"root": {"rotation": {"0.5": {
                "pre": vector, "post": ["math.lerp(this, 1, 0.5)", 0, 0], "lerp_mode":"catmullrom"
            }}}}}
        }})
    };
    valid(
        &catalog,
        "clientAnimation",
        &document(json!([0, "variable.angle", 1])),
    );
    for vector in [
        json!([0, 1]),
        json!([0, 1, 2, 3]),
        json!([false, 0, 0]),
        json!([{}, 0, 0]),
    ] {
        invalid(&catalog, "clientAnimation", &document(vector));
    }
}

#[test]
fn legacy_interaction_particles_and_vibrations_match_vanilla_mooshroom() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |particle: Value| {
        json!({"format_version":"1.16.0","minecraft:entity":{
            "description":{"identifier":"minecraft:mooshroom"},"components":{
                "minecraft:interact":{"interactions":[{"particle_on_start":{"particle_type":particle},"vibration":"shear"}]}
            }
        }})
    };
    for particle in [
        json!("smoke"),
        json!("largeexplode"),
        json!("minecraft:basic_smoke_particle"),
    ] {
        valid(&catalog, "entity", &document(particle));
    }
    invalid(&catalog, "entity", &document(json!(false)));
}

#[test]
fn ui_namespace_is_not_validated_as_an_element_and_elements_stay_typed() {
    let catalog = BedrockCatalog::bundled().unwrap();
    valid(
        &catalog,
        "ui",
        &json!({"namespace":"example","root":{"type":"panel"}}),
    );
    invalid(&catalog, "ui", &json!({"namespace":false}));
    valid(
        &catalog,
        "ui",
        &json!({"$color": [1, 0, 0], "$enabled": false}),
    );
    valid(&catalog, "ui", &json!({"ui_defs": ["ui/example.json"]}));
    invalid(&catalog, "ui", &json!({"ui_defs": [false]}));
    invalid(&catalog, "ui", &json!({"namespace":"example","root":false}));
    invalid(
        &catalog,
        "ui",
        &json!({"namespace":"example","root":{"typo":true}}),
    );
}

#[test]
fn ui_runtime_bindings_and_collections_are_open_names_not_frozen_enums() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |name: Value| {
        json!({"namespace":"example","root":{
            "collection_name":"new_runtime_collection", "bindings":[{"binding_name":name}]
        }})
    };
    valid(&catalog, "ui", &document(json!("#wishlist_button_visible")));
    valid(&catalog, "ui", &document(json!("#gamerscore_value")));
    valid(&catalog, "ui", &document(json!("#item_id_aux")));
    invalid(&catalog, "ui", &document(json!(false)));
    invalid(&catalog, "ui", &document(json!("unprefixed_name")));
    valid(
        &catalog,
        "ui",
        &json!({"namespace":"example", "root":{"collection_name":"#enchant_buttons"}}),
    );
}

#[test]
fn two_component_recipe_version_selects_its_body_schema() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let mut document = json!({"format_version":"1.16","minecraft:recipe_shapeless":{
        "description":{"identifier":"example:recipe"}, "tags":["crafting_table"],
        "ingredients":[{"item":"minecraft:stone"}], "result":{"item":"minecraft:cobblestone"}
    }});
    valid(&catalog, "recipe", &document);
    document["minecraft:recipe_shapeless"]["ingredients"] = json!(false);
    invalid(&catalog, "recipe", &document);
}

#[test]
fn ui_navigation_spelling_and_spaced_pixel_sizes_match_vanilla() {
    let catalog = BedrockCatalog::bundled().unwrap();
    valid(
        &catalog,
        "ui",
        &json!({"namespace":"example","root":{
            "focus_navigation_mode_left":"none","size":["100% + 2 px", "50% - 1.5px"]
        }}),
    );
    invalid(
        &catalog,
        "ui",
        &json!({"namespace":"example","root":{"focus_nagivation_mode_left":"none"}}),
    );
    invalid(
        &catalog,
        "ui",
        &json!({"namespace":"example","root":{"size":["not_a_size",1]}}),
    );
}

#[test]
fn disc_emitters_face_an_axis_or_a_vector() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |normal: Value| {
        json!({"format_version":"1.10.0","particle_effect":{
            "description":{"identifier":"demo:spores","basic_render_parameters":{
                "material":"particles_alpha","texture":"textures/particle/particles"}},
            "components":{"minecraft:emitter_shape_disc":{"radius":0.9,"plane_normal":normal}}
        }})
    };
    for normal in [
        json!("x"),
        json!("y"),
        json!("z"),
        json!([0, "variable.up", 1]),
    ] {
        valid(&catalog, "particle", &document(normal));
    }
    for normal in [json!("up"), json!([0, 1]), json!(1)] {
        invalid(&catalog, "particle", &document(normal));
    }
}

#[test]
fn dialogue_raw_text_names_players_and_shows_scores() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |part: Value| {
        json!({"format_version":"1.17","minecraft:npc_dialogue":{"scenes":[{
            "scene_tag":"hello","text":{"rawtext":[{"text":"Go softly, "}, part]}
        }]}})
    };
    for part in [
        json!({"selector":"@initiator"}),
        json!({"score":{"name":"@initiator","objective":"depth"}}),
        json!({"translate":"demo.hello","with":["Lull"]}),
        json!({"translate":"demo.hello","with":{"rawtext":[{"selector":"@initiator"}]}}),
    ] {
        valid(&catalog, "dialogue", &document(part));
    }
    for part in [
        json!({"selector":1}),
        json!({"score":{"name":"@initiator"}}),
        json!({"unknown":"part"}),
    ] {
        invalid(&catalog, "dialogue", &document(part));
    }
}
