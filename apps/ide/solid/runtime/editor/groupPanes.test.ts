import { createRoot, createSignal, flush, onCleanup } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { GroupStudio } from './groupPanes'
import { createGroupPanes } from './groupPanes'
import type { WorkbenchPaneInput } from './pane'

/** The panes as built, in order. */
const panes = vi.hoisted(
  () => [] as { input: WorkbenchPaneInput; saved: number; disposed: boolean }[]
)
vi.mock('./pane', () => ({
  createWorkbenchPane(input: WorkbenchPaneInput) {
    const pane = { input, saved: 0, disposed: false }
    panes.push(pane)
    onCleanup(() => (pane.disposed = true))
    return { persistTransientState: () => void pane.saved++ }
  }
}))

const FILE = { id: 'file', kind: 'file' } as IdeTab
const TEXTURE = { id: 'texture', kind: 'image' } as IdeTab
const MODEL = { id: 'model', kind: 'model-edit' } as IdeTab
const PARTICLE = { id: 'particle', kind: 'particle-edit' } as IdeTab

let dispose = () => {}
afterEach(() => {
  dispose()
  panes.length = 0
})

/** As in the app, commands read the tabs from plain state, which is published a little later. */
function openGroup(first: IdeTab) {
  const [tab, show] = createSignal<IdeTab | null>(first)
  let open: readonly IdeTab[] = [FILE, TEXTURE, MODEL, PARTICLE]
  const [published, publish] = createSignal(open)
  let studios: readonly GroupStudio[] = []
  const active = createRoot(stop => {
    dispose = stop
    return createGroupPanes({
      get tab() {
        return tab()
      },
      focused: true,
      services: null,
      actions: null,
      tabHost: {} as never,
      tabIds: () => published().map(tab => tab.id),
      currentTabs: () => open,
      isCurrentTab: current => current === tab(),
      isOpenTab: current => open.includes(current),
      binding: {
        elements: () => null,
        showPane() {},
        showCode() {},
        showStudios: next => (studios = next)
      }
    })
  })
  flush()
  return {
    active,
    show(next: IdeTab) {
      show(next)
      flush()
    },
    close(closed: IdeTab) {
      publish((open = open.filter(tab => tab !== closed)))
      flush()
    },
    kept: () => studios.map(studio => studio.id),
    /** The pane last built for a tab. */
    paneOf: (tab: IdeTab) => panes.findLast(pane => pane.input.tab === tab)!
  }
}

it('shows a studio again without building it again', () => {
  const group = openGroup(TEXTURE)
  const texture = group.active()
  group.show(MODEL)
  expect(group.active()).not.toBe(texture)
  const built = panes.length
  group.show(TEXTURE)
  expect(group.active()).toBe(texture)
  expect(panes).toHaveLength(built)
})

it('keeps one studio besides the one that shows', () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  group.show(MODEL)
  expect(group.kept()).toEqual(['model', 'texture'])
  group.show(PARTICLE)
  expect(group.kept()).toEqual(['particle', 'model'])
  expect(texture.disposed).toBe(true)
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

it('keeps the tab of a waiting studio, takes its focus and saves its state', () => {
  const group = openGroup(TEXTURE)
  const texture = group.paneOf(TEXTURE)
  expect(texture.input.focused).toBe(true)
  expect(texture.input.isShown!()).toBe(true)
  expect(texture.saved).toBe(0)
  group.show(FILE)
  expect(texture.input.tab).toBe(TEXTURE)
  expect(texture.input.focused).toBe(false)
  expect(texture.input.isShown!()).toBe(false)
  expect(texture.saved).toBe(1)
})
