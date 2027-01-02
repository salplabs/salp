import { editorCatalog } from '../../../test/editors'
// @vitest-environment jsdom
import { createRoot, createSignal, flush, onCleanup } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import { createGroupPanes } from './groupPanes'
import { createKeptStudios, viewBytes } from './keptStudios'
import type { EditorPaneInput } from './pane'

/** The panes as built, in order. */
const panes = vi.hoisted(
  () =>
    [] as {
      input: EditorPaneInput
      saved: number
      disposed: boolean
      isPending: boolean
      flush?: () => void
    }[]
)
const BYTES: Record<string, number> = {
  image: 40,
  'model-edit': 40,
  'particle-edit': 40,
  world: 200
}
vi.mock('./pane', () => ({
  createEditorPane(input: EditorPaneInput) {
    const pane: (typeof panes)[number] = { input, saved: 0, disposed: false, isPending: false }
    panes.push(pane)
    onCleanup(() => (pane.disposed = true))
    const handle = {
      persistTransientState: () => void pane.saved++,
      hasPendingEdits: () => pane.isPending,
      flush: async () => pane.flush?.(),
      get park() {
        const bytes = BYTES[input.tab?.kind ?? '']
        return bytes === undefined ? undefined : () => bytes
      }
    }
    return { pane: () => null, code: () => null, handle: () => handle, handleNow: () => handle }
  }
}))

const FILE = { id: 'file', kind: 'file' } as EditorTab
const TEXTURE = { id: 'texture', kind: 'image' } as EditorTab
const MODEL = { id: 'model', kind: 'model-edit' } as EditorTab
const PARTICLE = { id: 'particle', kind: 'particle-edit' } as EditorTab
const WORLD = { id: 'world', kind: 'world' } as EditorTab
const FLOW = { id: 'flow', kind: 'flow' } as EditorTab

const disposals: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
  panes.length = 0
})

/** As in the app, commands read the tabs from plain state, which is published a little later. */
function openGroup(
  first: EditorTab,
  keptStudios = createKeptStudios(100),
  session: Partial<EditorPaneInput['session']> = {}
) {
  const [tab, show] = createSignal<EditorTab | null>(first)
  let open: readonly EditorTab[] = [FILE, TEXTURE, MODEL, PARTICLE, WORLD, FLOW]
  const [published, publish] = createSignal(open)
  const { studios, shown } = createRoot(stop => {
    disposals.push(stop)
    return createGroupPanes({
      editors: editorCatalog(),
      get tab() {
        return tab()
      },
      session: {
        session: () => null,
        loading: () => false,
        error: () => null,
        retry() {},
        ...session
      },
      services: {} as never,
      actions: {} as never,
      tabHost: {} as never,
      tabIds: () => published().map(tab => tab.id),
      isCurrentTab: current => current === tab(),
      openTabNow: id => open.find(tab => tab.id === id),
      keptStudios
    })
  })
  flush()
  return {
    shown,
    hiddenPane: (id: string) =>
      studios().find(studio => !studio.isShown() && studio.id === id)?.pane,
    hidden: () =>
      studios()
        .filter(studio => !studio.isShown())
        .map(studio => studio.id),
    show(next: EditorTab) {
      show(next)
      flush()
    },
    close(closed: EditorTab) {
      publish((open = open.filter(tab => tab !== closed)))
      flush()
    },
    kept: () => studios().map(studio => studio.id),
    setView: (view: HTMLElement) => studios()[0]!.setView(view),
    /** The pane last built for a tab. */
    paneOf: (tab: EditorTab) => panes.findLast(pane => pane.input.tab === tab)!
  }
}

it('shows a studio again without building it again', () => {
  const group = openGroup(TEXTURE)
  const texture = group.shown()
  group.show(MODEL)
  expect(group.shown()).not.toBe(texture)
  const built = panes.length
  group.show(TEXTURE)
  expect(group.shown()).toBe(texture)
  expect(panes).toHaveLength(built)
})

it('tells only the pane of the tab that its editor loads or failed', () => {
  const group = openGroup(TEXTURE, undefined, { loading: () => true, error: () => 'offline' })
  const states = () => panes.map(({ input }) => [input.session.loading(), input.session.error()])
  expect(states()).toEqual([
    [false, null],
    [true, 'offline']
  ])
  group.show(FILE)
  expect(states()[0]).toEqual([true, 'offline'])
})

