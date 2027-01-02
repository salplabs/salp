import { fireEvent, within } from '@testing-library/dom'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDialogueTab } from '~/features/dialogue/dialogueContracts'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { createModelEditTab } from '~/features/model/modelContracts'
import { createParticleEditTab } from '~/features/particle/particleContracts'
import { createStructureTab } from '~/features/structure/structureContracts'
import { createTextureTab } from '~/features/texture/textureContracts'
import type { StructureResource } from '~/features/structure/structureResource'
import type { TextureResource } from '~/features/texture/textureEditorResource'
import type { WorldPreviewResource } from '~/features/world/worldResource'
import { createWorldTab } from '~/features/world/worldContracts'
import { encodeImageBytes } from '~/shared/image/imageCodec'
import { linkedFilesOf } from './linkedFiles'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import { fakeStructureSession } from './studioRenderers.fixture'
import { TapeReader } from '@salplabs/json-source/tape'
import { formRow } from '../../../test/jsonForm'
import { createKeptStudios, type KeptStudios } from './keptStudios'
import { closeGroups, openGroup, watchHiddenViews } from './studioGroup.fixture'

vi.mock('~/features/model/loadModelViewer', async () => {
  const { fakeModelViewer } = await import('./studioRenderers.fixture')
  return { loadModelViewer: async () => fakeModelViewer }
})
vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: async () => 'geometry',
  bedrockFileType: () => 'geometry'
}))
vi.mock('~/features/particle/runtime/particleViewport', async () => {
  const { mockParticleRenderer } = await import('../../../test/particleRenderer')
  const Renderer = mockParticleRenderer({ renderer: 0, dispose: 0 }, 'dispose')
  return { openParticleViewport: async () => new Renderer() }
})
vi.mock('~/features/voxel-studio/engine/voxelRenderer', async () => {
  const { fakeVoxelRenderer } = await import('./studioRenderers.fixture')
  return { createVoxelRenderer: fakeVoxelRenderer }
})
vi.mock('~/features/shared/vanillaModelCatalog', () => ({
  loadVanillaModelCatalog: async () => {}
}))
vi.mock('@salplabs/ide-runtime/browser/world', async original => {
  const { fakeWorldSession } = await import('./studioRenderers.fixture')
  return { ...(await original<object>()), openWorldSession: async () => fakeWorldSession() }
})

beforeEach(() => {
  const context = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'getImageData'
          ? () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) })
          : key === 'measureText'
            ? () => ({ width: 1 })
            : key === 'canvas'
              ? undefined
              : () => {},
      set: () => true
    }
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => context as CanvasRenderingContext2D
  )
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number
      ) {}
    }
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  HTMLElement.prototype.scrollTo ??= () => {}
})
afterEach(() => {
  closeGroups()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const geometry = (bone: string) =>
  JSON.stringify({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: bone,
            pivot: [0, 0, 0],
            cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }]
          }
        ]
      }
    ]
  })
const particle = (rate: number) =>
  JSON.stringify({
    format_version: '1.10.0',
    particle_effect: {
      description: {
        identifier: 'test:smoke',
        basic_render_parameters: { material: 'particles_alpha', texture: 'textures/smoke' }
      },
      components: {
        'minecraft:emitter_rate_steady': { spawn_rate: rate },
        'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
      }
    }
  })
const dialogue = (text: string) =>
  JSON.stringify({
    format_version: '1.17.0',
    'minecraft:npc_dialogue': { scenes: [{ scene_tag: 'first', npc_name: 'Guide', text }] }
  })
const image = (width: number) =>
  encodeImageBytes('RP/textures/test.png', {
    width,
    height: 1,
    data: new Uint8ClampedArray(width * 4).fill(255)
  } as ImageData)

type Group = ReturnType<typeof openGroup>
type Studio = {
  /** The files of the project. */
  files():
    | Record<string, string | Uint8Array<ArrayBuffer>>
    | Promise<Record<string, string | Uint8Array<ArrayBuffer>>>
  services?: object
  tab(group: Group): EditorTab
  /** Waits until the studio is built and returns what it shows. */
  content(group: Group): string
  /** Changes what it shows, from outside. */
  change(group: Group): Promise<unknown> | unknown
  before: string
  after: string
  /** A field for text of the file, and what somebody types there. */
  field?(view: HTMLElement): HTMLInputElement
  typed?: string
}
const setText = (path: string, text: string) => (group: Group) =>
  group.registry.documentAt(path)!.commit(text)
