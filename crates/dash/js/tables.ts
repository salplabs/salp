// bridge.'s pack, file, command and Molang tables, from bridge-core/editor-packages.

type PackId = 'behaviorPack' | 'resourcePack' | 'skinPack' | 'worldTemplate'

export interface PackDefinition {
  id: string
  defaultPackPath: string
}

export interface FileDefinition {
  id: string
  /** How the file is stored; JSON if absent. */
  type?: string
  detect: {
    packType?: string | string[]
    /** Folders or files the type covers. Used before `matcher`. */
    scope?: string | string[]
    matcher?: string | string[]
    fileExtensions?: string[]
  }
  /** Format versions of the type that Minecraft does not know, and what to write instead. */
  formatVersionMap?: Record<string, string>
  meta?: { commandsUseSlash?: boolean; language?: string }
}

export const packTypes: PackDefinition[] = [
  { id: 'behaviorPack', defaultPackPath: 'BP' },
  { id: 'resourcePack', defaultPackPath: 'RP' },
  { id: 'skinPack', defaultPackPath: 'SP' },
  { id: 'worldTemplate', defaultPackPath: 'WT' }
]

function type(
  id: string,
  packType: PackId | PackId[] | undefined,
  scope: string | undefined,
  fileExtensions: string[] | undefined = ['.json'],
  rest: Partial<FileDefinition> & { matcher?: string | string[] } = {}
): FileDefinition {
  const { matcher, ...more } = rest
  return { id, detect: { packType, scope, matcher, fileExtensions }, ...more }
}

const SCRIPTS = ['.js', '.ts']