it('closes the studios that showed longest ago once the hidden ones hold too much', () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  group.show(MODEL)
  group.show(PARTICLE)
  expect(group.kept()).toEqual(['particle', 'model', 'texture'])
  group.show(FILE)
  expect(group.kept()).toEqual(['particle', 'model'])
  expect(texture.disposed).toBe(true)
  // It saved its state when it was hidden. When it shows again, it is built again.
  expect(texture.saved).toBe(1)
  group.show(TEXTURE)
  expect(group.paneOf(TEXTURE)).not.toBe(texture)
})

it('has one limit for all groups', () => {
  const studios = createKeptStudios(100)
  const groups = [TEXTURE, MODEL, PARTICLE].map(tab => openGroup(tab, studios))
  for (const group of groups) group.show(FILE)
  expect(groups.map(group => group.kept())).toEqual([[], ['model'], ['particle']])
})

it('keeps at most eight, whatever they hold', () => {
  const studios = createKeptStudios()
  const groups = Array.from({ length: 10 }, () => openGroup(MODEL, studios))
  for (const group of groups) group.show(FILE)
  expect(groups.map(group => group.kept().length)).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 1, 1])
})

it('closes an oversized studio even when it is the only hidden one', () => {
  const group = openGroup(WORLD)
  group.show(FILE)
  expect(group.kept()).toEqual([])
  group.show(MODEL)
  group.show(FILE)
  expect(group.kept()).toEqual(['model'])
  group.show(WORLD)
  group.show(FILE)
  expect(group.kept()).toEqual(['model'])
})

it('counts the elements and canvases of a view', () => {
  const view = document.createElement('div')
  view.innerHTML = '<p>Name</p><div><canvas width="100" height="50"></canvas></div>'
  expect(viewBytes(view)).toBe(3 * 4096 + 100 * 50 * 8)
})

it('takes what was typed from the field that has the focus when its studio hides', () => {
  const group = openGroup(MODEL)
  const view = document.body.appendChild(document.createElement('div'))
  const field = view.appendChild(document.createElement('input'))
  const commit = vi.fn()
  field.addEventListener('blur', commit)
  group.setView(view)
  field.focus()
  group.show(FILE)
  expect(commit).toHaveBeenCalledOnce()
  view.remove()
})

it('closes an editor that cannot stay as soon as it is hidden', () => {
  const group = openGroup(FLOW)
  const flow = group.paneOf(FLOW)
  group.show(FILE)
  expect(flow.disposed).toBe(true)
  expect(flow.saved).toBe(1)
})

it('hands the edits of a studio that hides to its document and names it for saving', async () => {
  const group = openGroup(TEXTURE)
  const texture = group.shown()
  const pane = group.paneOf(TEXTURE)
  pane.isPending = true
  pane.flush = vi.fn(() => (pane.isPending = false))
  expect(group.hidden()).toEqual([])
  group.show(MODEL)
  expect(pane.flush).toHaveBeenCalledOnce()
  expect(group.hidden()).toEqual([TEXTURE.id])
  expect(group.hiddenPane(TEXTURE.id)).toBe(texture.pane)
  group.show(TEXTURE)
  expect(group.shown().handle()).toBe(texture.handle())
  expect(group.hidden()).toEqual([MODEL.id])
  await Promise.resolve()
  expect(pane.disposed).toBe(false)
})

it('closes a studio only after its document has taken all edits', async () => {
  const group = openGroup(WORLD)
  const world = group.paneOf(WORLD)
  world.isPending = true
  let isRefused = true
  world.flush = () => {
    if (isRefused) throw new Error('The disk is full.')
    world.isPending = false
  }
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  group.show(TEXTURE)
  group.show(FILE)
  await vi.waitFor(() => expect(report).toHaveBeenCalled())
  report.mockRestore()
  expect(group.kept()).toEqual(['texture', 'world'])
  isRefused = false
  group.show(WORLD)
  group.show(FILE)
  await vi.waitFor(() => {
    flush()
    expect(world.disposed).toBe(true)
  })
  expect(group.kept()).toEqual(['texture'])
})

