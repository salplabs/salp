import { fireEvent, render, within } from '@solidjs/testing-library'
import { createSignal, OBSERVE, flush } from 'solid-js'
import { ViewShown } from '@salplabs/ui'
import { afterEach, expect, it, vi } from 'vitest'
import { whenSettled as settledTick } from '~/runtime/settled'
import {
  createParticleEditorActions,
  type ParticleEditorActionState
} from '../../../app/features/particle/particleActions'
import { previewReleaseChanged } from '../../../app/shared/preview/previewReleaseRevision'
import {
  createDocumentResource,
  createPreviewResource
} from '../../../app/workbench/resources/editorResources'
import { documentStudioFixture } from '../studio/documentStudioFixture'
import { opens } from '../studio/opens.fixture'
import { ParticleEditor } from './ParticleEditor'

const counts = vi.hoisted(() => ({ renderer: 0, dispose: 0 }))
const orbits = vi.hoisted(() => [] as import('@salplabs/model-viewer/orbit').ViewportOrbit[])
vi.mock('@salplabs/model-viewer/orbit', async original => {
  const { ViewportOrbit } = await original<typeof import('@salplabs/model-viewer/orbit')>()
  return {
    ViewportOrbit: class extends ViewportOrbit {
      constructor(...args: ConstructorParameters<typeof ViewportOrbit>) {
        super(...args)
        orbits.push(this)
      }
    }
  }
})
vi.mock('~/features/particle/runtime/particleViewport', async () => {
  const { mockParticleRenderer } = await import('../../../test/particleRenderer')
  const Renderer = mockParticleRenderer(counts, 'dispose')
  return { openParticleViewport: vi.fn(async () => new Renderer()) }
})
vi.mock('three/examples/jsm/controls/OrbitControls.js', async () => {
  const { Vector3 } = await import('@salplabs/scene')
  return {
    OrbitControls: class {
      target = new Vector3()
      addEventListener() {}
      update() {}
      dispose() {}
    }
  }
})
vi.mock('@salplabs/particle-renderer', async original => {
  // The traces behind the Timeline run the real simulator; only the stage is faked.
  const real = await original<typeof import('@salplabs/particle-renderer')>()
  return {
    ...real,
    ParticleRuntime: class {
      diagnostics = []
      effect = {
        definition: { rateMode: 'steady' },
        activeParticleCount: 0,
        timeSeconds: 0,
        elapsedTimeSeconds: 0,
        textureStatus: { state: 'ready', resolvedPath: 'RP/textures/smoke.png' },
        emit() {}
      }
      effects = new Set([this.effect])
      async loadEffect() {
        return this.effect
      }

      async seek(time: number) {
        this.effect.timeSeconds = this.effect.elapsedTimeSeconds = time
      }

      async reset() {
        this.effect.timeSeconds = 0
      }

      async play() {}
      pause() {}
      setCamera() {}
      advance() {}
      dispose() {}
    }
  }
})
const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.unstubAllGlobals()
})
const source = JSON.stringify({
  format_version: '1.10.0',
  particle_effect: {
    description: {
      identifier: 'test:smoke',
      basic_render_parameters: { material: 'particles_alpha', texture: 'textures/smoke' }
    },
    components: {
      'minecraft:emitter_rate_steady': { spawn_rate: 5 },
      'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
    }
  }
})
async function fixture(initialSource = source, extra: Record<string, unknown> = {}) {
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const preview = createPreviewResource('particle-preview', (runtime: { dispose(): void }) =>
    runtime.dispose()
  )
  const context = {
    readText: async () => initialSource,
    parseJsonc: async (text: string) => JSON.parse(text),
    readBytes: async () => new Uint8Array(),
    requestLightningCacheData: async () => [],
    ...(extra.context as object)
  }
  const f = await documentStudioFixture('particle-edit', initialSource, () => ({
    path: 'RP/particles/test.json',
    context,
    previewResource: preview as never,
    ...(extra.props as object)
  }))
  f.resource.readJson()
  cleanups.push(() => {
    f.dispose()
    preview.dispose()
  })
  return f
}
const spawnRate = (f: Awaited<ReturnType<typeof fixture>>) =>
  JSON.parse(f.resource.source.value).particle_effect.components['minecraft:emitter_rate_steady']
    .spawn_rate

