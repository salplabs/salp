import { BoneColumns, RenderControllerRuntime } from './renderControllers'
import { rgba } from '../fixtures/rgba'
import { describe, expect, it } from 'vite-plus/test'
import { EntityRuntime, type EntityDefinition } from './entityRuntime'
import type { BedrockModelInstance } from '../scene/BedrockModelInstance'
import type { EntityTextureMaterial } from '../entityTextureMaterial'
import { Model, type GeometryPass } from '../Model'
import type { IBoneSchema, IGeoSchema, TVector } from '../Schema/Model'

const pig: EntityDefinition = {
  description: {
    materials: { default: 'pig', glow: 'entity_emissive_alpha', glass: 'entity_alphablend' },
    textures: { default: 'textures/entity/pig', baby: 'textures/entity/pig_baby' },
    render_controllers: ['controller.render.pig'],
    scripts: { pre_animation: ['variable.saddled = query.is_saddled;'] }
  },
  controllers: {},
  renderControllers: {
    'controller.render.pig': {
      arrays: { textures: { 'Array.skins': ['Texture.default', 'Texture.baby'] } },
      textures: ['Array.skins[query.is_baby]'],
      materials: [
        { '*': 'Material.default' },
        { 'eye*': 'Material.glow' },
        { eye_left: 'Material.glass' }
      ],
      part_visibility: [{ saddle: 'variable.saddled' }],
      color: { r: 'query.is_baby ? 0.5 : 1.0', g: 1, b: 1, a: 1 },
      overlay_color: { r: 0, g: 0, b: 1, a: 'query.is_charged * 0.25' },
      uv_anim: { offset: [0, 'query.is_charged * 0.5'], scale: [1, 'nonsense('] }
    }
  }
}

describe('render controllers at runtime', () => {
  it('follows the scenario frame by frame, in the scope the scripts set', () => {
    const runtime = new EntityRuntime(pig, { is_saddled: 0, is_baby: 0 })
    runtime.tick(0)
    const bones = ['body', 'saddle', 'eye_left', 'eye_right']
    expect(runtime.render(bones)).toMatchObject({
      hiddenBones: ['saddle'],
      texture: 'textures/entity/pig',
      material: 'pig',
      color: [1, 1, 1, 1],
      overlay: null,
      uvAnim: [0, 0, 1, 1]
    })
    runtime.setScenario({ is_saddled: 1, is_baby: 1, is_charged: 1 })
    runtime.tick(0.05)
    expect(runtime.render(bones)).toMatchObject({
      hiddenBones: [],
      texture: 'textures/entity/pig_baby',
      color: [0.5, 1, 1, 1],
      overlay: [0, 0, 1, 0.25],
      uvAnim: [0, 0.5, 1, 1]
    })
  })

  it('reads how a controller is lit', () => {
    const lit = (fields: Record<string, unknown>, values = {}) => {
      const runtime = new EntityRuntime(
        {
          description: { render_controllers: ['controller.render.lamp'] },
          controllers: {},
          renderControllers: { 'controller.render.lamp': fields }
        },
        values
      )
      runtime.tick(0)
      return runtime.render(['body']).lighting
    }
    expect(lit({})).toEqual({ ignore: false, multiplier: 1 })
    expect(
      lit(
        { ignore_lighting: true, light_color_multiplier: 'query.is_charged * 0.5' },
        { is_charged: 1 }
      )
    ).toEqual({ ignore: true, multiplier: 0.5 })
  })

  it('reuses draw columns without mutating retained snapshots or leaking prior rules', () => {
    const runtime = new EntityRuntime(pig, { is_saddled: 0 })
    runtime.tick(0)
    const columns = new BoneColumns(['eye_left', 'saddle', 'body'])
    const snapshot = runtime.render(columns.names)
    const { shown, materials } = columns
    runtime.draw(columns)
    expect([...shown]).toEqual([1, 0, 1])
    expect(materials).toEqual(['entity_alphablend', 'pig', 'pig'])
    runtime.setScenario({ is_saddled: 1 })
    runtime.tick(0.05)
    runtime.draw(columns)
    expect(columns.shown).toBe(shown)
    expect(columns.materials).toBe(materials)
    expect([...shown]).toEqual([1, 1, 1])
    expect(snapshot.hiddenBones).toEqual(['saddle'])
    const other = new BoneColumns(['body', 'saddle', 'eye_left'])
    runtime.draw(other)
    expect(other.materials).toEqual(['pig', 'pig', 'entity_alphablend'])
    expect(snapshot.boneMaterials.get('eye_left')).toBe('entity_alphablend')
  })

  it('lets a later material rule win for the bones it matches', () => {
    const runtime = new EntityRuntime(pig)
    expect([...runtime.render(['body', 'eye_left', 'eye_right']).boneMaterials]).toEqual([
      ['body', 'pig'],
      ['eye_left', 'entity_alphablend'],
      ['eye_right', 'entity_emissive_alpha']
    ])
  })

  it('lists every texture layer the body controller draws, bottom first', () => {
    const villager = new EntityRuntime(
      {
        description: {
          textures: {
            base: 'textures/entity/villager2/villager',
            plains: 'textures/entity/villager2/biomes/biome_plains',
            farmer: 'textures/entity/villager2/professions/farmer'
          },
          render_controllers: ['controller.render.villager_v2']
        },
        controllers: {},
        renderControllers: {
          'controller.render.villager_v2': {
            arrays: { textures: { 'Array.professions': ['Texture.farmer'] } },
            textures: [
              'Texture.base',
              'Texture.plains',
              'Array.professions[query.variant]',
              'Texture.missing'
            ]
          }
        }
      },
      { variant: 0 }
    )
    expect(villager.render([]).textures).toEqual([
      'textures/entity/villager2/villager',
      'textures/entity/villager2/biomes/biome_plains',
      'textures/entity/villager2/professions/farmer'
    ])
  })

  it('flashes a hurt entity red unless its controller names a hurt colour', () => {
    const runtime = new EntityRuntime(pig, { hurt_time: 1 })
    expect(runtime.render([]).overlay).toEqual([1, 0, 0, 0.5])
  })
})