const inputs = (group: Group) =>
  [...(group.view()?.querySelectorAll<HTMLInputElement>('input, textarea') ?? [])]
    .map(input => input.value)
    .join('|') + group.view()?.textContent

const studios: Record<string, Studio> = {
  model: {
    files: () => ({ 'RP/models/test.geo.json': geometry('before') }),
    tab: () => createModelEditTab({ path: 'RP/models/test.geo.json', preview: false }),
    content: inputs,
    change: setText('RP/models/test.geo.json', geometry('after')),
    before: 'before',
    after: 'after',
    field: view => {
      const parts = within(view)
      fireEvent.mouseDown(parts.getByRole('treeitem', { name: /before/ }))
      flush()
      return parts.getByDisplayValue('before')
    },
    typed: 'typed'
  },
  particle: {
    files: () => ({ 'RP/particles/test.json': particle(1234) }),
    tab: () => createParticleEditTab({ path: 'RP/particles/test.json' }),
    content: inputs,
    change: setText('RP/particles/test.json', particle(5678)),
    before: '1234',
    after: '5678',
    field: view => within(view).getByLabelText('Size W'),
    typed: '0.77'
  },
  dialogue: {
    files: () => ({ 'BP/dialogue/test.json': dialogue('before') }),
    tab: () => createDialogueTab({ path: 'BP/dialogue/test.json' }),
    content: inputs,
    change: setText('BP/dialogue/test.json', dialogue('after')),
    before: 'before',
    after: 'after',
    field: view => within(view).getByDisplayValue('first'),
    typed: 'typed'
  },
  texture: {
    files: async () => ({ 'RP/textures/test.png': new Uint8Array(await image(1)) }),
    tab: () => createTextureTab({ path: 'RP/textures/test.png', preview: false }),
    content: inputs,
    change: async group => {
      const [texture] = group.registry.forPath('RP/textures/test.png')
      await (texture as TextureResource).load(await image(2))
    },
    before: '1×1',
    after: '2×1'
  },
  structure: {
    files: () => ({ 'BP/structures/test.mcstructure': new Uint8Array([1]) }),
    services: { openMcstructureSession: async () => fakeStructureSession() },
    tab: () => createStructureTab({ path: 'BP/structures/test.mcstructure', mode: 'edit' }),
    content: inputs,
    change: group => {
      const [structure] = group.registry.forPath('BP/structures/test.mcstructure')
      return (structure as StructureResource).applyEdits([
        { x: 0, y: 0, z: 0, paletteIndex: 0 }
      ] as never)
    },
    before: 'In this structurestoStone',
    after: 'Gold Block'
  },
  world: {
    files: () => ({ 'config.json': '{}' }),
    tab: () => createWorldTab({ path: 'worlds/test' }),
    content: group =>
      `Staged edits: ${
        within(group.view()!)
          .getByRole('button', { name: 'Revert staged edits' })
          .hasAttribute('disabled')
          ? 'none'
          : 'some'
      }`,
    change: group => {
      const [world] = group.registry.forPath('worlds/test')
      return (world as WorldPreviewResource).applyEdits([
        { x: 0, y: 0, z: 0, block: { name: 'minecraft:stone', states: {} } }
      ] as never)
    },
    before: 'Staged edits: none',
    after: 'Staged edits: some'
  },
  'JSON form': {
    files: () => ({ 'BP/test.json': '{"name":"before"}' }),
    tab: () => createJsonFormTab({ path: 'BP/test.json' }),
    content: inputs,
    change: setText('BP/test.json', '{"name":"after"}'),
    before: 'before',
    after: 'after',
    field: view => {
      fireEvent.click(formRow(view, 'Name').children[1]!)
      return view.querySelector<HTMLInputElement>('textarea.form-field:not([hidden])')!
    },
    typed: 'typed'
  }
}

