// @vitest-environment jsdom
import { createStore, onSettled } from '@solidjs/signals'
import type { ViewportOrbit } from '@salplabs/model-viewer/orbit'
import { flushPromises, mountOwner } from '../../../test/owner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createParticlePreviewPanel,
  type ParticlePreviewPanelInput
} from './runtime/createParticlePreviewPanel'
import { featureStateRuntime } from '~/workbench/studio/runtime/featureStateRuntime.fixture'
import { createPreviewResource } from '~/workbench/resources/editorResources'
import { DEFAULT_PARTICLE_PREVIEW_SETTINGS } from './types'

const counts = vi.hoisted(() => ({
  renderer: 0,
  rendererDispose: 0,
  controls: 0,
  controlsDispose: 0
}))
const playback = vi.hoisted(() => ({
  direction: [] as number[],
  controls: null as InstanceType<typeof ViewportOrbit> | null,
  rateMode: 'steady',
  emits: 0,
  texturePath: null as string | null,
  textureStatus: null as object | null,
  seek: null as ((time: number) => Promise<void>) | null
}))
// jsdom calls itself WebKit, where the last frame is drawn more than once.
vi.hoisted(() => Object.defineProperty(navigator, 'userAgent', { value: 'jsdom' }))
vi.mock('./runtime/particleViewport', async () => {
  const { mockParticleRenderer } = await import('../../../test/particleRenderer')
  const Renderer = mockParticleRenderer(counts, 'rendererDispose')
  return { openParticleViewport: async () => new Renderer() }
})
vi.mock('@salplabs/model-viewer/orbit', async importOriginal => {
  const { ViewportOrbit } = await importOriginal<typeof import('@salplabs/model-viewer/orbit')>()
  return {
    ViewportOrbit: class extends ViewportOrbit {
      constructor(...args: ConstructorParameters<typeof ViewportOrbit>) {
        super(...args)
        counts.controls++
        playback.controls = this
      }
      override update(redraw = true) {
        super.update(redraw)
        playback.direction = this.object.position.clone().sub(this.target).normalize().toArray()
      }
      override dispose() {
        super.dispose()
        counts.controlsDispose++
      }
    }
  }
})
vi.mock('@salplabs/particle-renderer', async () => {
  return {
    ParticleRuntime: class {
      diagnostics = []
      effect = {
        definition: { rateMode: playback.rateMode },
        activeParticleCount: 0,
        timeSeconds: 0,
        textureStatus: playback.textureStatus ?? {
          state: 'ready',
          resolvedPath: playback.texturePath ?? undefined
        },
        emit() {
          playback.emits++
        }
      }
      effects = new Set([this.effect])
      async loadEffect() {
        return this.effect
      }
      async seek(time: number) {
        await playback.seek?.(time)
        this.effect.timeSeconds = time
      }

      async reset() {
        this.effect.timeSeconds = 0
      }
      resume() {}
      pause() {}
      advance() {}
      setCamera() {}
      dispose() {}
    }
  }
})
beforeEach(() => {
  Object.assign(counts, { renderer: 0, rendererDispose: 0, controls: 0, controlsDispose: 0 })
  Object.assign(playback, {
    rateMode: 'steady',
    emits: 0,
    texturePath: null,
    textureStatus: null,
    seek: null
  })
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
})
afterEach(() => vi.unstubAllGlobals())