async function mounted(initialSource = source, extra: Record<string, unknown> = {}) {
  const f = await fixture(initialSource, extra)
  const view = render(() => <ParticleEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await vi.waitFor(() => {
    flush()
    expect(view.getByRole('region', { name: 'Recipe' })).toBeTruthy()
  })
  return { f, view }
}

async function settle(f: Awaited<ReturnType<typeof fixture>>) {
  await f.resource.flush()
  flush()
  await settledTick()
  flush()
}

type View = Awaited<ReturnType<typeof mounted>>['view']
type Fixture = Awaited<ReturnType<typeof fixture>>
async function openSection(view: View, f: Fixture, name: string) {
  fireEvent.click(view.getByRole('button', { name: new RegExp(`^${name}`), expanded: false }))
  await settle(f)
}

it('mounts the Recipe and Timeline and keeps the canvas stable through edits', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  cleanups.push(() => capture.stop())
  counts.renderer = counts.dispose = 0
  const f = await fixture()
  const view = render(() => <ParticleEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await vi.waitFor(() => {
    flush()
    expect(view.container.querySelector('canvas'), view.container.textContent ?? '').toBeTruthy()
    expect(counts.renderer).toBe(1)
  })
  f.setChrome(f.adapter.handle())
  const canvas = view.container.querySelector('canvas')
  // Closed sections say what they do on their title line.
  view.getAllByText('5/s')
  await openSection(view, f, 'Emit')
  // Dragging Rate is one undo step.
  const rate = view.getByRole('spinbutton', { name: 'Rate' })
  const handle = rate.parentElement!.querySelector<HTMLElement>('[data-slot="scrub-handle"]')!
  const pointer = (target: EventTarget, type: string, values: Record<string, unknown>) => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { button: 0, pointerId: 1, clientX: 0, clientY: 0, ...values })
    target.dispatchEvent(event)
  }
  pointer(handle, 'pointerdown', { clientX: 0 })
  pointer(document, 'pointermove', { clientX: 10 })
  await settle(f)
  pointer(document, 'pointermove', { clientX: 90 })
  await f.resource.flush()
  pointer(document, 'pointerup', { clientX: 90 })
  // Browsers end a drag with a click, which the handle swallows.
  fireEvent.click(handle)
  await settle(f)
  expect(spawnRate(f)).not.toBe(5)
  expect(f.resource.history.undoSize).toBe(1)
  expect(view.container.querySelector('canvas')).toBe(canvas)
  expect(counts.renderer).toBe(1)
  expect(
    capture.events.filter(event =>
      /STRICT_READ_UNTRACKED|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code)
    )
  ).toEqual([])
  await f.adapter.handle()!.undo!()
  await settle(f)
  expect(f.resource.source.value).toBe(source)
  view.unmount()
  expect(counts.dispose).toBe(1)
})

const components = (f: Fixture) => JSON.parse(f.resource.source.value).particle_effect.components

it('types a value and changes its kind in the strip under the row', async () => {
  const { f, view } = await mounted()
  await openSection(view, f, 'Emit')
  const rate = view.getByRole('spinbutton', { name: 'Rate' })
  fireEvent.focus(rate)
  fireEvent.input(rate, { target: { value: '12' } })
  fireEvent.keyDown(rate, { key: 'Enter' })
  await settle(f)
  expect(spawnRate(f)).toBe(12)
  fireEvent.click(view.getByRole('button', { name: 'Rate: Fixed' }))
  await settle(f)
  // Before a particle exists there is no life to change over, and the strip says so.
  expect(view.getByText('Read by the emitter, before a particle has a life.')).toBeTruthy()
  fireEvent.click(view.getByRole('radio', { name: 'Random' }))
  await settle(f)
  expect(spawnRate(f)).toBe('math.random(12, 12)')
  expect(view.getByRole('spinbutton', { name: 'Rate maximum' })).toBeTruthy()
  await f.adapter.handle()!.undo!()
  await settle(f)
  expect(spawnRate(f)).toBe(12)
})