class TestModel extends Model {
  protected override loadTexture() {
    const texture = rgba(16, 16, new Uint8Array(16 * 16 * 4).fill(255))
    return Promise.resolve(texture)
  }
}

describe('Model entity rendering', () => {
  it('hides parts beside the editor, blends per part and reports the picked texture', async () => {
    const model = new TestModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: ['body', 'saddle', 'eye_left'].map((name): IBoneSchema => ({
          name,
          cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }]
        }))
      },
      'pig.png'
    )
    await model.create()
    model.animator.setEntity({ definition: pig, clips: {} }, { is_saddled: 0 })
    const textures: string[][] = []
    model.setEntityRendering(true, texture => textures.push(texture))
    const visible = (bone: string) =>
      model.getRenderMeshes()[0]!.rig.isVisible(['body', 'saddle', 'eye_left'].indexOf(bone))
    expect(visible('saddle')).toBe(false)
    expect(textures).toEqual([['textures/entity/pig']])
    // The eye is drawn with the blend material; the body stays alpha-tested.
    expect(model.getDrawRanges().map(range => range.material.userData.entityBlendMode)).toEqual([
      'cutout',
      'blend'
    ])

    // The editor hides the body; the entity shows the saddle once saddled.
    model.hideBone('body')
    model.animator.setEntityScenario({ is_saddled: 1 })
    model.updateEntity()
    expect(visible('saddle')).toBe(true)
    expect(visible('body')).toBe(false)

    model.setEntityRendering(false)
    expect(visible('saddle')).toBe(true)
    expect(visible('body')).toBe(false)
    model.dispose()
  })
})

describe('Model texture layers', () => {
  const layered = (material: string): EntityDefinition => ({
    description: {
      materials: { default: material },
      textures: { coat: 'textures/coat', saddle: 'textures/saddle' },
      render_controllers: ['controller.render.layers']
    },
    controllers: {},
    renderControllers: {
      'controller.render.layers': {
        materials: [{ '*': 'Material.default' }],
        textures: ['Texture.coat', 'Texture.saddle']
      }
    }
  })

  it.each([
    ['entity_alphatest', ['textures/coat']],
    ['entity_multitexture', ['textures/coat', 'textures/saddle']]
  ])('reports only the layers %s samples', async (material, expected) => {
    const model = new TestModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
      },
      'coat.png'
    )
    await model.create()
    model.animator.setEntity({ definition: layered(material), clips: {} })
    const textures: string[][] = []
    model.setEntityRendering(true, texture => textures.push(texture))
    expect(textures).toEqual([expected])
    model.dispose()
  })
})