it('keeps a studio that shows again while its edits are saved', async () => {
  const group = openGroup(MODEL, createKeptStudios(1))
  const model = group.paneOf(MODEL)
  let finish = () => {}
  model.isPending = true
  model.flush = () => new Promise<void>(resolve => (finish = resolve)) as never
  group.show(TEXTURE)
  group.show(FILE)
  group.show(MODEL)
  await Promise.resolve()
  model.isPending = false
  finish()
  await new Promise(resolve => setTimeout(resolve))
  flush()
  expect(model.disposed).toBe(false)
  expect(group.shown()).toBeDefined()
  expect(group.kept()[0]).toBe('model')
})

it('drops a studio as soon as its tab closes', () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  group.show(FILE)
  expect(texture.disposed).toBe(false)
  group.close(TEXTURE)
  expect(group.kept()).toEqual([])
  expect(texture.disposed).toBe(true)
})

it('keeps the tab of a waiting studio and saves its state', () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  expect(texture.input.isShown!()).toBe(true)
  expect(texture.saved).toBe(0)
  group.show(FILE)
  expect(texture.input.tab).toBe(TEXTURE)
  expect(texture.input.isShown!()).toBe(false)
  expect(texture.saved).toBe(1)
})

it('keeps a closing pane while a draft still has no document after flushing', async () => {
  const group = openGroup(FLOW)
  const pane = group.paneOf(FLOW)
  pane.isPending = true
  pane.flush = vi.fn()
  group.show(FILE)
  await Promise.resolve()
  flush()
  expect(pane.flush).toHaveBeenCalledOnce()
  expect(pane.disposed).toBe(false)
  expect(group.hidden()).toEqual([FLOW.id])
})

it('retries a failed handoff while the studio stays hidden', async () => {
  const group = openGroup(TEXTURE)
  const pane = group.paneOf(TEXTURE)
  pane.isPending = true
  pane.flush = vi
    .fn()
    .mockRejectedValueOnce(new Error('busy'))
    .mockImplementation(() => {
      pane.isPending = false
    })
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    group.show(FILE)
    await vi.waitFor(() => expect(pane.isPending).toBe(false))
    expect(pane.flush).toHaveBeenCalledTimes(2)
    expect(group.hidden()).toEqual([TEXTURE.id])
  } finally {
    report.mockRestore()
  }
})

it('shares an unfinished handoff with eviction', async () => {
  const group = openGroup(WORLD)
  const pane = group.paneOf(WORLD)
  pane.isPending = true
  let finish = () => {}
  pane.flush = vi.fn(() => new Promise<void>(resolve => (finish = resolve)))
  group.show(TEXTURE)
  group.show(FILE)
  pane.isPending = false
  finish()
  await vi.waitFor(() => {
    flush()
    expect(pane.disposed).toBe(true)
  })
  expect(pane.flush).toHaveBeenCalledOnce()
})

it('checks for new input before evicting a previously clean studio', async () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  group.show(MODEL)
  texture.isPending = true
  texture.flush = vi.fn()
  group.show(PARTICLE)
  group.show(FILE)
  await Promise.resolve()
  flush()
  expect(texture.flush).toHaveBeenCalledOnce()
  expect(texture.disposed).toBe(false)
})

it('reserves the cache for clean studios while another cannot transfer its input', async () => {
  const group = openGroup(TEXTURE)
  group.show(MODEL)
  const model = group.paneOf(MODEL)
  model.isPending = true
  model.flush = vi.fn()
  group.show(PARTICLE)
  await Promise.resolve()
  group.show(FILE)
  expect(group.kept()).toEqual(['particle', 'model', 'texture'])
  expect(model.disposed).toBe(false)
})

it('keeps the most recently hidden panes when an older transfer finishes last', async () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  let finish = () => {}
  texture.isPending = true
  texture.flush = () => new Promise<void>(resolve => (finish = resolve))
  group.show(MODEL)
  group.show(PARTICLE)
  group.show(FILE)
  expect(group.kept()).toEqual(['particle', 'model', 'texture'])
  texture.isPending = false
  finish()
  await vi.waitFor(() => {
    flush()
    expect(group.kept()).toEqual(['particle', 'model'])
  })
})