it('opens a plain number as a formula without writing the file first', async () => {
  const { f, view } = await mounted()
  await openSection(view, f, 'Emit')
  fireEvent.click(view.getByRole('button', { name: 'Rate: Fixed' }))
  await settle(f)
  fireEvent.click(view.getByRole('radio', { name: 'Molang' }))
  await settle(f)
  expect(view.getByRole('button', { name: 'Rate: Molang' })).toBeTruthy()
  expect(view.queryByRole('spinbutton', { name: 'Rate' })).toBeNull()
  expect(f.resource.source.value).toBe(source)
  fireEvent.click(view.getByRole('radio', { name: 'Fixed' }))
  await settle(f)
  expect(view.getByRole('spinbutton', { name: 'Rate' })).toBeTruthy()
  expect(spawnRate(f)).toBe(5)
})

it('shows a formula the way it was written', async () => {
  const written = '4 - variable.particle_random_1 * 2'
  const { f, view } = await mounted(
    source.replace('"max_lifetime":2', `"max_lifetime":"${written}"`)
  )
  await openSection(view, f, 'End')
  fireEvent.click(view.getByRole('button', { name: 'Lifetime: Random' }))
  await settle(f)
  fireEvent.click(view.getByRole('radio', { name: 'Molang' }))
  await settle(f)
  expect(view.getByRole('group', { name: 'Lifetime' }).textContent).toContain(written)
})

it('gives both sides of the sprite one random, so it stays square', async () => {
  const { f, view } = await mounted()
  fireEvent.click(view.getByRole('button', { name: 'Size: Fixed' }))
  await settle(f)
  fireEvent.click(view.getByRole('radio', { name: 'Random' }))
  await settle(f)
  const size = components(f)['minecraft:particle_appearance_billboard'].size
  expect(size[0]).toBe('math.lerp(0.2, 0.2, v.particle_random_1)')
  expect(size[1]).toBe(size[0])
})

it('switches how particles spawn in one edit', async () => {
  const { f, view } = await mounted()
  await openSection(view, f, 'Emit')
  fireEvent.click(view.getByRole('radio', { name: 'Burst' }))
  await settle(f)
  expect(components(f)['minecraft:emitter_rate_steady']).toBeUndefined()
  expect(components(f)['minecraft:emitter_rate_instant']).toEqual({ num_particles: 20 })
  expect(f.resource.history.undoSize).toBe(1)
})

it('shows one particle from birth to death on its own clock', async () => {
  const { f, view } = await mounted()
  await vi.waitFor(() => {
    flush()
    expect(view.getByRole('slider', { name: 'Particle age playhead' })).toBeTruthy()
  })
  await settle(f)
  expect(view.getByRole('slider', { name: 'Effect playhead' })).toBeTruthy()
  expect(view.getByText('One particle')).toBeTruthy()
  for (const lane of ['Emitting', 'Alive', 'Color', 'Size', 'Opacity', 'Speed'])
    view.getAllByText(lane)
})

it('sets the test situation without touching the file', async () => {
  const { f, view } = await mounted()
  fireEvent.click(view.getByRole('button', { name: /^Scenario: values/ }))
  await settle(f)
  fireEvent.click(view.getByRole('radio', { name: 'Walk' }))
  await settle(f)
  expect(view.getByText('This effect takes nothing from the game.')).toBeTruthy()
  expect(view.getByRole('group', { name: 'Saved scenarios' })).toBeTruthy()
  expect(view.getAllByRole('radio', { name: 'Walk', checked: true }).length).toBe(2)
  expect(f.resource.source.value).toBe(source)
  fireEvent.click(view.getByRole('button', { name: 'Recipe' }))
  await settle(f)
  expect(view.getByRole('region', { name: 'Recipe' })).toBeTruthy()
})

it('keeps the stage clear until something moves on it', async () => {
  const { f, view } = await mounted()
  const stageBar = () => view.queryByRole('group', { name: 'Preview controls' })
  expect(stageBar()).toBeNull()
  for (const name of ['Rest', 'Walk', 'Sprint'])
    expect(view.queryByRole('radio', { name })).toBeNull()

  const scenario = within(view.getByRole('toolbar', { name: 'Viewport' })).getByRole('button', {
    name: /^Scenario/
  })
  fireEvent.click(scenario)
  await settle(f)
  expect(scenario.getAttribute('aria-pressed')).toBe('true')
  expect(view.getByRole('group', { name: 'Saved scenarios' })).toBeTruthy()
  for (const name of ['Walk', 'Sprint']) {
    fireEvent.click(view.getAllByRole('radio', { name }).at(-1)!)
    await settle(f)
    expect(within(stageBar()!).getByRole('radio', { name, checked: true })).toBeTruthy()
  }
  // The Timeline has the transport.
  expect(within(stageBar()!).queryByRole('button', { name: /^(Play|Pause)$/ })).toBeNull()
  fireEvent.click(within(stageBar()!).getByRole('radio', { name: 'Rest' }))
  await settle(f)
  expect(stageBar()).toBeNull()
})