/** Opens a tab with the studio and waits until it is built. */
async function openStudio(studio: Studio, keptStudios?: KeptStudios) {
  const group = openGroup(
    { 'RP/linked.json': '{}', 'a.json': '{}', 'b.json': '{}', ...(await studio.files()) },
    studio.services,
    keptStudios
  )
  const tab = group.add(studio.tab(group))
  group.show(tab)
  await vi.waitFor(
    () => {
      flush()
      expect(studio.content(group)).toContain(studio.before)
    },
    { timeout: 4_000 }
  )
  await group.settle()
  return { group, tab }
}

it.each(Object.entries(studios))(
  'a hidden %s studio does nothing when its files change, and shows them at once when it is back',
  async (_, studio) => {
    const { group, tab } = await openStudio(studio)
    const linked = linkedFilesOf(group.tabHost.get(tab.id, tab)!)
    linked?.open('RP/linked.json')
    await group.settle()
    const view = group.view()!
    group.show(null)
    await group.settle()
    const runs = watchHiddenViews()
    const drawn = new MutationObserver(() => {})
    drawn.observe(view, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true
    })
    group.requests.length = 0
    await studio.change(group)
    await linked?.open('RP/linked.json').commit('{"changed":true}')
    for (const kind of ['unknown', 'geometry', 'particle', 'texture'] as const)
      group.change(`RP/textures/other.${kind === 'texture' ? 'png' : 'json'}`, '{}', kind)
    await group.settle()
    expect(runs).toEqual([])
    expect(group.requests).toEqual([])
    expect(drawn.takeRecords()).toEqual([])
    group.show(tab)
    // What it draws in this callback is on the screen in the first frame.
    await new Promise(requestAnimationFrame)
    expect(studio.content(group)).toContain(studio.after)
  },
  20_000
)

it.each(
  Object.entries(studios).flatMap(([name, studio]) =>
    studio.field
      ? [[name, 'hides', studio] as const, [name, 'hides and closes', studio] as const]
      : []
  )
)(
  'what somebody typed in a %s studio is there when it %s and comes back',
  async (_, how, studio) => {
    // With so small a limit, only the studio that hid last is kept.
    const { group, tab } = await openStudio(studio, createKeptStudios(1))
    const view = group.view()!
    const field = studio.field!(view)
    field.focus()
    fireEvent.input(field, { target: { value: studio.typed } })
    flush()
    const others = (how === 'hides' ? ['a'] : ['a', 'b']).map(name =>
      group.add(createJsonFormTab({ path: `${name}.json` }))
    )
    for (const other of others) {
      group.show(other)
      await group.settle()
    }
    expect(view.isConnected).toBe(how === 'hides')
    group.show(tab)
    await group.settle()
    expect(studio.content(group)).toContain(studio.typed)
  },
  20_000
)

it('remembers the row of a hidden JSON form while the file changes above it', async () => {
  const { group, tab } = await openStudio({
    ...studios['JSON form']!,
    files: () => ({ 'BP/test.json': '{"first":1,"name":"before"}' })
  })
  fireEvent.click(formRow(group.view()!, 'Name').children[1]!)
  await group.settle()
  const active = () => (group.tabHost.state.current(tab.id) as { jsonForm: object }).jsonForm
  expect(active()).toMatchObject({ active: '/name' })
  // Somebody else keeps the structure of the file up to date meanwhile.
  const document = group.registry.documentAt('BP/test.json')!
  const other = new TapeReader(document.document, () => {})
  group.show(null)
  await group.settle()
  await document.commit('{"zero":{"a":1,"b":2},"first":1,"name":"before"}')
  expect(active()).toMatchObject({ active: '/name' })
  await document.commit('{}')
  expect(active()).toMatchObject({ active: '/name' })
  other.dispose()
})

it('keeps dialogue toolbar actions stable when only the hidden text changed', async () => {
  const { group, tab } = await openStudio(studios.dialogue!)
  group.show(null)
  await group.settle()
  group.states.length = 0
  await studios.dialogue!.change(group)
  group.show(tab)
  await group.settle()
  expect(studios.dialogue!.content(group)).toContain(studios.dialogue!.after)
  expect(group.states).toEqual([])
})
