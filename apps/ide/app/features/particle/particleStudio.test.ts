// @vitest-environment jsdom
import { createSignal, onSettled } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mountOwner } from '../../../test/owner'
import {
  createDocumentResource,
  createPreviewResource
} from '~/workbench/resources/editorResources'
import { featureStateRuntime } from '~/workbench/studio/runtime/featureStateRuntime.fixture'
import { particleActionAdapter } from './particleActionAdapter'
import { particleMaterialOptions, PARTICLE_TEMPLATES } from './particleStudioData'
import * as spriteTexture from './particleSpriteTexture'
import { createCurveGraph } from '~/features/shared/createCurveGraph'
import { createParticleCurveController } from './runtime/createParticleCurveController'
import { createParticleDocument } from './runtime/particleDocument'
import { createParticleStudio } from './runtime/createParticleStudio'

const SOURCE = JSON.stringify({
  format_version: '1.10.0',
  particle_effect: {
    description: {
      identifier: 'test:smoke',
      basic_render_parameters: { material: 'particles_alpha', texture: 'textures/smoke' }
    },
    components: {
      'minecraft:emitter_rate_steady': { spawn_rate: 5 },
      'minecraft:emitter_lifetime_looping': { active_time: 2 },
      'minecraft:emitter_shape_sphere': { radius: 0.5 },
      'minecraft:particle_motion_dynamic': { linear_drag_coefficient: 0.3 },
      'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
    }
  }
})
const SPEED = '/particle_effect/components/minecraft:particle_initial_speed'
const TIMELINE = '/particle_effect/components/minecraft:emitter_lifetime_events/timeline'

type Context = import('~/workbench/preview/previewContext').ParticlePreviewContext

async function mountStudio(
  viewState: Record<string, unknown> = {},
  context: Context | null = null,
  source: string | Promise<string> = SOURCE,
  actionState?: ReturnType<typeof particleActionAdapter.getState>,
  path = 'RP/particles/smoke.json'
) {
  const document = createDocumentResource({
    identity: 'test',
    ...(typeof source === 'string' ? { initialSource: source } : { initialRead: () => source })
  })
  document.readJson()
  if (typeof source === 'string') await document.flush()
  const preview = createPreviewResource('test-preview', () => {})
  const restore = vi.fn().mockResolvedValue(undefined)
  const states: Array<Record<string, unknown>> = []
  let studio!: ReturnType<typeof createParticleStudio>
  let initialPlaying = true
  const wrapper = mountOwner(() => {
    const props = { path, context, previewResource: preview as never, actionState }
    studio = createParticleStudio(
      props,
      () => ({ ...props, onStateChange: state => void states.push(state) }),
      featureStateRuntime(document, viewState)
    )
    initialPlaying = studio.transport.playing()
    onSettled(() => {
      studio.transport.setPreview({ restoreParticlePlayback: restore } as never)
    })
  })
  await flushPromises()
  const text = () => document.source.value
  const json = () => JSON.parse(text())
  return { studio, wrapper, restore, initialPlaying, states, document, text, json }
}

