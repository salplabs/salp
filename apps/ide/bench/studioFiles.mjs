import { crc32, deflateSync } from 'node:zlib'

/** Small files for each studio, `[path, content]`. The content is JSON or a `Buffer`. */
export const studioFiles = () => [
  ['RP/textures/studio_texture.png', texture(64)],
  ['BP/structures/studio_structure.mcstructure', structure([16, 8, 16])],
  ['RP/models/entity/studio_model.geo.json', model(12)],
  ['RP/entity/studio_model.entity.json', clientEntity],
  ['RP/animations/studio_model.animation.json', animation(12)],
  ['RP/particles/studio_particle.json', particle],
  ['BP/dialogue/studio_dialogue.json', dialogue(6)],
  ['BP/recipes/studio_form.json', recipe]
]

/** Which editor opens a file, as saved by the settings. Everything else opens as text. */
export const studioEditors = { recipe: 'json-form' }

function texture(size) {
  const row = size * 4 + 1
  const pixels = Buffer.alloc(row * size)
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) pixels.set([x * 3, y * 3, (x ^ y) * 4, 255], y * row + 1 + x * 4)
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const result = Buffer.alloc(body.length + 8)
    result.writeUInt32BE(data.length)
    result.set(body, 4)
    result.writeUInt32BE(crc32(body), body.length + 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header.set([8, 6], 8)
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** The binary format of structures: numbers become ints, arrays lists and objects compounds. */
function nbt(value) {
  const int = number => {
    const bytes = Buffer.alloc(4)
    bytes.writeInt32LE(number)
    return bytes
  }
  const text = string => {
    const length = Buffer.alloc(2)
    length.writeUInt16LE(Buffer.byteLength(string))
    return Buffer.concat([length, Buffer.from(string)])
  }
  const typeOf = item =>
    typeof item === 'number' ? 3 : typeof item === 'string' ? 8 : Array.isArray(item) ? 9 : 10
  const payload = item => {
    const type = typeOf(item)
    if (type === 3) return int(item)
    if (type === 8) return text(item)
    if (type === 9)
      return Buffer.concat([
        Buffer.from([item.length ? typeOf(item[0]) : 0]),
        int(item.length),
        ...item.map(payload)
      ])
    return Buffer.concat([
      ...Object.entries(item).flatMap(([key, child]) => [
        Buffer.from([typeOf(child)]),
        text(key),
        payload(child)
      ]),
      Buffer.from([0])
    ])
  }
  return Buffer.concat([Buffer.from([10]), text(''), payload(value)])
}

function structure([width, height, depth]) {
  const names = ['air', 'stone', 'dirt', 'oak_planks', 'glass', 'gold_block']
  const blocks = []
  for (let x = 0; x < width; x++)
    for (let y = 0; y < height; y++)
      for (let z = 0; z < depth; z++) blocks.push(y > 1 + ((x + z) % 5) ? 0 : 1 + ((x * y + z) % 5))
  return nbt({
    format_version: 1,
    size: [width, height, depth],
    structure: {
      block_indices: [blocks, blocks.map(() => -1)],
      entities: [],
      palette: {
        default: {
          block_palette: names.map(name => ({
            name: `minecraft:${name}`,
            states: {},
            version: 18_163_713
          })),
          block_position_data: {}
        }
      }
    },
    structure_world_origin: [0, 0, 0]
  })
}

const bone = index => `part_${index}`

const model = bones => ({
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: {
        identifier: 'geometry.studio_model',
        texture_width: 64,
        texture_height: 64,
        visible_bounds_width: 3,
        visible_bounds_height: 3,
        visible_bounds_offset: [0, 1, 0]
      },
      bones: Array.from({ length: bones }, (_, index) => ({
        name: bone(index),
        ...(index && { parent: bone((index - 1) >> 1) }),
        pivot: [0, index * 2, 0],
        cubes: [0, 1].map(side => ({
          origin: [side * 4 - 4, index * 2, -2],
          size: [4, 2, 4],
          uv: [side * 16, (index % 8) * 6]
        }))
      }))
    }
  ]
})

const clientEntity = {
  format_version: '1.10.0',
  'minecraft:client_entity': {
    description: {
      identifier: 'bench:studio_model',
      materials: { default: 'entity_alphatest' },
      textures: { default: 'textures/studio_texture' },
      geometry: { default: 'geometry.studio_model' },
      animations: { walk: 'animation.studio_model.walk' },
      scripts: { animate: ['walk'] },
      render_controllers: ['controller.render.default']
    }
  }
}

const animation = bones => ({
  format_version: '1.8.0',
  animations: {
    'animation.studio_model.walk': {
      loop: true,
      animation_length: 2,
      bones: Object.fromEntries(
        Array.from({ length: bones }, (_, index) => [
          bone(index),
          { rotation: { '0.0': [0, 0, 0], '1.0': [index * 3, 0, 0], '2.0': [0, 0, 0] } }
        ])
      )
    }
  }
})

const particle = {
  format_version: '1.10.0',
  particle_effect: {
    description: {
      identifier: 'bench:studio_particle',
      basic_render_parameters: {
        material: 'particles_alpha',
        texture: 'textures/studio_texture'
      }
    },
    curves: {
      'variable.size': {
        type: 'catmull_rom',
        input: 'variable.particle_age',
        horizontal_range: 'variable.particle_lifetime',
        nodes: [0, 0.5, 1, 0.6, 0]
      }
    },
    components: {
      'minecraft:emitter_rate_steady': { spawn_rate: 20, max_particles: 60 },
      'minecraft:emitter_lifetime_looping': { active_time: 2, sleep_time: 0.5 },
      'minecraft:emitter_shape_sphere': { radius: 0.5, direction: 'outwards' },
      'minecraft:particle_lifetime_expression': { max_lifetime: 1.5 },
      'minecraft:particle_initial_speed': 1.5,
      'minecraft:particle_motion_dynamic': {
        linear_acceleration: [0, -2, 0],
        linear_drag_coefficient: 0.4
      },
      'minecraft:particle_appearance_billboard': {
        size: ['variable.size * 0.2', 'variable.size * 0.2'],
        facing_camera_mode: 'rotate_xyz',
        uv: { texture_width: 64, texture_height: 64, uv: [0, 0], uv_size: [16, 16] }
      },
      'minecraft:particle_appearance_tinting': {
        color: {
          interpolant: 'variable.particle_age / variable.particle_lifetime',
          gradient: { '0.0': '#FFFFD040', 0.5: '#FFFF6020', '1.0': '#00401010' }
        }
      }
    }
  }
}

const dialogue = scenes => ({
  format_version: '1.17.0',
  'minecraft:npc_dialogue': {
    scenes: Array.from({ length: scenes }, (_, index) => ({
      scene_tag: `scene_${index}`,
      npc_name: 'Studio',
      text: `This is what the villager says in scene ${index}.`,
      buttons: [1, 2].map(step => ({
        name: `Go to scene ${(index + step) % scenes}`,
        commands: [`/dialogue open @s @initiator scene_${(index + step) % scenes}`]
      }))
    }))
  }
})

const recipe = {
  format_version: '1.21.0',
  'minecraft:recipe_shaped': {
    description: { identifier: 'bench:studio_form' },
    tags: ['crafting_table'],
    pattern: ['AAA', 'ABA', 'AAA'],
    key: { A: { item: 'minecraft:stone' }, B: { item: 'minecraft:diamond' } },
    unlock: [{ item: 'minecraft:diamond' }],
    result: { item: 'minecraft:gold_block', count: 2 }
  }
}
