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
  it('continues a scrub and a restored session, and creates the effect once per reset', async () => {
    const resource = createPreviewResource<ParticleRuntime>('resume-preview', runtime =>
      runtime.dispose()
    )
    let api!: ReturnType<typeof createParticlePreviewPanel>
    const wrapper = mountOwner(() => {
      api = createParticlePreviewPanel(
        { path: 'test.json', context: null, previewResource: resource },
        featureStateRuntime()
      )
    })
    try {
      await flushPromises()
      const runtime = new ParticleRuntime({ fixedStep: 0.25 })
      let starts = 0
      const root = await runtime.loadEffect(
        { source },
        {
          beforeStep: time => {
            if (time === 0) starts++
          }
        }
      )
      resource.attach(runtime, resource.generation())
      const batch = root.billboardBatch
      await api.exposed.pauseParticlePlayback()
      await api.exposed.seekParticle(1)
      await api.exposed.resumeParticlePlayback()
      runtime.advance(0.25)
      expect(root.elapsedTimeSeconds).toBe(1.25)
      await api.exposed.restoreParticlePlayback(2, true)
      runtime.advance(0.25)
      expect(root.elapsedTimeSeconds).toBe(2.25)
      await flushPromises()
      const before = starts
      await api.exposed.resetParticlePlayback()
      expect(starts).toBe(before + 1)
      expect(root.billboardBatch).toBe(batch)
      expect(root.active).toBe(true)
      await api.exposed.stopParticlePlayback()
      expect(root.active).toBe(false)
    } finally {
      wrapper.unmount()
      resource.dispose()
    }
  })

  it('steps from absolute simulation time after loops without clamping to the timeline range', async () => {
    const resource = createPreviewResource<ParticleRuntime>('stepping-preview', runtime =>
      runtime.dispose()
    )
    let api!: ReturnType<typeof createParticlePreviewPanel>
    const wrapper = mountOwner(() => {
      api = createParticlePreviewPanel(
        {
          path: 'test.json',
          context: null,
          previewResource: resource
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
    resource.dispose()
  })

  it('rebuilds for loop changes but keeps the runtime for speed and grid changes', async () => {
    const resource = createPreviewResource<ParticleRuntime>('settings-preview', runtime =>
      runtime.dispose()
    )
    const [settings, setSettings] = createStore({
      ...DEFAULT_PARTICLE_PREVIEW_SETTINGS,
      variables: {}
    })
    const wrapper = mountOwner(() => {
      createParticlePreviewPanel(
        {
          path: 'test.json',
          context: null,
          previewResource: resource,
          previewSettings: settings
        },
        featureStateRuntime()
      )
    })
    await flushPromises()
    const active = new ParticleRuntime()
    resource.attach(active, resource.generation())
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
    resource.dispose()
  })

  it('passes raw source and infers the authored range after a live update', async () => {
    const resource = createPreviewResource<ParticleRuntime>('preview', runtime => runtime.dispose())
    const runtime = new ParticleRuntime()
    const particleUpdated = vi.spyOn(runtime, 'particleUpdated')
    let api!: ReturnType<typeof createParticlePreviewPanel>
    const wrapper = mountOwner(() => {
      api = createParticlePreviewPanel(
        {
          path: 'RP/particles/test.json',
          previewResource: resource,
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
    resource.attach(runtime, resource.generation())
    await api.updateParticleSource()
    expect(particleUpdated.mock.calls[0]?.[0].content).toEqual(source)
    expect(api.exposed.getParticlePlaybackState().duration).toBe(6)
    wrapper.unmount()
    resource.dispose()
  })
})