it('keeps the movement control while the keyboard is in it', async () => {
  const { f, view } = await mounted()
  const bar = () => view.queryByRole('group', { name: 'Preview controls' })
  fireEvent.click(view.getByRole('button', { name: /^Scenario/ }))
  await settle(f)
  fireEvent.click(view.getByRole('radio', { name: 'Walk' }))
  await settle(f)
  const walk = within(bar()!).getByRole('radio', { name: 'Walk' })
  walk.focus()
  fireEvent.keyDown(walk, { key: 'ArrowLeft' })
  await settle(f)
  const rest = within(bar()!).getByRole('radio', { name: 'Rest', checked: true })
  expect(document.activeElement).toBe(rest)
  rest.blur()
  await settle(f)
  expect(bar()).toBeNull()
})

it.each([
  ['opens with the value of a restored draft', source.replace(':5', ':7'), '7/s'],
  ['opens a restored draft that is broken', '{"particle_effect": ', 'This file is not valid JSON.']
])('%s', async (_, draft, shown) => {
  const f = await fixture()
  await f.resource.restoreDraft(draft, source, source)
  const view = render(() => <ParticleEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await opens(() => view.queryByRole('status', { name: 'Loading Particle Studio' }))
  expect(view.container.textContent).toContain(shown)
  expect(f.resource.snapshot()).toMatchObject({ source: draft, dirty: true })
})

it('stands still while it waits behind another tab', async () => {
  const f = await fixture()
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame))
  const [isShown, show] = createSignal(true)
  const view = render(() => (
    <ViewShown value={isShown}>
      <ParticleEditor model={f.model()} />
    </ViewShown>
  ))
  cleanups.push(view.unmount)
  /** Whether the stage goes on by itself. At rest it may draw a few frames more. */
  const plays = () => {
    for (let round = 0; round < 10; round++)
      for (const frame of frames.splice(0)) frame(performance.now())
    return frames.length > 0
  }
  await vi.waitFor(() => {
    flush()
    expect(plays()).toBe(true)
  })
  show(false)
  flush()
  expect(plays()).toBe(false)
  show(true)
  flush()
  expect(plays()).toBe(true)
})

it('plays from the stage while the Timeline is closed', async () => {
  const { f, view } = await mounted()
  const { panels } = f.adapter.handle() as unknown as {
    panels: { setOpen(id: string, open: boolean): void }
  }
  panels.setOpen('timeline', false)
  await settle(f)
  const stageBar = within(view.getByRole('group', { name: 'Preview controls' }))
  expect(stageBar.getByRole('button', { name: /^(Play|Pause)$/ })).toBeTruthy()
  expect(stageBar.queryByRole('radio')).toBeNull()
  panels.setOpen('timeline', true)
  await settle(f)
  expect(view.queryByRole('group', { name: 'Preview controls' })).toBeNull()
})