describe('Particle Studio runtime', () => {
  it('keeps the root simulation when switching recipes and edits only the chosen file', async () => {
    const root = createDocumentResource({ identity: 'root', initialSource: SOURCE })
    const child = createDocumentResource({
      identity: 'child',
      initialSource: SOURCE.replace('test:smoke', 'test:spark')
    })
    root.readJson()
    child.readJson()
    await Promise.all([root.flush(), child.flush()])
    const [linked, setLinked] = createSignal(false)
    let document!: ReturnType<typeof createParticleDocument>
    const wrapper = mountOwner(() => {
      document = createParticleDocument({
        path: () => 'smoke.json',
        resource: () => root,
        linked: () => (linked() ? { path: 'spark.json', resource: child } : null),
        readonly: () => false,
        onCommitted() {}
      })
    })
    const config = document.root.config()
    expect(config).toBeTruthy()
    expect(document.config()).toBe(config)
    setLinked(true)
    await flushPromises()
    expect(document.effect()?.identifier).toBe('test:spark')
    await document.write(SPEED, 3)
    expect(child.history.canUndo).toBe(true)
    expect(root.source.value).toBe(SOURCE)
    expect(document.root.config()).toBe(config)
    setLinked(false)
    await flushPromises()
    expect(document.config()).toBe(config)
    expect(document.canUndo()).toBe(false)
    wrapper.unmount()
    root.dispose()
    child.dispose()
  })

  it('reads the effect as a recipe with summaries, Motion and Look open', async () => {
    const { studio, wrapper } = await mountStudio()
    const effect = studio.document.effect()!
    expect(effect.choices).toEqual({ rate: 'steady', duration: 'looping', shape: 'sphere' })
    const summary = (id: string) => effect.sections.find(section => section.id === id)!.summary
    expect(summary('emit')).toBe('5/s, loops every 2s')
    expect(summary('shape')).toBe('Sphere, radius 0.5, outwards')
    expect(studio.view()).toBe('recipe')
    const open = Object.entries(studio.openSections).filter(([, open]) => open)
    expect(open.map(([id]) => id)).toEqual(['motion', 'look'])
    wrapper.unmount()
  })

  it("offers the project's materials after vanilla's", async () => {
    const { studio, wrapper } = await mountStudio({}, {
      readText: async () => SOURCE,
      parseJsonc: async (text: string) => JSON.parse(text),
      readBytes: async () => new Uint8Array(),
      requestLightningCacheData: async (params: { fileType: string }) =>
        params.fileType === 'material' ? ['spark'] : []
    } as Context)
    await flushPromises()
    const names = (current: string) =>
      particleMaterialOptions(studio.assets.materials(), current).map(option => option.value)
    expect(names('particles_alpha').slice(-2)).toEqual(['particles_opaque', 'spark'])
    // A name nothing defines still shows.
    expect(names('sparkk').slice(-2)).toEqual(['spark', 'sparkk'])
    wrapper.unmount()
  })

  it('restores preview settings and open sections without changing the effect', async () => {
    const viewState = {}
    const first = await mountStudio(viewState)
    first.studio.scenario.updateSetting('playbackSpeed', 0.5)
    first.studio.setSectionOpen('motion', false)
    await flushPromises()
    expect(first.states.at(-1)?.previewSettings).toMatchObject({ playbackSpeed: 0.5 })
    first.wrapper.unmount()
    const second = await mountStudio(viewState)
    expect(second.studio.previewSettings.playbackSpeed).toBe(0.5)
    expect(second.studio.openSections.motion).toBe(false)
    expect(second.text()).toBe(SOURCE)
    second.wrapper.unmount()
  })

  it('opens an empty file in the template gallery', async () => {
    // The action adapter always reports a view, falling back to the Recipe.
    const { studio, wrapper } = await mountStudio(
      { cameraView: 'perspective', panels: null },
      null,
      JSON.stringify({ format_version: '1.10.0', particle_effect: { description: {} } }),
      particleActionAdapter.getState({} as never, null as never)
    )
    expect(studio.view()).toBe('start')
    wrapper.unmount()
  })

  it('opens an empty file in the gallery however long reading it takes', async () => {
    const reading = Promise.withResolvers<string>()
    const viewState: Record<string, unknown> = { cameraView: 'perspective', panels: null }
    // The tab closes and opens again before the file was read.
    const first = await mountStudio(viewState, null, reading.promise)
    first.wrapper.unmount()
    const { studio, wrapper, states } = await mountStudio(viewState, null, reading.promise)
    // The preview reports itself, and a panel is resized, while the file is read.
    studio.transport.setPreview({
      getParticlePlaybackState: () => ({ ready: false, playing: false, time: 0 })
    } as never)
    await flushPromises()
    studio.layout.setSize('recipe', 400)
    for (const state of states) particleActionAdapter.writeState(viewState as never, state as never)
    await flushPromises()
    reading.resolve(
      JSON.stringify({ format_version: '1.10.0', particle_effect: { description: {} } })
    )
    await flushPromises()
    await vi.waitFor(() => expect(studio.loading()).toBe(false))
    expect(studio.view()).toBe('start')
    wrapper.unmount()
  })

  it('writes recognised values as canonical Molang and keeps invalid Molang out of the file', async () => {
    const { studio, wrapper, json, text } = await mountStudio()
    await studio.document.writeValue(SPEED, {
      kind: 'random',
      min: 1,
      max: 3,
      slot: null
    })
    expect(json().particle_effect.components['minecraft:particle_initial_speed']).toBe(
      'math.random(1, 3)'
    )
    const before = text()
    expect(await studio.document.writeExpression(SPEED, 'math.random(')).toBe(false)
    expect(text()).toBe(before)
    expect(studio.document.errors[SPEED]).toBeTruthy()
    // The problem points at the section that owns the field, not a banner.
    expect(studio.problems.all()).toContainEqual(
      expect.objectContaining({ id: `field:${SPEED}`, section: 'motion' })
    )
    expect(studio.document.editError()).toBeNull()
    await studio.document.writeValue(SPEED, { kind: 'fixed', value: 2 })
    expect(studio.document.errors[SPEED]).toBeUndefined()
    wrapper.unmount()
  })

  it('keeps a continuous gesture in one undo entry, including creating the value', async () => {
    const { studio, wrapper, document, text } = await mountStudio()
    const before = text()
    studio.document.beginGesture()
    await studio.document.writeValue(SPEED, { kind: 'fixed', value: 1 })
    await studio.document.writeValue(SPEED, { kind: 'fixed', value: 2 })
    studio.document.endGesture()
    expect(document.history.undoSize).toBe(1)
    await studio.document.undo()
    expect(text()).toBe(before)
    wrapper.unmount()
  })

  it('shows the effect again when the soloed one is no longer started', async () => {
    const root = 'RP/particles/smoke.json'
    const spark = 'RP/particles/spark.json'
    const source = JSON.parse(SOURCE)
    source.particle_effect.events = { pop: { particle_effect: { effect: 'demo:spark' } } }
    const { studio, wrapper } = await mountStudio(
      {},
      {
        readText: async (path: string) => (path === spark ? SOURCE : JSON.stringify(source)),
        parseJsonc: async (text: string) => JSON.parse(text),
        entities: { requestLightningFind: async () => [spark] }
      } as never,
      JSON.stringify(source)
    )
    await vi.waitFor(() => expect(studio.parts.list().map(part => part.path)).toContain(spark))
    await flushPromises()
    studio.parts.setSolo(spark)
    await flushPromises()
    expect(studio.parts.isShown(root)).toBe(false)
    await studio.document.edit({ kind: 'unset', pointer: '/particle_effect/events' })
    await vi.waitFor(() => expect(studio.parts.list()).toHaveLength(1))
    await flushPromises()
    expect(studio.parts.isShown(root)).toBe(true)
    wrapper.unmount()
  })

  it('ignores a linked recipe error after the root was selected again', async () => {
    const spark = 'RP/particles/spark.json'
    const source = JSON.parse(SOURCE)
    source.particle_effect.events = { pop: { particle_effect: { effect: 'demo:spark' } } }
    const { studio, wrapper, document } = await mountStudio(
      {},
      {
        readText: async () => SOURCE,
        parseJsonc: async (text: string) => JSON.parse(text),
        entities: { requestLightningFind: async () => [spark] }
      } as never,
      JSON.stringify(source)
    )
    const child = createDocumentResource({ identity: 'spark', initialSource: '' })
    await child.flush()
    child.setEditError('Child could not be read')
    const waiting = Promise.withResolvers<void>()
    vi.spyOn(child, 'flushEdits').mockReturnValueOnce(waiting.promise)
    studio.props.links = { open: () => child, opened: () => [], flush: async () => {} }
    await vi.waitFor(() => expect(studio.parts.list().map(part => part.path)).toContain(spark))
    const selection = studio.selectPart(spark)
    await studio.selectPart(studio.props.path)
    waiting.resolve()
    await selection
    expect(document.snapshot().editError).toBeNull()
    wrapper.unmount()
    child.dispose()
  })

  it.each(['copy', 'sprite', 'texture'] as const)(
    'keeps a late %s lookup out of another recipe',
    async operation => {
      const spark = 'RP/particles/spark.json'
      const source = JSON.parse(SOURCE)
      source.particle_effect.events = { pop: { particle_effect: { effect: 'demo:spark' } } }
      const waiting = Promise.withResolvers<void>()
      const context = {
        readText: async (path: string) => {
          if (path === 'copy.json') await waiting.promise
          return SOURCE.replace('test:smoke', 'test:copy')
        },
        readBytes: async () => {
          await waiting.promise
          return new Uint8Array()
        },
        parseJsonc: async (text: string) => JSON.parse(text),
        requestLightningCacheData: vi.fn(async () => ({ texturePath: ['spark.png'] })),
        entities: { requestLightningFind: async () => [spark] }
      }
      const { studio, wrapper } = await mountStudio({}, context as never, JSON.stringify(source))
      const child = createDocumentResource({ identity: 'spark', initialSource: SOURCE })
      child.readJson()
      await child.flush()
      studio.props.links = { open: () => child, opened: () => [], flush: async () => {} }
      await vi.waitFor(() => expect(studio.parts.list().map(part => part.path)).toContain(spark))
      if (operation === 'texture')
        context.requestLightningCacheData.mockImplementationOnce(async () => {
          await waiting.promise
          return { texturePath: ['root.png'] }
        })
      const pending =
        operation === 'copy'
          ? studio.assets.copyEffect('copy.json')
          : operation === 'sprite'
            ? studio.assets.applySprite(PARTICLE_TEMPLATES[0]!.sprite)
            : studio.assets.refreshTexturePath()
      await studio.selectPart(spark)
      expect(studio.part()).toBe(spark)
      waiting.resolve()
      const result = await pending
      await flushPromises()
      expect(studio.transport.texturePath()).toBe('spark.png')
      expect(child.source.value).toBe(SOURCE)
      if (operation !== 'texture') expect(result).toBe(false)
      wrapper.unmount()
      child.dispose()
    }
  )

  it('switches the shape as one edit', async () => {
    const { studio, wrapper, json, document } = await mountStudio()
    await studio.document.edit({ kind: 'choice', choice: 'shape', option: 'box' })
    const components = json().particle_effect.components
    expect(components['minecraft:emitter_shape_sphere']).toBeUndefined()
    expect(components['minecraft:emitter_shape_box']).toMatchObject({
      half_dimensions: [0.5, 0.5, 0.5]
    })
    expect(document.history.undoSize).toBe(1)
    wrapper.unmount()
  })

  it("keeps a released drag's final value when the next drag starts while it is queued", async () => {
    const { studio, wrapper, json, document } = await mountStudio()
    const sphere = '/particle_effect/components/minecraft:emitter_shape_sphere'
    const pending: Promise<boolean>[] = []
    studio.document.beginGesture()
    pending.push(studio.document.write(`${sphere}/radius`, 1))
    pending.push(studio.document.write(`${sphere}/radius`, 1.5))
    studio.document.endGesture()
    studio.document.beginGesture()
    pending.push(studio.document.write(`${sphere}/offset`, [1, 0, 0]))
    studio.document.endGesture()
    await Promise.all(pending)
    await document.flush()
    expect(json().particle_effect.components['minecraft:emitter_shape_sphere']).toMatchObject({
      radius: 1.5,
      offset: [1, 0, 0]
    })
    expect(document.history.undoSize).toBe(2)
    wrapper.unmount()
  })

  it('seeks the preview to the same clamped time the playhead shows', async () => {
    const { studio, wrapper } = await mountStudio()
    const seekParticle = vi.fn().mockResolvedValue(undefined)
    studio.transport.setPreview({ seekParticle } as never)
    await flushPromises()
    await studio.transport.seek(99)
    expect(seekParticle).toHaveBeenCalledWith(studio.transport.duration())
    wrapper.unmount()
  })

  it('keeps the curve in the saved document when renamed to __proto__', async () => {
    const curve = { type: 'linear', nodes: [0, 1] }
    const source = JSON.parse(SOURCE)
    const modelValue = { 'variable.size': curve }
    source.particle_effect.curves = modelValue
    const { studio, wrapper, json } = await mountStudio({}, null, JSON.stringify(source))
    const sourcePath = '/particle_effect/curves'
    let saved: Promise<unknown> | undefined
    const controller = mountOwner(() =>
      createParticleCurveController(
        { modelValue, sourcePath, fieldKey: 'curves' },
        (event, value) => {
          if (event === 'commit') saved = studio.document.write(sourcePath, value)
        }
      )
    )
    try {
      controller.value.rename(0, '__proto__', 'variable.size')
      await saved
      expect(json().particle_effect.curves).toEqual({ ['__proto__']: curve })
    } finally {
      controller.unmount()
      wrapper.unmount()
    }
  })

  it('follows the slope drag across publications but refuses a replaced node', () => {
    const props = {
      modelValue: {
        size: {
          type: 'bezier_chain',
          nodes: { '0': { right_value: 0, right_slope: 0 }, '1': { left_value: 1 } }
        }
      },
      fieldKey: 'curves',
      sourcePath: '/particle_effect/curves'
    }
    const writes: (typeof props.modelValue)[] = []
    const controller = mountOwner(() =>
      createParticleCurveController(props, (event, value) => {
        if (event === 'commit') writes.push(value as typeof props.modelValue)
      })
    )
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const handle = document.createElementNS(svg.namespaceURI, 'circle')
    svg.append(handle)
    svg.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100)
    handle.addEventListener('pointerdown', event =>
      controller.value.startHandleDrag(0, 0, 'right', event as PointerEvent)
    )
    const move = (clientY: number) =>
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 25, clientY }))
    try {
      handle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 25, clientY: 10 }))
      move(25)
      expect(writes).toHaveLength(2)
      props.modelValue = writes[0]!
      move(75)
      expect(writes).toHaveLength(3)
      props.modelValue = writes[2]!
      expect(props.modelValue.size.nodes[0].right_slope).toBeLessThan(0)
      move(10)
      expect(writes[3]!.size.nodes[0].right_slope).toBeGreaterThan(0)
      props.modelValue.size.nodes[0].right_slope = 123
      move(50)
      expect(writes).toHaveLength(4)
    } finally {
      window.dispatchEvent(new MouseEvent('pointerup'))
      controller.unmount()
    }
  })

  it('keeps nearby timestamps when editing another point in the particle curve form', () => {
    const nodes = {
      '0': { value: 0 },
      '0.5000001': { value: 1 },
      '0.5000002': { value: 2 },
      '1': { value: 0 }
    }
    const modelValue = { 'variable.size': { type: 'bezier_chain', nodes } }
    let saved: unknown
    const controller = mountOwner(() =>
      createParticleCurveController(
        { modelValue, sourcePath: '/particle_effect/curves', fieldKey: 'curves' },
        (event, value) => {
          if (event === 'commit') saved = value
        }
      )
    )
    try {
      controller.value.updateDraggedNode(0, 0, 7, 'variable.size')
      expect(saved).toEqual({
        'variable.size': { type: 'bezier_chain', nodes: { ...nodes, '0': { value: 7 } } }
      })
    } finally {
      controller.unmount()
    }
  })

  it('selects and edits the exact curve point even when another is close', async () => {
    const source = JSON.parse(SOURCE)
    source.particle_effect.curves = {
      'variable.size': {
        type: 'bezier_chain',
        input: 'v.particle_age / v.particle_lifetime',
        nodes: { '0.0': 0, '0.5000499': 1, '0.5000501': 2, '1.0': 0 }
      }
    }
    const { studio, wrapper } = await mountStudio({}, null, JSON.stringify(source))
    try {
      const { curves } = studio
      const time = 0.5000501
      curves.graph.selectKey(time)
      await flushPromises()
      expect.soft(curves.selected()?.key.value).toBe(2)
      const view = mountOwner(() => createCurveGraph(curves.graph))
      try {
        expect(view.value.selectedKey()?.time).toBe(time)
      } finally {
        view.unmount()
      }
      curves.commitKey({ from: time, to: time, value: 7 })
      await vi.waitFor(() => expect(curves.curve()!.keys.some(key => key.value === 7)).toBe(true))
      expect(curves.curve()!.keys.map(key => key.value)).toEqual([0, 1, 7, 0])
    } finally {
      wrapper.unmount()
    }
  })

  it('retains the selection when a chain publishes a normalized endpoint', async () => {
    const source = JSON.parse(SOURCE)
    source.particle_effect.curves = {
      'variable.size': {
        type: 'bezier_chain',
        input: 'v.particle_age / v.particle_lifetime',
        nodes: { '0.0000001': 0, '1.0': 1 }
      }
    }
    const { studio, wrapper } = await mountStudio({}, null, JSON.stringify(source))
    try {
      const { curves } = studio
      const time = 0.0000001
      curves.graph.selectKey(time)
      await flushPromises()
      curves.commitKey({ from: time, to: time, value: 7 })
      await vi.waitFor(() => expect(curves.curve()?.keys[0]?.value).toBe(7))
      await flushPromises()
      expect(curves.selected()?.index).toBe(0)
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps parted handles with their key when another key moves', async () => {
    const source = JSON.parse(SOURCE)
    source.particle_effect.curves = {
      'variable.size': {
        type: 'bezier_chain',
        input: 'v.particle_age / v.particle_lifetime',
        nodes: { '0.0': 0, '0.3': 1, '0.6': 1, '1.0': 0 }
      }
    }
    const { studio, wrapper } = await mountStudio({}, null, JSON.stringify(source))
    const { curves } = studio
    curves.graph.selectKey(0.3)
    await flushPromises()
    curves.setLinked(false)
    curves.commitKey({ from: 0.6, to: 0.7, value: 1 })
    await vi.waitFor(() => expect(curves.curve()!.keys[2]!.time).toBeCloseTo(0.7))
    await flushPromises()
    expect(curves.curve()!.keys.map(curves.linked)).toEqual([true, false, true, true])
    wrapper.unmount()
  })

  it('drags literal shape sizes as one undo step and leaves Molang sizes alone', async () => {
    const { studio, wrapper, json, document } = await mountStudio()
    // Handles follow the open sections.
    expect(studio.stage.guides()!.editable).toEqual([])
    studio.setSectionOpen('shape', true)
    await flushPromises()
    expect(studio.stage.guides()!.editable).toEqual(['offset', 'radius'])
    studio.stage.onHandle('start', 'radius', null)
    studio.stage.onHandle('move', 'radius', 1)
    studio.stage.onHandle('move', 'radius', 1.5)
    studio.stage.onHandle('end', 'radius', null)
    await document.flush()
    expect(json().particle_effect.components['minecraft:emitter_shape_sphere'].radius).toBe(1.5)
    expect(document.history.undoSize).toBe(1)
    await studio.document.writeExpression(
      '/particle_effect/components/minecraft:emitter_shape_sphere/radius',
      'v.size'
    )
    await flushPromises()
    expect(studio.stage.guides()!.editable).toEqual(['offset'])
    wrapper.unmount()
  })

  it('edits one axis of a vector and leaves the others as written', async () => {
    const { studio, wrapper, document } = await mountStudio()
    const pointer =
      '/particle_effect/components/minecraft:particle_motion_dynamic/linear_acceleration'
    await studio.document.write(pointer, ['v.wind * 2', -9.8, 'math.random(-1, 1)'])
    await studio.document.writeValues(pointer, [undefined, { kind: 'fixed', value: -4 }, undefined])
    expect(studio.document.value(pointer)).toEqual(['v.wind * 2', -4, 'math.random(-1, 1)'])
    await document.flush()
    wrapper.unmount()
  })

  it('preserves fractional event times at the insertion limit', async () => {
    const { studio, wrapper, json } = await mountStudio()
    try {
      await studio.timeline.addMarker({ trackId: 'emitter', time: 1.03678 })
      await flushPromises()
      expect(
        json().particle_effect.components['minecraft:emitter_lifetime_events'].timeline
      ).toEqual({
        '1.03678': 'event'
      })
    } finally {
      wrapper.unmount()
    }
  })

  it('defines an event with the first marker, and never adds an unknown one', async () => {
    const { studio, wrapper, json, document } = await mountStudio()
    await studio.timeline.addMarker({ trackId: 'emitter', time: 0.5 })
    await flushPromises()
    const effect = json().particle_effect
    expect(effect.events).toEqual({ event: { expression: '' } })
    expect(effect.components['minecraft:emitter_lifetime_events'].timeline).toEqual({
      '0.5': 'event'
    })
    expect(document.history.undoSize).toBe(1)
    const events = studio.timeline.effectTracks().find(entry => entry.id === 'emitter')!
    expect(events.markers.map(marker => marker.label)).toEqual(['event'])
    // A looping emitter without rest is active across the whole lane.
    const emitting = studio.timeline.effectTracks().find(entry => entry.id === 'emitting')!
    expect(emitting.spans).toEqual([expect.objectContaining({ start: 0, label: 'Loops every 2s' })])
    // The new marker is picked, so its values open beside it.
    expect(studio.timeline.picked()).toMatchObject({ kind: 'event', owner: 'emitter', key: '0.5' })
    await studio.timeline.moveMarker({ markerId: 'emitter:0.5', to: 1 })
    await flushPromises()
    expect(studio.timeline.picked()).toMatchObject({ key: '1' })
    studio.reveal('events', 'event')
    await flushPromises()
    expect(studio.openSections.events).toBe(true)
    expect(studio.openEvent()).toBe('event')
    wrapper.unmount()
  })

  it('moves an event to a fractional endpoint without rounding past it', async () => {
    const { studio, wrapper } = await mountStudio()
    try {
      await studio.document.write(TIMELINE, { 0: 'first' })
      await studio.timeline.moveMarker({ markerId: 'emitter:0', to: 1.03501 })
      expect(studio.document.value(TIMELINE)).toEqual({ '1.03501': 'first' })
    } finally {
      wrapper.unmount()
    }
  })

  it.each(['1', '1.0', '1.00', '1.03678'])(
    'keeps an event at an occupied numeric time written as %s',
    async key => {
      const { studio, wrapper, text } = await mountStudio()
      await studio.document.write(TIMELINE, { 0: 'first', [key]: 'second' })
      const before = text()
      await studio.timeline.moveMarker({ markerId: 'emitter:0', to: Number(key) })
      expect(text()).toBe(before)
      expect(studio.document.editError()).toContain('already exists')
      await studio.timeline.addMarker({ trackId: 'emitter', time: Number(key) })
      expect(text()).toBe(before)
      wrapper.unmount()
    }
  )

  it('lists triggered but undefined events as problems in their section', async () => {
    const { studio, wrapper } = await mountStudio()
    await studio.document.write(TIMELINE, { 0.5: 'ghost' })
    expect(studio.problems.section('events')).toHaveLength(1)
    expect(studio.problems.count()).toBe(1)
    wrapper.unmount()
  })

  it('reports placeholder variables and keeps manual preview values separate', async () => {
    const { studio, wrapper } = await mountStudio()
    await studio.document.writeExpression(SPEED, 'variable.power * 2')
    const scenario = studio.scenario
    expect(scenario.variables()).toEqual([{ name: 'power', read: true, value: 0 }])
    expect(scenario.setVariable('v.Power', 3)).toBe(true)
    expect(scenario.setVariable('not valid', 1)).toBe(false)
    scenario.setVariable('extra', 2)
    await flushPromises()
    expect(scenario.variables()).toEqual([
      { name: 'power', read: true, value: 3 },
      { name: 'extra', read: false, value: 2 }
    ])
    scenario.removeVariable('extra')
    await flushPromises()
    expect(studio.previewSettings.variables).toEqual({ power: 3 })
    // A saved scenario holds the movement, values and driven queries, and puts all back.
    scenario.updateSetting('movement', 'sprint')
    scenario.setTrack('ground_speed', [
      [0, 0],
      [1, 4]
    ])
    await flushPromises()
    const saved = scenario.current()
    expect(saved.values).toMatchObject({ ground_speed: 5.6 })
    expect(saved.variables).toEqual({ power: 3 })
    scenario.reset()
    await flushPromises()
    expect(studio.previewSettings).toMatchObject({ movement: 'rest', variables: {}, tracks: {} })
    scenario.apply({ name: 'Run', ...saved })
    await flushPromises()
    expect(studio.previewSettings).toMatchObject({
      movement: 'sprint',
      variables: { power: 3 },
      queries: {},
      tracks: {
        ground_speed: [
          [0, 0],
          [1, 4]
        ]
      }
    })
    wrapper.unmount()
  })

  it('preserves a repainted sprite when reading it fails', async () => {
    const original = new Uint8Array([1, 2, 3])
    let saved: Uint8Array = original
    const context = {
      readText: async () => SOURCE,
      parseJsonc: async (text: string) => JSON.parse(text),
      readBytes: async () => {
        throw new Error('Permission denied')
      },
      writeBytes: async (_path: string, bytes: Uint8Array) => {
        saved = bytes
      },
      requestLightningCacheData: async () => []
    } as unknown as Context
    const { studio, wrapper, text } = await mountStudio({}, context)
    const before = text()
    const sprite = vi
      .spyOn(spriteTexture, 'spriteTextureBytes')
      .mockResolvedValue(new Uint8Array([4]))
    try {
      const applied = await studio.assets.applySprite(PARTICLE_TEMPLATES[0]!.sprite)
      expect(saved).toEqual(original)
      expect(applied).toBe(false)
      expect(text()).toBe(before)
    } finally {
      sprite.mockRestore()
      wrapper.unmount()
    }
  })

  it('only offers textures inside the configured pack', async () => {
    const context = {
      packRoots: () => ({ resourcePack: './packs/custom/' }),
      listFiles: async () => [
        'packs\\custom\\textures\\cloud.png',
        'RP/textures/cloud.png',
        'packs/custom-copy/textures/cloud.png',
        'packs/custom/other/textures/cloud.png'
      ],
      readText: async () => SOURCE,
      parseJsonc: async (text: string) => JSON.parse(text),
      requestLightningCacheData: async () => []
    } as unknown as Context
    const { studio, wrapper } = await mountStudio(
      {},
      context,
      SOURCE,
      undefined,
      'packs/custom/particles/test.json'
    )
    try {
      await studio.assets.refreshCandidates()
      await flushPromises()
      expect(studio.assets.candidates()).toEqual([
        { label: 'textures/cloud.png', value: 'textures/cloud' }
      ])
    } finally {
      wrapper.unmount()
    }
  })

  it.each([undefined, 'packs/custom'])('creates a sprite in pack %s', async pack => {
    const root = pack ?? 'RP'
    const writeBytes = vi.fn()
    const context = {
      readText: async () => SOURCE,
      parseJsonc: async (text: string) => JSON.parse(text),
      readBytes: async () => {
        throw Object.assign(new Error('Absent'), { code: 'ENOENT' })
      },
      writeBytes,
      ...(pack && { packRoots: () => ({ resourcePack: pack }) }),
      listFiles: async () => [root + '/textures/particle/cloud.png'],
      requestLightningCacheData: async () => []
    } as unknown as Context
    const { studio, wrapper, json } = await mountStudio(
      {},
      context,
      SOURCE,
      undefined,
      root + '/particles/smoke.json'
    )
    const bytes = new Uint8Array([4])
    const sprite = vi.spyOn(spriteTexture, 'spriteTextureBytes').mockResolvedValue(bytes)
    try {
      const selected = PARTICLE_TEMPLATES[0]!.sprite
      expect(await studio.assets.applySprite(selected)).toBe(true)
      await studio.assets.refreshCandidates()
      await flushPromises()
      expect
        .soft(studio.assets.candidates().map(candidate => candidate.value))
        .toEqual(['textures/particle/cloud'])
      expect(json().particle_effect.description.basic_render_parameters.texture).toBe(
        'textures/particle/smoke_' + selected.value
      )
      expect(writeBytes).toHaveBeenCalledWith(
        `${root}/textures/particle/smoke_${selected.value}.png`,
        bytes
      )
    } finally {
      sprite.mockRestore()
      wrapper.unmount()
    }
  })

  it('applies a template as one undoable edit and copies its sprite only once', async () => {
    const writeBytes = vi.fn()
    const context = {
      readText: async () => SOURCE,
      parseJsonc: async (text: string) => JSON.parse(text),
      readBytes: vi.fn(async (): Promise<Uint8Array> => {
        throw new DOMException('missing', 'NotFoundError')
      }),
      writeBytes,
      requestLightningCacheData: async () => []
    } as unknown as Context
    const { studio, wrapper, text, json, document } = await mountStudio({}, context)
    const before = text()
    const template = PARTICLE_TEMPLATES[0]!
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
    expect(await studio.assets.applyTemplate(template)).toBe(false)
    expect(text()).toBe(before)
    expect(studio.document.editError()).toContain('offline')
    vi.mocked(context.readBytes).mockResolvedValue(new Uint8Array([1]))
    expect(await studio.assets.applyTemplate(template)).toBe(true)
    expect(writeBytes).not.toHaveBeenCalled()
    const effect = json().particle_effect
    expect(effect.description.identifier).toBe('test:smoke')
    expect(Object.keys(effect.components)).toEqual(Object.keys(template.components))
    expect(effect.description.basic_render_parameters.texture).toBe(
      `textures/particle/smoke_${template.sprite.value}`
    )
    expect(document.history.undoSize).toBe(1)
    await studio.document.undo()
    expect(text()).toBe(before)
    wrapper.unmount()
  })

  it('fills the file with a vanilla effect, keeping its identifier, as one undo step', async () => {
    const vanilla = '__vanilla__/stable/1.0/abc/resource_pack/particles/campfire_smoke.json'
    const context = {
      readText: async (path: string) =>
        path === vanilla
          ? JSON.stringify({
              format_version: '1.10.0',
              particle_effect: {
                description: {
                  identifier: 'minecraft:campfire_smoke_particle',
                  basic_render_parameters: { texture: 'textures/particle/campfire_smoke' }
                },
                curves: { 'variable.size': { type: 'linear', nodes: [0, 1] } },
                components: { 'minecraft:emitter_rate_manual': {} }
              }
            })
          : SOURCE,
      parseJsonc: async (text: string) => JSON.parse(text),
      readBytes: async () => new Uint8Array(),
      requestLightningCacheData: async () => [],
      listVanilla: async () => [vanilla]
    } as unknown as Context
    const { studio, wrapper, text, json, document } = await mountStudio({}, context)
    const before = text()
    expect(await studio.assets.vanillaEffects()).toEqual([
      { label: 'campfire smoke', value: vanilla }
    ])
    expect(await studio.assets.copyEffect(vanilla)).toBe(true)
    const effect = json().particle_effect
    expect(effect.description.identifier).toBe('test:smoke')
    expect(effect.description.basic_render_parameters.texture).toBe(
      'textures/particle/campfire_smoke'
    )
    expect(Object.keys(effect.components)).toEqual(['minecraft:emitter_rate_manual'])
    expect(document.history.undoSize).toBe(1)
    await studio.document.undo()
    expect(text()).toBe(before)
    wrapper.unmount()
  })

  it('keeps recipe sections and the paused clock when returning to the tab', async () => {
    const saved = { playing: false, time: 1.25 }
    const first = await mountStudio(saved)
    first.studio.setSectionOpen('shape', true)
    first.studio.setSectionOpen('motion', false)
    await flushPromises()
    first.wrapper.unmount()
    const second = await mountStudio(saved)
    expect(second.studio.openSections.shape).toBe(true)
    expect(second.studio.openSections.motion).toBe(false)
    expect(second.restore).toHaveBeenCalledWith(1.25, false)
    second.wrapper.unmount()
  })

  it('plays a freshly opened particle and restores no stale playback', async () => {
    const { wrapper, restore, initialPlaying } = await mountStudio()
    expect(initialPlaying).toBe(true)
    expect(restore).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    [{ view: 'scenario', playing: false, time: 1.25 }, 'scenario'],
    [{ view: 'file', time: 1.25 }, 'recipe']
  ])('restores a paused session at its saved time (%o)', async (view, shown) => {
    const { studio, wrapper, restore, initialPlaying } = await mountStudio(view)
    expect(initialPlaying).toBe(false)
    expect(restore).toHaveBeenCalledWith(1.25, false)
    expect(studio.view()).toBe(shown)
    wrapper.unmount()
  })

  it('publishes preview readiness once so transport actions enable without another edit', async () => {
    const { studio, wrapper, states } = await mountStudio()
    const [ready, setReady] = createSignal(false)
    const [time, setTime] = createSignal(0)
    studio.transport.setPreview({
      frameAll: () => {},
      getParticlePlaybackState: () => ({
        ready: ready(),
        playing: ready(),
        time: time(),
        elapsed: time(),
        duration: 1,
        projection: 'perspective',
        cameraView: 'perspective',
        diagnostics: [],
        particleCount: 0,
        texturePath: null
      })
    } as never)
    await flushPromises()
    setReady(true)
    await flushPromises()
    expect(states.at(-1)).toMatchObject({ ready: true, playing: true })
    const settled = states.length
    setTime(0.5)
    await flushPromises()
    expect(studio.transport.time()).toBe(0.5)
    expect(states).toHaveLength(settled)
    wrapper.unmount()
  })
})
