// @vitest-environment jsdom
import { createStore } from '@solidjs/signals'
import { flushPromises, mountOwner } from '../../../test/owner'
import { describe, expect, it, vi } from 'vitest'
import { createParticlePreviewPanel } from './runtime/createParticlePreviewPanel'
import { featureStateRuntime } from '~/workbench/studio/runtime/featureStateRuntime.fixture'
import { DEFAULT_PARTICLE_PREVIEW_SETTINGS } from './types'
import { ParticleRuntime } from '@salplabs/particle-renderer'
import { createPreviewResource } from '~/workbench/resources/editorResources'

const source = {
  particle_effect: {
    description: { identifier: 'test:effect' },
    components: {
      'minecraft:emitter_lifetime_looping': { active_time: 4 },
      'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
    }
  }
}

describe('particle live preview updates', () => {
  it('steps from absolute simulation time after loops without clamping to the timeline range', async () => {
    const resource = createPreviewResource('stepping-preview', () => {})
    let api!: ReturnType<typeof createParticlePreviewPanel>
    const wrapper = mountOwner(() => {
      api = createParticlePreviewPanel(
        {
          path: 'test.json',
          context: null,
          previewResource: resource as never
        },
        featureStateRuntime()
      )
    })
    await flushPromises()
    const runtime = new ParticleRuntime({ fixedStep: 0.01 })
    const instance = await runtime.loadEffect({ path: 'test.json', source })
    await runtime.seek(8.5)
    runtime.advance(0.02)
    const emitterTime = instance.timeSeconds
    resource.attach(runtime, resource.generation())
    const play = vi.spyOn(instance, 'play')
    await api.exposed.stepParticlePlayback()
    expect(play).not.toHaveBeenCalled()
    expect(instance.elapsedTimeSeconds).toBeCloseTo(8.53, 5)
    expect(instance.timeSeconds).toBeCloseTo(emitterTime + 0.01, 5)
    expect(instance.active).toBe(false)
    expect(api.exposed.getParticlePlaybackState().time).toBeCloseTo(emitterTime + 0.01, 5)
    wrapper.unmount()
  })

  it('rebuilds for loop changes but keeps the runtime for speed and grid changes', async () => {
    const resource = createPreviewResource('settings-preview', () => {})
    const [settings, setSettings] = createStore({
      ...DEFAULT_PARTICLE_PREVIEW_SETTINGS,
      variables: {}
    })
    const wrapper = mountOwner(() => {
      createParticlePreviewPanel(
        {
          path: 'test.json',
          context: null,
          previewResource: resource as never,
          previewSettings: settings
        },
        featureStateRuntime()
      )
    })
    await flushPromises()
    const active = {}
    resource.attach(active as never, resource.generation())
    setSettings(draft => {
      draft.playbackSpeed = 0.5
    })
    setSettings(draft => {
      draft.showGrid = false
    })
    await flushPromises()
    expect(resource.snapshot().value).toBe(active)
    setSettings(draft => {
      draft.loop = false
    })
    await flushPromises()
    expect(resource.snapshot().value).toBeNull()
    wrapper.unmount()
  })

  it('passes raw source and infers the authored range after a live update', async () => {
    const resource = createPreviewResource('preview', () => {})
    const particleUpdated = vi.fn().mockResolvedValue(undefined)
    let api!: ReturnType<typeof createParticlePreviewPanel>
    const wrapper = mountOwner(() => {
      api = createParticlePreviewPanel(
        {
          path: 'RP/particles/test.json',
          previewResource: resource as never,
          context: {
            readText: async () => JSON.stringify(source),
            parseJsonc: async text => JSON.parse(text),
            readBytes: async () => new Uint8Array(),
            requestLightningCacheData: async () => []
          }
        },
        featureStateRuntime()
      )
    })
    await flushPromises()
    resource.attach({ effects: new Set(), particleUpdated } as never, resource.generation())
    await api.updateParticleSource()
    expect(particleUpdated.mock.calls[0]?.[0].content).toEqual(source)
    expect(api.exposed.getParticlePlaybackState().duration).toBe(6)
    wrapper.unmount()
  })
})