function mountPanel(
  identity: string,
  props: Pick<ParticlePreviewPanelInput, 'path' | 'initialPlaying' | 'previewSettings'>,
  source: unknown = { particle_effect: { components: {} } },
  viewState?: Record<string, unknown>
) {
  const resource = createPreviewResource(identity, runtime =>
    (runtime as { dispose: () => void }).dispose()
  )
  let api!: ReturnType<typeof createParticlePreviewPanel>
  const wrapper = mountOwner(() => {
    api = createParticlePreviewPanel(
      {
        ...props,
        previewResource: resource as never,
        context: {
          readText: async () => JSON.stringify(source),
          parseJsonc: async text => JSON.parse(text),
          readBytes: async () => new Uint8Array(),
          requestLightningCacheData: async () => []
        }
      },
      featureStateRuntime(undefined, viewState)
    )
    onSettled(() => {
      api.setCanvasHostRef(document.createElement('div'))
    })
  })

  return { api, resource, wrapper }
}
describe('particle viewport lifecycle', () => {
  it('retains canvas, controls, projection and paused time when rebuilding the effect', async () => {
    const [settings, setSettings] = createStore({
      ...DEFAULT_PARTICLE_PREVIEW_SETTINGS,
      variables: {}
    })
    const source = {
      particle_effect: {
        components: {
          'minecraft:emitter_lifetime_looping': { active_time: 4 },
          'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
        }
      }
    }
    const { api, wrapper } = mountPanel(
      'lifecycle-preview',
      { path: 'test.json', previewSettings: settings },
      source
    )
    await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
    const canvas = api.canvasHostRef()!.querySelector('canvas')
    api.setCameraView('front')
    expect.soft(playback.direction).toEqual([0, 0, -1])
    await api.exposed.pauseParticlePlayback()
    await api.exposed.seekParticle(1.25)
    setSettings(draft => {
      draft.loop = false
    })
    await flushPromises()
    await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
    expect(api.canvasHostRef()!.querySelector('canvas')).toBe(canvas)
    expect(counts.renderer).toBe(1)
    expect(counts.controls).toBe(1)
    expect(api.exposed.getParticlePlaybackState()).toMatchObject({
      playing: false,
      time: 1.25,
      projection: 'orthographic',
      cameraView: 'front'
    })
    wrapper.unmount()
    expect(counts.rendererDispose).toBe(1)
    expect(counts.controlsDispose).toBe(1)
  })
  it.each(['perspective', 'orthographic'] as const)(
    'looks from the same %s camera when its tab opens in another pane',
    async projection => {
      const viewState = {}
      const open = async () => {
        const panel = mountPanel('moved-preview', { path: 'test.json' }, undefined, viewState)
        await vi.waitFor(() =>
          expect(panel.api.exposed.getParticlePlaybackState().ready).toBe(true)
        )
        return panel
      }
      /** What is on the stage: two points, seen through the camera. */
      const seen = () => {
        const { object, target } = playback.controls!
        object.updateMatrixWorld()
        return [target.clone(), target.clone().set(5, 3, -4)].flatMap(point =>
          point.project(object).toArray().slice(0, 2)
        )
      }
      const first = await open()
      if (projection === 'orthographic') first.api.setCameraView('front')
      first.api.frameAll({ min: [-40, 0, -10], max: [90, 50, 10] })
      playback.controls!.zoom(0.6)
      playback.controls!.pan(0.1, 0.2)
      playback.controls!.object.updateMatrixWorld()
      const before = seen()
      const target = playback.controls!.target.toArray()
      first.wrapper.unmount()

      const second = await open()
      expect(playback.controls!.target.toArray()).toEqual(target)
      seen().forEach((value, index) => expect(value).toBeCloseTo(before[index]!, 5))
      expect(second.api.exposed.getParticlePlaybackState().projection).toBe(projection)
      second.wrapper.unmount()
    }
  )
  it('draws while it plays, and only when something changed while it is paused', async () => {
    let frame: ((now: number) => void) | null = null
    let now = 0
    vi.stubGlobal('requestAnimationFrame', (run: (now: number) => void) => {
      frame = run
      return 1
    })
    /** Runs frames until nobody asks for one, 20 at most. */
    const draw = async () => {
      let drawn = 0
      while (frame && drawn < 20) {
        const run: (now: number) => void = frame
        frame = null
        run((now += 16))
        drawn++
        await flushPromises()
      }
      return drawn
    }
    const [settings, setSettings] = createStore({ ...DEFAULT_PARTICLE_PREVIEW_SETTINGS })
    const { api, wrapper } = mountPanel('quiet-preview', {
      path: 'test.json',
      previewSettings: settings
    })
    await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
    expect(await draw()).toBe(20)
    await api.exposed.pauseParticlePlayback()
    await flushPromises()
    await draw()
    expect(await draw()).toBe(0)
    for (const view of ['front', 'right', 'top'] as const) {
      api.setCameraView(view)
      expect(await draw()).toBe(1)
    }
    await api.exposed.seekParticle(1)
    await flushPromises()
    expect(await draw()).toBe(1)
    for (const action of ['stopParticlePlayback', 'resetParticlePlayback'] as const) {
      await api.exposed[action]()
      await flushPromises()
      expect(await draw()).toBe(1)
    }
    setSettings(draft => {
      draft.showGrid = !draft.showGrid
    })
    await flushPromises()
    expect(await draw()).toBe(1)
    await api.exposed.resumeParticlePlayback()
    await flushPromises()
    expect(await draw()).toBe(20)
    wrapper.unmount()
  })

  it('publishes the decoded texture path before the language index can resolve the link', async () => {
    playback.texturePath = 'RP/textures/entity/crystal_guardian.png'
    const { api, resource, wrapper } = mountPanel('unindexed-preview', {
      path: 'RP/particles/probe.json'
    })
    await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
    expect(api.exposed.getParticlePlaybackState().texturePath).toBe(playback.texturePath)
    expect(api.status()).toBeNull()
    expect(api.missing()).toEqual([])
    wrapper.unmount()
    resource.dispose()
  })

  it.each([
    [true, { kind: 'texture', name: 'textures/smoke' }],
    [false, { kind: 'texture', name: 'textures/smoke', unreadable: true }]
  ])('names a texture it cannot draw (missing: %s)', async (missing, asset) => {
    playback.textureStatus = { state: 'fallback', reference: 'textures/smoke', missing }
    const { api, wrapper } = mountPanel('missing-texture', { path: 'RP/particles/probe.json' })
    await vi.waitFor(() => expect(api.missing()).toEqual([asset]))
    expect(api.status()).toBeNull()
    wrapper.unmount()
  })

  it('ignores a restart that finishes after a paused preview replaced its runtime', async () => {
    const { api, resource, wrapper } = mountPanel('late-resume', {
      path: 'test.json',
      initialPlaying: false
    })
    await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
    const play = Promise.withResolvers<void>()
    const runtime = resource.snapshot().value as {
      effect: { finished: boolean }
      reset(): Promise<void>
    }
    runtime.effect.finished = true
    vi.spyOn(runtime, 'reset').mockReturnValueOnce(play.promise)
    const resume = api.exposed.toggleParticlePlayback()
    await api.exposed.reload()
    await flushPromises()
    expect(resource.snapshot().value).not.toBe(runtime)
    play.resolve()
    await resume
    await flushPromises()
    expect(api.playing()).toBe(false)
    wrapper.unmount()
  })

  it('starts a paused manual preview without priming particles before readiness', async () => {
    playback.rateMode = 'manual'
    const { api, wrapper } = mountPanel('paused-preview', {
      path: 'test.json',
      initialPlaying: false
    })
    expect(api.playing()).toBe(false)
    await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
    expect(api.playing()).toBe(false)
    expect(playback.emits).toBe(0)
    wrapper.unmount()
  })

  it.each(['stopParticlePlayback', 'resetParticlePlayback'] as const)(
    'does not emit from a cancelled scrub after %s',
    async action => {
      playback.rateMode = 'manual'
      const { api, wrapper } = mountPanel('cancel-preview', { path: 'test.json' })
      await vi.waitFor(() => expect(api.exposed.getParticlePlaybackState().ready).toBe(true))
      await api.exposed.pauseParticlePlayback()
      playback.emits = 0
      let finish!: () => void
      playback.seek = () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
      const scrub = api.exposed.seekParticle(2)
      await api.exposed[action]()
      expect(await scrub).toBe(false)
      finish()
      await flushPromises()
      // The runtime's own test spawner feeds manual effects; the panel never emits.
      expect(playback.emits).toBe(0)
      expect(api.exposed.getParticlePlaybackState()).toMatchObject({ time: 0, playing: false })
      expect(api.error()).toBeNull()
      wrapper.unmount()
    }
  )
})
