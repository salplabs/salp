import { describe, expect, it, vi } from 'vitest'
import type { AssetChangeListener } from '@salpland/asset-source'
import { ParticleRuntime } from '@salpland/particle-renderer'
import type { AnimationSoundPlayer } from './animationSounds'
import { createEntityEffectSet, type EntityEffectSetContext } from './entityEffectSet'

const particle = (identifier: string) => ({
  particle_effect: { description: { identifier }, components: {} }
})

function project() {
  const files: Record<string, unknown> = {
    'RP/entity/blaze.json': {
      'minecraft:client_entity': {
        description: {
          identifier: 'test:blaze',
          particle_effects: { smoke: 'test:smoke', flame: 'test:flame' },
          sound_effects: { roar: 'mob.blaze.roar' }
        }
      }
    },
    'RP/entity/other.json': {
      'minecraft:client_entity': {
        description: { identifier: 'test:other', particle_effects: { smoke: 'test:flame' } }
      }
    },
    'RP/particles/smoke.json': particle('test:smoke'),
    'RP/particles/flame.json': particle('test:flame'),
    'RP/sounds/sound_definitions.json': {
      sound_definitions: { 'mob.blaze.roar': { sounds: ['sounds/mob/blaze/roar'] } }
    }
  }
  const listeners = new Set<AssetChangeListener>()
  const requestLightningFind = vi.fn(
    async (params: { fileType: string; matches: string[] }): Promise<string[]> => {
      if (params.fileType !== 'particle') return []
      const name = params.matches.find(match => match.startsWith('test:'))?.slice(5)
      return name && `RP/particles/${name}.json` in files ? [`RP/particles/${name}.json`] : []
    }
  )
  const context = {
    readText: async (path: string) => {
      if (!(path in files)) throw new Error(`missing ${path}`)
      return JSON.stringify(files[path])
    },
    readBytes: async () => new Uint8Array(),
    parseJsonc: async (text: string) => JSON.parse(text),
    listFiles: async () => [...Object.keys(files), 'RP/sounds/mob/blaze/roar.ogg'],
    requestLightningFind,
    subscribeAssetChanges: (listener: AssetChangeListener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  } as unknown as EntityEffectSetContext
  const change = (path: string, kind: 'particle' | 'unknown', content?: unknown) => {
    for (const listener of listeners) listener({ path, kind, revision: 1, content })
  }
  const particleLookups = () =>
    requestLightningFind.mock.calls
      .map(([params]) => params)
      .filter(params => params.fileType === 'particle')
      .map(params => params.matches[0])
  return { files, context, listeners, change, requestLightningFind, particleLookups }
}

const blaze = { paths: ['RP/entity/blaze.json'], seed: 'RP/entity/blaze.json' }

type Layer = 'editor' | 'entity'
type Parts = { runtime?: ParticleRuntime; player?: AnimationSoundPlayer }

function viewer() {
  const setEffectLayer = vi.fn((_layer: Layer, _parts: Parts) => true)
  const clearEffectLayer = vi.fn((_layer: Layer, _parts: Parts) => ({
    runtime: true,
    player: true
  }))
  /** The parts set for `layer`, in order. */
  const set = (layer: Layer) =>
    setEffectLayer.mock.calls.filter(([each]) => each === layer).map(([, parts]) => parts)
  const cleared = (layer: Layer) =>
    clearEffectLayer.mock.calls.filter(([each]) => each === layer).map(([, parts]) => parts)
  return {
    set,
    cleared,
    runtimes: () => ({ editor: set('editor')[0]?.runtime, entity: set('entity')[0]?.runtime }),
    setParticleEffects: vi.fn(),
    particleEffectsLoaded: vi.fn(),
    setEffectLayer,
    clearEffectLayer
  }
}

describe('createEntityEffectSet', () => {
  it("loads what the entity fires through its owner's short names into a Play layer", async () => {
    const { context } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    set.attach(target, 'entity')
    await set.require('entity', { particles: ['smoke'], sounds: ['roar'] })

    expect(set.particles.get('smoke')).toMatchObject({ path: 'RP/particles/smoke.json' })
    // The identifier a document declares finds it too.
    expect(set.particles.get('test:smoke')).toBe(set.particles.get('smoke'))
    expect([...set.sounds.keys()]).toEqual(['roar'])
    expect(target.setParticleEffects).toHaveBeenCalledWith(set.particles)
    expect(target.runtimes().entity).toBeInstanceOf(ParticleRuntime)
    expect(target.particleEffectsLoaded).toHaveBeenCalledWith(['smoke'])
    expect(target.set('editor')).toEqual([])
    set.dispose()
  })

  it('gives a layer its runtime with the first particle, before its states start theirs', async () => {
    const { context } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    set.attach(target, 'entity')
    await set.require('entity', { particles: [], sounds: ['roar'] })
    expect(target.set('entity')).toEqual([{ player: expect.any(Object) }])

    await set.require('entity', { particles: ['smoke'], sounds: ['roar'] })
    const [, added] = target.set('entity')
    expect(added).toEqual({ runtime: expect.any(ParticleRuntime) })
    const [, attached] = target.setEffectLayer.mock.invocationCallOrder
    expect(attached).toBeLessThan(target.particleEffectsLoaded.mock.invocationCallOrder[0]!)

    // Another particle needs no other runtime.
    await set.require('entity', { particles: ['smoke', 'flame'], sounds: ['roar'] })
    expect(target.set('entity')).toHaveLength(2)
    set.detachViewer(target)
    expect(target.cleared('entity')).toEqual([{ ...added, player: expect.any(Object) }])
    set.dispose()
  })

  it("keeps an unsaved clip's names beside the entity's and resolves only names that changed", async () => {
    const { context, particleLookups } = project()
    const set = createEntityEffectSet(context)
    void set.setOwners('entity', blaze)
    await set.require('entity', { particles: ['smoke'], sounds: [] })
    // A clip only the open document has, which nothing in the entity reaches yet.
    await set.require('document', { particles: ['flame'], sounds: [] })
    expect(particleLookups()).toEqual(['test:smoke', 'test:flame'])
    expect(set.particles.get('flame')).toMatchObject({ path: 'RP/particles/flame.json' })

    // A document reload with the same names resolves nothing again.
    await set.require('document', { particles: ['flame'], sounds: [] })
    expect(particleLookups()).toHaveLength(2)

    // Names no source needs any more are dropped; the entity's stay.
    await set.require('document', { particles: [], sounds: [] })
    expect(set.particles.has('flame')).toBe(false)
    expect(set.particles.has('smoke')).toBe(true)
    set.dispose()
  })

  it('resolves every name again when the owner changes, and reports what resolved to nothing', async () => {
    const { context } = project()
    const set = createEntityEffectSet(context)
    void set.setOwners('document', blaze)
    await set.require('document', { particles: ['smoke', 'ghost'], sounds: ['roar'] })
    expect(set.unresolved()).toEqual({ particles: ['ghost'], sounds: [] })
    expect(set.unresolved({ particles: ['smoke'], sounds: [] })).toEqual({
      particles: [],
      sounds: []
    })

    // The entity's owner wins over the document's.
    await set.setOwners('entity', { paths: ['RP/entity/other.json'] })
    expect(set.hasEntityOwner()).toBe(true)
    expect(set.particles.get('smoke')).toMatchObject({ path: 'RP/particles/flame.json' })
    expect(set.unresolved().sounds).toEqual(['roar'])
    set.dispose()
  })

  it("re-resolves when the owner's file changes", async () => {
    const { context, files, change } = project()
    const set = createEntityEffectSet(context)
    void set.setOwners('entity', blaze)
    await set.require('entity', { particles: ['smoke'], sounds: [] })
    const owner = files['RP/entity/blaze.json'] as {
      'minecraft:client_entity': { description: { particle_effects: Record<string, string> } }
    }
    owner['minecraft:client_entity'].description.particle_effects.smoke = 'test:flame'
    change('RP/entity/blaze.json', 'unknown')
    await vi.waitFor(() =>
      expect(set.particles.get('smoke')).toMatchObject({ path: 'RP/particles/flame.json' })
    )
    set.dispose()
  })

  it("sends a particle file's change to the timeline's and Play's runtimes and keeps its document current", async () => {
    const { context, change } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    set.attach(target, 'editor')
    set.attach(target, 'entity')
    // Attaching an attached layer again keeps the first attachment.
    set.attach(target, 'editor')
    expect(target.set('editor')).toHaveLength(1)
    await set.require('entity', { particles: ['smoke'], sounds: [] })
    const { editor, entity } = target.runtimes()
    expect(editor).not.toBe(entity)
    const editorUpdate = vi.spyOn(editor!, 'sourceUpdated')
    const entityUpdate = vi.spyOn(entity!, 'sourceUpdated')
    const next = { ...particle('test:smoke'), format_version: '1.10.0' }
    change('RP/particles/smoke.json', 'particle', JSON.stringify(next))
    await vi.waitFor(() => expect(entityUpdate).toHaveBeenCalledOnce())
    expect(editorUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'RP/particles/smoke.json', content: next })
    )
    expect(set.particles.get('smoke')?.source).toEqual(next)
    expect(set.particles.get('test:smoke')?.source).toEqual(next)
    set.dispose()
  })

  it('detaches a layer without dropping the loaded effects, and releases everything when disposed', async () => {
    const { context, listeners } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    const detach = set.attach(target, 'entity')
    await set.require('entity', { particles: ['smoke'], sounds: ['roar'] })
    const [parts] = target.set('entity')
    detach()
    expect(target.cleared('entity')).toEqual([parts])
    expect(set.particles.has('smoke')).toBe(true)

    // Attaching again (the next Play) starts what already loaded.
    set.attach(target, 'entity')
    expect(target.particleEffectsLoaded).toHaveBeenLastCalledWith(['smoke'])
    set.attach(target, 'editor')
    set.detachViewer(target)
    expect(target.cleared('editor')).toHaveLength(1)
    expect(target.cleared('entity')).toHaveLength(2)

    expect(listeners.size).toBe(1)
    set.dispose()
    expect(listeners.size).toBe(0)
    expect(set.isCurrent()).toBe(false)
  })

  it('writes nothing that loads after it is disposed', async () => {
    const { context, requestLightningFind } = project()
    let finish!: (paths: string[]) => void
    requestLightningFind.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    const loaded = set.require('entity', { particles: ['smoke'], sounds: [] })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    set.dispose()
    finish(['RP/particles/smoke.json'])
    await loaded
    expect(set.particles.size).toBe(0)
    set.attach(target, 'entity')
    expect(target.setEffectLayer).not.toHaveBeenCalled()
  })

  it('stops sending changes to a runtime its viewer disposed', async () => {
    const { context, change } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    set.attach(target, 'editor')
    await set.require('document', { particles: ['smoke'], sounds: [] })
    const runtime = target.runtimes().editor!
    const update = vi.spyOn(runtime, 'sourceUpdated')
    runtime.dispose()
    const next = { ...particle('test:smoke'), format_version: '1.10.0' }
    change('RP/particles/smoke.json', 'particle', JSON.stringify(next))
    await vi.waitFor(() => expect(set.particles.get('smoke')?.source).toEqual(next))
    expect(update).not.toHaveBeenCalled()
    set.dispose()
  })

  it('starts state particles once per load, however many layers share the viewer', async () => {
    const { context } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    void set.setOwners('entity', blaze)
    set.attach(target, 'editor')
    set.attach(target, 'entity')
    await set.require('entity', { particles: ['smoke'], sounds: [] })
    expect(target.particleEffectsLoaded).toHaveBeenCalledExactlyOnceWith(['smoke'])
    // The editor layer has no controller states to start.
    set.detachViewer(target)
    set.attach(target, 'editor')
    expect(target.particleEffectsLoaded).toHaveBeenCalledOnce()
    set.dispose()
  })

  it("keeps a short name's document when another name's identifier alias goes away", async () => {
    const { context, files } = project()
    files['RP/particles/fire.json'] = particle('test:fire')
    files['RP/particles/other.json'] = particle('test:other')
    const owner = files['RP/entity/blaze.json'] as {
      'minecraft:client_entity': { description: { particle_effects: Record<string, string> } }
    }
    owner['minecraft:client_entity'].description.particle_effects.fire = 'test:fire'
    // A short name that equals the first document's identifier names another file.
    owner['minecraft:client_entity'].description.particle_effects['test:fire'] = 'test:other'
    const set = createEntityEffectSet(context)
    void set.setOwners('entity', blaze)
    await set.require('entity', { particles: ['fire', 'test:fire'], sounds: [] })
    expect(set.particles.get('test:fire')).toMatchObject({ path: 'RP/particles/other.json' })
    await set.require('entity', { particles: ['test:fire'], sounds: [] })
    expect(set.particles.get('test:fire')).toMatchObject({ path: 'RP/particles/other.json' })
    set.dispose()
  })

  it('finishes loading when a texture lookup throws', async () => {
    const { context } = project()
    const source = particle('test:smoke') as {
      particle_effect: Record<string, unknown>
    }
    source.particle_effect.description = {
      identifier: 'test:smoke',
      basic_render_parameters: { texture: 'textures/particle/smoke' }
    }
    const store = {
      readAssetJson: async (path: string) => ({
        source:
          path === 'RP/particles/smoke.json' ? source : JSON.parse(await context.readText(path))
      }),
      resolveAssetJsonReference: async () => null,
      resolveAssetReference: vi.fn(async () => {
        throw new Error('bad texture path')
      }),
      subscribeAsset: vi.fn(() => () => {})
    }
    const set = createEntityEffectSet({
      ...context,
      subscribeAssetChanges: undefined,
      assetStore: store
    } as unknown as EntityEffectSetContext)
    const target = viewer()
    void set.setOwners('entity', blaze)
    set.attach(target, 'entity')
    await expect(set.require('entity', { particles: ['smoke'], sounds: [] })).resolves.toBe(
      undefined
    )
    expect(store.resolveAssetReference).toHaveBeenCalled()
    expect(target.particleEffectsLoaded).toHaveBeenCalledWith(['smoke'])
    // The files it could read are still watched.
    expect(store.subscribeAsset).toHaveBeenCalledWith(
      ['RP/particles/smoke.json'],
      expect.any(Function)
    )
    set.dispose()
  })

  it('reports passes a file change starts, so a status can follow them', async () => {
    const { context, files, change } = project()
    const set = createEntityEffectSet(context)
    void set.setOwners('entity', blaze)
    await set.require('document', { particles: [], sounds: ['step'] })
    expect(set.unresolved().sounds).toEqual(['step'])
    const resolved = vi.fn()
    set.onResolved(resolved)
    const owner = files['RP/entity/blaze.json'] as {
      'minecraft:client_entity': { description: { sound_effects: Record<string, string> } }
    }
    owner['minecraft:client_entity'].description.sound_effects.step = 'mob.blaze.roar'
    change('RP/entity/blaze.json', 'unknown')
    await vi.waitFor(() => expect(resolved).toHaveBeenCalled())
    expect(set.unresolved().sounds).toEqual([])
    set.dispose()
  })

  it('waits for the pass that uses owners set while a lookup was running', async () => {
    const { context, requestLightningFind } = project()
    let finish!: (paths: string[]) => void
    requestLightningFind.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const set = createEntityEffectSet(context)
    void set.setOwners('document', blaze)
    const loaded = set.require('document', { particles: ['smoke'], sounds: [] })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    void set.setOwners('entity', { paths: ['RP/entity/other.json'] })
    finish(['RP/particles/smoke.json'])
    await loaded
    // The other owner maps `smoke` to the flame file.
    expect(set.particles.get('smoke')).toMatchObject({ path: 'RP/particles/flame.json' })
    set.dispose()
  })

  it('brings an identifier alias back once the short name that shadowed it goes, and moves it with an edit', async () => {
    const { context, files, change } = project()
    const owner = files['RP/entity/blaze.json'] as {
      'minecraft:client_entity': { description: { particle_effects: Record<string, string> } }
    }
    owner['minecraft:client_entity'].description.particle_effects['test:smoke'] = 'test:flame'
    const set = createEntityEffectSet(context)
    void set.setOwners('entity', blaze)
    await set.require('entity', { particles: ['smoke'], sounds: [] })
    expect(set.particles.get('test:smoke')).toMatchObject({ path: 'RP/particles/smoke.json' })
    await set.require('document', { particles: ['test:smoke'], sounds: [] })
    expect(set.particles.get('test:smoke')).toMatchObject({ path: 'RP/particles/flame.json' })
    await set.require('document', { particles: [], sounds: [] })
    expect(set.particles.get('test:smoke')).toMatchObject({ path: 'RP/particles/smoke.json' })

    change('RP/particles/smoke.json', 'particle', JSON.stringify(particle('test:puff')))
    await vi.waitFor(() =>
      expect(set.particles.get('test:puff')).toMatchObject({ path: 'RP/particles/smoke.json' })
    )
    expect(set.particles.has('test:smoke')).toBe(false)
    set.dispose()
  })

  it('points sound errors at the latest attach and silences a layer on request', async () => {
    const { context } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    const player = { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() }
    let onError: ((message: string) => void) | undefined
    const createSoundPlayer = vi.fn((_sounds: unknown, options: { onError?: typeof onError }) => {
      onError = options.onError
      return player
    })
    const first = vi.fn()
    const second = vi.fn()
    set.attach(target, 'editor', { onSoundError: first, createSoundPlayer })
    set.attach(target, 'editor', { onSoundError: second, createSoundPlayer })
    expect(createSoundPlayer).toHaveBeenCalledOnce()
    onError!('Sound preview unavailable for "step"')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
    set.stopSounds('entity')
    expect(player.stop).not.toHaveBeenCalled()
    set.stopSounds('editor')
    expect(player.stop).toHaveBeenCalledOnce()
    set.dispose()
  })

  it('keeps nothing for a viewer that is already gone', async () => {
    const { context } = project()
    const set = createEntityEffectSet(context)
    const target = viewer()
    // A disposed viewer disposes what it is handed.
    target.setEffectLayer.mockImplementation((_layer, parts) => {
      parts.runtime?.dispose()
      parts.player?.dispose()
      return false
    })
    set.attach(target, 'editor')
    set.attach(target, 'editor')
    expect(target.setEffectLayer).toHaveBeenCalledTimes(2)
    set.detachViewer(target)
    expect(target.clearEffectLayer).not.toHaveBeenCalled()
    set.dispose()
  })
})
