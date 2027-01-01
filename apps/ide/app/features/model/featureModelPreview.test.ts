// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createStore, flush } from '@solidjs/signals'
import { Group } from '@salplabs/scene'
import { ModelSurface } from '@salplabs/model-viewer/scene'
import {
  copyParticlePreviewSettings,
  DEFAULT_PARTICLE_PREVIEW_SETTINGS
} from '@salplabs/editor-particle'
import { createLifetime } from '~/shared/owner'
import * as codec from '~/shared/image/imageCodec'
import { createParticleStageEntity } from '~/features/particle/runtime/particleStageEntity'
import { mountFeatureModelView } from './featureModelPreview'

afterEach(() => vi.restoreAllMocks())

const owner = {
  path: 'RP/entity/horse.json',
  kind: 'clientEntity',
  geometries: [{ identifier: 'geometry.horse', path: 'horse.geo.json' }],
  texturePaths: ['RP/textures/coat.png', 'RP/textures/markings.png'],
  animationIdentifiers: [],
  animationPaths: [],
  animationControllerPaths: [],
  renderControllerIdentifiers: ['controller.render.horse'],
  renderControllerPaths: ['horse.render.json'],
  unresolvedAnimationIdentifiers: [],
  unresolvedRenderControllerIdentifiers: []
}
const files: Record<string, unknown> = {
  [owner.path]: {
    'minecraft:client_entity': {
      description: {
        textures: { coat: 'textures/coat', markings: 'textures/markings' },
        materials: { default: 'entity_multitexture' },
        render_controllers: owner.renderControllerIdentifiers
      }
    }
  },
  'horse.render.json': {
    render_controllers: {
      'controller.render.horse': {
        materials: [{ '*': 'Material.default' }],
        arrays: { textures: { 'Array.skins': ['Texture.markings', 'Texture.coat'] } },
        textures: ['Texture.coat', 'Array.skins[query.variant]']
      }
    }
  },
  'horse.geo.json': {
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.horse', texture_width: 16, texture_height: 16 },
        bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
      }
    ]
  }
}
const context = {
  readText: async (path: string) => JSON.stringify(files[path]),
  parseJsonc: async (text: string) => JSON.parse(text),
  requestLightningFind: async () => [],
  readBytes: async (path: string) => {
    if (path !== owner.texturePaths[0]) throw new Error('Missing')
    return new Uint8Array([0])
  }
}
const decode = async () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }) as ImageData
const markings = [{ kind: 'texture', name: 'textures/markings' }]

it('names the missing overlay when the feature view opens with a valid base', async () => {
  vi.spyOn(ModelSurface.prototype, 'open').mockResolvedValue()
  const view = await mountFeatureModelView({
    canvas: document.createElement('canvas'),
    context,
    owner,
    decode
  })
  try {
    expect(view?.missing).toEqual(markings)
  } finally {
    view?.dispose()
  }
})

it('leaves a valid model to the picture when this device cannot draw it', async () => {
  vi.spyOn(ModelSurface.prototype, 'open').mockRejectedValue(new Error('No WebGL'))
  const canvas = document.createElement('canvas')
  expect(await mountFeatureModelView({ canvas, context, owner, decode })).toBeNull()
})

it('names an unbound overlay when the particle stage draws the entity', async () => {
  vi.spyOn(codec, 'decodeImageBytes').mockImplementation(decode)
  const entities = {
    requestLightningFind: context.requestLightningFind,
    requestModelAssets: async () => ({
      owners: [{ ...owner, texturePaths: owner.texturePaths.slice(0, 1) }]
    })
  }
  const stageContext = { ...context, entities } as never
  const [settings, setSettings] = createStore(
    copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS)
  )
  setSettings(draft => {
    draft.entity = { path: owner.path, identifier: 'demo:horse', locator: null }
  })
  const lifetime = createLifetime()
  try {
    const stage = lifetime.run(() =>
      createParticleStageEntity({ context: () => stageContext, settings })
    )!
    await vi.waitFor(() => expect(stage.shown()).toBe(owner.path))
    const scene = new Group()
    stage.follow(scene, 0)
    await vi.waitFor(() => expect(stage.missing()).toEqual(markings))
    setSettings(draft => {
      draft.queries.variant = 1
    })
    flush()
    stage.follow(scene, 0)
    await vi.waitFor(() => expect(stage.missing()).toEqual([]))
  } finally {
    lifetime.dispose()
  }
})