/** In order: the first match decides. */
export const fileTypes: FileDefinition[] = [
  type('aimAssistCategories', 'behaviorPack', 'aim_assist/categories/'),
  type('aimAssistPreset', 'behaviorPack', 'aim_assist/presets/'),
  type('animation', 'behaviorPack', 'animations/', ['.json'], { meta: { commandsUseSlash: true } }),
  type('animationController', 'behaviorPack', 'animation_controllers/', ['.json'], { meta: { commandsUseSlash: true } }),
  type('atmosphereSettings', 'resourcePack', 'atmospherics/'),
  type('attachable', 'resourcePack', 'attachables/'),
  type('biome', 'behaviorPack', 'biomes/'),
  type('biomesClient', 'resourcePack', 'biomes_client.json'),
  type('block', 'behaviorPack', 'blocks/', ['.json'], { formatVersionMap: { '1.18.30': '1.18.0', '1.18.20': '1.18.0', '1.18.10': '1.18.0' } }),
  type('customComponent', 'behaviorPack', 'components/block/', SCRIPTS, { type: 'text' }),
  type('blockCulling', 'resourcePack', 'block_culling/'),
  type('bridgeConfig', undefined, undefined, ['.json'], { matcher: ['config.json'] }),
  type('cameraPreset', 'behaviorPack', 'cameras/presets/'),
  type('clientAnimation', 'resourcePack', 'animations/'),
  type('clientAnimationController', 'resourcePack', 'animation_controllers/'),
  type('clientBiome', 'resourcePack', 'biomes/'),
  type('clientBlock', 'resourcePack', 'blocks.json'),
  type('clientEntity', 'resourcePack', 'entity/'),
  type('clientItem', 'resourcePack', 'items/'),
  type('clientLang', 'resourcePack', 'texts/', ['.lang'], { type: 'text' }),
  type('clientManifest', 'resourcePack', 'manifest.json'),
  type('clientSound', 'resourcePack', 'sounds.json'),
  type('colorGradingSettings', 'resourcePack', 'color_grading/'),
  type('craftingItemCatalog', 'behaviorPack', 'item_catalog/crafting_item_catalog.json'),
  type('cubemapSettings', 'resourcePack', 'cubemaps/'),
  type('customCommand', 'behaviorPack', 'commands/', SCRIPTS, { type: 'text' }),
  type('dialogue', 'behaviorPack', 'dialogue/', ['.json'], { meta: { commandsUseSlash: true } }),
  type('dimension', 'behaviorPack', 'dimensions/'),
  type('entity', 'behaviorPack', 'entities/'),
  type('customComponent', 'behaviorPack', 'components/entity/', SCRIPTS, { type: 'text' }),
  type('extensionManifest', undefined, undefined, ['.json'], { matcher: '.bridge/extensions/*/manifest.json' }),
  type('feature', 'behaviorPack', 'features/'),
  type('featureRule', 'behaviorPack', 'feature_rules/'),
  type('flipbookTexture', 'resourcePack', 'textures/flipbook_textures.json'),
  type('fog', 'resourcePack', 'fogs/', ['.json'], { formatVersionMap: { '1.16.200': '1.16.100', '1.16.210': '1.16.100', '1.16.220': '1.16.100', '1.17.0': '1.16.100', '1.17.10': '1.16.100', '1.17.20': '1.16.100', '1.17.30': '1.16.100', '1.17.40': '1.16.100', '1.18.10': '1.16.100', '1.18.20': '1.16.100', '1.18.30': '1.16.100', '1.19.0': '1.16.100', '1.19.10': '1.16.100', '1.19.20': '1.16.100', '1.19.30': '1.16.100', '1.19.40': '1.16.100' } }),
  type('function', 'behaviorPack', 'functions/', ['.mcfunction'], { type: 'text' }),
  type('functionTick', 'behaviorPack', 'functions/tick.json'),
  type('gameTest', 'behaviorPack', 'scripts/', SCRIPTS, { type: 'text' }),
  type('geometry', 'resourcePack', 'models/'),
  type('item', 'behaviorPack', 'items/', ['.json'], { formatVersionMap: { '1.19.0': '1.18.0', '1.18.30': '1.18.0', '1.18.20': '1.18.0', '1.18.10': '1.18.0' } }),
  type('customComponent', 'behaviorPack', 'components/item/', SCRIPTS, { type: 'text' }),
  type('itemTexture', 'resourcePack', 'textures/item_texture.json'),
  type('jigsawStructure', 'behaviorPack', 'worldgen/structures/'),
  type('lang', ['behaviorPack', 'skinPack'], 'texts/', ['.lang'], { type: 'text' }),
  type('langDef', ['behaviorPack', 'resourcePack', 'skinPack'], 'texts/languages.json'),
  type('volume', 'worldTemplate', 'volumes/'),
  type('lightingSettings', 'resourcePack', 'lighting/'),
  type('pointLightSettings', 'resourcePack', 'local_lighting/local_lighting.json'),
  type('lootTable', 'behaviorPack', 'loot_tables/'),
  type('manifest', 'behaviorPack', 'manifest.json'),
  type('material', 'resourcePack', 'materials/', ['.material'], { meta: { language: 'json' } }),
  type('mcstructure', 'behaviorPack', 'structures/', ['.mcstructure'], { type: 'nbt' }),
  type('molang', ['behaviorPack', 'resourcePack'], 'molang/', ['.molang'], { type: 'text' }),
  type('molangAstScript', 'behaviorPack', 'scripts/molang/', SCRIPTS, { type: 'text' }),
  type('musicDefinition', 'resourcePack', 'sounds/music_definitions.json'),
  type('particle', 'resourcePack', 'particles/'),
  type('pbrFallbackSettings', 'resourcePack', 'pbr/global.json'),
  type('pointLightSettings', 'resourcePack', 'point_lights/global.json'),
  type('presetManifest', undefined, undefined, ['.json'], { matcher: '.bridge/extensions/*/presets/*/manifest.json' }),
  type('processorList', 'behaviorPack', 'worldgen/processors/'),
  type('recipe', 'behaviorPack', 'recipes/'),
  type('renderController', 'resourcePack', 'render_controllers/'),
  type('shadowSettings', 'resourcePack', 'shadows/global.json'),
  type('skinManifest', 'skinPack', 'manifest.json'),
  type('skins', 'skinPack', 'skins.json'),
  type('sound', 'resourcePack', 'sounds/', ['.ogg', '.fsb', '.mp3']),
  type('soundDefinition', 'resourcePack', 'sounds/sound_definitions.json'),
  type('spawnRule', 'behaviorPack', 'spawn_rules/'),
  type('splashes', 'resourcePack', 'splashes.json'),
  type('structureSet', 'behaviorPack', 'worldgen/structure_sets/'),
  type('templatePool', 'behaviorPack', 'worldgen/template_pools/'),
  type('terrainTexture', 'resourcePack', 'textures/terrain_texture.json'),
  type('texture', 'resourcePack', 'textures/', ['.png', '.jpeg', '.jpg', '.tga']),
  type('textureSet', 'resourcePack', undefined, ['.json'], { matcher: ['textures/blocks/**/*', 'textures/blocks/*'] }),
  type('theme', undefined, undefined, ['.json'], { matcher: '.bridge/extensions/*/themes/*.json' }),
  type('tradeTable', 'behaviorPack', 'trading/'),
  type('ui', 'resourcePack', 'ui/'),
  type('volume', 'behaviorPack', 'volumes/'),
  type('voxelShape', 'behaviorPack', 'shapes/'),
  type('waterSettings', 'resourcePack', 'water/'),
  type('worldManifest', 'worldTemplate', 'manifest.json'),
  type('generatorScript', ['behaviorPack', 'resourcePack', 'skinPack', 'worldTemplate'], undefined, SCRIPTS, { type: 'text', matcher: ['**/*', '!scripts/**/*', '!scripts/*', '!components/**/*', '!components/*', '!commands/**/*', '!commands/*', '!preprocessor_scripts/**/*', '!preprocessor_scripts/*'] })
]