describe('render controller passes', () => {
  it('lists controllers drawing other geometries as passes with their textures and hidden parts', () => {
    const sheep = new EntityRuntime(
      {
        description: {
          geometry: { default: 'geometry.sheep.sheared', wool: 'geometry.sheep' },
          textures: {
            default: 'textures/entity/sheep/sheep',
            wool: 'textures/entity/sheep/sheep_wool'
          },
          materials: { default: 'sheep' },
          render_controllers: [
            'controller.render.sheep',
            { 'controller.render.sheep_wool': '!query.is_sheared' }
          ]
        },
        controllers: {},
        renderControllers: {
          'controller.render.sheep': {
            geometry: 'Geometry.default',
            textures: ['Texture.default']
          },
          'controller.render.sheep_wool': {
            geometry: 'Geometry.wool',
            textures: ['Texture.wool'],
            part_visibility: [{ head: 'query.is_baby' }]
          }
        }
      },
      { is_sheared: 0 }
    )
    const [wool] = sheep.render(['body']).passes
    expect(wool).toMatchObject({
      controller: 'controller.render.sheep_wool',
      geometry: 'geometry.sheep',
      textures: ['textures/entity/sheep/sheep_wool'],
      material: 'sheep'
    })
    expect(wool!.hiddenBones(['body', 'head'])).toEqual(['head'])
    sheep.setScenario({ is_sheared: 1 })
    expect(sheep.render(['body']).passes).toEqual([])
  })
})