it('enables Edit Texture from the actual preview resolution before texture indexing finishes', async () => {
  const onOpenTexture = vi.fn()
  const onStateChange = vi.fn<(state: ParticleEditorActionState) => void>()
  const f = await fixture(source, { props: { onOpenTexture, onStateChange } })
  const view = render(() => <ParticleEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await vi.waitFor(() => {
    expect(onStateChange).toHaveBeenCalledWith(
      expect.objectContaining({ texturePath: 'RP/textures/smoke.png' })
    )
  })
  const state = onStateChange.mock.calls.at(-1)![0]
  const groups = createParticleEditorActions(state, f.adapter.handle()!)
  const action = groups
    .flatMap(group => group.actions ?? [])
    .find(action => action.id === 'particle.texture.edit')!
  expect(typeof action.disabled === 'function' ? action.disabled() : action.disabled).toBe(false)
  action.run?.()
  expect(onOpenTexture).toHaveBeenCalledWith('RP/textures/smoke.png')
})

it('reports the camera view that was just chosen', async () => {
  const onStateChange = vi.fn<(state: ParticleEditorActionState) => void>()
  const { f } = await mounted(source, { props: { onStateChange } })
  await vi.waitFor(() => expect(onStateChange.mock.lastCall?.[0].ready).toBe(true))
  f.adapter.handle()!.capabilities!.viewport!.setCameraView!('top')
  await settle(f)
  expect(onStateChange.mock.lastCall![0].cameraView).toBe('top')
})

it('shows and resolves external source conflicts without leaving the inspector', async () => {
  const { f, view } = await mounted()
  const local = source.replace('spawn_rate":5', 'spawn_rate":9')
  const external = source.replace('test:smoke', 'test:external')
  await f.resource.commit(local, { allowInvalid: true })
  expect(await f.resource.applyExternal(external)).toBe('conflict')
  flush()
  await settledTick()
  expect(view.getByText('Source changed externally. Your visual edits are preserved.')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Keep my edits' }))
  await settle(f)
  expect(f.resource.snapshot().sourceConflict).toBe(false)
  expect(f.resource.snapshot().source).toBe(local)
  f.resource.setEditError('A texture update failed')
  flush()
  expect(view.getByText('A texture update failed')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Dismiss message' }))
  flush()
  expect(f.resource.snapshot().editError).toBeNull()
})

it('refuses to rename an event to a taken name and says why', async () => {
  const withEvents = JSON.parse(source)
  withEvents.particle_effect.events = { a: { expression: 'v.x = 1;' }, b: { expression: '' } }
  const initial = JSON.stringify(withEvents)
  const { f, view } = await mounted(initial)
  await openSection(view, f, 'Events')
  fireEvent.click(view.getByRole('button', { name: /^a/ }))
  await settle(f)
  const name = view.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
  fireEvent.input(name, { target: { value: 'b' } })
  fireEvent.blur(name)
  await settle(f)
  expect(view.getByText('An event named “b” already exists.')).toBeTruthy()
  expect(name.value).toBe('a')
  expect(f.resource.source.value).toBe(initial)
})

const ENTITIES: Record<string, unknown> = {
  'RP/entity/imp.json': {
    'minecraft:client_entity': {
      description: {
        identifier: 'demo:imp',
        particle_effects: { puff: 'test:smoke' },
        animations: { wave: 'animation.imp.wave' }
      }
    }
  },
  'RP/entity/cat.json': {
    'minecraft:client_entity': {
      description: { identifier: 'demo:cat', particle_effects: { trail: 'test:smoke' } }
    }
  },
  'RP/animations/imp.json': {
    animations: {
      'animation.imp.wave': { particle_effects: { '0.5': { effect: 'puff', locator: 'hand' } } }
    }
  }
}
const usedByTwo = () => ({
  context: {
    readText: async (path: string) => (path in ENTITIES ? JSON.stringify(ENTITIES[path]) : source),
    writeText: vi.fn(async (_path: string, _text: string) => {}),
    listFiles: async () => ['RP/particles/test.json'],
    entities: {
      requestLightningFindMultiple: async () => ['RP/entity/imp.json', 'RP/entity/cat.json'],
      requestLightningFind: async ({ fileType }: { fileType: string }) =>
        fileType === 'clientAnimation' ? ['RP/animations/imp.json'] : [],
      requestModelAssets: async () => ({ seedIdentifiers: [], owners: [] })
    }
  },
  props: { onOpenWith: vi.fn() }
})

it('lists what fires the effect, leads back to Model Studio and duplicates a shared effect', async () => {
  const extra = usedByTwo()
  const { f, view } = await mounted(source, extra)
  await vi.waitFor(() => {
    flush()
    expect(view.getByRole('button', { name: /^Fired by/ }).textContent).toContain('cat, imp')
  })
  await openSection(view, f, 'Fired by')
  expect(view.getByText(/^2 entities use this effect/)).toBeTruthy()
  expect(view.getByText('No clip or controller fires it.')).toBeTruthy()
  const user = view.getByRole('button', { name: 'demo:imp' })
  fireEvent.pointerOver(user, { pointerType: 'mouse', clientX: 8 })
  const hint = await within(document.body).findByRole('tooltip')
  expect(hint.textContent).toBe('RP/entity/imp.json')
  fireEvent.click(user)
  flush()
  await vi.waitFor(() => expect(within(document.body).queryByRole('tooltip')).toBeNull())
  fireEvent.click(
    within(view.getByRole('list', { name: 'Where demo:imp fires it' })).getByRole('button')
  )
  expect(extra.props.onOpenWith).toHaveBeenLastCalledWith('model-edit', 'RP/entity/imp.json', {
    focusPart: { kind: 'clip', id: 'animation.imp.wave' }
  })
  // Testing on the entity attaches the effect where the entity fires it, and writes nothing.
  fireEvent.click(view.getByRole('button', { name: 'Test on demo:imp' }))
  await settle(f)
  const entity = { path: 'RP/entity/imp.json', identifier: 'demo:imp', locator: 'hand' }
  fireEvent.click(view.getByRole('button', { name: 'Duplicate' }))
  await vi.waitFor(() => expect(extra.context.writeText).toHaveBeenCalled())
  const [path, text] = extra.context.writeText.mock.calls[0]!
  expect(path).toBe('RP/particles/smoke_copy.particle.json')
  expect(text).toBe(source.replace('test:smoke', 'test:smoke_copy'))
  await vi.waitFor(() =>
    expect(extra.props.onOpenWith).toHaveBeenLastCalledWith('particle-edit', path, {
      testEntity: entity
    })
  )
  expect(f.resource.source.value).toBe(source)
})

it('keeps the mounted particle studio when the project becomes readonly', async () => {
  const { f, view } = await mounted()
  const handle = f.adapter.handle()
  const recipe = view.getByRole('region', { name: 'Recipe' })
  f.setReadonly(true)
  await settle(f)
  expect(view.getByText(/cannot be edited here/)).toBeTruthy()
  expect(view.getByRole('region', { name: 'Recipe' })).toBe(recipe)
  expect(f.adapter.handle()).toBe(handle)
})

it('shows a vanilla effect without letting it be edited', async () => {
  const extra = usedByTwo()
  const { f, view } = await mounted(source, {
    ...extra,
    props: { ...extra.props, readonly: true }
  })
  expect(view.getByText(/cannot be edited here/)).toBeTruthy()
  await openSection(view, f, 'Emit')
  const rate = view.getByRole('spinbutton', { name: 'Rate' }) as HTMLInputElement
  expect(rate.readOnly).toBe(true)
  const templates = view.getByRole('button', { name: 'Start from a template' })
  expect(templates.matches('[disabled], [aria-disabled="true"]')).toBe(true)
})

it('shows the effects an effect starts as parts, each with its own recipe', async () => {
  const effect = (identifier: string, body: Record<string, unknown>) => ({
    particle_effect: {
      description: { identifier, basic_render_parameters: { texture: 'textures/smoke' } },
      ...body
    }
  })
  const flash = JSON.stringify(
    effect('test:flash', {
      events: {
        boom: {
          sequence: [
            { particle_effect: { effect: 'test:debris', type: 'emitter' } },
            { particle_effect: { effect: 'test:gone', type: 'emitter' } }
          ]
        }
      },
      components: {
        'minecraft:emitter_rate_instant': { num_particles: 1 },
        'minecraft:emitter_lifetime_events': { creation_event: 'boom' },
        'minecraft:particle_lifetime_expression': { max_lifetime: 1 }
      }
    })
  )
  // Debris starts the flash again: it is listed once.
  const debris = JSON.stringify(
    effect('test:debris', {
      events: { again: { particle_effect: { effect: 'test:flash', type: 'emitter' } } },
      components: {
        'minecraft:emitter_rate_steady': { spawn_rate: 5 },
        'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
      }
    })
  )
  const files: Record<string, string> = {
    'RP/particles/test.json': flash,
    'RP/particles/debris.json': debris
  }
  const child = createDocumentResource({
    identity: 'document:debris',
    path: 'RP/particles/debris.json',
    initialSource: debris
  })
  child.readJson()
  await child.flush()
  cleanups.push(() => child.dispose())
  const { f, view } = await mounted(flash, {
    context: {
      readText: async (path: string) => {
        if (path in files) return files[path]!
        throw new Error('missing')
      },
      entities: {
        requestLightningFind: async ({ matches }: { matches: string[] }) =>
          matches[0] === 'test:flash'
            ? ['RP/particles/test.json']
            : matches[0] === 'test:debris'
              ? ['RP/particles/debris.json']
              : [],
        requestLightningFindMultiple: async () => []
      }
    },
    props: {
      links: { open: () => child, opened: () => [child], flush: async () => {} }
    }
  })
  const rows = () =>
    [...view.container.querySelectorAll('[role="treeitem"]')].map(row => row.textContent)
  await vi.waitFor(() => {
    flush()
    expect(rows()).toEqual([
      expect.stringContaining('flash'),
      expect.stringContaining('debris'),
      expect.stringContaining('gone (not found)')
    ])
  })
  fireEvent.mouseDown(view.getByText('debris'))
  const recipe = await vi.waitFor(() => {
    flush()
    const region = view.getByRole('region', { name: 'Recipe' })
    expect(within(region).getByText('debris.json')).toBeTruthy()
    return region
  })
  const emit = within(recipe).getByRole('button', { name: /^Emit/ })
  if (emit.getAttribute('aria-expanded') !== 'true') fireEvent.click(emit)
  flush()
  const rate = view.getByRole('spinbutton', { name: 'Rate' }) as HTMLInputElement
  fireEvent.input(rate, { target: { value: '12' } })
  fireEvent.blur(rate)
  await vi.waitFor(async () => {
    await child.flush()
    flush()
    expect(
      JSON.parse(child.source.value).particle_effect.components['minecraft:emitter_rate_steady']
        .spawn_rate
    ).toBe(12)
  })
  // Only the linked file changed.
  expect(f.resource.source.value).toBe(flash)

  const solo = view.getByRole('button', { name: 'Solo debris' })
  fireEvent.click(solo)
  flush()
  expect(solo.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(view.getByRole('button', { name: 'Mute flash' }))
  flush()
  expect(view.getByRole('button', { name: 'Show flash' })).toBeTruthy()
  expect(child.source.value).not.toBe(debris)
  expect(f.resource.source.value).toBe(flash)
})

it('opens a new file on the examples and starts from the one picked', async () => {
  const vanilla: string[] = []
  const { f, view } = await mounted('{}', { context: { listVanilla: async () => [...vanilla] } })
  const examples = await vi.waitFor(() => {
    flush()
    return view.getByRole('list', { name: 'Templates' })
  })
  for (const name of ['Campfire smoke', 'Rain', 'Aura', 'Sparkle burst', 'Trail', 'Flipbook'])
    expect(within(examples).getByRole('button', { name })).toBeTruthy()
  // The game's effects join once a release is installed, without opening the examples again.
  expect(view.queryByPlaceholderText("Search the game's effects")).toBeNull()
  vanilla.push('__vanilla__/a/resource_pack/particles/totem.json')
  previewReleaseChanged()
  await vi.waitFor(() => {
    flush()
    expect(view.getByPlaceholderText("Search the game's effects")).toBeTruthy()
  })
  fireEvent.click(within(examples).getByRole('button', { name: 'Trail' }))
  await vi.waitFor(async () => {
    await settle(f)
    expect(view.getByRole('radio', { name: 'Walk' }).getAttribute('aria-checked')).toBe('true')
  })
  const effect = JSON.parse(f.resource.source.value).particle_effect
  // A copy without an identifier could not be used; the file's name gives it one.
  expect(effect.description.identifier).toBe('custom:test')
  expect(effect.components['minecraft:emitter_rate_steady'].spawn_rate).toBe(30)
})

it('draws a value over life in the graph editor', async () => {
  const { f, view } = await mounted()
  fireEvent.click(view.getByRole('button', { name: 'Graph editor' }))
  flush()
  fireEvent.click(await view.findByRole('button', { name: 'Change size over life' }))
  const type = await vi.waitFor(async () => {
    await settle(f)
    return view.getByRole('radiogroup', { name: 'Curve type' })
  })
  const curves = () =>
    Object.values(JSON.parse(f.resource.source.value).particle_effect.curves ?? {})
  // A straight ramp needs no curve in the file until it bends.
  expect(curves()).toHaveLength(0)
  fireEvent.click(within(type).getByRole('radio', { name: 'Bézier' }))
  await vi.waitFor(async () => {
    await settle(f)
    expect(curves()).toEqual([expect.objectContaining({ type: 'bezier' })])
  })
  fireEvent.click(view.getByRole('button', { name: 'Graph editor' }))
  flush()
  expect(view.queryByRole('radiogroup', { name: 'Curve type' })).toBeNull()
})

it('opens unattached, or on the entity another studio opened it from', async () => {
  const plain = await mounted()
  fireEvent.click(plain.view.getByRole('button', { name: /^Scenario/ }))
  flush()
  expect(plain.view.queryByRole('button', { name: 'Remove' })).toBeNull()
  plain.view.unmount()

  const { view } = await mounted(source, {
    props: { testEntity: { path: 'RP/entity/imp.json', identifier: 'demo:imp', locator: null } }
  })
  const stageBar = view.getByRole('group', { name: 'Preview controls' })
  expect(within(stageBar).getByRole('radio', { name: 'Rest', checked: true })).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: /^Scenario/ }))
  flush()
  expect(view.getByText('demo:imp')).toBeTruthy()
})

it('keeps the camera when its tab comes back', async () => {
  const f = await fixture()
  const open = async () => {
    orbits.length = 0
    const view = render(() => <ParticleEditor model={f.model()} />)
    cleanups.push(view.unmount)
    await vi.waitFor(() => {
      flush()
      expect(view.getByRole('region', { name: 'Recipe' })).toBeTruthy()
      expect(orbits).toHaveLength(1)
    })
    // The effect is traced and framed a little later.
    await new Promise(resolve => setTimeout(resolve, 300))
    await settle(f)
    return { view, orbit: orbits[0]! }
  }
  const camera = ({ object, target }: (typeof orbits)[number]) => [
    ...object.position.toArray(),
    ...target.toArray()
  ]
  const first = await open()
  const framed = camera(first.orbit)
  first.orbit.object.position.set(300, 200, 100)
  first.orbit.target.set(7, 8, 9)
  first.orbit.update()
  const left = camera(first.orbit)
  expect(left).not.toEqual(framed)
  first.view.unmount()

  const second = await open()
  camera(second.orbit).forEach((value, index) => expect(value).toBeCloseTo(left[index]!, 5))
  second.view.unmount()

  // The entity it was framed with is gone meanwhile.
  const viewState = f.session()!.viewState as {
    framed: { shown: string | null; entity: string | null }
    previewSettings: { entity: unknown }
  }
  const entity = { path: 'RP/entity/gone.json', identifier: 'demo:gone', locator: null }
  viewState.framed = { ...viewState.framed, shown: entity.path, entity: entity.path }
  viewState.previewSettings = { ...viewState.previewSettings, entity }
  const third = await open()
  camera(third.orbit).forEach((value, index) => expect(value).toBeCloseTo(left[index]!, 5))
  // It no longer waits for that entity, so the next one is framed.
  third.view.unmount()
  expect(viewState.framed).toMatchObject({ shown: null, entity: entity.path })
})

it.each([
  ['a file that is not JSON', '{ "particle_effect": ', {}],
  ['a file without an effect', '[]', {}],
  ['no project', source, { props: { context: null } }],
  ['a project that is still indexed', source, { context: { indexReady: () => false } }],
  [
    'files that cannot be read',
    source,
    {
      context: {
        readText: () => Promise.reject(new Error('gone')),
        requestLightningCacheData: () => Promise.reject(new Error('gone'))
      }
    }
  ]
])('opens with %s', async (_what, initialSource, extra) => {
  const f = await fixture(initialSource, extra)
  const view = render(() => <ParticleEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await opens(() => view.queryByRole('status', { name: 'Loading Particle Studio' }))
})

it('opens when the stage cannot start', async () => {
  const { openParticleViewport } =
    await import('../../../app/features/particle/runtime/particleViewport')
  vi.mocked(openParticleViewport).mockRejectedValueOnce(new Error('no graphics card'))
  const f = await fixture()
  const view = render(() => <ParticleEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await opens(() => view.queryByRole('status', { name: 'Loading Particle Studio' }))
})
