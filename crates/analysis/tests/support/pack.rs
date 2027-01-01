//! One mixed pack for cold discovery, watcher updates and standalone lint.
pub const HOUSE: &str = "BP/structures/demo/house.mcstructure";
pub const ROAD: &str = "BP/structures/demo/road.mcstructure";
pub const TOWN: &str = "BP/worldgen/structures/town.json";
pub fn project() -> Vec<(&'static str, Vec<u8>)> {
    // Little-endian NBT with one jigsaw block pointing to demo:street.
    let house = concat!(
        "\x0a\0\0\x0a\x09\0structure\x0a\x07\0palette\x0a\x07\0default",
        "\x0a\x13\0block_position_data\x0a\x01\x000\x0a\x11\0block_entity_data",
        "\x08\x02\0id\x0b\0JigsawBlock\x08\x0b\0target_pool\x0b\0demo:street",
        "\0\0\0\0\0\0\0"
    )
    .as_bytes();
    let pool = |id: &str, location: &str| {
        serde_json::json!({"format_version":"1.21.20","minecraft:template_pool":{
            "description":{"identifier":id},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":location},"weight":1}]}}).to_string().into_bytes()
    };
    vec![
            ("config.json",br#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"gem","include":["BP/**/*.gem"]}]}}}"#.to_vec()),
            (TOWN,br#"{"format_version":"1.21.20","minecraft:jigsaw":{"description":{"identifier":"demo:town"},"start_pool":"demo:start"}}"#.to_vec()),
            ("BP/worldgen/template_pools/start.json",pool("demo:start","demo:house")),
            ("BP/worldgen/template_pools/street.json",pool("demo:street","demo:road")),
            (HOUSE,house.to_vec()),(ROAD,vec![255]),
            ("BP/ruby.gem",b"ruby".to_vec()),
            ("BP/ruby.png",vec![255,0,1]),
            ("BP/ignored.zip",vec![255]),
        ]
}
