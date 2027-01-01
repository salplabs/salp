import {
  copyParticlePreviewSettings,
  DEFAULT_PARTICLE_PREVIEW_SETTINGS
} from '@salplabs/editor-particle'
import { parseParticleDocument } from '@salplabs/particle-renderer/core'
import { traceParticleEffect } from '@salplabs/particle-renderer'
import { createSignal, createStore, flush } from '@solidjs/signals'
import { Group, Vector3 } from '@salplabs/scene'
import { expect, it, vi } from 'vite-plus/test'
import { createLifetime } from '~/runtime/owner'
import { createParticleStageEntity, recordLocator } from './runtime/particleStageEntity'
import { createParticleStageRun } from './runtime/particleStageScene'

it('drives a query over effect time, the same on every run', async () => {
  const source = {
    particle_effect: {
      description: { identifier: 'test:driven', basic_render_parameters: {} },
      components: {
        'minecraft:emitter_rate_steady': {
          spawn_rate: 'query.ground_speed > 2 ? 30 : 0',
          max_particles: 100
        },
        'minecraft:emitter_lifetime_looping': { active_time: 4 },
        'minecraft:particle_lifetime_expression': { max_lifetime: 5 }
      }
    }
  }
  const settings = {
    ...copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
    tracks: {
      ground_speed: [
        [0, 0],
        [2, 4]
      ] as [number, number][]
    }
  }
  const trace = () => {
    const run = createParticleStageRun(settings)
    return traceParticleEffect({
      document: { path: 'driven.json', source },
      runtime: run.runtime,
      instance: run.instance(parseParticleDocument(source), new Group()),
      duration: 2
    })
  }
  const first = await trace()
  expect(first.alive[55]).toBe(0)
  expect(first.alive[90]).toBeGreaterThan(5)
  expect((await trace()).alive).toEqual(first.alive)
})

it('attaches to the locator of a moving entity, whatever order times are asked in', () => {
  const hand = new Group()
  let time = 0
  const settings = {
    ...copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
    parentMode: 'locator' as const,
    movement: 'walk' as const
  }
  const locator = recordLocator(
    {
      run: () => void (time = 0),
      tick: delta => void hand.position.set(0, (time += delta) * 16, 0),
      locator: () => hand
    },
    'hand',
    settings
  )
  const config = parseParticleDocument({
    particle_effect: {
      description: { identifier: 'test:hand', basic_render_parameters: {} },
      components: {}
    }
  })
  const at = (seconds: number) => {
    const anchor = new Group()
    createParticleStageRun(settings, locator).instance(config, anchor).beforeStep!(seconds)
    return anchor.getWorldPosition(new Vector3())
  }
  const later = at(1)
  expect(later.y).toBeCloseTo(16, 3)
  expect(at(0.5).y).toBeCloseTo(8, 3)
  // Walking carries the hand along with the entity.
  expect(at(0.5).distanceTo(at(0))).toBeGreaterThan(8)
  expect(at(1)).toEqual(later)
})

it('ends particles by the block they are in, once the scenario names one', async () => {
  const source = {
    particle_effect: {
      description: { identifier: 'test:bubble', basic_render_parameters: {} },
      components: {
        'minecraft:emitter_rate_instant': { num_particles: 3 },
        'minecraft:emitter_lifetime_once': { active_time: 1 },
        'minecraft:emitter_shape_point': { offset: [0, 1, 0] },
        'minecraft:particle_lifetime_expression': { max_lifetime: 5 },
        'minecraft:particle_expire_if_not_in_blocks': ['minecraft:water']
      }
    }
  }
  const alive = async (block: string | null) => {
    const run = createParticleStageRun({
      ...copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
      block
    })
    const trace = await traceParticleEffect({
      document: { path: 'bubble.json', source },
      runtime: run.runtime,
      instance: run.instance(parseParticleDocument(source), new Group()),
      duration: 1
    })
    return trace.alive.at(-1)
  }
  expect(await alive(null)).toBe(3)
  expect(await alive('minecraft:water')).toBe(3)
  expect(await alive('minecraft:air')).toBe(0)
})

it('loads the entity once, whichever locator is picked', async () => {
  const requestModelAssets = vi.fn(async () => ({ owners: [] }))
  const context = { entities: { requestModelAssets } } as never
  const [settings, setSettings] = createStore(
    copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS)
  )
  const pick = (locator: string) =>
    setSettings(draft => {
      draft.entity = { path: 'RP/entity/imp.json', identifier: 'demo:imp', locator }
    })
  const lifetime = createLifetime()
  const stage = lifetime.run(() => createParticleStageEntity({ context: () => context, settings }))!
  pick('hand')
  flush()
  await vi.waitFor(() => expect(stage.problem()).toMatch(/no model/))
  pick('head')
  flush()
  expect(requestModelAssets).toHaveBeenCalledTimes(1)
  lifetime.dispose()
})

it('names the geometry an entity lacks and looks again once files change', async () => {
  const owner = {
    path: 'RP/entity/imp.json',
    kind: 'clientEntity',
    geometries: [{ identifier: 'geometry.imp', path: null }],
    texturePaths: [],
    animationPaths: [],
    unresolvedAnimationIdentifiers: [],
    unresolvedRenderControllerIdentifiers: []
  }
  const requestModelAssets = vi.fn(async () => ({ owners: [owner] }))
  const [revision, setRevision] = createSignal(0)
  const context = { revision, entities: { requestModelAssets } } as never
  const [settings] = createStore({
    ...copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
    entity: { path: owner.path, identifier: 'demo:imp', locator: null }
  })
  const lifetime = createLifetime()
  const stage = lifetime.run(() =>
    createParticleStageEntity({ context: () => context, settings: settings as never })
  )!
  await vi.waitFor(() =>
    expect(stage.missing()).toEqual([{ kind: 'geometry', name: 'geometry.imp' }])
  )
  setRevision(1)
  await vi.waitFor(() => expect(requestModelAssets).toHaveBeenCalledTimes(2))
  lifetime.dispose()
})