/** Where JSON files hold commands, by file type. */
export const commandLocations: Record<string, string[]> = {
	"animation": ["animations/*/timeline/*"],
	"animationController": [
		"animation_controllers/*/states/*/on_entry",
		"animation_controllers/*/states/*/on_exit"
	],
	"block": ["minecraft:block/events/**/run_command/command"],
	"entity": ["minecraft:entity/events/**/run_command/command"],
	"item": ["minecraft:item/events/**/run_command/command"],
	"dialogue": [
		"minecraft:npc_dialogue/scenes/*/on_open_commands",
		"minecraft:npc_dialogue/scenes/*/on_close_commands",
		"minecraft:npc_dialogue/scenes/*/buttons/*/commands"
	]
}

/** Where JSON files hold Molang, by file type. */
export const molangLocations: Record<string, string[]> = {
	"animationController": [
		"animation_controllers/*/states/*/transitions/*/*",
		"animation_controllers/*/states/*/on_entry/*",
		"animation_controllers/*/states/*/on_exit/*"
	],
	"biome": [
		"minecraft:biome/components/minecraft:forced_features/*/*/iterations"
	],
	"entity": [
		"minecraft:entity/permutations/*/condition",
		"minecraft:entity/events/*/**/set_actor_property/*",
		"minecraft:entity/description/scripts/animate/*/*",
		"minecraft:entity/components/minecraft:behavior.eat_block/success_chance",
		"minecraft:entity/component_groups/*/minecraft:behavior.eat_block/success_chance",
		"minecraft:entity/components/minecraft:experience_reward/on_bred",
		"minecraft:entity/component_groups/*/minecraft:experience_reward/on_bred",
		"minecraft:entity/components/minecraft:experience_reward/on_death",
		"minecraft:entity/component_groups/*/minecraft:experience_reward/on_death",
		"minecraft:entity/components/minecraft:projectile/on_hit/impact_damage/filter",
		"minecraft:entity/component_groups/*/minecraft:projectile/on_hit/impact_damage/filter",
		"minecraft:entity/components/minecraft:rideable/seats/*/rotate_rider_by",
		"minecraft:entity/component_groups/*/minecraft:rideable/seats/*/rotate_rider_by",
		"minecraft:entity/components/minecraft:rideable/seats/rotate_rider_by",
		"minecraft:entity/component_groups/*/minecraft:rideable/seats/rotate_rider_by",
		"minecraft:entity/components/minecraft:ambient_sound_interval/event_names/*/condition",
		"minecraft:entity/component_groups/*/minecraft:ambient_sound_interval/event_names/*/condition",
		"minecraft:entity/components/minecraft:anger_level/on_increase_sounds/*/condition",
		"minecraft:entity/component_groups/*/minecraft:anger_level/on_increase_sounds/*/condition",
		"minecraft:entity/components/minecraft:heartbeat/interval",
		"minecraft:entity/component_groups/*/minecraft:heartbeat/interval"
	],
	"block": [
		"minecraft:block/events/*/set_block_property/*",
		"minecraft:block/permutations/*/components/**/condition",
		"minecraft:block/components/**/condition",
		"minecraft:block/events/**/sequence/*/condition"
	],
	"item": [
		"minecraft:item/components/minecraft:repairable/repair_items/*/repair_amount",
		"minecraft:item/components/minecraft:icon/frame",
		"minecraft:item/components/**/condition",
		"minecraft:item/events/**/sequence/*/condition"
	],
	"feature": [
		"minecraft:growing_plant_feature/height_distribution/*/*",
		"minecraft:growing_plant_feature/age"
	],
	"recipe": ["*/result/data", "*/result/*/data"],

	"clientAnimation": [
		"animations/*/anim_time_update",
		"animations/*/bones/*/rotation/*",
		"animations/*/bones/*/rotation/*/*",
		"animations/*/bones/*/scale/*",
		"animations/*/bones/*/scale/*/*",
		"animations/*/bones/*/position/*",
		"animations/*/bones/*/position/*/*",
		"animations/*/timeline/*"
	],
	"clientAnimationController": [
		"animation_controllers/*/states/*/animations/*/*",
		"animation_controllers/*/states/*/transitions/*/*",
		"animation_controllers/*/states/*/on_entry/*",
		"animation_controllers/*/states/*/on_exit/*",
		"animation_controllers/*/states/*/parameters/*",
		"animation_controllers/*/states/*/variables/*/input"
	],
	"renderController": [
		"render_controllers/*/uv_anim/offset/*",
		"render_controllers/*/uv_anim/scale/*",
		"render_controllers/*/geometry",
		"render_controllers/*/part_visibility/*",
		"render_controllers/*/materials/*/*",
		"render_controllers/*/textures/*",
		"render_controllers/*/color/*",
		"render_controllers/*/overlay_color/*",
		"render_controllers/*/is_hurt_color/*",
		"render_controllers/*/on_fire_color/*"
	],
	"clientEntity": [
		"minecraft:client_entity/description/scripts/animate/*/*",
		"minecraft:client_entity/description/render_controllers/*/*"
	],
	"particle": [
		"particle_effect/curves/*/input",
		"particle_effect/curves/*/horizontal_range",
		"particle_effect/events/*/particle_effect/pre_effect_expression",
		"particle_effect/components/minecraft:emitter_initialization/creation_expression",
		"particle_effect/components/minecraft:emitter_initialization/per_update_expression",
		"particle_effect/components/minecraft:emitter_rate_instant/num_particles",
		"particle_effect/components/minecraft:emitter_rate_steady/spawn_rate",
		"particle_effect/components/minecraft:emitter_rate_steady/max_particles",
		"particle_effect/components/minecraft:emitter_rate_manual/max_particles",
		"particle_effect/components/minecraft:emitter_lifetime_looping/active_time",
		"particle_effect/components/minecraft:emitter_lifetime_looping/sleep_time",
		"particle_effect/components/minecraft:emitter_lifetime_once/active_time",
		"particle_effect/components/minecraft:emitter_lifetime_expression/activation_expression",
		"particle_effect/components/minecraft:emitter_lifetime_expression/expiration_expression",
		"particle_effect/components/minecraft:emitter_shape_point/offset/*",
		"particle_effect/components/minecraft:emitter_shape_point/direction/*",
		"particle_effect/components/minecraft:emitter_shape_sphere/radius",
		"particle_effect/components/minecraft:emitter_shape_sphere/offset/*",
		"particle_effect/components/minecraft:emitter_shape_sphere/direction/*",
		"particle_effect/components/minecraft:emitter_shape_box/half_dimensions/*",
		"particle_effect/components/minecraft:emitter_shape_box/offset/*",
		"particle_effect/components/minecraft:emitter_shape_box/direction/*",
		"particle_effect/components/minecraft:emitter_shape_custom/offset/*",
		"particle_effect/components/minecraft:emitter_shape_custom/direction/*",
		"particle_effect/components/minecraft:emitter_shape_entity_aabb/direction/*",
		"particle_effect/components/minecraft:emitter_shape_disc/radius",
		"particle_effect/components/minecraft:emitter_shape_disc/offset/*",
		"particle_effect/components/minecraft:emitter_shape_disc/direction/*",
		"particle_effect/components/minecraft:particle_initial_spin/rotation",
		"particle_effect/components/minecraft:particle_initial_spin/rotation_rate",
		"particle_effect/components/minecraft:particle_initial_speed",
		"particle_effect/components/minecraft:particle_initial_speed/*",
		"particle_effect/components/minecraft:particle_motion_dynamic/linear_acceleration/*",
		"particle_effect/components/minecraft:particle_motion_dynamic/linear_drag_coefficient",
		"particle_effect/components/minecraft:particle_motion_dynamic/rotation_acceleration",
		"particle_effect/components/minecraft:particle_motion_dynamic/rotation_drag_coefficient",
		"particle_effect/components/minecraft:particle_motion_parametric/relative_position/*",
		"particle_effect/components/minecraft:particle_motion_parametric/direction/*",
		"particle_effect/components/minecraft:particle_motion_parametric/rotation",
		"particle_effect/components/minecraft:particle_motion_collision/enabled",
		"particle_effect/components/minecraft:particle_appearance_billboard/size/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/direction/custom_direction/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/uv/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/uv_size/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/flipbook/base_UV/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/flipbook/max_frame",
		"particle_effect/components/minecraft:particle_appearance_tinting/color/gradient/*/*",
		"particle_effect/components/minecraft:particle_appearance_tinting/color/interpolant",
		"particle_effect/components/minecraft:particle_lifetime_expression/expiration_expression",
		"particle_effect/components/minecraft:particle_lifetime_expression/max_lifetime",
		"particle_effect/components/minecraft:particle_initialization/per_update_expression",
		"particle_effect/components/minecraft:particle_initialization/per_render_expression"
	],
	"geometry": ["minecraft:geometry/bones/*/binding", "minecraft:geometry/*/bones/*/binding"]
}