describe('Model geometry passes', () => {
  class PassModel extends Model {
    disposedTextures: string[] = []
    protected override loadTexture(url: string) {
      if (url === 'missing.png') return Promise.reject(new Error('decode failed'))
      const texture = rgba(16, 16, new Uint8Array(16 * 16 * 4).fill(255))
      texture.dispose = () => {
        this.disposedTextures.push(url)
      }
      return Promise.resolve(texture)
    }
  }
  const cube = (name: string, pivot: TVector): IBoneSchema => ({
    name,
    pivot,
    cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }]
  })

  const wool = (): GeometryPass => ({
    controller: 'controller.render.wool',
    geometry: {
      description: { identifier: 'geometry.wool', texture_width: 16, texture_height: 16 },
      bones: [cube('body', [0, 0, 0]), cube('head', [0, 1, 0])]
    },
    textureUrls: ['wool.png'],
    material: null
  })
  const sheep = async () => {
    const model = new PassModel({ bones: [cube('body', [0, 0, 0])] }, 'sheep.png')
    await model.create()
    return model
  }
  const drawn = (model: Model) =>
    (
      model as unknown as {
        passes: Map<string, { instance: BedrockModelInstance; material: EntityTextureMaterial }>
      }
    ).passes.get('controller.render.wool')

  it.each(['remove', 'replace', 'dispose'])(
    'discards an outstanding pass load on %s',
    async action => {
      const model = await sheep()
      const loading = model.setGeometryPasses([wool()])
      if (action === 'dispose') model.dispose()
      else
        await model.setGeometryPasses(
          action === 'remove' ? [] : [{ ...wool(), textureUrls: ['next.png'] }]
        )
      await loading
      expect(model.disposedTextures).toContain('wool.png')
      expect(
        model.getGroup().children.filter(child => child.name === 'geometry.wool')
      ).toHaveLength(action === 'replace' ? 1 : 0)
      if (action !== 'dispose') model.dispose()
    }
  )

  it('does not use a decoded overlay as the base of a pass', async () => {
    const model = await sheep()
    await model.setGeometryPasses([{ ...wool(), textureUrls: ['missing.png', 'overlay.png'] }])
    expect(drawn(model)).toBeUndefined()
    expect(model.disposedTextures).toContain('overlay.png')
    model.dispose()
  })

  it('rebuilds changed geometry under the same identifier, including in-place edits', async () => {
    const model = await sheep()
    const pass = wool()
    await model.setGeometryPasses([pass])
    const first = drawn(model)!.instance
    await model.setGeometryPasses([wool()])
    expect(drawn(model)!.instance).toBe(first)
    pass.geometry.bones!.push({ name: 'tail' })
    await model.setGeometryPasses([pass])
    expect(drawn(model)!.instance.boneMap.has('tail')).toBe(true)
    model.dispose()
  })

  it('matches pass reuse to the geometry built across an asynchronous texture load', async () => {
    const model = await sheep()
    const pass = wool()
    const loading = model.setGeometryPasses([pass])
    pass.geometry.bones!.push({ name: 'tail' })
    await loading
    pass.geometry.bones!.pop()
    await model.setGeometryPasses([pass])
    expect(drawn(model)!.instance.boneMap.has('tail')).toBe(false)
    model.dispose()
  })

  it('applies visibility and lighting to a loaded pass before another tick', async () => {
    const model = await sheep()
    model.animator.setEntity({
      definition: {
        description: {
          geometry: { wool: 'geometry.wool' },
          render_controllers: ['controller.render.wool']
        },
        controllers: {},
        renderControllers: {
          'controller.render.wool': {
            geometry: 'Geometry.wool',
            part_visibility: [{ head: 'q.is_baby' }],
            ignore_lighting: true
          }
        }
      },
      clips: {}
    })
    model.setEntityRendering(true)
    await model.setGeometryPasses([wool()])
    const { instance, material } = drawn(model)!
    expect(instance.renderMeshes[0]!.rig.isVisible(1)).toBe(false)
    expect(Boolean(material.params[20]! & 1)).toBe(false)
    model.dispose()
  })

  const turning = (degrees: number) => ({
    definition: {
      description: { animations: { turn: 'animation.turn' }, scripts: { animate: ['turn'] } },
      controllers: {}
    },
    clips: {
      'animation.turn': {
        loop: true,
        bones: {
          body: { rotation: [`q.life_time * ${degrees}`, 0, 0] as [string, number, number] }
        }
      }
    }
  })

  it('rewinds linked pass bones with the body', async () => {
    const model = await sheep()
    await model.setGeometryPasses([wool()])
    model.animator.setEntity(turning(90))
    model.tick(0.1)
    model.tick(0.1)
    model.rewindTo(0.1)
    const body = model.getBoneMap().get('body')!
    expect(body.rotation.x).toBeCloseTo(-Math.PI / 20)
    expect(drawn(model)!.instance.boneMap.get('body')!.rotation.x).toBeCloseTo(body.rotation.x)
    model.dispose()
  })

  it('starts pose history over when the entity changes on the same bones', async () => {
    const model = await sheep()
    model.animator.setEntity(turning(90))
    model.tick(0.1)
    model.tick(0.1)
    model.animator.setEntity(turning(-90))
    model.tick(0.1)
    model.rewindTo(0.1)
    expect(model.getBoneMap().get('body')!.rotation.x).toBeCloseTo(Math.PI / 20)
    model.animator.setEntity(null)
    expect(model.isRewound).toBe(false)
    model.dispose()
  })

  it('poses a pass by the bones of the same names, moved from rest', async () => {
    const model = new PassModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [cube('body', [0, 0, 0])]
      },
      'sheep.png'
    )
    await model.create()
    await model.setGeometryPasses([
      {
        controller: 'controller.render.sheep_wool',
        geometry: {
          description: { identifier: 'geometry.sheep', texture_width: 16, texture_height: 16 },
          bones: [cube('BODY', [0, 2, 0])]
        },
        textureUrls: ['wool.png', 'wool_overlay.png'],
        material: 'entity_alphablend'
      }
    ])
    // Bedrock's X rotation is negated in the viewer's basis.
    model.animator.addAnimation('turn', {
      loop: true,
      bones: { body: { rotation: [(-0.5 * 180) / Math.PI, 0, 0] } }
    })
    model.animator.play('turn')
    model.tick(0.01)
    expect(model.getBoneMap().get('body')!.rotation.x).toBeCloseTo(0.5)
    const wool = model.getGroup().children.find(child => child.name === 'geometry.sheep')!
    const woolBody = wool.getObjectByName('#pivot.BODY')!
    expect(woolBody.rotation.x).toBeCloseTo(0.5)
    // The pass draws its upper texture layer over its bottom one.
    const woolMesh = wool.getObjectByName('#bedrock-model') as unknown as {
      material: EntityTextureMaterial[]
    }
    expect(woolMesh.material[0]!.params[21]).toBe(1)
    await model.setGeometryPasses([])
    expect(model.getGroup().children.some(child => child.name === 'geometry.sheep')).toBe(false)
    model.dispose()
  })

  it('rewinds the entity to an earlier moment of its trace and plays on', async () => {
    const model = new PassModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [cube('body', [0, 0, 0])]
      },
      'sheep.png'
    )
    await model.create()
    model.animator.setEntity({
      definition: {
        description: { animations: { turn: 'animation.turn' }, scripts: { animate: ['turn'] } },
        controllers: {}
      },
      clips: {
        'animation.turn': { loop: true, bones: { body: { rotation: ['q.life_time * 90', 0, 0] } } }
      }
    })
    for (let frame = 0; frame < 10; frame++) model.tick(0.1)
    const body = model.getBoneMap().get('body')!
    const now = body.rotation.x
    const trace = model.animator.getEntityRuntime()!.trace
    model.rewindTo(trace[2]!.time)
    const then = body.rotation.x
    expect(then).not.toBeCloseTo(now)
    model.tick(0.1)
    expect(body.rotation.x).toBe(then)
    model.rewindTo(null)
    model.tick(0.1)
    expect(body.rotation.x).not.toBe(then)
    model.dispose()
  })

  it('stands a pass beside the model at its offset', async () => {
    const model = new PassModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [cube('block', [0, 0, 0])]
      },
      'block.png'
    )
    await model.create()
    const block: IGeoSchema = {
      description: { identifier: 'geometry.block', texture_width: 16, texture_height: 16 },
      bones: [cube('block', [0, 0, 0])]
    }
    await model.setGeometryPasses([
      {
        controller: '#east',
        geometry: block,
        textureUrls: ['block.png'],
        material: null,
        offset: [16, 0, 0]
      },
      {
        controller: '#below',
        geometry: block,
        textureUrls: ['block.png'],
        material: null,
        offset: [0, -16, 0]
      }
    ])
    const copies = model.getGroup().children.filter(child => child.name === 'geometry.block')
    expect(copies.map(copy => copy.position.toArray())).toEqual([
      [16, 0, 0],
      [0, -16, 0]
    ])
    model.dispose()
  })

  it('maps a pass geometry without a texture size onto its own texture', async () => {
    const model = new PassModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [cube('body', [0, 0, 0])]
      },
      'body.png'
    )
    await model.create()
    // Legacy vanilla geometry (the player) declares no size; its skin decides.
    const legacy: IGeoSchema = {
      description: { identifier: 'geometry.humanoid.custom' },
      bones: [cube('body', [0, 0, 0])]
    }
    await model.setGeometryPasses([
      { controller: '#wearer', geometry: legacy, textureUrls: ['steve.png'], material: null }
    ])
    const passes = (
      model as unknown as { passes: Map<string, { instance: { data: { textureSize: number[] } } }> }
    ).passes
    expect(passes.get('#wearer')!.instance.data.textureSize).toEqual([16, 16])
    model.dispose()
  })
})

it('retains unconditional draw passes while reevaluating hurt and switching runtimes', () => {
  const query = { hurt_time: 0, is_on_fire: 0 }
  const create = (name: string) =>
    new RenderControllerRuntime(
      {
        render_controllers: ['main', 'trim'],
        textures: { default: name },
        geometry: { trim: 'extra' }
      },
      { main: {}, trim: { geometry: 'Geometry.trim' } },
      { query }
    )
  const a = create('first'),
    b = create('next')
  const columns = new BoneColumns(['head', 'body'])
  const first = a.draw(columns)
  const idle = a.draw(columns)
  expect(idle.passes).toBe(first.passes)
  query.hurt_time = 1
  expect(a.draw(columns).overlay).toEqual([1, 0, 0, 0.5])
  expect(idle.overlay).toBeNull()
  query.hurt_time = 0
  expect(a.draw(columns)).toBe(idle)
  expect(b.draw(columns).texture).toBe('next')
  expect(a.draw(columns).texture).toBe('first')
})
